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

/// A Claude turn under way through the host, on a fake CLI replaying `fixture`. Its stdin is kept
/// open: the host lives (and keeps its CLI) until the test ends it.
struct Turn {
    _host: tokio::process::Child,
    _stdin: tokio::process::ChildStdin,
    lines: tokio::io::Lines<BufReader<tokio::process::ChildStdout>>,
    dir: std::path::PathBuf,
    record: std::path::PathBuf,
}

async fn start_turn(fixture: &str, name: &str) -> Turn {
    let dir = std::env::temp_dir().join(format!("engine-host-claude-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let script = format!("{}/../../tests/fixtures/engines/claude/{fixture}.ndjson", env!("CARGO_MANIFEST_DIR"));
    let record = dir.join("record.json");
    // The host checks `claude --version` in its own environment before the turn.
    let mut host = Command::new(HOST).env("FAKE_ENGINE_VERSION", "2.1.321 (Claude Code)").stdin(Stdio::piped()).stdout(Stdio::piped()).kill_on_drop(true).spawn().unwrap();
    let mut stdin = host.stdin.take().unwrap();
    let lines = BufReader::new(host.stdout.take().unwrap()).lines();
    for message in [
        json!({ "t": "hello", "protocol": 1 }),
        json!({ "t": "turn", "runner": "a1", "turn": {
            "engine": "claude", "bin": FAKE, "cwd": dir, "prompt": "Please check the migration.", "autonomy": "edits", "model": "sonnet",
            "env": { "FAKE_ENGINE_SCRIPT": script, "FAKE_ENGINE_RECORD": record, "NO_COLOR": "1", "PATH": std::env::var("PATH").unwrap_or_default() },
            "claude": {},
        } }),
    ] {
        stdin.write_all(format!("{message}\n").as_bytes()).await.unwrap();
        stdin.flush().await.unwrap();
    }
    Turn { _host: host, _stdin: stdin, lines, dir, record }
}

impl Turn {
    /// The host's lines up to the turn's end.
    async fn until_end(&mut self) -> Vec<Value> {
        let mut seen = Vec::new();
        loop {
            let line = timeout(Duration::from_secs(20), self.lines.next_line()).await.expect("the host answers").unwrap().expect("a line");
            let m: Value = serde_json::from_str(&line).unwrap();
            let end = m["t"] == "turnEnd";
            seen.push(m);
            if end { return seen; }
        }
    }

    /// What the fake CLI recorded: its stdin, and its pid.
    fn recorded(&self) -> (String, Option<u32>) {
        let record = std::fs::read_to_string(&self.record).ok().and_then(|r| serde_json::from_str::<Value>(&r).ok()).unwrap_or(Value::Null);
        (record["stdin"].as_str().unwrap_or_default().to_string(), record["pid"].as_u64().map(|p| p as u32))
    }
}

/// Whether process `pid` is gone within a few seconds (ESRCH).
#[cfg(unix)]
async fn gone(pid: u32) -> bool {
    for _ in 0..100 {
        // SAFETY: signal 0 only checks that the process exists.
        if unsafe { libc::kill(pid as i32, 0) } != 0 && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH) {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    false
}

/// One Claude turn through the host on a fake CLI replaying `fixture`: the host's lines up to the
/// turn's end, and what the fake recorded of its stdin. The host then goes as a test's end takes it
/// (killed on drop), and its fake CLI, still in its session, must go with it (ACH-491).
async fn one_turn(fixture: &str) -> (Vec<Value>, String) {
    let mut turn = start_turn(fixture, fixture).await;
    let seen = turn.until_end().await;
    let (stdin_seen, pid) = turn.recorded();
    let dir = turn.dir.clone();
    drop(turn);
    #[cfg(unix)]
    {
        let pid = pid.expect("the fake CLI recorded its pid");
        assert!(gone(pid).await, "the fake CLI {pid} outlived its host");
    }
    let _ = pid;
    let _ = std::fs::remove_dir_all(&dir);
    (seen, stdin_seen)
}

/// ACH-491: a test that fails while the Claude session is open leaves no fake CLI behind. The panic's
/// unwinding kills the host (kill_on_drop), which can stop nothing of its own, and the fake, waiting
/// in its session, used to live on under init after `cargo test` ended.
#[cfg(unix)]
#[tokio::test]
async fn a_test_that_fails_mid_session_leaves_no_fake_cli_behind() {
    let failed = tokio::spawn(async {
        let mut turn = start_turn("notification-first", "forced-failure").await;
        turn.until_end().await;
        let pid = turn.recorded().1.expect("the fake CLI recorded its pid");
        std::fs::write(std::env::temp_dir().join(format!("engine-host-claude-forced-failure-{}.pid", std::process::id())), pid.to_string()).unwrap();
        let _ = std::fs::remove_dir_all(&turn.dir);
        panic!("a forced failure with the session open");
    }).await;
    assert!(failed.expect_err("the task failed").is_panic());
    let note = std::env::temp_dir().join(format!("engine-host-claude-forced-failure-{}.pid", std::process::id()));
    let pid: u32 = std::fs::read_to_string(&note).unwrap().parse().unwrap();
    let _ = std::fs::remove_file(&note);
    assert!(gone(pid).await, "the fake CLI {pid} outlived its failed test's host");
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

#[tokio::test]
async fn access_changes_report_the_cli_rejection_then_the_successful_retry() {
    let mut turn = start_turn("access", "mode").await;
    let seen = turn.until_end().await;
    assert_eq!(seen.last().unwrap()["result"]["ok"], true);
    for id in ["first", "retry"] {
        let change = json!({"t":"set","runner":"a1","id":id,"autonomy":"edits"});
        turn._stdin.write_all(format!("{change}\n").as_bytes()).await.unwrap();
        let reply = timeout(Duration::from_secs(10), async {
            while let Some(line) = turn.lines.next_line().await.unwrap() {
                let message: Value = serde_json::from_str(&line).unwrap();
                if message["t"] == "set.result" { return message; }
            }
            panic!("engine host exited before the access reply");
        }).await.unwrap();
        assert_eq!(reply["runner"], "a1");
        assert_eq!(reply["id"], id);
        if id == "first" {
            assert_eq!(reply["error"], "Permission update failed.");
            assert!(reply.get("ok").is_none());
        } else {
            assert_eq!(reply["ok"], true);
        }
    }
    let (record, _pid) = turn.recorded();
    let changes: Vec<Value> = record.lines().map(|line| serde_json::from_str::<Value>(line).unwrap())
        .filter(|m| m["request"]["subtype"] == "set_permission_mode").collect();
    assert_eq!(changes.len(), 2);
    for (message, id) in changes.iter().zip(["access-first", "access-retry"]) {
        assert_eq!(message["request_id"], id);
        assert_eq!(message["request"]["mode"], "acceptEdits");
    }
    let dir = turn.dir.clone();
    drop(turn);
    #[cfg(unix)]
    assert!(gone(_pid.unwrap()).await);
    let _ = std::fs::remove_dir_all(dir);
}

/// ACH-162: only the first result after a forced stop may belong to the old prompt.
#[tokio::test]
async fn a_silent_interrupt_times_out_and_its_late_result_cannot_end_the_follow_up() {
    let mut turn = start_turn("late-stop", "late-stop").await;
    timeout(Duration::from_secs(10), async {
        while !turn.recorded().0.contains("Please check the migration.") {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }).await.expect("the first prompt reached the CLI");
    let start = std::time::Instant::now();
    turn._stdin.write_all(b"{\"t\":\"interrupt\",\"runner\":\"a1\"}\n").await.unwrap();
    let seen = turn.until_end().await;
    assert!(start.elapsed() >= Duration::from_millis(7500));
    assert_eq!(seen.last().unwrap()["result"], json!({"ok":false,"stopped":true,"summary":""}));
    for expected in ["Done.", "Long."] {
        let next = json!({"t":"turn","runner":"a1","turn":{
            "engine":"claude","bin":FAKE,"cwd":turn.dir,"prompt":"Follow up","autonomy":"edits","claude":{}
        }});
        turn._stdin.write_all(format!("{next}\n").as_bytes()).await.unwrap();
        let seen = turn.until_end().await;
        let result = &seen.last().unwrap()["result"];
        assert_eq!(result["ok"], true);
        assert_eq!(result["summary"], expected);
    }
    let (record, _pid) = turn.recorded();
    assert!(record.lines().filter_map(|s| serde_json::from_str::<Value>(s).ok()).any(|m| m["request"]["subtype"] == "interrupt"));
    let dir = turn.dir.clone();
    drop(turn);
    #[cfg(unix)]
    assert!(gone(_pid.unwrap()).await);
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn claude_result_carries_the_complete_turn_usage_once() {
    let (seen, _) = one_turn("turn-usage").await;
    let results: Vec<_> = seen.iter().filter(|m| m["t"] == "turnEnd").collect();
    assert_eq!(results.len(), 1);
    assert_eq!(results[0]["result"]["usage"], json!({
        "inputTokens":20, "outputTokens":600, "cacheReadTokens":50000, "cacheWriteTokens":2000
    }));
}

/// The host's next line of `kind`, skipping the others.
async fn next_of(lines: &mut tokio::io::Lines<BufReader<tokio::process::ChildStdout>>, kind: &str) -> Value {
    loop {
        let line = timeout(Duration::from_secs(20), lines.next_line()).await.expect("the host answers").unwrap().expect("a line");
        let m: Value = serde_json::from_str(&line).unwrap();
        if m["t"] == kind { return m; }
    }
}

/// ACH-560: tests/externalClaude.test.ts "the runner alone": no command list before a session, edits
/// as acceptEdits, the CLI's own (empty) list after initialize, and an interrupt the CLI reports ends
/// the turn as stopped at once (reported-stop.ndjson), with no fallback wait.
#[tokio::test]
async fn ach560_commands_permission_mode_and_a_reported_interrupt() {
    let dir = std::env::temp_dir().join(format!("engine-host-claude-reported-stop-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let script = format!("{}/../../tests/fixtures/engines/claude/reported-stop.ndjson", env!("CARGO_MANIFEST_DIR"));
    let record = dir.join("record.json");
    let mut host = Command::new(HOST).env("FAKE_ENGINE_VERSION", "2.1.321 (Claude Code)").stdin(Stdio::piped()).stdout(Stdio::piped()).kill_on_drop(true).spawn().unwrap();
    let mut stdin = host.stdin.take().unwrap();
    let mut lines = BufReader::new(host.stdout.take().unwrap()).lines();
    let send = |m: Value| format!("{m}\n");
    stdin.write_all(send(json!({ "t": "hello", "protocol": 1 })).as_bytes()).await.unwrap();
    stdin.write_all(send(json!({ "t": "commands", "runner": "a1", "id": "before" })).as_bytes()).await.unwrap();
    let before = next_of(&mut lines, "commands.result").await;
    assert_eq!((&before["id"], &before["commands"]), (&json!("before"), &Value::Null), "no session yet");
    stdin.write_all(send(json!({ "t": "turn", "runner": "a1", "turn": {
        "engine": "claude", "bin": FAKE, "cwd": dir, "prompt": "Look around", "autonomy": "edits",
        "env": { "FAKE_ENGINE_SCRIPT": script, "FAKE_ENGINE_RECORD": record, "NO_COLOR": "1", "PATH": std::env::var("PATH").unwrap_or_default() },
        "claude": { "permissionMode": "acceptEdits" },
    } })).as_bytes()).await.unwrap();
    next_of(&mut lines, "session").await;
    stdin.write_all(send(json!({ "t": "commands", "runner": "a1", "id": "after" })).as_bytes()).await.unwrap();
    assert_eq!(next_of(&mut lines, "commands.result").await["commands"], json!([]), "initialize listed none");
    let started = std::time::Instant::now();
    stdin.write_all(b"{\"t\":\"interrupt\",\"runner\":\"a1\"}\n").await.unwrap();
    let end = next_of(&mut lines, "turnEnd").await;
    assert_eq!(end["result"]["stopped"], true, "the CLI reported the stopped turn");
    assert_eq!(end["result"]["ok"], false);
    assert!(started.elapsed() < Duration::from_secs(5), "reported, not the 8 s fallback");
    let recorded: Value = serde_json::from_str(&std::fs::read_to_string(&record).unwrap()).unwrap();
    assert!(recorded["args"].as_array().unwrap().iter().any(|a| a == "--permission-mode=acceptEdits"), "{}", recorded["args"]);
    assert!(recorded["stdin"].as_str().unwrap().lines().filter_map(|l| serde_json::from_str::<Value>(l).ok()).any(|m| m["request"]["subtype"] == "interrupt"));
    drop(stdin);
    let _ = std::fs::remove_dir_all(dir);
}

/// ACH-560: tests/externalClaude.test.ts "side answers": a query that forks the running session,
/// guarded to its own tools (side-answer.ndjson asks to run Bash, which is refused), answers with
/// its text, cost and usage.
#[tokio::test]
async fn ach560_a_side_answer_forks_the_session_refuses_other_tools_and_reports_usage() {
    let dir = std::env::temp_dir().join(format!("engine-host-claude-side-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let script = format!("{}/../../tests/fixtures/engines/claude/side-answer.ndjson", env!("CARGO_MANIFEST_DIR"));
    let record = dir.join("record.json");
    let mut host = Command::new(HOST).env("FAKE_ENGINE_VERSION", "2.1.321 (Claude Code)").stdin(Stdio::piped()).stdout(Stdio::piped()).kill_on_drop(true).spawn().unwrap();
    let mut stdin = host.stdin.take().unwrap();
    let mut lines = BufReader::new(host.stdout.take().unwrap()).lines();
    for message in [
        json!({ "t": "hello", "protocol": 1 }),
        json!({ "t": "query", "id": "side-1", "query": {
            "engine": "claude", "bin": FAKE, "cwd": dir, "prompt": "What are you on?", "autonomy": "edits", "sessionId": "sess-main",
            "env": { "FAKE_ENGINE_SCRIPT": script, "FAKE_ENGINE_RECORD": record, "NO_COLOR": "1", "PATH": std::env::var("PATH").unwrap_or_default() },
            "kind": "turn", "forkSession": true, "persistSession": false, "onlyTools": ["Read", "mcp__podcode__list_agents"], "refusal": "Not here.",
            "claude": { "allowedTools": ["mcp__podcode__list_agents"] },
        } }),
    ] {
        stdin.write_all(format!("{message}\n").as_bytes()).await.unwrap();
    }
    let answer = next_of(&mut lines, "query.result").await;
    assert_eq!(answer["id"], "side-1");
    assert_eq!(
        json!({ "ok": answer["ok"], "text": answer["text"], "costUsd": answer["costUsd"], "usage": answer["usage"] }),
        json!({ "ok": true, "text": "On the long job.", "costUsd": 0, "usage": { "inputTokens": 9, "outputTokens": 2, "cacheReadTokens": 0, "cacheWriteTokens": 0 } })
    );
    let recorded: Value = serde_json::from_str(&std::fs::read_to_string(&record).unwrap()).unwrap();
    let args: Vec<String> = serde_json::from_value(recorded["args"].clone()).unwrap();
    assert!(args.contains(&"--fork-session".to_string()) && args.contains(&"--no-session-persistence".to_string()), "{args:?}");
    let refused = recorded["stdin"].as_str().unwrap().lines().filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .find(|m| m["response"]["request_id"] == "guard-1").expect("the guard answered");
    assert_eq!(refused["response"]["response"]["hookSpecificOutput"]["permissionDecision"], "deny", "only its own tools");
    drop(stdin);
    let _ = std::fs::remove_dir_all(dir);
}
