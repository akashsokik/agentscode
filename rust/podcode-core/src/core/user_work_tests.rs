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
    let (dir, core, issues, _comms, turns) = core_with_mail_and_comms().await;
    (dir, core, issues, turns)
}

async fn core_with_mail_and_comms() -> (tempfile::TempDir, Arc<Runtime>, Arc<IssuesService>, Arc<CommsService>, Arc<TurnsService>) {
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
    let core = Runtime::boot(dir.path(), vec![issues.clone(), comms.clone(), turns.clone()]).unwrap();
    idle(&turns).await;
    (dir, core, issues, comms, turns)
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

/// manager.ts turnEnded's cost split through the core's own GlueHost (ACH-472; Ivy's B1). A SuperAgent
/// turn begun by mail about work it started on its own adds its cost to today's autonomous spend; one
/// about work the user asked for adds nothing. The host's user_work and add_autonomous_cost are what the
/// glue asks here: glue_tests drive the glue through a mock host, and contracts never charge a cost.
#[tokio::test]
async fn a_superagent_mail_turns_cost_counts_only_outside_the_users_work() {
    let (_dir, core, issues, comms, _turns) = core_with_mail_and_comms().await;
    let spent = || issues.issues().unwrap().store.spent_today(&chrono::Utc::now().with_timezone(&podcode_core::localtime::process_zone())).unwrap();
    let (back, _cmds) = tokio::sync::mpsc::unbounded_channel();
    let mut turn_loop = Loop::new(core.clone(), comms.comms(), issues.clone(), back, Arc::new(RwLock::new(View::default())));
    // The SuperAgent ends a mail turn about `message_id`; its process has spent `total` so far.
    let end = |turn_loop: &mut Loop, store: &mut Store, message_id: &str, total: f64| {
        let agent = store.agent_mut("s1").unwrap();
        js::set(agent, "status", json!("working"));
        js::set(agent, "turnStartedAt", json!(now_ms()));
        js::set(agent, "currentTask", json!({ "summary": "Mail", "source": "agent", "messageId": message_id, "fromAgentId": "d1" }));
        let result = json!({ "ok": true, "summary": "Done.", "costUsd": total });
        turn_loop.glue_call(store, |glue, host, agents| glue.turn_end(host, agents, "s1", &result));
    };
    assert_eq!(spent(), 0.0);
    {
        let mut store = core.store.lock().await;
        end(&mut turn_loop, &mut store, "m-auto", 0.25);
    }
    assert_eq!(spent(), 0.25, "work the SuperAgent began on its own is in its daily budget");
    {
        let mut store = core.store.lock().await;
        end(&mut turn_loop, &mut store, "m-user", 0.75);
    }
    assert_eq!(spent(), 0.25, "work the user asked for never counts (this turn cost 0.5)");
    let cost = core.store.lock().await.agent("s1").and_then(|a| a.get("costUsd")).and_then(Value::as_f64);
    assert_eq!(cost, Some(0.75), "the agent's own cost counts both turns");
}

/// ACH-482: exercise the real GHost with an unbooted IssuesService. A child test process lets us
/// assert its actual stderr, including once-only logging across separate host instances.
#[tokio::test]
async fn autonomous_cost_without_issues_logs_once() {
    const CHILD: &str = "PODCODE_TEST_AUTONOMOUS_COST_NONE";
    if std::env::var_os(CHILD).is_none() {
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "core_runtime::turns::user_work_tests::autonomous_cost_without_issues_logs_once", "--nocapture"])
            .env(CHILD, "1")
            .output().unwrap();
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(output.status.success(), "child failed: {stderr}\n{}", String::from_utf8_lossy(&output.stdout));
        assert_eq!(stderr.matches("[issues] the SuperAgent's spend was not recorded: issues service is unavailable").count(), 1, "{stderr}");
        return;
    }

    let dir = tempfile::tempdir().unwrap();
    let core = Runtime::boot(dir.path(), vec![]).unwrap();
    let issues = Arc::new(IssuesService::default());
    assert!(issues.issues().is_none());
    let (back, _cmds) = tokio::sync::mpsc::unbounded_channel();
    let mut turn_loop = Loop::new(core.clone(), None, issues, back, Arc::new(RwLock::new(View::default())));
    {
        let mut store = core.store.lock().await;
        for usd in [0.0, -1.0, f64::NAN] {
            turn_loop.glue_call(&mut store, |_, host, _| host.add_autonomous_cost(usd));
        }
        assert!(!turn_loop.st.autonomous_cost_unavailable_noted, "non-positive and NaN costs do not need recording");
        for usd in [0.25, 0.5] {
            turn_loop.glue_call(&mut store, |_, host, _| host.add_autonomous_cost(usd));
        }
    }
    core.shutdown();
}
