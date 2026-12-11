//! ACH-375 (R12f): a Mac's agent browser tabs streamed to paired devices, as server/browserStreams.ts
//! runs them (ACH-96 S9.2, ACH-D131, ACH-D140; docs/ACH-96-remote-browser.md sections 4 and 6), with
//! shared/remoteBrowser.ts's rules for what a viewer may send.
//!
//! The same state machine, driven from outside: each call is one thing that happened (a socket
//! attached, a viewer's message, a frame from main, a timer that fired, a port call that settled),
//! and what it causes is logged as [`Effect`]s for the caller to carry out: what goes to each socket,
//! which socket closes, the port's calls to main (those that answer later get an op id, answered with
//! [`Streams::settle`]) and the timers to set and clear ([`Streams::fire`] when one is due). The
//! TypeScript's trace (tests/browserStreamsTrace.test.ts) is replayed against it byte for byte.
//!
//! The live streams stay TypeScript's for now: since R13b (ACH-445) the core serves main's browser
//! bridge and relays the stream ops and frames to TypeScript's own bridge for them. This is the port
//! that replaces that relay.
//!
//! - Only an agent's tab, never the user's own or the SuperAgent's, checked before the socket opens.
//! - A socket starts watching; its input is dropped, and counted, until its device takes the tab
//!   over, which pauses the agent there. Hand back, from that device or from the person at this Mac,
//!   ends it. Revoking the device hands its tabs back at once; a device with no socket left on a tab
//!   it drives hands it back after 60 s.
//! - Frames: one in flight, acked at most every 66 ms and only once every viewer socket has less
//!   than 256 KB waiting; with no frame for 2 s, a screenshot every 2 s sent only when it changed.
//! - Never logged: frames, typed text, URLs.

use crate::js;
use indexmap::{IndexMap, IndexSet};
use serde_json::{json, Map, Value};
use sha1::{Digest, Sha1};
use std::collections::HashMap;

/// shared/remoteBrowser.ts STREAM: the spike's conditions and section 4's limits.
pub mod limits {
    pub const MIN_ACK_MS: f64 = 66.0;
    pub const MAX_WIDTH: f64 = 1600.0;
    pub const MAX_HEIGHT: f64 = 1200.0;
    pub const DEFAULT_WIDTH: f64 = 1280.0;
    pub const DEFAULT_HEIGHT: f64 = 800.0;
    pub const FALLBACK_MS: f64 = 2000.0;
    pub const VIEWER_BUFFER: u64 = 256 * 1024;
    pub const INPUT_BYTES: usize = 4096;
    pub const TEXT_CHARS: usize = 2000;
    pub const MAX_PAYLOAD: usize = 64 * 1024;
    pub const PER_TAB_PER_DEVICE: usize = 2;
    pub const PER_DEVICE: usize = 4;
    pub const HAND_BACK_MS: f64 = 60_000.0;
}
use limits::*;

/// How long a resize settles before the screencast restarts at the new size.
const RESIZE_MS: f64 = 200.0;
/// How long a new stream waits for its viewer's size before it starts at the default.
const SIZE_WAIT_MS: f64 = 500.0;
/// How often a frame held for a full socket checks again.
const DRAIN_POLL_MS: f64 = 25.0;

pub type SocketId = u64;
pub type TimerId = u64;
pub type OpId = u64;

/// What the streams need to know from outside: the time, main's tabs, the agents, and each socket.
pub trait Host {
    fn now(&self) -> f64;
    /// A tab of main's, as the bridge reports it (BrowserTabState).
    fn tab(&self, id: &str) -> Option<Value>;
    /// The agents' ids and roles (TabOwner).
    fn agents(&self) -> Vec<Value>;
    /// Whether main is there to stream at all.
    fn available(&self) -> bool;
    /// The socket is open (readyState OPEN) as far as its connection knows.
    fn socket_open(&self, socket: SocketId) -> bool;
    /// Bytes waiting on the socket (bufferedAmount).
    fn buffered(&self, socket: SocketId) -> u64;
}

/// What a call caused, in order, for the caller to carry out.
#[derive(Clone, Debug, PartialEq)]
pub enum Effect {
    Text { socket: SocketId, text: String },
    Binary { socket: SocketId, bytes: Vec<u8> },
    Close { socket: SocketId, code: u16, reason: String },
    /// A call to main over the bridge: `start`, `stop`, `shot`, `input` and `control` answer later
    /// (their op); `ack` and `viewport` do not.
    Port { call: &'static str, tab: String, args: Value, op: Option<OpId> },
    SetTimer { id: TimerId, ms: f64 },
    ClearTimer { id: TimerId },
}

/// Why a device may not open a stream on a tab now.
#[derive(Clone, Debug, PartialEq)]
pub struct Refusal {
    pub status: u16,
    pub code: &'static str,
    pub error: &'static str,
}

impl Refusal {
    pub fn to_json(&self) -> Value { json!({ "status": self.status, "code": self.code, "error": self.error }) }
}

#[derive(Clone, Debug)]
pub struct Device {
    pub id: String,
    /// As this Mac lists it ("M3 laptop"), for the driver bar here.
    pub name: String,
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct Size { w: f64, h: f64 }

struct Viewer {
    device: Device,
    size: Option<(f64, f64, f64)>,
    /// Input it sent while not driving.
    dropped: u64,
}

struct Stream {
    tab: String,
    viewers: Vec<SocketId>,
    started: bool,
    size: Option<Size>,
    start_timer: Option<TimerId>,
    resize_timer: Option<TimerId>,
    ack_timer: Option<TimerId>,
    fallback_timer: Option<TimerId>,
    pending_ack: bool,
    last_ack_at: f64,
    last_frame_at: f64,
    last_image: Option<Vec<u8>>,
    last_shot: Option<[u8; 20]>,
    shooting: bool,
    mode: &'static str,
}

struct Control {
    /// Which control this is: TypeScript compares the objects.
    generation: u64,
    device: Device,
    confirmed: bool,
    hand_back_timer: Option<TimerId>,
}

enum TimerKind {
    Start(usize),
    Resize(usize, Size),
    Ack(usize),
    Fallback(usize),
    HandBack(String, u64),
}

enum OpKind {
    /// The first start: a refusal closes the stream.
    Start(usize),
    /// A restart at a new size, or a stop: nothing waits on them.
    Quiet,
    Shot(usize),
    Input { socket: SocketId, nav: bool },
    TakeOver { tab: String, generation: u64, socket: SocketId },
    Release(String),
}

#[derive(Default)]
pub struct Streams {
    arena: Vec<Stream>,
    /// Each tab's live stream, in the order they started (TypeScript's Map).
    active: IndexMap<String, usize>,
    /// Every socket ever attached, with its viewer and the stream it attached to.
    viewers: HashMap<SocketId, (usize, Viewer)>,
    controls: IndexMap<String, Control>,
    /// Tabs handed back here whose pause main has not lifted yet.
    releasing: IndexSet<String>,
    /// Sockets this closed (readyState CLOSING from then on).
    closing: IndexSet<SocketId>,
    timers: HashMap<TimerId, TimerKind>,
    ops: HashMap<OpId, OpKind>,
    next_timer: TimerId,
    next_op: OpId,
    generations: u64,
    effects: Vec<Effect>,
}

/// A JavaScript number as JSON.
fn n(x: f64) -> Value { js::js_num(x) }

fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(x)) => x.as_f64().is_some_and(|x| x != 0.0 && !x.is_nan()),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

/// shared/remoteBrowser.ts remoteTabAllowed.
pub fn remote_tab_allowed(tab: &Value, agents: &[Value]) -> &'static str {
    let Some(agent) = tab.get("agentId").filter(|a| truthy(Some(a))) else { return "not-an-agent-tab" };
    match agents.iter().find(|a| a.get("id") == Some(agent)) {
        None => "not-an-agent-tab",
        Some(owner) if owner.get("role").and_then(Value::as_str) == Some("super") => "super-not-allowed",
        Some(_) => "ok",
    }
}

/// shared/remoteBrowser.ts remoteTabState: without who took it over here.
pub fn remote_tab_state(tab: &Value) -> Value {
    let mut tab = tab.clone();
    if let Some(map) = tab.as_object_mut() { js::remove(map, "takenBy"); }
    tab
}

/// shared/remoteBrowser.ts streamSize: the largest pane in device pixels, capped at 1600x1200.
pub fn stream_size(viewers: &[(f64, f64, f64)]) -> (f64, f64) {
    if viewers.is_empty() { return (DEFAULT_WIDTH, DEFAULT_HEIGHT); }
    // Math.round: halves round up.
    let round = |x: f64| (x + 0.5).floor();
    let w = viewers.iter().map(|v| round(v.0 * v.2)).fold(f64::NEG_INFINITY, f64::max);
    let h = viewers.iter().map(|v| round(v.1 * v.2)).fold(f64::NEG_INFINITY, f64::max);
    (MAX_WIDTH.min(200f64.max(w)), MAX_HEIGHT.min(150f64.max(h)))
}

/// shared/remoteBrowser.ts blockedRemoteKey: with Cmd, any key; with Ctrl, the host app's shortcuts and the clipboard.
pub fn blocked_remote_key(code: &str, mods: f64) -> bool {
    const CTRL_BLOCKED: &[&str] = &[
        "Tab", "Backquote", "KeyC", "KeyV", "KeyX", "KeyW", "KeyK", "KeyN", "KeyB", "KeyJ", "KeyR", "KeyL", "KeyQ", "KeyH", "KeyM",
        "Comma", "BracketLeft", "BracketRight", "Enter", "NumpadEnter",
        "Digit1", "Digit2", "Digit3", "Digit4", "Digit5", "Digit6", "Digit7", "Digit8", "Digit9",
    ];
    let mods = mods as u32;
    if mods & 4 != 0 { return true; }
    mods & 2 != 0 && CTRL_BLOCKED.contains(&code)
}

const INPUT_TYPES: &[&str] = &["mouse", "wheel", "key", "text", "nav"];

/// shared/remoteBrowser.ts parseViewerMessage: a viewer's message, every field checked; None for
/// anything else, which the host drops.
pub fn parse_viewer_message(raw: &str) -> Option<Value> {
    if js::length(raw) > INPUT_BYTES || raw.len() > INPUT_BYTES { return None; }
    let m = js::parse(raw)?;
    let m = m.as_object()?;
    let num = |v: Option<&Value>, min: f64, max: f64| v.and_then(Value::as_f64).filter(|x| x.is_finite() && *x >= min && *x <= max);
    // `m.k ?? 0`, then Number.isInteger.
    let int = |k: &str, min: f64, max: f64| {
        let v = m.get(k).filter(|v| !v.is_null());
        match v { None => Some(0.0), Some(v) => num(Some(v), min, max).filter(|x| x.fract() == 0.0) }
    };
    let s = |k: &str| m.get(k).and_then(Value::as_str);
    match s("t")? {
        t @ ("take-over" | "hand-back") => Some(json!({ "t": t })),
        "size" => {
            let (w, h, dpr) = (num(m.get("w"), 1.0, 10_000.0)?, num(m.get("h"), 1.0, 10_000.0)?, num(m.get("dpr"), 0.25, 8.0)?);
            Some(json!({ "t": "size", "w": n(w), "h": n(h), "dpr": n(dpr) }))
        }
        "mouse" => {
            let x = num(m.get("x"), 0.0, 10_000.0);
            let y = num(m.get("y"), 0.0, 10_000.0);
            let clicks = int("clicks", 0.0, 3.0);
            let mods = int("mods", 0.0, 15.0);
            let kind = s("kind").filter(|k| matches!(*k, "move" | "down" | "up"));
            let button = s("button").filter(|b| matches!(*b, "left" | "middle" | "right")).unwrap_or("none");
            let (x, y, clicks, mods, kind) = (x?, y?, clicks?, mods?, kind?);
            Some(json!({ "t": "mouse", "kind": kind, "x": n(x), "y": n(y), "button": button, "clicks": n(clicks), "mods": n(mods) }))
        }
        "wheel" => {
            let (x, y) = (num(m.get("x"), 0.0, 10_000.0)?, num(m.get("y"), 0.0, 10_000.0)?);
            let (dx, dy) = (num(m.get("dx"), -10_000.0, 10_000.0)?, num(m.get("dy"), -10_000.0, 10_000.0)?);
            Some(json!({ "t": "wheel", "x": n(x), "y": n(y), "dx": n(dx), "dy": n(dy) }))
        }
        "key" => {
            let kind = s("kind").filter(|k| matches!(*k, "down" | "up"))?;
            let key = s("key").filter(|k| (1..=32).contains(&js::length(k)))?;
            let code = s("code").filter(|c| c.len() <= 32 && c.bytes().all(|b| b.is_ascii_alphanumeric()))?;
            let mods = int("mods", 0.0, 15.0)?;
            if blocked_remote_key(code, mods) { return None; }
            Some(json!({ "t": "key", "kind": kind, "key": key, "code": code, "mods": n(mods) }))
        }
        "text" => {
            let text = s("text").filter(|t| (1..=TEXT_CHARS).contains(&js::length(t)))?;
            Some(json!({ "t": "text", "text": text }))
        }
        "nav" => {
            let op = s("op").filter(|o| matches!(*o, "navigate" | "back" | "forward" | "reload" | "stop"))?;
            if op != "navigate" { return Some(json!({ "t": "nav", "op": op })); }
            let url = s("url").filter(|u| !js::trim(u).is_empty() && js::length(u) <= 2048)?;
            Some(json!({ "t": "nav", "op": op, "url": url }))
        }
        _ => None,
    }
}

impl Streams {
    pub fn new() -> Self { Self::default() }

    /// What the calls since the last take caused, in order.
    pub fn take_effects(&mut self) -> Vec<Effect> { std::mem::take(&mut self.effects) }

    // ---- what happens ----

    /// Why a device may not open a stream on this tab now, or None when it may.
    pub fn admit(&self, host: &dyn Host, tab_id: &str, device_id: &str) -> Option<Refusal> {
        if !host.available() { return Some(Refusal { status: 503, code: "browser-unavailable", error: "The browser needs the PodCode desktop app on that machine." }); }
        let Some(tab) = host.tab(tab_id) else { return Some(Refusal { status: 404, code: "tab-closed", error: "That browser tab is closed." }) };
        match remote_tab_allowed(&tab, &host.agents()) {
            "not-an-agent-tab" => return Some(Refusal { status: 403, code: "not-an-agent-tab", error: "Only agents’ tabs show on other machines." }),
            "super-not-allowed" => return Some(Refusal { status: 403, code: "super-not-allowed", error: "The SuperAgent’s tabs stay on its own machine." }),
            _ => {}
        }
        let (mut on_tab, mut on_device) = (0, 0);
        for &i in self.active.values() {
            let stream = &self.arena[i];
            for socket in &stream.viewers {
                if self.viewers[socket].1.device.id != device_id { continue; }
                on_device += 1;
                if stream.tab == tab_id { on_tab += 1; }
            }
        }
        if on_tab >= PER_TAB_PER_DEVICE || on_device >= PER_DEVICE {
            return Some(Refusal { status: 429, code: "too-many-views", error: "Too many views of that machine’s tabs are open here. Close one first." });
        }
        None
    }

    /// A viewer socket the remote listener accepted (after admit).
    pub fn attach(&mut self, host: &dyn Host, tab_id: &str, device: Device, socket: SocketId) {
        let i = match self.active.get(tab_id) {
            Some(&i) => i,
            None => {
                let i = self.arena.len();
                self.arena.push(Stream {
                    tab: tab_id.to_string(), viewers: Vec::new(), started: false, size: None, start_timer: None, resize_timer: None, ack_timer: None,
                    fallback_timer: None, pending_ack: false, last_ack_at: 0.0, last_frame_at: host.now(), last_image: None, last_shot: None, shooting: false, mode: "live",
                });
                self.active.insert(tab_id.to_string(), i);
                self.arena[i].start_timer = Some(self.set_timer(TimerKind::Start(i), SIZE_WAIT_MS));
                i
            }
        };
        let device_id = device.id.clone();
        self.viewers.insert(socket, (i, Viewer { device, size: None, dropped: 0 }));
        self.arena[i].viewers.push(socket);
        // Back within 60 s: still driving.
        let timer = self.controls.get_mut(tab_id).filter(|c| c.device.id == device_id).and_then(|c| c.hand_back_timer.take());
        if let Some(timer) = timer { self.clear_timer(timer); }
        self.send_state(host, i, socket);
        if let Some(image) = self.arena[i].last_image.clone() { self.send_image(host, socket, image); }
    }

    /// A viewer's message: text, or None for a binary one (dropped).
    pub fn message(&mut self, host: &dyn Host, socket: SocketId, text: Option<&str>) {
        let Some(text) = text else { return };
        let Some(&(i, _)) = self.viewers.get(&socket) else { return };
        if let Some(message) = parse_viewer_message(text) { self.on_message(host, i, socket, message); }
    }

    /// The viewer's socket closed.
    pub fn closed(&mut self, host: &dyn Host, socket: SocketId) {
        let Some(&(i, _)) = self.viewers.get(&socket) else { return };
        self.detach(host, i, socket);
    }

    /// A frame from main's screencast for this tab: to every viewer, then acked when they can take more.
    pub fn frame(&mut self, host: &dyn Host, tab_id: &str, bytes: Vec<u8>) {
        let Some(&i) = self.active.get(tab_id) else {
            // A stream that just ended: let main's screencast stop cleanly.
            self.port("ack", tab_id, Value::Null, None);
            return;
        };
        let stream = &mut self.arena[i];
        stream.last_frame_at = host.now();
        stream.last_shot = None;
        stream.last_image = Some(bytes.clone());
        stream.pending_ack = true;
        if stream.mode != "live" {
            stream.mode = "live";
            self.broadcast_state(host, i);
        }
        for socket in self.arena[i].viewers.clone() { self.send_image(host, socket, bytes.clone()); }
        self.schedule_ack(host, i);
    }

    /// A note from main for this tab's viewers: a refused file chooser, a download.
    pub fn notice(&mut self, host: &dyn Host, tab_id: &str, text: &str) {
        let Some(&i) = self.active.get(tab_id) else { return };
        for socket in self.arena[i].viewers.clone() { self.send(host, socket, json!({ "t": "notice", "text": text })); }
    }

    /// Main's tabs changed: closed tabs end their streams, and a hand back at the host ends remote control.
    pub fn tabs_changed(&mut self, host: &dyn Host) {
        let controls: Vec<(String, u64, bool)> = self.controls.iter().map(|(t, c)| (t.clone(), c.generation, c.confirmed)).collect();
        for (tab_id, generation, confirmed) in controls {
            match host.tab(&tab_id) {
                None => self.drop_control(host, &tab_id, generation),
                // The person at this Mac handed it back (or main started over): no longer that device's.
                Some(tab) if confirmed && !truthy(tab.get("paused")) => self.drop_control(host, &tab_id, generation),
                Some(_) => {}
            }
        }
        let agents = host.agents();
        for i in self.active.values().copied().collect::<Vec<_>>() {
            let tab = host.tab(&self.arena[i].tab);
            if tab.as_ref().is_none_or(|t| remote_tab_allowed(t, &agents) != "ok") {
                for socket in self.arena[i].viewers.clone() {
                    self.send(host, socket, json!({ "t": "closed" }));
                    self.close(socket, 1000, "The tab closed.");
                }
                self.end(i);
                continue;
            }
            self.broadcast_state(host, i);
        }
    }

    /// A device was revoked: its tabs go back to their agents now, not after 60 s.
    pub fn device_revoked(&mut self, host: &dyn Host, device_id: &str) {
        let tabs: Vec<String> = self.controls.iter().filter(|(_, c)| c.device.id == device_id).map(|(t, _)| t.clone()).collect();
        for tab in tabs { self.hand_back(host, &tab); }
    }

    /// Remote access turned off: every tab back to its agent, every stream ended.
    pub fn close_all(&mut self, host: &dyn Host) {
        for tab in self.controls.keys().cloned().collect::<Vec<_>>() { self.hand_back(host, &tab); }
        for i in self.active.values().copied().collect::<Vec<_>>() {
            for socket in self.arena[i].viewers.clone() { self.close(socket, 1001, "Remote access was turned off."); }
            self.end(i);
        }
    }

    /// Dropped input per tab (counts only).
    pub fn dropped_input(&self, tab_id: &str) -> u64 {
        self.active.get(tab_id).map(|&i| self.arena[i].viewers.iter().map(|s| self.viewers[s].1.dropped).sum()).unwrap_or(0)
    }

    /// A timer this set is due.
    pub fn fire(&mut self, host: &dyn Host, id: TimerId) {
        let Some(kind) = self.timers.remove(&id) else { return };
        match kind {
            TimerKind::Start(i) => self.start(host, i),
            TimerKind::Resize(i, size) => {
                self.arena[i].resize_timer = None;
                if !self.is_active(i) { return; }
                let stream = &mut self.arena[i];
                stream.size = Some(size);
                stream.pending_ack = false;
                let tab = stream.tab.clone();
                self.pending("start", &tab, size_json(size), OpKind::Quiet);
            }
            TimerKind::Ack(i) => self.check_ack(host, i),
            TimerKind::Fallback(i) => self.fallback(host, i),
            TimerKind::HandBack(tab, generation) => {
                let Some(control) = self.controls.get_mut(&tab).filter(|c| c.generation == generation) else { return };
                control.hand_back_timer = None;
                self.hand_back(host, &tab);
            }
        }
    }

    /// A port call settled: its answer (a screenshot's bytes, or anything else), or its error's
    /// message (None for a rejection that is not an Error).
    pub fn settle(&mut self, host: &dyn Host, op: OpId, answer: Result<Option<Vec<u8>>, Option<String>>) {
        let Some(kind) = self.ops.remove(&op) else { return };
        match kind {
            OpKind::Quiet => {}
            OpKind::Start(i) => {
                // Main refused (the tab closed, or it is not an agent's): nothing to show.
                if answer.is_ok() || !self.is_active(i) { return; }
                for socket in self.arena[i].viewers.clone() {
                    self.send(host, socket, json!({ "t": "closed" }));
                    self.close(socket, 1000, "The tab cannot be shown.");
                }
                self.end(i);
            }
            OpKind::Input { socket, nav } => {
                // A refused address or a gone tab: say so to the one driving. Other failures stay quiet.
                if let (Err(message), true) = (answer, nav) {
                    self.send(host, socket, json!({ "t": "notice", "text": message.unwrap_or_else(|| "That did not work.".into()) }));
                }
            }
            OpKind::Shot(i) => {
                if let Ok(Some(bytes)) = answer { self.shot_taken(host, i, bytes); }
                self.arena[i].shooting = false;
            }
            OpKind::TakeOver { tab, generation, socket } => self.taken_over(host, &tab, generation, socket, answer.err()),
            OpKind::Release(tab) => {
                self.releasing.shift_remove(&tab);
                if let Some(&i) = self.active.get(&tab) { self.broadcast_state(host, i); }
            }
        }
    }

    // ---- viewers' messages ----

    fn on_message(&mut self, host: &dyn Host, i: usize, socket: SocketId, message: Value) {
        let t = message["t"].as_str().unwrap_or("").to_string();
        let tab = self.arena[i].tab.clone();
        let device = self.viewers[&socket].1.device.id.clone();
        let driving = self.controls.get(&tab).is_some_and(|c| c.device.id == device);
        match t.as_str() {
            "size" => {
                let size = (message["w"].as_f64().unwrap(), message["h"].as_f64().unwrap(), message["dpr"].as_f64().unwrap());
                self.viewers.get_mut(&socket).unwrap().1.size = Some(size);
                self.resized(host, i, Some(socket));
            }
            "take-over" => self.take_over(host, i, socket),
            "hand-back" => if driving { self.hand_back(host, &tab) },
            _ if INPUT_TYPES.contains(&t.as_str()) => {
                if !driving {
                    self.viewers.get_mut(&socket).unwrap().1.dropped += 1;
                    return;
                }
                self.pending("input", &tab, message, OpKind::Input { socket, nav: t == "nav" });
            }
            _ => {}
        }
    }

    fn take_over(&mut self, host: &dyn Host, i: usize, socket: SocketId) {
        let tab_id = self.arena[i].tab.clone();
        let device = self.viewers[&socket].1.device.clone();
        let current = self.controls.get(&tab_id).map(|c| c.device.id.clone());
        if current.as_deref() == Some(device.id.as_str()) {
            self.send_state(host, i, socket);
            return;
        }
        let Some(tab) = host.tab(&tab_id) else { return };
        if current.is_some() || (truthy(tab.get("paused")) && !self.releasing.contains(&tab_id)) {
            let text = if current.is_some() { "Another machine has this tab now. It goes back to its agent when they hand it back." } else { "Someone on that machine has this tab now. Wait for them to hand it back." };
            self.send(host, socket, json!({ "t": "notice", "text": text }));
            return;
        }
        self.generations += 1;
        let generation = self.generations;
        let name = device.name.clone();
        self.controls.insert(tab_id.clone(), Control { generation, device, confirmed: false, hand_back_timer: None });
        self.broadcast_state(host, i);
        self.pending("control", &tab_id.clone(), json!(name), OpKind::TakeOver { tab: tab_id, generation, socket });
    }

    /// The pause for a take over settled: confirmed, or refused.
    fn taken_over(&mut self, host: &dyn Host, tab: &str, generation: u64, socket: SocketId, refused: Option<Option<String>>) {
        let ours = self.controls.get(tab).is_some_and(|c| c.generation == generation);
        match refused {
            None => {
                if !ours { return; } // handed back meanwhile
                self.controls.get_mut(tab).unwrap().confirmed = true;
                if let Some((w, h, _)) = self.viewers[&socket].1.size { self.port("viewport", tab, json!({ "w": n(w), "h": n(h) }), None); }
            }
            Some(message) => {
                if ours { self.controls.shift_remove(tab); }
                self.send(host, socket, json!({ "t": "notice", "text": message.unwrap_or_else(|| "Could not take over that tab.".into()) }));
            }
        }
        if let Some(&i) = self.active.get(tab) { self.broadcast_state(host, i); }
    }

    /// The tab goes back to its agent, there and on every viewer.
    fn hand_back(&mut self, host: &dyn Host, tab: &str) {
        let Some(generation) = self.controls.get(tab).map(|c| c.generation) else { return };
        self.releasing.insert(tab.to_string());
        self.drop_control(host, tab, generation);
        self.pending("control", tab, Value::Null, OpKind::Release(tab.to_string()));
    }

    fn drop_control(&mut self, host: &dyn Host, tab: &str, generation: u64) {
        // Its hand-back timer goes with it, whichever control holds the tab now.
        let timer = self.controls.get_mut(tab).filter(|c| c.generation == generation).and_then(|c| c.hand_back_timer.take());
        if let Some(timer) = timer { self.clear_timer(timer); }
        if self.controls.get(tab).is_some_and(|c| c.generation == generation) { self.controls.shift_remove(tab); }
        if let Some(&i) = self.active.get(tab) { self.broadcast_state(host, i); }
    }

    fn detach(&mut self, host: &dyn Host, i: usize, socket: SocketId) {
        let Some(at) = self.arena[i].viewers.iter().position(|s| *s == socket) else { return };
        self.arena[i].viewers.remove(at);
        let tab = self.arena[i].tab.clone();
        let device = self.viewers[&socket].1.device.id.clone();
        let still_there = self.arena[i].viewers.iter().any(|s| self.viewers[s].1.device.id == device);
        let waiting = self.controls.get(&tab).filter(|c| c.device.id == device && !still_there && c.hand_back_timer.is_none()).map(|c| c.generation);
        if let Some(generation) = waiting {
            let timer = self.set_timer(TimerKind::HandBack(tab.clone(), generation), HAND_BACK_MS);
            self.controls.get_mut(&tab).unwrap().hand_back_timer = Some(timer);
        }
        if self.arena[i].viewers.is_empty() { self.end(i) } else { self.resized(host, i, None) }
    }

    // ---- the screencast ----

    fn is_active(&self, i: usize) -> bool { self.active.get(&self.arena[i].tab) == Some(&i) }

    fn sizes(&self, i: usize) -> Vec<(f64, f64, f64)> { self.arena[i].viewers.iter().filter_map(|s| self.viewers[s].1.size).collect() }

    fn start(&mut self, host: &dyn Host, i: usize) {
        if !self.is_active(i) { return; }
        if let Some(timer) = self.arena[i].start_timer.take() { self.clear_timer(timer); }
        let (w, h) = stream_size(&self.sizes(i));
        let stream = &mut self.arena[i];
        stream.size = Some(Size { w, h });
        stream.started = true;
        stream.last_frame_at = host.now();
        let tab = stream.tab.clone();
        self.pending("start", &tab, size_json(Size { w, h }), OpKind::Start(i));
        self.arm_fallback(i);
    }

    fn resized(&mut self, host: &dyn Host, i: usize, socket: Option<SocketId>) {
        if !self.arena[i].started {
            if socket.is_some() { self.start(host, i); }
            return;
        }
        let tab = self.arena[i].tab.clone();
        if let Some(socket) = socket {
            let viewer = &self.viewers[&socket].1;
            let confirmed = self.controls.get(&tab).is_some_and(|c| c.confirmed && c.device.id == viewer.device.id);
            if let (true, Some((w, h, _))) = (confirmed, viewer.size) { self.port("viewport", &tab, json!({ "w": n(w), "h": n(h) }), None); }
        }
        let (w, h) = stream_size(&self.sizes(i));
        if self.arena[i].size.is_some_and(|s| s.w == w && s.h == h) { return; }
        if let Some(timer) = self.arena[i].resize_timer.take() { self.clear_timer(timer); }
        self.arena[i].resize_timer = Some(self.set_timer(TimerKind::Resize(i, Size { w, h }), RESIZE_MS));
    }

    fn full(&self, host: &dyn Host, socket: SocketId) -> bool { self.open(host, socket) && host.buffered(socket) >= VIEWER_BUFFER }

    /// Ack once at least 66 ms have passed since the last and every viewer has room; check again until then.
    fn schedule_ack(&mut self, host: &dyn Host, i: usize) {
        if self.arena[i].ack_timer.is_some() { return; }
        self.check_ack(host, i);
    }

    fn check_ack(&mut self, host: &dyn Host, i: usize) {
        self.arena[i].ack_timer = None;
        if !self.is_active(i) || !self.arena[i].pending_ack { return; }
        let now = host.now();
        let wait = self.arena[i].last_ack_at + MIN_ACK_MS - now;
        let full = self.arena[i].viewers.iter().any(|s| self.full(host, *s));
        if wait <= 0.0 && !full {
            let stream = &mut self.arena[i];
            stream.pending_ack = false;
            stream.last_ack_at = now;
            let tab = stream.tab.clone();
            self.port("ack", &tab, Value::Null, None);
            return;
        }
        self.arena[i].ack_timer = Some(self.set_timer(TimerKind::Ack(i), if full { DRAIN_POLL_MS } else { wait.max(1.0) }));
    }

    fn arm_fallback(&mut self, i: usize) {
        self.arena[i].fallback_timer = Some(self.set_timer(TimerKind::Fallback(i), FALLBACK_MS));
    }

    /// Every 2 s: when no frame came for 2 s, a screenshot.
    fn fallback(&mut self, host: &dyn Host, i: usize) {
        if !self.is_active(i) { return; }
        self.arm_fallback(i);
        if self.arena[i].shooting || host.now() - self.arena[i].last_frame_at < FALLBACK_MS { return; }
        if self.arena[i].viewers.iter().all(|s| self.full(host, *s)) { return; }
        self.arena[i].shooting = true;
        let (w, h) = self.arena[i].size.map(|s| (s.w, s.h)).unwrap_or_else(|| stream_size(&[]));
        let tab = self.arena[i].tab.clone();
        self.pending("shot", &tab, size_json(Size { w, h }), OpKind::Shot(i));
    }

    /// A screenshot came: sent only when it changed, and the stream shows as screenshots once one did.
    fn shot_taken(&mut self, host: &dyn Host, i: usize, bytes: Vec<u8>) {
        if !self.is_active(i) { return; }
        // A frame came while the screenshot was taken: the screencast is fine.
        if host.now() - self.arena[i].last_frame_at < FALLBACK_MS { return; }
        let hash: [u8; 20] = Sha1::digest(&bytes).into();
        if self.arena[i].last_shot == Some(hash) { return; }
        let changed = self.arena[i].last_shot.is_some();
        self.arena[i].last_shot = Some(hash);
        self.arena[i].last_image = Some(bytes.clone());
        if changed && self.arena[i].mode != "screenshots" {
            self.arena[i].mode = "screenshots";
            self.broadcast_state(host, i);
        }
        for socket in self.arena[i].viewers.clone() {
            if host.buffered(socket) < VIEWER_BUFFER { self.send_image(host, socket, bytes.clone()); }
        }
    }

    fn end(&mut self, i: usize) {
        if !self.is_active(i) { return; }
        let tab = self.arena[i].tab.clone();
        self.active.shift_remove(&tab);
        let stream = &self.arena[i];
        for timer in [stream.start_timer, stream.resize_timer, stream.ack_timer, stream.fallback_timer].into_iter().flatten() { self.clear_timer(timer); }
        self.arena[i].last_image = None;
        if self.arena[i].started { self.pending("stop", &tab, Value::Null, OpKind::Quiet); }
    }

    // ---- sending ----

    fn controller(&self, tab_id: &str, socket: SocketId, tab: &Value) -> Value {
        if let Some(control) = self.controls.get(tab_id) {
            return json!(if control.device.id == self.viewers[&socket].1.device.id { "you" } else { "device" });
        }
        if truthy(tab.get("paused")) && !self.releasing.contains(tab_id) { json!("host") } else { Value::Null }
    }

    fn send_state(&mut self, host: &dyn Host, i: usize, socket: SocketId) {
        let tab_id = self.arena[i].tab.clone();
        let Some(tab) = host.tab(&tab_id) else { return };
        let mut message = Map::new();
        message.insert("t".into(), json!("state"));
        message.insert("tab".into(), remote_tab_state(&tab));
        message.insert("controller".into(), self.controller(&tab_id, socket, &tab));
        message.insert("stream".into(), json!(self.arena[i].mode));
        self.send(host, socket, Value::Object(message));
    }

    fn broadcast_state(&mut self, host: &dyn Host, i: usize) {
        for socket in self.arena[i].viewers.clone() { self.send_state(host, i, socket); }
    }

    fn open(&self, host: &dyn Host, socket: SocketId) -> bool { host.socket_open(socket) && !self.closing.contains(&socket) }

    fn send(&mut self, host: &dyn Host, socket: SocketId, message: Value) {
        if self.open(host, socket) { self.effects.push(Effect::Text { socket, text: js::stringify(&message) }); }
    }

    fn send_image(&mut self, host: &dyn Host, socket: SocketId, bytes: Vec<u8>) {
        if self.open(host, socket) { self.effects.push(Effect::Binary { socket, bytes }); }
    }

    fn close(&mut self, socket: SocketId, code: u16, reason: &str) {
        self.closing.insert(socket);
        self.effects.push(Effect::Close { socket, code, reason: reason.to_string() });
    }

    fn port(&mut self, call: &'static str, tab: &str, args: Value, op: Option<OpId>) {
        self.effects.push(Effect::Port { call, tab: tab.to_string(), args, op });
    }

    fn pending(&mut self, call: &'static str, tab: &str, args: Value, kind: OpKind) {
        self.next_op += 1;
        let op = self.next_op;
        self.ops.insert(op, kind);
        self.port(call, tab, args, Some(op));
    }

    fn set_timer(&mut self, kind: TimerKind, ms: f64) -> TimerId {
        self.next_timer += 1;
        let id = self.next_timer;
        self.timers.insert(id, kind);
        self.effects.push(Effect::SetTimer { id, ms });
        id
    }

    fn clear_timer(&mut self, id: TimerId) {
        self.timers.remove(&id);
        self.effects.push(Effect::ClearTimer { id });
    }
}

fn size_json(size: Size) -> Value { json!({ "maxWidth": n(size.w), "maxHeight": n(size.h) }) }

#[cfg(test)]
#[path = "browser_streams_tests.rs"]
mod tests;
