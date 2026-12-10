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
