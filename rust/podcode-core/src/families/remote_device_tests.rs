//! The device app's parts that need no running core (ACH-420); the contract (tests/contract/remote.test.ts)
//! runs the rest under core=rust, against TypeScript's listener app under core=ts.

use super::*;
use crate::core_runtime::router::{is_core_only, lane_for, Lane};
use podcode_core::remote_routes::{REMOTE_OWN_ROUTES, REMOTE_ROUTES};

#[test]
fn every_route_a_device_reaches_is_the_cores_never_typescripts() {
    for key in REMOTE_ROUTES {
        let path = key.split_once(' ').unwrap().1;
        assert_eq!(lane_for(path, false), Lane::Core, "{key}: a device's route in the core's lane");
        assert!(!is_core_only(path), "{key}: no core-only path");
    }
    // The listener's own routes are TypeScript's lane on the front door, so they are answered here.
    for key in REMOTE_OWN_ROUTES {
        let path = key.split_once(' ').unwrap().1;
        assert_eq!(lane_for(path, false), Lane::Typescript, "{key}");
    }
}

#[test]
fn the_field_lists_and_limits_match_the_recorded_protocol() {
    let reference: Value = serde_json::from_str(include_str!("../../protocols/reference.json")).unwrap();
    let remote = &reference["remote"];
    assert_eq!(json!(CREATE_FIELDS), remote["create"]);
    assert_eq!(json!(AGENT_FIELDS), remote["agent"]);
    assert_eq!(json!(SUPER_FIELDS), remote["super"]);
    assert_eq!(json!(PROJECT_PATCH_FIELDS), remote["projectPatch"]);
    assert_eq!(json!(PROJECT_FIELDS), remote["project"]);
    assert_eq!(json!(SUPER_LOCAL), remote["superLocal"]);
    assert_eq!(NEW_CONVERSATIONS_MAX, remote["newConversationsMax"].as_u64().unwrap() as usize);
    assert_eq!(NEW_CONVERSATIONS_WINDOW_MS, remote["newConversationsWindowMs"].as_f64().unwrap());
}

#[test]
fn a_device_names_no_caller_and_its_token_goes_no_further() {
    let mut from = HeaderMap::new();
    for (name, value) in [
        ("authorization", "Bearer device-token"),
        ("cookie", "s=1"),
        ("origin", "http://100.64.0.1:7000"),
        ("host", "100.64.0.1:7000"),
        ("x-podcode-user", "made up"),
        ("x-podcode-device", "dev_ffffffffffffffff"),
        ("x-podcode-run-key", "k"),
        ("x-podcode-machines-local", "0"),
        ("x-forwarded-for", "10.0.0.9"),
        ("if-none-match", "W/\"1\""),
        ("if-modified-since", "Thu, 01 Jan 2026 00:00:00 GMT"),
        ("content-type", "application/json"),
        ("content-length", "2"),
        ("accept", "application/json"),
        ("x-file-name", "a.png"),
    ] {
        from.append(name, HeaderValue::from_static(value));
    }
    let headers = caller_headers(&from, 4321, "the-user-key", "dev_0011223344556677").unwrap();
    let mut names: Vec<&str> = headers.keys().map(|n| n.as_str()).collect();
    names.sort();
    assert_eq!(names, ["accept", "content-length", "content-type", "host", "x-file-name", "x-podcode-device", "x-podcode-machines-local", "x-podcode-user"]);
    assert_eq!(headers.get_all("x-podcode-machines-local").iter().collect::<Vec<_>>(), ["1"], "this machine's own, never a paired one's: ours, not the device's");
    assert_eq!(headers["host"], "127.0.0.1:4321");
    assert_eq!(headers["x-podcode-user"], "the-user-key");
    assert_eq!(headers["x-podcode-device"], "dev_0011223344556677");
    assert!(caller_headers(&from, 1, "bad\nkey", "dev_0011223344556677").is_err(), "a key a header cannot carry sends nothing");
}

#[test]
fn every_answer_is_never_stored_and_has_no_etag() {
    let mut response = full(StatusCode::OK, "application/json", "{}");
    response.headers_mut().insert(header::ETAG, HeaderValue::from_static("W/\"2-x\""));
    response.headers_mut().insert(header::LAST_MODIFIED, HeaderValue::from_static("Thu, 01 Jan 2026 00:00:00 GMT"));
    let response = device_answer(response);
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    assert!(response.headers().get(header::ETAG).is_none());
    assert!(response.headers().get(header::LAST_MODIFIED).is_none());
}

#[test]
fn keys_come_in_javascripts_order_and_extra_ones_are_named_five_at_most() {
    let body: Value = serde_json::from_str(r#"{"name":"a","b":1,"10":1,"2":1,"01":1,"4294967295":1,"__proto__":{}}"#).unwrap();
    assert_eq!(js_keys(&body).unwrap(), ["2", "10", "name", "b", "01", "4294967295", "__proto__"]);
    assert_eq!(js_keys(&json!([1])), None, "an array is not an object");
    assert_eq!(extra_keys(&body, &["name"]).unwrap(), ["2", "10", "b", "01", "4294967295", "__proto__"]);
    assert_eq!(not_allowed(&extra_keys(&body, &["name"]).unwrap()), "Not accepted from a paired machine: 2, 10, b, 01, 4294967295.");
    assert_eq!(extra_keys(&json!("text"), &CREATE_FIELDS), None);
}

#[test]
fn a_query_key_is_absent_one_string_or_several() {
    assert_eq!(query_value(None, "path"), Query::Absent);
    assert_eq!(query_value(Some("x=1"), "path"), Query::Absent);
    assert_eq!(query_value(Some("path=%2FUsers%2Fme+x"), "path"), Query::One("/Users/me x".into()));
    assert_eq!(query_value(Some("path="), "path"), Query::One(String::new()));
    assert_eq!(query_value(Some("path=a&path=b"), "path"), Query::Many);
    assert_eq!(query_value(Some(&format!("{}path=a", "&".repeat(1000))), "path"), Query::Absent, "past 1000 pairs, empty ones counted");
    assert_eq!(encode("dev_0011223344556677"), "dev_0011223344556677");
    assert_eq!(encode("a b/é"), "a%20b%2F%C3%A9");
}

#[test]
fn the_archive_leaves_the_superagent_on_this_mac() {
    let archive = json!([{ "id": "a", "role": "dev" }, { "id": "s", "role": "super" }]);
    assert_eq!(without_super(archive), json!([{ "id": "a", "role": "dev" }]));
    assert_eq!(without_super(json!({ "error": "x" })), json!({ "error": "x" }));
}

fn event(value: Value) -> ServerEvent {
    ServerEvent::parse(value).unwrap()
}

#[test]
fn the_superagents_memory_dreams_and_soul_never_reach_a_device_and_unknown_agents_count_as_it() {
    let view = device_view("dev_0011223344556677".into(), HashSet::from(["a1".to_string()]));
    let memory = |agent: &str| event(json!({ "type": "memory", "agentId": agent, "entries": [] }));
    assert!(view(&memory("a1")).is_some(), "a known agent's memory goes out");
    assert!(view(&memory("s1")).is_none(), "the SuperAgent's never does");
    assert!(view(&memory("new")).is_none(), "nor one the view does not know yet: it fails closed");
    // Learned from the events it sees.
    assert!(view(&event(json!({ "type": "agent", "agent": { "id": "new", "role": "dev" } }))).is_some());
    assert!(view(&memory("new")).is_some());
    assert!(view(&event(json!({ "type": "agent", "agent": { "id": "new", "role": "super" } }))).is_some());
    assert!(view(&event(json!({ "type": "dream", "agentId": "new", "dream": {} }))).is_none(), "made the SuperAgent: its dreams stay");
    assert!(view(&event(json!({ "type": "agentRemoved", "id": "a1" }))).is_some());
    assert!(view(&event(json!({ "type": "soulProposal", "agentId": "a1", "proposal": {} }))).is_none(), "removed: unknown again");
    view(&event(json!({ "type": "snapshot", "data": { "agents": [{ "id": "a2", "role": "dev" }, { "id": "s1", "role": "super" }] } })));
    assert!(view(&memory("a2")).is_some(), "a snapshot resets what it knows");
    assert!(view(&memory("s1")).is_none());
    // Other events go through remoteEvent as TypeScript's do.
    assert_eq!(view(&event(json!({ "type": "refs" }))), remote_routes::remote_event(&json!({ "type": "refs" }), Some("dev_0011223344556677")));
}

#[test]
fn a_devices_handshake_is_answered_as_ws_answers_it() {
    let headers = |pairs: &[(&'static str, &'static str)]| {
        let mut h = HeaderMap::new();
        for (k, v) in pairs {
            h.append(*k, HeaderValue::from_static(v));
        }
        h
    };
    let ok = [("upgrade", "websocket"), ("sec-websocket-version", "13"), ("sec-websocket-key", "dGhlIHNhbXBsZSBub25jZQ==")];
    let answer = handshake(&headers(&ok)).unwrap();
    assert_eq!(answer.status(), StatusCode::SWITCHING_PROTOCOLS);
    assert_eq!(answer.headers()["sec-websocket-accept"], "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=", "RFC 6455's own example");
    assert!(answer.headers().get("sec-websocket-protocol").is_none(), "nothing offered, nothing echoed");
    assert!(answer.headers().get("sec-websocket-extensions").is_none());
    let mut offered = ok.to_vec();
    offered.push(("sec-websocket-protocol", "podcode.v1, podcode.token.secret"));
    assert_eq!(handshake(&headers(&offered)).unwrap().headers()["sec-websocket-protocol"], "podcode.v1", "never the token");
    for bad in [
        vec![("upgrade", "websocket"), ("sec-websocket-version", "12"), ("sec-websocket-key", "dGhlIHNhbXBsZSBub25jZQ==")],
        vec![("upgrade", "websocket"), ("sec-websocket-version", "13"), ("sec-websocket-key", "short")],
        vec![("upgrade", "h2c"), ("sec-websocket-version", "13"), ("sec-websocket-key", "dGhlIHNhbXBsZSBub25jZQ==")],
        vec![("sec-websocket-version", "13"), ("sec-websocket-key", "dGhlIHNhbXBsZSBub25jZQ==")],
    ] {
        assert_eq!(handshake(&headers(&bad)).unwrap_err(), StatusCode::BAD_REQUEST, "{bad:?}");
    }
}

/// Kai's B1 (ACH-427): the feed's own filter, remoteEvent, holds behind device_view.
#[test]
fn a_devices_feed_never_carries_another_devices_mail_or_what_stays_on_this_mac() {
    let view = device_view("dev_0011223344556677".into(), HashSet::from(["a1".to_string()]));
    let mail = |from: &str| event(json!({ "type": "message", "message": { "id": "m1", "fromAgentId": from, "toAgentId": "a1", "text": "hi" } }));
    assert!(view(&mail("remote:dev_0011223344556677:x")).is_some(), "its own agents' mail goes out");
    assert!(view(&mail("a2")).is_some(), "this Mac's own mail too");
    assert!(view(&mail("remote:dev_ffffffffffffffff:x")).is_none(), "another device's never does");
    let started = |by: &str| event(json!({ "type": "conversation", "conversation": { "id": "c1", "startedBy": by } }));
    assert!(view(&started("remote:dev_ffffffffffffffff:x")).is_none(), "nor a conversation another device's agent started");
    assert!(view(&started("remote:dev_0011223344556677:x")).is_some());
    // A dream goes out without what it learned about the user.
    let dream = view(&event(json!({ "type": "dream", "agentId": "a1", "dream": { "id": "d1", "profile": "likes tea" } }))).unwrap();
    assert!(dream["dream"].get("profile").is_none(), "{dream}");
    // What only this Mac's windows get: the paired machines' list, a snapshot, the SuperAgent's view.
    for kind in [json!({ "type": "machines", "machines": [{ "id": "mach_0a1b2c3d" }] }), json!({ "type": "super", "super": {} }), json!({ "type": "snapshot", "data": { "agents": [] } })] {
        assert!(view(&event(kind.clone())).is_none(), "{kind}");
    }
}

/// tests/remoteHardening.test.ts "a device starts at most so many conversations..." (ACH-577), the
/// clock and the window: with two allowed a minute, a device's third start ten seconds later is
/// refused with the wait left in the window (50 s) and the text; another device has its own count;
/// once the window has passed the device may start again.
#[test]
fn the_cap_counts_each_devices_new_conversations_inside_its_window() {
    let app = DeviceApp::default();
    let (max, window) = (2, 60_000.0);
    let mut now = 1_000_000.0;
    for _ in 0..2 {
        assert_eq!(app.capped("one", now, max, window), None);
        app.note_start("one", now);
    }
    now += 10_000.0;
    let (wait, text) = app.capped("one", now, max, window).expect("the third is refused");
    assert_eq!(wait, 50);
    assert_eq!(text, "Too many new conversations from that machine's agents: at most 2 every minute. Answers still go through. Try again in 50 s.");
    assert!(!text.contains("Mac"), "machine, not Mac (ACH-D146)");
    assert_eq!(app.capped("one", now, max, window).map(|(wait, _)| wait), Some(50), "a refused start is not counted");
    // Another device has its own count.
    assert_eq!(app.capped("two", now, max, window), None);
    // One millisecond before the window has passed it still waits; once it has, the device may start again.
    assert_eq!(app.capped("one", now + 49_999.0, max, window).map(|(wait, _)| wait), Some(1));
    now += 50_000.0;
    assert_eq!(app.capped("one", now, max, window), None);
    app.note_start("one", now);
    assert_eq!(app.capped("one", now, max, window), None, "the two old starts have left the window");
    // Revoking the device forgets its count.
    app.note_start("one", now);
    assert!(app.capped("one", now, max, window).is_some());
    app.revoked("one");
    assert_eq!(app.capped("one", now, max, window), None);
    // The shipped cap leaves room for real work.
    const { assert!(NEW_CONVERSATIONS_MAX >= 10 && NEW_CONVERSATIONS_WINDOW_MS >= 60_000.0) };
}
