//! ACH-560: tests/externalEngines.test.ts's agy and OrcaCode parity cases. The TypeScript in-process
//! runners' hooks and what each CLI received were recorded once (tests/fixtures/r14-reference/
//! ach560-engines.json), with the host input ExternalRunner wrote for the same case: its turn specs
//! and its policy's answers. This replays that input through the real host and compares the hooks
//! the host gives (as ExternalRunner turned frames into hooks) and the CLI traffic to the recording.
//! The approval itself and its "Waiting for approval" activity come from the policy, which is the
//! core's now; tests/antigravity.test.ts and tests/orcacode.test.ts run it end to end.
use serde_json::{json, Value};
#[path = "support/windows_env.rs"]
mod windows_env;
use std::{
    collections::VecDeque,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::Command,
    time::timeout,
};

fn recording() -> Value {
    serde_json::from_str(include_str!("../../../tests/fixtures/r14-reference/ach560-engines.json")).unwrap()
}

fn fixtures() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/fixtures/antigravity")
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

/// Puts this run's paths back in place of the recording's names: whole values for files, and the
/// folders wherever they appear, as the recording named them.
fn place(value: &mut Value, whole: &[(&str, String)], folders: &[(&str, String)]) {
    match value {
        Value::String(s) => {
            if let Some((_, to)) = whole.iter().find(|(name, _)| s == name) {
                *s = to.clone();
            } else {
                for (name, to) in folders {
                    *s = s.replace(name, to);
                }
            }
        }
        Value::Array(items) => items.iter_mut().for_each(|v| place(v, whole, folders)),
        Value::Object(map) => map.values_mut().for_each(|v| place(v, whole, folders)),
        _ => {}
    }
}

/// tests/externalEngines.test.ts normalized(): the folder and the per-turn random ids named.
fn normalized(calls: &[Value], dir: &Path) -> Value {
    let text = serde_json::to_string(calls).unwrap().replace(&windows_env::in_json(dir.to_str().unwrap()), "DIR");
    let text = regex::Regex::new(r#""id":"[0-9a-f]{8}-[0-9a-f]{8}""#).unwrap().replace_all(&text, r#""id":"KEY-RAND""#).into_owned();
    let text = regex::Regex::new(r#""id":"[0-9a-f]{8}-"#).unwrap().replace_all(&text, r#""id":"KEY-"#).into_owned();
    windows_env::touched_as_recorded(serde_json::from_str(&text).unwrap())
}

/// The recorded TypeScript hooks less those the policy makes (see the module note).
fn host_made(calls: &Value) -> Vec<Value> {
    calls
        .as_array()
        .unwrap()
        .iter()
        .filter(|c| c[0] != "approval" && !(c[0] == "activity" && c[1] == "Waiting for approval"))
        .cloned()
        .collect()
}

/// Sends the recorded input to the host: each turn, then its frames until the runner is ready again,
/// answering each control request with the next recorded answer. Returns the hooks ExternalRunner
/// would have called; its own turnStart and ready are placed where it called them.
async fn replay(mut input: VecDeque<Value>, path: &str) -> Vec<Value> {
    let mut host = Command::new(env!("CARGO_BIN_EXE_podcode-engines"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut stdin = host.stdin.take().unwrap();
    let mut frames = BufReader::new(host.stdout.take().unwrap()).lines();
    let mut calls = Vec::new();
    let mut session = Value::Null;
    let run = async {
        while let Some(mut line) = input.pop_front() {
            assert_ne!(line["t"], "control.result", "an answer with no request: {line}");
            if line["t"] == "turn" {
                line["turn"]["env"]["PATH"] = json!(path);
                for (name, value) in windows_env::windows_env() {
                    line["turn"]["env"][name] = json!(value);
                }
                session = line["turn"].get("sessionId").cloned().unwrap_or(Value::Null);
                calls.push(json!(["turnStart"]));
            }
            stdin.write_all(format!("{line}\n").as_bytes()).await.unwrap();
            if line["t"] != "turn" {
                continue;
            }
            loop {
                let frame: Value = serde_json::from_str(&frames.next_line().await.unwrap().expect("the host exited mid-turn")).unwrap();
                match frame["t"].as_str().unwrap() {
                    "control" => {
                        let mut answer = input.pop_front().expect("a recorded answer");
                        assert_eq!(answer["t"], "control.result");
                        answer["id"] = frame["id"].clone();
                        stdin.write_all(format!("{answer}\n").as_bytes()).await.unwrap();
                    }
                    "processStarted" => calls.push(json!(["processStarted", "number", frame["longLived"] == true])),
                    "session" => {
                        if !(frame["ifChanged"] == true && frame["id"] == session) {
                            session = frame["id"].clone();
                            calls.push(json!(["session", frame["id"]]));
                        }
                    }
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
                        // Only agy's turn waits for its process to close before ready, which the host
                        // says; for every other engine the runner is ready at the turn's end.
                        if line["turn"]["engine"] != "antigravity" {
                            calls.push(json!(["ready"]));
                            break;
                        }
                    }
                    "closed" => calls.push(json!(["closed", frame.get("error").cloned().unwrap_or(Value::Null)])),
                    "ready" => {
                        calls.push(json!(["ready"]));
                        break;
                    }
                    _ => {}
                }
            }
        }
        drop(stdin);
        assert!(host.wait().await.unwrap().success());
    };
    timeout(Duration::from_secs(30), run).await.expect("the replay finished");
    calls
}

#[tokio::test]
async fn agy_replays_the_recorded_typescript_runner() {
    let recording = recording();
    let path = std::env::var("PATH").unwrap();
    for case in recording["agy"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let mut input: Vec<Value> = case["input"].as_array().unwrap().clone();
        if input.is_empty() {
            // "no agy": ExternalRunner never started the host; the core's own check is
            // agy_missing_cli_never_starts_a_host.
            continue;
        }
        let (dir, extra) = (scratch("agy"), scratch("agy-extra"));
        let log = dir.join("agy.log");
        let whole = [
            ("FAKE_AGY", windows_env::node_command(&fixtures().join("fake-agy.mjs"), &dir, "agy").to_string_lossy().into_owned()),
            ("FIXTURE", fixtures().join(case["fixture"].as_str().unwrap()).to_string_lossy().into_owned()),
            ("LOG", log.to_string_lossy().into_owned()),
        ];
        let folders = [("EXTRA", extra.to_string_lossy().into_owned()), ("DIR", dir.to_string_lossy().into_owned())];
        input.iter_mut().for_each(|line| place(line, &whole, &folders));
        let calls = replay(input.into(), &path).await;
        let logged: Vec<Value> = std::fs::read_to_string(&log)
            .unwrap_or_default()
            .lines()
            .map(|l| serde_json::from_str::<Value>(l).unwrap())
            .filter(|m| m.get("argv").is_none())
            .collect();
        let logged = serde_json::to_string(&logged).unwrap().replace(&windows_env::in_json(dir.to_str().unwrap()), "DIR").replace(&windows_env::in_json(extra.to_str().unwrap()), "EXTRA");
        assert_eq!(serde_json::from_str::<Value>(&logged).unwrap(), case["log"], "{name}: agy received the same requests and answers");
        assert_eq!(normalized(&calls, &dir), json!(host_made(&case["calls"])), "{name}: the same hooks, in the same order");
        windows_env::remove_scratch(&dir);
        windows_env::remove_scratch(&extra);
    }
}

#[tokio::test]
async fn orcacode_replays_the_recorded_typescript_runner() {
    let recording = recording();
    let path = std::env::var("PATH").unwrap();
    let fake = recording["orcacodeFake"].as_str().unwrap();
    for case in recording["orcacode"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let dir = scratch("orca");
        let bin = dir.join("orca code bin").join("orcacode");
        std::fs::create_dir_all(bin.parent().unwrap()).unwrap();
        std::fs::write(&bin, fake.replace("__OUT__", &serde_json::to_string(dir.to_str().unwrap()).unwrap())).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        // Windows runs no shebang script: an orcacode.cmd beside it runs node on it there (ACH-601).
        let bin = windows_env::node_command(&bin, bin.parent().unwrap(), "orcacode");
        let mut input: Vec<Value> = case["input"].as_array().unwrap().clone();
        let whole = [("FAKE_ORCACODE", bin.to_string_lossy().into_owned())];
        let folders = [("DIR", dir.to_string_lossy().into_owned())];
        input.iter_mut().for_each(|line| place(line, &whole, &folders));
        let calls = replay(input.into(), &path).await;
        let ran: Value = serde_json::from_str(&std::fs::read_to_string(dir.join("run.json")).unwrap()).unwrap();
        let args: Vec<String> = serde_json::from_value(ran["args"].clone()).unwrap();
        let prompt = PathBuf::from(&args[args.iter().position(|a| a == "--prompt-file").unwrap() + 1]);
        let tmp = prompt.parent().unwrap().to_str().unwrap().to_string();
        assert!(!Path::new(&tmp).exists(), "{name}: the prompt folder is removed");
        // The prompt folder's files with "/", as the recording has them; the product joins them with
        // the platform's separator (ACH-601).
        let args: Vec<String> = args.iter().map(|a| if a.starts_with(&tmp) { a.replacen(&tmp, "TMP", 1).replace('\\', "/") } else { a.clone() }).collect();
        let ran = json!({ "args": args, "prompt": ran["prompt"], "mcp": ran["mcp"] });
        let ran: Value = serde_json::from_str(&serde_json::to_string(&ran).unwrap().replace(&windows_env::in_json(dir.to_str().unwrap()), "DIR")).unwrap();
        assert_eq!(ran, case["run"], "{name}: the same arguments, prompt and MCP config");
        assert_eq!(std::fs::read_to_string(dir.join("decision.txt")).unwrap(), case["decision"].as_str().unwrap(), "{name}: the same answer over stdin");
        assert_eq!(normalized(&calls, &dir), json!(host_made(&case["calls"])), "{name}: the same hooks, in the same order");
        windows_env::remove_scratch(&dir);
    }
}
