//! ACH-551: tests/browserStreams.test.ts at bc1ac8ef. The host supplies time,
//! socket buffers and main's replies. All protocol decisions belong to Streams.
use super::*;
use std::collections::VecDeque;

const LAPTOP: &str = "dev_laptop";
const AIR: &str = "dev_air";

fn tab(id: &str, owner: Option<&str>) -> Value {
    json!({"id":id,"url":"https://example.com/","title":"Example","loading":false,
        "canGoBack":false,"canGoForward":false,"errors":0,"agentId":owner,
        "driving":false,"paused":false,"failure":null})
}

fn click() -> Value {
    json!({"t":"mouse","kind":"down","x":10,"y":10,"button":"left","clicks":1,"mods":0})
}

#[derive(Default)]
struct Viewer {
    messages: Vec<Value>,
    frames: Vec<Vec<u8>>,
    closed: Option<u16>,
}

impl Viewer {
    fn state(&self) -> &Value {
        self.messages
            .iter()
            .rev()
            .find(|m| m["t"] == "state")
            .unwrap()
    }

    fn notice(&self) -> &str {
        self.messages.iter().find(|m| m["t"] == "notice").unwrap()["text"]
            .as_str()
            .unwrap()
    }
}

struct Rig {
    host: TestHost,
    streams: Streams,
    timers: HashMap<TimerId, f64>,
    viewers: HashMap<SocketId, Viewer>,
    calls: Vec<(&'static str, String, Value)>,
    shots: VecDeque<Vec<u8>>,
}

impl Rig {
    fn new() -> Self {
        Self {
            host: TestHost {
                now: 1_000_000.0,
                available: true,
                tabs: vec![tab("b1", Some("ada"))],
                agents: vec![
                    json!({"id":"ada","role":"dev"}),
                    json!({"id":"super","role":"super"}),
                ],
                sockets: HashMap::new(),
            },
            streams: Streams::new(),
            timers: HashMap::new(),
            viewers: HashMap::new(),
            calls: vec![],
            shots: VecDeque::new(),
        }
    }

    fn open(&mut self, id: &str, tab: &str) -> SocketId {
        let socket = self.viewers.len() as SocketId + 1;
        let name = match id {
            LAPTOP => "M3 laptop",
            AIR => "MacBook Air",
            _ => unreachable!(),
        };
        self.host.sockets.insert(socket, (1, 0));
        self.viewers.insert(socket, Viewer::default());
        self.streams.attach(
            &self.host,
            tab,
            Device {
                id: id.into(),
                name: name.into(),
            },
            socket,
        );
        self.flush();
        socket
    }

    fn close(&mut self, socket: SocketId, code: u16) {
        self.host.sockets.get_mut(&socket).unwrap().0 = 3;
        self.viewers.get_mut(&socket).unwrap().closed = Some(code);
        self.streams.closed(&self.host, socket);
    }

    fn say(&mut self, socket: SocketId, message: Value) {
        self.streams
            .message(&self.host, socket, Some(&message.to_string()));
        self.flush();
    }

    fn frame(&mut self, bytes: &[u8]) {
        self.streams.frame(&self.host, "b1", bytes.to_vec());
        self.flush();
    }

    fn changed(&mut self) {
        self.streams.tabs_changed(&self.host);
        self.flush();
    }

    fn args(&self, op: &str) -> Vec<Value> {
        self.calls
            .iter()
            .filter(|c| c.0 == op)
            .map(|c| c.2.clone())
            .collect()
    }

    fn advance(&mut self, ms: u64) {
        let end = self.host.now + ms as f64;
        self.flush();
        // A callback may cancel or schedule another timer within this advance.
        while let Some((&id, &at)) = self
            .timers
            .iter()
            .filter(|(_, at)| **at <= end)
            .min_by(|(a, x), (b, y)| x.total_cmp(y).then(a.cmp(b)))
        {
            self.timers.remove(&id);
            self.host.now = at;
            self.streams.fire(&self.host, id);
            self.flush();
        }
        self.host.now = end;
    }

    fn flush(&mut self) {
        loop {
            let effects = self.streams.take_effects();
            if effects.is_empty() {
                break;
            }
            for effect in effects {
                match effect {
                    Effect::SetTimer { id, ms } => {
                        self.timers.insert(id, self.host.now + ms);
                    }
                    Effect::ClearTimer { id } => {
                        self.timers.remove(&id);
                    }
                    Effect::Text { socket, text } => self
                        .viewers
                        .get_mut(&socket)
                        .unwrap()
                        .messages
                        .push(serde_json::from_str(&text).unwrap()),
                    Effect::Binary { socket, bytes } => {
                        self.viewers.get_mut(&socket).unwrap().frames.push(bytes)
                    }
                    Effect::Close { socket, code, .. } => self.close(socket, code),
                    Effect::Port {
                        call,
                        tab,
                        args,
                        op,
                    } => {
                        if call == "control" {
                            let current =
                                self.host.tabs.iter_mut().find(|t| t["id"] == tab).unwrap();
                            current["paused"] = json!(!args.is_null());
                            current["takenBy"] = args.clone();
                        }
                        self.calls.push((call, tab, args));
                        if let Some(id) = op {
                            let reply = if call == "shot" {
                                self.shots.pop_front()
                            } else {
                                None
                            };
                            self.streams.settle(&self.host, id, Ok(reply));
                        }
                    }
                }
            }
        }
    }
}

#[test]
fn watching_drops_input_until_takeover_and_after_handback() {
    let mut s = Rig::new();
    let ws = s.open(LAPTOP, "b1");
    assert_eq!(
        s.viewers[&ws].state(),
        &json!({"t":"state","tab":tab("b1",Some("ada")),"controller":null,"stream":"live"})
    );
    s.say(ws, click());
    s.say(
        ws,
        json!({"t":"key","kind":"down","key":"a","code":"KeyA","mods":0}),
    );
    s.say(ws, json!({"t":"nav","op":"navigate","url":"evil.example"}));
    assert!(s.args("input").is_empty());
    assert_eq!(s.streams.dropped_input("b1"), 3);

    s.say(ws, json!({"t":"take-over"}));
    assert_eq!(s.calls, [("control", "b1".into(), json!("M3 laptop"))]);
    assert_eq!(s.viewers[&ws].state()["controller"], "you");
    s.say(ws, click());
    assert_eq!(s.args("input"), [click()]);
    s.say(ws, json!({"t":"hand-back"}));
    assert_eq!(s.args("control"), [json!("M3 laptop"), Value::Null]);
    assert_eq!(s.viewers[&ws].state().get("controller"), Some(&Value::Null));
    s.say(ws, click());
    assert_eq!(s.args("input").len(), 1);
}

#[test]
fn second_device_cannot_take_drive_or_release() {
    let mut s = Rig::new();
    let laptop = s.open(LAPTOP, "b1");
    let air = s.open(AIR, "b1");
    s.say(laptop, json!({"t":"take-over"}));
    s.say(air, json!({"t":"take-over"}));
    s.say(air, click());
    assert_eq!(s.args("control"), [json!("M3 laptop")]);
    assert!(s.args("input").is_empty());
    assert_eq!(s.viewers[&laptop].state()["controller"], "you");
    assert_eq!(s.viewers[&air].state()["controller"], "device");
    assert!(s.viewers[&air]
        .notice()
        .contains("Another machine has this tab"));
    s.say(air, json!({"t":"hand-back"}));
    assert_eq!(s.args("control").len(), 1);
}

#[test]
fn host_can_block_takeover_and_end_remote_control() {
    let mut s = Rig::new();
    s.host.tabs[0]["paused"] = json!(true);
    let ws = s.open(LAPTOP, "b1");
    assert_eq!(s.viewers[&ws].state()["controller"], "host");
    s.say(ws, json!({"t":"take-over"}));
    assert!(s.args("control").is_empty());
    assert!(s.viewers[&ws]
        .notice()
        .contains("Someone on that machine has this tab"));
    s.host.tabs[0] = tab("b1", Some("ada"));
    s.changed();
    s.say(ws, json!({"t":"take-over"}));
    assert_eq!(s.viewers[&ws].state()["controller"], "you");
    s.host.tabs[0]["paused"] = json!(false);
    s.host.tabs[0]["takenBy"] = Value::Null;
    s.changed();
    assert_eq!(s.viewers[&ws].state().get("controller"), Some(&Value::Null));
    s.say(ws, click());
    assert!(s.args("input").is_empty());
}

#[test]
fn ack_waits_for_66_ms_and_every_viewer_to_drain() {
    let mut s = Rig::new();
    let a = s.open(LAPTOP, "b1");
    let b = s.open(AIR, "b1");
    s.say(a, json!({"t":"size","w":800,"h":600,"dpr":2}));
    assert_eq!(
        s.args("start")[0],
        json!({"maxWidth":1600,"maxHeight":1200})
    );
    let jpeg = [0xff, 0xd8, 1];
    s.frame(&jpeg);
    assert_eq!(s.viewers[&a].frames, [jpeg]);
    assert_eq!(s.viewers[&b].frames, [jpeg]);
    assert_eq!(s.args("ack").len(), 1);
    s.frame(&jpeg);
    assert_eq!(s.args("ack").len(), 1);
    s.advance(65);
    assert_eq!(s.args("ack").len(), 1);
    s.advance(1);
    assert_eq!(s.args("ack").len(), 2);
    s.host.sockets.get_mut(&b).unwrap().1 = 256 * 1024;
    s.frame(&jpeg);
    s.advance(500);
    assert_eq!(s.args("ack").len(), 2);
    s.host.sockets.get_mut(&b).unwrap().1 = 0;
    s.advance(30);
    assert_eq!(s.args("ack").len(), 3);
}

#[test]
fn fallback_distinguishes_a_still_page_from_a_missed_change() {
    let mut s = Rig::new();
    let ws = s.open(LAPTOP, "b1");
    s.say(ws, json!({"t":"size","w":640,"h":400,"dpr":1}));
    s.frame(b"first-frame");
    s.shots
        .extend([b"still".to_vec(), b"still".to_vec(), b"changed".to_vec()]);
    s.advance(2000);
    s.advance(2000);
    assert_eq!(s.args("shot").len(), 2);
    assert_eq!(
        s.viewers[&ws].frames,
        [b"first-frame".to_vec(), b"still".to_vec()]
    );
    assert_eq!(s.viewers[&ws].state()["stream"], "live");
    s.advance(2000);
    assert_eq!(s.viewers[&ws].frames.last().unwrap(), b"changed");
    assert_eq!(s.viewers[&ws].state()["stream"], "screenshots");
    s.frame(b"live-again");
    assert_eq!(s.viewers[&ws].state()["stream"], "live");
    let before = s.args("shot").len();
    s.advance(1990);
    assert_eq!(s.args("shot").len(), before);
}

#[test]
fn reconnect_cancels_handback_until_another_full_minute_offline() {
    let mut s = Rig::new();
    let ws = s.open(LAPTOP, "b1");
    s.say(ws, json!({"t":"take-over"}));
    s.close(ws, 1006);
    s.advance(59_999);
    assert_eq!(s.args("control"), [json!("M3 laptop")]);
    let again = s.open(LAPTOP, "b1");
    assert_eq!(s.viewers[&again].state()["controller"], "you");
    s.advance(120_000);
    assert_eq!(s.args("control").len(), 1);
    s.close(again, 1006);
    s.advance(60_000);
    assert_eq!(s.args("control"), [json!("M3 laptop"), Value::Null]);
}

#[test]
fn revocation_releases_once_without_a_grace_period() {
    let mut s = Rig::new();
    let ws = s.open(LAPTOP, "b1");
    s.say(ws, json!({"t":"take-over"}));
    s.streams.device_revoked(&s.host, LAPTOP);
    s.close(ws, 1006);
    s.flush();
    assert_eq!(s.args("control"), [json!("M3 laptop"), Value::Null]);
    s.advance(120_000);
    assert_eq!(s.args("control").len(), 2);
}

#[test]
fn admission_checks_tab_owner_device_limits_and_desktop_availability() {
    let mut s = Rig::new();
    s.host.tabs.extend([
        tab("b2", Some("ada")),
        tab("b3", Some("ada")),
        tab("mine", None),
        tab("sup", Some("super")),
    ]);
    assert_eq!(
        s.streams.admit(&s.host, "mine", LAPTOP).unwrap().code,
        "not-an-agent-tab"
    );
    assert_eq!(
        s.streams.admit(&s.host, "mine", LAPTOP).unwrap().status,
        403
    );
    assert_eq!(
        s.streams.admit(&s.host, "sup", LAPTOP).unwrap().code,
        "super-not-allowed",
        "ACH-D140"
    );
    assert_eq!(
        s.streams.admit(&s.host, "nope", LAPTOP).unwrap().status,
        404
    );
    assert_eq!(s.streams.admit(&s.host, "b1", LAPTOP), None);
    s.open(LAPTOP, "b1");
    s.open(LAPTOP, "b1");
    assert_eq!(s.streams.admit(&s.host, "b1", LAPTOP).unwrap().status, 429);
    assert_eq!(s.streams.admit(&s.host, "b1", AIR), None);
    s.open(LAPTOP, "b2");
    s.open(LAPTOP, "b3");
    assert_eq!(s.streams.admit(&s.host, "b3", LAPTOP).unwrap().status, 429);
    let mut away = Rig::new();
    away.host.available = false;
    assert_eq!(
        away.streams.admit(&away.host, "b1", LAPTOP).unwrap().status,
        503
    );
}

#[test]
fn resize_coalesces_late_join_replays_and_closure_stops_the_stream() {
    let mut s = Rig::new();
    let ws = s.open(LAPTOP, "b1");
    s.advance(500);
    let default_size = json!({"maxWidth":1280,"maxHeight":800});
    assert_eq!(
        s.args("start").as_slice(),
        std::slice::from_ref(&default_size)
    );
    s.say(ws, json!({"t":"size","w":500,"h":400,"dpr":1}));
    s.say(ws, json!({"t":"size","w":600,"h":400,"dpr":1}));
    s.advance(250);
    assert_eq!(
        s.args("start"),
        [default_size, json!({"maxWidth":600,"maxHeight":400})]
    );
    s.frame(b"frame");
    let late = s.open(AIR, "b1");
    assert_eq!(s.viewers[&late].frames, [b"frame".to_vec()]);
    s.close(late, 1000);
    s.close(ws, 1000);
    s.flush();
    assert_eq!(s.args("stop").len(), 1);

    let next = s.open(LAPTOP, "b1");
    s.host.tabs.clear();
    s.changed();
    assert_eq!(
        s.viewers[&next].messages.last(),
        Some(&json!({"t":"closed"}))
    );
    assert_eq!(s.viewers[&next].closed, Some(1000));
}

#[test]
fn driver_viewport_uses_css_pixels_and_hides_the_device_name() {
    let mut s = Rig::new();
    let ws = s.open(LAPTOP, "b1");
    s.say(ws, json!({"t":"size","w":900,"h":700,"dpr":2}));
    s.say(ws, json!({"t":"take-over"}));
    assert_eq!(s.args("viewport"), [json!({"w":900,"h":700})]);
    s.changed();
    assert!(!s.viewers[&ws].state()["tab"]
        .as_object()
        .unwrap()
        .contains_key("takenBy"));
}
