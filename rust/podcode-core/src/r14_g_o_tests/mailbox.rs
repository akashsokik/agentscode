//! ACH-554: exact scenarios and assertions from tests/mailbox.test.ts at d9c3aac4.
use crate::state::{
    mailbox::{Ctx, Delivery, MailError, Mailbox},
    store::{default_settings, Store},
    texts::delivery_prompt,
};
use serde_json::{json, Map, Value};
use std::{
    collections::HashSet,
    path::PathBuf,
    sync::atomic::{AtomicUsize, Ordering},
};

fn agent(id: &str, extra: Value) -> Value {
    let mut a = json!({"id":id,"name":id.to_uppercase(),"engine":"claude","projectIds":["p1"],"worktree":null,"home":format!("/tmp/podcode-test/agents/{id}"),"dreaming":true,"model":"","effort":"","autonomy":"edits","useMcp":false,"role":"dev","instructions":"","status":"idle","activity":"","currentTask":null,"sessionId":null,"createdAt":0,"lastActiveAt":0,"turnStartedAt":null,"unread":false,"costUsd":0,"tokens":0,"turns":0,"queued":0,"lastSummary":"","error":null});
    a.as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    a
}
#[derive(Default)]
struct Host {
    busy: HashSet<String>,
    delivered: Vec<Value>,
    always_ready: bool,
}
impl Delivery for Host {
    fn ready(&mut self, id: &str) -> bool {
        self.always_ready || !self.busy.contains(id)
    }
    fn send(&mut self, id: &str, text: &str, task: Value) -> Result<(), String> {
        if !self.always_ready {
            self.busy.insert(id.into());
        }
        self.delivered
            .push(json!({"agentId":id,"text":text,"task":task}));
        Ok(())
    }
    fn changed(&mut self, _: &mut Store, _: &Value) {}
    fn conversation_changed(&mut self, _: &Value) {}
}
struct Fixture {
    store: Store,
    mail: Mailbox,
    host: Host,
    dir: PathBuf,
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}
impl Fixture {
    fn new(agents: Vec<Value>, settings: Value) -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let dir = std::env::temp_dir().join(format!(
            "ach554-mailbox-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let mut store = Store::open(&dir).unwrap();
        let mut s = default_settings();
        s.extend(settings.as_object().unwrap().clone());
        store.replace_settings(s);
        for a in agents {
            store.set_agent(a);
        }
        Self {
            store,
            mail: mailbox(),
            host: Host::default(),
            dir,
        }
    }
    fn pair() -> Self {
        Self::new(
            vec![agent("a", json!({})), agent("b", json!({}))],
            json!({}),
        )
    }
    fn call<T>(&mut self, f: impl FnOnce(&mut Mailbox, &mut Ctx) -> T) -> T {
        f(
            &mut self.mail,
            &mut Ctx {
                store: &mut self.store,
                host: &mut self.host,
            },
        )
    }
    fn send(&mut self, from: &str, to: &str, text: &str) -> Result<Value, MailError> {
        self.call(|m, c| m.send(c, from, to, text, true, Map::new()))
    }
    fn reply(&mut self, from: &str, id: &str, text: &str) -> Result<Value, MailError> {
        self.call(|m, c| m.reply(c, from, id, text, false, Map::new()))
    }
    fn settle(&mut self) {
        self.call(|m, c| m.run_scheduled(c));
    }
    fn finish(&mut self, id: &str, ok: bool, error: Option<&str>) {
        self.call(|m, c| m.finish(c, id, ok, error));
    }
    fn recover(&mut self) {
        self.call(|m, c| m.recover(c));
    }
    fn message(&self, id: &str) -> &Value {
        self.store
            .messages()
            .iter()
            .find(|m| m["id"] == id)
            .unwrap()
    }
    fn patch(&mut self, f: impl FnOnce(&mut Value)) {
        // Restore the precise persisted input through Store's public loader; no test-only production mutation API.
        let agents = self.store.agents().cloned().collect::<Vec<_>>();
        let mut state: Value = serde_json::from_str(&self.store.snapshot()).unwrap();
        f(&mut state);
        std::fs::write(
            self.dir.join("state.json"),
            serde_json::to_vec(&state).unwrap(),
        )
        .unwrap();
        self.store = Store::open(&self.dir).unwrap();
        for a in agents {
            self.store.set_agent(a);
        }
    }
}
fn mailbox() -> Mailbox {
    let mut n = 0;
    Mailbox::new(
        Box::new(|| 0.0),
        Box::new(move || {
            n += 1;
            format!("m{n}")
        }),
    )
}
fn id(v: &Value) -> &str {
    v["id"].as_str().unwrap()
}
fn refusal<T: std::fmt::Debug>(r: Result<T, MailError>, code: u16) {
    assert_eq!(r.unwrap_err().status, code);
}
fn conversation(id: &str, by: &str, stopped: bool) -> Value {
    json!({"id":id,"startedBy":by,"messageLimit":12,"stopped":stopped,"createdAt":0})
}
fn msg(id: &str, conv: &str, status: &str, extra: Value) -> Value {
    let mut m = json!({"id":id,"conversationId":conv,"fromAgentId":"a","fromName":"A","toAgentId":"b","toName":"B","text":id,"expectsReply":true,"ts":0,"status":status});
    m.as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    m
}

#[test]
fn send_returns_a_queued_receipt_before_delivery() {
    let mut f = Fixture::pair();
    let receipt = f.send("a", "b", "Please review src/app.ts").unwrap();
    assert_eq!(receipt["status"], "queued");
    assert_eq!(f.host.delivered.len(), 0);
    f.settle();
    assert_eq!(f.host.delivered.len(), 1);
    let d = &f.host.delivered[0];
    assert_eq!(d["agentId"], "b");
    assert_eq!(d["task"]["source"], "agent");
    assert_eq!(d["task"]["messageId"], receipt["id"]);
    assert!(d["text"]
        .as_str()
        .unwrap()
        .contains(&format!("message_id {}", id(&receipt))));
    assert_eq!(f.message(id(&receipt))["status"], "delivering");
}
#[test]
fn recipient_handles_one_turn_at_a_time() {
    let mut f = Fixture::new(
        ["a", "b", "c"].map(|a| agent(a, json!({}))).to_vec(),
        json!({}),
    );
    f.send("a", "c", "first").unwrap();
    f.settle();
    f.send("b", "c", "second").unwrap();
    f.settle();
    assert_eq!(f.host.delivered.len(), 1);
    f.host.busy.remove("c");
    f.finish("c", true, None);
    f.call(|m, c| m.drain(c, "c"));
    f.settle();
    assert_eq!(f.host.delivered.len(), 2);
    assert!(f.host.delivered[1]["text"]
        .as_str()
        .unwrap()
        .contains("second"));
}
#[test]
fn finish_records_failure_and_error() {
    let mut f = Fixture::pair();
    let m = f.send("a", "b", "hello").unwrap();
    f.settle();
    f.finish("b", false, Some("boom"));
    assert_eq!(f.message(id(&m))["status"], "failed");
    assert_eq!(f.message(id(&m))["error"], "boom");
}
#[test]
fn conversation_budget_counts_replies_and_checks_recipient() {
    let mut f = Fixture::new(
        vec![agent("a", json!({})), agent("b", json!({}))],
        json!({"messageLimit":2}),
    );
    let first = f.send("a", "b", "one").unwrap();
    f.settle();
    let reply = f.reply("b", id(&first), "two").unwrap();
    assert_eq!(reply["conversationId"], first["conversationId"]);
    f.host.busy.remove("b");
    refusal(f.reply("b", id(&first), "three"), 409);
    let mut f = Fixture::new(
        ["a", "b", "c"].map(|a| agent(a, json!({}))).to_vec(),
        json!({}),
    );
    let message = f.send("a", "b", "question").unwrap();
    refusal(f.reply("c", id(&message), "not mine"), 403);
    refusal(f.reply("a", id(&message), "my own"), 403);
}
#[test]
fn awareness_activity_sharing_and_readonly_permissions() {
    let mut f = Fixture::new(
        vec![
            agent("a", json!({})),
            agent("b", json!({"projectIds":["p2"]})),
        ],
        json!({"awareness":"project"}),
    );
    assert_eq!(
        f.call(|m, c| m.teammates(c, "a")).unwrap(),
        Vec::<Value>::new()
    );
    refusal(f.send("a", "b", "hi"), 403);
    let mut f = Fixture::new(
        vec![
            agent("a", json!({})),
            agent("b", json!({})),
            agent("c", json!({"projectIds":["p2"]})),
        ],
        json!({"awareness":"off"}),
    );
    assert_eq!(
        f.call(|m, c| m.teammates(c, "a"))
            .unwrap()
            .iter()
            .map(|a| a["id"].clone())
            .collect::<Vec<_>>(),
        vec![json!("b")]
    );
    assert_eq!(f.send("a", "b", "hi").unwrap()["status"], "queued");
    refusal(f.send("a", "c", "hi"), 403);
    let mut f = Fixture::new(
        vec![
            agent("a", json!({})),
            agent("b", json!({"projectIds":["p2"]})),
        ],
        json!({"awareness":"all"}),
    );
    assert_eq!(f.call(|m, c| m.teammates(c, "a")).unwrap().len(), 1);
    assert_eq!(f.send("a", "b", "hi").unwrap()["status"], "queued");
    let mut f = Fixture::new(
        vec![
            agent("a", json!({})),
            agent(
                "b",
                json!({"currentTask":{"summary":"secret","source":"user"},"activity":"Editing x"}),
            ),
        ],
        json!({"shareActivity":false}),
    );
    let b = f.call(|m, c| m.teammates(c, "a")).unwrap().remove(0);
    assert!(crate::state::jsjson::get(&b, "currentTask").is_none());
    assert!(crate::state::jsjson::get(&b, "activity").is_none());
    let mut f = Fixture::new(
        vec![
            agent("a", json!({"autonomy":"readonly"})),
            agent("b", json!({})),
        ],
        json!({}),
    );
    assert_eq!(
        f.call(|m, c| m.teammates(c, "a")).unwrap()[0]["canMessage"],
        false
    );
}
#[test]
fn delegation_reports_are_authorized_validated_and_idempotent() {
    let mut f = Fixture::new(
        vec![
            agent("lead", json!({"role":"lead"})),
            agent("dev", json!({})),
            agent("tester", json!({"role":"tester"})),
        ],
        json!({}),
    );
    let d = json!({"kind":"validation","task":"Validate login","acceptanceCriteria":"Login works"});
    refusal(
        f.call(|m, c| m.delegate(c, "dev", "tester", d.clone(), "")),
        403,
    );
    let request = f
        .call(|m, c| m.delegate(c, "lead", "tester", d, ""))
        .unwrap();
    assert_eq!(request["delegation"]["kind"], "validation");
    f.settle();
    refusal(
        f.call(|m, c| {
            m.report(
                c,
                "tester",
                id(&request),
                json!({"outcome":"done","summary":"s","evidence":"e"}),
            )
        }),
        400,
    );
    refusal(
        f.call(|m, c| {
            m.report(
                c,
                "dev",
                id(&request),
                json!({"outcome":"passed","summary":"s","evidence":"e"}),
            )
        }),
        403,
    );
    let report = json!({"outcome":"passed","summary":"All good","evidence":"npm test: 12 passed"});
    let receipt = f
        .call(|m, c| m.report(c, "tester", id(&request), report.clone()))
        .unwrap();
    assert_eq!(receipt["toAgentId"], "lead");
    assert_eq!(
        f.call(|m, c| m.report(c, "tester", id(&request), report))
            .unwrap()["id"],
        receipt["id"]
    );
    assert_eq!(
        f.call(|m, c| m.delegations(c, "lead")).unwrap()[0]["state"],
        "passed"
    );
}
#[test]
fn stop_cancels_mail_until_a_user_task() {
    let mut f = Fixture::new(
        ["a", "b", "c", "d"].map(|a| agent(a, json!({}))).to_vec(),
        json!({}),
    );
    let first = f.send("a", "b", "one").unwrap();
    f.settle();
    let queued = f.send("c", "b", "two").unwrap();
    f.call(|m, c| m.stop(c, "b"));
    assert_eq!(f.message(id(&first))["status"], "cancelled");
    assert_eq!(f.message(id(&queued))["status"], "cancelled");
    refusal(f.send("a", "b", "again"), 409);
    refusal(f.send("a", "c", "more"), 409);
    f.mail.user_task("b");
    assert_eq!(f.send("d", "b", "again").unwrap()["status"], "queued");
    assert_eq!(f.host.delivered.len(), 1);
}
#[test]
fn recover_retries_interrupted_mail_only_once() {
    let mut f = Fixture::pair();
    f.patch(|s| {
        s["conversations"] = json!([
            conversation("c1", "a", false),
            conversation("c2", "a", false)
        ]);
        s["messages"] = json!([
            msg("m1", "c1", "queued", json!({"text":"x"})),
            msg("m2", "c1", "delivering", json!({"text":"y"})),
            msg("m3", "c2", "delivered", json!({"text":"z"}))
        ]);
    });
    f.recover();
    assert_eq!(
        f.store
            .messages()
            .iter()
            .map(|m| json!([m["status"], m.get("redelivered").unwrap_or(&json!(false))]))
            .collect::<Vec<_>>(),
        vec![
            json!(["queued", false]),
            json!(["queued", true]),
            json!(["delivered", false])
        ]
    );
    assert_eq!(f.store.conversations()[0]["stopped"], false);
    assert_eq!(f.store.conversations()[1]["stopped"], false);
    assert!(delivery_prompt(&f.store.messages()[1], None)
        .starts_with("Redelivered after PodCode restarted"));
    assert!(!delivery_prompt(&f.store.messages()[0], None).contains("Redelivered"));
    f.patch(|s| s["messages"][1]["status"] = json!("delivering"));
    f.recover();
    assert_eq!(f.store.messages()[1]["status"], "failed");
    assert!(f.store.messages()[1]["error"]
        .as_str()
        .unwrap()
        .contains("restarted twice"));
}
#[test]
fn delivery_prompt_frames_peer_context() {
    let p = delivery_prompt(
        &msg(
            "m1",
            "c",
            "delivering",
            json!({"fromName":"Ada","toName":"Bo","text":"Run the tests"}),
        ),
        None,
    );
    assert!(p.contains("not a new instruction from the user"));
    assert!(p.contains("reply tool with message_id m1"));
    assert!(p.ends_with("Run the tests"));
}
#[test]
fn finished_conversation_accepts_late_reply_after_restarts() {
    let mut f = Fixture::pair();
    let sent = f.send("a", "b", "please review").unwrap();
    f.settle();
    f.finish("b", true, None);
    assert_eq!(f.message(id(&sent))["status"], "delivered");
    f.recover();
    f.recover();
    let c = f
        .store
        .conversations()
        .iter()
        .find(|c| c["id"] == sent["conversationId"])
        .unwrap();
    assert_eq!(c["stopped"], false);
    assert!(crate::state::jsjson::get(c, "stoppedBy").is_none());
    assert_eq!(
        f.reply("b", id(&sent), "approved").unwrap()["status"],
        "queued"
    );
}
#[test]
fn user_stopped_conversations_stay_stopped_after_restarts() {
    let mut f = Fixture::new(
        ["a", "b", "c"].map(|a| agent(a, json!({}))).to_vec(),
        json!({}),
    );
    f.patch(|s| {
        s["conversations"] = json!([
            conversation("idle", "a", false),
            conversation("busy", "c", false)
        ]);
        s["messages"] = json!([
            msg("i1", "idle", "delivered", json!({})),
            msg(
                "b1",
                "busy",
                "delivered",
                json!({"fromAgentId":"c","toAgentId":"b"})
            )
        ]);
    });
    f.call(|m, c| m.stop_conversation(c, "idle")).unwrap();
    f.call(|m, c| m.stop(c, "c"));
    assert_eq!(
        f.store
            .conversations()
            .iter()
            .map(|c| json!([c["id"], c["stopped"], c["stoppedBy"]]))
            .collect::<Vec<_>>(),
        vec![json!(["idle", true, "user"]), json!(["busy", true, "user"])]
    );
    f.recover();
    f.recover();
    assert_eq!(
        f.store
            .conversations()
            .iter()
            .map(|c| json!([c["id"], c["stopped"]]))
            .collect::<Vec<_>>(),
        vec![json!(["idle", true]), json!(["busy", true])]
    );
    refusal(f.reply("b", "i1", "more"), 409);
}
#[test]
fn legacy_boot_stops_reopen_but_user_cancellations_do_not() {
    let mut f = Fixture::pair();
    f.patch(|s| {
        s["conversations"] = json!([
            conversation("boot", "a", true),
            conversation("user", "a", true),
            conversation("failed", "a", true)
        ]);
        s["messages"] = json!([
            msg("m1", "boot", "delivered", json!({})),
            msg(
                "m2",
                "boot",
                "delivered",
                json!({"fromAgentId":"b","toAgentId":"a"})
            ),
            msg("m3", "user", "delivered", json!({})),
            msg(
                "m4",
                "user",
                "cancelled",
                json!({"error":"Conversation stopped by the user."})
            ),
            msg("m5", "failed", "failed", json!({"error":"boom"}))
        ]);
    });
    f.recover();
    assert_eq!(
        f.store
            .conversations()
            .iter()
            .map(|c| json!([c["id"], c["stopped"]]))
            .collect::<Vec<_>>(),
        vec![
            json!(["boot", false]),
            json!(["user", true]),
            json!(["failed", false])
        ]
    );
    assert_eq!(f.message("m5")["status"], "failed");
}
#[test]
fn inflight_recovery_keeps_the_conversation_open() {
    let mut f = Fixture::pair();
    f.patch(|s| {
        s["conversations"] = json!([conversation("live", "a", false)]);
        s["messages"] = json!([
            msg("q", "live", "queued", json!({})),
            msg("d", "live", "delivering", json!({}))
        ]);
    });
    f.recover();
    assert_eq!(
        f.store
            .messages()
            .iter()
            .map(|m| json!([
                m["id"],
                m["status"],
                m.get("redelivered").unwrap_or(&json!(false))
            ]))
            .collect::<Vec<_>>(),
        vec![json!(["q", "queued", false]), json!(["d", "queued", true])]
    );
    assert_eq!(f.store.conversations()[0]["stopped"], false);
    f.call(|m, c| m.drain_all(c));
    assert_eq!(f.host.delivered.len(), 1);
}
#[test]
fn clean_shutdown_preserves_mail_and_accepts_late_reports() {
    let mut f = Fixture::new(
        vec![
            agent("a", json!({"role":"lead"})),
            agent("b", json!({})),
            agent("c", json!({})),
        ],
        json!({}),
    );
    let request = f
        .call(|m, c| {
            m.delegate(
                c,
                "a",
                "b",
                json!({"kind":"implementation","task":"Build it.","acceptanceCriteria":"Built."}),
                "",
            )
        })
        .unwrap();
    f.settle();
    f.finish("b", true, None);
    f.host.busy.remove("b");
    let inflight = f.send("b", "c", "In progress").unwrap();
    f.settle();
    let queued = f.send("a", "c", "Waiting").unwrap();
    f.call(|m, c| m.shutdown(c));
    f.finish("c", false, Some("PodCode is closing."));
    f.call(|m, c| m.drain_all(c));
    f.settle();
    assert_eq!(f.host.delivered.len(), 2);
    f.store = Store::open(&f.dir).unwrap();
    f.mail = mailbox();
    f.host = Host {
        always_ready: true,
        ..Host::default()
    };
    assert_eq!(f.message(id(&inflight))["status"], "delivering");
    assert_eq!(f.message(id(&queued))["status"], "queued");
    assert!(f.store.conversations().iter().all(|c| c["stopped"] == false
        && !crate::state::js::truthy(crate::state::jsjson::get(c, "stoppedBy"))));
    f.recover();
    assert_eq!(f.message(id(&inflight))["redelivered"], true);
    let report = f
        .call(|m, c| {
            m.report(
                c,
                "b",
                id(&request),
                json!({"outcome":"done","summary":"Built.","evidence":"Tests passed."}),
            )
        })
        .unwrap();
    assert_eq!(report["conversationId"], request["conversationId"]);
    f.call(|m, c| m.drain_all(c));
    assert!(f
        .host
        .delivered
        .iter()
        .any(|d| d["task"]["messageId"] == inflight["id"]));
    assert!(!f
        .host
        .delivered
        .iter()
        .any(|d| d["task"]["messageId"] == queued["id"]));
    assert_eq!(f.message(id(&queued))["status"], "delivering");
    f.finish("c", true, None);
    assert_eq!(f.message(id(&queued))["status"], "delivered");
}
