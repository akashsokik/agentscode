//! The turn loop's own checks (ACH-346); the contract tests (turnLoop, approvals, comms) prove it
//! end to end under PODCODE_CONTRACT_CORE=rust.
use super::*;

#[test]
fn a_token_is_two_uuids() {
    let token = format!("{}{}", uuid(), uuid());
    assert_eq!(token.len(), 72);
    assert!(token.chars().all(|c| c.is_ascii_hexdigit() || c == '-'));
}

/// ensurePushGuard before every turn (Hal's ACH-381 scope addition): a guard file an agent changed
/// since the guard was written is put back before its next turn starts.
#[tokio::test(flavor = "multi_thread")]
async fn a_tampered_push_guard_is_put_back_before_a_turn() {
    let dir = std::env::temp_dir().join(format!("turns-guard-{}-{}", std::process::id(), uuid()));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("state.json"), serde_json::to_string(&json!({
        "agents": [{ "id": "a1", "name": "Ada", "engine": "antigravity", "role": "dev", "autonomy": "full", "projectIds": null, "status": "idle" }],
    })).unwrap()).unwrap();
    let issues = Arc::new(super::super::issues::IssuesService::default());
    let comms = Arc::new(CommsService::new(issues.clone()));
    let turns = Arc::new(TurnsService::new(comms.clone(), issues.clone()));
    let core = Runtime::boot(&dir, vec![issues, comms, turns.clone()]).unwrap();
    let guard = crate::pushguard::Guard { dir: dir.join("git-hooks"), url: "http://127.0.0.1:9".into(), real_git: "/usr/bin/git".into(), merge_lock: false };
    guard.install().unwrap();
    core.set_push_guard(guard.clone());
    let env_sh = guard.dir.join("env.sh");
    let written = std::fs::read_to_string(&env_sh).unwrap();
    std::fs::write(&env_sh, "# an agent's change\n").unwrap();

    let handle = turns.handle.get().cloned().unwrap();
    let (tx, rx) = oneshot::channel();
    handle.tx.send(Cmd::Send { agent: "a1".into(), body: json!({ "text": "Fix the flaky test" }), reply: tx }).unwrap();
    assert_eq!(rx.await.unwrap(), Ok(Value::Null), "the send was taken");
    // The turn started (it fails at once: no agy here), and the guard was checked first.
    assert_eq!(std::fs::read_to_string(&env_sh).unwrap(), written, "env.sh is the guard's again");
    let _ = std::fs::remove_dir_all(&dir);
}

/// A send refused as TypeScript refuses it: no such agent, an empty message.
#[tokio::test(flavor = "multi_thread")]
async fn sends_are_refused_as_typescript_refuses_them() {
    let dir = std::env::temp_dir().join(format!("turns-refuse-{}-{}", std::process::id(), uuid()));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("state.json"), serde_json::to_string(&json!({
        "agents": [{ "id": "a1", "name": "Ada", "engine": "antigravity", "role": "dev", "autonomy": "full", "projectIds": null, "status": "idle" }],
    })).unwrap()).unwrap();
    let issues = Arc::new(super::super::issues::IssuesService::default());
    let comms = Arc::new(CommsService::new(issues.clone()));
    let turns = Arc::new(TurnsService::new(comms.clone(), issues.clone()));
    let _core = Runtime::boot(&dir, vec![issues, comms, turns.clone()]).unwrap();
    let handle = turns.handle.get().cloned().unwrap();
    let ask = |agent: &str, body: Value| {
        let (tx, rx) = oneshot::channel();
        handle.tx.send(Cmd::Send { agent: agent.into(), body, reply: tx }).unwrap();
        rx
    };
    assert_eq!(ask("nobody", json!({ "text": "hi" })).await.unwrap(), Err(TurnError::new(404, "No agent with that id.")));
    assert_eq!(ask("a1", json!({ "text": "   " })).await.unwrap(), Err(TurnError::new(400, "Message is empty.")));
    let _ = std::fs::remove_dir_all(&dir);
}
