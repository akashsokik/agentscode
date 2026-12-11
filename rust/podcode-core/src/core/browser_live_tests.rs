//! The live streams driver (ACH-451) against a stand-in main on the core's own browser bridge: a
//! device's view starts a screencast with a `browser:stream` ask, main's frame reaches the viewer as
//! a binary message, and revoking the device ends the view; nothing goes to TypeScript.
use super::*;
use crate::core_runtime::browser_bridge::Received;
use serde_json::json;

fn core_with_agents() -> (Arc<Runtime>, tempfile::TempDir) {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("state.json"), r#"{"agents":[{"id":"a1","name":"Ada","role":"dev"},{"id":"s1","name":"Super","role":"super"}]}"#).unwrap();
    (Runtime::boot(dir.path(), vec![]).unwrap(), dir)
}

/// The next text message main was sent, parsed.
async fn next_to_main(main: &mut tokio::sync::broadcast::Receiver<Message>) -> Value {
    loop {
        let message = tokio::time::timeout(std::time::Duration::from_secs(5), main.recv()).await.expect("main hears something").expect("open");
        if let Message::Text(text) = message {
            let value: Value = serde_json::from_str(text.as_str()).unwrap();
            if value["type"] != "browser:ping" { return value; }
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_device_views_an_agents_tab_through_the_cores_bridge() {
    let (core, _dir) = core_with_agents();
    let device = |id: &str| podcode_core::browser_streams::Device { id: id.into(), name: "M3 laptop".into() };
    // No main yet: the browser is unavailable.
    let refused = core.streams.admit(&core, "t1", "dev_1").await.expect("refused");
    assert_eq!((refused.status, refused.code), (503, "browser-unavailable"));

    let (to_main, mut main) = tokio::sync::broadcast::channel(16);
    let connection = core.browser.connect(to_main);
    assert_eq!(core.browser.receive(&json!({ "type": "browser:hello", "version": 2 }), connection), Received::Seen(None));
    let tabs = json!({ "type": "browser:tabs", "tabs": [
        { "id": "t1", "agentId": "a1", "url": "https://example.com", "title": "Example" },
        { "id": "t2", "agentId": "s1", "url": "https://example.com", "title": "Super's" },
        { "id": "t3", "agentId": null, "url": "https://example.com", "title": "Yours" },
    ] });
    assert!(matches!(core.browser.receive(&tabs, connection), Received::Seen(Some(_))));
    assert_eq!(core.streams.admit(&core, "t2", "dev_1").await.map(|r| r.code), Some("super-not-allowed"));
    assert_eq!(core.streams.admit(&core, "t3", "dev_1").await.map(|r| r.code), Some("not-an-agent-tab"));
    assert_eq!(core.streams.admit(&core, "t9", "dev_1").await.map(|r| r.code), Some("tab-closed"));
    assert!(core.streams.admit(&core, "t1", "dev_1").await.is_none(), "an agent's open tab");

    let (socket, mut viewer, buffered, open) = core.streams.attach(&core, "t1", device("dev_1")).await;
    // The view starts main's screencast: an ask over the bridge, answered as main answers.
    let start = next_to_main(&mut main).await;
    assert_eq!((start["type"].as_str(), start["op"].as_str(), start["tabId"].as_str()), (Some("browser:stream"), Some("start"), Some("t1")));
    assert_eq!(core.browser.receive(&json!({ "type": "browser:response", "id": start["id"], "ok": true, "result": {} }), connection), Received::Answer);

    // A frame from main reaches the viewer as one binary message, counted while it waits.
    core.streams.frame(&core, "t1", b"JPEG-1".to_vec());
    let mut saw_frame = false;
    while let Ok(Some(message)) = tokio::time::timeout(std::time::Duration::from_secs(2), viewer.recv()).await {
        if let Message::Binary(bytes) = message {
            assert_eq!(&bytes[..], b"JPEG-1");
            saw_frame = true;
            break;
        }
    }
    assert!(saw_frame, "the frame reached the viewer");
    assert!(buffered.load(Ordering::SeqCst) > 0, "bytes handed to the socket count as waiting until its task writes them");

    // Revoking hands back what the device drives (it drives nothing here: no message to the viewer);
    // its sockets close through the remote listener's connections (close_device), then closed().
    core.streams.device_revoked(&core, "dev_1");
    assert!(open.load(Ordering::SeqCst), "the socket itself is the listener's to close");
    core.streams.closed(&core, socket);
    // The view was the tab's last: main is asked to stop the screencast.
    let mut stop = next_to_main(&mut main).await;
    while stop["op"] == "ack" { stop = next_to_main(&mut main).await; }
    assert_eq!((stop["op"].as_str(), stop["tabId"].as_str()), (Some("stop"), Some("t1")));
    assert!(!open.load(Ordering::SeqCst));
}


// ACH-470: LiveStreams' timer callback removes its own id after waking. Reusing a cleared/fired
// id would let an old callback remove the handle of a newer timer, so pin the allocator's contract.
#[test]
fn timer_ids_increase_after_firing_clearing_and_reopening_streams() {
    struct TimerHost;
    impl Host for TimerHost {
        fn now(&self) -> f64 { 0.0 }
        fn tab(&self, id: &str) -> Option<Value> { Some(json!({"id":id, "agentId":"a1"})) }
        fn agents(&self) -> Vec<Value> { vec![json!({"id":"a1", "role":"dev"})] }
        fn available(&self) -> bool { true }
        fn socket_open(&self, _: SocketId) -> bool { true }
        fn buffered(&self, _: SocketId) -> u64 { 0 }
    }
    fn newly_set(streams: &mut Streams, last: &mut TimerId) -> Vec<TimerId> {
        streams.take_effects().into_iter().filter_map(|e| match e {
            Effect::SetTimer { id, .. } => {
                assert!(id > *last, "timer {id} reused or preceded the last allocated id {last}");
                *last = id;
                Some(id)
            }
            _ => None,
        }).collect()
    }
    let host = TimerHost;
    let mut streams = Streams::new();
    let mut last = 0;
    for socket in 1..=32 {
        streams.attach(&host, "t1", Device { id:"dev_1".into(), name:"Laptop".into() }, socket);
        let start = newly_set(&mut streams, &mut last);
        assert_eq!(start.len(), 1);
        streams.fire(&host, start[0]);
        assert!(!newly_set(&mut streams, &mut last).is_empty(), "starting arms a fresh fallback timer");
        streams.message(&host, socket, Some(r#"{"t":"size","w":800,"h":600,"dpr":1}"#));
        assert!(!newly_set(&mut streams, &mut last).is_empty(), "resizing arms a fresh timer");
        streams.close_all(&host);
        assert!(streams.take_effects().iter().any(|e| matches!(e, Effect::ClearTimer { .. })));
        streams.fire(&host, start[0]);
        assert!(streams.take_effects().is_empty(), "an old callback never affects a later stream");
    }
}


#[tokio::test]
async fn stream_port_effects_use_typescripts_electron_argument_envelopes() {
    let (core, _dir) = core_with_agents();
    let (to_main, mut main) = tokio::sync::broadcast::channel(16);
    let connection = core.browser.connect(to_main);
    core.browser.receive(&json!({"type":"browser:hello", "version":2}), connection);
    // server/browserStreams.ts bridgeStreamPort: the stream model's arguments are not always
    // Electron's args object. Exercise the real adapter, including both directions of control.
    for (call, args, expected) in [
        ("control", json!("Laptop"), json!({"takenBy":"Laptop"})),
        ("control", Value::Null, json!({"takenBy":null})),
        ("input", json!({"t":"text", "text":"hello"}), json!({"input":{"t":"text", "text":"hello"}})),
        ("ack", Value::Null, json!({})),
        ("stop", Value::Null, json!({})),
        ("start", json!({"maxWidth":800, "maxHeight":600}), json!({"maxWidth":800, "maxHeight":600})),
        ("shot", json!({"maxWidth":800, "maxHeight":600}), json!({"maxWidth":800, "maxHeight":600})),
        ("viewport", json!({"w":800, "h":600}), json!({"w":800, "h":600})),
    ] {
        core.streams.apply(&core, vec![Effect::Port { call, tab:"t1".into(), args, op:None }]);
        let message = next_to_main(&mut main).await;
        assert_eq!(message["op"], call);
        assert_eq!(message["args"], expected, "{call}");
        core.browser.receive(&json!({"type":"browser:response", "id":message["id"], "ok":true, "result":{}}), connection);
    }
    core.shutdown();
}
