//! Channel contracts from tests/channels.test.ts with real on-disk history and a recording host.
use super::*;
use std::io::Write;

struct Rig {
    dir: tempfile::TempDir,
    store: Store,
    host: TestHost,
    mailbox: Mailbox,
    channels: Channels,
    id: String,
}

impl Rig {
    fn new() -> Self {
        Self::with_budget(0)
    }
    fn with_budget(limit: usize) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let state = json!({
            "settings":{"awareness":"project","messageLimit":limit},
            "projects":[{"id":"web","name":"web","path":"/p/web"},{"id":"api","name":"api","path":"/p/api"}],
            "agents":[
                {"id":"ada","name":"Ada","engine":"claude","role":"lead","projectIds":["web"],"status":"idle"},
                {"id":"bo","name":"Bo","engine":"codex","role":"dev","projectIds":["api"],"status":"idle"},
                {"id":"cy","name":"Cy","engine":"claude","role":"dev","projectIds":["api"],"status":"idle"}
            ]
        });
        std::fs::write(dir.path().join("state.json"), state.to_string()).unwrap();
        let store = Store::open(dir.path()).unwrap();
        let mut n = 0;
        let mut r = Self {
            dir,
            store,
            host: TestHost {
                script: json!({}),
                trace: vec![],
                mentions: None,
            },
            mailbox: Mailbox::new(
                Box::new(|| 1_700_000_000_000.0),
                Box::new(move || {
                    n += 1;
                    format!("u{n}")
                }),
            ),
            channels: Channels::new(),
            id: String::new(),
        };
        let (channels, mut cx) = r.parts();
        let channel = channels
            .create(
                &mut cx,
                &json!({"name":"Release Prep","topic":"Ship v2","memberIds":["ada","bo"]}),
            )
            .unwrap();
        r.id = channel["id"].as_str().unwrap().to_owned();
        r
    }

    fn parts(&mut self) -> (&mut Channels, ChannelsCtx<'_>) {
        (
            &mut self.channels,
            ChannelsCtx {
                store: &mut self.store,
                mailbox: &mut self.mailbox,
                host: &mut self.host,
            },
        )
    }

    fn user(
        &mut self,
        text: &str,
        mentions: &[&str],
        parent: Option<&Value>,
    ) -> Result<Value, MailError> {
        let id = self.id.clone();
        let (channels, mut cx) = self.parts();
        channels.post_as_user(
            &mut cx,
            &id,
            Some(&json!(text)),
            Some(&json!(mentions)),
            parent,
            &[],
            &[],
            None,
        )
    }

    fn note(&mut self, text: &str) -> Value {
        self.user(text, &[], None).unwrap()
    }
    fn reply(&mut self, text: &str, parent: &Value) -> Value {
        self.user(text, &[], Some(&parent["id"])).unwrap()
    }
    fn outside(&mut self) -> Value {
        let (channels, mut cx) = self.parts();
        let other = channels
            .create(&mut cx, &json!({"name":"other","memberIds":[]}))
            .unwrap();
        channels
            .post_as_user(
                &mut cx,
                other["id"].as_str().unwrap(),
                Some(&json!("A different conversation")),
                None,
                None,
                &[],
                &[],
                None,
            )
            .unwrap()
    }
    fn calls(&self, name: &str) -> Vec<Value> {
        self.host
            .trace
            .iter()
            .map(|s| serde_json::from_str::<Value>(s).unwrap())
            .filter(|c| c[0] == name)
            .collect()
    }
    fn topics(&mut self, count: usize) {
        for i in 0..count {
            self.note(&format!("Other topic {i}"));
            self.host.trace.clear();
        }
    }
    fn legacy(&mut self, id: &str, parent: &Value) {
        self.store.save_post(json!({"id":id,"channelId":self.id,"ts":1_700_000_000_001u64,"from":"agent","agentId":"ada","fromName":"Ada","kind":"reply","text":"Old reply","to":[],"inReplyTo":parent})).unwrap();
    }
    fn reload(&mut self) {
        self.store.flush().unwrap();
        self.store = Store::open(self.dir.path()).unwrap();
    }
    fn post(&self, id: &str) -> &Value {
        self.store
            .posts(&self.id)
            .iter()
            .find(|p| p["id"] == id)
            .unwrap()
    }
}

#[test]
fn slug_validation_and_creation_event() {
    let mut r = Rig::new();
    assert_eq!(r.store.channel(&r.id).unwrap()["name"], "release-prep");
    for (name, members, status) in [
        ("#release-prep", json!([]), 409),
        ("  ##  ", json!([]), 400),
        ("x", json!(["nobody"]), 400),
    ] {
        let (channels, mut cx) = r.parts();
        assert_eq!(
            channels
                .create(&mut cx, &json!({"name":name,"memberIds":members}))
                .unwrap_err()
                .status,
            status
        );
    }
    assert!(r.store.posts(&r.id)[0]["text"]
        .as_str()
        .unwrap()
        .contains("You created #release-prep with Ada and Bo"));
    assert!(r
        .calls("broadcast")
        .iter()
        .any(|c| c[1]["type"] == "channel" && c[1]["channel"]["id"] == r.id));
}

#[test]
fn notes_only_supply_context() {
    let mut r = Rig::new();
    r.note("Deploy freeze starts Friday.");
    assert!(r.calls("startUserTask").is_empty());
    r.user("Bo, check the migration.", &["bo"], None).unwrap();
    let starts = r.calls("startUserTask");
    assert_eq!(starts.len(), 1);
    assert_eq!(starts[0][1], "bo");
    assert!(starts[0][3]
        .as_str()
        .unwrap()
        .contains("You: Deploy freeze starts Friday."));
}

#[test]
fn mentions_require_member_and_text() {
    let mut r = Rig::new();
    for (text, agent) in [("Cy?", "cy"), ("", "ada")] {
        assert_eq!(r.user(text, &[agent], None).unwrap_err().status, 400);
    }
}

#[test]
fn nested_notes_keep_parent_and_root() {
    let mut r = Rig::new();
    let root = r.note("Release checklist");
    let first = r.reply("Check migrations", &root);
    let second = r.reply("Migration checked", &first);
    assert!(root.get("threadId").is_none());
    assert_eq!(first["threadId"], root["id"]);
    assert_eq!(first["inReplyTo"], root["id"]);
    assert_eq!(second["threadId"], root["id"]);
    assert_eq!(second["inReplyTo"], first["id"]);
    assert!(r.calls("startUserTask").is_empty());
}

#[test]
fn invalid_parent_never_posts() {
    let mut r = Rig::new();
    let outside = r.outside();
    let before = r.store.posts(&r.id).len();
    let event = r.store.posts(&r.id)[0]["id"].clone();
    for parent in [
        json!("missing"),
        outside["id"].clone(),
        event,
        json!(""),
        json!(12),
        Value::Null,
        json!({}),
    ] {
        assert_eq!(r.user("Reply", &[], Some(&parent)).unwrap_err().status, 400);
    }
    assert_eq!(r.store.posts(&r.id).len(), before);
}

#[test]
fn thread_read_counts_and_limits() {
    let mut r = Rig::new();
    let root = r.note("Release checklist");
    let first = r.reply("Check migrations", &root);
    let second = r.reply("Migration checked", &first);
    let other = r.note("Another topic");
    let read = |limit, thread| Channels::read(&r.store, "ada", &r.id, limit, thread);
    let all = read(30, None).unwrap();
    let get = |p: &Value| {
        all["posts"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["id"] == p["id"])
            .unwrap()
    };
    assert_eq!(get(&root)["reply_count"], 2);
    assert_eq!(get(&first)["thread_id"], root["id"]);
    assert_eq!(get(&other)["reply_count"], 0);
    let thread = read(30, Some(&second["id"])).unwrap();
    assert_eq!(thread["thread_id"], root["id"]);
    let ids = |t: &Value| {
        t["posts"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| p["id"].clone())
            .collect::<Vec<_>>()
    };
    assert_eq!(
        ids(&thread),
        [
            root["id"].clone(),
            first["id"].clone(),
            second["id"].clone()
        ]
    );
    assert_eq!(
        ids(&read(2, Some(&root["id"])).unwrap()),
        [root["id"].clone(), second["id"].clone()]
    );
    assert_eq!(
        ids(&read(1, Some(&root["id"])).unwrap()),
        [root["id"].clone()]
    );
    assert_eq!(read(30, Some(&json!("missing"))).unwrap_err().status, 400);
}

#[test]
fn backfill_out_of_order_parents() {
    let mut r = Rig::new();
    let root = r.note("Old channel post");
    r.legacy("old-nested", &json!("old-reply"));
    r.legacy("old-reply", &root["id"]);
    r.reload();
    let (channels, mut cx) = r.parts();
    channels.recover(&mut cx);
    assert_eq!(r.post("old-reply")["threadId"], root["id"]);
    assert_eq!(r.post("old-nested")["threadId"], root["id"]);
    assert_eq!(r.post("old-nested")["inReplyTo"], "old-reply");
    r.reload();
    assert_eq!(r.post("old-nested")["threadId"], root["id"]);
}

#[test]
fn recent_window_includes_root() {
    let mut r = Rig::new();
    let root = r.note("An older topic");
    r.topics(305);
    let reply = r.reply("An update", &root);
    let recent = Channels::posts(&r.store, &r.id, 300).unwrap();
    assert_eq!(recent.len(), 301);
    assert_eq!(recent[0]["id"], root["id"]);
    assert_eq!(recent.last().unwrap()["id"], reply["id"]);
}

#[test]
fn active_root_survives_eviction_and_reload() {
    let mut r = Rig::new();
    let root = r.note("An older active topic");
    r.reply("First update", &root);
    r.topics(900);
    r.reply("Recent update", &root);
    r.topics(150);
    assert!(Channels::posts(&r.store, &r.id, 300)
        .unwrap()
        .iter()
        .any(|p| p["id"] == root["id"]));
    let reply = r.reply("Still in this thread", &root);
    assert_eq!(reply["threadId"], root["id"]);
    r.reload();
    assert!(r.store.posts(&r.id).iter().any(|p| p["id"] == root["id"]));
    assert_eq!(
        r.post(reply["id"].as_str().unwrap())["threadId"],
        root["id"]
    );
}

#[test]
fn legacy_backfill_past_torn_line_is_idempotent() {
    let mut r = Rig::new();
    let root = r.note("Historical root");
    r.topics(1005);
    r.legacy("legacy-recent", &root["id"]);
    r.store.flush().unwrap();
    let file = r
        .dir
        .path()
        .join("channels")
        .join(format!("{}.jsonl", r.id));
    let mut out = std::fs::OpenOptions::new()
        .append(true)
        .open(&file)
        .unwrap();
    out.write_all(br#"{"id":"torn"#).unwrap();
    drop(out);
    r.reload();
    assert_eq!(r.post("legacy-recent")["threadId"], root["id"]);
    assert!(r.store.posts(&r.id).iter().any(|p| p["id"] == root["id"]));
    let size = std::fs::metadata(&file).unwrap().len();
    r.reload();
    assert_eq!(r.post("legacy-recent")["threadId"], root["id"]);
    assert_eq!(std::fs::metadata(file).unwrap().len(), size);
}

#[test]
fn broken_legacy_chains_are_not_threads() {
    let mut r = Rig::new();
    let outside = r.outside();
    let event = r.store.posts(&r.id)[0]["id"].clone();
    let broken = [
        ("cycle-a", json!("cycle-b")),
        ("cycle-b", json!("cycle-a")),
        ("cross-channel", outside["id"].clone()),
        ("event-reply", event),
    ];
    for (id, parent) in &broken {
        r.legacy(id, parent);
    }
    r.reload();
    for (id, _) in broken {
        assert!(r.post(id).get("threadId").is_none());
        assert_eq!(
            r.user("Reply", &[], Some(&json!(id))).unwrap_err().status,
            400
        );
    }
}

impl Rig {
    fn start(&mut self, agent: &str) -> Value {
        let call = self
            .calls("startUserTask")
            .into_iter()
            .rev()
            .find(|c| c[1] == agent)
            .unwrap();
        let (channels, mut cx) = self.parts();
        channels.turn_started(&mut cx, agent, Some(&call[4]));
        call
    }
    fn end(&mut self, agent: &str, outcome: Value) {
        let sent = self.calls("send").into_iter().rev().find(|c| c[1] == agent);
        let (channels, mut cx) = self.parts();
        channels
            .turn_ended(&mut cx, agent, sent.as_ref().map(|c| &c[3]), &outcome, None)
            .unwrap();
    }
    fn ask(
        &mut self,
        agent: &str,
        text: &str,
        to: &[&str],
        expects: bool,
    ) -> Result<Value, MailError> {
        let id = self.id.clone();
        let (channels, mut cx) = self.parts();
        channels.post_as_agent(
            &mut cx,
            agent,
            &id,
            text,
            &to.iter().map(|s| s.to_string()).collect::<Vec<_>>(),
            expects,
            None,
        )
    }
    fn deliver(&mut self, agent: &str) -> Value {
        self.mailbox.drain(
            &mut Ctx {
                store: &mut self.store,
                host: &mut self.host,
            },
            agent,
        );
        let call = self
            .calls("send")
            .into_iter()
            .rev()
            .find(|c| c[1] == agent)
            .unwrap();
        let (channels, mut cx) = self.parts();
        channels.turn_started(&mut cx, agent, Some(&call[3]));
        call
    }
    fn answer(&mut self, call: &Value, text: &str) -> Value {
        let msg = self
            .store
            .messages()
            .iter()
            .find(|m| m["id"] == call[3]["messageId"])
            .unwrap()
            .clone();
        let (channels, mut cx) = self.parts();
        channels
            .reply_in_channel(&mut cx, "bo", &msg, text, false)
            .unwrap()
    }
    fn receipt_post(&self, receipt: &Value) -> &Value {
        self.post(receipt["post_id"].as_str().unwrap())
    }
}

#[test]
fn first_approval_and_stop() {
    let mut r = Rig::new();
    let post = r.user("Ada and Bo, go.", &["ada", "bo"], None).unwrap();
    r.start("ada");
    r.start("bo");
    let (channels, mut cx) = r.parts();
    for title in ["Run npm install?", "Run npm test?"] {
        channels.needs_user(&mut cx, "ada", title).unwrap();
    }
    let notices: Vec<_> = r
        .store
        .posts(&r.id)
        .iter()
        .filter(|p| p["kind"] == "needs_you")
        .collect();
    assert_eq!(notices.len(), 1);
    assert_eq!(notices[0]["text"], "Run npm install?");
    assert_eq!(notices[0]["threadId"], post["id"]);
    r.end("bo", json!({"stopped":true}));
    let to = &r.post(post["id"].as_str().unwrap())["to"];
    assert_eq!(to[1]["agentId"], "bo");
    assert_eq!(to[1]["status"], "stopped");
}

#[test]
fn removed_agent_leaves_channel() {
    let mut r = Rig::new();
    let post = r.user("Bo, go.", &["bo"], None).unwrap();
    r.start("bo");
    let (channels, mut cx) = r.parts();
    channels.agent_removed(&mut cx, "bo").unwrap();
    assert_eq!(r.store.channel(&r.id).unwrap()["memberIds"], json!(["ada"]));
    assert_eq!(
        r.post(post["id"].as_str().unwrap())["to"][0]["status"],
        "stopped"
    );
    assert!(r.store.posts(&r.id).last().unwrap()["text"]
        .as_str()
        .unwrap()
        .contains("Bo was removed"));
}

#[test]
fn membership_edits_cancel_queued_mentions() {
    let mut r = Rig::new();
    r.user("Ada, start.", &["ada"], None).unwrap();
    r.start("ada");
    r.host.script = json!({"notReady":["bo"]});
    let receipt = r.ask("ada", "Bo?", &["bo"], true).unwrap();
    let id = r.id.clone();
    let (channels, mut cx) = r.parts();
    let updated = channels
        .update(
            &mut cx,
            &id,
            &json!({"memberIds":["ada","cy"],"topic":"Ship v2.1"}),
        )
        .unwrap();
    assert_eq!(updated["memberIds"], json!(["ada", "cy"]));
    assert_eq!(r.receipt_post(&receipt)["to"][0]["status"], "stopped");
    for text in [
        "You added Cy.",
        "You removed Bo.",
        "You set the topic: Ship v2.1",
    ] {
        assert!(
            r.store.posts(&id).iter().any(|p| p["text"] == text),
            "{text}"
        );
    }
}

#[test]
fn busy_channel_deletion() {
    let mut r = Rig::new();
    r.user("Ada, go.", &["ada"], None).unwrap();
    r.start("ada");
    let id = r.id.clone();
    let (channels, mut cx) = r.parts();
    assert_eq!(channels.remove(&mut cx, &id).unwrap_err().status, 409);
    r.end("ada", json!({"ok":true}));
    let (channels, mut cx) = r.parts();
    channels.remove(&mut cx, &id).unwrap();
    assert_eq!(r.store.channels().count(), 0);
    assert_eq!(Channels::posts(&r.store, &id, 300).unwrap_err().status, 404);
    assert!(r
        .calls("broadcast")
        .iter()
        .any(|c| c[1]["type"] == "channelRemoved"));
}

#[test]
fn restart_fails_inflight_delivery() {
    let mut r = Rig::new();
    let post = r.user("Ada, go.", &["ada"], None).unwrap();
    r.start("ada");
    r.reload();
    r.channels = Channels::new();
    let (channels, mut cx) = r.parts();
    channels.recover(&mut cx);
    let delivery = &r.post(post["id"].as_str().unwrap())["to"][0];
    assert_eq!(delivery["status"], "failed");
    assert!(delivery["error"].as_str().unwrap().contains("restarted"));
    assert_eq!(Channels::list(&r.store)[0]["name"], "release-prep");
}

fn check_prompt(prompt: &str, root: &Value) {
    assert!(prompt.contains(&format!("thread {}", root["id"].as_str().unwrap())));
    assert!(prompt.contains("Release checklist"));
    assert!(["this", "the"]
        .iter()
        .any(|article| prompt.contains(&format!(
            "final reply is posted back to {article} thread automatically"
        ))));
}

#[test]
fn user_thread_prompt_and_response() {
    let mut r = Rig::new();
    let root = r.note("Release checklist");
    let first = r.reply("Check migrations", &root);
    let other = r.note("Design checklist");
    r.reply("Unrelated thread detail", &other);
    for i in 0..25 {
        r.note(&format!("Recent channel note {i}"));
    }
    let request = r
        .user("@Ada verify the migration", &["ada"], Some(&first["id"]))
        .unwrap();
    let call = r.start("ada");
    let prompt = call[3].as_str().unwrap();
    check_prompt(prompt, &root);
    assert!(prompt.contains("Check migrations"));
    assert!(prompt.contains("Recent channel note 24"));
    assert!(!prompt.contains("Unrelated thread detail"));
    r.end("ada", json!({"ok":true,"summary":"Migration verified."}));
    assert_eq!(
        r.store
            .posts(&r.id)
            .iter()
            .find(|p| p["inReplyTo"] == request["id"])
            .unwrap()["threadId"],
        root["id"]
    );
}

#[test]
fn no_self_or_outside_mentions() {
    let mut r = Rig::new();
    r.user("Ada, start.", &["ada"], None).unwrap();
    r.start("ada");
    for id in ["cy", "ada"] {
        assert_eq!(r.ask("ada", "Hello", &[id], true).unwrap_err().status, 400);
    }
}

#[test]
fn agent_thread_prompt_and_response() {
    let mut r = Rig::new();
    let root = r.note("Release checklist");
    let request = r
        .user("@Ada ask Bo about migrations", &["ada"], Some(&root["id"]))
        .unwrap();
    r.start("ada");
    let mention = r
        .ask("ada", "Bo, check the migration.", &["bo"], true)
        .unwrap();
    let call = r.deliver("bo");
    check_prompt(call[2].as_str().unwrap(), &root);
    assert_eq!(r.receipt_post(&mention)["inReplyTo"], request["id"]);
    let answer = r.answer(&call, "Migration checked.");
    assert_eq!(r.receipt_post(&answer)["threadId"], root["id"]);
    assert_eq!(r.receipt_post(&answer)["inReplyTo"], mention["post_id"]);
}

#[test]
fn reply_tool_prevents_duplicate_delivery() {
    let mut r = Rig::new();
    r.user("Ada, ask Bo.", &["ada"], None).unwrap();
    r.start("ada");
    let mention = r.ask("ada", "Port?", &["bo"], true).unwrap();
    let call = r.deliver("bo");
    let answer = r.answer(&call, "Port 8080.");
    assert_eq!(answer["notified"], json!(["Ada"]));
    assert_eq!(r.receipt_post(&answer)["inReplyTo"], mention["post_id"]);
    assert_eq!(
        r.receipt_post(&answer)["threadId"],
        r.receipt_post(&mention)["threadId"]
    );
    r.end("bo", json!({"ok":true,"summary":"Answered Ada."}));
    let reply = r
        .store
        .posts(&r.id)
        .iter()
        .find(|p| p["fromName"] == "Bo" && p["kind"] == "reply")
        .unwrap();
    assert_eq!(reply["to"], json!([]));
    assert_eq!(
        r.store
            .messages()
            .iter()
            .filter(|m| m["toAgentId"] == "ada")
            .count(),
        1
    );
    assert!(r.store.messages().iter().all(|m| m["channelId"] == r.id));
}

fn budget_failure(receipt: &Value) {
    assert_eq!(receipt["notified"], json!([]));
    assert!(receipt["failed"][0]["error"]
        .as_str()
        .unwrap()
        .contains("budget"));
}

#[test]
fn over_budget_reply_posts_once() {
    let mut r = Rig::with_budget(1);
    r.user("Ada, ask Bo.", &["ada"], None).unwrap();
    r.start("ada");
    r.ask("ada", "Port?", &["bo"], true).unwrap();
    let call = r.deliver("bo");
    let answer = r.answer(&call, "Port 8080.");
    budget_failure(&answer);
    assert_eq!(
        r.store
            .posts(&r.id)
            .iter()
            .filter(|p| p["text"] == "Port 8080.")
            .count(),
        1
    );
    assert_eq!(r.receipt_post(&answer)["to"][0]["status"], "failed");
}

#[test]
fn budget_stops_ping_pong() {
    let mut r = Rig::with_budget(2);
    r.user("Ada, talk to Bo.", &["ada"], None).unwrap();
    r.start("ada");
    r.ask("ada", "Ping", &["bo"], true).unwrap();
    r.deliver("bo");
    r.ask("bo", "Pong", &["ada"], false).unwrap();
    budget_failure(&r.ask("bo", "Ping again", &["ada"], true).unwrap());
    r.end("bo", json!({"ok":true,"summary":"Done."}));
    let reply = r
        .store
        .posts(&r.id)
        .iter()
        .find(|p| p["fromName"] == "Bo" && p["kind"] == "reply")
        .unwrap();
    assert_eq!(reply["to"][0]["status"], "failed");
}
