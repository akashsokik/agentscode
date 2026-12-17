//! ACH-560. Drive the turn loop without starting a provider.
use super::*;
use podcode_core::dreams::{homes::AgentHomes, Agent};

fn switch(actor: &mut Loop, to: &str) -> Result<(), (u16, String)> {
    let core = actor.core.clone();
    let mut store = core.store.try_lock().unwrap();
    let (reply, mut result) = oneshot::channel();
    actor.command(
        &mut store,
        Cmd::SwitchEngine {
            agent: "r".into(),
            change: json!({"to":to}),
            reply,
        },
    );
    drain(actor, &mut store);
    result.try_recv().unwrap()
}

#[tokio::test]
async fn all_engine_pairs_reset_runner_state_and_preserve_identity() {
    let engines = ["claude", "codex", "orcacode", "antigravity"];
    for from in engines {
        for to in engines {
            if from == to {
                continue;
            }
            let dir = turn_dir();
            let mut actor = boot(dir.path());
            let core = actor.core.clone();
            {
                let mut store = core.store.try_lock().unwrap();
                let agent = store.agent_mut("r").unwrap();
                for (k,v) in json!({"engine":from,"sessionId":"s1","sessionCwd":"old","threadUsage":{"input":10},"context":{"used":42},"model":"old","effort":"high","serviceTier":"fast","status":"error","error":"old","turns":3,"tokens":200,"costUsd":3.5,"instructions":"Always run the tests."}).as_object().unwrap() {
                    agent[k]=v.clone();
                }
            }
            switch(&mut actor, to).unwrap();
            let store = core.store.try_lock().unwrap();
            let a = store.agent("r").unwrap();
            assert_eq!(a["id"], "r");
            assert_eq!(a["name"], "Rex");
            assert_eq!(a["role"], "reviewer");
            assert_eq!(a["instructions"], "Always run the tests.");
            assert_eq!(a["engine"], to);
            assert_eq!(a["sessionId"], Value::Null);
            for field in ["sessionCwd", "threadUsage", "context", "serviceTier"] {
                assert!(a.get(field).is_none(), "{field}");
            }
            assert_eq!(a["status"], "idle");
            assert_eq!(a["error"], Value::Null);
            assert_eq!(a["model"], "");
            assert_eq!(a["effort"], "");
            assert_eq!(a["turns"], 3);
            assert_eq!(a["tokens"], 200);
            assert_eq!(a["costUsd"], 3.5);
            assert!(!actor.st.switching.contains("r"));
            assert!(actor.st.capture_inputs.as_ref().unwrap().is_empty());
            let transcript = entries(&actor);
            let changes: Vec<_> = transcript
                .iter()
                .filter(|e| e.get("engineSwitch").is_some())
                .collect();
            assert_eq!(changes.len(), 1);
            assert_eq!(changes[0]["kind"], "system");
            assert_eq!(changes[0]["engineSwitch"], json!({"from":from,"to":to}));
            assert_eq!(changes[0]["sessionStart"], true);
            if to == "codex" {
                assert_eq!(changes[0]["text"], "Switched to Codex, new session.");
            }
        }
    }
}
#[tokio::test]
async fn a_busy_or_reserved_switch_refuses_without_changing_the_session() {
    let dir = turn_dir();
    let mut actor = boot(dir.path());
    actor.st.switching.insert("r".into());
    let err = switch(&mut actor, "codex").unwrap_err();
    assert_eq!(err.0, 409);
    assert!(err.1.contains("already being switched"));
    actor.st.switching.remove("r");
    send(&mut actor, "still running", json!([]));
    let err = switch(&mut actor, "claude").unwrap_err();
    assert_eq!(err.0, 409);
    assert!(err.1.contains("middle of a turn"));
    assert_eq!(sent(&actor), ["still running"]);
    assert_eq!(
        actor.core.store.try_lock().unwrap().agent("r").unwrap()["engine"],
        "antigravity"
    );
    assert!(!entries(&actor)
        .iter()
        .any(|e| e.get("engineSwitch").is_some()));
}
#[tokio::test]
async fn a_second_switch_and_reboot_keep_the_original_handoff() {
    let dir = turn_dir();
    let mut actor = boot(dir.path());
    {
        let store = actor.core.store.try_lock().unwrap();
        for (id, kind, text) in [
            ("u", "user", "Fix the login bug in auth.ts."),
            (
                "a",
                "agent",
                "I traced it to the token refresh and fixed it.",
            ),
        ] {
            actor.add_entry(&store, "r", json!({"id":id,"kind":kind,"text":text}));
        }
    }
    let agent = Agent {
        id: "r".into(),
        name: "Rex".into(),
        instructions: String::new(),
    };
    let homes = AgentHomes::new(
        dir.path().join("agents"),
        Arc::new(crate::core_runtime::dreams::SystemClock),
    );
    switch(&mut actor, "codex").unwrap();
    let first = homes.handoff(&agent).unwrap().unwrap();
    assert_eq!(first["from"], "antigravity");
    assert_eq!(first["to"], "codex");
    let text = first["body"].as_str().unwrap();
    assert!(text.contains("You were asked: Fix the login bug in auth.ts."));
    assert!(text.contains("You replied: I traced it to the token refresh and fixed it."));
    switch(&mut actor, "claude").unwrap();
    drop(actor);
    let mut fresh = boot(dir.path());
    assert_eq!(
        fresh.core.store.try_lock().unwrap().agent("r").unwrap()["engine"],
        "claude"
    );
    let next = homes.handoff(&agent).unwrap().unwrap();
    assert_eq!(next["from"], first["from"]);
    assert_eq!(next["to"], "claude");
    assert_eq!(next["body"], first["body"]);
    // The capture hook intercepts raw input before prompt construction. Exercise
    // the normal preparation path with no engine installed so no CLI can run.
    let note = podcode_core::turns::handoff::handoff_note(
        "antigravity",
        "claude",
        next["body"].as_str().unwrap(),
    );
    assert!(note.contains("your engine was switched"));
    assert!(note.contains("Fix the login bug in auth.ts."));
    fresh.st.capture_inputs = None;
    send(&mut fresh, "Now add a test for it.", json!([]));
    assert!(homes.handoff(&agent).unwrap().is_none());
}

#[tokio::test]
async fn lifecycle_rejects_an_invalid_target_without_changing_the_agent() {
    use crate::core_runtime::lifecycle::update_agent;
    let dir = turn_dir();
    let issues = Arc::new(crate::core_runtime::issues::IssuesService::default());
    let comms = Arc::new(CommsService::new(issues.clone()));
    let turns = Arc::new(TurnsService::new(comms.clone(), issues.clone()));
    let core = Runtime::boot(dir.path(), vec![issues, comms, turns]).unwrap();
    core.presentation.set_engines_for_test(json!({"claude":{"available":false},"antigravity":{"available":true,"path":"/not-installed/agy","version":"1.0.0"}})).await;
    for (role, status, engine, code, fragment) in [
        ("dev", "idle", "claude", 400, "not installed"),
        ("dev", "idle", "gpt", 400, "Pick Claude Code"),
        ("dev", "idle", "antigravity", 400, "1.5.21 or newer"),
        ("super", "idle", "antigravity", 400, "Antigravity"),
        ("dev", "working", "claude", 409, "middle of a turn"),
        ("dev", "waiting", "claude", 409, "middle of a turn"),
    ] {
        let before = {
            let mut store = core.store.lock().await;
            let a = store.agent_mut("r").unwrap();
            a["engine"] = json!("codex");
            a["role"] = json!(role);
            a["status"] = json!(status);
            a["sessionId"] = json!("keep");
            a.clone()
        };
        let err = update_agent(&core, "r", &json!({"engine":engine}))
            .await
            .unwrap_err();
        assert_eq!(err.status, code, "{}", err.error);
        assert!(err.error.contains(fragment), "{}", err.error);
        assert_eq!(core.store.lock().await.agent("r").unwrap(), &before);
    }
    core.shutdown();
}

#[test]
fn only_the_latest_session_is_handed_off_in_order_and_within_budget() {
    use podcode_core::turns::handoff::{
        handoff_body, handoff_note, last_session, Held, HANDOFF_MAX,
    };
    let entries = [
        json!({"kind":"user","text":"An older session."}),
        json!({"kind":"system","text":"Started a fresh session.","sessionStart":true}),
        json!({"kind":"user","text":"First ask."}),
        json!({"kind":"turn","text":""}),
        json!({"kind":"tool","text":"ran ls"}),
        json!({"kind":"agent","text":"First reply."}),
        json!({"kind":"peer","peer":{"fromName":"Lux","text":"Check the lease rule."}}),
    ];
    assert_eq!(
        last_session(&entries)[0]["text"],
        "Started a fresh session."
    );
    let issue = Held {
        key: "ACH-1".into(),
        title: "Fix it".into(),
        status: "in_progress".into(),
    };
    assert_eq!(
        handoff_body(
            &entries,
            Some("Half done."),
            &[issue],
            Some("feat/ACH-1-fix")
        ),
        [
            "Where it had got to: Half done.",
            "Issues you hold: ACH-1 (in progress) Fix it.",
            "Your branch: feat/ACH-1-fix.",
            "Its last messages, oldest first:",
            "- You were asked: First ask.",
            "- You replied: First reply.",
            "- Lux wrote: Check the lease rule.",
        ]
        .join("\n")
    );
    assert_eq!(handoff_body(&[], None, &[], None), "It had no messages.");
    let long: Vec<_> = (0..200)
        .map(|i| {
            json!({
                "kind": if i % 2 == 0 {"user"} else {"agent"},
                "text": format!("Message {i} {}", "x".repeat(500))
            })
        })
        .collect();
    let body = handoff_body(&long, None, &[], None);
    assert!(body.encode_utf16().count() <= HANDOFF_MAX);
    let omitted = body
        .lines()
        .nth(1)
        .unwrap()
        .strip_prefix("- (")
        .unwrap()
        .strip_suffix(" earlier messages left out)")
        .unwrap()
        .parse::<usize>()
        .unwrap();
    assert_eq!(omitted + body.lines().skip(2).count(), 200);
    assert!(body
        .lines()
        .last()
        .unwrap()
        .starts_with("- You replied: Message 199 x"));
    assert!(body.ends_with('…'));
    assert!(!body.contains("Message 0 "));
    let note = handoff_note("claude", "antigravity", &body);
    assert!(note.starts_with("PodCode note, not a new instruction from the user: your engine was switched, so this is a fresh session on Antigravity. Your last session ran on Claude Code"));
    assert!(note.encode_utf16().count() <= HANDOFF_MAX + 800);
}
