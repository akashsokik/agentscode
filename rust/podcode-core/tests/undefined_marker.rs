//! ACH-550: JavaScript's undefined, as the core's Store holds it (js::UNDEFINED), never leaves the
//! core as JSON: an answer and an event are what JSON.stringify would have sent.
use podcode_core::core_routes::events::{Audience, Hub, ServerEvent};
use podcode_core::js::{answer_json, is_undefined, stringify, stringify_pretty, strip_undefined, UNDEFINED};
use serde_json::{json, Value};

fn marker() -> Value { Value::String(UNDEFINED.into()) }

#[test]
fn strip_undefined_is_json_stringifys_rule_keys_gone_null_in_arrays_order_kept() {
    let mut value = json!({
        "id": "m1", "replyTo": marker(), "text": "hi",
        "nested": { "error": marker(), "kept": null, "list": [marker(), { "a": marker(), "b": 2 }, "x"] },
        "last": 1,
    });
    assert!(is_undefined(&value["replyTo"]) && !is_undefined(&value["text"]) && !is_undefined(&json!("undefined")));
    strip_undefined(&mut value);
    // JSON.stringify({id:'m1',replyTo:undefined,text:'hi',nested:{error:undefined,kept:null,list:[undefined,{a:undefined,b:2},'x']},last:1})
    assert_eq!(serde_json::to_string(&value).unwrap(), r#"{"id":"m1","text":"hi","nested":{"kept":null,"list":[null,{"b":2},"x"]},"last":1}"#);
}

#[test]
fn an_answer_is_serdes_bytes_without_the_marker() {
    let plain = json!({ "n": 1.5, "big": 9007199254740993u64, "s": "a<b", "list": [] });
    assert_eq!(answer_json(&plain), serde_json::to_string(&plain).unwrap(), "a value with no marker is written as it was");
    let held = json!({ "messages": [{ "id": "m1", "replyTo": marker(), "n": 1.5 }] });
    assert_eq!(answer_json(&held), r#"{"messages":[{"id":"m1","n":1.5}]}"#);
    assert!(!answer_json(&held).contains(UNDEFINED));
    assert_eq!(answer_json(&marker()), "null");
}

#[test]
fn a_remote_projection_cannot_reintroduce_the_marker() {
    let mut hub = Hub::default();
    hub.add("remote".into(), true, Some(Box::new(|_| Some(json!({
        "type": "agent", "agent": { "id": "a1", "error": marker(), "list": [marker()] },
    })))));
    let event = ServerEvent::parse(json!({ "type": "agent", "agent": { "id": "a1" } })).unwrap();
    assert_eq!(hub.broadcast(&event, None, Audience::All), vec![(
        "remote".into(), r#"{"type":"agent","agent":{"id":"a1","list":[null]}}"#.into(),
    )]);
}

#[test]
fn an_event_never_carries_the_marker_and_still_needs_its_fields() {
    let event = ServerEvent::parse(json!({ "type": "message", "message": { "id": "m1", "replyTo": marker(), "text": "hi", "error": marker() } })).unwrap();
    assert_eq!(event.json(), r#"{"type":"message","message":{"id":"m1","text":"hi"}}"#);
    assert_eq!(event.value()["message"].get("replyTo"), None);
    // A required field is checked as it came: one set to undefined still counts as given, and goes out absent.
    assert!(ServerEvent::parse(json!({ "type": "message" })).is_err());
}

/// js::stringify is JSON.stringify: the machines family writes the merged /api/state with it.
#[test]
fn stringify_writes_the_marker_as_json_stringify_writes_undefined() {
    let value = json!({ "a": marker(), "messages": [{ "id": "m1", "replyTo": marker(), "text": "hi" }], "list": [marker(), 1], "z": marker() });
    assert_eq!(stringify(&value), r#"{"messages":[{"id":"m1","text":"hi"}],"list":[null,1]}"#);
    assert_eq!(stringify(&marker()), "null");
    assert_eq!(stringify_pretty(&json!({ "a": marker(), "b": 1 })), "{\n  \"b\": 1\n}");
    assert_eq!(stringify(&json!({ "only": marker() })), "{}");
    assert_eq!(stringify_pretty(&json!({ "only": marker() })), "{}");
}
