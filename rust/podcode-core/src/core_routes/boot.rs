//! Startup environment hygiene. Data-dir migration is deliberately outside R11.
use serde_json::{json, Value};
pub const SCRIPT_OVERRIDES: &[&str] = &[
    "APP",
    "PREV",
    "NEW_BUILD",
    "PORT",
    "LOCK",
    "LEGACY_LOCK",
    "TICK",
    "IDLE_CHECKS",
    "INSTALL_DIR",
    "VERSION",
    "NO_OPEN",
];
/// Every environment name to drop, in envHygiene.ts's SCRIPT_OVERRIDE_NAMES order: each override under both prefixes.
pub fn script_override_names() -> impl Iterator<Item = String> {
    SCRIPT_OVERRIDES.iter().flat_map(|suffix| ["PODCODE", "AGENTSCODE"].map(|prefix| format!("{prefix}_{suffix}")))
}
/// scrubScriptOverrides for this process, as boot.ts runs it first: main.rs calls it before anything
/// starts, so no check, git run or server the core starts inherits the restart and install scripts'
/// path overrides (ACH-N8, ACH-310). The names removed.
pub fn scrub_process_env() -> Vec<String> {
    let removed: Vec<String> = script_override_names().filter(|name| std::env::var_os(name).is_some()).collect();
    for name in &removed {
        std::env::remove_var(name);
    }
    removed
}
pub fn scrub_script_overrides(env: &mut serde_json::Map<String, Value>) -> Vec<String> {
    let mut removed = Vec::new();
    for suffix in SCRIPT_OVERRIDES {
        for prefix in ["PODCODE", "AGENTSCODE"] {
            let key = format!("{prefix}_{suffix}");
            if env.remove(&key).is_some() {
                removed.push(key);
            }
        }
    }
    removed
}
pub fn without_script_overrides(env: &Value) -> Value {
    let mut out = env.as_object().cloned().unwrap_or_default();
    scrub_script_overrides(&mut out);
    Value::Object(out)
}
/// The restart verifier's health response. Queue accounting and renderer state remain host-owned.
pub fn health(
    agents: &[Value],
    asking_user: usize,
    queued: usize,
    held: usize,
    window: bool,
    renderer_error: Value,
) -> Value {
    json!({"ok":true,"busyAgents":agents.iter().filter(|a|matches!(a["status"].as_str(),Some("working"|"waiting"))).count(),"askingUser":asking_user,"queued":queued,"held":held,"window":window,"rendererError":renderer_error})
}
