//! Replays testdata/remote_admin/cases.json's Local Network parts: server/localNetwork.ts' outcome
//! rules, its route-table parse, and its check (the cache, one probe at a time) with the same stand-in
//! gateway, connect and clock. The real network is never touched (ALL-D20).

use super::*;
use std::collections::VecDeque;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;

fn cases() -> Value {
    serde_json::from_str(include_str!("../testdata/remote_admin/cases.json")).expect("remote_admin/cases.json")
}

pub(crate) fn outcome(value: &Value) -> ProbeOutcome {
    match value["kind"].as_str() {
        Some("connected") => ProbeOutcome::Connected,
        Some("timeout") => ProbeOutcome::Timeout,
        _ => ProbeOutcome::Error(value["code"].as_str().unwrap_or_default().to_string()),
    }
}

#[test]
fn outcomes_read_as_typescript_reads_them() {
    let cases = cases();
    assert_eq!(cases["probe"], json!({ "port": PROBE_PORT, "timeoutMs": PROBE_TIMEOUT_MS }));
    for case in cases["outcomes"].as_array().unwrap() {
        let (state, reason) = state_for_outcome(&outcome(&case["outcome"]));
        assert_eq!(json!({ "state": state, "reason": reason }), case["answer"], "{}", case["outcome"]);
    }
}

#[test]
fn the_route_table_parses_as_typescript_parses_it() {
    for case in cases()["gateways"].as_array().unwrap() {
        let output = case["output"].as_str().unwrap();
        assert_eq!(json!(parse_default_gateway(output)), case["gateway"], "{output:?}");
    }
}

/// A check with the oracle's stand-ins; the probes it made go to `probes`.
pub(crate) fn stand_in(platform: &str, release: &str, gateway: Value, results: Arc<Mutex<VecDeque<Value>>>, probes: Arc<Mutex<Vec<Value>>>, now: Arc<AtomicI64>) -> LocalNetworkCheck {
    LocalNetworkCheck::new(Options {
        platform: platform.into(),
        release: release.into(),
        gateway: Box::new(move || {
            let gateway = gateway.clone();
            Box::pin(async move {
                tokio::task::yield_now().await;
                if gateway == json!("throw") { Err("route failed".into()) } else { Ok(gateway.as_str().map(String::from)) }
            })
        }),
        connect: Box::new(move |host, port, timeout_ms| {
            probes.lock().unwrap().push(json!({ "host": host, "port": port, "timeoutMs": timeout_ms }));
            let next = results.lock().unwrap().pop_front().unwrap_or(json!({ "kind": "connected" }));
            Box::pin(async move {
                tokio::task::yield_now().await;
                if next == json!("throw") { Err("socket failed".into()) } else { Ok(outcome(&next)) }
            })
        }),
        now: Box::new(move || now.load(Ordering::SeqCst) as f64),
    })
}

#[tokio::test]
async fn the_check_keeps_and_shares_its_answers_as_typescript_does() {
    for scenario in cases()["localNetwork"].as_array().unwrap() {
        let name = scenario["name"].as_str().unwrap();
        let now = Arc::new(AtomicI64::new(1_800_000_000_000));
        let probes = Arc::new(Mutex::new(Vec::new()));
        let results = Arc::new(Mutex::new(scenario["results"].as_array().unwrap().iter().cloned().collect::<VecDeque<_>>()));
        let check = stand_in(scenario["platform"].as_str().unwrap(), scenario["release"].as_str().unwrap(), scenario["gateway"].clone(), results, probes.clone(), now.clone());
        for entry in scenario["steps"].as_array().unwrap() {
            let step = &entry["step"];
            if let Some(ms) = step["tick"].as_i64() {
                now.fetch_add(ms, Ordering::SeqCst);
                continue;
            }
            if let Some(together) = step["together"].as_array() {
                let answers = futures_util::future::join_all(together.iter().map(|fresh| check.check(fresh.as_bool().unwrap()))).await;
                assert_eq!(Value::Array(answers.iter().map(LocalNetworkStatus::to_json).collect()), entry["answers"], "{name}: {step}");
            } else {
                let answer = check.check(step["fresh"].as_bool().unwrap()).await;
                assert_eq!(answer.to_json(), entry["answer"], "{name}: {step}");
            }
            assert_eq!(Value::Array(std::mem::take(&mut *probes.lock().unwrap())), entry["probes"], "{name}: {step}: the probes made");
        }
    }
}

#[test]
fn a_release_reads_as_parse_int_reads_it() {
    assert_eq!(js_parse_int("25.6.0"), Some(25));
    assert_eq!(js_parse_int(" 24"), Some(24));
    assert_eq!(js_parse_int("abc"), None);
    assert_eq!(js_parse_int(""), None);
    assert_eq!(js_parse_int("-3x"), Some(-3));
}

#[test]
fn the_platform_is_named_as_node_names_it() {
    let name = node_platform();
    assert!(["darwin", "linux", "win32", "freebsd", "openbsd"].contains(&name) || !name.is_empty());
    #[cfg(target_os = "macos")]
    assert_eq!(name, "darwin");
    #[cfg(target_os = "windows")]
    assert_eq!(name, "win32");
}
