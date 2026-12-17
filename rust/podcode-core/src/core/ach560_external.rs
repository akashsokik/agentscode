//! Test the provider's actual stdio framing without launching an engine. The child
//! only echoes lines. Replies from the original fake host enter through dispatch.
use super::*;
use crate::core_runtime::turns::Cmd;
use std::time::Duration;

struct Runner {
    provider: Provider,
    cx: TurnContext,
    tx: Back,
    rx: mpsc::UnboundedReceiver<Cmd>,
    events: Vec<Event>,
    _dir: tempfile::TempDir,
}

impl Runner {
    fn new() -> Self {
        Self::for_engine("codex")
    }
    fn for_engine(engine: &str) -> Self {
        let dir = tempfile::tempdir().unwrap();
        #[cfg(unix)]
        let binary = PathBuf::from("/bin/cat");
        #[cfg(windows)]
        let binary = {
            let path = dir.path().join("echo.cmd");
            std::fs::write(&path, r#"@powershell.exe -NoProfile -NonInteractive -Command "while ($null -ne ($line = [Console]::ReadLine())) { [Console]::WriteLine($line) }""#).unwrap();
            path
        };
        let (tx, rx) = mpsc::unbounded_channel();
        let provider = Provider::new("a1", 1, "/w", Some(binary), engine);
        let cx = TurnContext {
            agent: json!({"id":"a1","engine":engine,"role":"dev","autonomy":"edits","model":"gpt-6","threadUsage":{"thread":"thread-1","usage":{"inputTokens":1,"outputTokens":1,"cacheReadTokens":0,"cacheWriteTokens":0}}}),
            bin: Some("/usr/bin/codex".into()),
            cwd: "/w".into(),
            env: vec![],
            token: Some("tok".into()),
            mcp: McpLaunch {
                command: "podcode-mcp".into(),
                args: vec![],
                env: vec![],
                tools_url: "http://127.0.0.1:4321/api/comms".into(),
                unavailable: None,
            },
            instructions: "INSTRUCTIONS".into(),
            prepared: String::new(),
            directories: vec![],
            orcacode_windows: json!({}),
            claude: None,
        };
        Self {
            provider,
            cx,
            tx,
            rx,
            events: vec![],
            _dir: dir,
        }
    }
    fn send(&mut self, text: &str) {
        let input = Input {
            text: text.into(),
            task: Some(json!({"summary":"task one"})),
            images: None,
        };
        self.cx.prepared = format!("PREPARED {text}");
        self.provider
            .send(input, &self.cx, &self.tx, &mut self.events);
    }
    fn receive(&mut self, message: Value) {
        self.provider.dispatch(
            self.provider.host.as_ref().unwrap().id,
            &message,
            &mut self.events,
        );
    }
    async fn next(&mut self) -> Cmd {
        tokio::time::timeout(Duration::from_secs(10), self.rx.recv())
            .await
            .expect("host command timed out")
            .expect("host command channel closed")
    }
    async fn frame(&mut self, kind: &str) -> Value {
        let Cmd::Line { msg, .. } = self.next().await else {
            panic!("expected a {kind} frame")
        };
        assert_eq!(msg["t"], kind);
        msg
    }
    async fn close(mut self) {
        self.provider.dispose();
        // Reading through EOF also catches any unexpected extra hello, turn or interrupt.
        assert!(matches!(
            self.next().await,
            Cmd::Exited { code: Some(0), .. }
        ));
    }
}

#[tokio::test]
async fn handshake_turn_spec_and_hook_order() {
    let mut r = Runner::new();
    r.send("Fix it");
    assert!(r.provider.busy());
    r.frame("hello").await;
    let frame = r.frame("turn").await;
    assert_eq!(frame["runner"], "a1");
    let turn = &frame["turn"];
    assert_eq!(turn["prompt"], "INSTRUCTIONS\n\n---\n\nPREPARED Fix it");
    assert_eq!(turn["bin"], "/usr/bin/codex");
    assert_eq!(turn["model"], "gpt-6");
    assert_eq!(turn["env"]["NO_COLOR"], "1");
    assert_eq!(turn["mcpServers"].as_array().unwrap().len(), 1);
    assert_eq!(turn["mcpServers"][0]["name"], "podcode");
    assert_eq!(turn["mcpServers"][0]["toolTimeoutSec"], 340);
    assert_eq!(turn["previousThreadUsage"]["thread"], "thread-1");
    let tool = json!({"id":"k-1","kind":"tool","text":"","tool":{"name":"Shell","summary":"ls","status":"running"}});
    let agent = json!({"id":"k-2","kind":"agent","text":"Done: RED Fix it"});
    let result = json!({"ok":true,"summary":"Done","tokens":5,"usage":{"inputTokens":1,"outputTokens":4,"cacheReadTokens":0,"cacheWriteTokens":0}});
    for m in [
        json!({"t":"processStarted","pid":4242,"longLived":false}),
        json!({"t":"session","id":"thread-1"}),
        json!({"t":"activity","text":"Thinking"}),
        json!({"t":"entry","entry":tool}),
        json!({"t":"touched","paths":["/x"]}),
        json!({"t":"entry","entry":agent}),
        json!({"t":"turnEnd","result":result}),
    ] {
        r.receive(m);
    }
    let mut expected = result.as_object().unwrap().clone();
    expected.insert("pending".into(), json!(0));
    assert_eq!(
        r.events,
        vec![
            Event::TurnStart(Some(json!({"summary":"task one"}))),
            Event::ProcessStarted(json!(4242), json!(false)),
            Event::Session(json!("thread-1")),
            Event::Activity("Thinking".into()),
            Event::Entry(tool),
            Event::Touched(json!(["/x"])),
            Event::Entry(agent),
            Event::TurnEnd(expected),
            Event::Ready
        ]
    );
    assert!(!r.provider.busy());
    r.close().await;
}

#[tokio::test]
async fn queued_prompts_use_one_host_and_resume_in_order() {
    let mut r = Runner::new();
    r.cx.agent["sessionId"] = json!("thread-1");
    r.cx.token = None;
    for text in ["one", "two", "three"] {
        r.send(text);
    }
    r.frame("hello").await;
    for (text, pending) in [("one", 2), ("two", 1), ("three", 0)] {
        let frame = r.frame("turn").await;
        assert_eq!(frame["turn"]["prompt"], format!("PREPARED {text}"));
        r.receive(json!({"t":"turnEnd","result":{"ok":true}}));
        assert!(
            matches!(r.events.as_slice(),[Event::TurnStart(_),Event::TurnEnd(result),Event::Ready] if result["pending"]==pending)
        );
        r.events.clear();
        if let Some(input) = r.provider.take_queued() {
            r.cx.prepared = format!("PREPARED {}", input.text);
            r.provider.send(input, &r.cx, &r.tx, &mut r.events);
        }
    }
    r.close().await;
}

#[tokio::test]
async fn interrupt_clears_the_queue_and_reports_stopped() {
    let mut r = Runner::new();
    r.send("one");
    r.send("two");
    r.frame("hello").await;
    r.frame("turn").await;
    r.receive(json!({"t":"touched","paths":["/x"]}));
    r.provider.interrupt(false);
    assert_eq!(r.frame("interrupt").await["runner"], "a1");
    r.receive(json!({"t":"turnEnd","result":{"ok":false,"stopped":true,"summary":""}}));
    assert!(
        matches!(r.events.as_slice(),[Event::TurnStart(_),Event::Touched(_),Event::TurnEnd(result),Event::Ready] if json!(result)==json!({"ok":false,"stopped":true,"summary":"","pending":0}))
    );
    assert!(r.provider.take_queued().is_none());
    r.close().await;
}

#[tokio::test]
async fn host_exit_and_missing_cli_finish_the_turn() {
    let mut r = Runner::new();
    r.send("go");
    r.frame("hello").await;
    r.frame("turn").await;
    let process = r.provider.host.as_ref().unwrap().id;
    r.provider.exited(process, Some(3), "", &mut r.events);
    assert!(
        matches!(r.events.as_slice(),[Event::TurnStart(_),Event::TurnEnd(result),Event::Ready] if result["ok"]==false && result["error"].as_str().unwrap().contains("Rust engine host stopped (code 3)"))
    );
    assert!(matches!(r.next().await, Cmd::Exited { .. }));
    let mut absent = Runner::new();
    absent.cx.bin = None;
    absent.send("go");
    assert!(
        matches!(absent.events.as_slice(),[Event::TurnStart(_),Event::TurnEnd(result),Event::Ready] if result["error"].as_str().unwrap().contains("Codex CLI was not found"))
    );
    assert!(absent.provider.host.is_none());
}

// The turn-loop test owns the manager side. Capture only the outgoing host frames.
impl Provider {
    pub(crate) fn record_approval_frames(&mut self) -> mpsc::UnboundedReceiver<String> {
        let (stdin, rx) = mpsc::unbounded_channel();
        self.host = Some(HostProc {
            pid: None,
            id: 7,
            stdin,
            stderr: Default::default(),
        });
        rx
    }
}

#[test]
fn engine_selection_and_missing_host() {
    let dir = tempfile::tempdir().unwrap();
    let (defaults, warning) = crate::switches::read(dir.path());
    assert!(warning.is_none());
    assert!(defaults.engines.is_empty());
    std::fs::write(
        dir.path().join("rust.json"),
        r#"{"engines":{"codex":"rust","claude":"rust","orcacode":"rust"}}"#,
    )
    .unwrap();
    let (settings, warning) = crate::switches::read(dir.path());
    assert!(warning.is_none());
    for engine in ["codex", "claude", "orcacode"] {
        assert_eq!(settings.engines[engine], "rust");
    }
    assert!(!settings.engines.contains_key("antigravity"));
    let mut r = Runner::new();
    r.provider.binary = None;
    r.send("go");
    assert!(r.provider.host.is_none());
    assert!(
        matches!(r.events.as_slice(),[Event::TurnStart(_),Event::TurnEnd(result),Event::Ready] if result["ok"]==false && result["error"].as_str().unwrap().contains("podcode-engines was not found"))
    );
}

#[tokio::test]
async fn claude_reuses_its_session_until_project_folders_change() {
    let mut r = Runner::for_engine("claude");
    r.cx.bin = Some("/usr/local/bin/claude".into());
    r.cx.agent =
        json!({"id":"a1","engine":"claude","role":"dev","autonomy":"ask","projectIds":null});
    r.cx.cwd = "/data/agents/a1".into();
    r.cx.token = Some("tok-123".into());
    r.cx.directories = vec!["/work/web".into(), "/work/api".into()];
    for turn in 0..3 {
        if turn == 2 {
            r.cx.directories.push("/work/docs".into());
        }
        let starting = r.provider.claude_needs_start(&r.cx.directories);
        assert_eq!(starting, turn != 1);
        r.cx.claude=starting.then(||json!({"additionalDirectories":r.cx.directories,"appendSystemPrompt":"[built by the manager]"}));
        r.send("Add a health check");
        if turn == 0 {
            r.frame("hello").await;
        }
        if turn == 2 {
            r.frame("close").await;
        }
        let frame = r.frame("turn").await;
        let spec = &frame["turn"];
        assert_eq!(spec["cwd"], r.cx.cwd);
        assert_eq!(
            spec["claude"]["additionalDirectories"],
            json!(r.cx.directories)
        );
        assert_eq!(
            spec["claude"]["appendSystemPrompt"],
            "[built by the manager]"
        );
        assert_eq!(spec["mcpServers"].as_array().unwrap().len(), 1);
        assert_eq!(spec["mcpServers"][0]["name"], "podcode");
        assert_eq!(spec["mcpServers"][0]["env"]["PODCODE_TOKEN"], "tok-123");
        assert_eq!(spec["prompt"], "PREPARED Add a health check");
        r.receive(json!({"t":"processStarted","pid":4242,"longLived":true}));
        r.receive(json!({"t":"session","id":"session-1"}));
        r.receive(json!({"t":"entry","entry":{"id":"e1","kind":"agent","text":"All done."}}));
        r.receive(json!({"t":"turnEnd","result":{"ok":true,"summary":"All done.","costUsd":0.02}}));
        assert!(
            matches!(r.events.as_slice(),[Event::TurnStart(_),Event::ProcessStarted(pid,_),Event::Session(id),Event::Entry(entry),Event::TurnEnd(result),Event::Ready]
            if pid==4242 && id=="session-1" && entry["kind"]=="agent" && result["ok"]==true && result["summary"]=="All done." && result["costUsd"]==0.02),
            "{:?}",
            r.events
        );
        r.events.clear();
    }
    r.provider.dispose();
    r.frame("close").await;
    assert!(matches!(r.next().await, Cmd::Exited { code: Some(0), .. }));
}

#[tokio::test]
async fn agy_builds_fresh_and_resumed_prompts_and_filters_folders() {
    for configured in [false, true] {
        let mut r = Runner::for_engine("antigravity");
        r.cx.agent["autonomy"] = json!(if configured { "edits" } else { "ask" });
        r.cx.agent["model"] = json!(if configured { "gemini-4-hydrogen" } else { "" });
        r.cx.agent["effort"] = json!(if configured { "high" } else { "max" });
        r.cx.bin = Some("agy".into());
        r.cx.instructions = "FULL INSTRUCTIONS".into();
        r.cx.token = Some("tok-secret-1".into());
        r.cx.directories = vec!["/no/such/folder".into(), "relative".into()];
        if configured {
            r.cx.directories
                .push(r._dir.path().to_str().unwrap().into());
        }
        r.send("Do the thing.");
        r.frame("hello").await;
        let frame = r.frame("turn").await;
        let spec = &frame["turn"];
        assert_eq!(
            spec["mcpServers"][0]["env"]["PODCODE_TOKEN"],
            "tok-secret-1"
        );
        assert_eq!(
            spec["antigravity"]["freshPrompt"],
            format!("FULL INSTRUCTIONS\n{ANTIGRAVITY_COMMS_NOTE}\n\n---\n\nPREPARED Do the thing.")
        );
        assert_eq!(
            spec["prompt"],
            format!(
                "{}\n{ANTIGRAVITY_COMMS_NOTE}\n\nPREPARED Do the thing.",
                comms_instructions()
            )
        );
        if configured {
            assert_eq!(spec["directories"], json!([r._dir.path()]));
            assert_eq!(spec["model"], "gemini-4-hydrogen");
            assert_eq!(spec["antigravity"]["mode"], "accept-edits");
            assert_eq!(spec["antigravity"]["thoughtLevel"], "high");
        } else {
            assert_eq!(spec["directories"], json!([]));
            assert_eq!(spec["antigravity"]["mode"], "default");
            assert!(spec["antigravity"].get("thoughtLevel").is_none());
        }
        r.receive(json!({"t":"turnEnd","result":{"ok":true}}));
        r.receive(json!({"t":"ready"}));
        assert!(!r.provider.busy());
        r.close().await;
    }
}

#[tokio::test]
async fn agy_missing_cli_never_starts_a_host() {
    let mut r = Runner::for_engine("antigravity");
    r.cx.bin = None;
    r.send("Do the thing.");
    assert!(
        matches!(r.events.as_slice(),[Event::TurnStart(_),Event::TurnEnd(result),Event::Ready] if result["error"]==ANTIGRAVITY_NOT_INSTALLED)
    );
    assert!(r.provider.host.is_none());
}
