//! ACH-576: sideAnswers.test.ts's Claude-runner cases for a side answer that fails or is stopped, run on
//! the engine host's own one-shot query (claude.rs run_query) with the Level-1 fake CLI replaying
//! tests/fixtures/engines/claude/side-*.ndjson. No real CLI runs.
use serde_json::{json, Value};
use std::{process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::Command,
    time::{timeout, Instant},
};

const HOST: &str = env!("CARGO_BIN_EXE_podcode-engines");
const FAKE: &str = env!("CARGO_BIN_EXE_fake-engine");

/// A side query under way through the host, on a fake CLI replaying `fixture`.
struct Side {
    _host: tokio::process::Child,
    stdin: tokio::process::ChildStdin,
    lines: tokio::io::Lines<BufReader<tokio::process::ChildStdout>>,
    dir: std::path::PathBuf,
    record: std::path::PathBuf,
}

async fn side(fixture: &str) -> Side {
    let dir = std::env::temp_dir().join(format!("engine-host-ach576-{fixture}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let script = format!("{}/../../tests/fixtures/engines/claude/{fixture}.ndjson", env!("CARGO_MANIFEST_DIR"));
    let record = dir.join("record.json");
    let mut host = Command::new(HOST).env("FAKE_ENGINE_VERSION", "2.1.321 (Claude Code)").stdin(Stdio::piped()).stdout(Stdio::piped()).kill_on_drop(true).spawn().unwrap();
    let mut stdin = host.stdin.take().unwrap();
    let lines = BufReader::new(host.stdout.take().unwrap()).lines();
    for message in [
        json!({ "t": "hello", "protocol": 1 }),
        json!({ "t": "query", "id": "side-1", "query": {
            "engine": "claude", "bin": FAKE, "cwd": dir, "prompt": "Question?", "autonomy": "readonly", "sessionId": "session-1",
            "env": { "FAKE_ENGINE_SCRIPT": script, "FAKE_ENGINE_RECORD": record, "NO_COLOR": "1", "PATH": std::env::var("PATH").unwrap_or_default() },
            "kind": "turn", "forkSession": true, "persistSession": false, "onlyTools": ["Read", "mcp__podcode__list_agents"], "refusal": "Not here.",
            "claude": { "allowedTools": ["mcp__podcode__list_agents"] },
        } }),
    ] {
        stdin.write_all(format!("{message}\n").as_bytes()).await.unwrap();
    }
    Side { _host: host, stdin, lines, dir, record }
}

impl Side {
    async fn send(&mut self, message: Value) { self.stdin.write_all(format!("{message}\n").as_bytes()).await.unwrap(); }

    /// The query's answer (`query.result`), within `within`.
    async fn answer(&mut self, within: Duration) -> Value {
        timeout(within, async {
            loop {
                let line = self.lines.next_line().await.unwrap().expect("the host ended before the answer");
                let m: Value = serde_json::from_str(&line).unwrap();
                if m["t"] == "query.result" { return m; }
            }
        }).await.expect("the side answer in time")
    }

    /// The fake CLI's pid, once it recorded it.
    async fn pid(&self) -> u32 {
        for _ in 0..100 {
            if let Some(pid) = std::fs::read_to_string(&self.record).ok().and_then(|r| serde_json::from_str::<Value>(&r).ok()).and_then(|r| r["pid"].as_u64()) { return pid as u32; }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("the fake CLI recorded no pid");
    }
}

impl Drop for Side {
    fn drop(&mut self) { let _ = std::fs::remove_dir_all(&self.dir); }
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

/// "a side answer that fails, or is stopped with the agent, reports it instead of throwing": a failed
/// answer is no answer (no text) with the CLI's error, and still reports what it spent.
#[tokio::test]
async fn a_failed_side_answer_reports_its_error_and_what_it_spent() {
    let mut side = side("side-fail").await;
    let answer = side.answer(Duration::from_secs(20)).await;
    assert_eq!(answer["id"], "side-1");
    assert_eq!(answer["ok"], false);
    assert_eq!(answer.get("text"), None, "no text: the asker gets nothing from it");
    assert!(answer["error"].as_str().unwrap_or_default().contains("It broke."), "{answer}");
    assert_eq!(answer["costUsd"], json!(0.01), "a failed answer still reports what it spent");
}

/// The same case's second half: stopped with the agent, it is interrupted, and the result it ends with
/// carries its cost; the answer is Stopped.
#[tokio::test]
async fn a_side_answer_stopped_with_its_agent_ends_stopped_with_what_it_spent() {
    let mut side = side("side-interrupted").await;
    side.pid().await;
    side.send(json!({ "t": "query.cancel", "id": "side-1" })).await;
    let answer = side.answer(Duration::from_secs(20)).await;
    assert_eq!(json!({ "ok": answer["ok"], "error": answer["error"], "costUsd": answer["costUsd"] }), json!({ "ok": false, "error": "Stopped.", "costUsd": 0.02 }));
    let stdin_seen = std::fs::read_to_string(&side.record).ok().and_then(|r| serde_json::from_str::<Value>(&r).ok()).and_then(|r| r["stdin"].as_str().map(String::from)).unwrap_or_default();
    assert!(stdin_seen.lines().filter_map(|l| serde_json::from_str::<Value>(l).ok()).any(|m| m["request"]["subtype"] == "interrupt"), "it was interrupted: {stdin_seen}");
}

/// "a side answer stopped by its caller that does not end on its own is ended after the grace time":
/// the CLI ignores the interrupt; five seconds on (claude.ts sideStopGraceMs, the host's kill_at) the
/// answer is Stopped. and the CLI is gone.
#[tokio::test]
async fn a_side_answer_that_ignores_its_stop_is_ended_after_the_grace_time() {
    let mut side = side("side-hang").await;
    let pid = side.pid().await;
    let stopped_at = Instant::now();
    side.send(json!({ "t": "query.cancel", "id": "side-1" })).await;
    let answer = side.answer(Duration::from_secs(30)).await;
    let waited = stopped_at.elapsed();
    assert_eq!(answer["ok"], false);
    assert_eq!(answer["error"], "Stopped.");
    assert!(waited >= Duration::from_millis(4_500) && waited < Duration::from_secs(20), "ended after the grace time, not at once: {waited:?}");
    #[cfg(unix)]
    assert!(gone(pid).await, "the side answer's CLI {pid} is closed");
    let _ = pid;
}
