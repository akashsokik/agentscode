//! Exercise the real comms tokens, transcript and turn loop up to the provider boundary.
use super::*;
use crate::state::mailbox::MailError;

struct Team {
    actor: Loop,
    rx: mpsc::UnboundedReceiver<Cmd>,
    channel: String,
    _dir: tempfile::TempDir,
}
impl Team {
    async fn new(awareness: &str) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let web = dir.path().join("web");
        let api = dir.path().join("api");
        std::fs::create_dir(&web).unwrap();
        std::fs::create_dir(&api).unwrap();
        std::fs::write(dir.path().join("state.json"),json!({
            "settings":{"awareness":awareness},
            "projects":[{"id":"web","name":"web","path":web,"code":"WEB"},{"id":"api","name":"api","path":api,"code":"API"}],
            "agents":[
                {"id":"ada","name":"Ada","role":"lead","engine":"claude","projectIds":["web"],"status":"idle","workspace":web},
                {"id":"bo","name":"Bo","role":"dev","engine":"codex","projectIds":["api"],"status":"idle","workspace":api},
                {"id":"cy","name":"Cy","role":"dev","engine":"claude","projectIds":["api"],"status":"idle","workspace":api}
            ]
        }).to_string()).unwrap();
        let actor = boot(dir.path());
        let comms = actor.comms.as_ref().unwrap();
        let (tx, rx) = mpsc::unbounded_channel();
        let host = Arc::new(Seams(Handle {
            tx,
            view: actor.view.clone(),
        }));
        comms.set_tokens(host.clone());
        comms.set_turn_host(host);
        let channel = comms
            .with_channels(&actor.core, |c, cx| {
                c.create(
                    cx,
                    &json!({"name":"Release Prep","topic":"Ship v2","memberIds":["ada","bo"]}),
                )
            })
            .await
            .unwrap();
        Self {
            actor,
            rx,
            channel: channel["id"].as_str().unwrap().to_owned(),
            _dir: dir,
        }
    }
    fn process(&mut self) {
        let core = self.actor.core.clone();
        let mut store = core.store.try_lock().unwrap();
        while let Ok(cmd) = self.rx.try_recv() {
            self.actor.command(&mut store, cmd);
            drain(&mut self.actor, &mut store);
            self.actor.publish(&store);
        }
    }
    async fn user(&mut self, text: &str, to: &[&str]) -> Value {
        let post = self
            .actor
            .comms
            .as_ref()
            .unwrap()
            .post_as_user(
                &self.actor.core,
                &self.channel,
                &json!({"text":text,"mentions":to}),
            )
            .await
            .unwrap();
        self.process();
        post
    }
    fn finish(&mut self, id: &str, result: Value) {
        let core = self.actor.core.clone();
        let mut store = core.store.try_lock().unwrap();
        let generation = self.actor.rt.scoped[id].child().unwrap();
        self.actor.scoped_call(&mut store, id, |runner, host| {
            runner.turn_end(host, generation, result.as_object().unwrap().clone());
            runner.ready(host, generation);
        });
        drain(&mut self.actor, &mut store);
        self.actor.publish(&store);
    }
    fn posts(&self) -> Vec<Value> {
        self.actor
            .core
            .store
            .try_lock()
            .unwrap()
            .posts(&self.channel)
            .to_vec()
    }
    fn post(&self, id: &Value) -> Value {
        self.posts().into_iter().find(|p| p["id"] == *id).unwrap()
    }
    fn inputs(&self) -> &[Input] {
        self.actor.st.capture_inputs.as_ref().unwrap()
    }
    fn transcript(&self, id: &str) -> Vec<Value> {
        crate::transcripts::Transcript::read_recent(
            &self
                .actor
                .core
                .data_dir
                .join(format!("transcripts/{id}.jsonl")),
            500,
        )
    }
    async fn tool(&self, name: &str, args: Value) -> Result<Value, MailError> {
        self.actor
            .comms
            .as_ref()
            .unwrap()
            .comms_tool(
                &self.actor.core,
                None,
                &self.actor.st.tokens["ada"],
                &json!(name),
                &args,
            )
            .await
    }
    async fn deliver(&mut self, agent: &str) {
        self.actor
            .comms
            .as_ref()
            .unwrap()
            .with_mail(&self.actor.core, |m, cx| m.drain(cx, agent))
            .await;
        self.process();
    }
}

#[tokio::test]
async fn cross_project_turns_and_transcript() {
    let mut team = Team::new("project").await;
    let text = "@Ada @Bo agree on the /users contract";
    let post = team.user(text, &["ada", "bo"]).await;
    assert_eq!(team.inputs().len(), 2);
    let ada = &team.inputs()[0];
    let task = ada.task.as_ref().unwrap();
    assert_eq!(task["source"], "user");
    assert_eq!(task["channelPostId"], post["id"]);
    assert!(ada.text.contains("The user posted this in #release-prep"));
    assert!(ada.text.contains("to you and Bo"));
    assert!(ada.text.contains("Bo, id ") && ada.text.contains("Codex, dev, project api"));
    let statuses = || {
        team.post(&post["id"])["to"]
            .as_array()
            .unwrap()
            .iter()
            .map(|d| d["status"].clone())
            .collect::<Vec<_>>()
    };
    assert_eq!(statuses(), ["working", "working"]);
    let transcript = team.transcript("ada");
    let entry = transcript.iter().find(|e| e["kind"] == "user").unwrap();
    assert_eq!(entry["text"], text);
    assert_eq!(
        entry["channel"],
        json!({"id":team.channel,"postId":post["id"]})
    );
    let summary = "Proposed GET /users?page=n returning {items, next}.";
    team.finish("ada", json!({"ok":true,"summary":summary}));
    team.finish("bo", json!({"ok":false,"error":"Codex crashed."}));
    let replies: Vec<_> = team
        .posts()
        .into_iter()
        .filter(|p| p["inReplyTo"] == post["id"])
        .collect();
    assert_eq!(
        replies
            .iter()
            .map(|p| json!([p["fromName"], p["kind"]]))
            .collect::<Vec<_>>(),
        [json!(["Ada", "reply"]), json!(["Bo", "error"])]
    );
    assert!(post.get("threadId").is_none());
    assert!(replies.iter().all(|p| p["threadId"] == post["id"]));
    assert_eq!(replies[0]["text"], summary);
    let updated = team.post(&post["id"]);
    assert_eq!(updated["to"][0]["status"], "replied");
    assert_eq!(updated["to"][1]["status"], "failed");
    let unread = || {
        team.actor
            .core
            .store
            .try_lock()
            .unwrap()
            .channel(&team.channel)
            .unwrap()["unread"]
            .clone()
    };
    assert_eq!(unread(), true);
    team.actor
        .comms
        .as_ref()
        .unwrap()
        .with_channels(&team.actor.core, |c, cx| c.seen(cx, &team.channel))
        .await
        .unwrap();
    assert_eq!(unread(), false);
}

#[tokio::test]
async fn asker_receives_one_answer_with_awareness_off() {
    let mut team = Team::new("off").await;
    let kickoff = team.user("Ada, get the API shape from Bo.", &["ada"]).await;
    assert_eq!(
        team.tool("send_message", json!({"to_agent_id":"bo","text":"hi"}))
            .await
            .unwrap_err()
            .status,
        403
    );
    let listed = team.tool("list_channels", json!({})).await.unwrap();
    assert_eq!(listed[0]["name"], "#release-prep");
    let bo = listed[0]["members"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["name"] == "Bo")
        .unwrap();
    assert!(std::path::Path::new(bo["workspace"].as_str().unwrap()).ends_with("api"));
    let receipt=team.tool("post_to_channel",json!({"channel":"#release-prep","text":"Bo, what does GET /users return?","mention_agent_ids":["bo"]})).await.unwrap();
    assert_eq!(receipt["notified"], json!(["Bo"]));
    team.deliver("bo").await;
    let input = &team.inputs()[1];
    let task = input.task.as_ref().unwrap();
    assert_eq!(task["source"], "agent");
    assert_eq!(task["channelPostId"], receipt["post_id"]);
    assert!(input.text.contains("channel message from teammate Ada"));
    assert!(input.text.contains("You: Ada, get the API shape from Bo."));
    let mention = team.post(&receipt["post_id"]);
    assert_eq!(mention["to"].as_array().unwrap().len(), 1);
    assert_eq!(mention["to"][0]["status"], "working");
    assert!(team.transcript("bo").iter().any(|e| e["kind"] == "peer"));
    assert!(!team.transcript("ada").iter().any(|e| e["kind"] == "peer"));
    team.finish(
        "ada",
        json!({"ok":true,"summary":"Asked Bo; will continue when he answers."}),
    );
    team.finish(
        "bo",
        json!({"ok":true,"summary":"{ items: User[], next: string | null }"}),
    );
    team.deliver("ada").await;
    let reply = team
        .posts()
        .into_iter()
        .find(|p| p["inReplyTo"] == receipt["post_id"])
        .unwrap();
    assert_eq!(reply["fromName"], "Bo");
    assert_eq!(reply["to"].as_array().unwrap().len(), 1);
    assert_eq!(reply["to"][0]["name"], "Ada");
    assert_eq!(reply["to"][0]["status"], "working");
    assert_eq!(team.inputs().len(), 3);
    assert!(team.inputs()[2]
        .text
        .contains("Bo answered your earlier mention"));
    assert!(team.inputs()[2].text.contains("items: User[]"));
    let summary = "Wired the client to the new shape.";
    team.finish("ada", json!({"ok":true,"summary":summary}));
    team.deliver("bo").await;
    let answer = team
        .posts()
        .into_iter()
        .find(|p| p["inReplyTo"] == reply["id"])
        .unwrap();
    assert_eq!(answer["text"], summary);
    for post in [&mention, &reply, &answer] {
        assert_eq!(post["threadId"], kickoff["id"]);
    }
    assert_eq!(answer["to"], json!([]));
    assert_eq!(team.inputs().len(), 3);
    assert_eq!(
        team.posts()
            .iter()
            .filter(|p| p["inReplyTo"] == kickoff["id"] && p["kind"] == "reply")
            .count(),
        1
    );
}

#[tokio::test]
async fn readonly_agent_can_only_post_notes() {
    let mut team = Team::new("project").await;
    team.actor.core.store.lock().await.agent_mut("ada").unwrap()["autonomy"] = json!("readonly");
    team.user("Ada, look around.", &["ada"]).await;
    let text = "FYI: the schema lives in db/schema.sql";
    team.tool(
        "post_to_channel",
        json!({"channel":team.channel,"text":text}),
    )
    .await
    .unwrap();
    team.deliver("bo").await;
    assert_eq!(team.inputs().len(), 1);
    for id in ["bo", "cy"] {
        assert_eq!(
            team.tool(
                "post_to_channel",
                json!({"channel":team.channel,"text":"Do it","mention_agent_ids":[id]})
            )
            .await
            .unwrap_err()
            .status,
            403
        );
    }
    let secret = team
        .actor
        .comms
        .as_ref()
        .unwrap()
        .with_channels(&team.actor.core, |c, cx| {
            c.create(cx, &json!({"name":"secret","memberIds":["bo"]}))
        })
        .await
        .unwrap();
    assert_eq!(
        team.tool("read_channel", json!({"channel":secret["id"]}))
            .await
            .unwrap_err()
            .status,
        403
    );
    let read = team
        .tool("read_channel", json!({"channel":"release-prep","limit":5}))
        .await
        .unwrap();
    assert_eq!(
        read["posts"].as_array().unwrap().last().unwrap()["text"],
        text
    );
}

#[tokio::test]
async fn default_thread_is_scoped_to_active_channel() {
    let mut team = Team::new("project").await;
    let comms = team.actor.comms.clone().unwrap();
    let core = team.actor.core.clone();
    let other = comms
        .with_channels(&core, |c, cx| {
            c.create(cx, &json!({"name":"design","memberIds":["ada","bo"]}))
        })
        .await
        .unwrap();
    let other_id = other["id"].as_str().unwrap();
    let separate = comms
        .post_as_user(
            &core,
            other_id,
            &json!({"text":"Design notes","mentions":[]}),
        )
        .await
        .unwrap();
    let root = team.user("@Ada review the release", &["ada"]).await;
    let implicit = team
        .tool(
            "post_to_channel",
            json!({"channel":team.channel,"text":"Checking now."}),
        )
        .await
        .unwrap();
    let first = team.post(&implicit["post_id"]);
    assert_eq!(first["threadId"], root["id"]);
    assert_eq!(first["inReplyTo"], root["id"]);
    assert_eq!(implicit["thread_id"], root["id"]);
    let explicit = team
        .tool(
            "post_to_channel",
            json!({"channel":team.channel,"text":"A follow-up","thread_id":implicit["post_id"]}),
        )
        .await
        .unwrap();
    let next = team.post(&explicit["post_id"]);
    assert_eq!(next["threadId"], root["id"]);
    assert_eq!(next["inReplyTo"], implicit["post_id"]);
    let outside = team
        .tool(
            "post_to_channel",
            json!({"channel":other_id,"text":"Separate topic"}),
        )
        .await
        .unwrap();
    assert!(core
        .store
        .lock()
        .await
        .posts(other_id)
        .iter()
        .find(|p| p["id"] == outside["post_id"])
        .unwrap()
        .get("threadId")
        .is_none());
    let chosen = team
        .tool(
            "post_to_channel",
            json!({"channel":other_id,"text":"In a different thread","thread_id":separate["id"]}),
        )
        .await
        .unwrap();
    assert_eq!(chosen["thread_id"], separate["id"]);
    for invalid in [
        json!("missing"),
        separate["id"].clone(),
        team.posts()[0]["id"].clone(),
        json!(""),
        Value::Null,
        json!(12),
    ] {
        assert_eq!(
            team.tool(
                "post_to_channel",
                json!({"channel":team.channel,"text":"Invalid thread","thread_id":invalid})
            )
            .await
            .unwrap_err()
            .status,
            400
        );
    }
}

impl Team {
    fn set_all_projects_peer(&self) -> std::path::PathBuf {
        let mut store = self.actor.core.store.try_lock().unwrap();
        let home = self._dir.path().join("agents/bo");
        std::fs::create_dir_all(home.join("workspace")).unwrap();
        let bo = store.agent_mut("bo").unwrap();
        bo["name"] = json!("Nova");
        bo["projectIds"] = Value::Null;
        bo["home"] = json!(home);
        bo.as_object_mut().unwrap().remove("workspace");
        let mut settings = store.settings().clone();
        settings.insert("autoTeamContext".into(), json!(true));
        store.replace_settings(settings);
        home
    }

    async fn listed_by(&self, id: &str) -> Vec<Value> {
        let result = self
            .actor
            .comms
            .as_ref()
            .unwrap()
            .comms_tool(
                &self.actor.core,
                None,
                &self.actor.st.tokens[id],
                &json!("list_agents"),
                &json!({}),
            )
            .await
            .unwrap();
        result.as_array().unwrap().clone()
    }
}

#[tokio::test]
#[cfg_attr(windows, ignore = "ACH-602: the listed workspace path is joined with / on Windows")]
async fn all_projects_visibility_and_messages_follow_awareness() {
    for awareness in ["off", "project"] {
        let mut t = Team::new(awareness).await;
        let home = t.set_all_projects_peer();
        let core = t.actor.core.clone();
        {
            let mut store = core.store.try_lock().unwrap();
            for id in ["ada", "bo", "cy"] {
                t.actor
                    .send(&mut store, id, &json!({"text":"Who is here?"}), "local")
                    .unwrap();
                drain(&mut t.actor, &mut store);
            }
            t.actor.publish(&store);
        }
        let mut names: Vec<_> = t
            .listed_by("bo")
            .await
            .into_iter()
            .map(|a| a["name"].as_str().unwrap().to_owned())
            .collect();
        names.sort();
        assert_eq!(names, ["Ada", "Cy"]);
        for id in ["ada", "cy"] {
            let peers = t.listed_by(id).await;
            assert_eq!(peers.len(), 1);
            assert_eq!(peers[0]["name"], "Nova");
            assert_eq!(peers[0]["allProjects"], true);
            assert_eq!(peers[0]["workspace"], json!(home.join("workspace")));
        }
        let prompt = t
            .actor
            .comms
            .as_ref()
            .unwrap()
            .with_mail(&core, |mail, cx| mail.prepare_prompt(cx, "ada", "next"))
            .await
            .unwrap();
        assert!(prompt.contains("team snapshot") && prompt.contains(r#""name":"Nova""#));
        assert!(!prompt.contains(r#""name":"Cy""#));
        let receipt = t
            .tool(
                "send_message",
                json!({"to_agent_id":"bo","text":format!("ping {awareness}")}),
            )
            .await
            .unwrap();
        assert!(matches!(
            receipt["status"].as_str(),
            Some("queued" | "delivering" | "delivered")
        ));
    }
}

#[tokio::test]
async fn channel_prompt_and_listing_identify_all_projects_peer() {
    let mut t = Team::new("project").await;
    t.set_all_projects_peer();
    t.user("@Ada hi", &["ada"]).await;
    let text = &t.inputs()[0].text;
    assert!(
        text.contains("- Nova, id bo: Codex, dev, no project (works across all projects), idle."),
        "{text}"
    );
    let list = t.tool("list_channels", json!({})).await.unwrap();
    let nova = list[0]["members"]
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["name"] == "Nova")
        .unwrap();
    assert_eq!(nova["project"], "All projects");
}
