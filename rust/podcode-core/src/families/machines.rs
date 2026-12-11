//! The "remote" family's paired machines (ACH-376, R12e2 of docs/rust-migration/PLAN.md): with
//! rust.json's front door and `families.remote` on Rust and the core in TypeScript, podcode-core holds
//! the machines this PodCode is paired with (src/machines): one connection to each, their objects
//! merged into this machine's views, and every request for one of their objects passed on to its
//! machine. TypeScript holds none (server/index.ts, server/rustMachines.ts). Under "core": "rust" the
//! same (ACH-389): the core hub merges them into this Mac's windows, and their mail goes to and from
//! the core's Mailbox in process (families/paired_mail.rs); R12d's listener is families/remote.rs,
//! the same switch.
//!
//! On the front door (local, behind its gate), ahead of the other families:
//! - /api/machines and its routes (machines.ts registerRoutes);
//! - a listed route that names a machine's object (machines.ts router: a parameter, `agent`,
//!   `project` or `ids`, or a body's id field, so a JSON body is read while any machine is paired):
//!   passed on or refused; a request that turns out not to be a machine's goes back through the front
//!   door marked (MARKER), so the other families and TypeScript answer it exactly as it came;
//! - GET /api/state and GET /api/terminals: this machine's own answer, merged with the machines';
//! - /ws/terminal/<machine id> and /ws/browser/<machine id>: under core=ts TypeScript checks the
//!   handshake, then the page's socket is relayed here; under core=rust the core checks it and hands
//!   it over (`serve_page_socket`, ACH-455);
//! - /ws: the first snapshot and later snapshots and terminals merged, the machines' events added, and
//!   their browser tabs after a window's first snapshot (events.rs);
//! - /api/internal/rust-machines/*: what TypeScript's manager asks of the machines (rustMachines.ts).
//!
//! Until R13 gives podcode-core its own channel to the desktop app, its safeStorage and LAN relays are
//! reached through TypeScript (POST /api/internal/machines/:operation, the run key), as is the
//! manager's mail sink, and the manager's synchronous reads are a mirror pushed there on change.

use crate::events::EventHooks;
use crate::family::{Context, Family, Reply};
use crate::proxy::{self, full, Body, BoxError, Front};
use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::{body::Incoming, header, Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use podcode_core::machines::client::{HttpCaller, WsFeeds};
use podcode_core::machines::core::{BoxFuture, Deps, LocalNetwork, LocalView, MailFailure, MailSink, Machines, Timings};
use podcode_core::machines::forward::{Outcome, Reply as MachineReply, Request as MachineRequest};
use podcode_core::machines::protocol::encode_uri_component;
use podcode_core::machines::relay::{attach_browser, attach_terminal};
use podcode_core::machines::route::{ConnectError, MachineRoute, MachineTarget, TargetFuture};
use podcode_core::remote_local_network::{self, LocalNetworkCheck};
use podcode_core::remote_routes::{decode_uri_component, LOCAL_ONLY_ROUTES, REMOTE_ROUTES};
use podcode_core::remote_store::{clean_machine_name, os_entropy, system_clock, MachineStore, SealFuture, SealKind, Sealer};
use podcode_core::remote_view::{split_remote_id, LanMachine};
use serde_json::{json, Map, Value};
use std::sync::{Arc, OnceLock, Weak};
use std::time::Duration;
use tokio::sync::{broadcast, mpsc, Notify};
use tokio_tungstenite::{tungstenite::protocol::Role, WebSocketStream};

/// A request sent back through the front door: this family declines it, so the rest answer as for a window.
pub const MARKER: &str = "x-podcode-machines-local";
/// What TypeScript's manager asks of the machines (server/rustMachines.ts RUST_MACHINES_ROUTES).
const INTERNAL: &str = "/api/internal/rust-machines/";
/// The largest body read: a raw upload's (express.raw's 4 MB); JSON stops at 2 MB on its own.
const BODY_LIMIT: usize = 4 * 1024 * 1024;
/// How long one call to TypeScript's bridge may take.
const BRIDGE_TIME: Duration = Duration::from_secs(10);

static CONTRACT_RUN: OnceLock<bool> = OnceLock::new();

/// main.rs: whether this is a contract run (its key accepted, server mode). Once.
pub fn set_contract_run(accepted: bool) {
    let _ = CONTRACT_RUN.set(accepted);
}

type Key = Arc<dyn Fn() -> Option<String> + Send + Sync>;

#[derive(Default)]
struct Shared {
    machines: OnceLock<Arc<Machines>>,
    events: OnceLock<broadcast::Sender<String>>,
    /// The user's key, as the front door has it: a request is claimed only when it carries it.
    key: OnceLock<Key>,
}

impl Shared {
    /// Whether the request carries the user's key, the one the front door will accept (constant time).
    fn keyed(&self, req: &Request<Incoming>) -> bool {
        let Some(key) = self.key.get().and_then(|key| key()) else { return false };
        podcode_core::auth::user_key_ok(&key, req.headers().get("x-podcode-user").and_then(|v| v.to_str().ok()))
    }
}

pub struct MachinesFamily {
    shared: Arc<Shared>,
    /// R12d's family, whose Settings Local Network check classify shares (one cache, one probe at a time).
    remote: Option<Arc<crate::families::remote::RemoteFamily>>,
}

impl MachinesFamily {
    pub fn new() -> Self {
        let shared = Arc::new(Shared::default());
        let _ = shared.events.set(broadcast::channel(256).0);
        MachinesFamily { shared, remote: None }
    }

    pub fn with_remote(remote: Arc<crate::families::remote::RemoteFamily>) -> Self {
        MachinesFamily { remote: Some(remote), ..Self::new() }
    }
}

impl Default for MachinesFamily {
    fn default() -> Self {
        Self::new()
    }
}

/// `/ws/terminal/<id>` or `/ws/browser/<id>` for a machine's id, as app.ts's upgrade handler reads them.
#[derive(Clone, Copy, PartialEq, Debug)]
enum Socket {
    Terminal,
    Browser,
}

fn remote_socket(path: &str) -> Option<(Socket, String)> {
    let (kind, id, max) = match (path.strip_prefix("/ws/terminal/"), path.strip_prefix("/ws/browser/")) {
        (Some(id), _) => (Socket::Terminal, id, 64),
        (None, Some(id)) => (Socket::Browser, id, 80),
        (None, None) => return None,
    };
    let ok = (1..=max).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    (ok && split_remote_id(id).is_some()).then(|| (kind, id.to_string()))
}

fn machine_route(path: &str) -> bool {
    path == "/api/machines" || path.starts_with("/api/machines/")
}

/// GET /api/state or /api/terminals (one trailing slash, case-sensitive, as Express routes them).
#[derive(Clone, Copy, PartialEq, Debug)]
enum View {
    State,
    Terminals,
}

fn view_route(method: &Method, path: &str) -> Option<View> {
    if method != Method::GET && method != Method::HEAD {
        return None;
    }
    match path.strip_suffix('/').unwrap_or(path) {
        "/api/state" => Some(View::State),
        "/api/terminals" => Some(View::Terminals),
        _ => None,
    }
}

/// Whether one of the routes machines.ts's router lists matches (method and path).
fn router_route(method: &str, path: &str) -> bool {
    let method = if method == "HEAD" { "GET" } else { method };
    let path = path.strip_suffix('/').unwrap_or(path);
    let got: Vec<&str> = path.split('/').collect();
    REMOTE_ROUTES.iter().copied().chain(LOCAL_ONLY_ROUTES.iter().map(|(k, _)| *k)).any(|key| {
        let Some((m, route)) = key.split_once(' ') else { return false };
        if m != method || !route.starts_with("/api/") || route.starts_with("/api/machines") || route.starts_with("/api/remote") {
            return false;
        }
        let want: Vec<&str> = route.split('/').collect();
        want.len() == got.len() && want.iter().zip(&got).all(|(w, g)| if w.starts_with(':') { !g.is_empty() } else { w == g })
    })
}

/// Whether a request target names a machine's object (`mach_<8 hex>--`), decoded or not.
fn names_machine(target: &str) -> bool {
    let decoded = decode_uri_component(&target.replace('+', " ")).unwrap_or_else(|| target.to_string());
    [target, decoded.as_str()].iter().any(|text| {
        text.match_indices("mach_").any(|(at, _)| {
            let rest = &text.as_bytes()[at + 5..];
            rest.len() >= 10 && rest[..8].iter().all(|b| b.is_ascii_hexdigit()) && &rest[8..10] == b"--"
        })
    })
}

fn json_body(req: &Request<Incoming>) -> bool {
    let media = req.headers().get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).map(|t| t.split(';').next().unwrap_or("").trim().to_ascii_lowercase());
    let sized = req.headers().get(header::CONTENT_LENGTH).and_then(|v| v.to_str().ok()).and_then(|v| v.trim().parse::<u64>().ok()).is_some_and(|n| n > 0);
    media.as_deref() == Some("application/json") && (sized || req.headers().contains_key(header::TRANSFER_ENCODING))
}

fn empty() -> Body {
    Full::new(Bytes::new()).map_err(|never| match never {}).boxed_unsync()
}

fn json_response(status: StatusCode, value: &Value) -> Response<Body> {
    full(status, "application/json; charset=utf-8", podcode_core::js::stringify(value))
}

fn reply(r: MachineReply) -> Response<Body> {
    let mut builder = Response::builder().status(r.status);
    if let Some(kind) = &r.content_type {
        builder = builder.header(header::CONTENT_TYPE, kind);
    }
    for (name, value) in &r.headers {
        builder = builder.header(name.as_str(), value.as_str());
    }
    builder.body(Full::new(Bytes::from(r.body)).map_err(|never| match never {}).boxed_unsync()).unwrap_or_else(|_| full(StatusCode::BAD_GATEWAY, "text/plain; charset=utf-8", "Bad answer from the machine."))
}

/// The request again, through the front door (or TypeScript before the door listens), marked.
async fn redispatch(ctx: &Context, mut parts: hyper::http::request::Parts, body: Bytes) -> Response<Body> {
    parts.headers.insert(MARKER, header::HeaderValue::from_static("1"));
    proxy::forward_buffered(ctx.public_port().unwrap_or(ctx.upstream), parts, body).await
}

/// A body, frame by frame, up to `limit` bytes; None past it or on an error.
async fn read_limited<B>(mut body: B, limit: usize) -> Option<Bytes>
where
    B: hyper::body::Body<Data = Bytes> + Unpin,
{
    let mut bytes = Vec::new();
    while let Some(frame) = body.frame().await {
        if let Some(data) = frame.ok()?.data_ref() {
            if bytes.len() + data.len() > limit {
                return None;
            }
            bytes.extend_from_slice(data);
        }
    }
    Some(Bytes::from(bytes))
}

async fn read_all(body: Body) -> Option<Bytes> {
    read_limited(body, 64 * 1024 * 1024).await
}

impl Family for MachinesFamily {
    fn name(&self) -> &'static str {
        "remote"
    }

    fn owns(&self, req: &Request<Incoming>) -> bool {
        let Some(machines) = self.shared.machines.get() else { return false };
        if req.headers().contains_key(MARKER) {
            return false;
        }
        let path = req.uri().path();
        if proxy::is_upgrade(req) {
            return remote_socket(path).is_some();
        }
        // The front door tries only the first family that owns a request: one without the user's key
        // (an agent's Bearer call to /api/comms, the push guard's) is never claimed here, so a family
        // that proves its own caller still sees it, and TypeScript answers the rest as before.
        if !self.shared.keyed(req) || crate::core_runtime::router::is_open_route(req.method(), path) {
            return false;
        }
        if path.starts_with(INTERNAL) || machine_route(path) || view_route(req.method(), path).is_some() {
            return true;
        }
        let target = req.uri().path_and_query().map(|p| p.as_str()).unwrap_or(path);
        router_route(req.method().as_str(), path) && (names_machine(target) || (json_body(req) && !machines.is_empty()))
    }

    fn handle<'a>(&'a self, req: Request<Incoming>, ctx: &'a Context) -> Reply<'a> {
        Box::pin(async move {
            let Some(machines) = self.shared.machines.get().cloned() else { return Err(req) };
            let path = req.uri().path().to_string();
            if let Some(operation) = path.strip_prefix(INTERNAL) {
                return Ok(internal(&machines, operation.to_string(), req).await);
            }
            if proxy::is_upgrade(&req) {
                let Some((kind, id)) = remote_socket(&path) else { return Err(req) };
                return Ok(socket(machines, ctx.upstream, req, kind, id).await);
            }
            if let Some(view) = view_route(req.method(), &path) {
                return Ok(merged_view(&machines, ctx, req, view).await);
            }
            let (parts, body) = req.into_parts();
            let Some(bytes) = read_limited(body, BODY_LIMIT).await else {
                return Ok(json_response(StatusCode::PAYLOAD_TOO_LARGE, &json!({ "error": "request entity too large" })));
            };
            let request = MachineRequest {
                method: parts.method.to_string(),
                target: parts.uri.path_and_query().map(|p| p.to_string()).unwrap_or_else(|| parts.uri.path().to_string()),
                headers: parts.headers.iter().map(|(k, v)| (k.as_str().to_string(), String::from_utf8_lossy(v.as_bytes()).into_owned())).collect(),
                body: bytes.to_vec(),
            };
            Ok(match machines.serve(&request).await {
                Outcome::Reply(r) => reply(r),
                Outcome::Next => redispatch(ctx, parts, bytes).await,
            })
        })
    }

    /// A page's socket to a machine's terminal or tab, signed in with a socket ticket rather than the
    /// key: TypeScript checks its handshake (the ticket, the key, the origin) before anything is
    /// relayed, and its refusal goes back to the page as it came (`socket`).
    fn checks_caller(&self, req: &Request<Incoming>) -> bool {
        self.shared.machines.get().is_some() && !req.headers().contains_key(MARKER) && proxy::is_upgrade(req) && remote_socket(req.uri().path()).is_some()
    }

    /// Under core=rust (ACH-455) the core checks a page's socket to a machine's terminal or tab and
    /// hands it over here; never one with the machines-local marker (a device's own call, ACH-N275).
    fn takes_page_socket(&self, req: &Request<Incoming>) -> bool {
        self.shared.machines.get().is_some() && !req.headers().contains_key(MARKER) && proxy::is_upgrade(req) && remote_socket(req.uri().path()).is_some()
    }

    fn serve_page_socket(&self, path: String, io: hyper::upgrade::Upgraded) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> {
        let machines = self.shared.machines.get().cloned();
        Box::pin(async move {
            let (Some(machines), Some((kind, id))) = (machines, remote_socket(&path)) else { return };
            let ws = WebSocketStream::from_raw_socket(TokioIo::new(io), Role::Server, None).await;
            match kind {
                Socket::Terminal => attach_terminal(machines, id, ws).await,
                Socket::Browser => attach_browser(machines, id, ws).await,
            }
        })
    }

    fn event_hooks(&self) -> Option<Arc<dyn EventHooks>> {
        Some(self.shared.clone())
    }

    fn boot(&self, front: &Arc<Front>) {
        let door = Arc::downgrade(front);
        let key: Key = Arc::new(move || door.upgrade()?.context.bridge_key());
        let _ = self.shared.key.set(key.clone());
        let at = Arc::downgrade(front);
        let bridge = Bridge { key, door: Arc::new(move || at.upgrade()?.context.public_port()), upstream: front.upstream, in_core: front.context.core().is_some() };
        let mut store = MachineStore::new(&front.context.data_dir, Box::new(BridgeSealer(bridge.clone())), system_clock());
        store.load();
        let (lan_tx, lan_rx) = mpsc::unbounded_channel();
        tokio::spawn(lan_events(bridge.clone(), lan_rx));
        let route: Arc<dyn MachineRoute> = Arc::new(BridgeRoute { bridge: bridge.clone(), events: lan_tx });
        let timings = Timings::default();
        let mirror = Arc::new(Notify::new());
        let events = self.shared.events.get().expect("made in new").clone();
        let changed = mirror.clone();
        let probe = bridge.clone();
        let settings = self.remote.clone();
        let local_network: LocalNetwork = Arc::new(move || {
            let bridge = probe.clone();
            let shared = settings.as_ref().and_then(|remote| remote.local_network());
            Box::pin(async move { local_network_state(&bridge, shared).await })
        });
        let clock = system_clock();
        let machines = Machines::new(Deps {
            store,
            hub: Arc::new(move |event| {
                let _ = events.send(podcode_core::js::stringify(&event));
                changed.notify_one();
            }),
            local: Arc::new(Loopback(bridge.clone())),
            local_network: Some(local_network),
            route: route.clone(),
            caller: Arc::new(HttpCaller { route }),
            feeds: Arc::new(WsFeeds::new(timings.clone())),
            timings,
            device_name: Arc::new(device_name),
            now: Arc::from(clock),
            ids: os_entropy(),
            nonces: os_entropy(),
        });
        // Under "core": "rust" the Mailbox is the core's (ACH-389): mail goes between it and the machines
        // in process, and the core hub merges the machines into this Mac's windows. Otherwise
        // TypeScript's manager takes the mail, as before.
        let core = front.context.core().and_then(|core| core.presentation.comms().map(|c| (core.clone(), c)));
        match &core {
            Some((core, (comms, issues))) => {
                comms.set_hooks(Arc::new(crate::families::paired_mail::MachinesMail(Arc::downgrade(&machines))));
                machines.set_mail(Arc::new(crate::families::paired_mail::CoreSink { core: Arc::downgrade(core), comms: comms.clone(), issues: issues.clone() }));
            }
            None => machines.set_mail(Arc::new(BridgeMail(bridge.clone()))),
        }
        if self.shared.machines.set(machines.clone()).is_ok() {
            // Once the machines are set, so the hub's subscription reaches their events.
            if let Some((core, _)) = &core {
                core.hub.set_hooks(self.shared.clone());
                // What a local send may mention of the machines (pairedMail.ts pairedMentions, ACH-428).
                let paired = Arc::downgrade(&machines);
                core.set_paired_mentions(Arc::new(move || paired.upgrade().map_or_else(|| json!({ "agents": [], "projects": [] }), |m| m.paired())));
            }
            machines.start();
            // The mirror is for TypeScript's readers (rustMachines.ts RustMachines), which only a
            // TypeScript core asks; under "core": "rust" the core serves them itself (ACH-453).
            if core.is_none() {
                tokio::spawn(push_mirror(Arc::downgrade(&machines), bridge, mirror.clone()));
                mirror.notify_one();
            }
        }
    }

    fn stop(&self) {
        if let Some(machines) = self.shared.machines.get() {
            machines.close();
        }
    }
}

// ---- /ws ----------------------------------------------------------------------------------------

impl EventHooks for Shared {
    fn active(&self) -> bool {
        self.machines.get().is_some()
    }
    fn patch_snapshot(&self, frame: &mut Value) -> bool {
        let Some(machines) = self.machines.get() else { return false };
        let Some(data) = frame.get_mut("data") else { return false };
        *data = machines.snapshot(data.take());
        true
    }
    fn subscribe(&self) -> Option<broadcast::Receiver<String>> {
        self.machines.get()?;
        self.events.get().map(broadcast::Sender::subscribe)
    }
    /// Only a `snapshot` or `terminals` frame carries the machines' part.
    fn patches_event(&self, kind: &str) -> bool {
        matches!(kind, "snapshot" | "terminals")
    }
    fn patch_event(&self, frame: &mut Value) -> bool {
        let Some(machines) = self.machines.get() else { return false };
        match frame.get("type").and_then(Value::as_str) {
            Some("snapshot") => self.patch_snapshot(frame),
            Some("terminals") => match frame.get_mut("terminals") {
                Some(Value::Array(list)) => {
                    *list = machines.terminals(std::mem::take(list));
                    true
                }
                _ => false,
            },
            _ => false,
        }
    }
    fn after_snapshot(&self) -> Vec<String> {
        self.machines.get().map(|m| m.browser_tab_events().iter().map(podcode_core::js::stringify).collect()).unwrap_or_default()
    }
}

// ---- requests -----------------------------------------------------------------------------------

/// GET /api/state or /api/terminals: this machine's own answer, merged with the machines'.
async fn merged_view(machines: &Machines, ctx: &Context, req: Request<Incoming>, view: View) -> Response<Body> {
    // Under "core": "rust" this Mac's state is the core's own (ACH-499): taken in process and merged,
    // then written once. Through the front door again it was written, read back and parsed (1.7 MB on
    // the soak's home) before the merge, more than doubling GET /api/state against TypeScript.
    if let (View::State, Some(core)) = (&view, ctx.core()) {
        return json_response(StatusCode::OK, &machines.snapshot(core.snapshot().await));
    }
    let (parts, _) = req.into_parts();
    let mut get = parts.clone();
    get.method = Method::GET;
    let response = redispatch(ctx, get, Bytes::new()).await;
    if response.status() != StatusCode::OK {
        return response;
    }
    let (answer, body) = response.into_parts();
    let Some(bytes) = read_all(body).await else { return full(StatusCode::BAD_GATEWAY, "text/plain; charset=utf-8", "front door: the answer could not be read") };
    let Ok(local) = serde_json::from_slice::<Value>(&bytes) else {
        return Response::from_parts(answer, Full::new(bytes).map_err(|never| match never {}).boxed_unsync());
    };
    let merged = match (view, local) {
        (View::State, local) => machines.snapshot(local),
        (View::Terminals, Value::Array(list)) => Value::Array(machines.terminals(list)),
        (View::Terminals, other) => other,
    };
    let mut response = json_response(StatusCode::OK, &merged);
    if let Some(cache) = answer.headers.get(header::CACHE_CONTROL) {
        response.headers_mut().insert(header::CACHE_CONTROL, cache.clone());
    }
    response
}

/// A page's socket to a machine's terminal or tab: TypeScript sees the handshake first and decides (its
/// key, a socket ticket, the origin); on its 101 the page's socket is relayed here.
async fn socket(machines: Arc<Machines>, upstream: u16, mut req: Request<Incoming>, kind: Socket, id: String) -> Response<Body> {
    let page_side = hyper::upgrade::on(&mut req);
    let mut sender = match proxy::connect::<Incoming>(upstream).await {
        Ok(sender) => sender,
        Err(response) => return response,
    };
    let mut response = match sender.send_request(req).await {
        Ok(response) => response,
        Err(err) => return full(StatusCode::BAD_GATEWAY, "text/plain; charset=utf-8", format!("front door: {err}")),
    };
    if response.status() != StatusCode::SWITCHING_PROTOCOLS {
        return response.map(|b| b.map_err(BoxError::from).boxed_unsync());
    }
    let typescript_side = hyper::upgrade::on(&mut response);
    tokio::spawn(async move {
        let (page, typescript) = tokio::join!(page_side, typescript_side);
        drop(typescript);
        if let Ok(page) = page {
            let ws = WebSocketStream::from_raw_socket(TokioIo::new(page), Role::Server, None).await;
            match kind {
                Socket::Terminal => attach_terminal(machines, id, ws).await,
                Socket::Browser => attach_browser(machines, id, ws).await,
            }
        }
    });
    // TypeScript's 101, without an extension: frames are written here uncompressed.
    let (mut parts, _) = response.into_parts();
    parts.headers.remove(header::SEC_WEBSOCKET_EXTENSIONS);
    Response::from_parts(parts, empty())
}

/// What TypeScript's manager asks (server/rustMachines.ts): a message, a transcript, a machine's usage.
async fn internal(machines: &Machines, operation: String, req: Request<Incoming>) -> Response<Body> {
    if req.method() != Method::POST {
        return json_response(StatusCode::NOT_FOUND, &json!({ "error": "Not found." }));
    }
    let Some(bytes) = read_limited(req.into_body(), 2 * 1024 * 1024).await else {
        return json_response(StatusCode::PAYLOAD_TOO_LARGE, &json!({ "error": "request entity too large" }));
    };
    let body: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    let machine = body.get("machineId").and_then(Value::as_str).unwrap_or("");
    let result = match operation.as_str() {
        "send" => machines.send_mail(machine, body.get("body").unwrap_or(&Value::Null)).await,
        "entries" => machines.entries(machine, body.get("agentId").and_then(Value::as_str).unwrap_or("")).await,
        "usage" => machines.usage(machine, body.get("engine").and_then(Value::as_str).unwrap_or("")).await,
        _ => return json_response(StatusCode::NOT_FOUND, &json!({ "error": "Not found." })),
    };
    match result {
        Ok(value) => json_response(StatusCode::OK, &value),
        Err(err) => json_response(StatusCode::from_u16(err.status).unwrap_or(StatusCode::BAD_GATEWAY), &err.body()),
    }
}

// ---- TypeScript's side: the desktop app's seams, this machine's views, mail and the mirror --------

#[derive(Clone)]
struct Bridge {
    /// The run key (the user's), once podcode-core has it.
    key: Key,
    /// The front door's own port, once it listens.
    door: Arc<dyn Fn() -> Option<u16> + Send + Sync>,
    upstream: u16,
    /// Under "core": "rust" (ACH-453): the desktop app's services are asked over the core's own
    /// channel to it, never through TypeScript (rustMachines.ts mountRustMachines, answered here).
    in_core: bool,
}

impl Bridge {
    fn key(&self) -> Option<String> {
        (self.key)()
    }

    /// POST /api/internal/machines/<operation> on TypeScript: its status and JSON (Null for none). Under
    /// "core": "rust" the core answers it itself, as TypeScript did (ACH-453).
    async fn call(&self, operation: &str, body: Value) -> Option<(StatusCode, Value)> {
        if self.in_core {
            if let Some(answer) = in_core(crate::desktop::client(), operation, &body).await {
                return Some(answer);
            }
        }
        tokio::time::timeout(BRIDGE_TIME, async {
            let request = Request::builder()
                .method(Method::POST)
                .uri(format!("/api/internal/machines/{operation}"))
                .header(header::HOST, format!("127.0.0.1:{}", self.upstream))
                .header("x-podcode-user", self.key()?)
                .header(header::CONTENT_TYPE, "application/json")
                .body(())
                .ok()?;
            let response = proxy::forward_buffered(self.upstream, request.into_parts().0, Bytes::from(serde_json::to_vec(&body).ok()?)).await;
            let status = response.status();
            let bytes = read_all(response.into_body()).await?;
            let value = if bytes.is_empty() { Value::Null } else { serde_json::from_slice(&bytes).ok()? };
            Some((status, value))
        })
        .await
        .ok()
        .flatten()
    }

    /// A GET through the front door, marked: this machine's own answer, as a window would have it.
    async fn local(&self, path: &str) -> Option<Value> {
        tokio::time::timeout(BRIDGE_TIME, async {
            let port = (self.door)().unwrap_or(self.upstream);
            let request = Request::builder().method(Method::GET).uri(path).header(header::HOST, format!("127.0.0.1:{port}")).header("x-podcode-user", self.key()?).header(MARKER, "1").body(()).ok()?;
            let response = proxy::forward_buffered(port, request.into_parts().0, Bytes::new()).await;
            if response.status() != StatusCode::OK {
                return None;
            }
            serde_json::from_slice(&read_all(response.into_body()).await?).ok()
        })
        .await
        .ok()
        .flatten()
    }
}

/// rustMachines.ts mountRustMachines, answered in the core (ACH-453, the R13 gate): the desktop app's
/// safeStorage and LAN relays over the core's own channel to it (desktop.rs, ACH-397); with no app
/// (headless, a contract run) what TypeScript answered without one: nothing sealed or opened
/// (plainSealer), connections direct, the app's notices dropped. The mirror has no reader under
/// "core": "rust" (the core serves the machines' mail and usage itself): taken and dropped. Mail goes
/// to the core in process (CoreSink), so it never comes here; None leaves it to TypeScript.
async fn in_core(client: Option<podcode_core::desktop_channel::Client>, operation: &str, body: &Value) -> Option<(StatusCode, Value)> {
    use podcode_core::desktop_channel::{Sealer as _, LAN_MESSAGE, LAN_TIMEOUT, SEAL_TIMEOUT};
    use data_encoding::BASE64URL_NOPAD;
    let refused = |message: &str| Some((StatusCode::BAD_REQUEST, json!({ "error": message })));
    match operation {
        "seal" | "open" => {
            let Some(data) = body.get("data").and_then(Value::as_str) else { return refused("Give the text.") };
            let out = match client {
                Some(client) => {
                    let sealer = podcode_core::desktop_channel::ChannelSealer::new(client);
                    if operation == "seal" { sealer.seal(data).await } else { sealer.open(data).await }
                }
                None => None,
            };
            Some((StatusCode::OK, json!({ "data": out })))
        }
        "relay" => {
            let (machine, host, port) = (body.get("machineId"), body.get("host").and_then(Value::as_str), body.get("port").and_then(Value::as_f64));
            if !matches!(machine, Some(Value::Null | Value::String(_))) || host.is_none() || port.is_none() {
                return refused("Give the machine and its address.");
            }
            let Some(client) = client else { return Some((StatusCode::OK, json!({ "direct": true }))) };
            let failed = |message: &str, code: &str| Some((StatusCode::OK, json!({ "error": message, "code": code })));
            match client.request(json!({ "type": LAN_MESSAGE, "op": "relay", "machineId": machine, "host": host, "port": body["port"] }), LAN_TIMEOUT).await {
                Err(_) => failed("The PodCode app did not answer in time.", "ETIMEDOUT"),
                Ok(reply) if !truthy(&reply["ok"]) => {
                    // new Error(reply.error): no message is ""; `code ?? 'ERELAYREFUSED'`.
                    let code = match &reply["code"] { Value::Null => json!("ERELAYREFUSED"), code => code.clone() };
                    Some((StatusCode::OK, json!({ "error": reply["error"].as_str().unwrap_or(""), "code": code })))
                }
                Ok(reply) => {
                    let secret = reply["secret"].as_str().and_then(|s| BASE64URL_NOPAD.decode(s.trim_end_matches('=').as_bytes()).ok()).filter(|b| b.len() == 32);
                    match (reply["port"].as_f64(), secret) {
                        (Some(_), Some(prefix)) => Some((StatusCode::OK, json!({ "host": "127.0.0.1", "port": reply["port"], "secret": BASE64URL_NOPAD.encode(&prefix) }))),
                        _ => failed("No relay port.", "ERELAYREFUSED"),
                    }
                }
            }
        }
        "probe" => {
            let Some(client) = client else { return Some((StatusCode::OK, json!({ "direct": true }))) };
            let status = match client.request(json!({ "type": LAN_MESSAGE, "op": "probe", "fresh": body.get("fresh") == Some(&Value::Bool(true)) }), LAN_TIMEOUT).await {
                Ok(reply) if truthy(&reply["ok"]) && truthy(&reply["status"]) => reply["status"].clone(),
                _ => json!({ "state": "unknown", "reason": "ambiguous", "message": "The check could not tell whether PodCode may reach the local network.", "checkedAt": std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64) }),
            };
            Some((StatusCode::OK, json!({ "status": status })))
        }
        "machines" => {
            // Like parentPortLan.postMessage, notices have no reply. The native transport waits
            // only for its bounded write/flush to preserve order; a closed channel drops the notice.
            // desktop.rs relay uses SEAL_TIMEOUT for events, including LAN events (ACH-466).
            if let (Some(client), Some(list)) = (client, body.get("machines").filter(|m| m.is_array())) {
                let _ = client.notify(json!({ "type": LAN_MESSAGE, "op": "machines", "machines": list }), SEAL_TIMEOUT).await;
            }
            Some((StatusCode::NO_CONTENT, Value::Null))
        }
        "done" => {
            if let (Some(client), Some(host), Some(port)) = (client, body.get("host").and_then(Value::as_str), body.get("port").filter(|p| p.is_number())) {
                let _ = client.notify(json!({ "type": LAN_MESSAGE, "op": "done", "host": host, "port": port }), SEAL_TIMEOUT).await;
            }
            Some((StatusCode::NO_CONTENT, Value::Null))
        }
        "mirror" => {
            let mirror = &body["mirror"];
            if !mirror.is_object() || !mirror["paired"].is_object() || !mirror["messageable"].is_array() || !mirror["usage"].is_array() {
                return refused("Give the mirror.");
            }
            // Validated as mountRustMachines does; native readers use Machines directly, so there
            // is no second mirror to store under core=rust (ACH-453, ACH-466).
            Some((StatusCode::NO_CONTENT, Value::Null))
        }
        _ => None,
    }
}

/// JavaScript truthiness, for the app's replies as TypeScript read them.
fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|n| n != 0.0 && !n.is_nan()),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

/// Tokens sealed and opened by the desktop app's safeStorage, through TypeScript. Without the app it
/// seals nothing (kept as plain, 0600), as plainSealer; unanswered, nothing is opened (tried again later).
struct BridgeSealer(Bridge);

impl BridgeSealer {
    async fn ask(&self, operation: &str, data: &str) -> Option<String> {
        match self.0.call(operation, json!({ "data": data })).await {
            Some((StatusCode::OK, answer)) => answer.get("data").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_owned),
            _ => None,
        }
    }
}

impl Sealer for BridgeSealer {
    fn kind(&self) -> SealKind {
        SealKind::SafeStorage
    }
    fn seal<'a>(&'a self, text: &'a str) -> SealFuture<'a> {
        Box::pin(self.ask("seal", text))
    }
    fn open<'a>(&'a self, sealed: &'a str) -> SealFuture<'a> {
        Box::pin(self.ask("open", sealed))
    }
}

/// Connections through the desktop app's LAN relays, through TypeScript (lanClient.ts): direct when it
/// says there is no app. Unanswered is ETIMEDOUT, and never a direct socket from here.
struct BridgeRoute {
    bridge: Bridge,
    events: mpsc::UnboundedSender<(&'static str, Value)>,
}

impl MachineRoute for BridgeRoute {
    fn target<'a>(&'a self, id: Option<&'a str>, host: &'a str, port: u16) -> TargetFuture<'a> {
        Box::pin(async move {
            let answer = self.bridge.call("relay", json!({ "machineId": id, "host": host, "port": port })).await;
            let late = || ConnectError::new("ETIMEDOUT", "The PodCode app did not answer in time.");
            let Some((StatusCode::OK, answer)) = answer else { return Err(late()) };
            if answer.get("direct") == Some(&Value::Bool(true)) {
                return Ok(contract_dial(host, port));
            }
            if let Some(error) = answer.get("error") {
                return Err(ConnectError { message: error.as_str().unwrap_or("").to_string(), code: answer.get("code").and_then(Value::as_str).unwrap_or("ERELAYREFUSED").to_string() });
            }
            let relay = json!({ "ok": true, "port": answer.get("port"), "secret": answer.get("secret") });
            podcode_core::machines::route::relay_target(Some(&relay))
        })
    }
    fn machines(&self, list: Vec<LanMachine>) {
        let _ = self.events.send(("machines", json!({ "machines": list })));
    }
    fn done(&self, host: &str, port: u16) {
        let _ = self.events.send(("done", json!({ "host": host, "port": port })));
    }
}

/// `machines` and `done` go to the app in order; each is tried until TypeScript takes it (it may not be up yet).
async fn lan_events(bridge: Bridge, mut events: mpsc::UnboundedReceiver<(&'static str, Value)>) {
    while let Some((operation, body)) = events.recv().await {
        for attempt in 0..30 {
            if matches!(bridge.call(operation, body.clone()).await, Some((StatusCode::NO_CONTENT, _))) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(500 * (attempt + 1).min(4))).await;
        }
    }
}

/// The address a machine is dialled at. In a contract run only, PODCODE_CONTRACT_MACHINES_DIAL maps
/// `<address>=<port>` pairs (comma separated) to 127.0.0.1, as tests/machines.test.ts's `dial` does.
fn contract_dial(host: &str, port: u16) -> MachineTarget {
    let mapped = if CONTRACT_RUN.get().copied().unwrap_or(false) {
        std::env::var("PODCODE_CONTRACT_MACHINES_DIAL").ok().and_then(|map| {
            map.split(',').find_map(|pair| {
                let (address, to) = pair.split_once('=')?;
                (address.trim() == host).then(|| to.trim().parse::<u16>().ok()).flatten()
            })
        })
    } else {
        None
    };
    match mapped {
        Some(to) => MachineTarget { host: "127.0.0.1".into(), port: to, prefix: None },
        None => MachineTarget { host: host.into(), port, prefix: None },
    }
}

/// The Local Network state for `classify`: the desktop app's check through TypeScript, or without the
/// app this process's own: R12d's Settings check when its family runs (`shared`), else one of its kind.
async fn local_network_state(bridge: &Bridge, shared: Option<Arc<LocalNetworkCheck>>) -> Result<String, ()> {
    static OWN: OnceLock<LocalNetworkCheck> = OnceLock::new();
    match bridge.call("probe", json!({ "fresh": false })).await {
        Some((StatusCode::OK, answer)) if answer.get("direct") == Some(&Value::Bool(true)) => Ok(match shared {
            Some(check) => check.check(false).await.state.to_string(),
            None => OWN.get_or_init(remote_local_network::system).check(false).await.state.to_string(),
        }),
        Some((StatusCode::OK, answer)) => answer["status"]["state"].as_str().map(str::to_owned).ok_or(()),
        _ => Err(()),
    }
}

/// This machine's own snapshot, terminals and busy terminals, as a window gets them.
struct Loopback(Bridge);

impl LocalView for Loopback {
    fn snapshot(&self) -> BoxFuture<'_, Option<Value>> {
        Box::pin(async { self.0.local("/api/state").await.filter(Value::is_object) })
    }
    fn terminals(&self) -> BoxFuture<'_, Option<Vec<Value>>> {
        Box::pin(async { self.0.local("/api/terminals").await.and_then(|v| v.as_array().cloned()) })
    }
    fn busy(&self, ids: Vec<String>) -> BoxFuture<'_, Option<Map<String, Value>>> {
        Box::pin(async move {
            if ids.is_empty() {
                return Some(Map::new());
            }
            let path = format!("/api/terminals/busy?ids={}", encode_uri_component(&ids.join(",")));
            self.0.local(&path).await.and_then(|v| v.as_object().cloned())
        })
    }
}

/// A machine's mail for this machine's agents, to TypeScript's manager. Unanswered, it waits there.
struct BridgeMail(Bridge);

impl MailSink for BridgeMail {
    fn receive(&self, machine: Value, message: Value) -> BoxFuture<'static, Result<String, MailFailure>> {
        let bridge = self.0.clone();
        Box::pin(async move {
            match bridge.call("mail", json!({ "kind": "receive", "machine": machine, "message": message })).await {
                Some((StatusCode::OK, answer)) => match (answer.get("status").and_then(Value::as_str), answer.get("error").and_then(Value::as_str)) {
                    (Some(status), _) => Ok(status.to_string()),
                    (None, Some(error)) if answer.get("retryLater") == Some(&Value::Bool(true)) => Err(MailFailure::Later(error.to_string())),
                    (None, Some(error)) => Err(MailFailure::Failed(error.to_string())),
                    (None, None) => Err(MailFailure::Later("TypeScript gave no delivery result.".into())),
                },
                _ => Err(MailFailure::Later("TypeScript did not answer.".into())),
            }
        })
    }
    fn status(&self, machine: Value, message: Value) -> BoxFuture<'static, Result<(), String>> {
        let bridge = self.0.clone();
        Box::pin(async move {
            match bridge.call("mail", json!({ "kind": "status", "machine": machine, "message": message })).await {
                Some((StatusCode::OK, answer)) if answer.get("error").is_none() => Ok(()),
                Some((_, answer)) => Err(answer.get("error").and_then(Value::as_str).unwrap_or("refused").to_string()),
                None => Err("TypeScript did not answer.".into()),
            }
        })
    }
}

/// How often the mirror goes to TypeScript unchanged too: a TypeScript server that restarted alone
/// has an empty one until then.
const MIRROR_REFRESH: Duration = Duration::from_secs(30);

/// What the manager reads synchronously, pushed to TypeScript after each change (coalesced), again
/// until it takes it, and now and then unchanged (MIRROR_REFRESH).
async fn push_mirror(machines: Weak<Machines>, bridge: Bridge, changed: Arc<Notify>) {
    let mut last: Option<Value> = None;
    loop {
        let refresh = tokio::select! {
            _ = changed.notified() => false,
            _ = tokio::time::sleep(MIRROR_REFRESH) => true,
        };
        tokio::time::sleep(Duration::from_millis(50)).await;
        let Some(m) = machines.upgrade() else { return };
        let messageable: Vec<Value> = m.list().iter().filter_map(|v| v["id"].as_str()).filter(|id| m.can_message(id)).map(|id| json!(id)).collect();
        let mirror = json!({ "paired": m.paired(), "messageable": messageable, "usage": m.usage_machines() });
        drop(m);
        if !refresh && last.as_ref() == Some(&mirror) {
            continue;
        }
        if matches!(bridge.call("mirror", json!({ "mirror": mirror })).await, Some((StatusCode::NO_CONTENT, _))) {
            last = Some(mirror);
        } else {
            tokio::time::sleep(Duration::from_secs(1)).await;
            changed.notify_one();
        }
    }
}

/// How this machine is listed on the other one (machines.ts defaultDeviceName).
fn device_name() -> String {
    let host = hostname();
    let host = if host.to_ascii_lowercase().ends_with(".local") { host[..host.len() - 6].to_string() } else { host };
    let name = clean_machine_name(Some(&json!(host)));
    if name.is_empty() { "PodCode".into() } else { name }
}

#[cfg(unix)]
pub(super) fn hostname() -> String {
    let mut buf = [0u8; 256];
    // SAFETY: gethostname writes at most buf.len() bytes into buf.
    let ok = unsafe { libc::gethostname(buf.as_mut_ptr().cast(), buf.len()) } == 0;
    if !ok {
        return String::new();
    }
    let end = buf.iter().position(|b| *b == 0).unwrap_or(buf.len());
    String::from_utf8_lossy(&buf[..end]).into_owned()
}

#[cfg(not(unix))]
pub(super) fn hostname() -> String {
    std::env::var("COMPUTERNAME").unwrap_or_default()
}

#[cfg(test)]
#[path = "machines_tests.rs"]
mod tests;
