//! ACH-555: remoteServer's private-event fan-out, protocol limits and route inventory.
use podcode_core::{
    core_routes::events::{Audience, Hub, ServerEvent},
    remote_routes, remote_store,
};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashSet};

#[test]
fn both_device_feeds_drop_private_events_and_receive_only_the_following_refs_event() {
    let mut hub = Hub::default();
    for id in ["header", "protocol"] {
        hub.add(
            id.into(),
            true,
            Some(crate::families::remote_device::device_view(
                id.into(),
                HashSet::new(),
            )),
        );
    }
    let mut frames: BTreeMap<String, Vec<Value>> = BTreeMap::new();
    for event in [
        json!({"type":"profile","profile":{"entries":[],"proposals":[],"file":"/x"}}),
        json!({"type":"super","super":{"issues":[]}}),
        json!({"type":"snapshot","data":{"agents":[],"settings":{}}}),
        json!({"type":"settings","settings":{"superAutonomy":"full"}}),
        json!({"type":"refs"}),
    ] {
        for (id, payload) in hub.broadcast(&ServerEvent::parse(event).unwrap(), None, Audience::All)
        {
            frames
                .entry(id)
                .or_default()
                .push(serde_json::from_str(&payload).unwrap());
        }
    }
    assert_eq!(frames.len(), 2);
    assert_eq!(frames.remove("protocol").unwrap(), [json!({"type":"refs"})]);
    assert_eq!(frames.remove("header").unwrap(), [json!({"type":"refs"})]);
    assert!(frames.is_empty());
}

#[test]
fn remote_listener_uses_the_frozen_complete_route_inventory_and_five_pairing_attempts() {
    let lists: Value =
        serde_json::from_str(include_str!("../../fixtures/remote-routes/lists.json")).unwrap();
    assert_eq!(json!(remote_routes::REMOTE_ROUTES), lists["remote"]);
    // The frozen lists keep the aliases dropped at R14 (ACH-579), which podcode-core no longer classifies.
    let local: Vec<Value> = lists["localOnly"].as_array().unwrap().iter()
        .filter(|row| row[0].as_str().and_then(|key| key.split_once(' ')).is_none_or(|(m, p)| !podcode_core::core_routes::routes::dropped_at_r14(m, p)))
        .cloned().collect();
    assert_eq!(json!(remote_routes::LOCAL_ONLY_ROUTES), json!(local));
    assert_eq!(remote_store::PAIR_LIMIT_PER_PEER, 5);
}
