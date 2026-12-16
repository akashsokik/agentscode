//! The wake-ups' tests (ACH-344): the wake tools replaying the TypeScript manager's trace
//! (tests/coreWakeToolsGolden.test.ts) through the core's /api/comms dispatch.

use super::*;
use crate::core_runtime::comms::{CommsTokens, TurnHost};
use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::AtomicUsize;

#[test]
fn the_clock_reads_hh_mm_in_its_zone() {
    let at = 1_800_000_000_000.0;
    assert_eq!(time_in(Some(chrono_tz::UTC), at), "08:00");
    let t = local(at).unwrap();
    assert_eq!(clock_time(at), format!("{:02}:{:02}", t.hour, t.minute));
}

/// The turn loop's part as the TypeScript trace had it: who was in a turn, and whose was the user's.
struct Turns(HashMap<String, (bool, bool)>);
impl TurnHost for Turns {
    fn busy(&self, agent: &str) -> bool { self.0.get(agent).is_some_and(|t| t.0) }
    fn in_user_turn(&self, agent: &str) -> bool { self.0.get(agent).is_some_and(|t| t.1) }
    fn user_turn(&self, agent: &str) -> bool { self.in_user_turn(agent) }
}

struct Tokens(HashMap<String, String>);
impl CommsTokens for Tokens {
    fn agent_for(&self, token: &str) -> Option<(String, bool)> { self.0.get(token).map(|id| (id.clone(), false)) }
}

fn temp(name: &str) -> std::path::PathBuf {
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    let dir = std::env::temp_dir().join(format!("podcode-core-wakeups-{name}-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// Each agent's check-backs and watches, as state.json has them now.
fn lists(data: &Path) -> Value {
    let state: Value = serde_json::from_str(&std::fs::read_to_string(data.join("state.json")).unwrap()).unwrap();
    Value::Object(state["agents"].as_array().unwrap().iter().map(|a| (js::string(a.get("id")), json!({ "checkbacks": a.get("checkbacks").cloned().unwrap_or(Value::Null), "watches": a.get("watches").cloned().unwrap_or(Value::Null) }))).collect())
}

#[tokio::test(flavor = "multi_thread")]
async fn the_wake_tools_replay_the_typescript_managers_trace() {
    let file = concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fixtures/wakeups/core-wake-tools-golden.json");
    let golden: Value = serde_json::from_str(&std::fs::read_to_string(file).expect("the wake tools golden (tests/coreWakeToolsGolden.test.ts writes it)")).unwrap();
    let root = temp("tools");
    let data = root.join(".podcode");
    std::fs::create_dir_all(&data).unwrap();
    let quoted = serde_json::to_string(root.to_str().unwrap()).unwrap();
    for (name, text) in golden["start"].as_object().unwrap() {
        std::fs::write(data.join(name), text.as_str().unwrap().replace("<ROOT>", &quoted[1..quoted.len() - 1])).unwrap();
    }
    let now = golden["now"].as_f64().unwrap();
    let ids = Arc::new(AtomicUsize::new(0));
    let counter = ids.clone();
    let env = Env { now: Arc::new(move || now), zone: Some(chrono_tz::UTC), uuid: Arc::new(move || format!("u{}", counter.fetch_add(1, Ordering::SeqCst) + 1)) };
    let issues = Arc::new(IssuesService::default());
    let comms_service = Arc::new(CommsService::new(issues.clone()));
    let wakeups = Arc::new(WakeupsService::with_env(issues.clone(), comms_service.clone(), env));
    let core = Runtime::boot(&data, vec![issues.clone(), comms_service.clone(), wakeups]).unwrap();
    let comms = comms_service.comms().unwrap();
    let tokens = golden["tokens"].as_object().unwrap().iter().map(|(id, t)| (t.as_str().unwrap().to_string(), id.clone())).collect();
    comms.set_tokens(Arc::new(Tokens(tokens)));
    let turns = golden["turns"].as_object().unwrap().iter().map(|(id, t)| (id.clone(), (t["busy"] == true, t["userTurn"] == true))).collect();
    comms.set_turn_host(Arc::new(Turns(turns)));
    for (i, step) in golden["steps"].as_array().unwrap().iter().enumerate() {
        let out = match comms.comms_call(&core, issues.issues(), step["token"].as_str().unwrap(), &step["tool"], &step["args"]).await {
            Ok(v) => json!({ "ok": v }),
            Err(e) => json!({ "status": e.status, "error": e.message }),
        };
        let label = format!("step {i}: {} {}", step["caller"], step["tool"]);
        assert_eq!(jsjson::to_string(&out), jsjson::to_string(&step["out"]), "{label}: the answer");
        core.flush().await.unwrap();
        assert_eq!(jsjson::to_string(&lists(&data)), jsjson::to_string(&step["lists"]), "{label}: the lists");
    }
    let _ = std::fs::remove_dir_all(&root);
}

const KEY: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

/// (status, JSON body) through the front door, with the user's key.
async fn http(port: u16, method: &str, path: &str, body: Option<Value>) -> (u16, Value) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let mut socket = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let text = body.map(|b| b.to_string()).unwrap_or_default();
    let head = format!("{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\nx-podcode-user: {KEY}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{text}", text.len());
    socket.write_all(head.as_bytes()).await.unwrap();
    let mut answer = String::new();
    tokio::time::timeout(std::time::Duration::from_secs(10), socket.read_to_string(&mut answer)).await.expect("an answer in time").unwrap();
    let (head, body) = answer.split_once("\r\n\r\n").unwrap();
    (head.split_whitespace().nth(1).unwrap().parse().unwrap(), serde_json::from_str(body).unwrap_or(Value::Null))
}

/// A core with the issues, mail and wake-ups on `data`, behind a front door; its port.
async fn door(data: &Path) -> (u16, Arc<Runtime>, Arc<IssuesService>) {
    let issues = Arc::new(IssuesService::default());
    let comms = Arc::new(CommsService::new(issues.clone()));
    let wakeups = Arc::new(WakeupsService::with_env(issues.clone(), comms.clone(), Env { now: Arc::new(|| 1_800_000_000_000.0), zone: Some(chrono_tz::UTC), uuid: Arc::new(|| "u1".into()) }));
    let core = Runtime::boot(data, vec![issues.clone(), comms, wakeups]).unwrap();
    let context = crate::family::Context::new(data.to_path_buf(), 1, Some(KEY.into()));
    context.set_core(core.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(crate::proxy::serve(listener, Some(Arc::new(crate::proxy::Front { upstream: 1, hooks: Arc::new(crate::events::NoHooks), families: Vec::new(), context }))));
    (port, core, issues)
}

/// The same, with the turn loop too (it answers /__contract/idle, ACH-417).
async fn door_with_turns(data: &Path) -> (u16, Arc<Runtime>) {
    let issues = Arc::new(IssuesService::default());
    let comms = Arc::new(CommsService::new(issues.clone()));
    let wakeups = Arc::new(WakeupsService::with_env(issues.clone(), comms.clone(), Env { now: Arc::new(|| 1_800_000_000_000.0), zone: Some(chrono_tz::UTC), uuid: Arc::new(|| "u1".into()) }));
    let turns = Arc::new(super::super::turns::TurnsService::with_wakeups(comms.clone(), issues.clone(), wakeups.clone()));
    let core = Runtime::boot(data, vec![issues, comms, wakeups, turns]).unwrap();
    let context = crate::family::Context::new(data.to_path_buf(), 1, Some(KEY.into()));
    context.set_core(core.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(crate::proxy::serve(listener, Some(Arc::new(crate::proxy::Front { upstream: 1, hooks: Arc::new(crate::events::NoHooks), families: Vec::new(), context }))));
    (port, core)
}

fn watches_of(store: &Store, id: &str) -> Value {
    store.agent(id).and_then(|a| a.get("watches")).cloned().unwrap_or(Value::Null)
}

#[tokio::test(flavor = "multi_thread")]
async fn an_issue_event_reaches_the_watches_before_the_change_answers() {
    let root = temp("hits");
    std::fs::write(root.join("state.json"), json!({
        "version": 1,
        "agents": [
            { "id": "a1", "name": "Ada", "role": "dev", "engine": "claude", "status": "done", "projectIds": null },
            { "id": "b2", "name": "Bo", "role": "dev", "engine": "claude", "status": "done", "projectIds": null },
        ],
    }).to_string()).unwrap();
    let (port, core, issues) = door(&root).await;
    let (status, view) = http(port, "POST", "/api/super/issues", Some(json!({ "text": "Watch the release labels", "projectId": null }))).await;
    assert_eq!(status, 200, "{view}");
    let issue = view["issues"].as_array().unwrap().iter().find(|i| i["text"] == "Watch the release labels").unwrap().clone();
    let (id, key) = (issue["id"].as_str().unwrap().to_string(), issue["key"].as_str().unwrap().to_string());
    // Ada watches its labels; Bo watches it too, and is the one who changes them below.
    {
        let mut store = core.store.lock().await;
        for who in ["a1", "b2"] {
            let Some(Value::Object(agent)) = store.agent_mut(who) else { panic!() };
            agent.insert("watches".into(), json!([{ "issueId": id, "on": ["labels"], "note": "Recheck.", "at": 1_800_000_000_000.0 }]));
        }
    }
    let (status, _) = http(port, "PATCH", &format!("/api/super/issues/{id}"), Some(json!({ "labels": ["ready"] }))).await;
    assert_eq!(status, 200);
    let store = core.store.lock().await;
    let hits = watches_of(&store, "a1")[0]["hits"].clone();
    assert_eq!(hits, json!([format!("{key} \"Watch the release labels\": the user set the labels to ready")]), "the user's change is on Ada's watch at once");
    assert_eq!(watches_of(&store, "b2")[0]["hits"], json!([format!("{key} \"Watch the release labels\": the user set the labels to ready")]));
    drop(store);
    // An agent's own change never reaches its own watch.
    issues.issues().unwrap().store.update_issue(&id, &podcode_core::superstore::Patch { labels: Some(json!(["verified"])), ..Default::default() }, 1.0, &podcode_core::superstore::Actor::Agent("b2".into())).unwrap();
    issues.issues().unwrap().publish(&core).await.unwrap();
    let store = core.store.lock().await;
    assert_eq!(watches_of(&store, "a1")[0]["hits"].as_array().unwrap().len(), 2, "Bo's change reaches Ada");
    assert_eq!(watches_of(&store, "b2")[0]["hits"].as_array().unwrap().len(), 1, "but not Bo's own watch");
    drop(store);
    let _ = std::fs::remove_dir_all(&root);
}

/// The turn loop as wake-ups see it: every agent may start, and each wake turn is kept.
#[derive(Default)]
struct FakeTurns {
    started: Mutex<Vec<WakeTurn>>,
    updates: Mutex<Vec<(String, String, String)>>,
}
impl WakeTurns for FakeTurns {
    fn can_start(&self, _agent_id: &str) -> bool { true }
    fn busy(&self, _agent_id: &str) -> bool { false }
    fn on_paired_mail(&self, _agent_id: &str) -> bool { false }
    fn podcode_in_flight(&self) -> usize { self.started.lock().unwrap().len() }
    fn start_wake(&self, turn: WakeTurn) { self.started.lock().unwrap().push(turn); }
    fn start_update(&self, super_id: &str, prompt: String, entry: String) { self.updates.lock().unwrap().push((super_id.into(), prompt, entry)); }
}

/// A core whose agent Ada has two check-backs, one due; the wake-ups on `now`.
fn ada_with_checkbacks(name: &str, settings: Value, for_user: bool) -> (std::path::PathBuf, Arc<Runtime>, Arc<WakeupsService>) {
    let root = temp(name);
    let mut due = json!({ "id": "cb-due", "at": 1_799_999_000_000.0, "dueAt": 1_799_999_900_000.0, "note": "Check the exporter CI run." });
    if for_user { due["forUser"] = json!(true); }
    std::fs::write(root.join("state.json"), json!({
        "version": 1,
        "settings": settings,
        "agents": [{ "id": "a1", "name": "Ada", "role": "dev", "engine": "claude", "status": "done", "projectIds": null,
            "checkbacks": [due, { "id": "cb-later", "at": 1_799_999_000_000.0, "dueAt": 1_800_000_600_000.0, "note": "Later." }] }],
    }).to_string()).unwrap();
    let issues = Arc::new(IssuesService::default());
    let comms = Arc::new(CommsService::new(issues.clone()));
    let wakeups = Arc::new(WakeupsService::with_env(issues.clone(), comms.clone(), Env { now: Arc::new(|| 1_800_000_000_000.0), zone: Some(chrono_tz::UTC), uuid: Arc::new(|| "u1".into()) }));
    let core = Runtime::boot(&root, vec![issues, comms, wakeups.clone()]).unwrap();
    (root, core, wakeups)
}

fn checkback_ids(store: &Store) -> Vec<String> {
    store.agent("a1").and_then(|a| a.get("checkbacks")).and_then(Value::as_array).map(|c| c.iter().map(|c| js::string(c.get("id"))).collect()).unwrap_or_default()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_due_check_back_wakes_its_idle_agent_once_and_is_consumed() {
    let (root, core, wakeups) = ada_with_checkbacks("deliver", json!({}), false);
    // Before the turn loop is live, nothing starts and the check-back waits.
    wakeups.ticker().tick(&core).await;
    assert_eq!(checkback_ids(&*core.store.lock().await), ["cb-due", "cb-later"]);
    let turns = Arc::new(FakeTurns::default());
    wakeups.set_turns(turns.clone());
    wakeups.ticker().tick(&core).await;
    let started = turns.started.lock().unwrap().clone();
    assert_eq!(started.len(), 1);
    assert_eq!(started[0].agent_id, "a1");
    assert!(started[0].prompt.contains("The check-back you scheduled at 07:43: Check the exporter CI run."), "{}", started[0].prompt);
    assert_eq!(started[0].entry, "PodCode woke Ada: a check-back.");
    assert!(!started[0].for_user);
    assert_eq!(checkback_ids(&*core.store.lock().await), ["cb-later"], "consumed; the later one waits");
    wakeups.ticker().tick(&core).await;
    assert_eq!(turns.started.lock().unwrap().len(), 1, "never twice");
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test(flavor = "multi_thread")]
async fn quiet_hours_hold_podcode_s_own_wake_up_but_not_the_user_s() {
    // 08:00 UTC, inside 01:00 to 23:00.
    let quiet = json!({ "superQuietFrom": "01:00", "superQuietTo": "23:00" });
    let (root, core, wakeups) = ada_with_checkbacks("quiet", quiet.clone(), false);
    let turns = Arc::new(FakeTurns::default());
    wakeups.set_turns(turns.clone());
    wakeups.ticker().tick(&core).await;
    assert!(turns.started.lock().unwrap().is_empty(), "PodCode's own wake-up waits out quiet hours");
    assert_eq!(checkback_ids(&*core.store.lock().await), ["cb-due", "cb-later"]);
    let _ = std::fs::remove_dir_all(&root);
    let (root, core, wakeups) = ada_with_checkbacks("quiet-user", quiet, true);
    let turns = Arc::new(FakeTurns::default());
    wakeups.set_turns(turns.clone());
    wakeups.ticker().tick(&core).await;
    let started = turns.started.lock().unwrap().clone();
    assert_eq!(started.len(), 1, "the user's own is not held (ALL-D2)");
    assert!(started[0].for_user);
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_contract_clock_and_tick_are_the_core_s_in_a_contract_run_only() {
    // It moves the process's clock: never under a test that reads it across awaits (ACH-434).
    let _clock = super::TEST_CLOCK.lock().await;
    assert_eq!(super::super::router::lane_for("/__contract/tick", false), super::super::router::Lane::Typescript, "not a contract run: TypeScript's (its 404)");
    set_contract_run(true);
    assert_eq!(super::super::router::lane_for("/__contract/tick", false), super::super::router::Lane::Core);
    let root = temp("contract");
    std::fs::write(root.join("state.json"), json!({ "version": 1, "agents": [] }).to_string()).unwrap();
    let (port, _core, _issues) = door(&root).await;
    let before = now_ms();
    let (status, moved) = http(port, "POST", "/__contract/clock", Some(json!({ "advanceMs": 3_600_000 }))).await;
    assert_eq!(status, 200);
    assert!(moved["now"].as_f64().unwrap() >= before + 3_600_000.0, "{moved}");
    let (status, ticked) = http(port, "POST", "/__contract/tick", None).await;
    assert_eq!(status, 200);
    assert!(ticked["now"].as_f64().unwrap() >= moved["now"].as_f64().unwrap(), "the tick reads the moved clock");
    for bad in [json!({ "advanceMs": -1 }), json!({ "advanceMs": "soon" }), json!({})] {
        let (status, refused) = http(port, "POST", "/__contract/clock", Some(bad)).await;
        assert_eq!((status, refused["error"].as_str().unwrap()), (400, "advanceMs must be a number of milliseconds from 0 to 31536000000."));
    }
    // /__contract/idle (ACH-417): the core's debounced state.json save is on disk when it answers.
    assert_eq!(super::super::router::lane_for("/__contract/idle", false), super::super::router::Lane::Core);
    let idle_root = temp("contract-idle");
    std::fs::write(idle_root.join("state.json"), json!({ "version": 1, "agents": [] }).to_string()).unwrap();
    let (idle_port, idle_core) = door_with_turns(&idle_root).await;
    {
        let mut store = idle_core.store.lock().await;
        let mut settings = store.settings().clone();
        settings.insert("contractIdleMark".into(), json!(true));
        store.replace_settings(settings);
        store.save();
    }
    let (status, idle) = http(idle_port, "GET", "/__contract/idle", None).await;
    assert_eq!((status, idle), (200, json!({ "idle": true })));
    let written: Value = serde_json::from_str(&std::fs::read_to_string(idle_root.join("state.json")).unwrap()).unwrap();
    assert_eq!(written["settings"]["contractIdleMark"], true, "the save is on disk when idle answers, not a debounce later");
    assert!(!idle_core.store.lock().await.dirty());
    let _ = std::fs::remove_dir_all(&idle_root);
    ADVANCED_MS.store(0, Ordering::SeqCst);
    set_contract_run(false);
    assert_eq!(super::super::router::lane_for("/__contract/idle", false), super::super::router::Lane::Typescript, "not a contract run: TypeScript's (its 404)");
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test(flavor = "multi_thread")]
async fn quiet_hours_hold_the_super_agent_s_own_check_back_and_off_lets_it_go_once() {
    let root = temp("super");
    // 08:00 UTC, inside 01:00 to 23:00; wake-ups on, and the caps off (ALL-D19).
    std::fs::write(root.join("state.json"), json!({
        "version": 1,
        "settings": { "superPaused": false, "superWake": true, "superQuietFrom": "01:00", "superQuietTo": "23:00", "superMaxWakesPerHour": 0, "superDailyBudgetUsd": 0 },
        "agents": [{ "id": "s9", "name": "SuperAgent", "role": "super", "engine": "claude", "status": "done", "projectIds": null,
            "checkbacks": [{ "id": "cb-auto", "at": 1_799_999_000_000.0, "dueAt": 1_799_999_900_000.0, "note": "Automatic follow-up on the release." }] }],
    }).to_string()).unwrap();
    let issues = Arc::new(IssuesService::default());
    let comms = Arc::new(CommsService::new(issues.clone()));
    let wakeups = Arc::new(WakeupsService::with_env(issues.clone(), comms.clone(), Env { now: Arc::new(|| 1_800_000_000_000.0), zone: Some(chrono_tz::UTC), uuid: Arc::new(|| "u1".into()) }));
    let core = Runtime::boot(&root, vec![issues, comms, wakeups.clone()]).unwrap();
    // As the contract does: wake-ups on after start (boot's settings leave them off).
    let set = |pairs: Value| {
        let core = core.clone();
        async move {
            let mut store = core.store.lock().await;
            let mut settings = store.settings().clone();
            for (k, v) in pairs.as_object().unwrap() { settings.insert(k.clone(), v.clone()); }
            store.replace_settings(settings);
        }
    };
    set(json!({ "superWake": true })).await;
    let turns = Arc::new(FakeTurns::default());
    wakeups.set_turns(turns.clone());
    wakeups.ticker().tick(&core).await;
    assert!(turns.updates.lock().unwrap().is_empty(), "held in quiet hours");
    assert!(turns.started.lock().unwrap().is_empty(), "the SuperAgent's own become updates, not wake turns");
    {
        let store = core.store.lock().await;
        assert_eq!(checkback_ids_of(&store, "s9"), Vec::<String>::new(), "the check-back became an update");
        let pending: Vec<String> = store.super_pending().iter().map(|e| js::string(e.get("key"))).collect();
        assert_eq!(pending, ["checkback:cb-auto"], "it waits with the SuperAgent's updates");
    }
    // Off: equal times. The next tick lets the update go, once.
    set(json!({ "superQuietFrom": "00:00", "superQuietTo": "00:00" })).await;
    wakeups.ticker().tick(&core).await;
    let updates = turns.updates.lock().unwrap().clone();
    assert_eq!(updates.len(), 1);
    assert_eq!(updates[0].0, "s9");
    assert!(updates[0].1.contains("Your check-back, scheduled at 07:43: Automatic follow-up on the release."), "{}", updates[0].1);
    assert!(updates[0].2.starts_with("Update: "), "{}", updates[0].2);
    assert!(core.store.lock().await.super_pending().is_empty(), "sent");
    wakeups.ticker().tick(&core).await;
    assert_eq!(turns.updates.lock().unwrap().len(), 1, "never twice");
    let _ = std::fs::remove_dir_all(&root);
}

fn checkback_ids_of(store: &Store, id: &str) -> Vec<String> {
    store.agent(id).and_then(|a| a.get("checkbacks")).and_then(Value::as_array).map(|c| c.iter().map(|c| js::string(c.get("id"))).collect()).unwrap_or_default()
}

/// ACH-245. Only mail the watcher's limits hold may yield to a user's check-back.
#[tokio::test]
async fn held_autonomous_mail_yields_only_to_the_superagents_user_checkback() {
    for (role, user_mail, quiet, queued, expected) in [
        ("super", false, true, 0, 1),
        ("super", false, true, 1, 1),
        ("super", false, true, 2, 0),
        ("super", true, true, 1, 0),
        ("super", false, false, 1, 0),
        ("dev", false, true, 1, 0),
    ] {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("state.json"), json!({
            "settings":{"superQuietFrom":"01:00","superQuietTo":if quiet {"23:00"} else {"01:00"},"superWake":true},
            "agents":[{"id":"a","name":"Ada","role":role,"status":"idle","engine":"claude","projectIds":null,
                "checkbacks":[{"id":"cb","at":100,"dueAt":200,"note":"Check that ACH-244 merged.","forUser":true}]}],
            "conversations":[{"id":"c","userStarted":user_mail}],
            "messages":[{"id":"held","conversationId":"c","fromAgentId":"b","toAgentId":"a","status":"queued","text":"Report","ts":1}]
        }).to_string()).unwrap();
        let issues = Arc::new(IssuesService::default());
        let comms = Arc::new(CommsService::new(issues.clone()));
        let wakes = WakeupsService::with_env(issues.clone(), comms.clone(), Env {
            now: Arc::new(|| 1_800_000_000_000.0), zone: Some(chrono_tz::UTC), uuid: Arc::new(|| "u1".into()),
        });
        let core = Runtime::boot(dir.path(), vec![issues.clone(), comms.clone()]).unwrap();
        let mut store = core.store.lock().await;
        store.agent_mut("a").unwrap()["queued"] = json!(queued);
        let mail = comms.comms().unwrap();
        if role == "super" && !user_mail { assert_eq!(super::super::comms::autonomous_pending(&store, "a"), 1); }
        let mut host = Host { core: &core, store: &mut store, issues, comms: Some(&mail), turns: Arc::new(FakeTurns::default()),
            env: wakes.ticker().env, started: vec![], changed: vec![], update: None };
        assert_eq!(host.deliver_wakes(1), expected, "{role}, user mail {user_mail}, quiet {quiet}");
        if expected == 1 {
            assert!(host.started[0].for_user);
            assert!(host.started[0].prompt.contains("Check that ACH-244 merged."));
        }
        assert_eq!(host.store.messages()[0]["status"], "queued");
        assert_eq!(checkback_ids_of(host.store, "a").len(), 1 - expected);
    }
}

#[tokio::test]
async fn daily_spend_blocks_automatic_checkbacks_but_never_user_work() {
    for for_user in [false, true] {
        let (root, core, wakes) = ada_with_checkbacks("daily", json!({
            "superQuietFrom":"00:00","superQuietTo":"00:00","superDailyBudgetUsd":1
        }), for_user);
        let ticker = wakes.ticker();
        let at = chrono::DateTime::from_timestamp_millis((ticker.env.now)() as i64).unwrap();
        ticker.issues.issues().unwrap().store.add_autonomous_cost(1.0, &at).unwrap();
        let turns = Arc::new(FakeTurns::default());
        wakes.set_turns(turns.clone());
        ticker.tick(&core).await;
        assert_eq!(turns.started.lock().unwrap().len(), usize::from(for_user));
        if !for_user {
            assert_eq!(checkback_ids(&*core.store.lock().await), ["cb-due","cb-later"]);
            let mut store = core.store.lock().await;
            let mut settings = store.settings().clone();
            settings.insert("superDailyBudgetUsd".into(), json!(0));
            store.replace_settings(settings);
            drop(store);
            ticker.tick(&core).await;
            assert_eq!(turns.started.lock().unwrap().len(), 1);
        }
        let _ = std::fs::remove_dir_all(root);
    }
}
