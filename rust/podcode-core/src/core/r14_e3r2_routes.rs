//! ACH-552: classification and view checks from remoteRoutes and remoteArchive
//! at bc1ac8ef. Paired HTTP tests cover the snapshot and archive authentication.
use crate::core_runtime::{
    router::CONTRACT_CORE,
    runtime::{services, Runtime},
};
use podcode_core::remote_routes::{
    device_may_reach, local_only_reason, match_request, remote_dream, remote_dreams, remote_event,
    route_key, RouteMatch, LOCAL_ONLY_ROUTES, REMOTE_EVENTS, REMOTE_OWN_ROUTES, REMOTE_ROUTES,
};
use serde_json::{json, Value};
use std::collections::BTreeSet;

// The regular HTTP manifest excludes the optional machine and remote families.
// The extra routes were captured from the original Express apps with both enabled.
fn inventories() -> (BTreeSet<String>, BTreeSet<String>) {
    let manifest: Value =
        serde_json::from_str(include_str!("../../../../tests/contract/routes.json")).unwrap();
    let extra: Value = serde_json::from_str(include_str!(
        "../../../../tests/fixtures/r14-reference/e3r2-routes.json"
    ))
    .unwrap();
    let mut local = BTreeSet::new();
    for row in manifest["routes"].as_array().unwrap() {
        let path = row["path"].as_str().expect("every route path is a string");
        // The frozen manifest keeps the aliases dropped at R14 (ACH-579); the app has them no more.
        if podcode_core::core_routes::routes::dropped_at_r14(row["method"].as_str().unwrap(), path) {
            continue;
        }
        local.insert(route_key(row["method"].as_str().unwrap(), path));
    }
    let mut device: BTreeSet<String> = serde_json::from_str(include_str!(
        "../../../../tests/contract/reference/remote-routes.json"
    ))
    .unwrap();
    for (routes, key) in [
        (&mut local, "additionalLocal"),
        (&mut device, "additionalDevice"),
    ] {
        for route in extra[key].as_array().unwrap() {
            assert!(
                routes.insert(route.as_str().unwrap().to_owned()),
                "duplicate {route}"
            );
        }
    }
    (local, device)
}

#[test]
fn every_local_route_has_exactly_one_classification() {
    let (routes, _) = inventories();
    let dir = tempfile::tempdir().unwrap();
    let core = Runtime::boot(dir.path(), services()).unwrap();
    for key in core.router.routes() {
        let (method, path) = key.split_once(' ').unwrap();
        if path.starts_with("/api/core/") || CONTRACT_CORE.contains(&path) {
            assert!(!device_may_reach(method, path), "{key}");
        } else if method == "HEAD" {
            // Express and the device matcher serve HEAD through GET. The native
            // router registers HEAD explicitly for the local update status.
            assert!(routes.contains(&route_key("GET", path)), "{key} has no GET");
            assert_eq!(
                device_may_reach(method, path),
                device_may_reach("GET", path),
                "{key}"
            );
        } else {
            assert!(routes.contains(&key), "unrecorded core route: {key}");
        }
    }
    assert!(routes.len() > 90);
    let remote: BTreeSet<_> = REMOTE_ROUTES.iter().copied().collect();
    let local: BTreeSet<_> = LOCAL_ONLY_ROUTES.iter().map(|(key, _)| *key).collect();
    let all: BTreeSet<_> = routes.iter().map(String::as_str).collect();
    let classified: BTreeSet<_> = remote.union(&local).copied().collect();
    let missing: Vec<_> = all.difference(&classified).collect();
    assert!(missing.is_empty(), "unclassified routes: {missing:?}");
    assert!(remote.is_disjoint(&local), "no route is both");
    assert_eq!(classified, all, "no stale classifications");
    assert_eq!(REMOTE_ROUTES.len(), remote.len());
    for (key, reason) in LOCAL_ONLY_ROUTES {
        assert!(
            !reason.trim().is_empty(),
            "{key} must say why it stays local"
        );
    }
    for key in REMOTE_OWN_ROUTES {
        assert!(!all.contains(key), "{key}");
    }
}

#[test]
fn the_device_matcher_reaches_exactly_the_paired_routes() {
    let (local, device) = inventories();
    let mut reachable = BTreeSet::new();
    for key in local.union(&device) {
        let (method, pattern) = key.split_once(' ').unwrap();
        let path = pattern
            .split('/')
            .map(|part| {
                if part.starts_with(':') {
                    "example"
                } else {
                    part
                }
            })
            .collect::<Vec<_>>()
            .join("/");
        let RouteMatch::Route(m) = match_request(method, &path) else {
            panic!("no route for {method} {path}");
        };
        assert_eq!(m.key, key, "matched {method} {path}");
        if m.class.reachable() {
            reachable.insert(m.key.to_string());
        }
    }
    assert_eq!(reachable, device);
    let listed: BTreeSet<_> = REMOTE_ROUTES
        .iter()
        .chain(REMOTE_OWN_ROUTES)
        .map(|k| k.to_string())
        .collect();
    assert_eq!(listed, device);
}

#[test]
fn pairing_storage_login_and_agent_credentials_stay_local() {
    for route in [
        "GET /api/remote",
        "PATCH /api/remote",
        "POST /api/remote/pairing",
        "DELETE /api/remote/pairing",
        "GET /api/remote/devices",
        "DELETE /api/remote/devices/:id",
        "GET /login",
        "GET /api/storage/cleanup/candidates",
        "POST /api/storage/cleanup",
        "POST /api/storage/backups/empty",
        "POST /api/storage/reveal",
        "GET /api/fs",
        "POST /api/fs/mkdir",
        "POST /api/comms",
        "POST /api/push-guard/redeem",
        "POST /api/push-guard/check",
    ] {
        assert!(local_only_reason(route).is_some(), "{route}");
    }
}

#[test]
fn archive_is_remote_but_the_machine_proxy_is_local() {
    let key = "GET /api/archive/agents";
    assert!(REMOTE_ROUTES.contains(&key));
    assert_eq!(local_only_reason(key), None);
    assert!(local_only_reason("GET /api/machines/:id/archive").is_some());
}

#[test]
fn feed_filters_local_events_and_keeps_reference_updates() {
    for kind in ["super", "settings", "profile", "build", "snapshot"] {
        assert!(!REMOTE_EVENTS.contains(&kind), "{kind}");
    }
    for kind in [
        "agent",
        "entry",
        "message",
        "conversation",
        "approval",
        "terminals",
    ] {
        assert!(REMOTE_EVENTS.contains(&kind), "{kind}");
    }
    for kind in ["memory", "dream", "soulProposal"] {
        assert!(REMOTE_EVENTS.contains(&kind), "{kind}");
    }
    let refs = json!({"type":"refs"});
    assert_eq!(remote_event(&refs, None), Some(refs));
    assert_eq!(
        remote_event(&json!({"type":"snapshot","data":{}}), None),
        None
    );
    let settings = crate::state::store::default_settings();
    assert_eq!(
        remote_event(&json!({"type":"settings","settings":settings}), None),
        None
    );
    assert_eq!(
        remote_event(&json!({"type":"super","super":{}}), None),
        None
    );
}

#[test]
fn memory_and_dreams_are_remote_but_profile_evidence_stays_local() {
    for route in [
        "GET /api/agents/:id/memory",
        "PATCH /api/agents/:id/memory/:entryId",
        "DELETE /api/agents/:id/memory/:entryId",
        "GET /api/agents/:id/dreams",
        "POST /api/agents/:id/dream",
        "POST /api/agents/:id/dreams/:dreamId/undo",
        "POST /api/agents/:id/soul-proposal",
    ] {
        assert!(REMOTE_ROUTES.contains(&route), "{route}");
        assert_eq!(local_only_reason(route), None, "{route}");
    }
    for route in [
        "GET /api/profile",
        "POST /api/profile",
        "GET /api/dream-stats",
    ] {
        assert!(local_only_reason(route).is_some(), "{route}");
    }
    let dream = json!({
        "id":"d1","agentId":"a1","at":1,"reason":"manual","status":"applied",
        "ops":[],"diary":"x","metrics":{},
        "profile":[{"text":"The user is in London.","why":"said so","evidence":["d1"],"result":"applied"}]
    });
    let mut expected = dream.clone();
    expected.as_object_mut().unwrap().remove("profile");
    assert_eq!(remote_dream(&dream), expected);
    assert_eq!(dream["profile"].as_array().unwrap().len(), 1);
    let view = remote_dreams(&json!({"dreams":[dream],"stats":{},"proposal":null}));
    assert_eq!(view["dreams"][0], expected);
    let sent = remote_event(&json!({"type":"dream","agentId":"a1","dream":dream}), None).unwrap();
    assert_eq!(
        sent,
        json!({"type":"dream","agentId":"a1","dream":expected})
    );
    assert!(!sent.to_string().contains("London"));
    let memory = json!({"type":"memory","agentId":"a1","entries":[]});
    assert_eq!(remote_event(&memory, None), Some(memory));
    let proposal = json!({"type":"soulProposal","agentId":"a1","proposal":null});
    assert_eq!(remote_event(&proposal, None), Some(proposal));
}

#[test]
fn device_edits_do_not_extend_to_host_administration() {
    for route in [
        "PATCH /api/agents/:id",
        "PATCH /api/projects/:id",
        "DELETE /api/projects/:id",
        "DELETE /api/agents/:id/walkthroughs/:wid",
        "POST /api/work/cleanup",
        "POST /api/models/refresh",
    ] {
        assert!(REMOTE_ROUTES.contains(&route), "{route}");
        assert_eq!(local_only_reason(route), None, "{route}");
    }
    for route in [
        "GET /api/super",
        "POST /api/super",
        "POST /api/super/asks/:askId",
        "GET /api/profile",
        "POST /api/profile",
        "PATCH /api/settings",
        "GET /api/remote",
        "PATCH /api/remote",
        "POST /api/remote/pairing",
        "GET /api/remote/devices",
        "DELETE /api/remote/devices/:id",
    ] {
        assert!(local_only_reason(route).is_some(), "{route}");
    }
}
