//! R13 (ACH-451): paired devices' live views of the agents' browser tabs, run by the core. The state
//! machine is podcode_core::browser_streams (ACH-375, replayed against server/browserStreams.ts's
//! trace); this carries out what it asks, as server/remoteServer.ts and BrowserStreams' own timers
//! and sockets did:
//!
//! - a viewer's socket (`/ws/browser/<tab>` on the remote listener, families/remote.rs): what the
//!   streams send it goes out in order, its bytes waiting are counted (bufferedAmount), and what it
//!   sends comes back here;
//! - the port to main: `browser:stream` asks over the core's own browser bridge (BrowserBridge::stream,
//!   bridgeStreamPort), each settled when main answers; `ack` and `viewport` are not waited for;
//! - the timers: a tokio sleep each, cleared when the streams say so;
//! - main's frames and notices (core/browser_bridge.rs) come here, no longer relayed to TypeScript.
//!
//! The streams run under one lock, never held across an await: each call takes the lock, runs, takes
//! the effects, lets go, then carries them out. The agents the streams ask about are the core's, read
//! by the async calls before they lock (a timer reads the last list read).
use super::runtime::Runtime;
use podcode_core::browser_streams::{Device, Effect, Host, Refusal, SocketId, Streams, TimerId};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::{protocol::{frame::coding::CloseCode, CloseFrame}, Message};

/// What a viewer's socket writes, and what it has waiting.
struct Viewer {
    outbox: mpsc::UnboundedSender<Message>,
    /// Bytes handed to the socket and not yet written (bufferedAmount).
    buffered: Arc<AtomicU64>,
    open: Arc<AtomicBool>,
}

#[derive(Default)]
struct Inner {
    streams: Streams,
    viewers: HashMap<SocketId, Viewer>,
    timers: HashMap<TimerId, tokio::task::JoinHandle<()>>,
    /// The core's agents as last read (TabOwner: id and role).
    agents: Vec<Value>,
}

/// The core's live streams (Runtime::streams).
#[derive(Default)]
pub struct LiveStreams {
    inner: Mutex<Inner>,
    next_socket: AtomicU64,
}

/// What the streams may ask while one call runs.
struct LiveHost<'a> {
    core: &'a Runtime,
    viewers: &'a HashMap<SocketId, Viewer>,
    agents: &'a [Value],
}

impl Host for LiveHost<'_> {
    fn now(&self) -> f64 { super::wakeups::now_ms() }
    fn tab(&self, id: &str) -> Option<Value> { self.core.browser.tab(id) }
    fn agents(&self) -> Vec<Value> { self.agents.to_vec() }
    fn available(&self) -> bool { self.core.browser.available() }
    fn socket_open(&self, socket: SocketId) -> bool { self.viewers.get(&socket).is_some_and(|v| v.open.load(Ordering::SeqCst)) }
    fn buffered(&self, socket: SocketId) -> u64 { self.viewers.get(&socket).map_or(0, |v| v.buffered.load(Ordering::SeqCst)) }
}

/// The agents as TabOwner: their id and role.
async fn agents(core: &Runtime) -> Vec<Value> {
    core.store.lock().await.agents().map(|a| serde_json::json!({ "id": a.get("id"), "role": a.get("role") })).collect()
}

impl LiveStreams {
    /// Runs one call on the streams, then what it caused.
    fn run(&self, core: &Arc<Runtime>, call: impl FnOnce(&mut Streams, &dyn Host)) {
        let effects = {
            let mut inner = self.inner.lock().unwrap();
            let Inner { streams, viewers, agents, .. } = &mut *inner;
            call(streams, &LiveHost { core, viewers, agents });
            streams.take_effects()
        };
        self.apply(core, effects);
    }

    fn apply(&self, core: &Arc<Runtime>, effects: Vec<Effect>) {
        for effect in effects {
            match effect {
                Effect::Text { socket, text } => self.send(socket, Message::text(text)),
                Effect::Binary { socket, bytes } => self.send(socket, Message::binary(bytes)),
                Effect::Close { socket, code, reason } => {
                    let viewer = self.inner.lock().unwrap().viewers.get(&socket).map(|v| (v.outbox.clone(), v.open.clone()));
                    if let Some((outbox, open)) = viewer {
                        open.store(false, Ordering::SeqCst);
                        let _ = outbox.send(Message::Close(Some(CloseFrame { code: CloseCode::from(code), reason: reason.into() })));
                    }
                }
                Effect::Port { call, tab, args, op } => {
                    let core = core.clone();
                    tokio::spawn(async move {
                        // server/browserStreams.ts bridgeStreamPort adapts the state machine's
                        // arguments to Electron's wire envelope (ACH-470).
                        let args = match call {
                            "control" => serde_json::json!({ "takenBy": args }),
                            "input" => serde_json::json!({ "input": args }),
                            "ack" | "stop" => serde_json::json!({}),
                            _ => args,
                        };
                        let answer = core.browser.stream(call, &tab, args).await;
                        let Some(op) = op else { return };
                        // bridgeStreamPort: a screenshot is its base64 data, or null; other answers are not read.
                        let settled = match answer {
                            Ok(result) if call == "shot" => Ok(result.get("data").and_then(Value::as_str).map(podcode_core::machines::route::node_base64)),
                            Ok(_) => Ok(None),
                            Err(message) => Err(Some(message)),
                        };
                        let streams = core.streams.clone();
                        streams.run(&core, |s, h| s.settle(h, op, settled));
                    });
                }
                Effect::SetTimer { id, ms } => {
                    let core_for_timer = core.clone();
                    let timer = tokio::spawn(async move {
                        tokio::time::sleep(std::time::Duration::from_millis(ms.max(0.0) as u64)).await;
                        let streams = core_for_timer.streams.clone();
                        // Streams allocates monotonically increasing TimerIds for its whole life;
                        // this callback cannot remove a newer timer. Pinned by ACH-470's lifecycle test.
                        streams.inner.lock().unwrap().timers.remove(&id);
                        streams.run(&core_for_timer, |s, h| s.fire(h, id));
                    });
                    if let Some(old) = self.inner.lock().unwrap().timers.insert(id, timer) { old.abort(); }
                }
                Effect::ClearTimer { id } => {
                    if let Some(timer) = self.inner.lock().unwrap().timers.remove(&id) { timer.abort(); }
                }
            }
        }
    }

    fn send(&self, socket: SocketId, message: Message) {
        let inner = self.inner.lock().unwrap();
        let Some(viewer) = inner.viewers.get(&socket).filter(|v| v.open.load(Ordering::SeqCst)) else { return };
        viewer.buffered.fetch_add(message.len() as u64, Ordering::SeqCst);
        if viewer.outbox.send(message).is_err() { viewer.open.store(false, Ordering::SeqCst); }
    }

    /// Why this device may not open a stream on the tab now, or None (BrowserStreams.admit).
    pub async fn admit(&self, core: &Arc<Runtime>, tab: &str, device: &str) -> Option<Refusal> {
        let agents = agents(core).await;
        let mut inner = self.inner.lock().unwrap();
        inner.agents = agents;
        let Inner { streams, viewers, agents, .. } = &*inner;
        streams.admit(&LiveHost { core, viewers, agents }, tab, device)
    }

    /// A viewer's socket opened on a tab: its id, and what to write to it with its bytes waiting
    /// and whether it is still open (the socket's own task writes them; see [`serve`]).
    pub async fn attach(self: &Arc<Self>, core: &Arc<Runtime>, tab: &str, device: Device) -> (SocketId, mpsc::UnboundedReceiver<Message>, Arc<AtomicU64>, Arc<AtomicBool>) {
        let agents = agents(core).await;
        let socket = self.next_socket.fetch_add(1, Ordering::SeqCst) + 1;
        let (outbox, rx) = mpsc::unbounded_channel();
        let (buffered, open) = (Arc::new(AtomicU64::new(0)), Arc::new(AtomicBool::new(true)));
        {
            let mut inner = self.inner.lock().unwrap();
            inner.agents = agents;
            inner.viewers.insert(socket, Viewer { outbox, buffered: buffered.clone(), open: open.clone() });
        }
        self.run(core, |s, h| s.attach(h, tab, device, socket));
        (socket, rx, buffered, open)
    }

    /// What a viewer sent: its text, or None for anything else.
    pub fn message(&self, core: &Arc<Runtime>, socket: SocketId, text: Option<&str>) {
        self.run(core, |s, h| s.message(h, socket, text));
    }

    /// A viewer's socket closed.
    pub fn closed(&self, core: &Arc<Runtime>, socket: SocketId) {
        if let Some(viewer) = self.inner.lock().unwrap().viewers.get(&socket) { viewer.open.store(false, Ordering::SeqCst); }
        self.run(core, |s, h| s.closed(h, socket));
        self.inner.lock().unwrap().viewers.remove(&socket);
    }

    /// A screencast frame from main.
    pub fn frame(&self, core: &Arc<Runtime>, tab: &str, bytes: Vec<u8>) {
        self.run(core, |s, h| s.frame(h, tab, bytes));
    }

    /// A note from main for a tab's viewers.
    pub fn notice(&self, core: &Arc<Runtime>, tab: &str, text: &str) {
        self.run(core, |s, h| s.notice(h, tab, text));
    }

    /// Main's tabs or the agents changed: a stream whose tab is gone, or no longer an agent's, ends.
    pub async fn tabs_changed(&self, core: &Arc<Runtime>) {
        let agents = agents(core).await;
        self.inner.lock().unwrap().agents = agents;
        self.run(core, |s, h| s.tabs_changed(h));
    }

    /// A device was revoked: its tabs are handed back and its sockets close.
    pub fn device_revoked(&self, core: &Arc<Runtime>, device: &str) {
        self.run(core, |s, h| s.device_revoked(h, device));
    }

    /// The remote listener stopped: every stream ends.
    pub fn close_all(&self, core: &Arc<Runtime>) {
        self.run(core, |s, h| s.close_all(h));
    }
}

/// shared/remoteBrowser.ts STREAM.maxPayload: a viewer sends only small JSON.
pub const MAX_PAYLOAD: usize = 64 * 1024;

/// One viewer's socket, until it closes: what the streams send goes out, what it sends goes in.
pub async fn serve<S>(core: Arc<Runtime>, socket: tokio_tungstenite::WebSocketStream<S>, id: SocketId, mut out: mpsc::UnboundedReceiver<Message>, buffered: Arc<AtomicU64>, cancel: Arc<tokio::sync::Notify>)
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    use futures_util::{SinkExt, StreamExt};
    let (mut sink, mut stream) = socket.split();
    loop {
        tokio::select! {
            next = out.recv() => match next {
                Some(message) => {
                    let (len, closing) = (message.len() as u64, matches!(message, Message::Close(_)));
                    let sent = sink.send(message).await;
                    buffered.fetch_sub(len.min(buffered.load(Ordering::SeqCst)), Ordering::SeqCst);
                    if sent.is_err() || closing { break }
                }
                None => break,
            },
            incoming = stream.next() => match incoming {
                Some(Ok(Message::Text(text))) => core.streams.message(&core, id, Some(text.as_str())),
                Some(Ok(Message::Binary(_))) => core.streams.message(&core, id, None),
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                Some(Ok(_)) => {}
            },
            _ = cancel.notified() => break,
        }
    }
    core.streams.closed(&core, id);
    let _ = sink.close().await;
}

#[cfg(test)]
#[path = "browser_live_tests.rs"]
mod tests;
