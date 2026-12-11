//! manager.ts userWork in the core (ACH-472): the function against TypeScript's (testdata/user-work,
//! which runs server/userWork.ts isUserWork), and its use where a SuperAgent turn begun by mail counts
//! against the wake budget (the Mailbox's send), as tests/userWorkWakeBudget.test.ts pins it in TypeScript.

use super::*;
use crate::core_runtime::comms::CommsService;
use crate::core_runtime::issues::IssuesService;
use tokio::sync::oneshot;

#[test]
fn user_work_answers_as_typescripts_is_user_work() {
    let cases: Value = serde_json::from_str(include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/testdata/user-work/cases.json"))).expect("cases.json (testdata/user-work/oracle.mjs writes it)");
    let messages = cases["messages"].as_array().unwrap();
    let conversations = cases["conversations"].as_array().unwrap();
    let without_blank: Vec<Value> = conversations.iter().filter(|c| c.get("id").is_some()).cloned().collect();
    let list = cases["cases"].as_array().unwrap();
    assert!(list.len() >= 16 && list.iter().any(|c| c["out"] == true) && list.iter().any(|c| c["out"] == false));
    for case in list {
        let id = case["messageId"].as_str();
        let conversations = if case["withoutBlank"] == true { without_blank.as_slice() } else { conversations.as_slice() };
        assert_eq!(user_work(messages, conversations, id), case["out"].as_bool().unwrap(), "{case}");
    }
}

/// The core with a SuperAgent, a developer and two conversations to the SuperAgent: one the user began
/// (userStarted), one the SuperAgent began on its own. Its turn loop past its boot.
async fn core_with_mail() -> (tempfile::TempDir, Arc<Runtime>, Arc<IssuesService>, Arc<TurnsService>) {
    let dir = tempfile::tempdir().unwrap();
    let agent = |id: &str, name: &str, role: &str| json!({ "id": id, "name": name, "engine": "antigravity", "role": role, "autonomy": "full", "projectIds": null, "status": "idle" });
    std::fs::write(dir.path().join("state.json"), json!({
        "projects": [],
        "agents": [agent("s1", "SuperAgent", "super"), agent("d1", "Dev", "dev")],
        "messages": [
            { "id": "m-user", "fromAgentId": "d1", "toAgentId": "s1", "fromName": "Dev", "toName": "SuperAgent", "text": "Please coordinate the review.", "conversationId": "c-user", "status": "read", "ts": 1 },
            { "id": "m-auto", "fromAgentId": "d1", "toAgentId": "s1", "fromName": "Dev", "toName": "SuperAgent", "text": "Done with what you started.", "conversationId": "c-auto", "status": "read", "ts": 2 },
        ],
        "conversations": [
            { "id": "c-user", "participants": ["d1", "s1"], "userStarted": true, "createdAt": 1 },
            { "id": "c-auto", "participants": ["d1", "s1"], "createdAt": 2 },
        ],
        "settings": { "superQuietFrom": "00:00", "superQuietTo": "00:00" },
    }).to_string()).unwrap();
    let issues = Arc::new(IssuesService::default());
    let comms = Arc::new(CommsService::new(issues.clone()));
    let turns = Arc::new(TurnsService::new(comms.clone(), issues.clone()));
    let core = Runtime::boot(dir.path(), vec![issues.clone(), comms, turns.clone()]).unwrap();
    idle(&turns).await;
    (dir, core, issues, turns)
}

async fn idle(turns: &TurnsService) {
    for _ in 0..3 {
        loop {
            let (tx, rx) = oneshot::channel();
            turns.handle.get().unwrap().tx.send(Cmd::Idle { reply: tx }).unwrap();
            if rx.await.map(|left| left.is_empty()).unwrap_or(true) { break; }
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
}

/// A peer turn as the Mailbox starts it (TurnHost::send), for `agent` about `message_id`.
async fn peer(turns: &TurnsService, agent: &str, message_id: &str) {
    let task = json!({ "summary": "Mail", "source": "agent", "messageId": message_id, "fromAgentId": "d1" });
    turns.handle.get().unwrap().tx.send(Cmd::Peer { agent: agent.into(), text: "Mail.".into(), task }).unwrap();
    idle(turns).await;
}

/// manager.ts's Mailbox send (ACH-25): a SuperAgent turn begun by mail about work it started on its own
/// counts one wake; mail about work the user asked for, or a teammate's turn, counts none.
#[tokio::test]
async fn a_superagent_mail_turn_counts_a_wake_only_outside_the_users_work() {
    let (_dir, _core, issues, turns) = core_with_mail().await;
    let wakes = || issues.issues().unwrap().store.wakes_since(0.0).unwrap();
    assert_eq!(wakes(), 0);
    peer(&turns, "s1", "m-user").await;
    assert_eq!(wakes(), 0, "the user's work never counts against the wake budget");
    peer(&turns, "d1", "m-auto").await;
    assert_eq!(wakes(), 0, "only the SuperAgent's own turns count");
    peer(&turns, "s1", "m-auto").await;
    assert_eq!(wakes(), 1, "work the SuperAgent began on its own counts like an update");
}
