//! The engine host end to end with the Claude adapter driving the Level-1 fake (fake-engine) on a
//! stream shaped like Claude Code's stream-json (tests/fixtures/engines/claude). No real CLI runs.

use serde_json::{json, Value};
use std::{process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::Command,
    time::timeout,
};

const HOST: &str = env!("CARGO_BIN_EXE_podcode-engines");
const FAKE: &str = env!("CARGO_BIN_EXE_fake-engine");

/// One Claude turn through the host on a fake CLI replaying `fixture`: the host's lines up to the
/// turn's end, and what the fake recorded of its stdin.
async fn one_turn(fixture: &str) -> (Vec<Value>, String) {
    let dir = std::env::temp_dir().join(format!("engine-host-claude-{fixture}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let script = format!("{}/../../tests/fixtures/engines/claude/{fixture}.ndjson", env!("CARGO_MANIFEST_DIR"));
    let record = dir.join("record.json");
    // The host checks `claude --version` in its own environment before the turn.
    let mut child = Command::new(HOST).env("FAKE_ENGINE_VERSION", "2.1.321 (Claude Code)").stdin(Stdio::piped()).stdout(Stdio::piped()).kill_on_drop(true).spawn().unwrap();
    let mut stdin = child.stdin.take().unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let mut send = async |message: Value| {
        stdin.write_all(format!("{message}\n").as_bytes()).await.unwrap();
        stdin.flush().await.unwrap();
    };
    send(json!({ "t": "hello", "protocol": 1 })).await;
    send(json!({ "t": "turn", "runner": "a1", "turn": {
        "engine": "claude", "bin": FAKE, "cwd": dir, "prompt": "Please check the migration.", "autonomy": "edits", "model": "sonnet",
        "env": { "FAKE_ENGINE_SCRIPT": script, "FAKE_ENGINE_RECORD": record, "NO_COLOR": "1", "PATH": std::env::var("PATH").unwrap_or_default() },
        "claude": {},
    } })).await;
    let mut seen = Vec::new();
    loop {
        let line = timeout(Duration::from_secs(20), lines.next_line()).await.expect("the host answers").unwrap().expect("a line");
        let m: Value = serde_json::from_str(&line).unwrap();
        let end = m["t"] == "turnEnd";
        seen.push(m);
        if end { break; }
    }
    let stdin_seen = std::fs::read_to_string(&record).ok().and_then(|r| serde_json::from_str::<Value>(&r).ok()).and_then(|r| r["stdin"].as_str().map(String::from)).unwrap_or_default();
    let _ = std::fs::remove_dir_all(&dir);
    (seen, stdin_seen)
}

fn the_reply_ends_it(seen: &[Value]) {
    let ends: Vec<&Value> = seen.iter().filter(|m| m["t"] == "turnEnd").collect();
    assert_eq!(ends.len(), 1);
    let end = &ends[0]["result"];
    assert_eq!(end["ok"], true, "{seen:?}");
    assert_eq!(end["summary"], "Checked the migration: it is fine.", "the reply, not the notification's empty result: {seen:?}");
    assert!(seen.iter().any(|m| m["t"] == "entry" && m["entry"]["text"] == "Checked the migration: it is fine."));
}

/// ACH-442: a resumed CLI that runs a queued background task's notification as its own turn before the
/// prompt (here a CLI that echoes no uuids, so the notification says so in its origin). The turn the
/// prompt started ends on the reply's result, not on the notification's empty one.
#[tokio::test]
async fn a_claude_turn_ends_on_its_own_result_not_on_a_queued_notifications() {
    let (seen, _) = one_turn("notification-first").await;
    the_reply_ends_it(&seen);
}

/// ACH-450 (Ivy's ACH-442 L1): a CLI that echoes the prompts' client uuids, and a notification's turn
/// that does not say so in an origin: only the echo tells them apart. The notification's result names
/// only its own uuid; the reply's names the prompt's, the one the host stamped and sent.
#[tokio::test]
async fn a_claude_turn_ends_on_the_result_that_echoes_its_prompts_uuid() {
    let (seen, stdin_seen) = one_turn("notification-first-echo").await;
    the_reply_ends_it(&seen);
    let prompt: Value = stdin_seen.lines().filter_map(|l| serde_json::from_str::<Value>(l).ok()).find(|m| m["type"] == "user").expect("the prompt reached the CLI");
    let uuid = prompt["uuid"].as_str().unwrap_or("");
    assert_eq!(uuid.len(), 36, "the prompt is stamped: {prompt}");
}
