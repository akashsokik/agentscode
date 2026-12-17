//! ACH-555: direct ports of sideAnswers' Mailbox cases and staleMail's queue cases.
//! Delivery records the real native Mailbox callbacks; no engine or service runs.
use crate::state::{
    mailbox::{Ctx, Delivery, Mailbox, SideAnswer, SIDE_LIMIT},
    store::Store,
    texts::{REPEAT_WINDOW_MS, SIDE_DEFER},
};
use serde_json::{json, Map, Value};
use std::{
    collections::HashSet,
    sync::{Arc, Mutex},
};

#[derive(Default)]
struct Host {
    busy: HashSet<String>,
    sent: Vec<(String, String, Value)>,
    asked: Vec<(Value, String)>,
    settled: Vec<Option<Value>>,
    side: bool,
    available: bool,
    hold: bool,
    news: Vec<Vec<String>>,
}
impl Delivery for Host {
    fn ready(&mut self, id: &str) -> bool {
        !self.busy.contains(id)
    }
    fn send(&mut self, id: &str, text: &str, task: Value) -> Result<(), String> {
        self.busy.insert(id.into());
        self.sent.push((id.into(), text.into(), task));
        Ok(())
    }
    fn changed(&mut self, _: &mut Store, _: &Value) {}
    fn conversation_changed(&mut self, _: &Value) {}
    fn in_channel(&mut self, _: &Store, _: &str, _: &str) -> bool {
        true
    }
    fn hold(&mut self, _: &Store, _: &str, _: &Value, _: &Value) -> Option<String> {
        self.hold.then(|| "Quiet hours.".into())
    }
    fn answers_beside(&self) -> bool {
        self.side
    }
    fn side(&mut self, id: &str, message: &Value, prompt: &str) -> bool {
        if id != "s" || !self.available {
            return false;
        }
        self.asked.push((message.clone(), prompt.into()));
        true
    }
    fn side_settled(&mut self, _: &str, _: &Value, reply: Option<&Value>, _: Option<&str>) {
        self.settled.push(reply.cloned());
    }
    fn issue_news(&mut self, _: &Value, keys: &[String]) -> Option<String> {
        self.news.push(keys.into());
        None
    }
}
struct Fixture {
    dir: tempfile::TempDir,
    store: Store,
    mail: Mailbox,
    host: Host,
    clock: Arc<Mutex<f64>>,
}
impl Fixture {
    fn new(side: bool) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let mut store = Store::open(dir.path()).unwrap();
        store.set_project(json!({"id":"p1","name":"web","path":"/tmp/web","exists":true,"isGit":true,"createdAt":0,"code":"WEB"}));
        for id in ["a", "b", "c", "d", "s"] {
            store.set_agent(json!({"id":id,"name":id.to_uppercase(),"engine":"claude","projectIds":["p1"],"role":if id=="s" {"super"} else {"dev"},"status":"idle","autonomy":"edits"}));
        }
        let clock = Arc::new(Mutex::new(1_000_000.0));
        let now = clock.clone();
        let mut seq = 0;
        let mail = Mailbox::new(
            Box::new(move || *now.lock().unwrap()),
            Box::new(move || {
                seq += 1;
                format!("m{seq}")
            }),
        );
        Self {
            dir,
            store,
            mail,
            clock,
            host: Host {
                side,
                available: true,
                ..Host::default()
            },
        }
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
    fn send(&mut self, from: &str, to: &str, text: &str) -> Value {
        self.call(|m, c| m.send(c, from, to, text, true, Map::new()).unwrap())
    }
    fn run(&mut self) {
        self.call(|m, c| m.run_scheduled(c));
    }
    fn msg(&self, original: &Value) -> &Value {
        &self.store.messages()[self.store.message_index(id(original)).unwrap()]
    }
    fn replies(&self, original: &Value) -> Vec<Value> {
        self.store
            .messages()
            .iter()
            .filter(|m| m["replyTo"] == original["id"])
            .cloned()
            .collect()
    }
    fn answer(&mut self, q: &Value, ok: bool, text: &str, error: Option<&str>) {
        self.call(|m, c| {
            m.settle_side(
                c,
                "s",
                id(q),
                SideAnswer {
                    ok,
                    text: text.into(),
                    error: error.map(String::from),
                },
            )
        });
        self.run();
    }
    fn free(&mut self, agent: &str) {
        self.host.busy.remove(agent);
        self.call(|m, c| {
            m.finish(c, agent, true, None);
            m.drain(c, agent)
        });
        self.run();
    }
}
fn id(v: &Value) -> &str {
    v["id"].as_str().unwrap()
}

#[test]
fn busy_question_replies_as_recipient_without_restarting_its_turn() {
    let mut t = Fixture::new(true);
    t.host.busy.insert("s".into());
    let q = t.send("a", "s", "Which branch do I base ACH-50 on?");
    t.run();
    assert!(t.host.sent.is_empty());
    assert_eq!(t.host.asked.len(), 1);
    assert_eq!(t.msg(&q)["status"], "delivering");
    assert!(t.host.asked[0]
        .1
        .contains("Which branch do I base ACH-50 on?"));
    assert!(t.host.asked[0].1.contains(SIDE_DEFER));
    t.answer(&q, true, "Base it on main.", None);
    assert_eq!(t.msg(&q)["status"], "delivered");
    let replies = t.replies(&q);
    let reply = &replies[0];
    assert_eq!(reply["fromAgentId"], "s");
    assert_eq!(reply["toAgentId"], "a");
    assert_eq!(reply["text"], "Base it on main.");
    assert_eq!(reply["expectsReply"], false);
    assert_eq!(reply["conversationId"], q["conversationId"]);
    assert_eq!(t.host.sent.last().unwrap().0, "a");
    assert_eq!(t.host.settled[0].as_ref().unwrap()["id"], reply["id"]);
    t.free("s");
    assert_eq!(t.host.sent.iter().filter(|d| d.0 == "s").count(), 0);
}

#[test]
fn side_questions_from_two_teammates_settle_independently() {
    let mut t = Fixture::new(true);
    t.host.busy.insert("s".into());
    let first = t.send("a", "s", "First question?");
    t.run();
    let second = t.send("b", "s", "Second question?");
    t.run();
    assert_eq!(t.host.asked.len(), 2);
    t.answer(&second, true, "Answer two.", None);
    assert_eq!(t.msg(&second)["status"], "delivered");
    assert_eq!(t.msg(&first)["status"], "delivering");
    t.answer(&first, true, "Answer one.", None);
    assert_eq!(t.msg(&first)["status"], "delivered");
}

#[test]
fn side_answers_exclude_delegations_reports_mentions_and_news() {
    let mut t = Fixture::new(true);
    t.store.agent_mut("a").unwrap()["role"] = json!("lead");
    let handed = t.call(|m, c| {
        m.delegate(
            c,
            "s",
            "c",
            json!({"kind":"implementation","task":"Build it.","acceptanceCriteria":"Built."}),
            "",
        )
        .unwrap()
    });
    t.run();
    t.host.busy.insert("s".into());
    let task = t.call(|m, c| {
        m.delegate(
            c,
            "a",
            "s",
            json!({"kind":"implementation","task":"Coordinate this.","acceptanceCriteria":"Done."}),
            "",
        )
        .unwrap()
    });
    let news = t.call(|m, c| {
        m.send(c, "b", "s", "FYI: the build is green.", false, Map::new())
            .unwrap()
    });
    let report = t.call(|m, c| {
        m.report(
            c,
            "c",
            id(&handed),
            json!({"outcome":"done","summary":"Built.","evidence":"Ran it."}),
        )
        .unwrap()
    });
    // Preserve the original adversarial report.expectsReply mutation through the persisted JSON boundary.
    t.store.flush().unwrap();
    let state_file = t.dir.path().join("state.json");
    let mut state: Value = serde_json::from_slice(&std::fs::read(&state_file).unwrap()).unwrap();
    state["messages"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|m| m["id"] == report["id"])
        .unwrap()["expectsReply"] = json!(true);
    std::fs::write(&state_file, serde_json::to_vec(&state).unwrap()).unwrap();
    t.store = Store::open(t.dir.path()).unwrap();
    let mention = t.call(|m, c| {
        m.mention(
            c,
            "d",
            "s",
            "Can you look at this thread?",
            true,
            "channel-1",
            "post-1",
        )
        .unwrap()
    });
    t.run();
    t.call(|m, c| m.drain(c, "s"));
    t.run();
    assert!(t.host.asked.is_empty());
    for q in [task, news, report, mention] {
        assert_eq!(t.msg(&q)["status"], "queued");
    }
}

#[test]
fn stopped_conversation_cancels_side_question_without_a_reply() {
    let mut t = Fixture::new(true);
    t.host.busy.insert("s".into());
    let q = t.send("a", "s", "Status?");
    t.run();
    assert_eq!(t.msg(&q)["status"], "delivering");
    t.call(|m, c| {
        m.stop_conversation(c, q["conversationId"].as_str().unwrap())
            .unwrap()
    });
    t.answer(&q, true, "All green.", None);
    assert!(t.replies(&q).is_empty());
    assert_eq!(t.host.settled[0], None);
    t.host.busy.remove("s");
    t.call(|m, c| m.drain(c, "s"));
    t.run();
    assert_eq!(t.msg(&q)["status"], "cancelled");
    assert!(t.host.sent.iter().all(|d| d.0 != "s"));
}

#[test]
fn side_answer_survives_store_reload_until_noted_exactly_once() {
    let mut t = Fixture::new(true);
    t.host.busy.insert("s".into());
    let q = t.send("a", "s", "Which branch?");
    t.run();
    t.answer(&q, true, "main.", None);
    assert_eq!(t.replies(&q)[0]["side"], "pending");
    t.store.flush().unwrap();
    t.store = Store::open(t.dir.path()).unwrap();
    t.mail = Mailbox::new(
        Box::new(|| 0.0),
        Box::new(|| panic!("not creating messages")),
    );
    let told = t.call(|m, c| m.take_side_answers(c, "s", 20));
    assert_eq!(told.len(), 1);
    assert_eq!(told[0].0.as_ref().unwrap()["text"], "Which branch?");
    assert_eq!(told[0].1["text"], "main.");
    assert_eq!(told[0].1["side"], "noted");
    assert!(t.call(|m, c| m.take_side_answers(c, "s", 20)).is_empty());
}

#[test]
fn deferred_failed_or_empty_side_answer_returns_to_main_queue() {
    let mut t = Fixture::new(true);
    t.host.busy.insert("s".into());
    let q = t.send("a", "s", "Can you assign ACH-51 to me?");
    t.run();
    t.answer(&q, true, SIDE_DEFER, None);
    assert_eq!(t.msg(&q)["status"], "queued");
    assert!(t.replies(&q).is_empty());
    assert_eq!(t.host.settled[0], None);
    assert_eq!(t.host.asked.len(), 1);
    t.free("s");
    let sent = t.host.sent.last().unwrap();
    assert_eq!(sent.0, "s");
    assert_eq!(sent.2["messageId"], q["id"]);
    for (ok, text, error) in [(false, "", Some("boom")), (true, "   ", None)] {
        let mut t = Fixture::new(true);
        t.host.busy.insert("s".into());
        let q = t.send("a", "s", "Status?");
        t.run();
        t.answer(&q, ok, text, error);
        assert_eq!(t.msg(&q)["status"], "queued");
        assert!(t.replies(&q).is_empty());
    }
}

#[test]
fn hold_unavailability_idle_and_side_cap_keep_normal_mail_contract() {
    let mut t = Fixture::new(true);
    t.host.hold = true;
    t.host.busy.insert("s".into());
    let q = t.send("a", "s", "Status?");
    t.run();
    assert!(t.host.asked.is_empty());
    assert_eq!(t.msg(&q)["status"], "queued");
    let mut t = Fixture::new(true);
    t.host.available = false;
    t.host.busy.insert("s".into());
    let q = t.send("a", "s", "Status?");
    t.run();
    assert_eq!(t.msg(&q)["status"], "queued");
    t.host.busy.remove("s");
    t.call(|m, c| m.drain(c, "s"));
    t.run();
    assert_eq!(t.host.sent.last().unwrap().2["messageId"], q["id"]);
    let mut t = Fixture::new(true);
    let q = t.send("a", "s", "Status?");
    t.run();
    assert!(t.host.asked.is_empty());
    assert_eq!(t.host.sent.last().unwrap().2["messageId"], q["id"]);
    let mut t = Fixture::new(true);
    t.host.busy.insert("s".into());
    let qs: Vec<_> = ["a", "b", "c"]
        .into_iter()
        .map(|from| t.send(from, "s", &format!("Question from {from}?")))
        .collect();
    t.run();
    assert_eq!(t.host.asked.len(), SIDE_LIMIT);
    assert_eq!(t.msg(&qs[2])["status"], "queued");
    t.call(|m, c| m.stop(c, "s"));
    t.answer(&qs[0], true, "Too late.", None);
    assert_eq!(t.msg(&qs[0])["status"], "cancelled");
    assert!(t.replies(&qs[0]).is_empty());
}

#[test]
fn duplicate_mail_window_identity_expectations_and_one_shot_receipt() {
    let mut t = Fixture::new(false);
    let first = t.send("a", "b", "Please look at the login bug.");
    assert_eq!(t.mail.receipt_note(id(&first)), None);
    *t.clock.lock().unwrap() += 20_000.0;
    let again = t.send("a", "b", "  Please look at the login bug.  ");
    assert_eq!(again["id"], first["id"]);
    assert_eq!(
        t.mail.receipt_note(id(&again)),
        Some(format!(
            "Identical to the message you sent 20 s ago ({}), so it was not sent again.",
            id(&first)
        ))
    );
    assert_eq!(t.mail.receipt_note(id(&again)), None);
    assert_eq!(t.store.messages().len(), 1);
    t.run();
    assert_eq!(t.host.sent.len(), 1);
    t.send("a", "c", "Please look at the login bug.");
    t.send("c", "b", "Please look at the login bug.");
    t.call(|m, c| {
        m.send(
            c,
            "a",
            "b",
            "Please look at the login bug.",
            false,
            Map::new(),
        )
        .unwrap()
    });
    *t.clock.lock().unwrap() += REPEAT_WINDOW_MS;
    assert_ne!(
        t.send("a", "b", "Please look at the login bug.")["id"],
        first["id"]
    );
    assert_eq!(t.store.messages().len(), 5);
}

#[test]
fn failed_mail_retries_reply_dedup_is_per_request_and_handoffs_are_not_repeats() {
    let mut t = Fixture::new(false);
    let first = t.send("a", "b", "Run the suite.");
    t.run();
    t.call(|m, c| m.finish(c, "b", false, Some("boom")));
    assert_eq!(t.msg(&first)["status"], "failed");
    assert_ne!(t.send("a", "b", "Run the suite.")["id"], first["id"]);
    t.free("b");
    let ask = t.send("b", "a", "Which branch?");
    let ask2 = t.send("b", "a", "And which commit?");
    t.run();
    let answer = t.call(|m, c| {
        m.reply(c, "a", id(&ask), "feat/WEB-3-login", false, Map::new())
            .unwrap()
    });
    assert_eq!(
        t.call(|m, c| m
            .reply(c, "a", id(&ask), "feat/WEB-3-login", false, Map::new())
            .unwrap())["id"],
        answer["id"]
    );
    assert_ne!(
        t.call(|m, c| m
            .reply(c, "a", id(&ask2), "feat/WEB-3-login", false, Map::new())
            .unwrap())["id"],
        answer["id"]
    );
    t.store.agent_mut("a").unwrap()["role"] = json!("lead");
    let handoff = |m: &mut Mailbox, c: &mut Ctx| {
        m.delegate(
            c,
            "a",
            "c",
            json!({"kind":"implementation","task":"Fix it.","acceptanceCriteria":"Tests pass."}),
            "",
        )
        .unwrap()
    };
    assert_ne!(t.call(handoff)["id"], t.call(handoff)["id"]);
}

#[test]
fn newer_issue_mail_replaces_only_matching_senders_queued_subset() {
    let mut t = Fixture::new(false);
    t.host.busy.insert("b".into());
    let both = t.send("a", "b", "WEB-5 and WEB-6 share the lexer.");
    let old = t.send("a", "b", "WEB-5: start with the parser.");
    let other = t.send("c", "b", "WEB-5: I can pair on it.");
    let unrelated = t.send(
        "a",
        "b",
        "Lunch at noon? SHA-256 is fine for the cache key.",
    );
    let newer = t.send(
        "a",
        "b",
        "Change of plan on web-5, WEB-5: start with the lexer.",
    );
    assert_eq!(t.msg(&old)["status"], "cancelled");
    assert_eq!(
        t.msg(&old)["error"],
        format!(
            "Replaced by a newer message from A about WEB-5 ({}) before it was delivered.",
            id(&newer)
        )
    );
    for q in [&both, &other, &unrelated] {
        assert_eq!(t.msg(q)["status"], "queued");
    }
    assert_eq!(t.mail.receipt_note(id(&newer)),Some(format!("It replaces your earlier message {} about WEB-5, still queued, so B gets only this one: put everything it needs here.",id(&old))));
    for _ in 0..5 {
        t.free("b");
    }
    for q in [&both, &other, &unrelated, &newer] {
        assert_eq!(t.msg(q)["status"], "delivered");
    }
    assert_eq!(t.msg(&old)["status"], "cancelled");
    assert_eq!(t.host.sent[0].2["messageId"], both["id"]);
    assert!(t
        .host
        .sent
        .iter()
        .all(|d| !d.1.contains("start with the parser")));
}

#[test]
fn decision_hint_does_not_add_issue_keys_or_trigger_replacement_or_news() {
    let mut t = Fixture::new(false);
    t.host.busy.insert("b".into());
    let hint="\n\nDecisions in force that may apply (check with ref_get): WEB-D3 WEB-5 look approved; WEB-D4 Review WEB-6 first.";
    let first = t.send("a", "b", &format!("Lunch at noon?{hint}"));
    let second = t.send("a", "b", &format!("Standup moved to 10.{hint}"));
    assert_eq!(t.msg(&first)["status"], "queued");
    assert!(t.call(|m, c| m.issue_keys(c, &second)).is_empty());
    assert_eq!(t.call(|m, c| m.news_for(c, &first)), None);
    assert!(t.host.news.is_empty());
    assert_eq!(
        t.call(|m, c| m.issue_keys(c, &json!({"text":format!("WEB-7: see below.{hint}")}))),
        ["WEB-7"]
    );
}

#[test]
fn newer_plain_mail_preserves_answers_active_messages_and_handoffs() {
    let mut t = Fixture::new(false);
    let handling = t.send("a", "b", "WEB-5: what broke?");
    t.run();
    assert_eq!(t.msg(&handling)["status"], "delivering");
    t.host.busy.insert("a".into());
    let answer = t.call(|m, c| {
        m.reply(
            c,
            "b",
            id(&handling),
            "WEB-5: the lexer drops tabs.",
            true,
            Map::new(),
        )
        .unwrap()
    });
    t.send("b", "a", "WEB-5 again: tabs and CRLF.");
    assert_eq!(t.msg(&answer)["status"], "queued");
    t.send("a", "b", "WEB-5: see the lexer first.");
    assert_eq!(t.msg(&handling)["status"], "delivering");
    t.store.agent_mut("a").unwrap()["role"] = json!("lead");
    t.host.busy.insert("c".into());
    let plain = t.send("a", "c", "Heads up: WEB-7 is next for you.");
    let handoff=t.call(|m,c|m.delegate(c,"a","c",json!({"kind":"implementation","task":"Build it.","acceptanceCriteria":"Done.","issue":{"id":"i7","key":"WEB-7","title":"Seven"}}),"").unwrap());
    assert_eq!(t.msg(&plain)["status"], "cancelled");
    t.send("a", "c", "WEB-7: one more thing.");
    assert_eq!(t.msg(&handoff)["status"], "queued");
}
