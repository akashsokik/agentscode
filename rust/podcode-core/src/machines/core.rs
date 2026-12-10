//! Machines and their connections (server/machines.ts `Machines` and `Connection`), I/O injected:
//! the HTTP calls (`Caller`), the event feeds (`Feeds`), this machine's own view (`LocalView`), its
//! windows (`Hub`), the mail sink, the clock and randomness. Every method keeps machines.ts's order
//! of effects, so a replay of testdata/machines records the same calls and events.
//!
//! TypeScript runs one chain at a time between awaits; here each connection's state sits behind its
//! own lock, never held across an await, and a chain that resumes checks `closed` as TypeScript does.
//! What TypeScript starts with `void` (a connect after pairing, collecting mail) is spawned and tracked,
//! so `settle()` can wait for it.

use super::protocol::*;
use super::route::{ConnectError, MachineRoute, MachineTarget};
use crate::js::{js_num, js_string, number_text};
use crate::remote_routes::{check_bind_address, host_for, split_peer_id, AddressKind};
use crate::remote_store::{clean_machine_name, device_proof, new_machine_id, token_secret_hash, valid_instance_id, valid_token, Entropy, MachineRecord, MachineStore};
use crate::remote_view::{friendly_machine_name, namespace_ids, remote_agent, remote_approval, remote_browser_tab, remote_conversation, remote_entry, remote_message, remote_project, remote_terminal};
use indexmap::IndexMap;
use serde_json::{json, Map, Value};
use std::collections::HashSet;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, Weak};
use tokio::sync::Notify;

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// A feed that drops sooner than this after opening is retried with backoff, not at once.
pub const STABLE_MS: f64 = 10_000.0;
const MESSAGES_KEPT: usize = 300;
const SEALED: &str = "Its key is sealed by the PodCode desktop app and could not be opened yet. Open PodCode from the app to use this machine.";
const NO_KEY: &str = "This machine's key cannot be opened here.";

/// machines.ts MachineTimings.
#[derive(Clone)]
pub struct Timings {
    pub connect_timeout_ms: u64,
    pub request_timeout_ms: u64,
    pub feed_silence_ms: u64,
    pub mail_timeout_ms: u64,
    /// Delay before retry number `attempt` (1, 2, ...).
    pub backoff: Arc<dyn Fn(u32) -> f64 + Send + Sync>,
}

impl Default for Timings {
    fn default() -> Self {
        Timings {
            connect_timeout_ms: 5000,
            request_timeout_ms: 20_000,
            feed_silence_ms: 90_000,
            mail_timeout_ms: 4000,
            backoff: Arc::new(|attempt| (2000.0 * 2f64.powi(attempt.max(1) as i32 - 1)).min(60_000.0)),
        }
    }
}

/// One request to a machine (machines.ts CallOptions). `keep_alive`: on the connection's own pool.
#[derive(Clone, PartialEq)]
pub struct CallOptions {
    pub method: String,
    pub path: String,
    pub token: Option<String>,
    pub body: Option<Vec<u8>>,
    pub content_type: Option<String>,
    pub file_name: Option<String>,
    pub timeout_ms: u64,
    pub keep_alive: bool,
}

// A device token never appears in diagnostics.
impl std::fmt::Debug for CallOptions {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CallOptions")
            .field("method", &self.method)
            .field("path", &self.path)
            .field("token", &self.token.as_ref().map(|_| "<redacted>"))
            .field("body", &self.body.as_ref().map(Vec::len))
            .field("content_type", &self.content_type)
            .field("file_name", &self.file_name)
            .field("timeout_ms", &self.timeout_ms)
            .field("keep_alive", &self.keep_alive)
            .finish()
    }
}

impl CallOptions {
    fn new(method: &str, path: impl Into<String>, token: Option<&str>, timeout_ms: u64) -> Self {
        CallOptions { method: method.into(), path: path.into(), token: token.map(str::to_owned), body: None, content_type: None, file_name: None, timeout_ms, keep_alive: false }
    }
    fn json(mut self, body: &Value) -> Self {
        self.body = Some(crate::js::stringify(body).into_bytes());
        self.content_type = Some("application/json".into());
        self
    }
    fn pooled(mut self) -> Self {
        self.keep_alive = true;
        self
    }
}

/// A machine's answer: its status, headers (names lower case) and body.
#[derive(Debug, Clone, PartialEq)]
pub struct CallResult {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl CallResult {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str())
    }
}

/// Where a call goes: a paired machine (`id`) at its stored address, or a link's address while pairing.
#[derive(Debug, Clone, PartialEq)]
pub struct Dest {
    pub id: Option<String>,
    pub host: String,
    pub port: u16,
}

/// The HTTP client (machines.ts `call`): the route's target, the machine's own Host, its token.
pub trait Caller: Send + Sync {
    fn call(&self, dest: Dest, options: CallOptions) -> BoxFuture<'static, Result<CallResult, ConnectError>>;
}

/// The event feeds: `open` starts connection `id`'s feed number `feed`, whose open, pings, frames and
/// loss come back through `Machines::feed_open`, `feed_event` and `feed_lost` with that number.
pub trait Feeds: Send + Sync {
    fn open(&self, machines: Weak<Machines>, id: &str, feed: u64, token: &str, target: &MachineTarget, host: &str);
    fn close(&self, id: &str, feed: u64);
}

/// This machine's own snapshot, terminals and busy terminals, without any paired machine. None when
/// they cannot be read now (in podcode-core: the server that holds them is not answering yet).
pub trait LocalView: Send + Sync {
    fn snapshot(&self) -> BoxFuture<'_, Option<Value>>;
    fn terminals(&self) -> BoxFuture<'_, Option<Vec<Value>>>;
    fn busy(&self, ids: Vec<String>) -> BoxFuture<'_, Option<Map<String, Value>>>;
}

/// Why a delivery to this machine's agents did not happen.
#[derive(Debug, Clone)]
pub enum MailFailure {
    /// It cannot be taken now (the Rust core, ACH-355): left uncollected there, collected again later.
    Later(String),
    Failed(String),
}

/// Where a machine's mail for this machine's agents goes (machines.ts MailSink).
pub trait MailSink: Send + Sync {
    /// "delivered" or "cancelled".
    fn receive(&self, machine: Value, message: Value) -> BoxFuture<'static, Result<String, MailFailure>>;
    fn status(&self, machine: Value, message: Value) -> BoxFuture<'static, Result<(), String>>;
}

pub type Hub = Arc<dyn Fn(Value) + Send + Sync>;
pub type LocalNetwork = Arc<dyn Fn() -> BoxFuture<'static, Result<String, ()>> + Send + Sync>;
pub type Clock = Arc<dyn Fn() -> f64 + Send + Sync>;

pub struct Deps {
    pub store: MachineStore,
    pub hub: Hub,
    pub local: Arc<dyn LocalView>,
    /// The Local Network check, to tell a blocked LAN from a dead host.
    pub local_network: Option<LocalNetwork>,
    pub route: Arc<dyn MachineRoute>,
    pub caller: Arc<dyn Caller>,
    pub feeds: Arc<dyn Feeds>,
    pub timings: Timings,
    /// How this machine is listed on the other one.
    pub device_name: Arc<dyn Fn() -> String + Send + Sync>,
    pub now: Clock,
    /// New machine ids, and proof nonces.
    pub ids: Entropy,
    pub nonces: Entropy,
}

/// machines.ts MachineError, and the plain errors with a status it throws.
#[derive(Debug, Clone, PartialEq)]
pub struct MachineError {
    pub status: u16,
    pub code: Option<String>,
    pub message: String,
}

impl MachineError {
    pub fn new(status: u16, code: &str, message: impl Into<String>) -> Self {
        MachineError { status, code: Some(code.into()), message: message.into() }
    }
    fn plain(status: u16, message: impl Into<String>) -> Self {
        MachineError { status, code: None, message: message.into() }
    }
    /// `{ error, code }` as the routes answer it.
    pub fn body(&self) -> Value {
        json!({ "error": self.message, "code": self.code })
    }
}

/// A connection's state and what it last heard from its machine.
pub struct ConnState {
    pub name: String,
    pub state: &'static str,
    pub message: Option<String>,
    pub host_name: Option<String>,
    pub api_version: Value,
    pub server: Value,
    pub connected_at: Option<f64>,
    pub last_seen_at: Option<f64>,
    pub retry_at: Option<f64>,
    pub models: Value,
    pub engines: Value,
    pub capabilities: Option<Vec<String>>,
    pub agents: IndexMap<String, Value>,
    pub projects: IndexMap<String, Value>,
    pub approvals: IndexMap<String, Value>,
    pub conversations: IndexMap<String, Value>,
    pub messages: Vec<Value>,
    pub terminals: Vec<Value>,
    pub browser_tabs: Vec<Value>,
    pub browser_tabs_listed: bool,
    feed: Option<u64>,
    retry: Option<tokio::task::AbortHandle>,
    attempt: u32,
    closed: bool,
    /// Relays of this machine's terminals and browser tabs, closed with (code, reason) when it goes.
    relays: Vec<(u64, tokio::sync::mpsc::UnboundedSender<(u16, String)>)>,
}

/// One paired machine (machines.ts Connection): fixed facts, and its state behind a lock.
pub struct Connection {
    pub id: String,
    pub host: String,
    pub port: u16,
    pub device_id: String,
    pub added_at: f64,
    s: Mutex<ConnState>,
}

pub type Conn = Arc<Connection>;

impl Connection {
    fn new(record: &MachineRecord) -> Conn {
        Arc::new(Connection {
            id: record.id.clone(),
            host: record.host.clone(),
            port: record.port,
            device_id: record.device_id.clone(),
            added_at: record.added_at,
            s: Mutex::new(ConnState {
                name: record.name.clone(),
                state: "connecting",
                message: None,
                host_name: None,
                api_version: Value::Null,
                server: Value::Null,
                connected_at: None,
                last_seen_at: None,
                retry_at: None,
                models: Value::Null,
                engines: Value::Null,
                capabilities: None,
                agents: IndexMap::new(),
                projects: IndexMap::new(),
                approvals: IndexMap::new(),
                conversations: IndexMap::new(),
                messages: vec![],
                terminals: vec![],
                browser_tabs: vec![],
                browser_tabs_listed: false,
                feed: None,
                retry: None,
                attempt: 0,
                closed: false,
                relays: vec![],
            }),
        })
    }
    pub fn lock(&self) -> std::sync::MutexGuard<'_, ConnState> {
        self.s.lock().unwrap()
    }
    pub fn name(&self) -> String {
        self.lock().name.clone()
    }
    pub fn state(&self) -> &'static str {
        self.lock().state
    }
    fn closed(&self) -> bool {
        self.lock().closed
    }
    /// `{ id, name }`, as mail and remote views name the machine.
    pub fn reference(&self) -> Value {
        json!({ "id": self.id, "name": self.name() })
    }
    fn dest(&self) -> Dest {
        Dest { id: Some(self.id.clone()), host: self.host.clone(), port: self.port }
    }
    pub fn view(&self) -> Value {
        let s = self.lock();
        json!({
            "id": self.id,
            "name": s.name,
            "host": self.host,
            "port": self.port,
            "state": s.state,
            "message": s.message,
            "machine": s.host_name,
            "deviceId": self.device_id,
            "apiVersion": s.api_version,
            "server": s.server,
            "addedAt": js_num(self.added_at),
            "connectedAt": if s.state == "connected" { s.connected_at.map(js_num) } else { None },
            "lastSeenAt": s.last_seen_at.map(js_num),
            "retryAt": s.retry_at.map(js_num),
            "agents": s.agents.len(),
            "models": s.models,
            "engines": s.engines,
            "capabilities": s.capabilities,
        })
    }
    /// One of this machine's agents as that machine knows it (`remote:<this device>:<agent>`, ACH-112).
    pub fn owns_peer(&self, id: &Value) -> bool {
        id.as_str().and_then(split_peer_id).is_some_and(|(device, _)| device == self.device_id)
    }
    pub fn has_capability(&self, capability: &str) -> bool {
        self.lock().capabilities.as_ref().is_some_and(|c| c.iter().any(|x| x == capability))
    }
    fn browser_tabs_event(&self, opened: Option<&str>) -> Value {
        let s = self.lock();
        let mut event = json!({ "type": "browserTabs", "machineId": self.id, "tabs": s.browser_tabs });
        if let Some(opened) = opened.filter(|o| s.browser_tabs.iter().any(|t| t["id"].as_str() == Some(*o))) {
            event["opened"] = json!(opened);
        }
        event
    }
    fn clear_timers(s: &mut ConnState) {
        if let Some(retry) = s.retry.take() {
            retry.abort();
        }
        s.retry_at = None;
    }
}

/// The id a JavaScript Map keys an object by: its `id` exactly (a string "5" and a number 5 differ).
fn key_of(value: &Value) -> String {
    value.get("id").map(|id| id.to_string()).unwrap_or_else(|| "undefined".into())
}

/// `${value}` in a template: undefined for a missing value.
fn template(value: Option<&Value>) -> String {
    value.map(js_string).unwrap_or_else(|| "undefined".into())
}

pub(crate) fn parse_json(body: &[u8]) -> Option<Value> {
    std::str::from_utf8(body).ok().and_then(crate::js::parse)
}

fn list_of(value: Option<&Value>) -> Vec<Value> {
    value.and_then(Value::as_array).cloned().unwrap_or_default()
}

/// `str.slice(0, n)` in UTF-16 units.
pub(crate) fn slice_units(text: &str, n: usize) -> String {
    let mut units = 0;
    let mut out = String::new();
    for c in text.chars() {
        units += c.len_utf16();
        if units > n {
            break;
        }
        out.push(c);
    }
    out
}

/// Fire-and-forget work, counted so a test can wait for it all.
#[derive(Default)]
struct Tasks {
    live: AtomicUsize,
    idle: Notify,
}

pub struct Machines {
    pub(crate) store: tokio::sync::Mutex<MachineStore>,
    pub timings: Timings,
    hub: Hub,
    local: Arc<dyn LocalView>,
    local_network: Option<LocalNetwork>,
    route: Arc<dyn MachineRoute>,
    caller: Arc<dyn Caller>,
    feeds: Arc<dyn Feeds>,
    device_name: Arc<dyn Fn() -> String + Send + Sync>,
    pub now: Clock,
    ids: Mutex<Entropy>,
    nonces: Mutex<Entropy>,
    conns: Mutex<IndexMap<String, Conn>>,
    mail: Mutex<Option<Arc<dyn MailSink>>>,
    collecting: Mutex<HashSet<String>>,
    tasks: Tasks,
    next: AtomicU64,
    me: Weak<Machines>,
}

impl Machines {
    /// The store must be loaded; one connection per stored machine, not connected yet (`start`).
    pub fn new(deps: Deps) -> Arc<Machines> {
        let conns = deps.store.list().iter().map(|r| (r.id.clone(), Connection::new(r))).collect();
        Arc::new_cyclic(|me| Machines {
            store: tokio::sync::Mutex::new(deps.store),
            timings: deps.timings,
            hub: deps.hub,
            local: deps.local,
            local_network: deps.local_network,
            route: deps.route,
            caller: deps.caller,
            feeds: deps.feeds,
            device_name: deps.device_name,
            now: deps.now,
            ids: Mutex::new(deps.ids),
            nonces: Mutex::new(deps.nonces),
            conns: Mutex::new(conns),
            mail: Mutex::new(None),
            collecting: Mutex::new(HashSet::new()),
            tasks: Tasks::default(),
            next: AtomicU64::new(1),
            me: me.clone(),
        })
    }

    fn arc(&self) -> Arc<Machines> {
        self.me.upgrade().expect("Machines is alive while its methods run")
    }

    fn now(&self) -> f64 {
        (self.now)()
    }

    fn serial(&self) -> u64 {
        self.next.fetch_add(1, Ordering::Relaxed)
    }

    /// Runs `work` without waiting for it (TypeScript's `void`), counted for `settle`.
    pub(crate) fn spawn(&self, work: impl Future<Output = ()> + Send + 'static) {
        self.tasks.live.fetch_add(1, Ordering::SeqCst);
        let me = self.arc();
        tokio::spawn(async move {
            work.await;
            if me.tasks.live.fetch_sub(1, Ordering::SeqCst) == 1 {
                me.tasks.idle.notify_waiters();
            }
        });
    }

    /// Waits until every fire-and-forget chain has finished (tests and orderly shutdown).
    pub async fn settle(&self) {
        loop {
            let idle = self.tasks.idle.notified();
            tokio::pin!(idle);
            idle.as_mut().enable();
            if self.tasks.live.load(Ordering::SeqCst) == 0 {
                return;
            }
            idle.await;
        }
    }

    /// No machine is paired here (cheap: the front door asks it per request).
    pub fn is_empty(&self) -> bool {
        self.conns.lock().unwrap().is_empty()
    }

    pub fn get(&self, id: &str) -> Option<Conn> {
        self.conns.lock().unwrap().get(id).cloned()
    }

    fn all(&self) -> Vec<Conn> {
        self.conns.lock().unwrap().values().cloned().collect()
    }

    fn conn(&self, id: &str) -> Result<Conn, MachineError> {
        self.get(id).ok_or_else(|| MachineError::new(404, "machine-gone", "No paired machine with that id."))
    }

    /// Connect to every paired machine (at start).
    pub fn start(&self) {
        self.push_routes();
        for conn in self.all() {
            let me = self.arc();
            self.spawn(async move { me.connect(&conn).await });
        }
    }

    /// Where to open a connection: the route's relay (desktop app), a test's dial, or the machine itself.
    pub async fn target(&self, id: Option<&str>, host: &str, port: u16) -> Result<MachineTarget, ConnectError> {
        self.route.target(id, host, port).await
    }

    /// Tell the route which machines may be relayed to, at which address, and which were revoked.
    fn push_routes(&self) {
        let list = self
            .all()
            .iter()
            .map(|c| crate::remote_view::LanMachine { id: c.id.clone(), host: c.host.clone(), port: c.port, active: c.state() != "revoked" })
            .collect();
        self.route.machines(list);
    }

    pub fn close(&self) {
        for conn in self.all() {
            self.stop(&conn);
        }
    }

    pub fn list(&self) -> Vec<Value> {
        let mut conns = self.all();
        conns.sort_by(|a, b| crate::js::cmp(a.added_at - b.added_at));
        conns.iter().map(|c| c.view()).collect()
    }

    // ---- what this machine's windows see --------------------------------------------------------

    pub fn changed(&self) {
        self.push_routes();
        (self.hub)(json!({ "type": "machines", "machines": self.list() }));
    }

    pub fn broadcast(&self, event: Value) {
        (self.hub)(event);
    }

    /// A merged snapshot to this machine's windows. Never one without this machine's own part: a window
    /// would drop its own agents. Unreadable now, it is skipped; the machines' events still go out.
    async fn broadcast_snapshot(&self) {
        let Some(local) = self.local.snapshot().await else { return };
        (self.hub)(json!({ "type": "snapshot", "data": self.snapshot(local) }));
    }

    /// The merged terminals to this machine's windows; skipped as the snapshot is.
    async fn broadcast_terminals(&self) {
        let Some(local) = self.local.terminals().await else { return };
        (self.hub)(json!({ "type": "terminals", "terminals": self.terminals(local) }));
    }

    /// Every machine's agents and projects as this machine knows them: ids namespaced, tagged.
    pub fn paired(&self) -> Value {
        let conns = self.all();
        let mut agents = vec![];
        let mut projects = vec![];
        for c in &conns {
            let reference = c.reference();
            let s = c.lock();
            agents.extend(s.agents.values().map(|a| remote_agent(a, &reference)));
            projects.extend(s.projects.values().map(|p| remote_project(p, &reference)));
        }
        json!({ "agents": agents, "projects": projects })
    }

    /// This machine's snapshot with every machine's agents, projects, messages and (while connected) approvals.
    pub fn snapshot(&self, local: Value) -> Value {
        let conns = self.all();
        let paired = self.paired();
        let mut out = match local {
            Value::Object(map) => map,
            _ => Map::new(),
        };
        let joined = |key: &str, extra: Vec<Value>, out: &Map<String, Value>| {
            let mut list = list_of(out.get(key));
            list.extend(extra);
            Value::Array(list)
        };
        let approvals = conns.iter().filter(|c| c.state() == "connected").flat_map(|c| c.lock().approvals.values().map(|a| remote_approval(a, &c.id)).collect::<Vec<_>>()).collect();
        let messages = conns.iter().flat_map(|c| c.lock().messages.iter().map(|m| remote_message(m, &c.id)).collect::<Vec<_>>()).collect();
        let conversations = conns.iter().flat_map(|c| c.lock().conversations.values().map(|x| remote_conversation(x, &c.id)).collect::<Vec<_>>()).collect();
        let agents = joined("agents", list_of(paired.get("agents")), &out);
        out.insert("agents".into(), agents);
        let projects = joined("projects", list_of(paired.get("projects")), &out);
        out.insert("projects".into(), projects);
        let approvals = joined("approvals", approvals, &out);
        out.insert("approvals".into(), approvals);
        let messages = joined("messages", messages, &out);
        out.insert("messages".into(), messages);
        let conversations = joined("conversations", conversations, &out);
        out.insert("conversations".into(), conversations);
        out.insert("machines".into(), Value::Array(self.list()));
        Value::Object(out)
    }

    /// Each paired machine's browser tabs, for a window that just connected (ACH-96).
    pub fn browser_tab_events(&self) -> Vec<Value> {
        self.all().iter().filter(|c| c.lock().browser_tabs_listed).map(|c| c.browser_tabs_event(None)).collect()
    }

    pub fn terminals(&self, local: Vec<Value>) -> Vec<Value> {
        let mut out = local;
        for c in self.all().iter().filter(|c| c.state() == "connected") {
            let reference = c.reference();
            out.extend(c.lock().terminals.iter().map(|t| remote_terminal(t, &reference)));
        }
        out
    }

    // ---- a connection's life (machines.ts Connection) -------------------------------------------

    fn set_state(&self, conn: &Conn, state: &'static str, message: Option<String>) {
        {
            let mut s = conn.lock();
            s.state = state;
            s.message = message;
        }
        self.changed();
    }

    /// Say hello, then open the event feed.
    pub fn connect<'a>(&'a self, conn: &'a Conn) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            {
                let mut s = conn.lock();
                if s.closed {
                    return;
                }
                Connection::clear_timers(&mut s);
            }
            self.close_feed(conn);
            self.set_state(conn, "connecting", None);
            let token = self.store.lock().await.token(&conn.id).await;
            if conn.closed() {
                return;
            }
            let Some(token) = token else {
                // Sealed by the desktop app, which did not answer (busy at start, or not running this server): try again later.
                self.retry_later(conn, "unreachable", SEALED.into()).await;
                return;
            };
            let options = CallOptions::new("GET", HELLO_PATH, Some(&token), self.timings.connect_timeout_ms).pooled();
            let hello = match self.caller.call(conn.dest(), options).await {
                Ok(hello) => hello,
                Err(err) => {
                    if !conn.closed() {
                        self.fail(conn, err).await;
                    }
                    return;
                }
            };
            if conn.closed() {
                return;
            }
            if hello.status == 401 {
                return self.revoke(conn).await;
            }
            let body = parse_json(&hello.body);
            let version = body.as_ref().and_then(|b| b.get("apiVersion")).filter(|v| v.is_number()).cloned();
            let (Some(body), Some(version)) = (body.filter(|_| hello.status == 200), version.filter(|_| hello.status == 200)) else {
                self.fail(conn, ConnectError::new("EBADANSWER", format!("It answered {}.", hello.status))).await;
                return;
            };
            conn.lock().last_seen_at = Some(self.now());
            if let Some(instance) = body.get("instanceId").and_then(Value::as_str) {
                let _ = self.store.lock().await.set_instance(&conn.id, instance);
            }
            let name = {
                let mut s = conn.lock();
                if let Some(machine) = body.get("machine").and_then(Value::as_str) {
                    s.host_name = Some(machine.to_string());
                }
                s.api_version = version.clone();
                s.server = match body.get("server") {
                    None | Some(Value::Null) => Value::Null,
                    Some(server) => server.clone(),
                };
                s.capabilities = Some(match body.get("capabilities").and_then(Value::as_array) {
                    Some(listed) => REMOTE_CAPABILITIES.iter().filter(|c| listed.iter().any(|x| x.as_str() == Some(**c))).map(|c| c.to_string()).collect(),
                    None => vec![],
                });
                s.name.clone()
            };
            if version.as_f64() != Some(REMOTE_API_VERSION as f64) {
                self.drop_live(conn).await;
                let other = version.as_number().map(number_text).unwrap_or_default();
                self.set_state(conn, "update-needed", Some(format!("{name} runs a PodCode with remote API {other}; this one has {REMOTE_API_VERSION}. Update the older one, then reconnect.")));
                return;
            }
            let target = match self.target(Some(&conn.id), &conn.host, conn.port).await {
                Ok(target) => target,
                Err(err) => {
                    if !conn.closed() {
                        self.fail(conn, err).await;
                    }
                    return;
                }
            };
            if conn.closed() {
                return;
            }
            self.open_feed(conn, &token, &target);
        })
    }

    fn open_feed(&self, conn: &Conn, token: &str, target: &MachineTarget) {
        let feed = self.serial();
        conn.lock().feed = Some(feed);
        self.feeds.open(self.me.clone(), &conn.id, feed, token, target, &host_for(&conn.host, conn.port));
    }

    fn close_feed(&self, conn: &Conn) {
        let feed = conn.lock().feed.take();
        if let Some(feed) = feed {
            self.feeds.close(&conn.id, feed);
        }
    }

    /// Whether `feed` is connection `id`'s current feed (None: a test drives it, any is).
    fn current(&self, id: &str, feed: Option<u64>) -> Option<Conn> {
        let conn = self.get(id)?;
        let ok = feed.is_none_or(|f| conn.lock().feed == Some(f));
        ok.then_some(conn)
    }

    /// The feed opened, or pinged: heard from the machine.
    pub fn feed_open(&self, id: &str, feed: Option<u64>) {
        if let Some(conn) = self.current(id, feed) {
            conn.lock().last_seen_at = Some(self.now());
        }
    }

    /// One of the feed's events (a JSON object), after which the machine counts as heard from.
    pub async fn feed_event(&self, id: &str, feed: Option<u64>, event: Value) {
        let Some(conn) = self.current(id, feed) else { return };
        conn.lock().last_seen_at = Some(self.now());
        if event.is_object() {
            self.on_event(&conn, event).await;
        }
    }

    /// The feed is gone: a 401 on its upgrade (revoked), or closed or failed (`err`).
    pub async fn feed_refused(&self, id: &str, feed: Option<u64>, status: u16) {
        let Some(conn) = self.current(id, feed) else { return };
        conn.lock().feed = None;
        if status == 401 {
            self.revoke(&conn).await;
        } else {
            self.fail(&conn, ConnectError::new("EBADANSWER", format!("It answered {status}."))).await;
        }
    }

    pub async fn feed_lost(&self, id: &str, feed: Option<u64>, err: Option<ConnectError>) {
        let Some(conn) = self.current(id, feed) else { return };
        let (was_connected, lasted) = {
            let mut s = conn.lock();
            if s.closed {
                return;
            }
            s.feed = None;
            (s.state == "connected", s.connected_at.filter(|at| *at != 0.0).map(|at| self.now() - at).unwrap_or(0.0))
        };
        self.drop_live(&conn).await;
        // A feed that was up a while is retried at once: one hello tells a revoke (401) from a blip.
        if was_connected && lasted >= STABLE_MS {
            conn.lock().attempt = 0;
            self.connect(&conn).await;
            return;
        }
        self.fail(&conn, err.unwrap_or_else(|| ConnectError::new("ECONNRESET", "The connection closed."))).await;
    }

    /// Approvals and terminals only make sense while connected.
    async fn drop_live(&self, conn: &Conn) {
        let (approvals, had_terminals, relays) = {
            let mut s = conn.lock();
            let approvals: Vec<Value> = s.approvals.drain(..).map(|(_, a)| a).collect();
            let had = !s.terminals.is_empty();
            s.terminals.clear();
            (approvals, had, s.relays.iter().map(|(_, r)| r.clone()).collect::<Vec<_>>())
        };
        for a in approvals {
            self.broadcast(json!({ "type": "approvalResolved", "id": format!("{}--{}", conn.id, template(a.get("id"))), "agentId": format!("{}--{}", conn.id, template(a.get("agentId"))) }));
        }
        if had_terminals {
            self.broadcast_terminals().await;
        }
        for relay in relays {
            let _ = relay.send((4404, "The machine went away.".into()));
        }
    }

    async fn fail(&self, conn: &Conn, err: ConnectError) {
        let name = conn.name();
        let (state, message) = self.classify(&err, &conn.host, conn.port, Some(&name)).await;
        if conn.closed() {
            return;
        }
        self.retry_later(conn, state, message).await;
    }

    async fn retry_later(&self, conn: &Conn, state: &'static str, message: String) {
        self.close_feed(conn);
        self.drop_live(conn).await;
        let attempt = {
            let mut s = conn.lock();
            s.attempt += 1;
            s.attempt
        };
        let delay = (self.timings.backoff)(attempt);
        let me = self.me.clone();
        let target = Arc::downgrade(conn);
        let retry = tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(delay.max(0.0) as u64)).await;
            if let (Some(me), Some(conn)) = (me.upgrade(), target.upgrade()) {
                conn.lock().retry = None;
                me.connect(&conn).await;
            }
        });
        {
            let mut s = conn.lock();
            s.retry_at = Some(self.now() + delay);
            if let Some(old) = s.retry.replace(retry.abort_handle()) {
                old.abort();
            }
        }
        self.set_state(conn, state, Some(message));
    }

    pub async fn revoke(&self, conn: &Conn) {
        Connection::clear_timers(&mut conn.lock());
        self.close_feed(conn);
        self.drop_live(conn).await;
        let name = conn.name();
        self.set_state(conn, "revoked", Some(format!("{name} no longer accepts this machine (it was removed there). Pair again with a new link.")));
    }

    /// Remove for good: close everything; the store is the caller's.
    fn stop(&self, conn: &Conn) {
        let relays = {
            let mut s = conn.lock();
            s.closed = true;
            Connection::clear_timers(&mut s);
            std::mem::take(&mut s.relays)
        };
        self.close_feed(conn);
        for (_, relay) in relays {
            let _ = relay.send((4404, "The machine was removed.".into()));
        }
    }

    /// Try now, from the start (reconnect, or after pairing again).
    pub async fn restart(&self, conn: &Conn) {
        conn.lock().attempt = 0;
        self.connect(conn).await;
    }

    async fn on_event(&self, conn: &Conn, event: Value) {
        let m = conn.id.clone();
        let ns = |id: Option<&Value>| format!("{m}--{}", template(id));
        let reference = conn.reference();
        match event["type"].as_str().unwrap_or("") {
            "snapshot" => self.apply_snapshot(conn, event.get("data").cloned().unwrap_or(Value::Null)).await,
            "agent" => {
                let agent = event.get("agent").cloned().unwrap_or(Value::Null);
                conn.lock().agents.insert(key_of(&agent), agent.clone());
                self.broadcast(json!({ "type": "agent", "agent": remote_agent(&agent, &reference) }));
            }
            "agentRemoved" => {
                conn.lock().agents.shift_remove(&event.get("id").map(|i| i.to_string()).unwrap_or_default());
                self.broadcast(json!({ "type": "agentRemoved", "id": ns(event.get("id")) }));
            }
            "project" => {
                let project = event.get("project").cloned().unwrap_or(Value::Null);
                conn.lock().projects.insert(key_of(&project), project.clone());
                self.broadcast(json!({ "type": "project", "project": remote_project(&project, &reference) }));
            }
            "projectRemoved" => {
                conn.lock().projects.shift_remove(&event.get("id").map(|i| i.to_string()).unwrap_or_default());
                self.broadcast(json!({ "type": "projectRemoved", "id": ns(event.get("id")) }));
            }
            "entry" => self.broadcast(json!({ "type": "entry", "entry": remote_entry(&event["entry"], &m) })),
            "message" => {
                let message = event.get("message").cloned().unwrap_or(Value::Null);
                // Mail with this machine's own agents (ACH-112) shows as their own copies, not as the machine's.
                if self.own_mail(conn, &message) {
                    return;
                }
                {
                    let mut s = conn.lock();
                    let id = message.get("id");
                    s.messages.retain(|x| x.get("id") != id);
                    s.messages.push(message.clone());
                    let extra = s.messages.len().saturating_sub(MESSAGES_KEPT);
                    s.messages.drain(..extra);
                }
                self.broadcast(json!({ "type": "message", "message": remote_message(&message, &m) }));
            }
            "conversation" => {
                let conversation = event.get("conversation").cloned().unwrap_or(Value::Null);
                if conn.owns_peer(&conversation["startedBy"]) {
                    return;
                }
                conn.lock().conversations.insert(key_of(&conversation), conversation.clone());
                self.broadcast(json!({ "type": "conversation", "conversation": remote_conversation(&conversation, &m) }));
            }
            "approval" => {
                let approval = event.get("approval").cloned().unwrap_or(Value::Null);
                conn.lock().approvals.insert(key_of(&approval), approval.clone());
                self.broadcast(json!({ "type": "approval", "approval": remote_approval(&approval, &m) }));
            }
            "approvalResolved" => {
                conn.lock().approvals.shift_remove(&event.get("id").map(|i| i.to_string()).unwrap_or_default());
                self.broadcast(json!({ "type": "approvalResolved", "id": ns(event.get("id")), "agentId": ns(event.get("agentId")) }));
            }
            "terminals" => {
                conn.lock().terminals = list_of(event.get("terminals"));
                self.broadcast_terminals().await;
            }
            "browserTabs" => {
                // Kept while it is away, so its tabs say why they do not show; dropped when it is removed here.
                let tabs = list_of(event.get("tabs")).iter().filter(|t| t.get("id").is_some_and(Value::is_string)).map(|t| remote_browser_tab(t, &m)).collect();
                {
                    let mut s = conn.lock();
                    s.browser_tabs = tabs;
                    s.browser_tabs_listed = true;
                }
                let opened = event.get("opened").filter(|o| crate::machines::route::truthy(Some(o))).map(|o| ns(Some(o)));
                self.broadcast(conn.browser_tabs_event(opened.as_deref()));
            }
            "models" => {
                conn.lock().models = event.get("models").cloned().unwrap_or(Value::Null);
                self.changed();
            }
            // An agent's memory, dreams and soul proposal (ACH-100, ACH-D130), so its panels stay live here.
            "memory" => {
                let mut out = json!({ "type": "memory", "agentId": ns(event.get("agentId")) });
                if let Some(entries) = event.get("entries") {
                    out["entries"] = entries.clone();
                }
                self.broadcast(out);
            }
            "dream" => {
                let mut out = json!({ "type": "dream", "agentId": ns(event.get("agentId")) });
                if let Some(dream) = event.get("dream") {
                    out["dream"] = namespace_ids(dream, &m);
                }
                self.broadcast(out);
            }
            "soulProposal" => {
                let mut out = json!({ "type": "soulProposal", "agentId": ns(event.get("agentId")) });
                if let Some(proposal) = event.get("proposal") {
                    out["proposal"] = proposal.clone();
                }
                self.broadcast(out);
            }
            _ => {} // channels, notes: not merged (docs/ACH-88-client-api.md)
        }
    }

    async fn apply_snapshot(&self, conn: &Conn, data: Value) {
        let keyed = |list: Vec<Value>| list.into_iter().map(|x| (key_of(&x), x)).collect::<IndexMap<_, _>>();
        {
            let mut s = conn.lock();
            s.agents = keyed(list_of(data.get("agents")));
            s.projects = keyed(list_of(data.get("projects")));
            s.approvals = keyed(list_of(data.get("approvals")));
            s.conversations = keyed(list_of(data.get("conversations")).into_iter().filter(|c| !conn.owns_peer(&c["startedBy"])).collect());
            let mut messages: Vec<Value> = list_of(data.get("messages")).into_iter().filter(|m| !conn.owns_peer(&m["fromAgentId"]) && !conn.owns_peer(&m["toAgentId"])).collect();
            let extra = messages.len().saturating_sub(MESSAGES_KEPT);
            messages.drain(..extra);
            s.messages = messages;
            if let Some(models) = data.get("models").filter(|v| !v.is_null()) {
                s.models = models.clone();
            }
            if let Some(engines) = data.get("engines").filter(|v| !v.is_null()) {
                s.engines = engines.clone();
            }
            s.attempt = 0;
            s.connected_at = Some(self.now());
            s.retry_at = None;
            s.state = "connected";
            s.message = None;
        }
        // One merged snapshot to this machine's windows: it adds, updates and drops this machine's objects at once.
        self.broadcast_snapshot().await;
        self.changed();
        // Answers that waited there while this machine was away (ACH-112).
        let me = self.arc();
        let conn = conn.clone();
        self.spawn(async move { me.collect_pending(&conn).await });
    }

    /// A failed connection as a state: a blocked LAN only when the host is on the LAN and the check does not say granted.
    pub async fn classify(&self, err: &ConnectError, host: &str, port: u16, name: Option<&str>) -> (&'static str, String) {
        let who = match name.filter(|n| !n.is_empty()) {
            Some(name) => friendly_machine_name(name),
            None => host_for(host, port),
        };
        match err.code.as_str() {
            "EHOSTUNREACH" | "ENETUNREACH" => {
                let lan = check_bind_address(&json!(host)).is_ok_and(|a| a.kind == AddressKind::Lan);
                let probe = if lan {
                    match &self.local_network {
                        Some(check) => check().await.unwrap_or_else(|_| "unknown".into()),
                        None => "unknown".into(),
                    }
                } else {
                    "granted".into()
                };
                if lan && probe != "granted" {
                    return ("local-network-blocked", format!("macOS is blocking PodCode from the local network, so {who} cannot be reached. Allow PodCode in System Settings > Privacy & Security > Local Network (or check for a VPN that blocks LAN traffic)."));
                }
                ("unreachable", format!("{who} cannot be reached (no route to it). Is it awake and on the same network or tailnet?"))
            }
            "ECONNREFUSED" => ("unreachable", format!("Nothing answers at {}. Is PodCode running there with remote access on?", host_for(host, port))),
            "ETIMEDOUT" => ("unreachable", format!("{who} did not answer in time. It may be asleep or off.")),
            "EBADANSWER" => ("unreachable", format!("{who} gave an answer PodCode does not understand. {}", err.message)),
            _ => ("unreachable", format!("{who} cannot be reached right now.")),
        }
    }

    /// A failed call as the error a route or tool answers with.
    async fn unreachable_error(&self, conn: &Conn, err: &ConnectError) -> MachineError {
        let name = conn.name();
        let (state, message) = self.classify(err, &conn.host, conn.port, Some(&name)).await;
        MachineError::new(502, if state == "local-network-blocked" { "local-network-blocked" } else { "machine-unreachable" }, message)
    }

    // ---- this machine's agents' mail with a machine's agents (ACH-112) ------------------------

    /// Where answers for this machine's agents go; set once the manager is up. Collects what waits on connected machines.
    pub fn set_mail(&self, sink: Arc<dyn MailSink>) {
        *self.mail.lock().unwrap() = Some(sink);
        for conn in self.all().into_iter().filter(|c| c.state() == "connected") {
            let me = self.arc();
            self.spawn(async move { me.collect_pending(&conn).await });
        }
    }

    fn mail(&self) -> Option<Arc<dyn MailSink>> {
        self.mail.lock().unwrap().clone()
    }

    /// Whether this machine's agents can message that machine's agents now.
    pub fn can_message(&self, id: &str) -> bool {
        self.get(id).is_some_and(|c| c.state() == "connected" && c.has_capability("messages"))
    }

    /// Why a request cannot reach the machine in its state; None when it can try.
    pub fn unavailable(&self, conn: &Conn) -> Option<MachineError> {
        let s = conn.lock();
        let name = friendly_machine_name(&s.name);
        let message = |fallback: String| s.message.clone().unwrap_or(fallback);
        match s.state {
            "revoked" => Some(MachineError::new(502, "machine-revoked", message(format!("{name} no longer accepts this machine.")))),
            "update-needed" => Some(MachineError::new(502, "update-needed", message(format!("{name} needs an update.")))),
            "local-network-blocked" => Some(MachineError::new(502, "local-network-blocked", message("macOS is blocking the local network.".into()))),
            "unreachable" => Some(MachineError::new(502, "machine-unreachable", message(format!("{name} cannot be reached.")))),
            _ => None,
        }
    }

    /// A route the machine's PodCode does not have yet (ACH-92, ACH-93): refused here.
    pub fn lacks(&self, conn: &Conn, key: &str, body: Option<&Value>) -> Option<MachineError> {
        let capability = super::forward::needed_capability(key, body)?;
        let s = conn.lock();
        let name = friendly_machine_name(&s.name);
        match &s.capabilities {
            None => Some(MachineError::new(502, "machine-unreachable", format!("{name} has not answered yet. Try again in a moment."))),
            Some(list) if !list.iter().any(|c| c == capability) => Some(MachineError::new(409, "not-supported", format!("{name} runs an older PodCode that cannot do this from another machine. Update PodCode there."))),
            Some(_) => None,
        }
    }

    fn mail_blocked(&self, conn: &Conn) -> Option<MachineError> {
        if let Some(blocked) = self.unavailable(conn) {
            return Some(blocked);
        }
        let s = conn.lock();
        let name = friendly_machine_name(&s.name);
        match &s.capabilities {
            Some(list) if s.state == "connected" => (!list.iter().any(|c| c == "messages")).then(|| MachineError::new(409, "not-supported", format!("{name} runs an older PodCode whose agents cannot take messages from another machine. Update PodCode there."))),
            _ => Some(MachineError::new(502, "machine-unreachable", format!("{name} is not connected yet. Try again in a moment."))),
        }
    }

    pub(crate) async fn token(&self, conn: &Conn) -> Option<String> {
        self.store.lock().await.token(&conn.id).await
    }

    /// Answered 401: revoked here too, and the error says so.
    async fn refused(&self, conn: &Conn) -> MachineError {
        self.revoke(conn).await;
        let message = conn.lock().message.clone().unwrap_or_else(|| "The other machine refused this device.".into());
        MachineError::new(502, "machine-revoked", message)
    }

    /// A message from one of this machine's agents to a machine's agent: that machine's record of it.
    /// A lost answer is tried once more with the same id, which the machine takes as the same message.
    pub async fn send_mail(&self, id: &str, body: &Value) -> Result<Value, MachineError> {
        let conn = self.conn(id)?;
        if let Some(blocked) = self.mail_blocked(&conn) {
            return Err(blocked);
        }
        let token = self.token(&conn).await.ok_or_else(|| MachineError::new(502, "machine-unreachable", NO_KEY))?;
        let options = CallOptions::new("POST", REMOTE_MESSAGES_PATH, Some(&token), self.timings.mail_timeout_ms).json(body).pooled();
        let mut answer = None;
        let mut failure = None;
        for _ in 0..2 {
            match self.caller.call(conn.dest(), options.clone()).await {
                Ok(a) => {
                    answer = Some(a);
                    break;
                }
                Err(err) => failure = Some(err),
            }
        }
        let Some(answer) = answer else {
            return Err(self.unreachable_error(&conn, &failure.expect("a failed try")).await);
        };
        if answer.status == 401 {
            return Err(self.refused(&conn).await);
        }
        let data = parse_json(&answer.body);
        let name = friendly_machine_name(&conn.name());
        if answer.status != 200 && answer.status != 201 {
            let error = data.as_ref().and_then(|d| d.get("error")).and_then(Value::as_str).map(str::to_owned).unwrap_or_else(|| format!("{name} refused the message ({}).", answer.status));
            return Err(MachineError::plain(if (400..500).contains(&answer.status) { answer.status } else { 502 }, error));
        }
        match data {
            Some(data) if data.get("id").is_some_and(Value::is_string) && data.get("conversationId").is_some_and(Value::is_string) => Ok(data),
            _ => Err(MachineError::new(502, "machine-unreachable", format!("{name} gave an answer PodCode does not understand."))),
        }
    }

    /// Paired machines that can tell their engines' usage now (ACH-203).
    pub fn usage_machines(&self) -> Vec<Value> {
        self.all()
            .iter()
            .filter(|c| c.state() == "connected" && c.has_capability("usage"))
            .map(|c| {
                let s = c.lock();
                let engines: Vec<Value> = s.engines.as_object().map(|e| e.iter().filter(|(_, info)| crate::machines::route::truthy(info.get("available"))).map(|(k, _)| json!(k)).collect()).unwrap_or_default();
                json!({ "id": c.id, "name": friendly_machine_name(&s.name), "engines": engines })
            })
            .collect()
    }

    fn not_connected(&self, conn: &Conn) -> Option<MachineError> {
        (conn.state() != "connected").then(|| MachineError::new(502, "machine-unreachable", format!("{} is not connected yet. Try again in a moment.", friendly_machine_name(&conn.name()))))
    }

    /// A paired machine's usage for one engine (ACH-203), read there with its logins.
    pub async fn usage(&self, id: &str, engine: &str) -> Result<Value, MachineError> {
        let conn = self.conn(id)?;
        let blocked = self.unavailable(&conn).or_else(|| self.lacks(&conn, "GET /api/usage/:engine", None)).or_else(|| self.not_connected(&conn));
        if let Some(blocked) = blocked {
            return Err(blocked);
        }
        let answer = self.read(&conn, format!("/api/usage/{}", encode_uri_component(engine))).await?;
        let data = parse_json(&answer.body);
        if answer.status != 200 || !data.as_ref().is_some_and(|d| d.get("windows").is_some_and(Value::is_array)) {
            let error = data.as_ref().and_then(|d| d.get("error")).and_then(Value::as_str).map(str::to_owned);
            let message = error.unwrap_or_else(|| format!("{} could not tell its {engine} usage ({}).", friendly_machine_name(&conn.name()), answer.status));
            return Err(MachineError::plain(if answer.status == 404 { 404 } else { 502 }, message));
        }
        Ok(data.unwrap())
    }

    /// A machine's agent's transcript, newest last, for read_transcript (ACH-112).
    pub async fn entries(&self, id: &str, agent_id: &str) -> Result<Value, MachineError> {
        let conn = self.conn(id)?;
        if let Some(blocked) = self.unavailable(&conn).or_else(|| self.not_connected(&conn)) {
            return Err(blocked);
        }
        let answer = self.read(&conn, format!("/api/agents/{}/entries", encode_uri_component(agent_id))).await?;
        let data = parse_json(&answer.body);
        if answer.status != 200 || !data.as_ref().is_some_and(Value::is_array) {
            let error = data.as_ref().and_then(|d| d.get("error")).and_then(Value::as_str).map(str::to_owned);
            let message = error.unwrap_or_else(|| format!("{} could not show that transcript ({}).", friendly_machine_name(&conn.name()), answer.status));
            return Err(MachineError::plain(if answer.status == 404 { 404 } else { 502 }, message));
        }
        Ok(data.unwrap())
    }

    /// A GET for mail and usage: the key, one try, a 401 revokes.
    async fn read(&self, conn: &Conn, path: String) -> Result<CallResult, MachineError> {
        let token = self.token(conn).await.ok_or_else(|| MachineError::new(502, "machine-unreachable", NO_KEY))?;
        let options = CallOptions::new("GET", path, Some(&token), self.timings.mail_timeout_ms).pooled();
        let answer = match self.caller.call(conn.dest(), options).await {
            Ok(answer) => answer,
            Err(err) => return Err(self.unreachable_error(conn, &err).await),
        };
        if answer.status == 401 {
            return Err(self.refused(conn).await);
        }
        Ok(answer)
    }

    /// A machine's message involving one of this machine's agents: an answer waiting for it is
    /// collected, one it sent has its status passed on. True when it was such a message.
    fn own_mail(&self, conn: &Conn, message: &Value) -> bool {
        if conn.owns_peer(&message["toAgentId"]) {
            if message.get("status").and_then(Value::as_str) == Some("queued") {
                let me = self.arc();
                let (conn, message) = (conn.clone(), message.clone());
                self.spawn(async move { me.collect(&conn, &message).await });
            }
            return true;
        }
        if conn.owns_peer(&message["fromAgentId"]) {
            if let Some(mail) = self.mail() {
                let name = friendly_machine_name(&conn.name());
                let status = mail.status(conn.reference(), message.clone());
                self.spawn(async move {
                    if let Err(err) = status.await {
                        eprintln!("[machines] a status from {name} could not be passed on: {err}");
                    }
                });
            }
            return true;
        }
        false
    }

    /// Everything waiting there for this machine's agents (after a connect: what came while it was away).
    pub async fn collect_pending(&self, conn: &Conn) {
        if self.mail().is_none() || !conn.has_capability("messages") {
            return;
        }
        let Some(token) = self.token(conn).await else { return };
        let options = CallOptions::new("GET", REMOTE_PENDING_PATH, Some(&token), self.timings.request_timeout_ms).pooled();
        // Unreachable again: the next connect asks again.
        let Ok(answer) = self.caller.call(conn.dest(), options).await else { return };
        let list = if answer.status == 200 { parse_json(&answer.body) } else { None };
        let Some(Value::Array(list)) = list else { return };
        for message in list {
            if message.get("id").is_some_and(Value::is_string) && conn.owns_peer(&message["toAgentId"]) {
                self.collect(conn, &message).await;
            }
        }
    }

    /// Hand an answer to this machine's agent, then tell the machine it was collected. Taking the
    /// same message again changes nothing here, so a lost acknowledgement is safe to repeat.
    async fn collect(&self, conn: &Conn, message: &Value) {
        let Some(mail) = self.mail() else { return }; // nothing here takes mail yet: it waits there
        let key = format!("{}:{}", conn.id, template(message.get("id")));
        if !self.collecting.lock().unwrap().insert(key.clone()) {
            return;
        }
        let name = friendly_machine_name(&conn.name());
        let status = match mail.receive(conn.reference(), message.clone()).await {
            Ok(status) => Some(status),
            Err(MailFailure::Later(err)) => {
                eprintln!("[machines] an answer from {name} waits there: {err}");
                None
            }
            Err(MailFailure::Failed(err)) => {
                eprintln!("[machines] an answer from {name} could not be delivered: {err}");
                Some("cancelled".to_string())
            }
        };
        if let Some(status) = status {
            if let Some(token) = self.token(conn).await {
                let path = remote_collected_path(&template(message.get("id")));
                let options = CallOptions::new("POST", path, Some(&token), self.timings.request_timeout_ms).json(&json!({ "status": status })).pooled();
                let _ = self.caller.call(conn.dest(), options).await;
            }
        }
        self.collecting.lock().unwrap().remove(&key);
    }

    // ---- the machine routes (local only) ---------------------------------------------------------

    /// Pair with the machine a pairing link names, and connect.
    pub async fn add(&self, body: &Value) -> Result<Value, MachineError> {
        let mut pairing = None;
        let result = self.pair(body, &mut pairing).await;
        if let Some((host, port)) = pairing {
            self.route.done(&host, port);
        }
        result
    }

    async fn pair(&self, body: &Value, pairing: &mut Option<(String, u16)>) -> Result<Value, MachineError> {
        let link = body.get("link").and_then(Value::as_str).and_then(parse_pairing_link);
        let Some((host, port, code)) = link else {
            return Err(MachineError::new(400, "bad-link", "That is not a PodCode pairing link. Copy it again from the other machine's Settings > Remote access."));
        };
        let Ok(address) = check_bind_address(&json!(host)) else {
            return Err(MachineError::new(400, "bad-link", "That link points at an address PodCode does not pair with: only Tailscale and private LAN addresses."));
        };
        let host = address.address;
        *pairing = Some((host.clone(), port));
        let dest = Dest { id: None, host: host.clone(), port };
        let options = CallOptions::new("POST", PAIR_PATH, None, self.timings.request_timeout_ms).json(&json!({ "code": code, "name": (self.device_name)() }));
        let res = match self.caller.call(dest.clone(), options).await {
            Ok(res) => res,
            Err(err) => {
                let (state, message) = self.classify(&err, &host, port, None).await;
                return Err(MachineError::new(502, if state == "local-network-blocked" { "local-network-blocked" } else { "unreachable" }, message));
            }
        };
        let answer = parse_json(&res.body);
        let error = answer.as_ref().and_then(|a| a.get("error")).and_then(Value::as_str);
        match res.status {
            403 => return Err(MachineError::new(403, "pairing-refused", "That pairing link was used, expired or replaced. Make a new one on the other machine.")),
            429 => return Err(MachineError::new(429, "rate-limited", error.map(|e| slice_units(e, 200)).unwrap_or_else(|| "Too many pairing attempts. Try again in a minute.".into()))),
            409 => return Err(MachineError::new(409, "machine-full", "The other machine has too many paired devices. Remove one there first.")),
            _ => {}
        }
        let token = answer.as_ref().and_then(|a| a.get("token")).and_then(Value::as_str).filter(|t| valid_token(t));
        let device = answer.as_ref().and_then(|a| a.get("device")).and_then(|d| d.get("id")).and_then(Value::as_str);
        let (201, Some(answer), Some(token), Some(device)) = (res.status, answer.as_ref(), token, device) else {
            return Err(MachineError::new(502, "pairing-failed", format!("The other machine answered {}. Is it running PodCode with remote access on?", res.status)));
        };
        let instance = answer.get("instanceId").and_then(Value::as_str).filter(|i| valid_instance_id(i)).map(str::to_owned);
        let existing = self.same_podcode(&host, port, instance.as_deref(), token).await;
        let name = clean_machine_name(body.get("name"));
        let name = if !name.is_empty() {
            name
        } else if let Some(existing) = existing.as_ref().filter(|e| !e.name.is_empty()) {
            existing.name.clone()
        } else {
            let answered = clean_machine_name(answer.get("machine"));
            self.unique_name(if answered.is_empty() { host.clone() } else { answered }, &host)
        };
        let record = MachineRecord {
            id: match &existing {
                Some(e) => e.id.clone(),
                None => new_machine_id(&mut self.ids.lock().unwrap()),
            },
            name,
            host: host.clone(),
            port,
            device_id: device.to_string(),
            added_at: existing.as_ref().map(|e| e.added_at).unwrap_or_else(|| self.now()),
            instance_id: instance,
        };
        self.store.lock().await.put(&record, token).await.map_err(|e| MachineError::plain(500, e.to_string()))?;
        if let Some(old) = self.get(&record.id) {
            self.stop(&old);
        }
        let conn = Connection::new(&record);
        {
            let mut s = conn.lock();
            s.host_name = answer.get("machine").and_then(Value::as_str).map(str::to_owned);
            s.api_version = answer.get("apiVersion").filter(|v| v.is_number()).cloned().unwrap_or(Value::Null);
            s.server = answer.get("server").filter(|v| !v.is_null()).cloned().unwrap_or(Value::Null);
        }
        self.conns.lock().unwrap().insert(record.id.clone(), conn.clone());
        self.changed();
        let view = conn.view();
        let me = self.arc();
        self.spawn(async move { me.connect(&conn).await });
        Ok(view)
    }

    /// The machine a new pairing is, if it is one already in the list (machines.ts samePodCode):
    /// an instance id is only a claim, so another address must prove it holds the stored secret.
    async fn same_podcode(&self, host: &str, port: u16, instance: Option<&str>, new_token: &str) -> Option<MachineRecord> {
        let by_instance = match instance {
            Some(i) => self.store.lock().await.find_by_instance(i),
            None => None,
        };
        if let Some(record) = by_instance {
            if record.host == host && record.port == port {
                return Some(record);
            }
            return self.proves(&record, host, port, new_token).await.then_some(record);
        }
        let by_address = self.store.lock().await.find_by_address(host, port)?;
        match (&by_address.instance_id, instance) {
            (Some(stored), Some(claimed)) if stored != claimed => None,
            _ => Some(by_address),
        }
    }

    /// Whether the PodCode at host:port holds `record`'s device secret (asked with the new pairing's token).
    async fn proves(&self, record: &MachineRecord, host: &str, port: u16, new_token: &str) -> bool {
        let stored = self.store.lock().await.token(&record.id).await;
        let Some(stored) = stored.filter(|_| !record.device_id.is_empty()) else { return false };
        let nonce = data_encoding::BASE64URL_NOPAD.encode(&(self.nonces.lock().unwrap())(24));
        let dest = Dest { id: None, host: host.into(), port };
        let options = CallOptions::new("POST", PROVE_PATH, Some(new_token), self.timings.connect_timeout_ms).json(&json!({ "deviceId": record.device_id, "nonce": nonce }));
        let Ok(res) = self.caller.call(dest, options).await else { return false };
        let proof = if res.status == 200 { parse_json(&res.body).and_then(|b| b.get("proof").and_then(Value::as_str).map(str::to_owned)) } else { None };
        let expected = device_proof(&token_secret_hash(&stored), &host_for(host, port), &nonce);
        // Equal lengths compared in constant time (timingSafeEqual).
        proof.is_some_and(|p| crate::auth::user_key_ok(&expected, Some(&p)))
    }

    /// A name no other machine has: the address is added when it would repeat one.
    fn unique_name(&self, name: String, host: &str) -> String {
        let taken = self.all().iter().any(|c| c.name() == name);
        if taken { clean_machine_name(Some(&json!(format!("{name} ({host})")))) } else { name }
    }

    pub async fn rename(&self, id: &str, name: Option<&Value>) -> Result<Value, MachineError> {
        let conn = self.conn(id)?;
        let clean = clean_machine_name(name);
        if clean.is_empty() {
            return Err(MachineError::new(400, "bad-name", "Give the machine a name."));
        }
        conn.lock().name = clean.clone();
        let _ = self.store.lock().await.rename(id, &clean);
        self.broadcast_snapshot().await;
        self.broadcast_terminals().await;
        self.changed();
        Ok(conn.view())
    }

    /// Forget a machine here: its connection, its objects and its token. It stays paired there until revoked there.
    pub async fn remove(&self, id: &str) -> Result<(), MachineError> {
        let conn = self.conn(id)?;
        self.stop(&conn);
        self.conns.lock().unwrap().shift_remove(id);
        let _ = self.store.lock().await.remove(id);
        self.broadcast_snapshot().await;
        self.broadcast_terminals().await;
        if !conn.lock().browser_tabs.is_empty() {
            self.broadcast(json!({ "type": "browserTabs", "machineId": id, "tabs": [] }));
        }
        self.changed();
        Ok(())
    }

    pub async fn reconnect(&self, id: &str) -> Result<Value, MachineError> {
        let conn = self.conn(id)?;
        self.restart(&conn).await;
        Ok(conn.view())
    }

    /// A relay of this machine's terminal or browser tab, closed with (code, reason) when it goes away.
    pub(crate) fn add_relay(&self, conn: &Conn) -> (u64, tokio::sync::mpsc::UnboundedReceiver<(u16, String)>) {
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        let id = self.serial();
        conn.lock().relays.push((id, tx));
        (id, rx)
    }

    pub(crate) fn drop_relay(&self, conn: &Conn, id: u64) {
        conn.lock().relays.retain(|(r, _)| *r != id);
    }

    pub(crate) fn caller(&self) -> &Arc<dyn Caller> {
        &self.caller
    }

    pub(crate) fn local(&self) -> &Arc<dyn LocalView> {
        &self.local
    }
}
