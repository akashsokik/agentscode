//! Replay the original Antigravity recordings over the real Rust host's stdio protocol.
//! Only the bundled fake CLI is launched. Ready must follow turnEnd and child cleanup.
use serde_json::{json, Value};
#[path = "support/windows_env.rs"]
mod windows_env;
use windows_env::with_windows_env;
use std::{path::Path, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::Command,
    time::{sleep, timeout},
};

const SIGN_IN: &str = "Antigravity is not signed in. Run `agy` in a terminal once and sign in with Google, then send the message again.";

#[derive(Default)]
struct Scenario<'a> {
    session: Option<&'a str>,
    ignore_cancel: bool,
    interrupt: bool,
    step_ms: Option<u64>,
    delay_approval: bool,
    /// Answer each approval at once with allow_once.
    answer: bool,
    configured: bool,
}

struct Trace {
    requests: Vec<Value>,
    events: Vec<Value>,
    result: Value,
}

impl Trace {
    fn method(&self, name: &str) -> Vec<&Value> {
        self.requests
            .iter()
            .filter(|m| m["method"] == name)
            .collect()
    }
    fn error(&self) -> &str {
        assert_eq!(self.result["ok"], false);
        self.result["error"].as_str().unwrap()
    }
}

/// One per call in this process: the clock here ticks in microseconds, so two folders made close
/// together would otherwise get the same name (ACH-583).
static FOLDERS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
fn folder_number() -> usize {
    FOLDERS.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
}

async fn replay(name: &str, options: Scenario<'_>) -> Trace {
    let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/fixtures/antigravity");
    let dir = std::env::temp_dir().join(format!(
        "ach560-{name}-{}-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos(),
        folder_number()
    ));
    std::fs::create_dir(&dir).unwrap();
    let log = dir.join("requests.jsonl");
    // The fake agy only appends to this file: under load the initialize timeout can end it before it
    // has made the file, so it is there from the start (Rhea, ACH-583 review).
    std::fs::write(&log, "").unwrap();
    let fake = fixtures.join("fake-agy.mjs");
    #[cfg(windows)]
    let fake = {
        let cmd = dir.join("agy.cmd");
        std::fs::write(&cmd, format!("@node \"{}\" %*\r\n", fake.display())).unwrap();
        cmd
    };
    let mut env = with_windows_env(json!({"PATH":std::env::var("PATH").unwrap(), "FAKE_AGY_LOG":log,
        "FAKE_AGY_FIXTURE": fixtures.join(format!("synthetic-{name}.ndjson"))}));
    if name == "turn" || name == "resume-permission-cancel" {
        env["FAKE_AGY_FIXTURE"] = json!(fixtures.join(format!("{name}.ndjson")));
        if options.interrupt {
            env["FAKE_AGY_PROMPT"] = json!("1");
        }
    }
    if options.ignore_cancel {
        env["FAKE_AGY_IGNORE_CANCEL"] = json!("1");
    }
    if let Some(ms) = options.step_ms {
        env["FAKE_AGY_STEP_MS"] = json!(ms.to_string());
    }
    let mut host = Command::new(env!("CARGO_BIN_EXE_podcode-engines"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut input = host.stdin.take().unwrap();
    let mut lines = BufReader::new(host.stdout.take().unwrap()).lines();
    let mut turn = json!({"t":"turn","runner":"a1","turn":{
        "engine":"antigravity","bin":fake,"cwd":dir,"env":env,"sessionId":options.session,
        "prompt":"Resume only","antigravity":{"mode":"default","freshPrompt":"FULL INSTRUCTIONS\n\n---\n\nDo the thing.",
        "startMs":if name=="hang-start"{300}else{10000},
        "watchdogMs":if options.interrupt{10000}else{300},"cancelMs":if options.ignore_cancel{300}else{2000}}
    }});
    if name == "turn" {
        let spec = &mut turn["turn"];
        let reference: Value =
            serde_json::from_str(include_str!("../../podcode-core/protocols/reference.json"))
                .unwrap();
        spec["antigravity"]["freshPrompt"] = json!(format!(
            "FULL INSTRUCTIONS\n{}\n\n---\n\nDo the thing.",
            reference["antigravityNote"].as_str().unwrap()
        ));
        spec["antigravity"]["watchdogMs"] = json!(10000);
        spec["mcpServers"] = json!([{"name":"podcode","command":"podcode-mcp","args":[],"env":{"PODCODE_TOKEN":"tok-secret-1"}}]);
        if options.configured {
            spec["antigravity"]["mode"] = json!("accept-edits");
            spec["antigravity"]["thoughtLevel"] = json!("high");
            spec["model"] = json!("gemini-4-hydrogen");
            spec["directories"] = json!([dir]);
        }
    }
    let mut events = Vec::new();
    let mut result = None;
    let replay_turn = async {
        input
            .write_all(format!("{}\n{turn}\n", json!({"t":"hello","protocol":1})).as_bytes())
            .await
            .unwrap();
        let mut interrupted = false;
        loop {
            let line = lines
                .next_line()
                .await
                .unwrap()
                .expect("host exited before ready");
            let event: Value = serde_json::from_str(&line).unwrap();
            match event["t"].as_str().unwrap() {
                "hello" => assert_eq!(event["protocol"], 1),
                "control" => {
                    assert!(options.delay_approval || options.answer, "unexpected approval: {event}");
                    if options.delay_approval {
                        sleep(Duration::from_millis(700)).await;
                    }
                    let reply = json!({"t":"control.result","runner":"a1","id":event["id"],"response":{"kind":"allow_once"}});
                    input
                        .write_all(format!("{reply}\n").as_bytes())
                        .await
                        .unwrap();
                }
                "entry"
                    if options.interrupt && !interrupted && event["entry"]["kind"] == "agent" =>
                {
                    interrupted = true;
                    input
                        .write_all(b"{\"t\":\"interrupt\",\"runner\":\"a1\"}\n")
                        .await
                        .unwrap();
                }
                "turnEnd" => assert!(result.replace(event["result"].clone()).is_none()),
                "ready" => {
                    assert!(result.is_some());
                    assert_eq!(interrupted, options.interrupt);
                    break;
                }
                _ => {}
            }
            events.push(event);
        }
        drop(input);
        assert!(host.wait().await.unwrap().success());
    };
    timeout(Duration::from_secs(20), replay_turn)
        .await
        .unwrap_or_else(|_| panic!("{name} failed to finish"));
    let requests = std::fs::read_to_string(log)
        .unwrap()
        .lines()
        .map(|s| serde_json::from_str(s).unwrap())
        .collect();
    if name == "turn" {
        let log: &Vec<Value> = &requests;
        let made = log.iter().find(|m| m["method"] == "session/new").unwrap();
        assert_eq!(made["params"]["cwd"], json!(dir));
        if options.configured {
            assert_eq!(made["params"]["additionalDirectories"], json!([dir]));
        } else {
            assert!(made["params"].get("additionalDirectories").is_none());
        }
    }
    std::fs::remove_dir_all(dir).unwrap();
    Trace {
        requests,
        events,
        result: result.unwrap(),
    }
}

#[tokio::test]
async fn mode_refused_before_prompt() {
    let t = replay("mode-refused", Scenario::default()).await;
    assert!(t.method("session/prompt").is_empty());
    assert!(t.error().contains("unknown mode"));
}

#[tokio::test]
async fn signed_out_never_logs_in() {
    let t = replay("not-signed-in", Scenario::default()).await;
    assert!(t.error().starts_with(SIGN_IN));
    assert!(t.method("authenticate").is_empty());
    assert!(!t.requests[0]["argv"]
        .as_array()
        .unwrap()
        .contains(&json!("--login")));
    assert!(t.method("session/prompt").is_empty());
}

#[tokio::test]
async fn provider_error_preserves_message() {
    let t = replay("error", Scenario::default()).await;
    assert_eq!(
        t.error(),
        "Internal error: model overloaded, try again later"
    );
    assert!(t.result.get("stopped").is_none());
}

#[tokio::test]
async fn only_missing_sessions_restart_with_fresh_instructions() {
    let t = replay(
        "missing-session",
        Scenario {
            session: Some("gone-session"),
            ..Default::default()
        },
    )
    .await;
    assert_eq!(
        t.requests
            .iter()
            .filter_map(|v| v["method"].as_str())
            .take(3)
            .collect::<Vec<_>>(),
        ["initialize", "session/resume", "session/new"]
    );
    assert_eq!(
        t.events
            .iter()
            .filter(|e| e["t"] == "session")
            .map(|e| &e["id"])
            .collect::<Vec<_>>(),
        ["fresh-session-2"]
    );
    assert!(t.events.iter().any(|e| e["entry"]["kind"] == "system"
        && e["entry"]["text"]
            .as_str()
            .unwrap()
            .contains("no longer has the last session")));
    assert!(t.method("session/prompt")[0]["params"]["prompt"][0]["text"]
        .as_str()
        .unwrap()
        .starts_with("FULL INSTRUCTIONS"));
    assert_eq!(t.result["ok"], true);
    let t = replay(
        "resume-auth",
        Scenario {
            session: Some("kept-session"),
            ..Default::default()
        },
    )
    .await;
    assert!(t.method("session/new").is_empty());
    assert!(!t.events.iter().any(|e| e["t"] == "session"));
    assert!(t.error().starts_with(SIGN_IN));
}

#[tokio::test]
async fn initialize_timeout() {
    let t = replay("hang-start", Scenario::default()).await;
    assert_eq!(t.error(),"agy did not answer (see google-antigravity/antigravity-cli#318); update it with `agy update`.");
}

#[tokio::test]
async fn stalled_prompt_cancels_before_kill() {
    for ignore_cancel in [false, true] {
        let t = replay(
            "hang-prompt",
            Scenario {
                ignore_cancel,
                ..Default::default()
            },
        )
        .await;
        assert_eq!(t.method("session/cancel").len(), 1);
        assert_ne!(t.result["stopped"], true);
        assert!(t.error().contains("made no progress"));
    }
}

#[tokio::test]
async fn explicit_stop_survives_unanswered_cancel() {
    let t = replay(
        "hang-prompt",
        Scenario {
            ignore_cancel: true,
            interrupt: true,
            ..Default::default()
        },
    )
    .await;
    assert_eq!(t.method("session/cancel").len(), 1);
    assert_eq!(t.result["stopped"], true);
}

#[tokio::test]
async fn approval_wait_pauses_watchdog() {
    let t = replay(
        "permissions",
        Scenario {
            delay_approval: true,
            ..Default::default()
        },
    )
    .await;
    assert_eq!(t.events.iter().filter(|e| e["t"] == "control").count(), 2);
    assert!(t.method("session/cancel").is_empty());
    assert_eq!(t.result["ok"], true);
}

#[tokio::test]
async fn schedule_tool_cancels_prompt() {
    let t = replay("schedule", Scenario::default()).await;
    assert_eq!(t.method("session/cancel").len(), 1);
    assert!(t
        .error()
        .contains("Antigravity called its own schedule tool"));
}

#[tokio::test]
async fn steady_progress_resets_watchdog() {
    let t = replay(
        "steady",
        Scenario {
            step_ms: Some(120),
            ..Default::default()
        },
    )
    .await;
    assert!(t.method("session/cancel").is_empty());
    assert_eq!(t.result["ok"], true);
    assert_eq!(t.result["summary"], "1\n2\n3\n4\n5\n6\n7\n8\n");
}

#[tokio::test]
async fn recorded_session_preserves_mcp_output_and_usage() {
    let t = replay("turn", Scenario::default()).await;
    assert_eq!(t.requests[0]["argv"], json!(["acp"]));
    let methods: Vec<_> = t
        .requests
        .iter()
        .filter_map(|m| m["method"].as_str())
        .collect();
    assert_eq!(
        methods,
        [
            "initialize",
            "session/new",
            "session/set_config_option",
            "session/prompt"
        ]
    );
    assert_eq!(
        t.method("initialize")[0]["params"],
        json!({"protocolVersion":1,"clientCapabilities":{"fs":{"readTextFile":false,"writeTextFile":false},"terminal":false}})
    );
    let server = &t.method("session/new")[0]["params"]["mcpServers"][0];
    assert_eq!(server["name"], "podcode");
    assert_eq!(server["args"], json!([]));
    assert!(server["env"]
        .as_array()
        .unwrap()
        .iter()
        .any(|e| e["name"] == "PODCODE_TOKEN" && e["value"] == "tok-secret-1"));
    assert!(!t.requests[0]["argv"].to_string().contains("tok-secret-1"));
    let config = &t.method("session/set_config_option")[0]["params"];
    assert_eq!(config["configId"], "mode");
    assert_eq!(config["value"], "default");
    let prompt = t.method("session/prompt")[0]["params"]["prompt"][0]["text"]
        .as_str()
        .unwrap();
    assert!(prompt
        .starts_with("FULL INSTRUCTIONS\nIn Antigravity, PodCode's tools are named mcp_podcode_"));
    assert!(prompt.ends_with("---\n\nDo the thing."));
    let sessions: Vec<_> = t
        .events
        .iter()
        .filter(|e| e["t"] == "session")
        .map(|e| &e["id"])
        .collect();
    assert_eq!(
        sessions,
        vec![&json!("74b6900e-5122-4fa5-91f2-33ad2f142c45")]
    );
    let last = |kind: &str| {
        t.events
            .iter()
            .rfind(|e| e["t"] == "entry" && e["entry"]["kind"] == kind)
            .unwrap()["entry"]
            .clone()
    };
    let tool = &last("tool")["tool"];
    assert_eq!(tool["name"], "Read");
    assert_eq!(tool["status"], "ok");
    assert!(tool["output"].as_str().unwrap().contains("hello from fen"));
    // The recording's location is a POSIX path; on Windows it is listed on the folder's drive (ACH-602).
    let touched: Vec<Value> = t.events.iter().filter(|e| e["t"] == "touched").map(|e| json!(["touched", e["paths"]])).collect();
    let touched = windows_env::touched_as_recorded(json!(touched));
    assert!(touched.as_array().unwrap().iter().any(|call| call[1].as_array().unwrap().contains(&json!("/work/demo/note.txt"))), "{touched}");
    assert_eq!(last("agent")["text"], "hello from fen");
    assert_eq!(t.result["ok"], true);
    assert_eq!(t.result["summary"], "hello from fen");
    assert_eq!(
        t.result["usage"],
        json!({"inputTokens":16788,"outputTokens":99,"cacheReadTokens":12535,"cacheWriteTokens":0})
    );
    assert_eq!(t.result["tokens"], 29422);
    assert!(t.result.get("costUsd").is_none());
    let c = t.events.iter().rfind(|e| e["t"] == "context").unwrap();
    assert_eq!(c["used"], 14768);
    assert_eq!(c["window"], 1048576);
}

#[tokio::test]
async fn recorded_session_configures_model_and_thinking_level() {
    let t = replay(
        "turn",
        Scenario {
            configured: true,
            ..Default::default()
        },
    )
    .await;
    assert_eq!(t.requests[0]["argv"], json!(["acp"]));
    let configs: Vec<_> = t
        .method("session/set_config_option")
        .into_iter()
        .map(|m| {
            format!(
                "{}={}",
                m["params"]["configId"].as_str().unwrap(),
                m["params"]["value"].as_str().unwrap()
            )
        })
        .collect();
    assert_eq!(
        configs,
        [
            "mode=accept-edits",
            "model=gemini-4-hydrogen",
            "thought_level=high"
        ]
    );
}

#[tokio::test]
async fn interrupted_recording_cancels_the_resumed_session() {
    let session = "74b6900e-5122-4fa5-91f2-33ad2f142c45";
    let t = replay(
        "resume-permission-cancel",
        Scenario {
            session: Some(session),
            interrupt: true,
            ..Default::default()
        },
    )
    .await;
    let cancel = t.method("session/cancel");
    assert_eq!(cancel.len(), 1);
    assert_eq!(cancel[0]["params"]["sessionId"], session);
    assert_eq!(t.result["stopped"], true);
    assert_eq!(t.result["ok"], false);
    assert!(t.result.get("error").is_none());
}

/// ACH-560: antigravity.test.ts "a resume in a new process": the saved session resumes, its one
/// command is asked about, and the host does not announce the session again.
#[tokio::test]
async fn resumed_recording_asks_once_and_is_not_announced_again() {
    let session = "74b6900e-5122-4fa5-91f2-33ad2f142c45";
    let t = replay(
        "resume-permission-cancel",
        Scenario {
            session: Some(session),
            answer: true,
            ..Default::default()
        },
    )
    .await;
    assert_eq!(t.method("session/resume")[0]["params"]["sessionId"], session);
    assert_eq!(t.events.iter().filter(|e| e["t"] == "control").count(), 1);
    assert_eq!(t.result["ok"], true);
    assert!(
        !t.events.iter().any(|e| e["t"] == "session"),
        "a resumed session is not announced again"
    );
}
