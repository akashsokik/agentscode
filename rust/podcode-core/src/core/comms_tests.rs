//! The comms service's tests (ACH-342): recovering mail at boot as manager.ts init() does.

use super::*;
use crate::core_runtime::runtime::Runtime;
use serde_json::json;

/// The home as it appears inside a JSON string: a Windows path's backslashes are escaped there.
fn json_path(home: &str) -> String {
    let quoted = serde_json::to_string(home).unwrap();
    quoted[1..quoted.len() - 1].to_string()
}

/// JSON text with paths under the home as the Unix oracle wrote them: `<HOME>`, and on Windows `/` for
/// each separator (an escaped backslash in the JSON text), as ACH-372 does for dreams. On Unix only the
/// home is replaced.
fn unix_paths(text: &str, home: &str) -> String {
    let text = text.replace(&json_path(home), "<HOME>");
    if cfg!(windows) { text.replace("\\\\", "/") } else { text }
}

fn seeded(state: Value) -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("state.json"), state.to_string()).unwrap();
    dir
}

#[tokio::test]
async fn mail_cut_mid_delivery_is_queued_once_more_at_boot_and_written() {
    let state = json!({
        "agents": [{ "id": "a1", "name": "Ada", "role": "dev", "projectIds": null }, { "id": "b2", "name": "Bo", "role": "dev", "projectIds": null }],
        "projects": [],
        "messages": [
            { "id": "m1", "conversationId": "c1", "fromAgentId": "a1", "fromName": "Ada", "toAgentId": "b2", "toName": "Bo", "text": "hi", "expectsReply": false, "ts": 1700000000000u64, "status": "delivering" },
            { "id": "m2", "conversationId": "c1", "fromAgentId": "a1", "fromName": "Ada", "toAgentId": "b2", "toName": "Bo", "text": "again", "expectsReply": false, "ts": 1700000001000u64, "status": "delivering", "redelivered": true }
        ],
        "conversations": [{ "id": "c1", "startedBy": "a1", "messageLimit": 0, "stopped": false, "createdAt": 1700000000000u64 }]
    });
    let dir = seeded(state);
    let service = Arc::new(CommsService::new(Arc::new(IssuesService::default())));
    let core = Runtime::boot(dir.path(), vec![service.clone()]).unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    let store = core.store.lock().await;
    let m1 = store.messages().iter().find(|m| m["id"] == "m1").unwrap();
    assert_eq!((m1["status"].clone(), m1["redelivered"].clone()), (json!("queued"), json!(true)), "redelivered once: no turn loop yet, so it waits queued");
    let m2 = store.messages().iter().find(|m| m["id"] == "m2").unwrap();
    assert_eq!(m2["status"], "failed", "cut twice: failed");
    assert_eq!(store.agent("b2").unwrap()["queued"], 1, "one message waits for Bo");
    drop(store);
    let written: Value = serde_json::from_str(&std::fs::read_to_string(dir.path().join("state.json")).unwrap()).unwrap();
    assert_eq!(written["messages"][0]["status"], "queued", "written to state.json");
    let transcript = std::fs::read_to_string(dir.path().join("transcripts").join("b2.jsonl")).unwrap();
    assert!(transcript.lines().any(|l| l.starts_with("{\"id\":\"peer:m1\",\"kind\":\"peer\"")), "a peer entry for the recipient");
    assert!(service.comms().is_some());
}

/// tests/coreMailGolden.test.ts's trace: the TypeScript manager's receivePaired, pairedStatus,
/// peerMessage, peerPending and peerCollected on a seeded home, replayed here step by step. Each answer,
/// then state.json and the transcripts as written, must be TypeScript's bytes.
#[tokio::test]
async fn paired_mail_replays_the_typescript_managers_trace_byte_for_byte() {
    let file = concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fixtures/mail/core-mail-golden.json");
    let golden: Value = serde_json::from_str(&std::fs::read_to_string(file).expect("the core-mail golden (tests/coreMailGolden.test.ts writes it)")).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().to_str().unwrap().to_string();
    let put = |s: &str| s.replace("<HOME>", &json_path(&home));
    std::fs::write(dir.path().join("state.json"), put(golden["start"].as_str().unwrap())).unwrap();
    std::fs::create_dir_all(dir.path().join("transcripts")).unwrap();
    for (agent, text) in golden["startTranscripts"].as_object().unwrap() {
        if let Some(text) = text.as_str() { std::fs::write(dir.path().join("transcripts").join(format!("{agent}.jsonl")), put(text)).unwrap(); }
    }
    // No services: the replay drives the Mailbox itself (the TypeScript manager had already run init()).
    let core = Runtime::boot(dir.path(), vec![]).unwrap();
    let now = golden["now"].as_f64().unwrap();
    let mut n = 0;
    let comms = Comms::with_clock(Box::new(move || now), Box::new(move || { n += 1; format!("u{n}") }));
    let read = |name: &str| -> Value {
        std::fs::read_to_string(dir.path().join(name)).map(|s| json!(unix_paths(&s, &home))).unwrap_or(Value::Null)
    };
    let answer = |r: Result<Value, MailError>| match r {
        Ok(v) => json!({ "ok": v }),
        Err(e) => json!({ "status": e.status, "error": e.message }),
    };
    for (i, step) in golden["steps"].as_array().unwrap().iter().enumerate() {
        let device = js::string(jsjson::get(step, "deviceId"));
        let out = match step["op"].as_str().unwrap() {
            "receive" => answer(comms.paired_receive(&core, None, &step["machine"], &step["message"]).await.map(|r| json!(r))),
            "status" => { comms.paired_status(&core, &step["machine"], &step["message"]).await; json!({ "ok": null }) }
            "peerMessage" => answer(comms.peer_message(&core, &device, &step["message"]).await),
            "peerPending" => json!({ "ok": comms.peer_pending(&core, &device).await }),
            "peerCollected" => answer(comms.peer_collected(&core, &device, step["id"].as_str().unwrap(), step["status"].as_str().unwrap()).await),
            op => panic!("unknown step {op}"),
        };
        let label = format!("step {i}: {}", step["op"]);
        // As the route sends it (JSON.stringify's numbers: a whole f64 is 1800000000000, not ...0.0).
        assert_eq!(jsjson::to_string(&out), jsjson::to_string(&step["out"]), "{label}: the answer");
        core.flush().await.unwrap();
        assert_eq!(read("state.json"), step["state"], "{label}: state.json");
        for agent in ["a1", "b2"] {
            assert_eq!(read(&format!("transcripts/{agent}.jsonl")), step["transcripts"][agent], "{label}: {agent}'s transcript");
        }
    }
}

/// tests/remoteMessaging.test.ts "the laptop takes only answers to what its agents sent there"
/// (ACH-577): mail a paired machine offers that is not an answer, answers nothing this machine sent,
/// or names another of this machine's agents is cancelled, and nothing of it is kept.
#[tokio::test]
async fn a_paired_machines_mail_that_answers_nothing_sent_there_is_cancelled_and_not_kept() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("state.json"), json!({ "agents": [
        { "id": "lee", "name": "Lee", "engine": "claude", "role": "lead", "status": "idle", "projectIds": null },
        { "id": "kim", "name": "Kim", "engine": "claude", "role": "dev", "status": "idle", "projectIds": null },
    ], "messages": [
        // What Lee sent to Ada on the mini.
        { "id": "sent1", "conversationId": "c9", "fromAgentId": "lee", "fromName": "Lee", "toAgentId": "mach_0a0a0a0a--ada", "toName": "Ada", "text": "Ping", "expectsReply": true, "ts": 1, "status": "delivered" },
    ], "conversations": [{ "id": "c9", "startedBy": "lee", "messageLimit": 0, "stopped": false, "createdAt": 1 }] }).to_string()).unwrap();
    let core = Runtime::boot(dir.path(), vec![]).unwrap();
    let comms = Comms::with_clock(Box::new(|| 1_800_000_000_000.0), Box::new(|| "u1".to_string()));
    let machine = json!({ "id": "mach_0a0a0a0a", "name": "Mini", "deviceId": "dev_1" });
    let base = json!({ "id": "x1", "conversationId": "c1", "fromAgentId": "ada", "fromName": "Ada", "toAgentId": "remote:dev_1:lee", "toName": "Lee", "text": "Unasked.", "expectsReply": true, "ts": 1, "status": "queued" });
    let with = |pairs: Value| { let mut m = base.clone(); for (k, v) in pairs.as_object().unwrap() { m[k] = v.clone(); } m };
    assert_eq!(comms.paired_receive(&core, None, &machine, &base).await.unwrap(), "cancelled", "not an answer");
    assert_eq!(comms.paired_receive(&core, None, &machine, &with(json!({ "id": "x2", "replyTo": "nothing" }))).await.unwrap(), "cancelled", "an answer to nothing sent");
    assert_eq!(comms.paired_receive(&core, None, &machine, &with(json!({ "id": "x3", "toAgentId": "remote:dev_1:kim" }))).await.unwrap(), "cancelled");
    // An answer to what Lee sent there, addressed to Kim: still not Kim's to take.
    assert_eq!(comms.paired_receive(&core, None, &machine, &with(json!({ "id": "x4", "replyTo": "sent1", "toAgentId": "remote:dev_1:kim" }))).await.unwrap(), "cancelled", "an answer for another agent than the sender");
    let store = core.store.lock().await;
    let kept: Vec<&str> = store.messages().iter().filter_map(|m| m["id"].as_str()).collect();
    assert_eq!(kept, ["sent1"], "nothing of the refused mail is kept");
}

/// The user's channel routes (ACH-342), past what Channels' own golden covers: an @name in a post is
/// found as TypeScript's findMentions finds it, a retried send gets its first post back before its
/// images are looked at, an image that is gone is refused with nothing posted, and removing the
/// channel removes its images.
#[tokio::test]
async fn a_users_post_finds_mentions_retries_by_send_id_and_a_removed_channel_takes_its_images() {
    let dir = seeded(json!({
        "agents": [{ "id": "a1", "name": "Ada", "role": "dev", "projectIds": null }],
        "projects": [{ "id": "p1", "name": "Shop", "path": "/nowhere/shop" }],
        "messages": [], "conversations": []
    }));
    let core = Runtime::boot(dir.path(), vec![]).unwrap();
    let comms = Comms::default();
    let channel = comms.with_channels(&core, |c, cx| c.create(cx, &json!({ "name": "general" }))).await.unwrap();
    let id = js::string(channel.get("id"));
    let send = "0f8fa1d2-3c4b-4d5e-8f90-123456789abc";
    let post = comms.post_as_user(&core, &id, &json!({ "text": "ask @Ada about @Shop", "mentions": [], "sendId": send })).await.unwrap();
    let named: Vec<Value> = post["mentions"].as_array().expect("the post's mentions").iter().map(|m| json!([m["kind"], m["id"]])).collect();
    assert_eq!(named, vec![json!(["agent", "a1"]), json!(["project", "p1"])]);
    assert_eq!(post["id"], send, "the composer's id is the post's");
    let again = comms.post_as_user(&core, &id, &json!({ "text": "ask @Ada about @Shop", "sendId": send, "images": ["gone.png"] })).await.unwrap();
    assert_eq!(again, post, "a retried send: its first post, before the images are looked at");
    let before = Channels::posts(&*core.store.lock().await, &id, 300).unwrap().len();
    let gone = comms.post_as_user(&core, &id, &json!({ "text": "look", "images": ["00000000-0000-4000-8000-000000000000.png"] })).await.unwrap_err();
    assert_eq!((gone.status, gone.message.as_str()), (400, "An attached image is no longer available. Attach it again."));
    assert_eq!(Channels::posts(&*core.store.lock().await, &id, 300).unwrap().len(), before, "nothing was posted for it");
    let missing = comms.post_as_user(&core, "nope", &json!({ "text": "hi" })).await.unwrap_err();
    assert_eq!((missing.status, missing.message.as_str()), (404, "That channel no longer exists."));
    let images = dir.path().join("channel-attachments").join(&id);
    std::fs::create_dir_all(&images).unwrap();
    std::fs::write(images.join("x.png"), b"png").unwrap();
    comms.remove_channel(&core, &id).await.unwrap();
    assert!(core.store.lock().await.channel(&id).is_none(), "the channel is gone");
    assert!(!images.exists(), "and its images with it");
}

/// ACH-558: a user's channel post with an image gives each agent it names its own copy, under the
/// same id in the agent's attachments (manager.ts: `attachments.adopt` for each recipient), so the
/// agent's transcript shows it and it outlives the channel.
#[tokio::test]
async fn a_channel_posts_image_is_copied_to_each_agent_it_names() {
    // A 1x1 PNG.
    const PNG: &[u8] = &[
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f,
        0x15, 0xc4, 0x89, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49,
        0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
    ];
    let dir = seeded(json!({
        "agents": [{ "id": "a1", "name": "Ada", "role": "dev", "projectIds": null }, { "id": "b1", "name": "Bo", "role": "dev", "projectIds": null }],
        "projects": [], "messages": [], "conversations": []
    }));
    let core = Runtime::boot(dir.path(), vec![]).unwrap();
    let comms = Comms::default();
    let channel = comms.with_channels(&core, |c, cx| c.create(cx, &json!({ "name": "general", "memberIds": ["a1", "b1"] }))).await.unwrap();
    let id = js::string(channel.get("id"));
    let image = "0f8fa1d2-3c4b-4d5e-8f90-123456789abc.png";
    let stored = dir.path().join("channel-attachments").join(&id);
    std::fs::create_dir_all(&stored).unwrap();
    std::fs::write(stored.join(image), PNG).unwrap();
    let post = comms.post_as_user(&core, &id, &json!({ "text": "", "mentions": ["a1", "b1"], "images": [image] })).await.unwrap();
    assert_eq!(post["images"][0]["id"], image);
    for agent in ["a1", "b1"] {
        let own = dir.path().join("attachments").join(agent).join(image);
        assert_eq!(std::fs::read(&own).ok().as_deref(), Some(PNG), "{agent} has its own copy at {}", own.display());
    }
    // The same image named again is the copy already there, not an error.
    let host = adopt_images(dir.path(), "a1", &[json!({ "attachment": post["images"][0], "path": stored.join(image) })]).unwrap();
    assert_eq!(host[0]["path"], json!(dir.path().join("attachments").join("a1").join(image)), "the task carries the agent's copy, not the channel's file");
    assert_eq!(host[0]["attachment"], post["images"][0]);
    // The channel goes, with its uploads; the agents keep theirs.
    comms.remove_channel(&core, &id).await.unwrap();
    assert!(!stored.exists());
    assert!(dir.path().join("attachments").join("a1").join(image).exists());
}
