//! Replays testdata/remote_admin/cases.json's admin steps: Settings > Remote access as TypeScript's
//! own Express app answers it (server/remoteControl.ts registerRemoteAdminRoutes), with the same
//! stand-in listener, interfaces, Local Network probe, random bytes and clock. Every answer must match
//! (status, Cache-Control, Content-Type, Content-Length, body), and so must what was bound and closed,
//! when a retry was due, and what each start, stop and retry left.

use super::*;
use crate::remote_local_network::tests::stand_in;
use crate::remote_store::{Clock, Entropy};
use std::collections::VecDeque;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};

fn cases() -> Value {
    serde_json::from_str(include_str!("../testdata/remote_admin/cases.json")).expect("remote_admin/cases.json")
}

fn counting_entropy() -> Entropy {
    let mut k: usize = 0;
    Box::new(move |n| {
        let bytes = (0..n).map(|i| ((k * 31 + i) & 0xff) as u8).collect();
        k += 1;
        bytes
    })
}

/// The oracle's listener: what it bound and closed, and the next listen's failure.
#[derive(Default)]
struct StandIn {
    events: Vec<String>,
    fail_next: Option<String>,
}

impl Listener for StandIn {
    fn listen(&mut self, binding: &Binding) -> Result<(), ListenFailure> {
        let host = host_for(&binding.address, binding.port);
        if let Some(code) = self.fail_next.take() {
            self.events.push(format!("listen {host} failed {code}"));
            return Err(match code.as_str() {
                "EADDRINUSE" => ListenFailure::InUse,
                "EADDRNOTAVAIL" => ListenFailure::NotAvailable,
                other => ListenFailure::Other(format!("listen {other}")),
            });
        }
        self.events.push(format!("listen {host}"));
        Ok(())
    }
    fn close(&mut self, binding: &Binding) {
        self.events.push(format!("close {}", host_for(&binding.address, binding.port)));
    }
}

fn interfaces(set: &Value) -> Vec<(String, Vec<(String, bool)>)> {
    set.as_array()
        .unwrap()
        .iter()
        .map(|nic| (nic[0].as_str().unwrap().to_string(), nic[1].as_array().unwrap().iter().map(|a| (a[0].as_str().unwrap().to_string(), a[1].as_bool().unwrap())).collect()))
        .collect()
}

/// The answer as the oracle records it: status, the kept headers, the body (JSON, or "" when empty).
fn recorded(answer: &AdminAnswer, head: bool) -> Value {
    let text = answer.body.as_ref().map(|b| b.to_string());
    let mut headers = serde_json::Map::new();
    if answer.no_store {
        headers.insert("cache-control".into(), json!("no-store"));
    }
    if let Some(text) = &text {
        headers.insert("content-type".into(), json!("application/json; charset=utf-8"));
        headers.insert("content-length".into(), json!(text.len().to_string()));
    }
    let body = match (&answer.body, head) {
        (Some(body), false) => body.clone(),
        _ => json!(""),
    };
    json!({ "status": answer.status, "headers": headers, "body": body })
}

/// The body as Express hands it to the route: JSON only for a JSON content type, else none.
fn parsed_body(request: &Value) -> Option<Value> {
    let json_type = request["contentType"].as_str().is_some_and(|t| t.split(';').next().unwrap().trim().eq_ignore_ascii_case("application/json"));
    let text = request["body"].as_str().unwrap_or("");
    (json_type && !text.trim().is_empty()).then(|| serde_json::from_str(text).expect("the oracle sends good JSON"))
}

#[tokio::test]
async fn replays_typescripts_remote_admin_routes() {
    let cases = cases();
    let admin = &cases["admin"];
    let dir = tempfile::tempdir().expect("a data folder");
    let now = Arc::new(AtomicI64::new(1_796_800_000_000));
    let clock: Clock = {
        let now = now.clone();
        Box::new(move || now.load(Ordering::SeqCst) as f64)
    };
    let mut access = RemoteAccess::new(dir.path(), clock, counting_entropy());
    access.load();
    let probe_now = Arc::new(AtomicI64::new(1_800_000_000_000));
    let probes = Arc::new(Mutex::new(Vec::new()));
    let probe_queue = Arc::new(Mutex::new(VecDeque::new()));
    let check = stand_in("darwin", "25.6.0", json!("192.168.1.1"), probe_queue.clone(), probes.clone(), probe_now.clone());
    let mut listener = StandIn::default();
    let mut control = RemoteControl::new();
    let mut nics = interfaces(&admin["nics"]["tailnet"]);

    for (i, entry) in admin["steps"].as_array().unwrap().iter().enumerate() {
        let step = &entry["step"];
        let at = format!("step {i}: {step}");
        let mut env = Env { access: &mut access, interfaces: &nics, listener: &mut listener };
        if let Some(name) = step["nics"].as_str() {
            nics = interfaces(&admin["nics"][name]);
        } else if let Some(code) = step["failNext"].as_str() {
            listener.fail_next = Some(code.into());
        } else if let Some(ms) = step["tick"].as_i64() {
            now.fetch_add(ms, Ordering::SeqCst);
        } else if let Some(ms) = step["probeTick"].as_i64() {
            probe_now.fetch_add(ms, Ordering::SeqCst);
        } else if !step["probe"].is_null() {
            probe_queue.lock().unwrap().push_back(step["probe"].clone());
        } else if step["retry"] == json!(true) {
            assert_eq!(json!(control.retry_pending()), entry["pending"], "{at}: a retry due");
            control.fire_retry(&mut env).unwrap();
            assert_eq!(control.status(env.access, env.interfaces), entry["status"], "{at}");
        } else if step["start"] == json!(true) {
            assert_eq!(control.start(&mut env).unwrap(), entry["status"], "{at}");
        } else if step["stop"] == json!(true) {
            control.stop(&mut env);
            assert_eq!(control.status(env.access, env.interfaces), entry["status"], "{at}");
        } else if let Some(name) = step["pair"].as_str() {
            let (code, _) = env.access.create_pairing();
            let paired = env.access.redeem(Some(&json!(code)), Some(&json!(name)), Some("100.64.0.9")).unwrap();
            assert_eq!(paired.to_json(), entry["paired"], "{at}");
        } else if step["revokeFirst"] == json!(true) {
            let id = env.access.devices()[0].id.clone();
            let route = admin_route("DELETE", &format!("/api/remote/devices/{id}")).expect("ours");
            let answer = answer(&mut control, &route, None, &mut env).unwrap();
            assert_eq!(recorded(&answer, false), entry["answer"], "{at}");
        } else {
            let request = &step["request"];
            let method = request["method"].as_str().unwrap();
            let target = request["target"].as_str().unwrap();
            let (path, query) = target.split_once('?').map(|(p, q)| (p, Some(q))).unwrap_or((target, None));
            let route = admin_route(method, path).unwrap_or_else(|| panic!("{at}: the family owns it"));
            let answer = match answer(&mut control, &route, parsed_body(request).as_ref(), &mut env) {
                Some(answer) => answer,
                None => AdminAnswer { status: 200, no_store: false, body: Some(check.check(fresh_query(query)).await.to_json()) },
            };
            assert_eq!(recorded(&answer, method == "HEAD"), entry["answer"], "{at}");
        }
        let mut events = std::mem::take(&mut listener.events);
        events.extend(probes.lock().unwrap().drain(..).map(|p| format!("probe {}:{}", p["host"].as_str().unwrap(), p["port"])));
        assert_eq!(json!(events), entry["events"], "{at}: what was bound, closed and probed");
        assert_eq!(json!(control.retry_pending()), entry["retryPending"], "{at}: a retry due after it");
    }
}

#[test]
fn routes_are_the_local_apps_and_nothing_else() {
    assert_eq!(admin_route("GET", "/api/remote"), Some(AdminRoute::Status));
    assert_eq!(admin_route("HEAD", "/api/remote/"), Some(AdminRoute::Status));
    assert_eq!(admin_route("PATCH", "/api/remote/"), Some(AdminRoute::Update));
    assert_eq!(admin_route("DELETE", "/api/remote/devices/dev_0011223344556677"), Some(AdminRoute::Revoke("dev_0011223344556677".into())));
    assert_eq!(admin_route("DELETE", "/api/remote/devices/a%20b/"), Some(AdminRoute::Revoke("a b".into())));
    for (method, path) in [
        ("GET", "/API/remote"),
        ("GET", "/api/remote//"),
        ("POST", "/api/remote"),
        ("GET", "/api/remote/pairing"),
        ("HEAD", "/api/remote/pairing"),
        ("DELETE", "/api/remote/devices"),
        ("DELETE", "/api/remote/devices/"),
        ("DELETE", "/api/remote/devices/a/b"),
        ("DELETE", "/api/remote/devices/%E0%A4%A"),
        ("GET", "/api/remote/pair"),
        ("GET", "/api/remote/hello"),
        ("POST", "/api/remote/prove"),
        ("GET", "/api/remote/xyz"),
        ("GET", "/api/remotes"),
    ] {
        assert_eq!(admin_route(method, path), None, "{method} {path}");
    }
}

#[test]
fn fresh_means_exactly_one_fresh_equal_to_one() {
    assert!(fresh_query(Some("fresh=1")));
    assert!(fresh_query(Some("x=2&fresh=1")));
    assert!(fresh_query(Some("fresh=%31")));
    for query in [None, Some(""), Some("fresh=true"), Some("fresh=0"), Some("fresh"), Some("fresh=1&fresh=1"), Some("Fresh=1")] {
        assert!(!fresh_query(query), "{query:?}");
    }
}
