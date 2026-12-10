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

/// ACH-442: a resumed CLI that runs a queued background task's notification as its own turn before the
/// prompt (here a CLI that echoes no uuids, so the notification says so in its origin). The turn the
/// prompt started ends on the reply's result, not on the notification's empty one.
#[tokio::test]
async fn a_claude_turn_ends_on_its_own_result_not_on_a_queued_notifications() {
    let dir = std::env::temp_dir().join(format!("engine-host-claude-442-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let script = format!("{}/../../tests/fixtures/engines/claude/notification-first.ndjson", env!("CARGO_MANIFEST_DIR"));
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
        "env": { "FAKE_ENGINE_SCRIPT": script, "NO_COLOR": "1", "PATH": std::env::var("PATH").unwrap_or_default() },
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
    let ends: Vec<&Value> = seen.iter().filter(|m| m["t"] == "turnEnd").collect();
    assert_eq!(ends.len(), 1);
    let end = &ends[0]["result"];
    assert_eq!(end["ok"], true, "{seen:?}");
    assert_eq!(end["summary"], "Checked the migration: it is fine.", "the reply, not the notification's empty result: {seen:?}");
    assert!(seen.iter().any(|m| m["t"] == "entry" && m["entry"]["text"] == "Checked the migration: it is fine."));
    let _ = std::fs::remove_dir_all(&dir);
}
