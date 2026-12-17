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
            core.store.try_lock().unwrap().agent_mut("r").unwrap()["engine"] = json!(from);
            send(&mut actor, "First turn.", json!([]));
            complete(&mut actor);
            let previous = actor.st.runner_ids["r"];
            {
                let mut store = core.store.try_lock().unwrap();
                let agent = store.agent_mut("r").unwrap();
                for (k,v) in json!({"engine":from,"sessionId":"s1","sessionCwd":"old","threadUsage":{"input":10},"context":{"used":42},"model":"old","effort":"high","serviceTier":"fast","status":"error","error":"old","turns":3,"tokens":200,"costUsd":3.5,"instructions":"Always run the tests."}).as_object().unwrap() {
                    agent[k]=v.clone();
                }
            }
            switch(&mut actor, to).unwrap();
            assert!(!actor.rt.scoped.contains_key("r"));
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
            assert_eq!(sent(&actor), ["First turn."]);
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
            drop(store);
            capture_prepared(&mut actor);
            send(&mut actor, "Carry on.", json!([]));
            assert_ne!(actor.st.runner_ids["r"], previous);
            let cx = &actor.st.capture_contexts.as_ref().unwrap()[0];
            assert_eq!(cx.agent["engine"], to);
            assert_eq!(
                cx.bin.as_deref(),
                actor.engines.as_ref().unwrap()[to]["path"].as_str()
            );
            assert_eq!(cx.agent["sessionId"], Value::Null);
            complete(&mut actor);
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
    assert_eq!(err.1,"Rex is in the middle of a turn. Switching its engine begins a fresh session, so wait until it finishes, or stop it.");
    assert!(actor.rt.scoped["r"].busy());
    assert_eq!(sent(&actor), ["still running"]);
    assert_eq!(
        actor.core.store.try_lock().unwrap().agent("r").unwrap()["engine"],
        "antigravity"
    );
    assert!(!entries(&actor)
        .iter()
        .any(|e| e.get("engineSwitch").is_some()));
    complete(&mut actor);
    switch(&mut actor, "claude").unwrap();
    assert_eq!(
        actor.core.store.try_lock().unwrap().agent("r").unwrap()["engine"],
        "claude"
    );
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
    let switches: Vec<_> = entries(&actor)
        .into_iter()
        .filter_map(|e| e.get("engineSwitch").cloned())
        .collect();
    assert_eq!(
        switches,
        [
            json!({"from":"antigravity","to":"codex"}),
            json!({"from":"codex","to":"claude"})
        ]
    );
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
    capture_prepared(&mut fresh);
    send(&mut fresh, "Now add a test for it.", json!([]));
    let prompt = &fresh.st.capture_contexts.as_ref().unwrap()[0].prepared;
    assert!(prompt.contains("fresh session on Claude Code. Your last session ran on Antigravity"));
    assert!(prompt.contains("You were asked: Fix the login bug in auth.ts."));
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

#[tokio::test]
async fn a_returning_engine_starts_with_a_fresh_cost_baseline() {
    let dir = turn_dir();
    let mut actor = boot(dir.path());
    let core = actor.core.clone();
    let charge = |actor: &mut Loop, cost: f64| {
        send(actor, "Continue on Claude.", json!([]));
        let mut store = core.store.try_lock().unwrap();
        let generation = actor.rt.scoped["r"].child().unwrap();
        actor.scoped_call(&mut store, "r", |r, h| {
            r.turn_end(
                h,
                generation,
                json!({"ok":true,"costUsd":cost})
                    .as_object()
                    .unwrap()
                    .clone(),
            );
            r.ready(h, generation);
        });
        drain(actor, &mut store);
    };
    switch(&mut actor, "claude").unwrap();
    charge(&mut actor, 0.42);
    assert_eq!(actor.glue.process_cost("r"), Some(0.42));
    switch(&mut actor, "codex").unwrap();
    assert_eq!(actor.glue.process_cost("r"), None);
    switch(&mut actor, "claude").unwrap();
    charge(&mut actor, 0.50);
    let total = core.store.try_lock().unwrap().agent("r").unwrap()["costUsd"]
        .as_f64()
        .unwrap();
    assert!((total - 0.92).abs() < 1e-9, "{total}");
}

#[tokio::test]
async fn a_racing_prompt_cannot_enter_a_reserved_switch() {
    let dir = turn_dir();
    let mut actor = boot(dir.path());
    let core = actor.core.clone();
    let mut store = core.store.try_lock().unwrap();
    // Stop at the same point reached while waiting for the runner's disposal.
    actor.st.switching.insert("r".into());
    let err = actor
        .send(&mut store, "r", &json!({"text":"Racing prompt."}), "local")
        .unwrap_err();
    assert_eq!(err.status, 409);
    assert!(err.message.contains("engine is switching"));
    let (reply, mut result) = oneshot::channel();
    actor.switch_rest(&mut store, "r", &json!({"to":"codex"}), reply);
    drain(&mut actor, &mut store);
    result.try_recv().unwrap().unwrap();
    assert_eq!(store.agent("r").unwrap()["engine"], "codex");
    assert!(sent(&actor).is_empty());
    assert!(!entries(&actor)
        .iter()
        .any(|e| e["kind"] == "user" && e["text"] == "Racing prompt."));
}

#[tokio::test]
async fn switching_a_stopped_agent_does_not_restart_work() {
    let dir = turn_dir();
    let mut actor = boot(dir.path());
    let core = actor.core.clone();
    switch(&mut actor, "claude").unwrap();
    send(&mut actor, "Long job.", json!([]));
    {
        let mut store = core.store.try_lock().unwrap();
        let (reply, _) = oneshot::channel();
        actor.command(
            &mut store,
            Cmd::Stop {
                agent: "r".into(),
                reply,
            },
        );
        drain(&mut actor, &mut store);
    }
    switch(&mut actor, "antigravity").unwrap();
    let store = core.store.try_lock().unwrap();
    let agent = store.agent("r").unwrap();
    assert_eq!(agent["engine"], "antigravity");
    assert_eq!(agent["stoppedByUser"], true);
    assert_ne!(agent["status"], "working");
    assert!(!actor.rt.scoped.contains_key("r"));
    assert_eq!(sent(&actor), ["Long job."]);
}

#[tokio::test]
async fn a_deferred_question_runs_once_after_switching_engines() {
    let dir = turn_dir();
    let path = dir.path().join("state.json");
    let mut state: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    state["messages"] = json!([{
        "id":"m-asked", "conversationId":"c1", "fromAgentId":"lead-x", "fromName":"Lea",
        "toAgentId":"r", "text":"Which branch has the fix?", "expectsReply":true,
        "status":"delivered", "ts":now_ms()
    }]);
    std::fs::write(path, state.to_string()).unwrap();
    let mut actor = boot(dir.path());
    let core = actor.core.clone();
    let mut store = core.store.try_lock().unwrap();
    store.agent_mut("r").unwrap()["midTurnTaken"] = json!(["m-asked"]);
    actor.st.switching.insert("r".into());
    actor.glue_call(&mut store, |g, h, a| g.run_after_switch(h, a, "r"));
    drain(&mut actor, &mut store);
    assert!(actor.st.after_switch.contains("r"));
    assert!(actor.st.work.is_empty());
    assert_eq!(
        store.agent("r").unwrap()["midTurnTaken"],
        json!(["m-asked"])
    );
    assert!(sent(&actor).is_empty());
    let (reply, mut result) = oneshot::channel();
    actor.switch_rest(&mut store, "r", &json!({"to":"codex"}), reply);
    drain(&mut actor, &mut store);
    result.try_recv().unwrap().unwrap();
    assert_eq!(store.agent("r").unwrap()["engine"], "codex");
    assert!(store.agent("r").unwrap().get("midTurnTaken").is_none());
    assert!(!actor.st.after_switch.contains("r"));
    let inputs = actor.st.capture_inputs.as_ref().unwrap();
    assert_eq!(inputs.len(), 1);
    assert!(inputs[0].text.contains(
        "Lea, message m-asked (asks for a reply, not answered yet): Which branch has the fix?"
    ));
}

fn capture_prepared(actor: &mut Loop) {
    actor.st.capture_inputs = None;
    actor.st.capture_contexts = Some(Vec::new());
    actor.engines = Some(json!({
        "claude":{"path":"/bin/claude-x"}, "codex":{"path":"/bin/codex-x"},
        "orcacode":{"path":"/bin/orcacode-x"}, "antigravity":{"path":"/bin/agy-x"}
    }));
}

#[tokio::test]
async fn switching_keeps_memory_membership_and_a_single_use_handoff() {
    let dir = turn_dir();
    let path = dir.path().join("state.json");
    let mut state: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    state["channels"] = json!([{"id":"release","name":"release","memberIds":["r"]}]);
    state["agents"][0]["engine"] = json!("claude");
    state["agents"][0]["instructions"] = json!("Always run the tests.");
    std::fs::write(path, state.to_string()).unwrap();
    let mut actor = boot(dir.path());
    let core = actor.core.clone();
    let homes = AgentHomes::new(
        dir.path().join("agents"),
        Arc::new(crate::core_runtime::dreams::SystemClock),
    );
    let who = Agent {
        id: "r".into(),
        name: "Rex".into(),
        instructions: "Always run the tests.".into(),
    };
    homes.write_soul(&who, &who.instructions).unwrap();
    homes
        .remember(
            &who,
            &json!("The user wants small commits."),
            &json!("They said so."),
            None,
        )
        .unwrap();
    let memory = homes.memory_text(&who).unwrap();
    send(&mut actor, "Fix the login bug in auth.ts.", json!([]));
    complete(&mut actor);
    let before = {
        let mut store = core.store.try_lock().unwrap();
        actor.add_entry(&store, "r", json!({"id":"answer","kind":"agent","text":"I traced it to the token refresh and fixed it."}));
        let a = store.agent_mut("r").unwrap();
        a["lastSummary"] = json!("Fixed the login bug.");
        a["sessionId"] = json!("session-on-old-engine");
        a.clone()
    };
    let count = entries(&actor).len();
    let runner = actor.st.runner_ids["r"];
    switch(&mut actor, "codex").unwrap();
    assert!(!actor.rt.scoped.contains_key("r"));
    assert_eq!(entries(&actor).len(), count + 1);
    assert_eq!(homes.memory_text(&who).unwrap(), memory);
    {
        let store = core.store.try_lock().unwrap();
        let after = store.agent("r").unwrap();
        for key in [
            "id",
            "name",
            "avatar",
            "role",
            "autonomy",
            "instructions",
            "projectIds",
            "worktree",
            "home",
            "createdAt",
        ] {
            assert_eq!(after.get(key), before.get(key), "{key}");
        }
        assert_eq!(store.channel("release").unwrap()["memberIds"], json!(["r"]));
    }
    // As in the original runner fixture, read the full instructions before the prompt.
    {
        let store = core.store.try_lock().unwrap();
        assert!(Instructions::read(&core, &store, store.agent("r").unwrap())
            .whole()
            .contains("Always run the tests."));
    }
    capture_prepared(&mut actor);
    send(&mut actor, "Now add a test for it.", json!([]));
    assert_ne!(runner, actor.st.runner_ids["r"]);
    complete(&mut actor);
    send(&mut actor, "And another.", json!([]));
    let contexts = actor.st.capture_contexts.as_ref().unwrap();
    assert_eq!(contexts.len(), 2);
    let first = &contexts[0];
    assert_eq!(first.bin.as_deref(), Some("/bin/codex-x"));
    assert!(first.instructions.contains("Always run the tests."));
    assert!(first.prepared.starts_with("PodCode note, not a new instruction from the user: your engine was switched, so this is a fresh session on Codex. Your last session ran on Claude Code"),"{}",first.prepared);
    assert!(first
        .prepared
        .contains("You were asked: Fix the login bug in auth.ts."));
    assert!(first
        .prepared
        .contains("You replied: I traced it to the token refresh and fixed it."));
    assert!(first
        .prepared
        .contains("Where it had got to: Fixed the login bug."));
    assert!(first.prepared.ends_with("Now add a test for it."));
    assert!(!contexts[1].prepared.contains("your engine was switched"));
}

#[tokio::test]
async fn a_claim_survives_the_switch_and_appears_in_the_prompt() {
    use podcode_core::superstore::{ClaimCheck, NewIssue};
    let dir = turn_dir();
    let path = dir.path().join("state.json");
    let mut state: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    state["projects"] =
        json!([{"id":"p1","name":"App","path":dir.path(),"code":"APP","createdAt":1}]);
    std::fs::write(path, state.to_string()).unwrap();
    let mut actor = boot(dir.path());
    let issues = actor.issues.issues().unwrap();
    let at = now_ms() as f64;
    let issue = issues
        .store
        .add_issue(
            &NewIssue {
                text: json!("Rotate the signing keys"),
                project_id: Some("p1".into()),
                by_user: true,
                title: None,
                status: None,
                priority: None,
                due_date: None,
                labels: None,
                parent_id: None,
            },
            at,
        )
        .unwrap();
    let check = ClaimCheck {
        in_scope: &|_| true,
        name_of: &|_| String::new(),
        role: Some("dev"),
        reviews: false,
    };
    issues
        .store
        .claim_issue(issue["key"].as_str().unwrap(), "r", &check, at)
        .unwrap();
    {
        let mut store = actor.core.store.try_lock().unwrap();
        let agent = store.agent_mut("r").unwrap();
        agent["status"] = json!("error");
        agent["error"] = json!("Old engine stopped answering.");
    }
    switch(&mut actor, "codex").unwrap();
    let rows = serde_json::to_value(issues.store.issues().unwrap()).unwrap();
    assert_eq!(rows[0]["claim"]["agentId"], "r");
    {
        let store = actor.core.store.try_lock().unwrap();
        let agent = store.agent("r").unwrap();
        assert_eq!(agent["status"], "idle");
        assert_eq!(agent["error"], Value::Null);
    }
    capture_prepared(&mut actor);
    send(&mut actor, "Continue.", json!([]));
    let prompt = &actor.st.capture_contexts.as_ref().unwrap()[0].prepared;
    assert!(
        prompt.contains(&format!(
            "Issues you hold: {} (in progress) Rotate the signing keys",
            issue["key"].as_str().unwrap()
        )),
        "{prompt}"
    );
}

fn wire(actor: &mut Loop) -> mpsc::UnboundedReceiver<Cmd> {
    let (tx, rx) = mpsc::unbounded_channel();
    let seams = Arc::new(Seams(Handle {
        tx,
        view: actor.view.clone(),
    }));
    actor.core.set_turns(seams.clone());
    actor.comms.as_ref().unwrap().set_turn_host(seams);
    rx
}

#[tokio::test]
async fn queued_mail_waits_for_the_new_engine() {
    let dir = turn_dir();
    let mut actor = boot(dir.path());
    let core = actor.core.clone();
    let mut rx = wire(&mut actor);
    let mut store = core.store.try_lock().unwrap();
    store.set_agent(json!({"id":"b","name":"Bo","role":"dev","engine":"claude","status":"working","projectIds":null}));
    actor.st.switching.insert("r".into());
    actor.publish(&store);
    let err = {
        let (reply, mut result) = oneshot::channel();
        actor.command(
            &mut store,
            Cmd::SwitchEngine {
                agent: "r".into(),
                change: json!({"to":"claude"}),
                reply,
            },
        );
        result.try_recv().unwrap().unwrap_err()
    };
    assert_eq!(err.0, 409);
    assert!(err.1.contains("already being switched"));
    let msg = actor
        .comms
        .as_ref()
        .unwrap()
        .with_mail_in(&core, &mut store, |mb, cx| {
            mb.send(
                cx,
                "b",
                "r",
                "Please check the migration.",
                false,
                Map::new(),
            )
        })
        .unwrap();
    let index = store.message_index(msg["id"].as_str().unwrap()).unwrap();
    assert_eq!(store.messages()[index]["status"], "queued");
    drain(&mut actor, &mut store);
    assert_eq!(store.messages()[index]["status"], "queued");
    assert!(rx.try_recv().is_err());
    assert!(sent(&actor).is_empty());
    assert!(!actor.rt.scoped.contains_key("r"));
    let (reply, mut result) = oneshot::channel();
    actor.switch_rest(&mut store, "r", &json!({"to":"codex"}), reply);
    actor.publish(&store);
    capture_prepared(&mut actor);
    drain(&mut actor, &mut store);
    result.try_recv().unwrap().unwrap();
    assert_eq!(store.agent("r").unwrap()["engine"], "codex");
    assert_eq!(store.messages()[index]["status"], "delivering");
    actor.command(&mut store, rx.try_recv().unwrap());
    drain(&mut actor, &mut store);
    let contexts = actor.st.capture_contexts.as_ref().unwrap();
    assert_eq!(contexts.len(), 1);
    assert_eq!(contexts[0].agent["engine"], "codex");
    assert!(contexts[0].prepared.contains("Please check the migration."));
}

#[tokio::test]
async fn model_updates_reach_the_live_runner_without_a_switch() {
    use crate::core_runtime::lifecycle::update_agent;
    let dir = turn_dir();
    let mut actor = boot(dir.path());
    let core = actor.core.clone();
    let mut rx = wire(&mut actor);
    core.presentation
        .set_engines_for_test(json!({"codex":{"available":true,"path":"/bin/codex-x"}}))
        .await;
    let mut agent = core.store.lock().await.agent("r").unwrap().clone();
    agent["engine"] = json!("codex");
    agent["sessionId"] = json!("session-on-old-engine");
    agent["effort"] = json!("high");
    core.store.lock().await.set_agent(agent);
    send(&mut actor, "Keep going.", json!([]));
    let before = entries(&actor).len();
    let runner = actor.st.runner_ids["r"];
    for patch in [
        json!({"engine":"codex","model":"gpt-x"}),
        json!({"model":"gpt-y"}),
    ] {
        let updated = update_agent(&core, "r", &patch).await.unwrap();
        assert_eq!(updated["model"], patch["model"]);
        assert_eq!(updated["engine"], "codex");
        assert_eq!(updated["sessionId"], "session-on-old-engine");
        assert_eq!(updated["effort"], "high");
        let cmd = rx.try_recv().unwrap();
        assert!(
            matches!(&cmd,Cmd::SetLive{agent,key,value} if agent=="r" && key=="model" && patch["model"]==*value)
        );
        let mut store = core.store.try_lock().unwrap();
        actor.command(&mut store, cmd);
        drain(&mut actor, &mut store);
        assert_eq!(actor.st.runner_ids["r"], runner);
        assert!(actor.rt.scoped["r"].busy());
        assert_eq!(entries(&actor).len(), before);
    }
    assert!(rx.try_recv().is_err());
}

#[tokio::test]
async fn lifecycle_checks_the_target_and_its_new_projects_together() {
    use crate::core_runtime::{issues::IssuesService, lifecycle::update_agent};
    let dir = turn_dir();
    let folders = ["web", "api"].map(|name| {
        let path = dir.path().join(name);
        std::fs::create_dir(&path).unwrap();
        json!({"id":name,"name":name,"path":path,"createdAt":1})
    });
    std::fs::write(dir.path().join("state.json"), json!({
        "projects":folders,
        "agents":[
            {"id":"r","name":"Rex","role":"dev","engine":"claude","status":"idle","projectIds":["web","api"],"autonomy":"ask"},
            {"id":"s","name":"Boss","role":"super","engine":"claude","status":"idle","projectIds":null,"autonomy":"readonly"}
        ],
        "settings":{"superQuietFrom":"00:00","superQuietTo":"00:00"}
    }).to_string()).unwrap();
    let issues = Arc::new(IssuesService::default());
    let comms = Arc::new(CommsService::new(issues.clone()));
    let turns = Arc::new(TurnsService::new(comms.clone(), issues.clone()));
    let core = Runtime::boot(dir.path(), vec![issues, comms, turns]).unwrap();
    let mut engines = json!({"claude":{"available":true},"codex":{"available":true},"orcacode":{"available":false},"antigravity":{"available":true,"version":"1.0.0"}});
    core.presentation
        .set_engines_for_test(engines.clone())
        .await;
    for (id, to, reason) in [
        (
            "r",
            "orcacode",
            "OrcaCode is not installed on this machine.",
        ),
        (
            "r",
            "gpt",
            "Pick Claude Code, Codex, OrcaCode or Antigravity.",
        ),
        (
            "r",
            "antigravity",
            "Antigravity 1.5.21 or newer is needed (found 1.0.0)",
        ),
        ("s", "antigravity", ANTIGRAVITY_NO_SUPER),
    ] {
        let err = update_agent(&core, id, &json!({"engine":to}))
            .await
            .unwrap_err();
        assert_eq!(err.status, 400);
        assert!(err.error.starts_with(reason), "{}", err.error);
        assert_eq!(
            core.store.lock().await.agent(id).unwrap()["engine"],
            "claude"
        );
    }
    engines["orcacode"] = json!({"available":true,"addDir":false});
    core.presentation.set_engines_for_test(engines).await;
    let err = update_agent(&core, "r", &json!({"engine":"orcacode"}))
        .await
        .unwrap_err();
    assert_eq!(err.status, 400);
    assert_eq!(err.error, podcode_core::agent_rules::ORCACODE_NO_ADD_DIR);
    let one = update_agent(
        &core,
        "r",
        &json!({"engine":"orcacode","projectIds":["web"]}),
    )
    .await
    .unwrap();
    assert_eq!(one["engine"], "orcacode");
    let both = update_agent(
        &core,
        "r",
        &json!({"engine":"claude","projectIds":["web","api"]}),
    )
    .await
    .unwrap();
    assert_eq!(both["projectIds"], json!(["web", "api"]));
    let sup = update_agent(&core, "s", &json!({"engine":"codex"}))
        .await
        .unwrap();
    assert_eq!(sup["engine"], "codex");
    assert_eq!(sup["role"], "super");
    assert_eq!(sup["autonomy"], "readonly");
    core.shutdown();
}

#[tokio::test]
async fn update_agent_validates_the_engine_and_replays_undo() {
    use crate::core_runtime::{
        issues::IssuesService, lifecycle::update_agent, super_commands::SuperDesk,
        super_undo::undo, wakeups::WakeupsService,
    };
    let dir = turn_dir();
    let issues = Arc::new(IssuesService::default());
    let mail = Arc::new(CommsService::new(issues.clone()));
    let wakeups = Arc::new(WakeupsService::new(issues.clone(), mail.clone()));
    let turns = Arc::new(TurnsService::new(mail.clone(), issues.clone()));
    let core = Runtime::boot(dir.path(), vec![issues.clone(), mail.clone(), turns]).unwrap();
    core.presentation
        .set_engines_for_test(json!({"claude":{"available":true},"codex":{"available":true}}))
        .await;
    let comms = mail.comms().unwrap();
    let issues = issues.issues().unwrap();
    let desk = SuperDesk::new(issues.clone(), comms.clone(), Arc::new(|| 5000.0));
    desk.attach(&core);
    let caller = json!({"id":"s","role":"super","name":"Boss","currentTask":{"source":"user"}});
    {
        let mut store = core.store.lock().await;
        store.set_agent(caller.clone());
        store.set_agent(json!({"id":"r","name":"Ada","engine":"claude","role":"dev","model":"claude-x","effort":"","projectIds":null,"autonomy":"ask","status":"idle"}));
    }
    let call =
        |engine: &str| json!({"agent_id":"Ada","engine":engine,"why":"Codex suits this work."});
    let err = desk
        .call(
            &core,
            &caller,
            "update_agent",
            call("gpt").as_object().unwrap(),
        )
        .await
        .unwrap_err();
    assert_eq!(err.status, 400);
    assert!(err
        .message
        .contains("engine: claude, codex, orcacode or antigravity"));
    let changed = desk
        .call(
            &core,
            &caller,
            "update_agent",
            call("codex").as_object().unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(changed["updated"]["engine"], "codex");
    assert_eq!(changed["updated"]["model"], "");
    assert_eq!(
        core.store.lock().await.agent("r").unwrap()["engine"],
        "codex"
    );
    let log = issues.store.view(Some("s")).unwrap();
    let entry = &log["log"][0];
    assert_eq!(
        entry["summary"],
        "Changed Ada: engine Claude Code to Codex (a fresh session)"
    );
    assert_eq!(
        entry["undo"],
        json!({"kind":"agent","agentId":"r","before":{"name":"Ada","role":"dev","model":"claude-x","effort":"","engine":"claude"}})
    );
    undo(
        &core,
        &issues,
        &comms,
        &wakeups,
        entry["id"].as_str().unwrap(),
    )
    .await
    .unwrap();
    {
        let store = core.store.lock().await;
        assert_eq!(store.agent("r").unwrap()["engine"], "claude");
        assert_eq!(store.agent("r").unwrap()["model"], "claude-x");
    }
    update_agent(&core, "r", &json!({"engine":"codex"}))
        .await
        .unwrap();
    let patched = update_agent(
        &core,
        "r",
        &json!({"name":"Ada","role":"dev","model":"gpt-z","effort":""}),
    )
    .await
    .unwrap();
    assert_eq!(patched["engine"], "codex");
    core.shutdown();
}

#[tokio::test]
async fn reboot_preserves_the_new_model_and_first_prompt() {
    let dir = turn_dir();
    let mut actor = boot(dir.path());
    let core = actor.core.clone();
    let mut store = core.store.try_lock().unwrap();
    store.agent_mut("r").unwrap()["engine"] = json!("claude");
    actor.add_entry(
        &store,
        "r",
        json!({"id":"u","kind":"user","text":"Fix the login bug in auth.ts."}),
    );
    let (reply, mut result) = oneshot::channel();
    actor.command(
        &mut store,
        Cmd::SwitchEngine {
            agent: "r".into(),
            change: json!({"to":"orcacode","model":"anthropic::claude-x"}),
            reply,
        },
    );
    drain(&mut actor, &mut store);
    result.try_recv().unwrap().unwrap();
    drop(store);
    drop(actor);
    drop(core);
    let mut fresh = boot(dir.path());
    capture_prepared(&mut fresh);
    send(&mut fresh, "Where were we?", json!([]));
    let cx = &fresh.st.capture_contexts.as_ref().unwrap()[0];
    assert_eq!(cx.agent["engine"], "orcacode");
    assert_eq!(cx.agent["model"], "anthropic::claude-x");
    assert_eq!(cx.agent["sessionId"], Value::Null);
    assert_eq!(cx.bin.as_deref(), Some("/bin/orcacode-x"));
    assert!(cx
        .prepared
        .contains("fresh session on OrcaCode. Your last session ran on Claude Code"));
    assert!(cx
        .prepared
        .contains("You were asked: Fix the login bug in auth.ts."));
}

#[tokio::test]
async fn a_review_and_a_batch_wait_for_switch_completion_without_polling() {
    let dir = turn_dir();
    let mut actor = boot(dir.path());
    let core = actor.core.clone();
    let mut store = core.store.try_lock().unwrap();
    // A real failed review, so the notice still holds when it runs after the switch (ACH-564 checks a
    // sent-back prompt against the issue as it is then): in progress with Rex's fail on it.
    let findings = "The refresh path has no test.";
    let issues = actor.issues.issues().unwrap();
    let named = |_: &str| String::new();
    let check = |role, reviews| podcode_core::superstore::ClaimCheck { in_scope: &|_| true, name_of: &named, role: Some(role), reviews };
    let mut at = crate::core_runtime::wakeups::now_ms();
    let mut tick = || { at += 1_000.0; at };
    let added = issues.store.add_issue(&podcode_core::superstore::NewIssue { text: json!("Fix the login bug"), by_user: true, ..Default::default() }, tick()).unwrap();
    let key = added["key"].as_str().unwrap().to_string();
    issues.store.claim_issue(&key, "r", &check("dev", false), tick()).unwrap();
    issues.store.submit_issue(&key, "r", Some("Submitted the fix."), tick()).unwrap();
    issues.store.claim_issue(&key, "rex", &check("reviewer", true), tick()).unwrap();
    let issue = Value::Object(issues.store.review_issue(&key, "rex", false, findings, tick()).unwrap());
    actor.st.switching.insert("r".into());
    actor.sent_back(&mut store, &issue, "Rex", findings);
    actor.batch_over(&mut store, "r", "Your batch is finished.");
    assert!(actor.st.work.is_empty());
    assert!(sent(&actor).is_empty());
    capture_prepared(&mut actor);
    let (reply, mut result) = oneshot::channel();
    actor.switch_rest(&mut store, "r", &json!({"to":"codex"}), reply);
    result.try_recv().unwrap().unwrap();
    assert_eq!(
        actor
            .st
            .work
            .iter()
            .filter(|w| matches!(w, Work::Cmd(Cmd::SentBack { .. })))
            .count(),
        1
    );
    assert_eq!(
        actor
            .st
            .work
            .iter()
            .filter(|w| matches!(w, Work::Cmd(Cmd::BatchOver { .. })))
            .count(),
        1
    );
    drain(&mut actor, &mut store);
    let contexts = actor.st.capture_contexts.as_ref().unwrap();
    assert_eq!(contexts.len(), 1);
    assert_eq!(contexts[0].agent["engine"], "codex");
    assert!(contexts[0]
        .prepared
        .contains(&format!("Rex reviewed {key} \"Fix the login bug\" and it failed")), "{}", contexts[0].prepared);
    assert!(actor
        .st
        .switch_over("r")
        .iter()
        .all(|w| !matches!(w, Work::Cmd(Cmd::SentBack { .. } | Cmd::BatchOver { .. }))));
}

#[tokio::test]
async fn claude_prepares_instructions_and_passes_slash_commands_verbatim() {
    for text in ["Add a health check", "/review src/auth.ts"] {
        let dir = turn_dir();
        let path = dir.path().join("state.json");
        let mut state: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        state["agents"][0] = json!({"id":"r","name":"Ada","engine":"claude","role":"dev","projectIds":null,"autonomy":"ask","useMcp":false,"status":"idle","instructions":"Prefer small diffs."});
        state["settings"]["autoTeamContext"] = json!(true);
        state["agents"].as_array_mut().unwrap().push(json!({"id":"peer","name":"Bo","engine":"codex","role":"dev","projectIds":null,"status":"idle"}));
        std::fs::write(path, state.to_string()).unwrap();
        let mut actor = boot(dir.path());
        let homes = AgentHomes::new(
            dir.path().join("agents"),
            Arc::new(crate::core_runtime::dreams::SystemClock),
        );
        let who = Agent {
            id: "r".into(),
            name: "Ada".into(),
            instructions: "Prefer small diffs.".into(),
        };
        homes.write_soul(&who, &who.instructions).unwrap();
        capture_prepared(&mut actor);
        send(&mut actor, text, json!([]));
        let contexts = actor.st.capture_contexts.as_ref().unwrap();
        assert_eq!(contexts.len(), 1);
        let cx = &contexts[0];
        if text.starts_with('/') {
            assert_eq!(cx.prepared, text);
            continue;
        }
        assert!(cx.prepared.ends_with(text));
        assert!(cx.prepared.contains("team snapshot"), "{}", cx.prepared);
        let start = cx.claude.as_ref().unwrap();
        let append = start["appendSystemPrompt"].as_str().unwrap();
        for part in ["You are Ada", "Prefer small diffs.", "send_message"] {
            assert!(append.contains(part), "missing {part}");
        }
        assert_eq!(start["permissionMode"], "default");
        assert_eq!(start["strictMcpConfig"], true);
        let tools: Vec<_> = podcode_core::tool_names::comms_tools()
            .map(|name| format!("mcp__podcode__{name}"))
            .collect();
        assert_eq!(start["allowedTools"], json!(tools));
    }
}
