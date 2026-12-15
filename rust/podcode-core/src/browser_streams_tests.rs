//! ACH-375: server/browserStreams.ts's trace (tests/browserStreamsTrace.test.ts) replayed byte for byte,
//! and shared/remoteBrowser.ts's checks of what a viewer sends.

use super::*;
use data_encoding::BASE64;

struct TestHost {
    now: f64,
    available: bool,
    tabs: Vec<Value>,
    agents: Vec<Value>,
    /// readyState (1 open, 3 closed) and bufferedAmount.
    sockets: HashMap<SocketId, (u8, u64)>,
}

impl Host for TestHost {
    fn now(&self) -> f64 { self.now }
    fn tab(&self, id: &str) -> Option<Value> { self.tabs.iter().find(|t| t["id"] == id).cloned() }
    fn agents(&self) -> Vec<Value> { self.agents.clone() }
    fn available(&self) -> bool { self.available }
    fn socket_open(&self, socket: SocketId) -> bool { self.sockets.get(&socket).is_some_and(|s| s.0 == 1) }
    fn buffered(&self, socket: SocketId) -> u64 { self.sockets.get(&socket).map_or(0, |s| s.1) }
}

/// An effect as the trace writes it.
fn written(effect: &Effect) -> Value {
    match effect {
        Effect::SetTimer { id, ms } => json!({ "set": id, "ms": js::js_num(*ms) }),
        Effect::ClearTimer { id } => json!({ "clear": id }),
        Effect::Text { socket, text } => json!({ "socket": socket, "text": text }),
        Effect::Binary { socket, bytes } => json!({ "socket": socket, "binary": BASE64.encode(bytes) }),
        Effect::Close { socket, code, reason } => json!({ "socket": socket, "close": code, "reason": reason }),
        Effect::Port { call, tab, args, op } => {
            let mut v = json!({ "port": call, "tab": tab, "args": args });
            if let Some(op) = op { v["op"] = json!(op); }
            v
        }
    }
}

fn bytes(v: &Value) -> Vec<u8> { BASE64.decode(v.as_str().unwrap().as_bytes()).unwrap() }

#[test]
fn the_streams_replay_the_typescript_trace_byte_for_byte() {
    let file = concat!(env!("CARGO_MANIFEST_DIR"), "/fixtures/browser/streams.json");
    let scenarios: Value = serde_json::from_str(&std::fs::read_to_string(file).expect("the trace (tests/browserStreamsTrace.test.ts writes it)")).unwrap();
    for scenario in scenarios.as_array().unwrap() {
        let name = scenario["name"].as_str().unwrap();
        let mut host = TestHost { now: scenario["start"].as_f64().unwrap(), available: true, tabs: scenario["tabs"].as_array().unwrap().clone(), agents: scenario["agents"].as_array().unwrap().clone(), sockets: HashMap::new() };
        let mut streams = Streams::new();
        for (i, step) in scenario["steps"].as_array().unwrap().iter().enumerate() {
            let e = &step["event"];
            let socket = e["socket"].as_u64().unwrap_or(0);
            let tab = e["tab"].as_str().unwrap_or("");
            let mut result = None;
            match e["e"].as_str().unwrap() {
                "now" => host.now = e["t"].as_f64().unwrap(),
                "available" => host.available = e["value"] == true,
                "admit" => result = Some(streams.admit(&host, tab, e["device"].as_str().unwrap()).map_or(Value::Null, |r| r.to_json())),
                "attach" => {
                    host.sockets.insert(socket, (1, 0));
                    let device = Device { id: e["device"]["id"].as_str().unwrap().into(), name: e["device"]["name"].as_str().unwrap().into() };
                    streams.attach(&host, tab, device, socket);
                }
                "msg" => streams.message(&host, socket, e["text"].as_str()),
                "binary" => streams.message(&host, socket, None),
                "socket" => if let Some(b) = e["buffered"].as_u64() { host.sockets.get_mut(&socket).unwrap().1 = b },
                "close" => {
                    host.sockets.get_mut(&socket).unwrap().0 = 3;
                    streams.closed(&host, socket);
                }
                "frame" => streams.frame(&host, tab, bytes(&e["bytes"])),
                "notice" => streams.notice(&host, tab, e["text"].as_str().unwrap()),
                "dropped" => result = Some(json!(streams.dropped_input(tab))),
                "revoked" => streams.device_revoked(&host, e["device"].as_str().unwrap()),
                "closeAll" => streams.close_all(&host),
                "tabs" => {
                    host.tabs = e["tabs"].as_array().unwrap().clone();
                    streams.tabs_changed(&host);
                }
                "fire" => streams.fire(&host, e["timer"].as_u64().unwrap()),
                "resolve" => {
                    let value = e.get("value").filter(|v| v.is_string()).map(bytes);
                    streams.settle(&host, e["op"].as_u64().unwrap(), Ok(value));
                }
                "reject" => streams.settle(&host, e["op"].as_u64().unwrap(), Err(e.get("message").and_then(Value::as_str).map(str::to_string))),
                other => panic!("unknown event {other}"),
            }
            let effects = Value::Array(streams.take_effects().iter().map(written).collect());
            assert_eq!(js::stringify(&effects), js::stringify(&step["effects"]), "{name}, step {i} ({e}): what it caused");
            if let Some(want) = step.get("result") { assert_eq!(result.as_ref(), Some(want), "{name}, step {i}: its answer"); }
        }
    }
}

#[test]
fn a_viewer_sends_only_checked_messages() {
    let ok = |raw: &str| parse_viewer_message(raw).map(|v| js::stringify(&v));
    assert_eq!(ok(r#"{"t":"mouse","kind":"down","x":5,"y":6.5,"button":"left","clicks":null}"#).unwrap(), r#"{"t":"mouse","kind":"down","x":5,"y":6.5,"button":"left","clicks":0,"mods":0}"#);
    assert_eq!(ok(r#"{"t":"mouse","kind":"down","x":5,"y":6,"button":"other"}"#).unwrap(), r#"{"t":"mouse","kind":"down","x":5,"y":6,"button":"none","clicks":0,"mods":0}"#);
    assert_eq!(ok(r#"{"t":"mouse","kind":"down","x":5,"y":6,"clicks":1.5}"#), None, "an integer");
    assert_eq!(ok(r#"{"t":"size","w":800,"h":600,"dpr":0.2}"#), None);
    assert_eq!(ok(r#"{"t":"key","kind":"down","key":"c","code":"KeyC","mods":2}"#), None, "Ctrl+C: the clipboard stays here");
    assert_eq!(ok(r#"{"t":"key","kind":"down","key":"a","code":"KeyA","mods":2}"#).unwrap(), r#"{"t":"key","kind":"down","key":"a","code":"KeyA","mods":2}"#);
    assert_eq!(ok(r#"{"t":"key","kind":"down","key":"a","code":"Key-A"}"#), None);
    assert_eq!(ok(r#"{"t":"nav","op":"navigate","url":"   "}"#), None);
    assert_eq!(ok(r#"{"t":"nav","op":"back","url":"x"}"#).unwrap(), r#"{"t":"nav","op":"back"}"#);
    assert_eq!(ok(&format!(r#"{{"t":"text","text":"{}"}}"#, "é".repeat(2001))), None, "UTF-16 length");
    assert_eq!(ok(&format!(r#"{{"t":"text","text":"{}"}}"#, "€".repeat(1400))), None, "and 4096 bytes at most");
    assert!(ok(&format!(r#"{{"t":"text","text":"{}"}}"#, "é".repeat(2000))).is_some(), "2000 UTF-16 units, under 4096 bytes");
    assert_eq!(ok(r#"[{"t":"take-over"}]"#), None);
    assert_eq!(ok(r#"{"t":"hand-back","x":1}"#).unwrap(), r#"{"t":"hand-back"}"#);
    assert_eq!(stream_size(&[(800.0, 600.0, 2.0), (1000.0, 700.0, 1.0)]), (1600.0, 1200.0));
    assert_eq!(stream_size(&[(100.5, 70.0, 1.0)]), (200.0, 150.0));
    assert_eq!(stream_size(&[(900.5, 700.5, 1.0)]), (901.0, 701.0), "halves round up");
}

#[path = "r14_e3e_streams.rs"]
mod r14_e3e_streams;
