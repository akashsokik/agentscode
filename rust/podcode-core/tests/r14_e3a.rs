//! ACH-533: exact backend vectors retained from tests/clipSurrogates.test.ts.
use podcode_core::{describe, remote_view, turns::handoff};
use serde_json::json;

#[test]
fn describe_clip_preserves_the_original_utf16_boundaries() {
    let face = "\u{1f600}";
    assert_eq!(describe::clip(&format!("abcd{face}efg"), 6), "abcd...");
    assert_eq!(
        describe::clip(&format!("abc{face}defg"), 6),
        format!("abc{face}...")
    );
    assert_eq!(describe::clip("short", 6), "short");
    // Rust String cannot contain a lone surrogate. Check the exact output for every original max,
    // strengthening the old well-formed-only assertion while retaining all its inputs.
    for max in 2..30 {
        assert_eq!(
            describe::clip(&face.repeat(20), max),
            format!("{}...", face.repeat((max - 1) / 2)),
            "max {max}"
        );
    }
}

#[test]
fn handoff_summary_keeps_the_original_utf16_boundary() {
    let summary = format!("{}\u{1f600}{}", "a".repeat(298), "b".repeat(10));
    let body = handoff::handoff_body(&[], Some(&summary), &[], None);
    assert!(
        body.contains(&format!("Where it had got to: {}…", "a".repeat(298))),
        "{body}"
    );
}

#[test]
fn remote_sender_device_name_keeps_both_original_utf16_boundaries() {
    let agents = [remote_view::LocalAgent {
        id: "b1".into(),
        name: "Bea".into(),
        role: Some("dev".into()),
    }];
    let input = remote_view::parse_remote_message(&json!({ "id": "msg-1", "fromAgentId": "a1", "fromName": "Bea", "toAgentId": "b1", "text": "Please review", "expectsReply": true })).expect("original valid message");
    let split = remote_view::frame_remote_message(
        &input,
        &agents,
        &format!("{}\u{1f600}tail", "n".repeat(114)),
    );
    assert_eq!(split["ok"], true);
    assert_eq!(
        split["message"]["fromName"],
        format!("Bea ({}", "n".repeat(114))
    );
    let fits = remote_view::frame_remote_message(
        &input,
        &agents,
        &format!("{}\u{1f600}tail", "n".repeat(113)),
    );
    assert_eq!(fits["ok"], true);
    assert_eq!(
        fits["message"]["fromName"],
        format!("Bea ({}\u{1f600}", "n".repeat(113))
    );
    // Strings and their serde_json encoding are valid Unicode, so neither can hold a lone surrogate.
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&serde_json::to_string(&split).unwrap()).unwrap(),
        split
    );
}
