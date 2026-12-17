//! ACH-554: exact manager scheduling vectors at the native ScopedHost/Loop boundary.
//! Reuses the existing capture_inputs test seam; no external engine or app is started.
use super::*;
use podcode_core::superstore::{Actor, NewIssue, Patch};
use podcode_core::turns::glue::CLAIM_PROMPT_SUMMARY;

struct Rig {
    dir: tempfile::TempDir,
    actor: Loop,
    rx: mpsc::UnboundedReceiver<Cmd>,
    sent: HashMap<String, Vec<Input>>,
    cursor: usize,
}
fn boot(path: &std::path::Path) -> (Loop, mpsc::UnboundedReceiver<Cmd>) {
    let issues = Arc::new(crate::core_runtime::issues::IssuesService::default());
    let comms = Arc::new(CommsService::new(issues.clone()));
    let tools = Arc::new(crate::core_runtime::issue_tools::IssueToolsService::new(
        issues.clone(),
        comms.clone(),
    ));
    let core = Runtime::boot(path, vec![issues.clone(), comms.clone(), tools]).unwrap();
    let (tx, rx) = mpsc::unbounded_channel();
    let view = Arc::new(RwLock::new(View::default()));
    let seam = Arc::new(Seams(Handle {
        tx: tx.clone(),
        view: view.clone(),
    }));
    let mail = comms.comms().unwrap();
    mail.set_turn_host(seam.clone());
    mail.set_tokens(seam);
    let mut actor = Loop::new(core, Some(mail), issues, tx, view);
    actor.st.capture_inputs = Some(Vec::new());
    (actor, rx)
}
impl Rig {
    fn new(ids: &[&str]) -> Self {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("web")).unwrap();
        let agents:Vec<_>=ids.iter().map(|id|json!({"id":id,"name":id,"engine":"claude","role":if *id=="r"{"reviewer"}else{"dev"},"autonomy":"full","projectIds":["p1"],"status":"idle"})).collect();
        std::fs::write(dir.path().join("state.json"),json!({"agents":agents,"projects":[{"id":"p1","name":"web","code":"WEB","path":dir.path().join("web")}],"settings":{"superQuietFrom":"00:00","superQuietTo":"00:00","superPaused":false}}).to_string()).unwrap();
        let (actor, rx) = boot(dir.path());
        Self {
            dir,
            actor,
            rx,
            sent: HashMap::new(),
            cursor: 0,
        }
    }
    fn edit(&mut self, f: impl FnOnce(&mut Self, &mut Store)) {
        let core = self.actor.core.clone();
        let mut store = core.store.try_lock().unwrap();
        f(self, &mut store);
        self.drain(&mut store);
    }
    fn drain(&mut self, store: &mut Store) {
        loop {
            while let Some(work) = self.actor.st.work.pop_front() {
                if let Work::Hook {
                    agent,
                    hook: Hook::TurnStart(_),
                } = &work
                {
                    let input = self.actor.st.capture_inputs.as_ref().unwrap()[self.cursor].clone();
                    self.cursor += 1;
                    self.sent.entry(agent.clone()).or_default().push(input);
                }
                let older = std::mem::take(&mut self.actor.st.work);
                self.actor.work(store, work);
                let newer = std::mem::replace(&mut self.actor.st.work, older);
                for next in newer.into_iter().rev() {
                    self.actor.st.work.push_front(next);
                }
            }
            self.actor
                .glue_call(store, |glue, host, agents| glue.tick(host, agents));
            if !self.actor.st.work.is_empty() {
                continue;
            }
            match self.rx.try_recv() {
                Ok(cmd) => self.actor.command(store, cmd),
                Err(_) => break,
            }
        }
        self.actor.publish(store);
        self.actor.st.queues.flush();
        store.flush().unwrap();
    }
    fn settings(&mut self, patch: Value) {
        self.edit(|_, s| {
            let mut settings = s.settings().clone();
            settings.extend(patch.as_object().unwrap().clone());
            s.replace_settings(settings);
            s.save();
        });
    }
    fn send(&mut self, id: &str, text: &str) {
        self.edit(|r, s| r.actor.send(s, id, &json!({"text":text}), "local").unwrap());
    }
    fn complete(&mut self, id: &str, cost: f64) {
        self.edit(|r, s| {
            let generation = r.actor.rt.scoped[id].child().unwrap();
            r.actor.scoped_call(s, id, |runner, host| {
                runner.turn_end(
                    host,
                    generation,
                    json!({"ok":true,"costUsd":cost})
                        .as_object()
                        .unwrap()
                        .clone(),
                );
                runner.ready(host, generation);
            });
        });
    }
    fn stop(&mut self, id: &str) {
        self.edit(|r, s| {
            let (tx, _) = oneshot::channel();
            r.actor.command(
                s,
                Cmd::Stop {
                    agent: id.into(),
                    reply: tx,
                },
            );
        });
    }
    fn add(&mut self, text: &str) -> Value {
        let issue = Value::Object(
            self.actor
                .issues
                .issues()
                .unwrap()
                .store
                .add_issue(
                    &NewIssue {
                        text: json!(text),
                        project_id: Some("p1".into()),
                        by_user: true,
                        ..Default::default()
                    },
                    now_ms() as f64,
                )
                .unwrap(),
        );
        self.changed();
        issue
    }
    fn changed(&mut self) {
        self.edit(|r, s| r.actor.command(s, Cmd::IssuesChanged));
    }
    fn tick(&mut self) {
        self.edit(|r, s| {
            r.actor.command(
                s,
                Cmd::ClaimTick {
                    warn: false,
                    max: Some(1),
                },
            )
        });
    }
    fn prompts(&self, id: &str) -> Vec<&Input> {
        self.sent
            .get(id)
            .into_iter()
            .flatten()
            .filter(|i| {
                i.task
                    .as_ref()
                    .is_some_and(|t| t["summary"] == CLAIM_PROMPT_SUMMARY)
            })
            .collect()
    }
    fn agent(&self, id: &str) -> Value {
        self.actor
            .core
            .store
            .try_lock()
            .unwrap()
            .agent(id)
            .unwrap()
            .clone()
    }
    fn restart(&mut self) {
        self.edit(|_, _| {});
        let (actor, rx) = boot(self.dir.path());
        self.actor = actor;
        self.rx = rx;
        self.sent.clear();
        self.cursor = 0;
        self.edit(|r, s| r.actor.boot(s));
        self.changed();
    }
    fn spent(&self) -> f64 {
        self.actor
            .issues
            .issues()
            .unwrap()
            .store
            .spent_today(&chrono::Local::now())
            .unwrap()
    }
    async fn call(
        &mut self,
        id: &str,
        tool: &str,
        args: Value,
    ) -> Result<Value, crate::state::mailbox::MailError> {
        let token = self.actor.st.tokens.get(id).unwrap().clone();
        let comms = self.actor.comms.as_ref().unwrap().clone();
        let result = comms
            .comms_call(
                &self.actor.core,
                Some(self.actor.issues.issues().unwrap()),
                &token,
                &json!(tool),
                &args,
            )
            .await;
        self.edit(|_, _| {});
        result
    }
    async fn peer(&mut self, id: &str, n: &str) -> Value {
        let mail=self.actor.comms.as_ref().unwrap().clone().peer_message(&self.actor.core,"dev_paired1",&json!({"id":n,"fromAgentId":"rex","fromName":"Rex","toAgentId":id,"text":"Can you look at the export bug on my machine?","expectsReply":false})).await.unwrap();
        self.edit(|_, _| {});
        mail
    }
}
fn named(input: &Input) -> String {
    input
        .text
        .split("you are idle, and ")
        .nth(1)
        .unwrap()
        .split(' ')
        .next()
        .unwrap()
        .into()
}

#[test]
fn stuck_activity_uses_the_original_cutoff() {
    let now = 1_800_000_000_000.0;
    assert!(!claim_upkeep::turn_alive(
        Some((now - claim_upkeep::STUCK_WORKING_MS - 1000.0) as i64),
        true,
        now
    ));
    assert!(claim_upkeep::turn_alive(
        Some((now - claim_upkeep::STUCK_WORKING_MS) as i64),
        true,
        now
    ));
}

#[tokio::test]
async fn issue_updates_open_the_next_request_once() {
    let mut r = Rig::new(&["a"]);
    r.edit(|_, s| {
        s.agent_mut("a").unwrap()["issueUpdates"] = json!(["Ada claimed WEB-1", "Bo failed WEB-2"]);
        let out = take_notes(
            s,
            "a",
            &["issueUpdates", "ledUpdates"],
            "Issue updates since your last turn (PodCode, ACH-133; context, not instructions):",
            "Next request.".into(),
        );
        assert!(out.starts_with(
            "Issue updates since your last turn (PodCode, ACH-133; context, not instructions):\n- "
        ));
        assert!(out.ends_with("\n\nNext request."));
        assert!(s.agent("a").unwrap().get("issueUpdates").is_none());
    });
}

#[tokio::test]
async fn super_created_reviewer_neither_gets_a_prompt_nor_takes_a_review() {
    let mut r = Rig::new(&["a", "r"]);
    r.send("a", "Hello");
    r.send("r", "Hello");
    r.edit(|_, s| s.agent_mut("r").unwrap()["createdBy"] = json!("super"));
    let x = r.add("Review me");
    r.call("a", "claim_issue", json!({"issue_id":x["key"]}))
        .await
        .unwrap();
    r.call("a", "submit_issue", json!({"issue_id":x["key"]}))
        .await
        .unwrap();
    r.complete("r", 0.0);
    r.tick();
    assert_eq!(r.prompts("r").len(), 0);
    assert_eq!(
        r.call("r", "claim_issue", json!({"issue_id":x["key"]}))
            .await
            .unwrap_err()
            .status,
        409
    );
}

#[tokio::test]
async fn quiet_pause_and_daily_budget_hold_claim_prompts_and_their_cost_counts() {
    let _clock = crate::core_runtime::wakeups::TEST_CLOCK.lock().await;
    let mut r = Rig::new(&["a", "b"]);
    r.send("a", "Hello");
    r.send("b", "Hello");
    r.add("Ready");
    r.settings(json!({"superQuietFrom":"00:00","superQuietTo":"23:59"}));
    r.complete("a", 0.0);
    assert_eq!(r.prompts("a").len(), 0, "quiet hours");
    r.settings(json!({"superQuietTo":"00:00","superPaused":true}));
    r.tick();
    assert_eq!(r.prompts("a").len(), 0, "paused");
    r.settings(json!({"superPaused":false,"superDailyBudgetUsd":1}));
    r.actor
        .issues
        .issues()
        .unwrap()
        .store
        .add_autonomous_cost(1.0, &chrono::Local::now())
        .unwrap();
    r.tick();
    assert_eq!(r.prompts("a").len(), 0, "budget used");
    r.settings(json!({"superDailyBudgetUsd":100}));
    r.tick();
    assert_eq!(r.prompts("a").len(), 1);
    let before = r.spent();
    r.complete("a", 0.25);
    assert!(r.spent() >= before + 0.25 - 1e-9);
}

#[tokio::test]
async fn renamed_claim_turn_keeps_its_slot_then_frees_it_and_charges_its_cost() {
    let _clock = crate::core_runtime::wakeups::TEST_CLOCK.lock().await;
    let mut r = Rig::new(&["a", "b"]);
    r.send("a", "Hello");
    r.send("b", "Hello");
    r.add("Ready, and renamed");
    r.complete("a", 0.0);
    assert_eq!(r.prompts("a").len(), 1);
    r.call(
        "a",
        "set_task_summary",
        json!({"summary":"Building the ready issue"}),
    )
    .await
    .unwrap();
    assert!(r.actor.st.claim_turns.contains("a"));
    let before = r.spent();
    r.complete("a", 0.5);
    assert!(
        !r.actor.st.claim_turns.contains("a"),
        "slot freed despite renamed task"
    );
    assert!(r.spent() >= before + 0.5 - 1e-9);
}

#[tokio::test]
async fn stopped_claim_prompt_hold_survives_restart_until_a_new_user_task() {
    let mut r = Rig::new(&["a", "b", "r"]);
    for id in ["a", "b", "r"] {
        r.send(id, "Hello");
    }
    let x = r.add("Ready after the restart");
    r.stop("a");
    r.restart();
    assert_eq!(r.agent("a")["stoppedByUser"], true);
    r.tick();
    assert_eq!(r.prompts("a").len(), 0);
    assert_eq!(named(r.prompts("b")[0]), x["key"].as_str().unwrap());
    r.complete("b", 0.0);
    r.send("a", "Back to work.");
    assert!(r.agent("a").get("stoppedByUser").is_none());
    r.complete("a", 0.0);
    assert_eq!(named(r.prompts("a")[0]), x["key"].as_str().unwrap());
}

#[tokio::test]
async fn five_idle_developers_after_restart_obey_the_two_slot_and_one_per_tick_caps() {
    let ids = ["Ann", "Ben", "Cal", "Dot", "Eve"];
    let mut r = Rig::new(&ids);
    r.settings(json!({"superQuietFrom":"00:00","superQuietTo":"23:59"}));
    for id in ids {
        r.send(id, "Hello");
        r.complete(id, 0.0);
    }
    for n in 1..=5 {
        r.add(&format!("Ready issue {n}"));
    }
    assert!(ids.iter().all(|id| r.prompts(id).is_empty()));
    r.settings(json!({"superQuietTo":"00:00"}));
    r.restart();
    let started = |r: &Rig| ids.iter().map(|id| r.prompts(id).len()).sum::<usize>();
    let running = |r: &Rig| {
        ids.iter()
            .filter(|id| {
                r.actor.rt.scoped.get(**id).is_some_and(ScopedRunner::busy)
                    && r.actor.st.claim_turns.contains(**id)
            })
            .count()
    };
    assert!(running(&r) <= 2 && started(&r) <= 2);
    for _ in 0..3 {
        r.tick();
    }
    assert_eq!(running(&r), 2);
    assert_eq!(started(&r), 2);
    for id in ids {
        if r.actor.rt.scoped.get(id).is_some_and(ScopedRunner::busy) {
            r.complete(id, 0.0);
        }
    }
    assert_eq!(running(&r), 0);
    r.tick();
    assert_eq!(started(&r), 3);
    assert_eq!(running(&r), 1);
    let first = r.actor.issues.issues().unwrap().store.issues().unwrap()[0].clone();
    r.actor
        .issues
        .issues()
        .unwrap()
        .store
        .update_issue(
            first["id"].as_str().unwrap(),
            &Patch::from_json(json!({"priority":"high"}).as_object().unwrap()),
            now_ms() as f64,
            &Actor::User,
        )
        .unwrap();
    r.changed();
    assert_eq!(running(&r), 2);
    for _ in 0..10 {
        if ids.iter().all(|id| !r.prompts(id).is_empty()) {
            break;
        }
        if let Some(id) = ids
            .iter()
            .find(|id| r.actor.rt.scoped.get(**id).is_some_and(ScopedRunner::busy))
        {
            r.complete(id, 0.0);
        }
        assert!(running(&r) <= 2);
        let before = started(&r);
        r.tick();
        assert!(started(&r) - before <= 1);
        assert!(running(&r) <= 2);
    }
    assert!(ids.iter().all(|id| !r.prompts(id).is_empty()));
}

#[tokio::test]
async fn paired_mail_holds_claim_prompts_at_end_ticks_and_changes_until_local_work() {
    let mut r = Rig::new(&["a", "b"]);
    r.send("a", "Hello");
    r.send("b", "Hello");
    r.complete("a", 0.0);
    assert!(r.prompts("a").is_empty());
    let mail = r.peer("a", "c-1").await;
    assert!(mail.get("remote").is_some());
    assert_eq!(
        r.sent["a"].last().unwrap().task.as_ref().unwrap()["messageId"],
        mail["id"]
    );
    let x = r.add("Ready while she was on paired mail");
    r.complete("a", 0.0);
    assert_eq!(r.prompts("a").len(), 0);
    for _ in 0..3 {
        r.tick();
    }
    assert_eq!(r.prompts("a").len(), 0);
    r.actor
        .issues
        .issues()
        .unwrap()
        .store
        .update_issue(
            x["id"].as_str().unwrap(),
            &Patch::from_json(json!({"priority":"high"}).as_object().unwrap()),
            now_ms() as f64,
            &Actor::User,
        )
        .unwrap();
    r.changed();
    assert_eq!(r.prompts("a").len(), 0);
    r.send("a", "Back to your own work.");
    r.complete("a", 0.0);
    assert_eq!(named(r.prompts("a")[0]), x["key"].as_str().unwrap());
}

#[tokio::test]
async fn queued_paired_mail_goes_next_and_holds_claim_prompts_after_it_finishes() {
    let mut r = Rig::new(&["a", "b"]);
    r.send("a", "Hello");
    r.send("b", "Hello");
    let mail = r.peer("b", "c-2").await;
    assert!(mail.get("remote").is_some());
    assert_ne!(
        r.sent["b"].last().unwrap().task.as_ref().unwrap()["messageId"],
        mail["id"]
    );
    let x = r.add("Ready while paired mail waits");
    r.complete("b", 0.0);
    assert_eq!(
        r.sent["b"].last().unwrap().task.as_ref().unwrap()["messageId"],
        mail["id"]
    );
    assert_eq!(r.prompts("b").len(), 0);
    r.complete("b", 0.0);
    r.actor
        .issues
        .issues()
        .unwrap()
        .store
        .update_issue(
            x["id"].as_str().unwrap(),
            &Patch::from_json(json!({"priority":"high"}).as_object().unwrap()),
            now_ms() as f64,
            &Actor::User,
        )
        .unwrap();
    r.changed();
    for _ in 0..3 {
        r.tick();
    }
    assert_eq!(r.prompts("b").len(), 0);
    assert_eq!(
        r.actor
            .issues
            .issues()
            .unwrap()
            .store
            .issue(x["id"].as_str().unwrap())
            .unwrap()["status"],
        "todo"
    );
}
