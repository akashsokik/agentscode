//! The Rust Channels replaying the TypeScript Channels' golden trace (tests/channelsGolden.test.ts
//! writes it from tests/fixtures/mail/channel-scenarios.ts), with the Mailbox wired to them as
//! manager.ts wires it: the same steps, ids and clock must give the same host calls, results, posts,
//! post files and mail.

use super::*;
use crate::state::jsjson;
use crate::state::mailbox::{Ctx, Delivery, Mailbox};
use std::sync::{Arc, Mutex};

fn golden() -> Value {
    let file = concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fixtures/mail/channels-golden.json");
    serde_json::from_str(&std::fs::read_to_string(file).expect("the Channels golden trace (tests/channelsGolden.test.ts writes it)")).unwrap()
}

struct TestHost {
    script: Value,
    trace: Vec<String>,
    /// What shared/mentions.ts gives for each user post's text, when the host has a lookup.
    mentions: Option<Value>,
}

impl TestHost {
    fn record(&mut self, call: Value) { self.trace.push(jsjson::to_string(&call)); }
    fn listed(&self, key: &str, id: &str) -> bool { self.script.get(key).and_then(Value::as_array).map(|l| l.iter().any(|x| x == id)).unwrap_or(false) }
}

impl Delivery for TestHost {
    fn ready(&mut self, agent: &str) -> bool { self.record(json!(["ready", agent])); !self.listed("notReady", agent) }
    fn send(&mut self, agent: &str, text: &str, task: Value) -> Result<(), String> {
        self.record(json!(["send", agent, text, task]));
        if self.listed("sendFails", agent) { Err(format!("Could not start {agent}.")) } else { Ok(()) }
    }
    fn changed(&mut self, store: &mut Store, m: &Value) {
        self.record(json!(["changed", m]));
        Channels::message_changed(store, self, m);
        // As the core's host does (core/comms.rs publish_message); the golden trace's host starts no turn.
        if self.script["turnsStart"] == true { Channels::message_delivering(store, self, m); }
    }
    fn conversation_changed(&mut self, c: &Value) { self.record(json!(["conversationChanged", c])); }
    fn in_channel(&mut self, store: &Store, channel: &str, agent: &str) -> bool { Channels::is_member(store, channel, agent) }
    fn channel_prompt(&mut self, store: &Store, m: &Value) -> Option<String> { Some(Channels::mention_prompt(store, m)) }
}

impl ChannelHost for TestHost {
    fn broadcast(&mut self, event: Value) { self.record(json!(["broadcast", event])); }
    fn start_user_task(&mut self, agent: &str, text: &str, prompt: &str, task: Value, channel: Value, images: &[Value], mentions: Option<&Value>) -> Result<(), String> {
        self.record(json!(["startUserTask", agent, text, prompt, task, channel, images, mentions]));
        if self.listed("startFails", agent) { Err(format!("No workspace for {agent}.")) } else { Ok(()) }
    }
    fn user_task_runs_at_once(&mut self, agent: &str) -> bool { self.listed("idle", agent) }
    fn find_mentions(&mut self, text: &str, _hints: &[Value]) -> Vec<Value> {
        let Some(table) = self.mentions.clone() else { return Vec::new() };
        self.record(json!(["mentionLookup"]));
        table[text]["mentions"].as_array().cloned().unwrap_or_default()
    }
    fn mention_context(&mut self, _mentions: &[Value], text: &str) -> Option<String> {
        let table = self.mentions.clone()?;
        self.record(json!(["mentionLookup"]));
        table[text]["context"].as_str().map(String::from)
    }
}

impl Host for TestHost {
    fn as_delivery(&mut self) -> &mut dyn Delivery { self }
}

fn resolve(store: &Store, a: &Value) -> Value {
    let Some(s) = a.as_str() else {
        if let Value::Object(o) = a { return Value::Object(o.iter().map(|(k, v)| (k.clone(), resolve(store, v))).collect()); }
        return a.clone();
    };
    let newest = |t: &str| store.messages().iter().rev().find(|m| str_of(m, "text") == Some(t)).cloned();
    if let Some(t) = s.strip_prefix("$text:") { return newest(t).map(|m| m["id"].clone()).unwrap_or_else(|| a.clone()); }
    if let Some(t) = s.strip_prefix("$msg:") { return newest(t).unwrap_or_else(|| a.clone()); }
    if let Some(t) = s.strip_prefix("$post:") {
        return store.post_lists().flatten().filter(|p| str_of(p, "text") == Some(t)).last().map(|p| p["id"].clone()).unwrap_or_else(|| a.clone());
    }
    if let Some(t) = s.strip_prefix("$chan:") { return store.channels().find(|c| str_of(c, "name") == Some(t)).map(|c| c["id"].clone()).unwrap_or_else(|| a.clone()); }
    a.clone()
}

fn s(args: &[Value], i: usize) -> String { args.get(i).and_then(Value::as_str).unwrap_or("").to_string() }
/// An argument the scenario left out (undefined, written null in the golden).
fn given(args: &[Value], i: usize) -> Option<&Value> { args.get(i).filter(|v| !v.is_null()) }
fn list(args: &[Value], i: usize) -> Vec<Value> { args.get(i).and_then(Value::as_array).cloned().unwrap_or_default() }

#[test]
fn replays_the_typescript_channels_golden_trace() {
    let g = golden();
    for scenario in g["scenarios"].as_array().unwrap() {
        let name = scenario["name"].as_str().unwrap().to_string();
        let dir = std::env::temp_dir().join(format!("podcode-channels-{}-{}", std::process::id(), name.len()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("state.json"), g["state"].as_str().unwrap()).unwrap();
        let mut store = Store::open(&dir).unwrap();
        let mut host = TestHost { script: scenario["host"].clone(), trace: Vec::new(), mentions: (!scenario["lookup"].is_null()).then(|| scenario["mentionTable"].clone()) };
        let clock = Arc::new(Mutex::new(0.0_f64));
        let now = { let clock = clock.clone(); Box::new(move || *clock.lock().unwrap()) };
        let mut n = 0;
        let mut mailbox = Mailbox::new(now, Box::new(move || { n += 1; format!("u{n}") }));
        let mut channels = Channels::new();

        for (i, step) in scenario["steps"].as_array().unwrap().iter().enumerate() {
            let want = &scenario["results"][i];
            host.trace.clear();
            let args: Vec<Value> = step.get("args").and_then(Value::as_array).cloned().unwrap_or_default().iter().map(|a| resolve(&store, a)).collect();
            let op = step["op"].as_str().unwrap();
            if op == "host" { host.script = step["host"].clone(); }
            let mut cx = ChannelsCtx { store: &mut store, mailbox: &mut mailbox, host: &mut host };
            let ok = |_: ()| Value::Null;
            let outcome: Result<Value, MailError> = match op {
                "clock" => { *clock.lock().unwrap() = step["at"].as_f64().unwrap(); Ok(Value::Null) }
                "host" => Ok(Value::Null),
                "create" => channels.create(&mut cx, &args[0]),
                "update" => channels.update(&mut cx, &s(&args, 0), &args[1]),
                "remove" => channels.remove(&mut cx, &s(&args, 0)).map(ok),
                "seen" => channels.seen(&mut cx, &s(&args, 0)).map(ok),
                "posts" => Channels::posts(cx.store, &s(&args, 0), args[1].as_u64().unwrap() as usize).map(Value::Array),
                "list" => Ok(Value::Array(Channels::list(cx.store))),
                "userPost" => Ok(Channels::user_post(cx.store, &s(&args, 0), &s(&args, 1)).unwrap_or(Value::Null)),
                "postAsUser" => channels.post_as_user(&mut cx, &s(&args, 0), args.get(1), args.get(2), given(&args, 3), &list(&args, 4), &list(&args, 5), given(&args, 6).and_then(Value::as_str)),
                "postAsAgent" => {
                    let mentions: Vec<String> = list(&args, 3).iter().map(|m| string(Some(m))).collect();
                    channels.post_as_agent(&mut cx, &s(&args, 0), &s(&args, 1), &s(&args, 2), &mentions, truthy(args.get(4)), given(&args, 5).and_then(Value::as_str))
                }
                "replyInChannel" => channels.reply_in_channel(&mut cx, &s(&args, 0), &args[1], &s(&args, 2), truthy(args.get(3))),
                "forAgent" => Ok(Value::Array(Channels::for_agent(cx.store, &s(&args, 0)))),
                "read" => Channels::read(cx.store, &s(&args, 0), &s(&args, 1), args[2].as_u64().unwrap() as usize, given(&args, 3)),
                "turnStarted" => { channels.turn_started(&mut cx, &s(&args, 0), given(&args, 1)); Ok(Value::Null) }
                "needsUser" => channels.needs_user(&mut cx, &s(&args, 0), &s(&args, 1)).map(ok),
                "turnEnded" => channels.turn_ended(&mut cx, &s(&args, 0), given(&args, 1), &args[2], given(&args, 3).cloned()).map(ok),
                "cancelled" => { channels.cancelled(&mut cx, &s(&args, 0), given(&args, 1), &s(&args, 2)); Ok(Value::Null) }
                "sessionClosed" => { channels.session_closed(&mut cx, &s(&args, 0), given(&args, 1).and_then(Value::as_str)); Ok(Value::Null) }
                "agentRemoved" => channels.agent_removed(&mut cx, &s(&args, 0)).map(ok),
                "recover" => { channels.recover(&mut cx); Ok(Value::Null) }
                "mentionPrompt" => Ok(json!(Channels::mention_prompt(cx.store, &args[0]))),
                "finish" => {
                    let mut mcx = Ctx { store: &mut *cx.store, host: cx.host.as_delivery() };
                    cx.mailbox.finish(&mut mcx, &s(&args, 0), truthy(args.get(1)), given(&args, 2).and_then(Value::as_str));
                    Ok(Value::Null)
                }
                other => panic!("unknown op {other}"),
            };
            let result = outcome.unwrap_or_else(|e| json!({ "status": e.status, "error": e.message }));
            {
                let mut mcx = Ctx { store: &mut store, host: &mut host };
                mailbox.run_scheduled(&mut mcx);
            }
            let at = format!("{name}, step {i} ({op} {})", jsjson::to_string(&Value::Array(args.clone())));
            assert_eq!(jsjson::to_string(&result), want["result"].as_str().unwrap(), "{at}: result");
            let trace: Vec<Value> = host.trace.iter().map(|t| json!(t)).collect();
            assert_eq!(Value::Array(trace), want["trace"], "{at}: host calls");
        }
        assert_eq!(jsjson::to_string(&Value::Array(store.channels().cloned().collect())), scenario["channels"].as_str().unwrap(), "{name}: channels");
        let posts: Map<String, Value> = store.posts_by_channel().map(|(id, l)| (id.clone(), Value::Array(l.clone()))).collect();
        assert_eq!(jsjson::to_string(&Value::Object(posts)), scenario["posts"].as_str().unwrap(), "{name}: posts in memory");
        let mut files: Vec<String> = std::fs::read_dir(dir.join("channels")).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        files.sort();
        let files: Map<String, Value> = files.iter().map(|f| (f.clone(), json!(std::fs::read_to_string(dir.join("channels").join(f)).unwrap()))).collect();
        assert_eq!(Value::Object(files), scenario["files"], "{name}: post files");
        let mail = jsjson::to_string(&json!({ "messages": store.messages(), "conversations": store.conversations() }));
        assert_eq!(mail, scenario["mail"].as_str().unwrap(), "{name}: mail");
        std::fs::remove_dir_all(&dir).unwrap();
    }
}

#[test]
fn channel_names_as_the_typescript_makes_them() {
    for (raw, want) in [("  #Dev Team__1- ", "dev-team-1"), ("##a  b", "a-b"), ("-x-", "x"), ("Ünï cöde", "n-cde"), ("a_-_b", "a-b")] {
        assert_eq!(channel_name(Some(&json!(raw))).unwrap(), want, "{raw}");
    }
    assert_eq!(channel_name(None).unwrap_err().status, 400);
}

/// tests/threadAnswers.test.ts:140-154 (R14 final, ACH-556): answeringInThread lists the queued or
/// working deliveries in the thread, once each, working first, never yourself. The same five posts.
#[test]
fn answering_in_thread_queued_or_working_deliveries_in_the_thread_once_each_working_first_never_yourself() {
    let post = |id: &str, thread: Option<&str>, to: Value| {
        let mut p = json!({ "id": id, "channelId": "c", "ts": 1, "from": "agent", "fromName": "X", "kind": "post", "text": "", "to": to });
        if let Some(thread) = thread { p["threadId"] = json!(thread); }
        p
    };
    let to = |id: &str, name: &str, status: &str| json!({ "agentId": id, "name": name, "status": status });
    let list = [
        post("root", None, json!([to("a", "Ada", "replied"), to("b", "Bo", "queued")])),
        post("r1", Some("root"), json!([to("b", "Bo", "working"), to("s", "Me", "working")])),
        post("r2", Some("root"), json!([to("c", "Cy", "queued"), to("d", "Dee", "failed")])),
        post("other", None, json!([to("e", "Eli", "working")])),
        post("o1", Some("other"), json!([to("f", "Fay", "working")])),
    ];
    let set = |ids: &[&str]| -> HashSet<String> { ids.iter().map(|i| i.to_string()).collect() };
    let me = set(&["s"]);
    let none = HashSet::new();
    let rows = |found: Vec<(String, Value, String, Value)>| -> Vec<(String, String, String)> { found.into_iter().map(|(_, name, status, post)| (name.as_str().unwrap().to_string(), status, post["id"].as_str().unwrap().to_string())).collect() };
    let names = |found: Vec<(String, Value, String, Value)>| -> Vec<String> { rows(found).into_iter().map(|r| r.0).collect() };
    assert_eq!(rows(answering_in_thread(&list, "root", &me, &none)), [("Bo".to_string(), "working".to_string(), "r1".to_string()), ("Cy".to_string(), "queued".to_string(), "r2".to_string())]);
    assert_eq!(names(answering_in_thread(&list, "root", &me, &set(&["r2"]))), ["Bo"]);
    assert_eq!(names(answering_in_thread(&list, "root", &set(&["s", "b"]), &none)), ["Cy"], "the asker is left out");
    assert_eq!(names(answering_in_thread(&list, "other", &me, &none)), ["Eli", "Fay"]);
    assert!(answering_in_thread(&list, "missing", &me, &none).is_empty());
}

/// ACH-557: one post names two members. The first is idle, so its turn starts with the task (as
/// channels.ts's host.startUserTask starts it) and the second one's prompt says it is working; a
/// member in another turn stays queued, and a start that fails is failed, never working.
#[test]
fn a_second_mention_reads_the_first_as_working_when_its_turn_started_at_once() {
    let g = golden();
    let dir = std::env::temp_dir().join(format!("podcode-channels-working-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("state.json"), g["state"].as_str().unwrap()).unwrap();
    let mut store = Store::open(&dir).unwrap();
    let mut host = TestHost { script: json!({ "idle": ["ada", "bo"], "startFails": ["bo"] }), trace: Vec::new(), mentions: None };
    let mut n = 0;
    let mut mailbox = Mailbox::new(Box::new(|| 1_796_000_000_000.0), Box::new(move || { n += 1; format!("u{n}") }));
    let mut channels = Channels::new();
    let mut cx = ChannelsCtx { store: &mut store, mailbox: &mut mailbox, host: &mut host };
    let channel = channels.create(&mut cx, &json!({ "name": "core", "topic": "The core", "memberIds": ["ada", "bo", "cy"] })).unwrap();
    let id = channel["id"].as_str().unwrap().to_string();
    let post = channels.post_as_user(&mut cx, &id, Some(&json!("Please look, all three.")), Some(&json!(["ada", "cy", "bo"])), None, &[], &[], None).unwrap();
    let status = |agent: &str| post["to"].as_array().unwrap().iter().find(|d| d["agentId"] == agent).map(|d| d["status"].clone());
    assert_eq!(status("ada"), Some(json!("working")), "idle: its turn started with the task");
    assert_eq!(status("cy"), Some(json!("queued")), "in another turn: it waits");
    assert_eq!(status("bo"), Some(json!("failed")), "a start that fails is not working");
    // The user's next post in the thread, to Cy: Ada is working on the first one.
    let first = post["id"].as_str().unwrap().to_string();
    channels.post_as_user(&mut cx, &id, Some(&json!("Cy, one more thing.")), Some(&json!(["cy"])), Some(&json!(first)), &[], &[], None).unwrap();
    let sent = host.trace.iter().map(|line| serde_json::from_str::<Value>(line).unwrap()).rfind(|call| call[0] == "startUserTask" && call[1] == "cy").unwrap();
    let prompt = sent[3].as_str().unwrap();
    assert!(prompt.contains(&format!("Also answering in this thread right now: ADA (working, on the user's post {first}).")), "{prompt}");
    std::fs::remove_dir_all(&dir).unwrap();
}

/// ACH-557: an agent's post names two members. The mailbox hands the first its mention, and its turn
/// starts with it, so the second one's prompt says the first is working (channels.ts through
/// manager.ts: host.send started the turn before the next prompt was built).
#[test]
fn a_second_mentioned_member_is_told_the_first_is_already_working() {
    let g = golden();
    let dir = std::env::temp_dir().join(format!("podcode-channels-mention-working-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("state.json"), g["state"].as_str().unwrap()).unwrap();
    let mut store = Store::open(&dir).unwrap();
    let mut host = TestHost { script: json!({ "turnsStart": true }), trace: Vec::new(), mentions: None };
    let mut n = 0;
    let mut mailbox = Mailbox::new(Box::new(|| 1_796_000_000_000.0), Box::new(move || { n += 1; format!("u{n}") }));
    let mut channels = Channels::new();
    let mut cx = ChannelsCtx { store: &mut store, mailbox: &mut mailbox, host: &mut host };
    channels.create(&mut cx, &json!({ "name": "core", "topic": "The core", "memberIds": ["ada", "bo", "cy"] })).unwrap();
    channels.post_as_agent(&mut cx, "ada", "core", "Bo, Cy: which parts do you take?", &["bo".to_string(), "cy".to_string()], true, None).unwrap();
    // The mailbox delivers what it scheduled, as the core does after each command.
    mailbox.run_scheduled(&mut Ctx { store: &mut store, host: &mut host });
    let sent = |agent: &str| host.trace.iter().map(|line| serde_json::from_str::<Value>(line).unwrap()).find(|call| call[0] == "send" && call[1] == agent).map(|call| call[2].as_str().unwrap().to_string()).unwrap_or_else(|| panic!("{agent} was sent nothing: {:?}", host.trace));
    assert!(!sent("bo").contains("(working, on the same post)"), "the first to start has nobody working beside it: {}", sent("bo"));
    assert!(sent("cy").contains("\nAlso answering in this thread right now: BO (working, on the same post)."), "{}", sent("cy"));
    std::fs::remove_dir_all(&dir).unwrap();
}

#[path = "ach560_channels.rs"]
mod ach560_channels;
