//! The engine host end to end through the runner protocol, with the Codex adapter driving the Level-1
//! fake (fake-engine) on streams shaped like codex 0.167's (tests/fixtures/engines/codex). No real CLI runs.

use serde_json::{json, Value};
use std::{path::PathBuf, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines},
    process::{Child, ChildStdin, ChildStdout, Command},
    time::timeout,
};

const HOST: &str = env!("CARGO_BIN_EXE_podcode-engines");
const FAKE: &str = env!("CARGO_BIN_EXE_fake-engine");

fn fixture(name: &str) -> String {
    format!("{}/../../tests/fixtures/engines/codex/{name}", env!("CARGO_MANIFEST_DIR"))
}

fn scratch(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("engine-host-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

struct Host {
    child: Child,
    stdin: ChildStdin,
    lines: Lines<BufReader<ChildStdout>>,
}

impl Host {
    async fn start() -> Host {
        let mut child = Command::new(HOST).stdin(Stdio::piped()).stdout(Stdio::piped()).kill_on_drop(true).spawn().unwrap();
        let stdin = child.stdin.take().unwrap();
        let lines = BufReader::new(child.stdout.take().unwrap()).lines();
        let mut host = Host { child, stdin, lines };
        host.send(json!({ "t": "hello", "protocol": 1 })).await;
        let hello = host.next().await.unwrap();
        assert_eq!(hello["t"], "hello");
        assert_eq!(hello["protocol"], 1);
        assert_eq!(hello["engines"], json!(["codex", "claude", "orcacode", "antigravity"]));
        host
    }
    async fn send(&mut self, message: Value) {
        self.stdin.write_all(format!("{message}\n").as_bytes()).await.unwrap();
        self.stdin.flush().await.unwrap();
    }
    async fn next(&mut self) -> Option<Value> {
        let line = timeout(Duration::from_secs(20), self.lines.next_line()).await.ok()?.ok()??;
        Some(serde_json::from_str(&line).unwrap())
    }
    /// Every message until (and with) the runner's turnEnd.
    async fn until_turn_end(&mut self) -> Vec<Value> {
        let mut seen = Vec::new();
        while let Some(m) = self.next().await {
            let end = m["t"] == "turnEnd";
            seen.push(m);
            if end { break; }
        }
        seen
    }
}

fn turn(script: &str, record: &PathBuf, cwd: &PathBuf, session: Option<&str>) -> Value {
    json!({ "t": "turn", "runner": "a1", "turn": {
        "engine": "codex", "bin": FAKE, "cwd": cwd, "prompt": "Fix the watcher.", "autonomy": "edits", "model": "gpt-6",
        "env": { "FAKE_ENGINE_SCRIPT": fixture(script), "FAKE_ENGINE_RECORD": record, "NO_COLOR": "1", "PATH": std::env::var("PATH").unwrap_or_default() },
        "mcpServers": [{ "name": "podcode", "command": "/bin/node", "args": ["mcp.js"], "env": { "PODCODE_TOKEN": "tok" }, "toolTimeoutSec": 340 }],
        "sessionId": session,
        "previousThreadUsage": { "thread": "01a2-fake-thread", "usage": { "inputTokens": 20000, "outputTokens": 90, "cacheReadTokens": 90000, "cacheWriteTokens": 0 } },
    } })
}

#[tokio::test]
async fn a_codex_turn_becomes_runner_hooks_in_order_with_its_usage() {
    let dir = scratch("turn");
    let record = dir.join("record.json");
    let mut host = Host::start().await;
    host.send(turn("turn.ndjson", &record, &dir, None)).await;
    let seen = host.until_turn_end().await;
    let kinds: Vec<String> = seen.iter().map(|m| m["t"].as_str().unwrap().to_string()).collect();
    assert_eq!(kinds.first().map(String::as_str), Some("processStarted"));
    assert_eq!(seen[0]["longLived"], false, "codex: a process per turn");
    assert!(seen.iter().all(|m| m["runner"] == "a1"));
    // The engine got the prompt on stdin, the args codex.ts would give, the env and cwd the manager set.
    let rec: Value = serde_json::from_str(&std::fs::read_to_string(&record).unwrap()).unwrap();
    assert_eq!(rec["stdin"], "Fix the watcher.");
    assert_eq!(rec["args"][0], "exec");
    assert_eq!(rec["args"].as_array().unwrap().last().unwrap(), "-");
    assert!(rec["args"].as_array().unwrap().iter().any(|a| a.as_str().unwrap().contains("default_tools_approval_mode=\"approve\"")));
    assert_eq!(rec["env"]["NO_COLOR"], "1");
    assert_eq!(PathBuf::from(rec["cwd"].as_str().unwrap()).canonicalize().unwrap(), dir.canonicalize().unwrap());
    // The hooks, as codex.ts would call them.
    let pick = |t: &str| seen.iter().filter(|m| m["t"] == t).cloned().collect::<Vec<_>>();
    assert_eq!(pick("session")[0]["id"], "01a2-fake-thread");
    let activities: Vec<String> = pick("activity").iter().map(|m| m["text"].as_str().unwrap().to_string()).collect();
    // codex.ts sets the activity on an MCP call's start and end alike (the manager drops a repeat).
    assert_eq!(activities, ["Thinking", "Planning the fix", "Running cd sub && git -C /repo status", "Using podcode.remember", "Using podcode.remember", "Editing a.ts"]);
    let entries: Vec<Value> = pick("entry").iter().map(|m| m["entry"].clone()).collect();
    let shell: Vec<&Value> = entries.iter().filter(|e| e["tool"]["name"] == "Shell").collect();
    assert_eq!(shell.len(), 2);
    assert_eq!(shell[0]["tool"]["status"], "running");
    assert_eq!(shell[1]["tool"]["status"], "ok");
    assert_eq!(shell[1]["tool"]["summary"], "cd sub && git -C /repo status");
    assert_eq!(shell[1]["tool"]["output"], "On branch main\n");
    assert_eq!(shell[0]["id"], shell[1]["id"], "started and completed are one row");
    let remember = entries.iter().find(|e| e["tool"]["name"] == "podcode.remember").unwrap();
    assert_eq!(remember["tool"]["summary"], "Remembered: The tests run with npm test", "describe.ts mcpSummary, ported");
    let edit = entries.iter().find(|e| e["tool"]["name"] == "Edit").unwrap();
    assert_eq!(edit["tool"]["summary"], "src/a.ts, src/b.ts");
    assert_eq!(edit["tool"]["detail"], "update  src/a.ts\nadd  src/b.ts");
    let plan = entries.iter().find(|e| e["tool"]["name"] == "Plan").unwrap();
    assert_eq!(plan["tool"]["summary"], "1/2 steps done");
    assert_eq!(entries.iter().filter(|e| e["kind"] == "system").count(), 1, "a repeated warning shows once");
    assert_eq!(entries.last().unwrap()["kind"], "agent");
    let touched: Vec<Value> = pick("touched").iter().map(|m| m["paths"].clone()).collect();
    let sub = dir.join("sub").to_string_lossy().into_owned();
    // `git -C /repo`: rooted with no drive, so on Windows it is on the folder's drive (ACH-602).
    let repo = engine_host::nodepath::resolve(&dir.to_string_lossy(), "/repo");
    assert!(touched.iter().any(|p| p == &json!([sub, repo])), "{touched:?}");
    // The end: this turn's usage from the thread totals (a fresh thread: all of them).
    let end = &seen.last().unwrap()["result"];
    assert_eq!(end["ok"], true);
    assert_eq!(end["summary"], "Fixed it: the watcher waits for the lock.");
    assert_eq!(end["usage"], json!({ "inputTokens": 23321, "outputTokens": 102, "cacheReadTokens": 98048, "cacheWriteTokens": 0 }));
    assert_eq!(end["tokens"], 121471);
    assert_eq!(end["threadUsage"]["thread"], "01a2-fake-thread");
}

#[tokio::test]
async fn a_resumed_thread_reports_only_this_turns_usage() {
    let dir = scratch("resume");
    let record = dir.join("record.json");
    let mut host = Host::start().await;
    host.send(turn("turn.ndjson", &record, &dir, Some("01a2-fake-thread"))).await;
    let seen = host.until_turn_end().await;
    let rec: Value = serde_json::from_str(&std::fs::read_to_string(&record).unwrap()).unwrap();
    let args: Vec<&str> = rec["args"].as_array().unwrap().iter().map(|a| a.as_str().unwrap()).collect();
    assert_eq!(&args[..2], &["exec", "resume"]);
    assert_eq!(rec["args"].as_array().unwrap().iter().rev().nth(1).unwrap(), "01a2-fake-thread");
    let end = &seen.last().unwrap()["result"];
    assert_eq!(end["usage"], json!({ "inputTokens": 3321, "outputTokens": 12, "cacheReadTokens": 8048, "cacheWriteTokens": 0 }));
}

#[tokio::test]
async fn failures_read_as_codex_ts_words_them() {
    let dir = scratch("fail");
    let record = dir.join("record.json");
    let mut host = Host::start().await;
    host.send(turn("failed-auth.ndjson", &record, &dir, None)).await;
    let end = host.until_turn_end().await.last().unwrap()["result"].clone();
    assert_eq!(end["ok"], false);
    assert!(end["error"].as_str().unwrap().contains("Run `codex login`"), "{end}");
    host.send(turn("no-completion.ndjson", &record, &dir, None)).await;
    let end = host.until_turn_end().await.last().unwrap()["result"].clone();
    assert_eq!(end["error"], "Codex exited without reporting turn completion.");
    let mut missing = turn("turn.ndjson", &record, &dir, None);
    missing["turn"]["bin"] = json!("");
    host.send(missing).await;
    let end = host.until_turn_end().await.last().unwrap()["result"].clone();
    assert!(end["error"].as_str().unwrap().contains("Codex CLI was not found"));
}

#[tokio::test]
async fn interrupt_stops_the_engine_and_reports_stopped() {
    let dir = scratch("interrupt");
    let record = dir.join("record.json");
    let mut host = Host::start().await;
    host.send(turn("hang.ndjson", &record, &dir, None)).await;
    let started = host.next().await.unwrap();
    assert_eq!(started["t"], "processStarted");
    #[cfg(unix)]
    let pid = started["pid"].as_u64().unwrap() as i32;
    loop {
        let m = host.next().await.unwrap();
        if m["t"] == "session" { break; }
    }
    host.send(json!({ "t": "interrupt", "runner": "a1" })).await;
    let end = host.until_turn_end().await.last().unwrap()["result"].clone();
    assert_eq!(end, json!({ "ok": false, "stopped": true, "summary": "" }));
    #[cfg(unix)]
    assert!(!alive(pid), "the engine is gone");
}

#[tokio::test]
async fn close_retires_the_engine_with_sigterm_and_ends_the_turn_stopped() {
    let dir = scratch("close");
    let record = dir.join("record.json");
    let mut host = Host::start().await;
    host.send(turn("hang.ndjson", &record, &dir, None)).await;
    let started = host.next().await.unwrap();
    assert_eq!(started["t"], "processStarted");
    #[cfg(unix)]
    let pid = started["pid"].as_u64().unwrap() as i32;
    loop { if host.next().await.unwrap()["t"] == "session" { break; } }
    host.send(json!({ "t": "close", "runner": "a1" })).await;
    let end = host.until_turn_end().await.last().unwrap()["result"].clone();
    assert_eq!(end, json!({ "ok": false, "stopped": true, "summary": "" }));
    #[cfg(unix)]
    assert!(!alive(pid));
}

#[tokio::test]
async fn the_host_exits_with_its_stdin_and_takes_its_engines_with_it() {
    let dir = scratch("eof");
    let record = dir.join("record.json");
    let mut host = Host::start().await;
    host.send(turn("hang.ndjson", &record, &dir, None)).await;
    let started = host.next().await.unwrap();
    assert_eq!(started["t"], "processStarted");
    #[cfg(unix)]
    let pid = started["pid"].as_u64().unwrap() as i32;
    drop(host.stdin);
    let status = timeout(Duration::from_secs(10), host.child.wait()).await.expect("the host exits").unwrap();
    assert!(status.success());
    #[cfg(unix)]
    {
        for _ in 0..50 { if !alive(pid) { break; } tokio::time::sleep(Duration::from_millis(20)).await; }
        assert!(!alive(pid), "no orphaned engine");
    }
}

/// Whether process `pid` still runs (signal 0). Unix only (ACH-592): Windows has no libc `kill`, so
/// the test binary did not link there; on Windows these tests check the turn's stopped result only.
#[cfg(unix)]
fn alive(pid: i32) -> bool {
    extern "C" { fn kill(pid: i32, sig: i32) -> i32; }
    unsafe { kill(pid, 0) == 0 }
}

#[tokio::test]
async fn codex_resumed_turn_subtracts_the_previous_result_from_the_thread_totals() {
    let dir = scratch("usage-delta");
    let mut host = Host::start().await;
    let mut previous = Value::Null;
    let mut results = Vec::new();
    for (i, (input, cached, output)) in [(2000,500,100), (5000,3500,300)].into_iter().enumerate() {
        let script = dir.join(format!("usage-{i}.ndjson"));
        let messages = [
            json!({"$stdin":true}),
            json!({"type":"thread.started","thread_id":"thread-1"}),
            json!({"type":"item.completed","item":{"id":"m1","type":"agent_message","text":"Done."}}),
            json!({"type":"turn.completed","usage":{"input_tokens":input,"cached_input_tokens":cached,"output_tokens":output}}),
        ];
        std::fs::write(&script, messages.map(|m| format!("{m}\n")).concat()).unwrap();
        let record = dir.join(format!("record-{i}.json"));
        let mut request = turn("turn.ndjson", &record, &dir, (i == 1).then_some("thread-1"));
        request["turn"]["env"]["FAKE_ENGINE_SCRIPT"] = json!(script);
        request["turn"]["previousThreadUsage"] = previous;
        host.send(request).await;
        let seen = host.until_turn_end().await;
        let end = seen.last().unwrap();
        assert_eq!(end["t"], "turnEnd");
        assert_eq!(end["result"]["ok"], true);
        let argv = std::fs::read_to_string(record).unwrap();
        assert_eq!(argv.contains("\"resume\""), i == 1);
        previous = end["result"]["threadUsage"].clone();
        results.push(end["result"].clone());
    }
    let usage = |input,output,cached| json!({"inputTokens":input,"outputTokens":output,"cacheReadTokens":cached,"cacheWriteTokens":0});
    assert_eq!(results.len(),2);
    assert_eq!(results[0]["usage"],usage(1500,100,500));
    assert_eq!(results[0]["tokens"],2100);
    assert_eq!(results[1]["usage"],usage(0,200,3000));
    assert_eq!(results[1]["tokens"],3200);
    assert_eq!(previous,json!({"thread":"thread-1","usage":usage(1500,300,3500)}));
    std::fs::remove_dir_all(dir).unwrap();
}

#[path = "ach560/codex.rs"]
mod ach560;
