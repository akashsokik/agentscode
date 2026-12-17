//! The Rust Mailbox replaying the TypeScript Mailbox's golden trace (tests/mailboxGolden.test.ts
//! writes it from tests/fixtures/mail/scenarios.ts): the same steps, host answers, ids and clock
//! must give the same host calls, in the same order, with the same JSON, and the same results.

use super::*;
use crate::state::jsjson;
use std::sync::{Arc, Mutex};

fn golden() -> Vec<Value> {
    let file = concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fixtures/mail/mailbox-golden.json");
    serde_json::from_str(&std::fs::read_to_string(file).expect("the Mailbox golden trace (tests/mailboxGolden.test.ts writes it)")).unwrap()
}

/// preparePrompt's time, written as <time> on both sides.
fn timeless(text: &str) -> String {
    let Some(at) = text.find("snapshot at ") else { return text.into() };
    let start = at + "snapshot at ".len();
    match text[start..].find(" (") {
        Some(end) if !text[start..start + end].contains(char::is_whitespace) => format!("{}<time>{}", &text[..start], &text[start + end..]),
        _ => text.into(),
    }
}

struct Host {
    script: Value,
    trace: Vec<String>,
    channel_prompt: bool,
    answers_beside: bool,
    /// Side answers started: (agent, message id).
    sides: Vec<(String, String)>,
}

impl Host {
    fn record(&mut self, call: Value) { self.trace.push(jsjson::to_string(&call)); }
    fn listed(&self, key: &str, id: &str) -> bool {
        self.script.get(key).and_then(Value::as_array).map(|l| l.iter().any(|x| x == id)).unwrap_or(false)
    }
}

impl Delivery for Host {
    fn ready(&mut self, agent: &str) -> bool { self.record(json!(["ready", agent])); !self.listed("notReady", agent) }
    fn send(&mut self, agent: &str, text: &str, task: Value) -> Result<(), String> {
        self.record(json!(["send", agent, timeless(text), task]));
        if self.listed("sendFails", agent) { Err(format!("Could not start {agent}.")) } else { Ok(()) }
    }
    fn changed(&mut self, _store: &mut Store, m: &Value) { self.record(json!(["changed", m])); }
    fn conversation_changed(&mut self, c: &Value) { self.record(json!(["conversationChanged", c])); }
    fn in_channel(&mut self, _store: &Store, channel: &str, agent: &str) -> bool {
        self.record(json!(["inChannel", channel, agent]));
        self.script.pointer(&format!("/channels/{channel}")).and_then(Value::as_array).map(|l| l.iter().any(|x| x == agent)).unwrap_or(false)
    }
    fn channel_prompt(&mut self, _store: &Store, m: &Value) -> Option<String> {
        if !self.channel_prompt { return None; }
        self.record(json!(["channelPrompt", m["id"]]));
        Some(format!("CHANNEL {} {}\n{}", string(get(m, "channelId")), string(get(m, "id")), string(get(m, "text"))))
    }
    fn hold(&mut self, _store: &Store, agent: &str, m: &Value, _c: &Value) -> Option<String> {
        self.record(json!(["hold", agent, m["id"]]));
        self.script.get("hold").and_then(|h| h.get(str_of(m, "text").unwrap_or(""))).and_then(Value::as_str).map(String::from)
    }
    fn user_turn(&mut self, agent: &str) -> bool { self.record(json!(["userTurn", agent])); self.listed("userTurn", agent) }
    fn answers_beside(&self) -> bool { self.answers_beside }
    fn side(&mut self, agent: &str, m: &Value, _prompt: &str) -> bool {
        self.record(json!(["side", agent, m["id"]]));
        if !self.listed("sideFor", agent) { return false; }
        self.sides.push((agent.into(), id_of(m)));
        true
    }
    fn side_settled(&mut self, agent: &str, m: &Value, reply: Option<&Value>, reason: Option<&str>) {
        self.record(json!(["sideSettled", agent, m, reply, reason]));
    }
    fn urgent(&mut self, agent: &str, m: &Value) -> bool {
        self.record(json!(["urgent", agent, m["id"]]));
        self.listed("urgentFrom", str_of(m, "fromAgentId").unwrap_or(""))
    }
    fn issue_news(&mut self, m: &Value, keys: &[String]) -> Option<String> {
        self.record(json!(["issueNews", m["id"], keys]));
        has(&self.script, "news").then(|| format!("NEWS about {}", keys.join(", ")))
    }
    fn queued(&mut self, m: &Value) { self.record(json!(["queued", m["id"]])); }
}

/// "$text:", "$starts:" and "$conv:" arguments, as the TypeScript harness reads them.
fn resolve(store: &Store, a: &Value) -> Value {
    let Some(s) = a.as_str() else {
        if let Value::Object(o) = a { return Value::Object(o.iter().map(|(k, v)| (k.clone(), if v.is_string() { resolve(store, v) } else { v.clone() })).collect()); }
        return a.clone();
    };
    let newest = |f: &dyn Fn(&str) -> bool| store.messages().iter().rev().find(|m| f(str_of(m, "text").unwrap_or(""))).cloned();
    if let Some(t) = s.strip_prefix("$text:") { return newest(&|x| x == t).map(|m| m["id"].clone()).unwrap_or_else(|| a.clone()); }
    if let Some(t) = s.strip_prefix("$starts:") { return newest(&|x| x.starts_with(t)).map(|m| m["id"].clone()).unwrap_or_else(|| a.clone()); }
    if let Some(t) = s.strip_prefix("$conv:") { return newest(&|x| x == t).map(|m| m["conversationId"].clone()).unwrap_or_else(|| a.clone()); }
    a.clone()
}

fn arg_str(args: &[Value], i: usize) -> String { args.get(i).and_then(Value::as_str).unwrap_or("").to_string() }
fn arg_opt(args: &[Value], i: usize) -> Option<String> { args.get(i).and_then(Value::as_str).map(String::from) }
fn arg_bool(args: &[Value], i: usize) -> bool { args.get(i).map(|v| truthy(Some(v))).unwrap_or(false) }
fn metadata(args: &[Value], i: usize) -> Metadata { args.get(i).and_then(Value::as_object).cloned().unwrap_or_default() }

#[test]
fn replays_the_typescript_mailbox_golden_trace() {
    for scenario in golden() {
        let name = scenario["name"].as_str().unwrap().to_string();
        let dir = std::env::temp_dir().join(format!("podcode-mailbox-{}-{}", std::process::id(), name.len()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("state.json"), scenario["state"].as_str().unwrap()).unwrap();
        let mut store = Store::open(&dir).unwrap();
        let fixed = scenario["host"].clone();
        let mut host = Host { script: fixed.clone(), trace: Vec::new(), channel_prompt: has(&fixed, "channelPrompt"), answers_beside: has(&fixed, "answersBeside"), sides: Vec::new() };
        let clock = Arc::new(Mutex::new(0.0_f64));
        let now = { let clock = clock.clone(); Box::new(move || *clock.lock().unwrap()) };
        let mut n = 0;
        let mut mailbox = Mailbox::new(now, Box::new(move || { n += 1; format!("u{n}") }));

        for (i, step) in scenario["steps"].as_array().unwrap().iter().enumerate() {
            let want = &scenario["results"][i];
            host.trace.clear();
            let before = store.flushes();
            let args: Vec<Value> = step.get("args").and_then(Value::as_array).cloned().unwrap_or_default().iter().map(|a| resolve(&store, a)).collect();
            let op = step["op"].as_str().unwrap();
            if op == "host" {
                let mut script = step["host"].clone();
                for k in ["channelPrompt", "answersBeside"] { if let Some(v) = fixed.get(k) { script[k] = v.clone(); } }
                host.script = script;
            }
            // The side answer the host started for this message, if it did (a TypeScript promise to resolve).
            let side_agent = (op == "settleSide").then(|| {
                let id = arg_str(&args, 1);
                host.sides.iter().position(|(_, m)| *m == id).map(|i| host.sides.remove(i).0)
            }).flatten();
            let mut cx = Ctx { store: &mut store, host: &mut host };
            let outcome: Result<Value, MailError> = match op {
                "clock" => { *clock.lock().unwrap() = step["at"].as_f64().unwrap(); Ok(Value::Null) }
                "host" => Ok(Value::Null),
                "send" => mailbox.send(&mut cx, &arg_str(&args, 0), &arg_str(&args, 1), &arg_str(&args, 2), arg_bool(&args, 3), metadata(&args, 4)),
                "reply" => mailbox.reply(&mut cx, &arg_str(&args, 0), &arg_str(&args, 1), &arg_str(&args, 2), arg_bool(&args, 3), Map::new()),
                "mention" => mailbox.mention(&mut cx, &arg_str(&args, 0), &arg_str(&args, 1), &arg_str(&args, 2), arg_bool(&args, 3), &arg_str(&args, 4), &arg_str(&args, 5)),
                "delegate" => mailbox.delegate(&mut cx, &arg_str(&args, 0), &arg_str(&args, 1), args[2].clone(), &arg_str(&args, 3)),
                "report" => mailbox.report(&mut cx, &arg_str(&args, 0), &arg_str(&args, 1), args[2].clone()),
                "fromPeer" => mailbox.receive_from_peer(&mut cx, &arg_str(&args, 0), &args[1]),
                "drain" => { mailbox.drain(&mut cx, &arg_str(&args, 0)); Ok(Value::Null) }
                "drainAll" => { mailbox.drain_all(&mut cx); Ok(Value::Null) }
                "recover" => { mailbox.recover(&mut cx); Ok(Value::Null) }
                "finish" => { mailbox.finish(&mut cx, &arg_str(&args, 0), arg_bool(&args, 1), arg_opt(&args, 2).as_deref()); Ok(Value::Null) }
                "supersede" => { mailbox.supersede(&mut cx, &arg_str(&args, 0), &arg_str(&args, 1)); Ok(Value::Null) }
                "takeUrgent" => Ok(Value::Array(mailbox.take_urgent(&mut cx, &arg_str(&args, 0)))),
                "takeSideAnswers" => Ok(Value::Array(mailbox.take_side_answers(&mut cx, &arg_str(&args, 0), args[1].as_u64().unwrap() as usize).into_iter()
                    .map(|(request, reply)| json!({ "request": request.unwrap_or(undefined()), "reply": reply })).collect())),
                "settleSide" => {
                    if let Some(agent) = &side_agent {
                        let a = &args[2];
                        let answer = SideAnswer { ok: truthy(get(a, "ok")), text: str_of(a, "text").unwrap_or("").into(), error: str_of(a, "error").map(String::from) };
                        mailbox.settle_side(&mut cx, agent, &arg_str(&args, 1), answer);
                    }
                    Ok(Value::Null)
                }
                "stop" => { mailbox.stop(&mut cx, &arg_str(&args, 0)); Ok(Value::Null) }
                "stopConversation" => mailbox.stop_conversation(&mut cx, &arg_str(&args, 0)),
                "cancelChannel" => { mailbox.cancel_channel(&mut cx, &arg_str(&args, 0), arg_opt(&args, 1).as_deref(), &arg_str(&args, 2)); Ok(Value::Null) }
                "forget" => { mailbox.forget(&mut cx, &arg_str(&args, 0)); Ok(Value::Null) }
                "shutdown" => { mailbox.shutdown(&mut cx); Ok(Value::Null) }
                "userTask" => { mailbox.user_task(&arg_str(&args, 0)); Ok(Value::Null) }
                "collected" => mailbox.collected(&mut cx, &arg_str(&args, 0), &arg_str(&args, 1), arg_str(&args, 2) != "cancelled"),
                "cancelForDevice" => { mailbox.cancel_for_device(&mut cx, &arg_str(&args, 0)); Ok(Value::Null) }
                "pendingFor" => Ok(Value::Array(mailbox.pending_for(&cx, &arg_str(&args, 0)))),
                "copy" => mailbox.copy(&mut cx, args[0].clone(), args[1].clone(), arg_bool(&args, 2)),
                "mirror" => { mailbox.mirror(&mut cx, &arg_str(&args, 0), &arg_str(&args, 1), args.get(2)); Ok(Value::Null) }
                "history" => mailbox.history(&cx, &arg_str(&args, 0)).map(Value::Array),
                "pending" => Ok(json!(mailbox.pending(&cx, &arg_str(&args, 0)))),
                "delegations" => mailbox.delegations(&cx, &arg_str(&args, 0)).map(Value::Array),
                "openRequest" => Ok(mailbox.open_request(&cx, &arg_str(&args, 0), &arg_str(&args, 1), arg_str(&args, 2) == "report").unwrap_or(Value::Null)),
                "teammates" => mailbox.teammates(&cx, &arg_str(&args, 0)).map(Value::Array),
                "preparePrompt" => mailbox.prepare_prompt(&cx, &arg_str(&args, 0), &arg_str(&args, 1)).map(|t| json!(timeless(&t))),
                "sees" => { let other = cx.store.agent(&arg_str(&args, 1)).cloned().unwrap(); mailbox.sees(&cx, &arg_str(&args, 0), &other).map(|b| json!(b)) }
                "activeMessage" => Ok(mailbox.active_message(&cx, &arg_str(&args, 0)).unwrap_or(Value::Null)),
                other => panic!("unknown op {other}"),
            };
            let message_op = ["send", "reply", "mention", "delegate", "report", "fromPeer"].contains(&op);
            let (result, note) = match outcome {
                Ok(v) => {
                    let note = message_op.then(|| mailbox.receipt_note(&id_of(&v)).map(Value::String).unwrap_or(Value::Null));
                    (v, note)
                }
                Err(e) => (json!({ "status": e.status, "error": e.message }), None),
            };
            mailbox.run_scheduled(&mut cx);
            let at = format!("{name}, step {i} ({op} {})", jsjson::to_string(&Value::Array(args.clone())));
            assert_eq!(jsjson::to_string(&result), want["result"].as_str().unwrap(), "{at}: result");
            assert_eq!(note.as_ref(), want.get("note"), "{at}: receipt note");
            let trace: Vec<Value> = host.trace.iter().map(|t| json!(t)).collect();
            assert_eq!(Value::Array(trace), want["trace"], "{at}: host calls");
            assert_eq!(json!(store.flushes() - before), want["flushes"], "{at}: state.json writes");
        }
        let mail = jsjson::to_string(&json!({ "messages": store.messages(), "conversations": store.conversations() }));
        assert_eq!(mail, scenario["mail"].as_str().unwrap(), "{name}: the mail at the end");
        std::fs::remove_dir_all(&dir).unwrap();
    }
}

/// ACH-257: exercise the real delivery transitions, including changes the mailbox
/// did not initiate. A cached count must remain equivalent to the stored queue.
#[test]
fn pending_matches_every_recipient_through_delivery_recovery_and_trim() {
    fn check(m: &Mailbox, cx: &Ctx, step: &str) {
        let mut counts = HashMap::new();
        for msg in cx.store.messages().iter().filter(|v| v["status"] == "queued") {
            *counts.entry(msg["toAgentId"].as_str().unwrap()).or_insert(0) += 1;
        }
        for id in ["a", "b", "c", "s"] {
            assert_eq!(m.pending(cx, id), counts.get(id).copied().unwrap_or(0), "{step}: {id}");
        }
    }
    let dir = tempfile::tempdir().unwrap();
    let mut store = Store::open(dir.path()).unwrap();
    for (id, role) in [("a", "lead"), ("b", "dev"), ("c", "dev"), ("s", "super")] {
        store.set_agent(json!({"id":id,"name":id,"role":role,"engine":"claude","projectIds":["p1"],"autonomy":"edits","status":"idle"}));
    }
    let mut host = Host {
        script: json!({"notReady":["c"],"sideFor":["s"]}),
        trace: vec![],
        channel_prompt: false,
        answers_beside: true,
        sides: vec![],
    };
    let new_mailbox = || {
        let mut n = 0;
        Mailbox::new(
            Box::new(|| 100.0),
            Box::new(move || {
                n += 1;
                format!("m{n}")
            }),
        )
    };
    let mut m = new_mailbox();
    let mut cx = Ctx { store: &mut store, host: &mut host };
    check(&m, &cx, "empty");
    let send = |m: &mut Mailbox, cx: &mut Ctx, from, to, text| m.send(cx, from, to, text, true, Map::new()).unwrap();
    send(&mut m, &mut cx, "a", "c", "one");
    send(&mut m, &mut cx, "b", "c", "two");
    send(&mut m, &mut cx, "a", "b", "three");
    check(&m, &cx, "before delivery");
    assert_eq!(m.pending(&cx, "c"), 2);
    m.run_scheduled(&mut cx);
    check(&m, &cx, "busy recipient");
    assert_eq!(m.pending(&cx, "b"), 0);
    assert_eq!(m.pending(&cx, "c"), 2);
    host.script["notReady"] = json!(["b"]);
    let mut cx = Ctx { store: &mut store, host: &mut host };
    m.finish(&mut cx, "c", true, None);
    m.drain(&mut cx, "c");
    check(&m, &cx, "drained");
    m.finish(&mut cx, "c", true, None);
    send(&mut m, &mut cx, "a", "c", "batch one");
    let companion = send(&mut m, &mut cx, "s", "c", "batch two");
    m.run_scheduled(&mut cx);
    let batch: Vec<_> = cx
        .store
        .messages()
        .iter()
        .filter(|v| v["text"].as_str().unwrap().starts_with("batch"))
        .map(|v| &v["status"])
        .collect();
    assert_eq!(batch, ["delivering", "delivering"]);
    check(&m, &cx, "batched");
    m.finish(&mut cx, "c", false, Some("boom"));
    let status = |store: &Store, item: &Value| {
        store.messages()[store.message_index(item["id"].as_str().unwrap()).unwrap()]["status"].clone()
    };
    assert_eq!(status(cx.store, &companion), "queued");
    check(&m, &cx, "companion restored");
    assert_eq!(m.pending(&cx, "c"), 1);
    host.script["notReady"] = json!(["b", "c", "s"]);
    let mut cx = Ctx { store: &mut store, host: &mut host };
    let q = send(&mut m, &mut cx, "a", "s", "Can you assign ACH-51 to me?");
    m.run_scheduled(&mut cx);
    assert_eq!(status(cx.store, &q), "delivering");
    check(&m, &cx, "side answer");
    m.settle_side(
        &mut cx,
        "s",
        q["id"].as_str().unwrap(),
        SideAnswer { ok: true, text: SIDE_DEFER.into(), error: None },
    );
    m.run_scheduled(&mut cx);
    assert_eq!(status(cx.store, &q), "queued");
    check(&m, &cx, "side answer deferred");
    assert_eq!(m.pending(&cx, "s"), 1);
    m.finish(&mut cx, "b", true, None);
    send(&mut m, &mut cx, "a", "b", "four");
    send(&mut m, &mut cx, "c", "b", "five");
    check(&m, &cx, "before stop");
    m.stop(&mut cx, "b");
    check(&m, &cx, "after stop");
    assert_eq!(m.pending(&cx, "b"), 0);
    let midway = send(&mut m, &mut cx, "s", "a", "In flight at restart");
    m.run_scheduled(&mut cx);
    assert_eq!(status(cx.store, &midway), "delivering");
    let before = m.pending(&cx, "s");
    let mut m = new_mailbox();
    check(&m, &cx, "before recovery");
    m.recover(&mut cx);
    check(&m, &cx, "recovered");
    assert_eq!(status(cx.store, &midway), "queued");
    assert!(m.pending(&cx, "s") >= before);
    cx.store.push_message(json!({"id":"outside","toAgentId":"c","conversationId":"x","ts":1,"status":"queued"}));
    check(&m, &cx, "insert elsewhere");
    assert!(m.pending(&cx, "c") >= 1);
    for i in 0..2100 {
        cx.store.push_message(json!({"id":format!("bulk-{i}"),"conversationId":"x","ts":i+2,
            "toAgentId":if i % 2 == 1 {"b"} else {"c"},"status":if i % 3 == 0 {"queued"} else {"delivered"}}));
    }
    check(&m, &cx, "before trim");
    cx.store.flush().unwrap();
    assert_eq!(cx.store.messages().len(), 2000);
    check(&m, &cx, "trimmed");
    let mut reloaded = Store::open(dir.path()).unwrap();
    let cx = Ctx { store: &mut reloaded, host: &mut host };
    check(&m, &cx, "reloaded");
    let before = m.pending(&cx, "c");
    let mut queued = cx.store.messages_mut().iter_mut().filter(|v| v["status"] == "queued" && v["toAgentId"] == "c");
    queued.next().unwrap()["status"] = json!("delivered");
    queued.next().unwrap()["status"] = json!("cancelled");
    check(&m, &cx, "changed in place");
    assert_eq!(m.pending(&cx, "c"), before - 2);
}

#[test]
fn history_limits_after_filtering_and_delegations_use_the_last_valid_report() {
    let dir = tempfile::tempdir().unwrap();
    let mut store = Store::open(dir.path()).unwrap();
    store.set_agent(json!({"id":"a","name":"Lead","role":"lead","projectIds":[]}));
    let mut host = Host { script: json!({}), trace: vec![], channel_prompt: false, answers_beside: false, sides: vec![] };
    let mail = Mailbox::new(Box::new(|| 0.0), Box::new(String::new));
    store.push_message(json!({"id":"start","fromAgentId":"a","toAgentId":"b","delegation":{"task":"test"}}));
    for outcome in ["old", "latest"] {
        store.push_message(json!({"id":outcome,"replyTo":"start","report":{"outcome":outcome}}));
    }
    store.push_message(json!({"id":"no-report","replyTo":"start","report":null}));
    for i in 0..55 {
        store.push_message(json!({"id":format!("m{i}"),"fromAgentId":if i % 2 == 0 {"a"} else {"b"},"toAgentId":if i % 2 == 0 {"b"} else {"a"}}));
        store.push_message(json!({"id":format!("other{i}"),"toAgentId":"c"}));
    }
    let cx = Ctx { store: &mut store, host: &mut host };
    let history = mail.history(&cx, "a").unwrap();
    assert_eq!(history.len(), 50);
    for (i, msg) in history.iter().enumerate() { assert_eq!(msg["id"], format!("m{}", i + 5)); }
    let tasks = mail.delegations(&cx, "a").unwrap();
    assert_eq!(tasks.len(), 1);
    assert_eq!(tasks[0]["state"], "latest");
    assert_eq!(tasks[0]["report"]["outcome"], "latest");
}

#[test]
fn supersession_only_replaces_eligible_mail_in_recipient_order() {
    let dir = tempfile::tempdir().unwrap();
    let mut store = Store::open(dir.path()).unwrap();
    let mut host = Host { script: json!({}), trace: vec![], channel_prompt: false, answers_beside: false, sides: vec![] };
    let m = Mailbox::new(Box::new(|| 0.0), Box::new(String::new));
    let next = json!({"id":"new","fromAgentId":"a","toAgentId":"b","text":"ALL-1 and ALL-2","status":"queued"});
    for (id, field, value) in [
        ("first", "text", "ALL-2"), ("other_target", "toAgentId", "c"),
        ("other_sender", "fromAgentId", "c"), ("answer", "replyTo", "parent"),
        ("done", "status", "delivered"), ("more", "text", "ALL-1 ALL-3"),
        ("last", "text", "ALL-1"),
    ] {
        let mut row = next.clone();
        row["id"] = json!(id);
        row[field] = json!(value);
        store.push_message(row);
    }
    let mut cx = Ctx { store: &mut store, host: &mut host };
    let replaced = m.supersede_older(&mut cx, &next);
    assert_eq!(replaced.iter().map(id_of).collect::<Vec<_>>(), ["first", "last"]);
    assert_eq!(cx.store.pending_mail("b"), 3);
    assert_eq!(cx.store.pending_mail("c"), 1);
    assert!(m.supersede_older(&mut cx, &next).is_empty());
}

#[test]
fn paired_conversation_reuses_the_stopped_record_and_checks_reply_identity() {
    let dir = tempfile::tempdir().unwrap();
    let mut store = Store::open(dir.path()).unwrap();
    store.set_agent(json!({"id":"local","name":"Local","role":"dev","projectIds":[]}));
    let mut host = Host { script: json!({}), trace: vec![], channel_prompt: false, answers_beside: false, sides: vec![] };
    let mut m = Mailbox::new(Box::new(|| 0.0), Box::new(String::new));
    let mut cx = Ctx { store: &mut store, host: &mut host };
    for (id, stopped) in [("first", true), ("second", false)] {
        let msg = json!({"id":id,"conversationId":"peer","fromAgentId":"remote","toAgentId":"local","status":"queued"});
        m.copy(&mut cx, msg, json!({"id":"peer","stopped":stopped}), true).unwrap();
    }
    assert_eq!(cx.store.conversations().len(), 1);
    assert_eq!(m.conversation_for(&mut cx, "local", "remote", Some("second")).unwrap_err().status, 409);
    assert_eq!(m.conversation_for(&mut cx, "other", "remote", Some("first")).unwrap_err().status, 403);
}

#[path = "ach553_batched_mail.rs"]
mod ach553_batched_mail;
