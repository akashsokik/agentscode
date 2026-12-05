//! The comms service's tests (ACH-342): recovering mail at boot as manager.ts init() does.

use super::*;
use crate::core_runtime::runtime::Runtime;
use serde_json::json;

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
