//! ACH-596: with the TypeScript server retired (R14), a family's hand-back (`Err(req)`) or a
//! TypeScript-lane path falls to the core router or the front door's last answer. None may end in a
//! 503 ("core route not ported", "no TypeScript server behind podcode-core").
use super::*;
use hyper::Method;

/// Every route the TypeScript server had (tests/contract/routes.json).
fn typescript_routes() -> Vec<(Method, String)> {
    let oracle: serde_json::Value = serde_json::from_str(include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/contract/routes.json"))).unwrap();
    oracle["routes"].as_array().unwrap().iter().map(|r| (r["method"].as_str().unwrap().parse().unwrap(), r["path"].as_str().unwrap().to_string())).collect()
}

fn sample(pattern: &str) -> String {
    pattern.split('/').map(|s| if let Some(name) = s.strip_prefix(':') { format!("x{}", name.trim_end_matches('*')) } else { s.to_string() }).collect::<Vec<_>>().join("/")
}

#[test]
fn discovery_routes_the_core_router_does_not_serve() {
    let dir = tempfile::tempdir().unwrap();
    let core = runtime::Runtime::boot(dir.path(), runtime::services()).unwrap();
    let mut missing = Vec::new();
    for (method, pattern) in typescript_routes() {
        if !core.router.serves(&method, &sample(&pattern)) && router::lane_for(&sample(&pattern), false) == router::Lane::Core {
            missing.push(format!("{method} {pattern}"));
        }
    }
    eprintln!("NOT SERVED BY THE CORE ROUTER ({}):\n{}", missing.len(), missing.join("\n"));
    core.shutdown();
}
