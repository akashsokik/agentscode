//! ACH-560. Route the approval guard cases through native comms with a fake turn host.
use super::*;

struct Team {
    core: Arc<Runtime>,
    desk: Arc<SuperDesk>,
    _dir: tempfile::TempDir,
}

impl Team {
    async fn new() -> Self {
        let trace = golden();
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path();
        for (name, text) in trace["start"].as_object().unwrap() {
            std::fs::write(
                data.join(name),
                text.as_str()
                    .unwrap()
                    .replace("<ROOT>", &json_path(data.to_str().unwrap())),
            )
            .unwrap();
        }
        for step in trace["steps"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|s| s["walkthrough"].is_object())
        {
            let path = data
                .join("agents")
                .join(step["agent"].as_str().unwrap())
                .join("walkthroughs")
                .join(step["id"].as_str().unwrap());
            std::fs::create_dir_all(&path).unwrap();
            std::fs::write(
                path.join("walkthrough.json"),
                step["walkthrough"].to_string(),
            )
            .unwrap();
        }
        let core = Runtime::boot(data, vec![]).unwrap();
        let clock = Clock(Arc::new(AtomicU64::new(
            trace["now"].as_f64().unwrap().to_bits(),
        )));
        let issues = Arc::new(Issues::with_env(
            &core,
            Arc::new(Ids {
                n: Arc::new(AtomicUsize::new(0)),
                clock: clock.clone(),
            }),
        ));
        let comms = Arc::new(Comms::with_clock(
            Box::new({
                let clock = clock.clone();
                move || clock.now()
            }),
            Box::new({
                let n = AtomicUsize::new(0);
                move || format!("mail{}", n.fetch_add(1, Ordering::Relaxed))
            }),
        ));
        let agents = ["a1", "b2", "s9"];
        comms.set_tokens(Arc::new(Tokens(
            agents
                .into_iter()
                .map(|id| (id.into(), id.into()))
                .collect(),
        )));
        let link = Arc::new(std::sync::OnceLock::new());
        let _ = link.set((core.clone(), comms.clone()));
        comms.set_turn_host(Arc::new(Turns(
            agents
                .into_iter()
                .map(|id| (id.into(), (true, true)))
                .collect(),
            link,
        )));
        let desk = SuperDesk::new(issues, comms.clone(), Arc::new(move || clock.now()));
        desk.attach(&core);
        desk.register(&comms);
        Self {
            core,
            desk,
            _dir: dir,
        }
    }
    async fn call(&self, tool: &str, args: Value) -> Result<Value, MailError> {
        self.desk
            .comms
            .comms_call(
                &self.core,
                Some(self.desk.issues.clone()),
                "s9",
                &json!(tool),
                &args,
            )
            .await
    }
    async fn ask(&self, args: Value) -> Result<Value, MailError> {
        self.call("ask_user", args)
            .await
            .map(|v| v["asked"].clone())
    }
    fn answer(&self, ask: &Value, answer: Option<&str>) {
        self.desk
            .issues
            .store
            .answer(ask["id"].as_str().unwrap(), answer, (self.desk.clock)())
            .unwrap();
    }
    fn view(&self) -> Value {
        self.desk.issues.store.view(Some("s9")).unwrap()
    }
}
fn action(kind: &str, target: &str) -> Value {
    json!({"question":format!("{kind} {target}?"),"options":["Yes"],"for_action":{"kind":kind,"target":target}})
}
fn delete() -> Value {
    json!({"question":"Delete the old backups?","options":["Delete","Not now"],"for_action":{"kind":"delete_data","target":"old backups"}})
}
fn look() -> Value {
    json!({"question":"Does the sidebar look right?","options":["Ship it","Change it"],"detail":"Light and dark.","look_ok":{"walkthrough_id":"20270116-0000bbbb"}})
}
#[tokio::test]
async fn a_question_requires_one_purpose_and_a_finished_demo_requires_screens() {
    let t = Team::new().await;
    for args in [
        json!({"question":"Which colour for the badge?","options":["Blue","Red"]}),
        json!({"question":"Should I rework the sidebar?","detail":"Two ways to do it.","options":["Option A","Option B","Both"]}),
    ] {
        let e = t.ask(args).await.unwrap_err();
        assert_eq!(e.status, 400);
        assert!(e
            .message
            .starts_with("ALL-D15: decide this yourself and report what you chose in one line"));
    }
    for (id, status, msg) in [
        ("20261130-deadbeef", 404, "No walkthrough 20261130-deadbeef"),
        ("20270116-0000aaaa", 400, "has no image step"),
    ] {
        let mut q = look();
        q["look_ok"]["walkthrough_id"] = json!(id);
        let e = t.ask(q).await.unwrap_err();
        assert_eq!(e.status, status);
        assert!(e.message.contains(msg));
    }
    let mut both = look();
    both["for_action"] = json!({"kind":"merge","target":"feat/x"});
    let err = t.ask(both).await.unwrap_err();
    assert_eq!(err.status, 400);
    assert!(err.message.contains("one ask has one purpose"));
    assert_eq!(t.view()["asks"], json!([]));
    let ask = t.ask(look()).await.unwrap();
    assert_eq!(
        ask["lookOk"],
        json!({"walkthroughId":"20270116-0000bbbb","agentId":"a1","title":"Sessions page"})
    );
    assert_eq!(ask["options"], json!(["Ship it", "Change it"]));
    assert_eq!(ask["detail"],"Light and dark.\n\nThe look demo: walkthrough \"Sessions page\" by Ada (20270116-0000bbbb).");
    assert_eq!(t.view()["asks"][0]["lookOk"], ask["lookOk"]);
}
#[tokio::test]
async fn one_question_until_answer_or_dismissal() {
    let t = Team::new().await;
    let first = t.ask(delete()).await.unwrap();
    assert!(first["forAction"].is_object());
    assert_eq!(first["options"][0], "Yes, delete data old backups");
    for args in [action("outside_account", "CI service"), look()] {
        let e = t.ask(args).await.unwrap_err();
        assert_eq!(e.status, 400);
        assert!(e.message.starts_with("ALL-D15: one question at a time. \"Delete the old backups?\" is still waiting for the user"));
    }
    assert_eq!(t.view()["asks"].as_array().unwrap().len(), 1);
    t.answer(&first, Some("Delete"));
    t.answer(&t.ask(look()).await.unwrap(), None);
    t.ask(action("outside_account", "CI service"))
        .await
        .unwrap();
    assert_eq!(
        t.view()["asks"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|a| a["answeredAt"].is_null())
            .count(),
        1
    );
}
#[tokio::test]
async fn allow_only_ask_first_actions_at_each_autonomy_level() {
    let t = Team::new().await;
    for kind in [
        "merge", "push", "deploy", "restart", "cleanup", "project", "costly",
    ] {
        let e = t.ask(action(kind, "x")).await.unwrap_err();
        assert!(e.message.starts_with(&format!("ALL-D15: {kind} is not ask-first at your Autonomy level (full): do it with take_action, without asking")));
    }
    assert!(t
        .ask(action("rewrite_history", "main"))
        .await
        .unwrap_err()
        .message
        .starts_with("ALL-D15: rewrite history is never allowed, at any Autonomy level"));
    for kind in [
        "delete_data",
        "outside_account",
        "remove_user_agent",
        "force_push",
    ] {
        t.answer(&t.ask(action(kind, "x")).await.unwrap(), None);
    }
    t.core.update_settings(json!({"superAskFirst":{"deleteData":false,"outsideAccounts":true,"removeUserAgents":true,"forcePush":true}})).await.unwrap();
    assert!(t
        .ask(action("delete_data", "x"))
        .await
        .unwrap_err()
        .message
        .contains("delete data is not ask-first at your Autonomy level (full)"));
    t.core
        .update_settings(json!({"superAutonomy":"standard"}))
        .await
        .unwrap();
    t.answer(&t.ask(action("push", "main")).await.unwrap(), None);
    assert!(t
        .ask(action("merge", "feat/x"))
        .await
        .unwrap_err()
        .message
        .contains("merge is not ask-first at your Autonomy level (standard)"));
    t.core
        .update_settings(json!({"superAutonomy":"ask"}))
        .await
        .unwrap();
    t.ask(action("merge", "feat/x")).await.unwrap();
}

#[tokio::test]
async fn missing_project_advice_tracks_autonomy() {
    let t = Team::new().await;
    for (level,expected) in [
        ("full","No project called mobile. Use one of the user's projects; add a new one yourself with take_action (kind project) if the work needs it, and say so in one line."),
        ("ask","adding a new one is an ask-first step at your Autonomy level (ask_user with for_action, kind project).")
    ]{
        t.core.update_settings(json!({"superAutonomy":level})).await.unwrap();
        let err=t.call("create_agent",json!({"name":"Nope","project":"mobile","why":"x"})).await.unwrap_err();
        assert!(err.message.ends_with(expected),"{}",err.message);
    }
}
#[tokio::test]
async fn expire_only_unanswered_day_old_asks_and_log_why() {
    let t = Team::new().await;
    let stored = |question: &str, hours: f64| {
        t.desk
            .issues
            .store
            .ask(
                json!({"question":question,"options":["Blue","Red"]})
                    .as_object()
                    .unwrap(),
                (t.desk.clock)() - hours * 3600000.0,
            )
            .unwrap()
    };
    let stale = stored("Which colour?", 25.0);
    let fresh = stored("Anything else?", 23.0);
    assert!(t
        .ask(delete())
        .await
        .unwrap_err()
        .message
        .contains("\"Anything else?\" is still waiting"));
    let find = |ask: &Value| {
        t.view()["asks"]
            .as_array()
            .unwrap()
            .iter()
            .find(|a| a["id"] == ask["id"])
            .unwrap()
            .clone()
    };
    let old = find(&stale);
    assert_eq!(old["dismissed"], true);
    assert_eq!(old["expired"], true);
    assert!(t.view()["log"]
        .as_array()
        .unwrap()
        .iter()
        .any(|e| e["tool"] == "ask_user"
            && e["summary"]
                == "Put aside a question the user had not answered in a day: \"Which colour?\""));
    t.answer(&fresh, None);
    assert!(find(&fresh).get("expired").is_none());
    assert!(t.ask(delete()).await.unwrap()["id"].is_string());
}
#[tokio::test]
async fn stopped_agent_approval_is_bound_to_the_super_agent_and_used_once() {
    let t = Team::new().await;
    let restart =
        || json!({"question":"Restart Bo?","options":["Sure"],"stopped_agent":{"agent_id":"Bo"}});
    let session = |a: &Value| json!({"agent_id":"Bo","why":"Resume.","approved_ask_id":a["id"]});
    assert!(t
        .ask(restart())
        .await
        .unwrap_err()
        .message
        .contains("Bo is not stopped by the user"));
    for round in 0..2 {
        t.desk
            .comms
            .with_mail(&t.core, |m, cx| m.stop(cx, "b2"))
            .await;
        {
            let mut store = t.core.store.lock().await;
            let agent = store.agent_mut("b2").unwrap();
            js::set(agent, "stoppedByUser", json!(true));
            js::set(agent, "status", json!("idle"));
            store.save();
        }
        if round == 0 {
            for (tool, args) in [
                ("new_session", json!({"agent_id":"Bo","why":"Resume."})),
                (
                    "send_message",
                    json!({"to_agent_id":"b2","text":"Carry on."}),
                ),
            ] {
                let e = t.call(tool, args).await.unwrap_err();
                assert_eq!(e.status, 409);
                assert!(e.message.starts_with("The user stopped Bo, so restarting it needs their yes. If the work needs it, ask once with ask_user and stopped_agent {agent_id}"),"{}",e.message);
            }
            let first = t.ask(restart()).await.unwrap();
            assert_eq!(first["options"], json!(["Yes, restart Bo", "No"]));
            assert_eq!(first["stoppedAgent"], json!({"agentId":"b2","name":"Bo"}));
            assert!(t
                .call("new_session", session(&first))
                .await
                .unwrap_err()
                .message
                .contains("the user has not answered it yet"));
            t.answer(&first, Some("No"));
            assert!(t
                .call("new_session", session(&first))
                .await
                .unwrap_err()
                .message
                .contains("the user did not choose Yes"));
            let second = t.ask(restart()).await.unwrap();
            t.answer(&second, Some("Yes, restart Bo"));
            assert_eq!(
                t.call("new_session", session(&second)).await.unwrap(),
                json!({"done":true,"agent":"Bo"})
            );
            assert_eq!(t.view()["asks"][0]["consumedBy"], "new_session:b2");
            assert!(t.view()["log"]
                .as_array()
                .unwrap()
                .iter()
                .any(|a| a["summary"]
                    .as_str()
                    .unwrap()
                    .starts_with("Restarted Bo, whom the user had stopped, with their yes")));
        } else {
            let used = t.view()["asks"][0].clone();
            assert!(t
                .call("new_session", session(&used))
                .await
                .unwrap_err()
                .message
                .contains("that yes was used already"));
            let third = t.ask(restart()).await.unwrap();
            t.answer(&third, Some("Yes, restart Bo"));
            let args = json!({"to_agent_id":"b2","text":"Carry on.","approved_ask_id":third["id"]});
            let err = t
                .desk
                .comms
                .comms_call(
                    &t.core,
                    Some(t.desk.issues.clone()),
                    "a1",
                    &json!("send_message"),
                    &args,
                )
                .await
                .unwrap_err();
            assert_eq!(err.status, 403);
            assert!(err
                .message
                .contains("Only the SuperAgent uses approved_ask_id"));
            assert_eq!(
                t.call("send_message", args.clone()).await.unwrap()["toAgentId"],
                "b2"
            );
            assert!(t
                .call("send_message", args)
                .await
                .unwrap_err()
                .message
                .contains(
                    "approved_ask_id is for an agent the user stopped, and this one is not stopped"
                ));
        }
    }
}

/// ACH-560: antigravity.test.ts "create_agent takes it" (createAgentInput's engine list), through the
/// SuperAgent's own create_agent tool.
#[tokio::test]
async fn create_agent_takes_antigravity() {
    let t = Team::new().await;
    let installed = json!({"available":true,"path":"/usr/bin/false","version":"1.5.21"});
    t.core
        .presentation
        .set_engines_for_test(json!({"claude":installed,"codex":installed,"orcacode":installed,"antigravity":installed}))
        .await;
    let made = t
        .call("create_agent", json!({"name":"Gia","engine":"antigravity","why":"test"}))
        .await
        .unwrap();
    let id = made["created"]["id"].as_str().unwrap_or_else(|| panic!("{made}")).to_string();
    assert_eq!(t.core.store.lock().await.agent(&id).unwrap()["engine"], "antigravity");
}
