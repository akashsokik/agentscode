//! Replays testdata/remote_edge/cases.json: TypeScript's remote listener at its edge. The same random
//! bytes and clock give the same tokens and devices; every answer the edge gives itself must match
//! (status, the headers recorded, the body), every request TypeScript let through must be forwarded,
//! and every socket refusal must be the same bytes.

use super::*;
use crate::remote_store::{Clock, Entropy};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;

fn cases() -> Value {
    serde_json::from_str(include_str!("../testdata/remote_edge/cases.json")).expect("remote_edge/cases.json")
}

/// The oracle's random bytes: call k gives (k * 31 + i) & 0xff.
fn counting_entropy() -> Entropy {
    let mut k: usize = 0;
    Box::new(move |n| {
        let bytes = (0..n).map(|i| ((k * 31 + i) & 0xff) as u8).collect();
        k += 1;
        bytes
    })
}

fn identity() -> Identity {
    Identity { machine: "oracle-host".into(), platform: "darwin".into(), server: json!({ "version": "$VERSION", "commit": null, "build": null }) }
}

fn header<'a>(request: &'a Value, name: &str) -> Option<&'a str> {
    request["headers"].as_object().and_then(|h| h.iter().find(|(k, _)| k.eq_ignore_ascii_case(name))).and_then(|(_, v)| v.as_str())
}

const HOST: &str = "100.64.0.7:4330";

#[test]
fn replays_typescripts_remote_edge() {
    let cases = cases();
    let dir = tempfile::tempdir().expect("a data folder");
    let now = Arc::new(AtomicI64::new(1_796_700_000_000));
    let clock: Clock = {
        let now = now.clone();
        Box::new(move || now.load(Ordering::SeqCst) as f64)
    };
    let mut access = RemoteAccess::new(dir.path(), clock, counting_entropy());
    access.load();
    let binding = Binding { address: "100.64.0.7".into(), port: 4330 };
    let identity = identity();

    // The oracle's setup: one paired device.
    let (code, _) = access.create_pairing();
    let PairResult::Paired { token, device } = access.redeem(Some(&json!(code)), Some(&json!("M3 laptop")), None).unwrap() else { panic!("paired") };
    assert_eq!(json!(token), cases["setup"]["token"]);
    assert_eq!(device.to_json(), cases["setup"]["device"]);

    for case in cases["requests"].as_array().expect("requests") {
        let name = case["name"].as_str().unwrap_or_default();
        let request = &case["request"];
        now.fetch_add(1000, Ordering::SeqCst);
        if let Some(setup) = case.get("setup") {
            let (fresh, expires) = access.create_pairing();
            assert_eq!(json!(fresh), setup["pairingCode"], "{name}: the fresh pairing code");
            assert_eq!(Some(expires), setup["expiresAt"].as_f64(), "{name}: when it expires");
        }
        let body = request["body"].as_str().unwrap_or_default();
        let req = EdgeRequest {
            method: request["method"].as_str().unwrap_or_default(),
            target: request["target"].as_str().unwrap_or_default(),
            host: Some(request["host"].as_str().unwrap_or(HOST)),
            origin: header(request, "Origin"),
            authorization: header(request, "Authorization"),
            content_type: header(request, "Content-Type"),
            peer: Some("127.0.0.1"),
            body: body.as_bytes(),
        };
        // Who answers goes only where the edge names it (ACH-481): every other answer must match
        // TypeScript's without it.
        let verdict = request_verdict(&mut access, &binding, needs_identity(req.method, req.target).then_some(&identity), &req).expect("no IO failure");
        if case["forward"] == json!(true) {
            assert!(matches!(verdict, Verdict::Forward(_)), "{name}: TypeScript let it through; the edge answered {verdict:?}");
            continue;
        }
        let Verdict::Answer(answer) = verdict else { panic!("{name}: the edge forwarded what TypeScript answered at its edge") };
        let want = &case["answer"];
        assert_eq!(json!(answer.status), want["status"], "{name}: status");
        let headers: Map<String, Value> = answer.headers.iter().map(|(k, v)| (k.to_string(), json!(v))).collect();
        assert_eq!(Value::Object(headers), want["headers"], "{name}: headers");
        assert_eq!(answer.body, want["body"], "{name}: body");
    }

    for case in cases["upgrades"].as_array().expect("upgrades") {
        let name = case["name"].as_str().unwrap_or_default();
        let request = &case["request"];
        now.fetch_add(1000, Ordering::SeqCst);
        let req = UpgradeRequest {
            target: request["target"].as_str().unwrap_or_default(),
            host: request["host"].as_str(),
            origin: header(request, "Origin"),
            authorization: header(request, "Authorization"),
            protocols: header(request, "Sec-WebSocket-Protocol"),
            peer: Some("127.0.0.1"),
        };
        let verdict = upgrade_verdict(&mut access, &binding, &req).expect("no IO failure");
        match (&verdict, case["answer"].as_str()) {
            (UpgradeVerdict::Forward { .. }, Some("101")) => {}
            (UpgradeVerdict::Refuse(raw), Some(want)) => assert_eq!(raw, want, "{name}: the raw refusal"),
            (got, want) => panic!("{name}: got {got:?}, TypeScript answered {want:?}"),
        }
    }
}

#[test]
fn a_bearer_is_exactly_that() {
    assert_eq!(bearer_token(Some("Bearer abc.DEF_1-2")), Some("abc.DEF_1-2"));
    for bad in ["bearer abc", "Bearer ", "Bearer a b", "Bearer abc/def", "Basic abc", " Bearer abc"] {
        assert_eq!(bearer_token(Some(bad)), None, "{bad}");
    }
    assert_eq!(bearer_token(Some(&format!("Bearer {}", "a".repeat(201)))), None, "at most 200 characters");
    assert_eq!(bearer_token(None), None);
}
