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
