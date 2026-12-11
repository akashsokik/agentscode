//! The terminals family (ACH-266, R7 of docs/rust-migration/PLAN.md): with rust.json's
//! `families.terminals: "rust"`, the shells behind the terminal panel run here (terminals.rs) instead of
//! in the TypeScript server's node-pty. It owns:
//!
//!   GET    /api/terminals          this Mac's terminals, then TypeScript's list (paired machines')
//!   POST   /api/terminals          a shell in a project's folder (a paired machine's project: TypeScript)
//!   GET    /api/terminals/busy     which of the ids run a program, merged with TypeScript's answer
//!   DELETE /api/terminals/:id      hang it up (a paired machine's: TypeScript)
//!   GET    /ws/terminal/:id        the page's socket: output as binary frames, keystrokes back, resize, exit
//!   DELETE /api/projects/:id       passed to TypeScript; on success the project's shells end
//!
//! Under core=ts the guards stay TypeScript's while it holds the user's key, browser sessions and
//! socket tickets: a socket's handshake goes to TypeScript's same path first (which redeems a ticket),
//! and a POST or DELETE asks `POST /api/front/check`, with the request's own headers, before anything
//! starts or ends. Under core=rust the core checks a page's socket and its ticket itself and hands the
//! socket over (`serve_page_socket`, ACH-455), held to TypeScript's limits and ping (PAGE_LIMITS).
//! On /ws, every TypeScript `terminals` frame is rewritten to list this Mac's terminals first, and a
//! change here sends a fresh one (events.rs `patch_event`).

use crate::events::EventHooks;
use crate::family::{Context, Family, Reply};
use crate::proxy::{self, full, Body, BoxError};
use crate::terminals::{Out, Project, TermError, TerminalInfo, Terminals};
use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use http_body_util::{BodyExt, Full};
use hyper::{
    body::Incoming,
    header::{self, HeaderMap, SEC_WEBSOCKET_EXTENSIONS},
    Method, Request, Response, StatusCode,
};
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex, Weak};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    sync::broadcast,
};
use tokio_tungstenite::{
    tungstenite::{
        protocol::{frame::coding::CloseCode, CloseFrame, Role},
        Message,
    },
    WebSocketStream,
};

/// The largest POST /api/terminals body read, as Express's JSON limit.
const BODY_LIMIT: usize = 1024 * 1024;

#[derive(Debug, PartialEq)]
enum Route {
    List,
    Create,
    Busy,
    Close(String),
    Socket(String),
    RemoveProject(String),
}

/// A paired machine's id (shared/machines.ts): `mach_<8 hex>--<its own id>`. Those stay TypeScript's.
fn is_remote(id: &str) -> bool {
    let Some((machine, rest)) = id.split_once("--") else { return false };
    machine.len() == 13 && machine.starts_with("mach_") && machine[5..].bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()) && !rest.is_empty()
}

fn decode(segment: &str) -> String {
    let bytes = segment.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if let Some(v) = bytes.get(i + 1..i + 3).and_then(|h| std::str::from_utf8(h).ok()).and_then(|h| u8::from_str_radix(h, 16).ok()) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Which of this family's routes a request is, as TypeScript matches them. The HTTP routes as Express
/// does here: case-sensitive (server/app.ts sets case sensitive routing), one trailing slash allowed,
/// the id decoded. The socket as app.ts's upgrade handler does: /^\/ws\/terminal\/([\w-]{1,64})$/ on
/// the raw path.
fn route(method: &Method, path: &str, upgrade: bool) -> Option<Route> {
    if let Some(id) = path.strip_prefix("/ws/terminal/") {
        let ok = (1..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
        return (ok && *method == Method::GET && upgrade && !is_remote(id)).then(|| Route::Socket(id.to_string()));
    }
    let path = path.strip_suffix('/').filter(|p| !p.is_empty()).unwrap_or(path);
    let parts: Vec<&str> = path.split('/').skip(1).collect();
    let fixed = |i: usize, want: &str| parts.get(i).is_some_and(|p| *p == want);
    match parts.len() {
        2 if fixed(0, "api") && fixed(1, "terminals") => match *method {
            Method::GET => Some(Route::List),
            Method::POST => Some(Route::Create),
            _ => None,
        },
        3 if fixed(0, "api") && fixed(1, "terminals") && fixed(2, "busy") && *method == Method::GET => Some(Route::Busy),
        3 if fixed(0, "api") && fixed(1, "terminals") && *method == Method::DELETE => {
            let id = decode(parts[2]);
            (!is_remote(&id)).then_some(Route::Close(id))
        }
        3 if fixed(0, "api") && fixed(1, "projects") && *method == Method::DELETE => Some(Route::RemoveProject(decode(parts[2]))),
        _ => None,
    }
}

fn json_response(status: StatusCode, body: &Value) -> Response<Body> {
    full(status, "application/json; charset=utf-8", body.to_string())
}

fn error(err: TermError) -> Response<Body> {
    json_response(StatusCode::from_u16(err.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR), &json!({ "error": err.message }))
}

fn empty() -> Body {
    Full::new(Bytes::new()).map_err(|never| match never {}).boxed_unsync()
}

/// A response's body, read whole.
async fn read_body(response: Response<Body>) -> Result<(hyper::http::response::Parts, Bytes), Response<Body>> {
    let (parts, body) = response.into_parts();
    match body.collect().await {
        Ok(collected) => Ok((parts, collected.to_bytes())),
        Err(err) => Err(full(StatusCode::BAD_GATEWAY, "text/plain; charset=utf-8", format!("front door: {err}"))),
    }
}

/// The request's headers for a request of our own to TypeScript: the same Host, Origin and user key
/// (so its guards decide), without what describes the original body or connection.
fn guard_headers(from: &HeaderMap) -> HeaderMap {
    let mut headers = from.clone();
    for name in [header::CONTENT_LENGTH, header::CONTENT_TYPE, header::TRANSFER_ENCODING, header::CONNECTION, header::UPGRADE, header::EXPECT] {
        headers.remove(name);
    }
    headers.retain(|name, _| !name.as_str().starts_with("sec-websocket-"));
    headers
}

/// Asks TypeScript whether this request passes its guards, and for a project, which it is:
/// `POST /api/front/check`. Err: TypeScript's refusal (401, 403, 404), to send back as it came.
async fn check(upstream: u16, headers: &HeaderMap, project_id: Option<&str>) -> Result<Option<Project>, Response<Body>> {
    let body = match project_id {
        Some(id) => json!({ "projectId": id }),
        None => json!({}),
    };
    let mut req = Request::builder().method(Method::POST).uri("/api/front/check").body(Full::new(Bytes::from(body.to_string()))).unwrap();
    *req.headers_mut() = guard_headers(headers);
    req.headers_mut().insert(header::CONTENT_TYPE, "application/json".parse().unwrap());
    let mut sender = proxy::connect::<Full<Bytes>>(upstream).await?;
    let response = sender.send_request(req).await.map_err(|err| full(StatusCode::BAD_GATEWAY, "text/plain; charset=utf-8", format!("front door: {err}")))?;
    let response = response.map(|b| b.map_err(BoxError::from).boxed_unsync());
    if response.status() != StatusCode::OK {
        return Err(response);
    }
    let (_, bytes) = read_body(response).await?;
    let value: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    Ok(value.get("project").and_then(|p| {
        Some(Project { id: p.get("id")?.as_str()?.to_string(), name: p.get("name")?.as_str()?.to_string(), path: p.get("path")?.as_str()?.to_string() })
    }))
}

/// The ids /api/terminals/busy asks about (`?ids=a,b`), at most 64.
fn busy_ids(req: &Request<Incoming>) -> Vec<String> {
    req.uri()
        .query()
        .and_then(|q| q.split('&').find_map(|pair| pair.strip_prefix("ids=")))
        .map(|v| decode(&v.replace('+', " ")).split(',').filter(|s| !s.is_empty()).take(64).map(str::to_string).collect())
        .unwrap_or_default()
}

/// `String(req.body?.projectId ?? '')`, as the TypeScript route reads it.
fn project_id(body: &Value) -> String {
    match body.get("projectId") {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(other) => other.to_string(),
    }
}

/// The `terminals` frames on /ws: this Mac's terminals first, then the paired machines' the TypeScript
/// server last listed (the same list goes to every local window, so one copy is kept).
pub struct TerminalEvents {
    terminals: Arc<Terminals>,
    remote: Mutex<Vec<Value>>,
    tx: broadcast::Sender<String>,
}

impl TerminalEvents {
    fn merged(&self, local: &[TerminalInfo]) -> Value {
        let mut list: Vec<Value> = local.iter().map(|t| serde_json::to_value(t).unwrap()).collect();
        list.extend(self.remote.lock().unwrap().iter().cloned());
        Value::Array(list)
    }
}

impl EventHooks for TerminalEvents {
    fn active(&self) -> bool {
        true
    }
    fn patch_snapshot(&self, _snapshot: &mut Value) -> bool {
        // The snapshot has no terminals: they follow it as a `terminals` frame, patched below.
        false
    }
    fn subscribe(&self) -> Option<broadcast::Receiver<String>> {
        Some(self.tx.subscribe())
    }
    fn patch_event(&self, event: &mut Value) -> bool {
        if event.get("type").and_then(Value::as_str) != Some("terminals") {
            return false;
        }
        let local = self.terminals.list();
        let theirs: Vec<Value> = match event.get("terminals").and_then(Value::as_array) {
            Some(list) => list.iter().filter(|t| !local.iter().any(|l| Some(l.id.as_str()) == t.get("id").and_then(Value::as_str))).cloned().collect(),
            None => return false,
        };
        *self.remote.lock().unwrap() = theirs;
        event["terminals"] = self.merged(&local);
        true
    }
}

pub struct TerminalsFamily {
    terminals: Arc<Terminals>,
    events: Arc<TerminalEvents>,
}

impl Default for TerminalsFamily {
    fn default() -> Self {
        Self::new()
    }
}

impl TerminalsFamily {
    pub fn new() -> Self {
        let terminals = Arc::new(Terminals::default());
        let events = Arc::new(TerminalEvents { terminals: terminals.clone(), remote: Mutex::new(Vec::new()), tx: broadcast::channel(256).0 });
        let weak: Weak<TerminalEvents> = Arc::downgrade(&events);
        terminals.on_change(move |list| {
            if let Some(events) = weak.upgrade() {
                let _ = events.tx.send(json!({ "type": "terminals", "terminals": events.merged(list) }).to_string());
            }
        });
        TerminalsFamily { terminals, events }
    }

    async fn list(&self, req: Request<Incoming>, upstream: u16) -> Response<Body> {
        let response = proxy::forward(upstream, Arc::new(crate::events::NoHooks), req).await;
        if response.status() != StatusCode::OK {
            return response;
        }
        let (_, bytes) = match read_body(response).await {
            Ok(read) => read,
            Err(response) => return response,
        };
        let theirs: Vec<Value> = serde_json::from_slice(&bytes).unwrap_or_default();
        let mut list: Vec<Value> = self.terminals.list().iter().map(|t| serde_json::to_value(t).unwrap()).collect();
        list.extend(theirs);
        json_response(StatusCode::OK, &Value::Array(list))
    }

    /// This Mac's terminals, as /api/terminals lists them.
    fn local_list(&self) -> Value {
        Value::Array(self.terminals.list().iter().map(|t| serde_json::to_value(t).unwrap_or(Value::Null)).collect())
    }

    /// POST /api/terminals under core=rust: the project from the core's Store. A paired machine's
    /// project opens its terminal there, which is ACH-376's (R12) to wire.
    async fn create_in_core(&self, req: Request<Incoming>, core: &Arc<crate::core_runtime::Runtime>) -> Response<Body> {
        let (parts, body) = req.into_parts();
        let bytes = match http_body_util::Limited::new(body, BODY_LIMIT).collect().await {
            Ok(collected) => collected.to_bytes(),
            Err(_) => return json_response(StatusCode::PAYLOAD_TOO_LARGE, &json!({ "error": "That upload is too large." })),
        };
        let is_json = parts.headers.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).is_some_and(|v| v.contains("json"));
        let body: Value = if is_json && !bytes.is_empty() {
            match serde_json::from_slice(&bytes) {
                Ok(value) => value,
                Err(err) => return json_response(StatusCode::BAD_REQUEST, &json!({ "error": format!("Invalid JSON: {err}") })),
            }
        } else {
            Value::Null
        };
        let id = project_id(&body);
        if is_remote(&id) {
            return crate::core_runtime::router::not_ported();
        }
        let project = core.store.lock().await.project(&id).and_then(|p| {
            Some(Project { id: p.get("id")?.as_str()?.to_string(), name: p.get("name")?.as_str()?.to_string(), path: p.get("path")?.as_str()?.to_string() })
        });
        let Some(project) = project else { return json_response(StatusCode::NOT_FOUND, &json!({ "error": "No project with that id." })) };
        let from = body.get("from").and_then(Value::as_str);
        match self.terminals.create(&project, body.get("cols"), body.get("rows"), from) {
            Ok(info) => json_response(StatusCode::CREATED, &serde_json::to_value(info).unwrap()),
            Err(err) => error(err),
        }
    }

    async fn busy(&self, req: Request<Incoming>, upstream: u16) -> Response<Body> {
        let ids = busy_ids(&req);
        let response = proxy::forward(upstream, Arc::new(crate::events::NoHooks), req).await;
        if response.status() != StatusCode::OK {
            return response;
        }
        let (_, bytes) = match read_body(response).await {
            Ok(read) => read,
            Err(response) => return response,
        };
        let mut answer: serde_json::Map<String, Value> = serde_json::from_slice(&bytes).unwrap_or_default();
        answer.extend(self.terminals.busy(ids.iter().map(String::as_str)));
        json_response(StatusCode::OK, &Value::Object(answer))
    }

    async fn create(&self, req: Request<Incoming>, upstream: u16) -> Response<Body> {
        let (parts, body) = req.into_parts();
        let bytes = match http_body_util::Limited::new(body, BODY_LIMIT).collect().await {
            Ok(collected) => collected.to_bytes(),
            Err(_) => return json_response(StatusCode::PAYLOAD_TOO_LARGE, &json!({ "error": "That upload is too large." })),
        };
        let is_json = parts.headers.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).is_some_and(|v| v.contains("json"));
        let body: Value = if is_json && !bytes.is_empty() {
            match serde_json::from_slice(&bytes) {
                Ok(value) => value,
                Err(err) => return json_response(StatusCode::BAD_REQUEST, &json!({ "error": format!("Invalid JSON: {err}") })),
            }
        } else {
            Value::Null
        };
        let id = project_id(&body);
        if is_remote(&id) {
            // A paired machine's project: its terminal opens there, through TypeScript (machines.ts).
            let mut sender = match proxy::connect::<Full<Bytes>>(upstream).await {
                Ok(sender) => sender,
                Err(response) => return response,
            };
            return match sender.send_request(Request::from_parts(parts, Full::new(bytes))).await {
                Ok(response) => response.map(|b| b.map_err(BoxError::from).boxed_unsync()),
                Err(err) => full(StatusCode::BAD_GATEWAY, "text/plain; charset=utf-8", format!("front door: {err}")),
            };
        }
        let project = match check(upstream, &parts.headers, Some(&id)).await {
            Ok(Some(project)) => project,
            Ok(None) => return json_response(StatusCode::NOT_FOUND, &json!({ "error": "No project with that id." })),
            Err(refused) => return refused,
        };
        let from = body.get("from").and_then(Value::as_str);
        match self.terminals.create(&project, body.get("cols"), body.get("rows"), from) {
            Ok(info) => json_response(StatusCode::CREATED, &serde_json::to_value(info).unwrap()),
            Err(err) => error(err),
        }
    }

    async fn close(&self, req: Request<Incoming>, upstream: u16, id: &str) -> Response<Body> {
        if let Err(refused) = check(upstream, req.headers(), None).await {
            return refused;
        }
        match self.terminals.close(id) {
            Ok(()) => Response::builder().status(StatusCode::NO_CONTENT).body(empty()).unwrap(),
            Err(err) => error(err),
        }
    }

    async fn remove_project(&self, req: Request<Incoming>, upstream: u16, id: String) -> Response<Body> {
        let response = proxy::forward(upstream, Arc::new(crate::events::NoHooks), req).await;
        if response.status().is_success() {
            self.terminals.close_project(&id);
        }
        response
    }

    /// The page's socket. TypeScript sees the handshake first and decides (its key, a socket ticket,
    /// the origin); on its 101 the page's socket is served here and TypeScript's side is dropped.
    async fn socket(&self, mut req: Request<Incoming>, upstream: u16, id: String) -> Response<Body> {
        let client_side = hyper::upgrade::on(&mut req);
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
        let upstream_side = hyper::upgrade::on(&mut response);
        let terminals = self.terminals.clone();
        tokio::spawn(async move {
            let (client, upstream) = tokio::join!(client_side, upstream_side);
            drop(upstream);
            if let Ok(client) = client {
                serve(terminals, &id, TokioIo::new(client)).await;
            }
        });
        // TypeScript's 101 (its accept value fits the page's key; its subprotocol echoed), without an
        // extension: frames are written here uncompressed.
        let (mut parts, _) = response.into_parts();
        parts.headers.remove(SEC_WEBSOCKET_EXTENSIONS);
        Response::from_parts(parts, empty())
    }
}

/// What a paired device's terminal socket is held to (remoteServer.ts terminalWss): 4 MiB a message,
/// and a ping every 30 s, as TypeScript pings every device socket (a paired machine takes 90 s of
/// silence as a dead connection).
#[derive(Clone, Copy)]
pub struct DeviceLimits {
    pub max_message: usize,
    pub ping: std::time::Duration,
}

pub const DEVICE_LIMITS: DeviceLimits = DeviceLimits { max_message: 4 * 1024 * 1024, ping: std::time::Duration::from_secs(30) };

/// What a page's terminal socket is held to under core=rust (ACH-455), as app.ts's terminalWss: `ws`'s
/// default 100 MiB a message, and its ping every 30 s.
pub const PAGE_LIMITS: DeviceLimits = DeviceLimits { max_message: 100 * 1024 * 1024, ping: std::time::Duration::from_secs(30) };

/// Moves one page's bytes: the shell's output down as binary frames, keystrokes (binary) and resizes
/// (`{type:'resize'}` text) up, the exit and the end as a close. An unknown id closes with 4404.
async fn serve<S>(terminals: Arc<Terminals>, id: &str, io: S)
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    serve_with(terminals, id, io, None).await
}

/// [`serve`], with a device's limits (ACH-427) or a page's (None: tungstenite's own, no ping).
async fn serve_with<S>(terminals: Arc<Terminals>, id: &str, io: S, limits: Option<DeviceLimits>)
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let config = limits.map(|l| tokio_tungstenite::tungstenite::protocol::WebSocketConfig::default().max_message_size(Some(l.max_message)).max_frame_size(Some(l.max_message)));
    let ws = WebSocketStream::from_raw_socket(io, Role::Server, config).await;
    let (mut sink, mut stream) = ws.split();
    let mut ping = tokio::time::interval(limits.map_or(std::time::Duration::from_secs(3600 * 24 * 365), |l| l.ping));
    ping.tick().await;
    let close = |code: u16, reason: &'static str| Message::Close(Some(CloseFrame { code: CloseCode::from(code), reason: reason.into() }));
    let Some((session, mut rx)) = terminals.attach(id) else {
        let _ = sink.send(close(4404, "No such terminal.")).await;
        return;
    };
    loop {
        tokio::select! {
            out = rx.recv() => match out {
                Some(Out::Bytes(bytes)) => if sink.send(Message::Binary(bytes)).await.is_err() { break },
                Some(Out::Text(text)) => if sink.send(Message::text(text)).await.is_err() { break },
                Some(Out::Close(code, reason)) => {
                    let _ = sink.send(close(code, reason)).await;
                    break;
                }
                None => break,
            },
            message = stream.next() => match message {
                Some(Ok(Message::Binary(bytes))) => session.write(bytes.to_vec()),
                Some(Ok(Message::Text(text))) => {
                    if let Ok(value) = serde_json::from_str::<Value>(text.as_str()) {
                        if value.get("type").and_then(Value::as_str) == Some("resize") {
                            session.resize(value.get("cols"), value.get("rows"));
                        }
                    }
                }
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                Some(Ok(_)) => {}
            },
            _ = ping.tick(), if limits.is_some() => if sink.send(Message::Ping(Bytes::new())).await.is_err() { break },
        }
    }
}

impl Family for TerminalsFamily {
    fn serve_device_terminal(&self, id: String, io: hyper::upgrade::Upgraded) -> Option<std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>>> {
        let terminals = self.terminals.clone();
        Some(Box::pin(async move { serve_with(terminals, &id, TokioIo::new(io), Some(DEVICE_LIMITS)).await }))
    }
    fn name(&self) -> &'static str {
        "terminals"
    }
    fn takes_page_socket(&self, req: &Request<Incoming>) -> bool {
        matches!(route(req.method(), req.uri().path(), proxy::is_upgrade(req)), Some(Route::Socket(_)))
    }
    fn serve_page_socket(&self, path: String, io: hyper::upgrade::Upgraded) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> {
        let terminals = self.terminals.clone();
        Box::pin(async move {
            let id = path.strip_prefix("/ws/terminal/").unwrap_or_default().to_string();
            serve_with(terminals, &id, TokioIo::new(io), Some(PAGE_LIMITS)).await
        })
    }
    fn owns(&self, req: &Request<Incoming>) -> bool {
        route(req.method(), req.uri().path(), proxy::is_upgrade(req)).is_some()
    }
    fn handle<'a>(&'a self, req: Request<Incoming>, ctx: &'a Context) -> Reply<'a> {
        Box::pin(async move {
            let upstream = ctx.upstream;
            // Under core=rust: the core's projects, this Mac's terminals, no question to TypeScript.
            if let Some(core) = ctx.core() {
                match route(req.method(), req.uri().path(), proxy::is_upgrade(&req)) {
                    Some(Route::List) => return Ok(json_response(StatusCode::OK, &self.local_list())),
                    Some(Route::Busy) => return Ok(json_response(StatusCode::OK, &Value::Object(self.terminals.busy(busy_ids(&req).iter().map(String::as_str))))),
                    Some(Route::Create) => return Ok(self.create_in_core(req, core).await),
                    Some(Route::Close(id)) => return Ok(match self.terminals.close(&id) {
                        Ok(()) => Response::builder().status(StatusCode::NO_CONTENT).body(empty()).unwrap(),
                        Err(err) => error(err),
                    }),
                    _ => {}
                }
            }
            Ok(match route(req.method(), req.uri().path(), proxy::is_upgrade(&req)) {
                Some(Route::List) => self.list(req, upstream).await,
                Some(Route::Busy) => self.busy(req, upstream).await,
                Some(Route::Create) => self.create(req, upstream).await,
                // A terminal this process does not hold (one TypeScript started for a page without the
                // key, or none at all): TypeScript answers, its 404 and its 4404 included.
                Some(Route::Close(id)) | Some(Route::Socket(id)) if self.terminals.get(&id).is_none() => return Err(req),
                Some(Route::Close(id)) => self.close(req, upstream, &id).await,
                // Under core=rust the core removes the project and then tells this family
                // (project_removed): TypeScript no longer writes projects (ACH-345).
                Some(Route::RemoveProject(_)) if ctx.core().is_some() => return Err(req),
                Some(Route::RemoveProject(id)) => self.remove_project(req, upstream, id).await,
                Some(Route::Socket(id)) => self.socket(req, upstream, id).await,
                None => return Err(req),
            })
        })
    }
    fn project_removed(&self, id: &str) {
        self.terminals.close_project(id);
    }
    fn attach_core(&self, core: &Arc<crate::core_runtime::Runtime>) {
        // A window's greeting lists this Mac's terminals, and each change goes out on the core's hub
        // (paired machines' terminals join through ACH-376).
        let terminals = self.terminals.clone();
        let _ = core.set_snapshot_part("terminals", Arc::new(move || Value::Array(terminals.list().iter().map(|t| serde_json::to_value(t).unwrap_or(Value::Null)).collect())));
        let hub = core.hub.clone();
        self.terminals.on_change(move |list| {
            let event = json!({ "type": "terminals", "terminals": list });
            if let Ok(event) = podcode_core::core_routes::events::ServerEvent::parse(event) {
                hub.broadcast(&event, None, podcode_core::core_routes::events::Audience::All);
            }
        });
    }
    fn event_hooks(&self) -> Option<Arc<dyn EventHooks>> {
        Some(self.events.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn routes_as_express_matches_them_and_paired_machines_stay_typescript() {
        assert_eq!(route(&Method::GET, "/api/terminals", false), Some(Route::List));
        assert_eq!(route(&Method::GET, "/api/terminals/", false), Some(Route::List), "one trailing slash, as Express allows");
        // Case-sensitive, as Express is here: another casing is no route, so TypeScript answers it (404).
        assert_eq!(route(&Method::GET, "/API/Terminals/", false), None);
        assert_eq!(route(&Method::GET, "/api/Terminals", false), None);
        assert_eq!(route(&Method::GET, "/api/terminals/BUSY", false), None);
        assert_eq!(route(&Method::DELETE, "/Api/projects/p1", false), None);
        assert_eq!(route(&Method::POST, "/api/terminals", false), Some(Route::Create));
        assert_eq!(route(&Method::GET, "/api/terminals/busy", false), Some(Route::Busy));
        assert_eq!(route(&Method::DELETE, "/api/terminals/term_0123456789ab", false), Some(Route::Close("term_0123456789ab".into())));
        assert_eq!(route(&Method::DELETE, "/api/terminals/mach_0123abcd--term_1", false), None);
        assert_eq!(route(&Method::GET, "/ws/terminal/term_1", true), Some(Route::Socket("term_1".into())));
        assert_eq!(route(&Method::GET, "/ws/terminal/term_1", false), None, "a socket only as an upgrade");
        assert_eq!(route(&Method::GET, "/ws/terminal/mach_0123abcd--term_1", true), None);
        // The socket exactly as the upgrade handler's pattern: no other casing, no trailing slash, no
        // encoded or other characters, at most 64 of them.
        assert_eq!(route(&Method::GET, "/WS/terminal/term_1", true), None);
        assert_eq!(route(&Method::GET, "/ws/Terminal/term_1", true), None);
        assert_eq!(route(&Method::GET, "/ws/terminal/term_1/", true), None);
        assert_eq!(route(&Method::GET, "/ws/terminal/term%5F1", true), None);
        assert_eq!(route(&Method::GET, "/ws/terminal/", true), None);
        assert_eq!(route(&Method::GET, &format!("/ws/terminal/{}", "a".repeat(64)), true), Some(Route::Socket("a".repeat(64))));
        assert_eq!(route(&Method::GET, &format!("/ws/terminal/{}", "a".repeat(65)), true), None);
        assert_eq!(route(&Method::DELETE, "/api/projects/p1", false), Some(Route::RemoveProject("p1".into())));
        assert_eq!(route(&Method::PATCH, "/api/projects/p1", false), None);
        assert_eq!(route(&Method::GET, "/api/terminals/a/b", false), None);
        assert_eq!(route(&Method::PUT, "/api/terminals", false), None);
        assert_eq!(route(&Method::GET, "/ws", true), None);
        assert!(is_remote("mach_0123abcd--x"));
        assert!(!is_remote("mach_0123ABCD--x"));
        assert!(!is_remote("term_0123456789ab"));
        assert!(!is_remote("mach_0123abcd--"));
    }

    #[test]
    fn the_project_id_is_read_as_typescript_reads_it() {
        assert_eq!(project_id(&json!({ "projectId": "p1" })), "p1");
        assert_eq!(project_id(&json!({ "projectId": 12 })), "12");
        assert_eq!(project_id(&json!({})), "");
        assert_eq!(project_id(&Value::Null), "");
    }

    #[test]
    fn terminals_frames_list_this_macs_terminals_then_the_paired_machines() {
        let family = TerminalsFamily::new();
        let mut own = family.events.subscribe().unwrap();
        let mut frame = json!({ "type": "terminals", "terminals": [{ "id": "mach_0123abcd--term_9" }] });
        assert!(family.events.patch_event(&mut frame));
        assert_eq!(frame["terminals"], json!([{ "id": "mach_0123abcd--term_9" }]));
        assert!(!family.events.patch_event(&mut json!({ "type": "agent" })));
        assert!(!family.events.patch_snapshot(&mut json!({ "type": "snapshot" })));

        // A change here sends the merged list at once, the machines' part kept.
        let dir = std::env::temp_dir().join(format!("podcode-family-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::env::set_var("SHELL", "/bin/sh");
        let info = family.terminals.create(&Project { id: "p1".into(), name: "P".into(), path: dir.to_string_lossy().into_owned() }, None, None, None).unwrap();
        let sent: Value = serde_json::from_str(&own.try_recv().unwrap()).unwrap();
        assert_eq!(sent["type"], "terminals");
        assert_eq!(sent["terminals"][0]["id"], info.id.as_str());
        assert_eq!(sent["terminals"][1]["id"], "mach_0123abcd--term_9");
        let mut later = json!({ "type": "terminals", "terminals": [] });
        family.events.patch_event(&mut later);
        assert_eq!(later["terminals"].as_array().unwrap().len(), 1, "the machines went; this Mac's stays");
        family.terminals.close_project("p1");
        let _ = std::fs::remove_dir_all(dir);
    }
}
