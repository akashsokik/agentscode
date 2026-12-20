//! Replays testdata/restart_arming/cases.json (ACH-430): take_action restart and the restart entry's
//! passes as manager.ts runs them. The same home (two projects, Bo and the SuperAgent, in a turn of the
//! user's), the same settings, and a stand-in slot whose switch, paths, start and state file are what
//! each step sets. Each step's answer, the starts asked for, the restart entries of the Decisions log,
//! the updates waiting for the SuperAgent and the asks used must be TypeScript's; ids, random on both
//! sides, as the oracle labels them (an entry by its slot run, an ask by its place).

use super::*;
#[cfg(unix)] // the restart slot's replays run on Unix only (ACH-601)
use crate::core_runtime::comms::CommsService;
use std::sync::atomic::{AtomicBool, Ordering};

#[test]
fn source_discovery_survives_ts_retirement_and_preserves_legacy_checkouts() {
    let root = tempfile::tempdir().unwrap();
    let dir = root.path();
    assert!(!is_source_repo(dir));
    std::fs::create_dir_all(dir.join("scripts")).unwrap();
    std::fs::write(dir.join("scripts/restart-desktop.sh"), "fixture").unwrap();
    assert!(!is_source_repo(dir), "a similarly named script is not enough");
    std::fs::create_dir_all(dir.join("rust/podcode-core")).unwrap();
    std::fs::write(dir.join("rust/podcode-core/Cargo.toml"), "native marker").unwrap();
    assert!(is_source_repo(dir), "native checkout without any server directory");
    std::fs::remove_file(dir.join("rust/podcode-core/Cargo.toml")).unwrap();
    std::fs::create_dir_all(dir.join("server")).unwrap();
    std::fs::write(dir.join("server/restartSlot.ts"), "legacy marker").unwrap();
    assert!(is_source_repo(dir), "explicit source rollback until slice J");
    std::fs::remove_file(dir.join("scripts/restart-desktop.sh")).unwrap();
    assert!(!is_source_repo(dir));
}

fn cases() -> Value {
    serde_json::from_str(include_str!("../../testdata/restart_arming/cases.json")).expect("restart_arming/cases.json")
}

fn unmask(value: &Value, root: &str) -> Value {
    serde_json::from_str(&value.to_string().replace("$ROOT", root)).unwrap()
}

fn mask(value: &Value, root: &str) -> Value {
    serde_json::from_str(&value.to_string().replace(root, "$ROOT")).unwrap()
}

/// The stand-in slot: the switch, the paths, the start's answer and the state file, as each step sets.
#[derive(Default)]
struct Stand {
    on: AtomicBool,
    paths: Mutex<(String, Option<String>)>,
    start: Mutex<Value>,
    state: Mutex<Option<Value>>,
    read_error: Mutex<Option<String>>,
    starts: Mutex<Vec<Value>>,
}

impl Slot for Arc<Stand> {
    fn on(&self) -> bool { self.on.load(Ordering::SeqCst) }
    fn paths(&self) -> (String, Option<String>) { self.paths.lock().unwrap().clone() }
    fn start(&self, options: &Value) -> Result<Value, String> {
        self.starts.lock().unwrap().push(options.clone());
        let answer = self.start.lock().unwrap().clone();
        if let Some(thrown) = answer.get("throw").and_then(Value::as_str) {
            return Err(thrown.into());
        }
        let state = answer["state"].clone();
        *self.state.lock().unwrap() = Some(state.clone());
        Ok(state)
    }
    fn read(&self, _options: &Value) -> Result<Option<Value>, String> {
        if let Some(e) = self.read_error.lock().unwrap().clone() {
            return Err(e);
        }
        Ok(self.state.lock().unwrap().clone().filter(|s| !s.is_null()))
    }
}

// Unix only (ACH-601): the restart slot runs on macOS only; its golden is POSIX paths.
#[cfg(unix)]
#[test]
fn take_action_restart_and_its_entry_are_typescripts() {
    let cases = cases();
    let scratch = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(scratch.path()).unwrap();
    let root_text = root.to_string_lossy().into_owned();
    let (data, own, other) = (root.join(".podcode"), root.join("podcode"), root.join("other"));
    for dir in [&data, &own, &other] {
        std::fs::create_dir_all(dir).unwrap();
    }
    let agent = |id: &str, name: &str, role: &str, projects: Value| json!({ "id": id, "name": name, "role": role, "engine": "claude", "projectIds": projects, "status": "idle", "autonomy": "full", "instructions": "", "avatar": { "shape": "dome", "color": "rose", "eyes": "tall" } });
    // The SuperAgent's task is the user's, as the oracle's send made it.
    let mut sup = agent("s9", "SuperAgent", "super", Value::Null);
    sup["currentTask"] = json!({ "summary": "Task for s9", "source": "user" });
    std::fs::write(data.join("state.json"), json!({
        "agents": [agent("b2", "Bo", "dev", json!(["p1"])), sup],
        "projects": [{ "id": "p1", "name": "PodCode", "path": own, "code": "ACH" }, { "id": "p2", "name": "Other", "path": other, "code": "OTH" }],
        "messages": [], "conversations": [],
    }).to_string()).unwrap();
    let now = cases["now"].as_f64().unwrap();
    let issues = Arc::new(IssuesService::default());
    let comms = Arc::new(CommsService::new(issues.clone()));
    let wake_env = super::super::wakeups::Env { now: Arc::new(move || now), ..Default::default() };
    let wakeups = Arc::new(WakeupsService::with_env(issues.clone(), comms.clone(), wake_env));
    let core = Runtime::boot(&data, vec![issues.clone(), comms.clone(), wakeups.clone()]).unwrap();
    core.set_public_port(4320);
    let desk = SuperDesk::new(issues.issues().unwrap(), comms.comms().unwrap(), Arc::new(move || now));
    desk.attach(&core);
    let stand = Arc::new(Stand::default());
    *stand.paths.lock().unwrap() = (root.join("Applications/PodCode.app").to_string_lossy().into(), Some(root.join("node/bin/node").to_string_lossy().into()));
    let restart = RestartDesk::new(issues.clone(), wakeups.clone(), Arc::new(stand.clone()), false);
    restart.set_core(&core);
    desk.set_restart(restart.clone());
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    rt.block_on(async {
        {
            let mut store = core.store.lock().await;
            let mut settings = store.settings().clone();
            for (k, v) in [("superPaused", json!(true)), ("superAutonomy", json!("full")), ("superQuietFrom", json!("00:00")), ("superQuietTo", json!("00:00"))] {
                settings.insert(k.into(), v);
            }
            store.replace_settings(settings);
        }
        let caller = core.store.lock().await.agent("s9").cloned().unwrap();
        let store = issues.issues().unwrap();
        for step in cases["steps"].as_array().unwrap() {
            let name = step["name"].as_str().unwrap();
            let set = unmask(&step["set"], &root_text);
            if let Some(start) = set.get("start") {
                *stand.start.lock().unwrap() = start.clone();
            }
            if let Some(state) = set.get("state") {
                *stand.state.lock().unwrap() = Some(state.clone());
            }
            if let Some(error) = set.get("readError") {
                *stand.read_error.lock().unwrap() = error.as_str().map(String::from);
            }
            if let Some(paths) = set.get("paths") {
                *stand.paths.lock().unwrap() = (js::string(paths.get("appPath")), paths.get("runtime").and_then(Value::as_str).map(String::from));
            }
            if let Some(on) = set.get("switchOn") {
                stand.on.store(on == &json!(true), Ordering::SeqCst);
            }
            if let Some(files) = set.get("files").and_then(Value::as_object) {
                for (file, text) in files {
                    std::fs::create_dir_all(own.join(file).parent().unwrap()).unwrap();
                    std::fs::write(own.join(file), text.as_str().unwrap()).unwrap();
                }
            }
            if let Some(level) = set.get("autonomy") {
                let mut store = core.store.lock().await;
                let mut settings = store.settings().clone();
                settings.insert("superAutonomy".into(), level.clone());
                store.replace_settings(settings);
            }
            let before = stand.starts.lock().unwrap().len();
            let mut input = unmask(&step["input"], &root_text);
            let result = match step["act"].as_str().unwrap() {
                "sync" => {
                    restart.sync(&core).await;
                    Value::Null
                }
                _ if input.is_null() => Value::Null,
                _ => {
                    // An asked step: ask_user for this restart, then the user's Yes, then take_action with its id.
                    if input.get("approved_ask_id").is_some() {
                        let ask = json!({ "question": "Restart PodCode now?", "options": ["Yes", "No"], "for_action": { "kind": "restart", "target": "Bo", "task": input["task"] } });
                        let asked = desk.call(&core, &caller, "ask_user", ask.as_object().unwrap()).await.unwrap();
                        let id = js::string(asked["asked"].get("id"));
                        store.store.answer(&id, asked["asked"]["options"][0].as_str(), now).unwrap();
                        input["approved_ask_id"] = json!(id);
                    }
                    // The oracle leaves out what it gave as undefined (no project: none named).
                    match desk.call(&core, &caller, "take_action", input.as_object().unwrap()).await {
                        Ok(ok) => json!({ "ok": ok }),
                        Err(e) => json!({ "status": e.status, "error": e.message }),
                    }
                }
            };
            let view = store.store.view(None).unwrap();
            let entries: Vec<Value> = view["log"].as_array().unwrap().iter().filter(|a| a.get("restartSlot").is_some()).cloned().collect();
            let asks: Vec<Value> = view["asks"].as_array().unwrap().iter().filter(|a| a.get("forAction").is_some_and(|f| js::is(f, "kind", "restart"))).cloned().collect();
            let record = json!({
                "result": result,
                "starts": stand.starts.lock().unwrap()[before..].to_vec(),
                "entries": entries,
                "pending": core.store.lock().await.super_pending().to_vec(),
                "asks": asks.iter().map(|a| json!({ "id": a["id"], "answer": a.get("answer").cloned().unwrap_or(Value::Null), "consumedAt": a.get("consumedAt").cloned().unwrap_or(Value::Null), "consumedBy": a.get("consumedBy").cloned().unwrap_or(Value::Null) })).collect::<Vec<_>>(),
            });
            let mut text = mask(&record, &root_text).to_string();
            for e in &entries {
                text = text.replace(&e["id"].to_string(), &json!(format!("entry:{}", js::string(e["restartSlot"].get("id")))).to_string());
            }
            for (i, a) in asks.iter().enumerate() {
                text = text.replace(&a["id"].to_string(), &json!(format!("ask:{}", i + 1)).to_string());
            }
            let got: Value = serde_json::from_str(&text).unwrap();
            for key in ["result", "starts", "entries", "pending", "asks"] {
                assert_eq!(got[key], step[key], "{name}: {key}");
            }
        }
    });
}

// Unix only (ACH-601): a restart arms only where the slot runs, macOS; its POSIX paths are not absolute on Windows.
#[cfg(unix)]
#[test]
fn only_the_app_or_a_contract_runs_own_paths_arm_a_restart() {
    let scratch = r#"{"appPath":"/tmp/run/Applications/PodCode.app","runtime":"/tmp/run/node/bin/node"}"#;
    assert_eq!(mode_of(false, None, true), Mode::App, "the desktop app started it");
    assert_eq!(mode_of(false, None, false), Mode::Off, "a server the app did not start");
    assert_eq!(mode_of(false, Some(scratch), false), Mode::Off, "outside a contract run the override is never read");
    assert_eq!(mode_of(false, Some(scratch), true), Mode::App, "nor beside the app");
    assert_eq!(mode_of(true, Some(scratch), false), Mode::Contract { app_path: "/tmp/run/Applications/PodCode.app".into(), runtime: Some("/tmp/run/node/bin/node".into()) });
    assert_eq!(mode_of(true, None, true), Mode::Off, "a contract run without its own paths never falls back to the installed app");
    assert_eq!(mode_of(true, Some(r#"{"appPath":"relative/PodCode.app"}"#), false), Mode::Off);
    assert_eq!(mode_of(true, Some("not json"), false), Mode::Off);
    assert_eq!(mode_of(true, Some(r#"{"appPath":"/tmp/run/PodCode.app"}"#), false), Mode::Contract { app_path: "/tmp/run/PodCode.app".into(), runtime: None }, "no Node: refused later, as TypeScript's paths do");
}

#[test]
fn a_report_names_each_check_that_did_not_pass() {
    let link = json!({ "checks": [{ "name": "build", "status": "failed", "detail": "exit 1" }, { "name": "idle", "status": "passed", "detail": "" }, { "name": "window_before", "status": "pending", "detail": "" }, { "name": "custom", "status": "skipped", "detail": "" }] });
    assert_eq!(restart_report("Restart failed.", &link), "Restart failed. Checks not passed: build: failed (exit 1); signed-in window: pending; custom: skipped.");
    assert_eq!(restart_report("Verified.", &json!({ "checks": [{ "name": "build", "status": "passed", "detail": "ok" }] })), "Verified.");
}
