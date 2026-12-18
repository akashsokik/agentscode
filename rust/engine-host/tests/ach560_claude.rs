//! Replay a notification ahead of a real prompt result over the stdio protocol.
//! The second prompt can only succeed if the first turn actually became idle.
use serde_json::{json, Value};
use std::{
    fs,
    process::Stdio,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::Command,
    time::timeout,
};

const REPLY: &str = "Checked the migration: it is fine.";
const PROMPT: &str = "Please check the migration.";

fn recording(echo: bool, origin: bool) -> String {
    let mut notice = json!({"type":"result","subtype":"success","is_error":false,"result":"","total_cost_usd":338.79,"duration_ms":1002});
    if origin {
        notice["origin"] = json!({"kind":"task-notification"});
    }
    let mut reply = json!({"type":"result","subtype":"success","is_error":false,"result":REPLY,"total_cost_usd":339.1,
        "modelUsage":{"claude-haiku-5-5":{"inputTokens":90000,"contextWindow":200000},"claude-opus-5-5":{"inputTokens":12,"cacheReadInputTokens":40000,"cacheCreationInputTokens":3000,"contextWindow":1000000}}});
    if echo {
        notice["user_message_uuid"] = json!("notification-1");
        notice["user_message_uuids"] = json!(["notification-1"]);
        reply["user_message_uuid"] = json!("$PROMPT_UUID");
        reply["user_message_uuids"] = json!(["notification-1", "$PROMPT_UUID"]);
    }
    [
        json!({"type":"system","subtype":"init","session_id":"session-1"}),
        json!({"type":"control_response","response":{"subtype":"success","request_id":"podcode-1","response":{}}}),
        json!({"$prompt":true}),notice,
        json!({"type":"assistant","uuid":"reply-1","parent_tool_use_id":null,"message":{"model":"claude-opus-5-5","content":[{"type":"text","text":REPLY}],"usage":{"input_tokens":12,"cache_creation_input_tokens":3000,"cache_read_input_tokens":40000,"output_tokens":50}}}),
        json!({"type":"assistant","uuid":"child","parent_tool_use_id":"tool-1","message":{"model":"claude-haiku-5-5","content":[],"usage":{"input_tokens":90000}}}),
        json!({"type":"assistant","uuid":"empty","parent_tool_use_id":null,"message":{"model":"claude-opus-5-5","content":[],"usage":{"input_tokens":0,"cache_creation_input_tokens":null,"cache_read_input_tokens":null}}}),
        reply,json!({"$prompt":true}),
        json!({"type":"result","subtype":"success","is_error":false,"result":"Next turn.","user_message_uuid":"$PROMPT_UUID"}),
        json!({"$stdin":true}),
    ].iter().map(Value::to_string).collect::<Vec<_>>().join("\n")
}

/// One per call in this process: the clock here ticks in microseconds, so two folders made close
/// together would otherwise get the same name (ACH-583).
static FOLDERS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
fn folder_number() -> usize {
    FOLDERS.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
}

async fn replay(echo: bool, origin: bool) {
    let dir = std::env::temp_dir().join(format!(
        "ach560-claude-{}-{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos(),
        folder_number()
    ));
    fs::create_dir(&dir).unwrap();
    let script = dir.join("events.ndjson");
    let record = dir.join("record.json");
    fs::write(&script, recording(echo, origin)).unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_podcode-engines"))
        .env("FAKE_ENGINE_VERSION", "2.1.321 (Claude Code)")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    stdin
        .write_all(b"{\"t\":\"hello\",\"protocol\":1}\n")
        .await
        .unwrap();
    for (text, expected) in [(PROMPT, REPLY), ("Next.", "Next turn.")] {
        let frame = json!({"t":"turn","runner":"a1","turn":{"engine":"claude","bin":env!("CARGO_BIN_EXE_fake-engine"),"cwd":dir,"prompt":text,"autonomy":"edits","model":"claude-opus-5-5","env":{"PATH":std::env::var("PATH").unwrap_or_default(),"FAKE_ENGINE_SCRIPT":script,"FAKE_ENGINE_RECORD":record,"FAKE_MARK":"ach560"},"claude":{}}});
        stdin
            .write_all(format!("{frame}\n").as_bytes())
            .await
            .unwrap();
        stdin.flush().await.unwrap();
        let mut readings = Vec::new();
        let mut agent_reply = false;
        let mut pid = None;
        loop {
            let line = lines
                .next_line()
                .await
                .unwrap()
                .expect("host ended before the reply");
            let frame: Value = serde_json::from_str(&line).unwrap();
            match frame["t"].as_str().unwrap() {
                "processStarted" => pid = frame["pid"].as_u64(),
                "context" => readings.push((frame["used"].clone(), frame["window"].clone())),
                "entry" if frame["entry"]["kind"] == "agent" && frame["entry"]["text"] == REPLY => {
                    agent_reply = true
                }
                "turnEnd" => {
                    assert_eq!(frame["result"]["ok"], true, "{frame}");
                    assert_eq!(frame["result"]["summary"], expected, "{frame}");
                    break;
                }
                _ => {}
            }
        }
        if text == PROMPT {
            assert!(agent_reply);
            assert_eq!(
                readings,
                [(json!(43012), Value::Null), (Value::Null, json!(1000000))]
            );
            let log: Value = serde_json::from_slice(&fs::read(&record).unwrap()).unwrap();
            assert_eq!(
                pid.expect("reported process id"),
                log["pid"].as_u64().unwrap()
            );
            assert_eq!(
                fs::canonicalize(log["cwd"].as_str().unwrap()).unwrap(),
                fs::canonicalize(&dir).unwrap()
            );
            assert_eq!(log["env"]["FAKE_MARK"], "ach560");
            let args = log["args"].as_array().unwrap();
            assert_eq!(
                &args[..5],
                &[
                    json!("--output-format"),
                    json!("stream-json"),
                    json!("--verbose"),
                    json!("--input-format"),
                    json!("stream-json")
                ]
            );
            assert!(args.contains(&json!("--permission-prompt-tool=stdio")));
            let sent: Vec<Value> = log["stdin"]
                .as_str()
                .unwrap()
                .lines()
                .map(|s| serde_json::from_str::<Value>(s).unwrap())
                .filter(|m| m["type"] == "user")
                .collect();
            assert_eq!(sent.len(), 1);
            assert!(sent[0]["message"]["content"].to_string().contains(PROMPT));
            let uuid = sent[0]["uuid"].as_str().unwrap();
            assert_eq!(uuid.len(), 36);
            assert!(uuid
                .bytes()
                .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f' | b'-')));
        }
    }
    drop(stdin);
    assert!(child.wait().await.unwrap().success());
    fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn notifications_and_subagents_do_not_finish_or_resize_the_parent_turn() {
    for (echo, origin) in [(true, true), (false, true), (true, false)] {
        timeout(Duration::from_secs(20), replay(echo, origin))
            .await
            .expect("host timed out");
    }
}
