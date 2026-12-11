//! The app's sockets under core=rust (ACH-452 for /ws, ACH-455 for the terminals and a paired
//! machine's browser tab): the core issues their socket tickets and checks their handshakes itself,
//! so none needs a TypeScript server. As server/userAuth.ts and server/app.ts do it:
//!
//! - `POST /api/auth/socket-ticket` `{path}`: behind the core's guards (a local Host and Origin, the
//!   user's key or a browser session). The path is `/ws`, `/ws/terminal/<id>` or `/ws/browser/<id>`
//!   (an id of 1 to 80 of `[A-Za-z0-9_-]`) and the request has an Origin; else 400. The answer is
//!   `{ticket}` with `Cache-Control: no-store`: 32 random bytes as hex, good for one handshake of that
//!   path from that Origin within 30 s.
//! - A handshake (runtime.rs): the path first ([`page_socket`]: `/ws`, a terminal's id of 1 to 64, or
//!   a paired machine's tab id of 1 to 80); a local Host; an Origin that is `http://<Host>` or
//!   PodCode's own (or none); then the user's key, a browser session, or a ticket for that path in
//!   `Sec-WebSocket-Protocol` as `podcode-ticket.<ticket>`. A refused handshake gets no answer: the
//!   connection is closed, as TypeScript's `socket.destroy()` closes it. Then `ws`'s own checks
//!   (handleUpgrade), and a 101 echoing the first subprotocol offered, as `ws` picks one.

use super::router::CoreRequest;
use crate::proxy::{full, Body};
use http_body_util::BodyExt;
use hyper::{header, HeaderMap, Method, Response, StatusCode};
use std::{
    collections::HashMap,
    sync::Mutex,
    time::{Duration, Instant},
};
use tokio_tungstenite::tungstenite::handshake::derive_accept_key;

/// How long a ticket is good for (userAuth.ts socketTicket).
pub const TICKET_LIFE: Duration = Duration::from_secs(30);
/// The subprotocol prefix a page puts its ticket behind (web/browserAuth.ts).
pub const TICKET_PROTOCOL: &str = "podcode-ticket.";
/// app.ts's refusal of a ticket request.
pub const INVALID_REQUEST: &str = "Invalid socket ticket request.";

struct Ticket {
    path: String,
    origin: String,
    expires: Instant,
}

/// The tickets the core issued and nobody redeemed yet (userAuth.ts UserKey.tickets).
#[derive(Default)]
pub struct SocketTickets {
    tickets: Mutex<HashMap<String, Ticket>>,
}

impl SocketTickets {
    /// A new ticket for one handshake of `path` from `origin` (socketTicket).
    pub fn issue(&self, path: &str, origin: &str) -> String {
        self.issue_at(path, origin, Instant::now())
    }

    pub(crate) fn issue_at(&self, path: &str, origin: &str, now: Instant) -> String {
        let mut bytes = [0u8; 32];
        getrandom::fill(&mut bytes).expect("OS random bytes");
        let token: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
        let mut tickets = self.tickets.lock().unwrap();
        tickets.retain(|_, t| t.expires > now);
        tickets.insert(token.clone(), Ticket { path: path.into(), origin: origin.into(), expires: now + TICKET_LIFE });
        token
    }

    /// Uses `token` up if it was issued for this path and Origin and has not expired
    /// (redeemSocketTicket): true once.
    pub fn redeem(&self, token: &str, path: &str, origin: Option<&str>) -> bool {
        self.redeem_at(token, path, origin, Instant::now())
    }

    pub(crate) fn redeem_at(&self, token: &str, path: &str, origin: Option<&str>, now: Instant) -> bool {
        let mut tickets = self.tickets.lock().unwrap();
        tickets.retain(|_, t| t.expires > now);
        let fits = tickets.get(token).is_some_and(|t| t.path == path && Some(t.origin.as_str()) == origin);
        if fits { tickets.remove(token); }
        fits
    }

    /// How many are held (the tests' view of pruning).
    pub(crate) fn len(&self) -> usize { self.tickets.lock().unwrap().len() }
}

/// app.ts's `/^\/ws(?:\/(?:terminal|browser)\/[\w-]{1,80})?$/`, with `\w` as JavaScript reads it
/// (ASCII letters, digits and `_`).
pub fn ticket_path(path: &str) -> bool {
    if path == "/ws" { return true; }
    let Some(id) = path.strip_prefix("/ws/terminal/").or_else(|| path.strip_prefix("/ws/browser/")) else { return false };
    (1..=80).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// A page's socket other than /ws, as app.ts's upgrade guard reads the path (ACH-455).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PageSocket {
    /// `/ws/terminal/<id>`: `[\w-]{1,64}`, this Mac's terminal or a paired machine's.
    Terminal(String),
    /// `/ws/browser/<id>`: `[\w-]{1,80}`, a paired machine's tab only (this Mac's are native views).
    Browser(String),
}

/// Which page socket a path is; None: app.ts destroys the socket (the path is checked before
/// anything else, so a ticket is never used up on a path no socket has).
pub fn page_socket(path: &str) -> Option<PageSocket> {
    let id_ok = |id: &str, max: usize| (1..=max).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    if let Some(id) = path.strip_prefix("/ws/terminal/") {
        return id_ok(id, 64).then(|| PageSocket::Terminal(id.to_string()));
    }
    let id = path.strip_prefix("/ws/browser/")?;
    (id_ok(id, 80) && podcode_core::remote_view::split_remote_id(id).is_some()).then(|| PageSocket::Browser(id.to_string()))
}

/// What a request offered as its ticket: `Sec-WebSocket-Protocol` as Node joins it, with
/// `podcode-ticket.` taken off its start (app.ts's upgrade guard).
pub fn offered_ticket(headers: &HeaderMap) -> String {
    let protocol = header_text(headers, header::SEC_WEBSOCKET_PROTOCOL);
    protocol.strip_prefix(TICKET_PROTOCOL).unwrap_or(&protocol).to_string()
}

/// Every value of a header, as Node joins repeated ones: with ", ".
fn header_text(headers: &HeaderMap, name: header::HeaderName) -> String {
    headers.get_all(name).iter().filter_map(|v| v.to_str().ok()).collect::<Vec<_>>().join(", ")
}

/// `POST /api/auth/socket-ticket`, past the core's guards: every socket's ticket, since the core
/// checks every page socket's handshake (ACH-455).
pub async fn ticket_route(tickets: &SocketTickets, request: CoreRequest) -> Response<Body> {
    let (parts, body) = request.req.into_parts();
    let json = parts.headers.get(header::CONTENT_TYPE).and_then(|h| h.to_str().ok()).is_some_and(|s| s.split(';').next().is_some_and(|s| s.trim().eq_ignore_ascii_case("application/json")));
    // express.json({ limit: '2mb' }): only a JSON body is read; another type leaves req.body empty.
    let bytes = match tokio::time::timeout(Duration::from_secs(5), http_body_util::Limited::new(body, 2 * 1024 * 1024).collect()).await {
        Ok(Ok(collected)) => collected.to_bytes(),
        Ok(Err(_)) => return json_answer(StatusCode::PAYLOAD_TOO_LARGE, &serde_json::json!({ "error": "request entity too large" })),
        Err(_) => return json_answer(StatusCode::REQUEST_TIMEOUT, &serde_json::json!({ "error": "Request body timed out." })),
    };
    let value: serde_json::Value = if json && !bytes.is_empty() {
        match serde_json::from_slice::<serde_json::Value>(&bytes) {
            Ok(value) if value.is_object() || value.is_array() => value,
            _ => return json_answer(StatusCode::BAD_REQUEST, &serde_json::json!({ "error": "Invalid JSON." })),
        }
    } else {
        serde_json::Value::Null
    };
    let path = value.get("path").and_then(|p| p.as_str());
    let origin = parts.headers.get(header::ORIGIN).and_then(|o| o.to_str().ok()).filter(|o| !o.is_empty());
    let (Some(path), Some(origin)) = (path.filter(|p| ticket_path(p)), origin) else {
        return json_answer(StatusCode::BAD_REQUEST, &serde_json::json!({ "error": INVALID_REQUEST }));
    };
    let mut answer = json_answer(StatusCode::OK, &serde_json::json!({ "ticket": tickets.issue(path, origin) }));
    answer.headers_mut().insert(header::CACHE_CONTROL, header::HeaderValue::from_static("no-store"));
    answer
}

fn json_answer(status: StatusCode, value: &serde_json::Value) -> Response<Body> {
    full(status, "application/json; charset=utf-8", value.to_string())
}

/// A handshake refused before any answer: the front door closes the connection with nothing sent
/// (proxy.rs), as TypeScript's `socket.destroy()`.
#[derive(Debug, Clone, Copy)]
pub struct Destroy;

impl std::fmt::Display for Destroy {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { f.write_str("socket refused") }
}
impl std::error::Error for Destroy {}

/// A terminal socket no family serves (ACH-455): open, then closed with 4404 "No such terminal.", as
/// TypeScript's terminals.attach closes one it does not hold.
pub async fn no_such_terminal(io: hyper::upgrade::Upgraded) {
    use futures_util::SinkExt;
    use tokio_tungstenite::tungstenite::protocol::{frame::coding::CloseCode, CloseFrame, Role};
    let mut ws = tokio_tungstenite::WebSocketStream::from_raw_socket(hyper_util::rt::TokioIo::new(io), Role::Server, None).await;
    let _ = ws.send(tokio_tungstenite::tungstenite::Message::Close(Some(CloseFrame { code: CloseCode::from(4404), reason: "No such terminal.".into() }))).await;
    let _ = ws.flush().await;
}

/// The response that stands for a destroyed connection.
pub fn destroyed() -> Response<Body> {
    let mut response = Response::new(http_body_util::Empty::new().map_err(|never| match never {}).boxed_unsync());
    *response.status_mut() = StatusCode::FORBIDDEN;
    response.extensions_mut().insert(Destroy);
    response
}

/// `ws`'s answer to the handshake (WebSocketServer.handleUpgrade): a GET (405), an Upgrade to
/// websocket, a 16-byte key, version 13 or 8, a well-formed subprotocol list (400s, as its
/// abortHandshake writes them); then 101 with the accept value and the first subprotocol offered.
/// Err: the refusal.
pub fn handshake(method: &Method, headers: &HeaderMap) -> Result<Response<Body>, Response<Body>> {
    let text = |name: header::HeaderName| headers.get(name).and_then(|v| v.to_str().ok()).map(str::trim);
    if method != Method::GET {
        return Err(abort(StatusCode::METHOD_NOT_ALLOWED, "Invalid HTTP method"));
    }
    if !text(header::UPGRADE).is_some_and(|u| u.eq_ignore_ascii_case("websocket")) {
        return Err(abort(StatusCode::BAD_REQUEST, "Invalid Upgrade header"));
    }
    let key = text(header::SEC_WEBSOCKET_KEY).filter(|k| k.len() == 24 && k.ends_with("==") && k[..22].bytes().all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/'));
    let Some(key) = key else { return Err(abort(StatusCode::BAD_REQUEST, "Missing or invalid Sec-WebSocket-Key header")) };
    if !matches!(text(header::SEC_WEBSOCKET_VERSION), Some("13" | "8")) {
        let mut refused = abort(StatusCode::BAD_REQUEST, "Missing or invalid Sec-WebSocket-Version header");
        refused.headers_mut().insert(header::SEC_WEBSOCKET_VERSION, header::HeaderValue::from_static("13, 8"));
        return Err(refused);
    }
    let protocol = if headers.contains_key(header::SEC_WEBSOCKET_PROTOCOL) {
        match subprotocols(&header_text(headers, header::SEC_WEBSOCKET_PROTOCOL)) {
            Some(list) => list.into_iter().next(),
            None => return Err(abort(StatusCode::BAD_REQUEST, "Invalid Sec-WebSocket-Protocol header")),
        }
    } else {
        None
    };
    let mut answer = Response::builder()
        .status(StatusCode::SWITCHING_PROTOCOLS)
        .header(header::UPGRADE, "websocket")
        .header(header::CONNECTION, "Upgrade")
        .header(header::SEC_WEBSOCKET_ACCEPT, derive_accept_key(key.as_bytes()));
    if let Some(protocol) = protocol {
        answer = answer.header(header::SEC_WEBSOCKET_PROTOCOL, protocol);
    }
    answer.body(http_body_util::Empty::new().map_err(|never| match never {}).boxed_unsync()).map_err(|_| abort(StatusCode::BAD_REQUEST, "Invalid Sec-WebSocket-Protocol header"))
}

/// `ws`'s subprotocol.parse (lib/subprotocol.js), character by character: tokens separated by
/// commas, with spaces or tabs after a token (not first in the header); none empty, none twice, and
/// nothing after the last. None: the header is malformed.
fn subprotocols(header: &str) -> Option<Vec<String>> {
    let token = |b: u8| b.is_ascii_graphic() && !b"()<>@,;:\\\"/[]?={}".contains(&b);
    let bytes = header.as_bytes();
    let mut list: Vec<String> = Vec::new();
    let (mut start, mut end): (Option<usize>, Option<usize>) = (None, None);
    for (i, &b) in bytes.iter().enumerate() {
        if end.is_none() && token(b) {
            start.get_or_insert(i);
        } else if i != 0 && (b == b' ' || b == b'\t') {
            if end.is_none() && start.is_some() { end = Some(i); }
        } else if b == b',' {
            let from = start?;
            let protocol = &header[from..end.unwrap_or(i)];
            if list.iter().any(|p| p == protocol) { return None; }
            list.push(protocol.to_string());
            (start, end) = (None, None);
        } else {
            return None;
        }
    }
    let (Some(from), None) = (start, end) else { return None };
    let protocol = &header[from..];
    if list.iter().any(|p| p == protocol) { return None; }
    list.push(protocol.to_string());
    Some(list)
}

/// `ws`'s abortHandshake: the status, `Connection: close`, an HTML type and the message.
fn abort(status: StatusCode, message: &str) -> Response<Body> {
    let mut response = full(status, "text/html", message.to_string());
    response.headers_mut().insert(header::CONNECTION, header::HeaderValue::from_static("close"));
    response
}

#[cfg(test)]
#[path = "socket_auth_tests.rs"]
mod tests;
