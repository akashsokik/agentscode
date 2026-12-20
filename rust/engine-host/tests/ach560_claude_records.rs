//! ACH-560: tests/externalClaude.test.ts's comparisons of the Agent SDK with the Rust host. The SDK
//! side was recorded once (tests/fixtures/r14-reference/ach560-claude.json): the recording CLI's argv,
//! what it read and the runner's hooks for one session, and the same for a dream. This replays the host
//! input ExternalRunner and claudeHostDreamEngine wrote for the same cases and compares.
use serde_json::{json, Value};
#[path = "support/windows_env.rs"]
mod windows_env;
use windows_env::with_windows_env;
use std::{
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::Command,
    time::timeout,
};

/// The 1x1 PNG the original test attached.
const PNG: [u8; 70] = [
    137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 31, 21, 196, 137, 0, 0, 0, 13, 73, 68, 65, 84, 120,
    156, 99, 96, 96, 96, 248, 15, 0, 1, 4, 1, 0, 193, 45, 142, 80, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
];

fn recording() -> Value {
    serde_json::from_str(include_str!("../../../tests/fixtures/r14-reference/ach560-claude.json")).unwrap()
}

/// One per call in this process: the clock here ticks in microseconds, so two folders made close
/// together would otherwise get the same name (ACH-583).
static FOLDERS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
fn folder_number() -> usize {
    FOLDERS.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
}

fn scratch(name: &str) -> PathBuf {
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
    let dir = std::env::temp_dir().join(format!("ach560-{name}-{}-{nanos}-{}", std::process::id(), folder_number()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// The recording CLI in `dir`, as the original test wrote it; returns its launcher and record file.
fn recording_claude(template: &str, dir: &Path) -> (PathBuf, PathBuf) {
    let record = dir.join("record.ndjson");
    let script = dir.join("claude.mjs");
    let quoted = serde_json::to_string(record.to_str().unwrap()).unwrap();
    std::fs::write(&script, template.replace("__RECORD__", &quoted).replace("__MODE__", "\"turn\"")).unwrap();
    let bin = dir.join("claude");
    std::fs::write(&bin, format!("#!/bin/sh\nexec node \"{}\" \"$@\"\n", script.display())).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    // Windows runs no `#!/bin/sh` script: a claude.cmd runs node on the script there (ACH-601).
    #[cfg(windows)]
    let bin = windows_env::node_command(&script, dir, "claude");
    (bin, record)
}

/// The recording's names for this run's paths, put back into string values.
fn place(value: &mut Value, names: &[(&str, String)]) {
    match value {
        Value::String(s) => {
            for (name, to) in names {
                *s = s.replace(name, to);
            }
        }
        Value::Array(items) => items.iter_mut().for_each(|v| place(v, names)),
        Value::Object(map) => map.values_mut().for_each(|v| place(v, names)),
        _ => {}
    }
}

/// The run's paths named again, as the recording names them.
fn named(value: &Value, names: &[(&str, String)]) -> Value {
    let mut text = serde_json::to_string(value).unwrap();
    for (name, path) in names {
        text = text.replace(&windows_env::in_json(path), name);
    }
    serde_json::from_str(&text).unwrap()
}

/// The CLI's record: its argv line, then each stdin line less the CLI's own replies, request ids and uuids.
fn read_record(record: &Path) -> (Value, Vec<Value>, Vec<Value>) {
    let mut lines = std::fs::read_to_string(record).unwrap().lines().map(|l| serde_json::from_str::<Value>(l).unwrap()).collect::<Vec<_>>().into_iter();
    let head = lines.next().unwrap();
    let all: Vec<Value> = lines.collect();
    let stdin = all
        .iter()
        .filter(|l| l["type"] != "control_response")
        .map(|l| {
            let mut l = l.clone();
            l.as_object_mut().unwrap().remove("request_id");
            l.as_object_mut().unwrap().remove("uuid");
            l
        })
        .collect();
    (head, stdin, all)
}

#[tokio::test]
#[cfg_attr(windows, ignore = "ACH-602: engine-host paths::resolve is POSIX and gives /C:\\... touched paths")]
async fn a_recorded_session_matches_the_agent_sdk() {
    let recording = recording();
    let (dir, cwd) = (scratch("claude-parity"), scratch("claude-parity-cwd"));
    let (bin, record) = recording_claude(recording["recordingClaude"].as_str().unwrap(), &dir);
    let png = dir.join("shot.png");
    std::fs::write(&png, PNG).unwrap();
    let names = [
        ("RECORD", record.to_string_lossy().into_owned()),
        ("FAKE_CLAUDE", bin.to_string_lossy().into_owned()),
        ("PNG", png.to_string_lossy().into_owned()),
        ("CWD", cwd.to_string_lossy().into_owned()),
        ("DIR", dir.to_string_lossy().into_owned()),
    ];
    let mut host = Command::new(env!("CARGO_BIN_EXE_podcode-engines")).stdin(Stdio::piped()).stdout(Stdio::piped()).kill_on_drop(true).spawn().unwrap();
    let mut stdin = host.stdin.take().unwrap();
    let mut frames = BufReader::new(host.stdout.take().unwrap()).lines();
    let mut calls = Vec::new();
    timeout(Duration::from_secs(30), async {
        for line in recording["parity"]["input"].as_array().unwrap() {
            let mut line = line.clone();
            place(&mut line, &names);
            if line["t"] == "turn" {
                line["turn"]["env"] = with_windows_env(json!({ "PATH": std::env::var("PATH").unwrap() }));
                calls.push(json!(["turnStart"]));
            }
            stdin.write_all(format!("{line}\n").as_bytes()).await.unwrap();
            if line["t"] != "turn" {
                continue;
            }
            loop {
                let frame: Value = serde_json::from_str(&frames.next_line().await.unwrap().expect("the host exited mid-turn")).unwrap();
                match frame["t"].as_str().unwrap() {
                    "processStarted" => calls.push(json!(["processStarted", "number", frame["longLived"] == true])),
                    "session" => calls.push(json!(["session", frame["id"]])),
                    "entry" => calls.push(json!(["entry", frame["entry"]])),
                    "activity" => calls.push(json!(["activity", frame["text"]])),
                    "touched" => calls.push(json!(["touched", frame["paths"]])),
                    "context" => {
                        let mut reading = json!({});
                        for key in ["used", "window"] {
                            if frame[key].is_number() {
                                reading[key] = frame[key].clone();
                            }
                        }
                        calls.push(json!(["context", reading]));
                    }
                    "turnEnd" => {
                        let mut result = frame["result"].clone();
                        result["pending"] = json!(0);
                        calls.push(json!(["turnEnd", result]));
                        calls.push(json!(["ready"]));
                        break;
                    }
                    _ => {}
                }
            }
        }
        drop(stdin);
        assert!(host.wait().await.unwrap().success());
    })
    .await
    .expect("the session ended");
    let expected = &recording["parity"];
    let (head, read, all) = read_record(&record);
    // ACH-460: the one prompt carries a fresh v4 client UUID.
    let prompts: Vec<&Value> = all.iter().filter(|l| l["type"] == "user").collect();
    assert_eq!(prompts.len(), 1);
    assert!(regex::Regex::new(r"(?i)^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$").unwrap().is_match(prompts[0]["uuid"].as_str().unwrap()));
    assert_eq!(named(&head, &names), expected["head"], "the same argv, in the same order, and the SDK entrypoint");
    assert_eq!(named(&json!(read), &names), expected["stdin"], "the same initialize (hooks, instructions) and user message");
    // The SDK spawned the CLI before turnStart and the host just after it; each reports it once.
    let started = |calls: &[Value]| calls.iter().filter(|c| c[0] == "processStarted").cloned().collect::<Vec<_>>();
    let rest = |calls: &[Value]| calls.iter().filter(|c| c[0] != "processStarted").cloned().collect::<Vec<_>>();
    let sdk = expected["calls"].as_array().unwrap();
    assert_eq!(started(&calls), [json!(["processStarted", "number", true])]);
    assert_eq!(started(sdk), [json!(["processStarted", "number", true])]);
    let calls = windows_env::touched_as_recorded(named(&json!(calls), &names));
    assert_eq!(json!(rest(&calls.as_array().unwrap().clone())), json!(rest(sdk)), "the same hooks, in the same order, with the same entries, usage and cost");
    windows_env::remove_scratch(&dir);
    windows_env::remove_scratch(&cwd);
}

#[tokio::test]
async fn a_dream_query_matches_the_agent_sdk() {
    let recording = recording();
    let (dir, cwd) = (scratch("claude-dream"), scratch("claude-dream-cwd"));
    let (bin, record) = recording_claude(recording["recordingClaude"].as_str().unwrap(), &dir);
    let names = [
        ("RECORD", record.to_string_lossy().into_owned()),
        ("FAKE_CLAUDE", bin.to_string_lossy().into_owned()),
        ("CWD", cwd.to_string_lossy().into_owned()),
        ("DIR", dir.to_string_lossy().into_owned()),
    ];
    let mut host = Command::new(env!("CARGO_BIN_EXE_podcode-engines")).stdin(Stdio::piped()).stdout(Stdio::piped()).kill_on_drop(true).spawn().unwrap();
    let mut stdin = host.stdin.take().unwrap();
    let mut frames = BufReader::new(host.stdout.take().unwrap()).lines();
    let answer = timeout(Duration::from_secs(30), async {
        for line in recording["dream"]["input"].as_array().unwrap() {
            let mut line = line.clone();
            place(&mut line, &names);
            if line["t"] == "query" {
                line["query"]["env"] = with_windows_env(json!({ "PATH": std::env::var("PATH").unwrap() }));
            }
            stdin.write_all(format!("{line}\n").as_bytes()).await.unwrap();
        }
        loop {
            let frame: Value = serde_json::from_str(&frames.next_line().await.unwrap().expect("the host exited before answering")).unwrap();
            if frame["t"] == "query.result" {
                assert_eq!(frame["id"], "QUERY");
                break frame;
            }
        }
    })
    .await
    .expect("the dream answered");
    drop(stdin);
    let expected = &recording["dream"];
    let (head, read, _) = read_record(&record);
    assert_eq!(named(&head, &names), expected["head"], "the same argv");
    assert_eq!(named(&json!(read), &names), expected["stdin"], "the same initialize (the dream system prompt) and prompt");
    // claudeHostDreamEngine's reading of the answer: its text, all its tokens, its cost.
    let usage = &answer["usage"];
    let tokens: u64 = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"].iter().map(|k| usage[k].as_u64().unwrap_or(0)).sum();
    assert_eq!(json!({ "text": answer["text"], "tokens": tokens, "costUsd": answer["costUsd"] }), expected["answer"]);
    assert_eq!(expected["answer"], json!({ "text": "Done.", "tokens": 113, "costUsd": 0.0123 }));
    windows_env::remove_scratch(&dir);
    windows_env::remove_scratch(&cwd);
}
