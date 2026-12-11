//! R13b (ACH-445): server/browserBridge.ts in podcode-core. Under "core": "rust" the core serves
//! `/browser-bridge` itself, Electron main's end of the browser bridge (electron/bridge.ts, protocol
//! v2), and answers the agents' browser_* tool calls through it (manager.ts browserTool).
//!
//! - **The socket.** A local Host, no Origin (main sends none; a web page always does) and the token
//!   main holds, compared in constant time; anything else is refused before the handshake (a bare
//!   403 and the connection closed, where TypeScript destroys the socket: main retries either way).
//!   The core pings once the socket opens, as main may say hello before it listens.
//! - **The token (ACH-397, ACH-476).** Main hands it to the core with its acknowledgement of the
//!   core's keys, over the desktop channel, and the core takes no other ([`BrowserBridge::set_token`]).
//!   A core main did not start with no TypeScript server behind it (the server mode with "server":
//!   "none", a contract run's stand-in) writes its own to the data folder for main to read, as
//!   TypeScript does ([`write_own_token`]). Otherwise, a core behind a TypeScript server main did not
//!   start (`npm run dev`) asks TypeScript for the token it wrote, over the run-key lane
//!   ([`TOKEN_ROUTE`], TypeScript's own port), and keeps it; a token that differs from the one kept is
//!   checked against a fresh read, at most once per 3 s, as TypeScript writes a new one each start.
//! - **What main says.** `browser:hello` makes the browser available; `browser:tabs` replaces the
//!   tabs and `browser:event` opens, changes or closes one, and paired devices are sent their part
//!   (remoteServer.ts onTabs); `browser:response` answers an ask. The newest connection wins: asks
//!   over an older one fail, as do those open when it closes, and one main leaves for 45 s.
//! - **Paired devices' live views** (screencast frames, notices and the stream ops) are the core's
//!   own since ACH-451: main's frames and notices go to core/browser_live.rs, and its stream ops
//!   are asks over this bridge (BrowserBridge::stream). Nothing is relayed to TypeScript.
//! - **What the core sends main** ([`Outbox`], ACH-478) goes in one of two lanes. Control, the
//!   agents' tool requests and agent-removed notices, is never dropped. Bulk, a paired device's
//!   stream ops and the hello ping, keeps the newest 16 when main stalls, and each drop is logged
//!   (ACH-462). Control goes first.
//! - **The tools.** browserTool's checks, in its order: the arguments as zod reads them (400), a
//!   plan-only agent's writes (403), scripts while Settings has them off (403), an address the
//!   browser may open (400: never PodCode itself, on the front door's port or TypeScript's), a
//!   screenshot's file in the agent's home; then main's answer, a console one compacted
//!   ([`compact_console`]), or its refusal as a 409 with main's text.
//!
//! Under "core": "ts" none of this runs: the front door forwards `/browser-bridge` to TypeScript.

use super::comms::{CommsService, CommsTool};
use super::runtime::{Runtime, Service};
use crate::family::{is_local_host, same, Context};
use crate::proxy::{self, full, Body};
use crate::state::js as record;
use crate::state::mailbox::MailError;
use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use http_body_util::{BodyExt, Full, Limited};
use hyper::{body::Incoming, header, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use indexmap::{IndexMap, IndexSet};
use podcode_core::js;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::sync::{broadcast, mpsc, oneshot};
use tokio_tungstenite::tungstenite::{
    protocol::{Role, WebSocketConfig},
    Message,
};
use tokio_tungstenite::WebSocketStream;

/// Where main connects (electron/bridge.ts).
pub const BRIDGE_PATH: &str = "/browser-bridge";
/// The header main's token comes in (server/browserBridge.ts BRIDGE_HEADER).
pub const BRIDGE_HEADER: &str = "x-podcode-bridge";
/// TypeScript's answer with the token main uses (server/coreBrowser.ts), on its own port, the run key only.
pub const TOKEN_ROUTE: &str = "/api/internal/browser/bridge-token";
/// The token's file in the data folder, for a main that did not start the server (browserBridge.ts BRIDGE_TOKEN_FILE).
pub const TOKEN_FILE: &str = "browser-bridge.token";
pub const BROWSER_UNAVAILABLE: &str = "The browser needs the PodCode desktop app.";
const REPLACED: &str = "The browser connection was replaced. Try again.";
const CLOSED: &str = "The desktop app closed the browser connection. Try again.";
const NO_ANSWER_TEXT: &str = "The browser could not do that.";
/// Ops that change a page or run code in it; plan-only agents may not use them (BROWSER_WRITE_OPS).
pub const WRITE_OPS: [&str; 5] = ["click", "type", "press", "eval", "close"];
/// app.ts's bridgeWss maxPayload.
const MAX_PAYLOAD: usize = 4 * 1024 * 1024;
/// How long an ask waits for main (BrowserBridge's default timeoutMs).
const ANSWER_TIME: Duration = Duration::from_secs(45);
/// Bound refused-token lookups, including distinct guesses and an unavailable TS server (ACH-462).
const TOKEN_REFRESH_TIME: Duration = Duration::from_secs(3);
const PING: &str = r#"{"type":"browser:ping"}"#;
/// About 12k characters of console per call (CONSOLE_BUDGET).
pub const CONSOLE_BUDGET: usize = 12_000;

/// What the core sends main on one connection, in two lanes (ACH-478). Control is the agents' tool
/// requests and agent-removed notices: never dropped, and its own volume is bounded by the agents'
/// asks (each waits for its answer) and removals. Bulk is a paired device's stream ops and the
/// hello ping: a stalled main keeps the newest [`QUEUE_CAPACITY`] of those, each drop logged.
#[derive(Clone)]
pub struct Outbox {
    control: mpsc::UnboundedSender<Message>,
    bulk: broadcast::Sender<Message>,
}

/// Which lane a message to main goes in.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Queue {
    Control,
    Bulk,
}

impl Outbox {
    /// Queues a message for main; false when the connection is gone.
    fn send(&self, queue: Queue, message: Message) -> bool {
        match queue {
            Queue::Control => self.control.send(message).is_ok(),
            Queue::Bulk => self.bulk.send(message).is_ok(),
        }
    }
}

/// The receiving end of an [`Outbox`]: what the socket writes to main.
pub struct Inbox {
    control: mpsc::UnboundedReceiver<Message>,
    bulk: broadcast::Receiver<Message>,
}

/// A stalled main retains the newest 16 queued bulk messages.
/// Use a power of two because broadcast rounds its ring capacity up (ACH-462).
const QUEUE_CAPACITY: usize = 16;

pub(crate) fn outbox() -> (Outbox, Inbox) {
    let (control, control_rx) = mpsc::unbounded_channel();
    let (bulk, bulk_rx) = broadcast::channel(QUEUE_CAPACITY);
    (Outbox { control, bulk }, Inbox { control: control_rx, bulk: bulk_rx })
}

/// The next message for main: control first, so a tool request or a removal never waits behind
/// (or falls out with) the bulk lane. None once the connection's outbox is gone.
pub(crate) async fn next_queued(inbox: &mut Inbox, peer: &str) -> Option<Message> {
    loop {
        if let Ok(message) = inbox.control.try_recv() {
            return Some(message);
        }
        tokio::select! {
            biased;
            control = inbox.control.recv() => return control,
            bulk = inbox.bulk.recv() => match bulk {
                Ok(message) => return Some(message),
                Err(broadcast::error::RecvError::Closed) => return None,
                Err(broadcast::error::RecvError::Lagged(count)) => dropped_messages(peer, count),
            },
        }
    }
}

fn dropped_messages(peer: &str, count: u64) {
    eprintln!("[browser-bridge] dropped {count} oldest queued bulk messages for {peer}");
}

/// What changed in main's tabs: `opened` is a tab an agent (or a page's new window) just opened.
#[derive(Debug, Default, PartialEq)]
pub struct TabsChange {
    pub opened: Option<String>,
}

/// What a message from main did.
#[derive(Debug, PartialEq)]
pub enum Received {
    /// Not from the connection in use: nothing happens, and TypeScript is not told.
    Stale,
    /// The answer to one of the core's own asks.
    Answer,
    /// Anything else (a notice, a hello, a stray answer): `Some` when the tabs changed.
    Seen(Option<TabsChange>),
}

struct Ask {
    answer: oneshot::Sender<Result<Value, String>>,
    connection: u64,
}

#[derive(Default)]
struct State {
    /// The connection in use and its outbox; None while main is away.
    connection: Option<(u64, Outbox)>,
    ready: bool,
    asks: HashMap<String, Ask>,
    /// Main's tabs as it last said; empty while main is away.
    tabs: IndexMap<String, Value>,
    next: u64,
}

impl State {
    /// Fails every ask sent over `connection` with `reason`.
    fn drop_asks(&mut self, connection: u64, reason: &str) {
        let gone: Vec<String> = self.asks.iter().filter(|(_, ask)| ask.connection == connection).map(|(id, _)| id.clone()).collect();
        for id in gone {
            if let Some(ask) = self.asks.remove(&id) {
                let _ = ask.answer.send(Err(reason.to_string()));
            }
        }
    }
}

/// The core's end of the browser bridge: one per core (Runtime::browser).
pub struct BrowserBridge {
    state: Mutex<State>,
    answer_time: Duration,
    /// The token main uses: handed over or written here (fixed), or as TypeScript last said.
    token: Mutex<TokenCache>,
    /// One lookup at a time; other guesses are refused without waiting on its network request.
    token_refresh: tokio::sync::Mutex<()>,
    /// TypeScript's own port: a page there is PodCode too.
    upstream: OnceLock<u16>,
}

#[derive(Default)]
struct TokenCache {
    kept: Option<String>,
    next_read: Option<Instant>,
    /// Main handed `kept` over the desktop channel, or this core wrote it (ACH-476): the only token
    /// accepted from then on, and TypeScript is never asked.
    fixed: bool,
}

impl Default for BrowserBridge {
    fn default() -> Self {
        BrowserBridge::new(ANSWER_TIME)
    }
}

/// A tab as main reports one (BrowserTabState): an id, and an agent's id or null.
fn is_tab(value: &Value) -> bool {
    value.get("id").and_then(Value::as_str).is_some_and(|id| !id.is_empty()) && value.get("agentId").is_some_and(|agent| agent.is_null() || agent.is_string())
}

impl BrowserBridge {
    pub fn new(answer_time: Duration) -> BrowserBridge {
        BrowserBridge { state: Mutex::default(), answer_time, token: Mutex::default(), token_refresh: tokio::sync::Mutex::default(), upstream: OnceLock::new() }
    }

    /// TypeScript's port, once the front door knows it.
    pub fn set_upstream(&self, port: u16) {
        let _ = self.upstream.set(port);
    }

    pub fn upstream(&self) -> Option<u16> {
        self.upstream.get().copied().filter(|port| *port != 0)
    }

    /// A new connection to main: the newest wins, and asks over an older one fail. Its id, for
    /// [`BrowserBridge::receive`] and [`BrowserBridge::detach`].
    pub fn connect(&self, outbox: Outbox) -> u64 {
        let mut state = self.state.lock().unwrap();
        if let Some((old, _)) = state.connection.take() {
            state.drop_asks(old, REPLACED);
        }
        state.next += 1;
        let id = state.next;
        state.connection = Some((id, outbox));
        state.ready = false;
        id
    }

    /// The connection closed: its asks fail, and if it was the one in use, main's tabs are gone.
    /// True when the tabs changed (they were not empty).
    pub fn detach(&self, connection: u64) -> bool {
        let mut state = self.state.lock().unwrap();
        if !state.connection.as_ref().is_some_and(|(id, _)| *id == connection) {
            return false;
        }
        state.drop_asks(connection, CLOSED);
        state.connection = None;
        state.ready = false;
        if state.tabs.is_empty() {
            return false;
        }
        state.tabs.clear();
        true
    }

    fn in_use(&self, connection: u64) -> bool {
        self.state.lock().unwrap().connection.as_ref().is_some_and(|(id, _)| *id == connection)
    }

    /// Every tab main has now.
    pub fn tab_list(&self) -> Vec<Value> {
        self.state.lock().unwrap().tabs.values().cloned().collect()
    }

    /// One of main's tabs, as it last said (BrowserBridge.tab).
    pub fn tab(&self, id: &str) -> Option<Value> {
        self.state.lock().unwrap().tabs.get(id).cloned()
    }

    /// Whether main is there to do browser ops (BrowserBridge.available: ready, with a connection).
    pub fn available(&self) -> bool {
        let state = self.state.lock().unwrap();
        state.ready && state.connection.is_some()
    }

    /// Asks main to do one op on a tab's stream for a paired device (BrowserBridge.stream, ACH-96);
    /// never an agent's op.
    pub async fn stream(&self, op: &str, tab_id: &str, args: Value) -> Result<Value, String> {
        self.ask(Queue::Bulk, json!({ "type": "browser:stream", "op": op, "tabId": tab_id, "args": args })).await
    }

    /// One message from main, parsed (BrowserBridge.receive).
    pub fn receive(&self, raw: &Value, from: u64) -> Received {
        let mut state = self.state.lock().unwrap();
        if !state.connection.as_ref().is_some_and(|(id, _)| *id == from) {
            return Received::Stale;
        }
        let kind = raw.get("type").and_then(Value::as_str).unwrap_or("");
        match kind {
            // Any hello means main is there; the version is for later changes.
            "browser:hello" => state.ready = true,
            "browser:tabs" => {
                if let Some(list) = raw.get("tabs").and_then(Value::as_array) {
                    state.tabs.clear();
                    for tab in list.iter().filter(|tab| is_tab(tab)) {
                        state.tabs.insert(tab["id"].as_str().unwrap_or_default().to_string(), tab.clone());
                    }
                    return Received::Seen(Some(TabsChange::default()));
                }
            }
            "browser:event" => {
                let event = raw.get("event").filter(|e| e.is_object());
                let event_type = event.and_then(|e| e.get("type")).and_then(Value::as_str);
                if let (Some(event), Some(t @ ("state" | "opened"))) = (event, event_type) {
                    if let Some(tab) = event.get("tab").filter(|tab| is_tab(tab)) {
                        let id = tab["id"].as_str().unwrap_or_default().to_string();
                        state.tabs.insert(id.clone(), tab.clone());
                        return Received::Seen(Some(TabsChange { opened: (t == "opened").then_some(id) }));
                    }
                } else if let (Some(event), Some("closed")) = (event, event_type) {
                    if let Some(id) = event.get("id").and_then(Value::as_str) {
                        if state.tabs.shift_remove(id).is_some() {
                            return Received::Seen(Some(TabsChange::default()));
                        }
                    }
                }
            }
            "browser:response" => {
                if let Some(ask) = raw.get("id").and_then(Value::as_str).and_then(|id| state.asks.remove(id)) {
                    let answer = if raw.get("ok") == Some(&Value::Bool(true)) {
                        Ok(raw.get("result").cloned().unwrap_or(Value::Null))
                    } else {
                        Err(raw.get("error").and_then(Value::as_str).filter(|e| !e.is_empty()).unwrap_or(NO_ANSWER_TEXT).to_string())
                    };
                    let _ = ask.answer.send(answer);
                    return Received::Answer;
                }
            }
            _ => {}
        }
        Received::Seen(None)
    }

    /// Asks main to do one browser op for an agent; main's error text is written for the agent.
    pub async fn request(&self, agent_id: &str, op: &str, args: Value) -> Result<Value, String> {
        self.ask(Queue::Control, json!({ "type": "browser:request", "agentId": agent_id, "op": op, "args": args })).await
    }

    async fn ask(&self, queue: Queue, envelope: Value) -> Result<Value, String> {
        let (id, answer) = {
            let mut state = self.state.lock().unwrap();
            let Some((connection, outbox)) = state.connection.clone().filter(|_| state.ready) else { return Err(BROWSER_UNAVAILABLE.to_string()) };
            let id = super::lifecycle::new_id();
            let mut envelope = envelope;
            if let Some(map) = envelope.as_object_mut() {
                js::set(map, "id", Value::String(id.clone()));
            }
            let (tx, rx) = oneshot::channel();
            state.asks.insert(id.clone(), Ask { answer: tx, connection });
            if !outbox.send(queue, Message::text(js::stringify(&envelope))) {
                state.asks.remove(&id);
                return Err("Could not reach the browser: the connection is closed.".to_string());
            }
            (id, rx)
        };
        match tokio::time::timeout(self.answer_time, answer).await {
            Ok(Ok(answer)) => answer,
            Ok(Err(_)) => Err(CLOSED.to_string()),
            Err(_) => {
                self.state.lock().unwrap().asks.remove(&id);
                Err(format!("The browser did not answer within {}s.", (self.answer_time.as_millis() as f64 / 1000.0).round()))
            }
        }
    }

    /// Tells main an agent is gone, so it closes that agent's tabs.
    pub fn agent_removed(&self, agent_id: &str) {
        let state = self.state.lock().unwrap();
        if let Some((_, outbox)) = state.connection.as_ref().filter(|_| state.ready) {
            outbox.send(Queue::Control, Message::text(js::stringify(&json!({ "type": "browser:agent-removed", "agentId": agent_id }))));
        }
    }

    /// Main's token, handed over the desktop channel, or the one this core wrote for a main it did not
    /// start (ACH-476): from then on the only one accepted, and TypeScript is never asked for one.
    pub fn set_token(&self, token: String) {
        let mut cache = self.token.lock().unwrap();
        cache.kept = Some(token);
        cache.fixed = true;
    }

    /// Whether `given` is main's token: the one kept, or else TypeScript's now (kept from then on).
    pub async fn token_ok(&self, ctx: &Context, given: &[u8]) -> bool {
        self.token_ok_at(ctx, given, Instant::now()).await
    }

    async fn token_ok_at(&self, ctx: &Context, given: &[u8], now: Instant) -> bool {
        {
            let cache = self.token.lock().unwrap();
            if cache.kept.as_deref().is_some_and(|token| same(token.as_bytes(), given)) {
                return true;
            }
            // Main's own, or this core's: nothing else counts, and nobody is asked (ACH-476).
            if cache.fixed {
                return false;
            }
        }
        // No TypeScript server behind the core (R13c): nobody to ask.
        if ctx.upstream == proxy::NO_TYPESCRIPT {
            return false;
        }
        let Ok(_refresh) = self.token_refresh.try_lock() else { return false };
        {
            let mut cache = self.token.lock().unwrap();
            if cache.kept.as_deref().is_some_and(|token| same(token.as_bytes(), given)) { return true; }
            if cache.next_read.is_some_and(|next| now < next) { return false; }
            // Set before I/O: failures and cancelled requests also consume their attempt. The
            // refresh guard releases on cancellation, so a later retry cannot get stuck forever.
            cache.next_read = Some(now + TOKEN_REFRESH_TIME);
        }
        let Some(fresh) = typescript_token(ctx).await else { return false };
        let ok = same(fresh.as_bytes(), given);
        self.token.lock().unwrap().kept = Some(fresh);
        ok
    }
}

/// server/browserBridge.ts writeBridgeToken, for a core main did not start with no TypeScript server
/// behind it (ACH-476): a fresh token in the data folder, readable only by this user and rewritten on
/// every start, for a main to read (electron/bridge.ts, `npm run dev`).
pub fn write_own_token(data_dir: &std::path::Path) -> std::io::Result<String> {
    let token = crate::desktop::new_key();
    std::fs::create_dir_all(data_dir)?;
    let file = data_dir.join(TOKEN_FILE);
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(&file)?.write_all(token.as_bytes())?;
        // The mode above only applies when the file is created.
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o600))?;
    }
    #[cfg(not(unix))]
    std::fs::write(&file, &token)?;
    Ok(token)
}

/// TypeScript's bridge token, over its run-key lane on its own port; None when it cannot say.
async fn typescript_token(ctx: &Context) -> Option<String> {
    let key = ctx.bridge_key()?;
    let request = Request::get(TOKEN_ROUTE)
        .header(header::HOST, format!("127.0.0.1:{}", ctx.upstream))
        .header("x-podcode-user", key)
        .body(Full::new(Bytes::new()))
        .ok()?;
    tokio::time::timeout(Duration::from_secs(10), async {
        let mut sender = proxy::connect::<Full<Bytes>>(ctx.upstream).await.ok()?;
        let response = sender.send_request(request).await.ok()?;
        if response.status() != StatusCode::OK {
            return None;
        }
        let bytes = Limited::new(response.into_body(), 4096).collect().await.ok()?.to_bytes();
        let body: Value = serde_json::from_slice(&bytes).ok()?;
        body.get("token").and_then(Value::as_str).filter(|t| !t.is_empty()).map(String::from)
    })
    .await
    .ok()
    .flatten()
}

/// A socket main may not open: refused before any handshake.
fn refused() -> Response<Body> {
    let mut response = full(StatusCode::FORBIDDEN, "text/plain; charset=utf-8", "");
    response.headers_mut().insert(header::CONNECTION, header::HeaderValue::from_static("close"));
    response
}

/// `GET /browser-bridge` as an upgrade, under core=rust: app.ts's checks, then the socket.
pub async fn upgrade(core: &Arc<Runtime>, mut req: Request<Incoming>, ctx: &Context) -> Response<Body> {
    let headers = req.headers();
    let local = headers.get(header::HOST).and_then(|h| h.to_str().ok()).is_some_and(is_local_host);
    let given = headers.get(BRIDGE_HEADER).map(|v| v.as_bytes().to_vec());
    let Some(given) = given.filter(|_| local && !headers.contains_key(header::ORIGIN)) else { return refused() };
    if !core.browser.token_ok(ctx, &given).await {
        return refused();
    }
    let answer = match crate::families::remote_device::handshake(req.headers()) {
        Ok(answer) => answer,
        Err(status) => return full(status, "text/plain; charset=utf-8", ""),
    };
    let opening = hyper::upgrade::on(&mut req);
    let core = core.clone();
    tokio::spawn(async move {
        if let Ok(io) = opening.await {
            serve(core, WebSocketStream::from_raw_socket(TokioIo::new(io), Role::Server, Some(socket_config())).await).await;
        }
    });
    answer
}

fn socket_config() -> WebSocketConfig {
    WebSocketConfig::default().max_message_size(Some(MAX_PAYLOAD)).max_frame_size(Some(MAX_PAYLOAD))
}

/// One connection from main, until it closes. Main's frames and notices go to the live streams.
pub async fn serve<S>(core: Arc<Runtime>, socket: WebSocketStream<S>)
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let (mut sink, mut stream) = socket.split();
    let (outbox, mut out) = outbox();
    let connection = core.browser.connect(outbox.clone());
    // Main says hello on open too; this covers a race.
    outbox.send(Queue::Bulk, Message::text(PING));
    loop {
        tokio::select! {
            next = next_queued(&mut out, "main") => match next {
                Some(message) => if sink.send(message).await.is_err() { break },
                None => break,
            },
            incoming = stream.next() => match incoming {
                Some(Ok(Message::Text(text))) => {
                    let Some(value) = js::parse(text.as_str()) else { continue };
                    match core.browser.receive(&value, connection) {
                        Received::Stale | Received::Answer => {}
                        Received::Seen(change) => {
                            // A note for a tab's viewers (BrowserBridge's notice listeners), 300 at most.
                            if value.get("type").and_then(Value::as_str) == Some("browser:notice") {
                                if let (Some(tab), Some(text)) = (value.get("tabId").and_then(Value::as_str), value.get("text").and_then(Value::as_str)) {
                                    core.streams.notice(&core, tab, crate::state::js::slice_to(text, 300));
                                }
                            }
                            if let Some(change) = change {
                                tabs_changed(&core, change.opened).await;
                            }
                        }
                    }
                }
                // A screencast frame for a paired device's view of a tab (packFrame).
                Some(Ok(Message::Binary(bytes))) => {
                    if core.browser.in_use(connection) {
                        if let Some((tab, frame)) = unpack_frame(&bytes) {
                            core.streams.frame(&core, &tab, frame.to_vec());
                        }
                    }
                }
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                Some(Ok(_)) => {}
            },
        }
    }
    if core.browser.detach(connection) {
        tabs_changed(&core, None).await;
    }
}

/// server/browserBridge.ts unpackFrame: a 4-byte big-endian length, a JSON header naming the tab
/// (1024 bytes at most), then the JPEG.
pub fn unpack_frame(buf: &[u8]) -> Option<(String, &[u8])> {
    let length = u32::from_be_bytes(buf.get(..4)?.try_into().ok()?) as usize;
    if length > 1024 || buf.len() < 4 + length { return None; }
    let header: Value = serde_json::from_slice(&buf[4..4 + length]).ok()?;
    Some((header.get("tabId")?.as_str()?.to_string(), &buf[4 + length..]))
}

/// The agents' tabs a paired device may see (remoteBrowserTabs against the core's agents).
pub async fn device_tabs(core: &Runtime) -> Value {
    let tabs = Value::Array(core.browser.tab_list());
    let agents: Vec<Value> = core.store.lock().await.agents().cloned().collect();
    podcode_core::core_routes::routes::remote_browser_tabs(&tabs, &Value::Array(agents))
}

/// The tabs changed: paired devices get the list, with `opened` when that tab is one they may see
/// (remoteServer.ts onTabs, broadcastRemote).
pub async fn tabs_changed(core: &Arc<Runtime>, opened: Option<String>) {
    // A stream whose tab is gone, or no longer an agent's, ends (BrowserStreams.tabsChanged).
    core.streams.tabs_changed(core).await;
    let tabs = device_tabs(core).await;
    let opened = opened.filter(|id| tabs.as_array().is_some_and(|t| t.iter().any(|tab| tab["id"] == id.as_str())));
    let mut event = json!({ "type": "browserTabs", "tabs": tabs });
    if let Some(id) = opened {
        event["opened"] = Value::String(id);
    }
    if let Ok(event) = podcode_core::core_routes::events::ServerEvent::parse(event) {
        core.hub.broadcast(&event, None, podcode_core::core_routes::events::Audience::Remote);
    }
}

// ---- the agents' browser tools -------------------------------------------------------------

/// One argument of a browser tool, as server/comms/tools.ts browserInputs declares it in zod.
#[derive(Clone, Copy)]
enum Field {
    /// `z.string()`, trimmed or not, with its length bounds in code points (zod 4 counts them).
    Text { trim: bool, min: usize, max: usize },
    /// `z.number().int().min(min)`, with `.max(max)` when given.
    Int { min: f64, max: Option<f64> },
    /// `z.boolean()`.
    Flag,
}

const TAB: Field = Field::Text { trim: true, min: 1, max: 80 };
const REF: Field = Field::Text { trim: true, min: 1, max: 40 };

/// Each tool's fields in the schema's order, and whether each is required.
fn schema(tool: &str) -> Option<&'static [(&'static str, Field, bool)]> {
    Some(match tool {
        "browser_open" => &[("url", Field::Text { trim: true, min: 1, max: 4000 }, true), ("tab_id", TAB, false)],
        "browser_list" => &[],
        "browser_close" => &[("tab_id", TAB, true)],
        "browser_snapshot" => &[("tab_id", TAB, true), ("max_chars", Field::Int { min: 1000.0, max: Some(40_000.0) }, false)],
        "browser_screenshot" => &[("tab_id", TAB, true), ("full_page", Field::Flag, false)],
        "browser_console" => &[("tab_id", TAB, true), ("since", Field::Int { min: 0.0, max: None }, false)],
        "browser_click" => &[("tab_id", TAB, true), ("ref", REF, true)],
        "browser_type" => &[("tab_id", TAB, true), ("ref", REF, true), ("text", Field::Text { trim: false, min: 0, max: 10_000 }, true), ("submit", Field::Flag, false)],
        "browser_press" => &[("tab_id", TAB, true), ("key", Field::Text { trim: false, min: 1, max: 20 }, true)],
        "browser_eval" => &[("tab_id", TAB, true), ("expression", Field::Text { trim: false, min: 1, max: 20_000 }, true)],
        _ => return None,
    })
}

/// zod's name for what it got.
fn received(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

const SAFE: f64 = 9_007_199_254_740_991.0;

/// One value as its field reads it: zod's output, or its issues' messages.
fn check(field: Field, value: &Value) -> Result<Value, Vec<String>> {
    match field {
        Field::Text { trim, min, max } => {
            let Some(text) = value.as_str() else { return Err(vec![format!("Invalid input: expected string, received {}", received(value))]) };
            let text = if trim { js::trim(text) } else { text };
            let count = text.chars().count();
            if count < min {
                return Err(vec![format!("Too small: expected string to have >={min} characters")]);
            }
            if count > max {
                return Err(vec![format!("Too big: expected string to have <={max} characters")]);
            }
            Ok(Value::String(text.to_string()))
        }
        Field::Int { min, max } => {
            let Some(x) = value.as_f64() else { return Err(vec![format!("Invalid input: expected number, received {}", received(value))]) };
            // A fraction stops the checks there; a whole number out of the safe range does not.
            if x.fract() != 0.0 {
                return Err(vec!["Invalid input: expected int, received number".to_string()]);
            }
            let mut issues = Vec::new();
            if x > SAFE {
                issues.push(format!("Too big: expected int to be <={}", js::number_string(SAFE)));
            } else if x < -SAFE {
                issues.push(format!("Too small: expected int to be >={}", js::number_string(-SAFE)));
            }
            if x < min {
                issues.push(format!("Too small: expected number to be >={}", js::number_string(min)));
            } else if let Some(max) = max.filter(|max| x > *max) {
                issues.push(format!("Too big: expected number to be <={}", js::number_string(max)));
            }
            if issues.is_empty() { Ok(js::js_num(x)) } else { Err(issues) }
        }
        Field::Flag => value.as_bool().map(Value::Bool).ok_or_else(|| vec![format!("Invalid input: expected boolean, received {}", received(value))]),
    }
}

/// `browserInputs[tool].safeParse(args)`: the fields it knows in its order (others dropped), or
/// its first three issues as browserTool words them.
pub fn parse_args(tool: &str, args: &Value) -> Result<Map<String, Value>, String> {
    let fields = schema(tool).ok_or_else(|| "input: Unknown browser tool.".to_string())?;
    let empty = Map::new();
    let given = args.as_object().unwrap_or(&empty);
    let mut out = Map::new();
    let mut issues = Vec::new();
    for (name, field, required) in fields {
        match given.get(*name) {
            None if *required => {
                let kind = match field { Field::Text { .. } => "string", Field::Int { .. } => "number", Field::Flag => "boolean" };
                issues.push(format!("{name}: Invalid input: expected {kind}, received undefined"));
            }
            None => {}
            Some(value) => match check(*field, value) {
                Ok(value) => { out.insert(name.to_string(), value); }
                Err(found) => issues.extend(found.into_iter().map(|issue| format!("{name}: {issue}"))),
            },
        }
    }
    if issues.is_empty() { Ok(out) } else { Err(issues.into_iter().take(3).collect::<Vec<_>>().join("; ")) }
}

fn fail<T>(status: u16, message: impl Into<String>) -> Result<T, MailError> {
    Err(MailError { status, message: message.into() })
}

/// What the address bar accepts as a bare host (shared/browser.ts HOSTLIKE).
fn hostlike() -> &'static regex::Regex {
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    RE.get_or_init(|| regex::Regex::new(r"(?i)^(localhost|[0-9]{1,3}(?:\.[0-9]{1,3}){3}|\[[0-9a-f:]+\]|[a-z0-9-]+(?:\.[a-z0-9-]+)+)(:[0-9]{1,5})?(?:[/?#].*)?$").unwrap())
}

/// shared/browser.ts normalizeAddress: a typed address as a URL (`localhost:3000` gains http,
/// `example.com/x` https), or None for anything that does not look like one.
pub fn normalize_address(input: &str) -> Option<String> {
    let text = js::trim(input);
    if text.is_empty() {
        return None;
    }
    let lower = text.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        return url::Url::parse(text).ok().map(String::from);
    }
    let schemed = text.split_once("://").is_some_and(|(scheme, _)| {
        let mut chars = scheme.chars();
        chars.next().is_some_and(|c| c.is_ascii_alphabetic()) && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '.' | '-'))
    });
    if schemed || text.chars().any(js::is_space) || !hostlike().is_match(text) {
        return None;
    }
    let local = ["localhost", "127.", "[::1]", "0.0.0.0"].iter().any(|prefix| lower.starts_with(prefix));
    url::Url::parse(&format!("{}://{text}", if local { "http" } else { "https" })).ok().map(String::from)
}

/// shared/browser.ts blockedReason: why the browser will not open a URL, or None when it may. Only
/// http and https, and never PodCode itself on `app_port`.
pub fn blocked_reason(address: &str, app_port: u16) -> Option<&'static str> {
    let Ok(parsed) = url::Url::parse(address) else { return Some("That is not a valid URL.") };
    let https = match parsed.scheme() {
        "http" => false,
        "https" => true,
        _ => return Some("The browser only opens http and https addresses."),
    };
    let local = matches!(parsed.host_str(), Some("localhost" | "127.0.0.1" | "[::1]" | "0.0.0.0"));
    let port = parsed.port().unwrap_or(if https { 443 } else { 80 });
    (local && port == app_port).then_some("The browser does not open PodCode itself.")
}

/// `new Date().toISOString().replace(/[:.]/g, '-')`.
fn stamp() -> String {
    chrono::Utc::now().format("%Y-%m-%dT%H-%M-%S-%3fZ").to_string()
}

/// manager.ts browserTool: one browser_* call, checked here, then asked of main.
pub async fn browser_tool(core: &Runtime, agent: &Value, tool: &str, args: &Value) -> Result<Value, MailError> {
    let mut input = match parse_args(tool, args) {
        Ok(input) => input,
        Err(issues) => return fail(400, format!("Check the {tool} arguments: {issues}")),
    };
    let op = tool.strip_prefix("browser_").unwrap_or(tool);
    if record::is(agent, "autonomy", "readonly") && WRITE_OPS.contains(&op) {
        return fail(403, "Plan-only agents can open, read, screenshot and check the console of pages, but not click, type, press keys, close tabs or run scripts.");
    }
    if op == "eval" && !record::truthy(core.store.lock().await.settings().get("browserEval")) {
        return fail(403, "Running scripts in pages is off. The user can turn on Browser scripts in Settings; until then use browser_snapshot and browser_console.");
    }
    if op == "open" {
        // The same rules as the address bar and main (shared/browser.ts).
        let Some(address) = input.get("url").and_then(Value::as_str).and_then(normalize_address) else {
            return fail(400, "That is not a web address the browser can open. Use http or https, for example localhost:3000 or https://example.com.");
        };
        // PodCode itself: the front door's port, which clients use, and TypeScript's behind it.
        let public = core.public_port();
        let blocked = public.and_then(|port| blocked_reason(&address, port)).or_else(|| core.browser.upstream().filter(|port| Some(*port) != public).and_then(|port| blocked_reason(&address, port)));
        if let Some(blocked) = blocked {
            return fail(400, blocked);
        }
        js::set(&mut input, "url", Value::String(address));
    }
    let agent_id = agent.get("id").and_then(Value::as_str).unwrap_or_default();
    if op == "screenshot" {
        let home = match super::lifecycle::homes(core).path(agent_id) {
            Ok(home) => home,
            Err(e) => return fail(e.status, e.message),
        };
        let dir = home.join("browser");
        if let Err(e) = std::fs::create_dir_all(&dir) {
            return fail(500, e.to_string());
        }
        let tab: String = input.get("tab_id").map(js::js_string).unwrap_or_default().chars().filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-')).collect();
        js::set(&mut input, "path", Value::String(dir.join(format!("{}-{tab}.png", stamp())).to_string_lossy().into_owned()));
    }
    match core.browser.request(agent_id, op, Value::Object(input)).await {
        Ok(result) if op == "console" => Ok(compact_console(result, CONSOLE_BUDGET)),
        Ok(result) => Ok(result),
        Err(message) => fail(409, message),
    }
}

struct Tool {
    name: &'static str,
}

impl CommsTool for Tool {
    fn call<'a>(&'a self, core: &'a Runtime, caller: &'a Value, args: &'a Value) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Value, MailError>> + Send + 'a>> {
        Box::pin(browser_tool(core, caller, self.name, args))
    }
}

/// The service: once mail is up, the browser tools are on the dispatch.
pub struct BrowserToolsService {
    comms: Arc<CommsService>,
}

impl BrowserToolsService {
    pub fn new(comms: Arc<CommsService>) -> BrowserToolsService {
        BrowserToolsService { comms }
    }
}

impl Service for BrowserToolsService {
    fn name(&self) -> &'static str {
        "browser tools"
    }
    fn start(&self, _core: Arc<Runtime>) {
        let Some(comms) = self.comms.comms() else { return };
        for &name in podcode_core::tool_names::BROWSER_TOOLS {
            comms.register_tool(name, Arc::new(Tool { name }));
        }
    }
}

// ---- the console, compacted ------------------------------------------------------------------

/// A URL in console text (compactConsole's pattern).
fn url_pattern() -> &'static regex::Regex {
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    RE.get_or_init(|| js::js_regex(r#"(?i)\b[a-z][a-z0-9+.-]*://[^\s'"<>)]+"#))
}

/// A template literal's text for a field (`${x}`): undefined when missing.
fn shown(value: Option<&Value>) -> String {
    value.map_or_else(|| "undefined".to_string(), js::js_string)
}

/// compactConsole's SEVERITY, 5 for any other level.
fn severity(level: Option<&Value>) -> f64 {
    match shown(level).as_str() {
        "error" => 0.0,
        "warn" => 1.0,
        "info" => 2.0,
        "log" => 3.0,
        "debug" => 4.0,
        _ => 5.0,
    }
}

/// `text.slice(0, n)` in UTF-16 units; a pair cut in half loses its half.
fn slice_units(text: &str, n: usize) -> String {
    let mut out = String::new();
    let mut units = 0;
    for c in text.chars() {
        units += c.len_utf16();
        if units > n {
            break;
        }
        out.push(c);
    }
    out
}

struct Group {
    first: Value,
    count: usize,
    urls: IndexSet<String>,
}

/// server/browserBridge.ts compactConsole: a console result as an agent can use it. The same
/// message repeated becomes one line with a count, messages that differ only in their URLs one line
/// with a count and examples, and the whole stays within `budget` (JSON characters), errors first,
/// shown in their order. Anything that is not `{entries: [...]}` comes back as it was.
pub fn compact_console(result: Value, budget: usize) -> Value {
    let Some(raw) = result.as_object() else { return result };
    let Some(entries) = raw.get("entries").and_then(Value::as_array) else { return result };
    let url = url_pattern();
    let mut groups: IndexMap<String, Group> = IndexMap::new();
    for entry in entries {
        let text = entry.get("text").filter(|t| !t.is_null()).map(js::js_string).unwrap_or_default();
        let pattern = url.replace_all(&text, "<url>");
        let key = format!("{}|{}|{pattern}", shown(entry.get("level")), shown(entry.get("source")));
        match groups.get_mut(&key) {
            Some(group) => {
                group.count += 1;
                if group.urls.len() < 3 && group.first.get("text").and_then(Value::as_str) != Some(text.as_str()) {
                    group.urls.insert(url.find(&text).map(|m| m.as_str().to_string()).unwrap_or_default());
                }
            }
            None => {
                groups.insert(key, Group { first: entry.clone(), count: 1, urls: IndexSet::new() });
            }
        }
    }
    let lines: Vec<Value> = groups
        .into_values()
        .map(|Group { first, count, urls }| {
            let examples: Vec<&str> = urls.iter().map(String::as_str).filter(|u| !u.is_empty()).collect();
            let text = if count > 1 && !examples.is_empty() {
                Some(Value::String(format!("{} (and {} more like it, e.g. {})", shown(first.get("text")), count - 1, examples.join(", "))))
            } else if count > 1 {
                Some(Value::String(format!("{} (x{count})", shown(first.get("text")))))
            } else {
                first.get("text").cloned()
            };
            let text = text.map(|text| match text {
                Value::String(s) if js::length(&s) > 600 => Value::String(format!("{}...", slice_units(&s, 600))),
                other => other,
            });
            let mut line = first.as_object().cloned().unwrap_or_default();
            if let Some(text) = text {
                js::set(&mut line, "text", text);
            }
            if count > 1 {
                js::set(&mut line, "count", Value::from(count));
            }
            Value::Object(line)
        })
        .collect();
    // Within the budget, errors before warnings before the rest.
    let mut ranked: Vec<usize> = (0..lines.len()).collect();
    ranked.sort_by(|&a, &b| {
        let by_level = severity(lines[a].get("level")) - severity(lines[b].get("level"));
        if by_level != 0.0 {
            return js::cmp(by_level);
        }
        js::cmp(js::to_number(lines[a].get("seq")) - js::to_number(lines[b].get("seq")))
    });
    let mut kept = vec![false; lines.len()];
    let mut used = 0;
    for i in ranked {
        let size = js::length(&js::stringify(&lines[i]));
        if used + size > budget {
            continue;
        }
        kept[i] = true;
        used += size;
    }
    let shown_lines: Vec<Value> = lines.into_iter().zip(kept).filter_map(|(line, keep)| keep.then_some(line)).collect();
    let counted: f64 = shown_lines.iter().map(|line| line.get("count").filter(|c| !c.is_null()).map_or(1.0, |c| js::to_number(Some(c)))).sum();
    let omitted = entries.len() as f64 - counted;
    let next = shown(raw.get("next"));
    let mut out = raw.clone();
    js::set(&mut out, "entries", Value::Array(shown_lines));
    if omitted > 0.0 {
        js::set(&mut out, "omitted", js::js_num(omitted));
        let note = format!("{} more console entries were left out to keep this short (lower-severity first). Call again with since={next} for newer ones.", js::number_string(omitted));
        js::set(&mut out, "note", Value::String(note));
    }
    Value::Object(out)
}

#[cfg(test)]
#[path = "browser_bridge_tests.rs"]
mod tests;
