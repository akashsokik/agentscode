//! ACH-149: the manager can send the next queued prompt on the same host
//! once the interrupted Antigravity process has exited.
#![cfg(unix)]
use serde_json::{json, Value};
use std::{process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::Command,
    time::timeout,
};

#[tokio::test]
async fn consecutive_hung_prompts_are_interrupted_in_separate_processes() {
    let fixtures = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/fixtures/antigravity");
    let mut host = Command::new(env!("CARGO_BIN_EXE_podcode-engines"))
        .stdin(Stdio::piped()).stdout(Stdio::piped()).kill_on_drop(true).spawn().unwrap();
    let mut input = host.stdin.take().unwrap();
    let mut lines = BufReader::new(host.stdout.take().unwrap()).lines();
    input.write_all(b"{\"t\":\"hello\",\"protocol\":1}\n").await.unwrap();
    let mut pids = Vec::new();
    for prompt in ["First, which hangs.", "Queued second."] {
        let turn = json!({"t":"turn","runner":"r","turn":{
            "engine":"antigravity", "bin":fixtures.join("fake-agy.mjs"), "cwd":fixtures,
            "env":{"PATH":std::env::var("PATH").unwrap(),"FAKE_AGY_FIXTURE":fixtures.join("synthetic-hang-prompt.ndjson")},
            "prompt":prompt,"antigravity":{"cancelMs":2000}
        }});
        input.write_all(format!("{turn}\n").as_bytes()).await.unwrap();
        timeout(Duration::from_secs(15), async {
            let mut interrupted = false;
            let mut ended = false;
            loop {
                let line = lines.next_line().await.unwrap().expect("engine host exited");
                let event: Value = serde_json::from_str(&line).unwrap();
                match event["t"].as_str() {
                    Some("processStarted") => pids.push(event["pid"].as_u64().unwrap()),
                    Some("entry") if event["entry"]["text"] == "Working on it" && !interrupted => {
                        input.write_all(b"{\"t\":\"interrupt\",\"runner\":\"r\"}\n").await.unwrap();
                        interrupted = true;
                    }
                    Some("turnEnd") => {
                        assert!(interrupted && !ended, "{event}");
                        assert_eq!(event["result"]["stopped"], true);
                        ended = true;
                    }
                    Some("ready") => { assert!(ended); break; }
                    _ => {}
                }
            }
        }).await.expect("interrupted process exits");
    }
    drop(input);
    assert!(timeout(Duration::from_secs(5), host.wait()).await.unwrap().unwrap().success());
    assert_eq!(pids.len(), 2);
    assert_ne!(pids[0], pids[1]);
}
