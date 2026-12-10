//! The SuperAgent's undo (ACH-424; ACH-438, Ivy's L1 and L2): what it refuses, as manager.ts
//! undoSuper refuses it, and two undos of one record at once giving one answer and one 409.
//! tests/contract/approvals.test.ts runs the undo route end to end on both cores.

use super::*;
use crate::core_runtime::issues::IssuesService;

struct Rig {
    _dir: tempfile::TempDir,
    core: Arc<Runtime>,
    issues: Arc<Issues>,
    comms: Arc<Comms>,
    wakeups: Arc<WakeupsService>,
}

/// Ada, a developer, on a scratch folder with the services undo uses.
fn rig() -> Rig {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("state.json"), json!({
        "agents": [{ "id": "a1", "name": "Ada", "engine": "codex", "role": "dev", "autonomy": "full", "projectIds": null, "status": "idle" }],
    }).to_string()).unwrap();
    let issues = Arc::new(IssuesService::default());
    let comms = Arc::new(CommsService::new(issues.clone()));
    let wakeups = Arc::new(WakeupsService::new(issues.clone(), comms.clone()));
    let core = Runtime::boot(dir.path(), vec![issues.clone(), comms.clone(), wakeups.clone()]).unwrap();
    Rig { issues: issues.issues().unwrap(), comms: comms.comms().unwrap(), wakeups, core, _dir: dir }
}

impl Rig {
    /// A decision in the log with this undo record (none: no undo).
    fn decided(&self, undo: Option<Value>) -> String {
        let mut action = Map::new();
        action.insert("kind".into(), json!("update_agent"));
        action.insert("summary".into(), json!("Renamed Ada"));
        if let Some(undo) = undo { action.insert("undo".into(), undo); }
        js::string(self.issues.store.record(&action, wall_ms()).unwrap().get("id"))
    }

    async fn undo(&self, id: &str) -> Result<Value, Refusal> {
        undo(&self.core, &self.issues, &self.comms, &self.wakeups, id).await
    }
}

fn refusal(status: u16, error: &str) -> Refusal {
    Refusal { status, error: error.into() }
}

/// An agent's settings put back: the default kind.
fn rename_back() -> Value {
    json!({ "kind": "agent", "agentId": "a1", "before": { "name": "Ada" } })
}

#[tokio::test(flavor = "multi_thread")]
async fn a_decision_is_undone_once() {
    let rig = rig();
    let id = rig.decided(Some(rename_back()));
    assert!(rig.undo(&id).await.is_ok());
    assert!(js::truthy(rig.issues.store.action(&id).unwrap().get("undoneAt")), "marked undone");
    assert_eq!(rig.undo(&id).await.unwrap_err(), refusal(409, "That was already undone."));
}

#[tokio::test(flavor = "multi_thread")]
async fn what_cannot_be_undone_is_refused_as_typescript_refuses_it() {
    let rig = rig();
    assert_eq!(rig.undo("nope").await.unwrap_err(), refusal(404, "That decision is gone from the log."));
    let plain = rig.decided(None);
    assert_eq!(rig.undo(&plain).await.unwrap_err(), refusal(409, "That cannot be undone from here."));
    // A routine the user has (confirmed, or made), and one removed since.
    let mut input = Map::new();
    for (k, v) in [("name", json!("Morning check")), ("instruction", json!("Check the board.")), ("schedule", json!({ "kind": "daily", "at": "09:00" })), ("projectId", Value::Null)] { input.insert(k.into(), v); }
    let theirs = rig.issues.store.add_routine(&input, true, wall_ms()).unwrap();
    let confirmed = rig.decided(Some(json!({ "kind": "routine", "routineId": js::string(theirs.get("id")) })));
    assert_eq!(rig.undo(&confirmed).await.unwrap_err(), refusal(409, "The user confirmed that routine, so it is theirs now. Change it in the Routines tab."));
    let gone = rig.decided(Some(json!({ "kind": "routine", "routineId": "r0000000" })));
    assert_eq!(rig.undo(&gone).await.unwrap_err(), refusal(409, "That routine was removed since."));
    // A refusal leaves the record as it was: neither undone nor held.
    for id in [&plain, &confirmed, &gone] {
        assert!(!js::truthy(rig.issues.store.action(id).unwrap().get("undoneAt")), "{id} not marked");
    }
    assert!(!UNDOING.lock().unwrap().contains(&confirmed), "the claim ends with the refusal");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_proposed_routine_is_withdrawn() {
    let rig = rig();
    let mut input = Map::new();
    for (k, v) in [("name", json!("Evening check")), ("instruction", json!("Check the board.")), ("schedule", json!({ "kind": "every", "hours": 4 })), ("projectId", Value::Null)] { input.insert(k.into(), v); }
    let proposed = rig.issues.store.add_routine(&input, false, wall_ms()).unwrap();
    let id = rig.decided(Some(json!({ "kind": "routine", "routineId": js::string(proposed.get("id")) })));
    assert!(rig.undo(&id).await.is_ok());
    assert!(rig.issues.store.routines().unwrap().is_empty(), "the proposal is gone");
}

/// Ivy's L1: two undos of one record at once. Both start while the core's Store is held, so each has
/// passed its first check before either can go on; only one may take the record.
#[tokio::test(flavor = "multi_thread")]
async fn two_undos_of_one_record_at_once_give_one_answer_and_one_refusal() {
    let rig = Arc::new(rig());
    let id = rig.decided(Some(rename_back()));
    let held = rig.core.store.lock().await;
    let run = |rig: Arc<Rig>, id: String| tokio::spawn(async move { rig.undo(&id).await });
    let (first, second) = (run(rig.clone(), id.clone()), run(rig.clone(), id.clone()));
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    drop(held);
    let answers = [first.await.unwrap(), second.await.unwrap()];
    assert_eq!(answers.iter().filter(|a| a.is_ok()).count(), 1, "one undo took it: {answers:?}");
    assert_eq!(answers.iter().filter_map(|a| a.as_ref().err()).collect::<Vec<_>>(), [&refusal(409, "That was already undone.")]);
    assert!(js::truthy(rig.issues.store.action(&id).unwrap().get("undoneAt")));
}
