//! The remote listener's edge (ACH-373, R12d): everything server/remoteServer.ts decides before any
//! API handler runs, for the LAN listener podcode-core binds when the "remote" family is on. Library
//! only: R12d's family mounts it.
//!
//! A request ([`request_verdict`]), in TypeScript's order:
//! 1. every answer is `Cache-Control: no-store`;
//! 2. Host must be exactly this listener's `address:port` (DNS rebinding);
//! 3. an Origin, when sent, must be this listener's own;
//! 4. `POST /api/remote/pair` goes without a token: the pairing exchange, rate-limited per peer
//!    address and in total, with a 4 KB body;
//! 5. anything else needs `Authorization: Bearer <device token>`, checked on every request;
//! 6. `GET /api/remote/hello` and `POST /api/remote/prove` are answered here;
//! 7. a remote route ([`remote_routes::device_may_reach`]) is forwarded, as the device; anything else
//!    is 404, whatever the token.
//!
//! A socket ([`upgrade_verdict`]): only /ws, /ws/terminal/:id and /ws/browser/:tabId; Host and
//! Origin; a token offered as a subprotocol needs `podcode.v1` beside it; then the token. Refusals
//! are written raw, as remoteServer.ts writes them.
//!
//! What a forwarded request or socket does is TypeScript's remote app's, behind podcode-core on a
//! loopback port (the replaced routes, the snapshot and event filters, terminals, browser tabs, mail).
//! testdata/remote_edge/oracle.mjs records TypeScript's own edge; remote_edge_tests.rs replays it.

use std::io;

use serde_json::{json, Map, Value};

use crate::remote_routes::{device_may_reach, host_for, pathname, remote_socket, Socket};
use crate::remote_store::{PairResult, RemoteAccess, RemoteDevice};

/// shared/remote.ts REMOTE_API_VERSION.
pub const REMOTE_API_VERSION: u64 = 1;
/// shared/remote.ts REMOTE_CAPABILITIES, in its order.
pub const REMOTE_CAPABILITIES: &[&str] = &[
    "agents:create", "agents:delete", "projects:add", "folders", "agents:edit", "projects:edit", "walkthroughs:delete", "work:cleanup",
    "models:refresh", "archive", "prs", "usage", "browser", "messages",
];
/// The feed's subprotocol, and the prefix of a token offered as one (a browser cannot set headers).
pub const REMOTE_PROTOCOL: &str = "podcode.v1";
pub const REMOTE_TOKEN_PROTOCOL_PREFIX: &str = "podcode.token.";
pub const PAIR_PATH: &str = "/api/remote/pair";
pub const HELLO_PATH: &str = "/api/remote/hello";
pub const PROVE_PATH: &str = "/api/remote/prove";
/// express.json({ limit: '4kb' }) on the pairing exchange.
pub const PAIR_BODY_LIMIT: usize = 4 * 1024;

const NOT_PAIRED: &str = "This device is not paired with this PodCode, or was removed. Pair it again.";

/// Where the listener is bound.
#[derive(Debug, Clone)]
pub struct Binding {
    pub address: String,
    pub port: u16,
}

impl Binding {
    /// The Host a device must send, lower-cased (remoteAddress.ts hostFor).
    pub fn expected_host(&self) -> String {
        host_for(&self.address, self.port).to_lowercase()
    }
}

/// Who answers: os.hostname(), process.platform and serverBuild(), for hello and the pairing answer.
#[derive(Debug, Clone)]
pub struct Identity {
    pub machine: String,
    pub platform: String,
    pub server: Value,
}

/// A request as the edge reads it.
#[derive(Debug, Clone, Default)]
pub struct EdgeRequest<'a> {
    pub method: &'a str,
    /// The request target: path and query.
    pub target: &'a str,
    pub host: Option<&'a str>,
    pub origin: Option<&'a str>,
    pub authorization: Option<&'a str>,
    pub content_type: Option<&'a str>,
    /// The socket's own address, never a forwarded header.
    pub peer: Option<&'a str>,
    pub body: &'a [u8],
}

/// An answer the edge gives itself.
#[derive(Debug, Clone, PartialEq)]
pub struct Answer {
    pub status: u16,
    /// Lower-case names, in the order TypeScript sets them.
    pub headers: Vec<(&'static str, String)>,
    pub body: Value,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Verdict {
    Answer(Answer),
    /// On to the remote app, as this device.
    Forward(RemoteDevice),
}

/// remoteServer.ts bearerToken: `Bearer <token>`, case-sensitive, 1 to 200 token characters.
pub fn bearer_token(header: Option<&str>) -> Option<&str> {
    let token = header?.strip_prefix("Bearer ")?;
    let ok = (1..=200).contains(&token.len()) && token.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'));
    ok.then_some(token)
}

fn json_answer(status: u16, body: Value) -> Verdict {
    Verdict::Answer(Answer { status, headers: vec![("cache-control", "no-store".into()), ("content-type", "application/json; charset=utf-8".into())], body })
}

fn error(status: u16, message: impl Into<String>) -> Verdict {
    json_answer(status, json!({ "error": message.into() }))
}

fn host_ok(binding: &Binding, host: Option<&str>) -> bool {
    host.is_some_and(|h| h.to_lowercase() == binding.expected_host())
}

fn origin_ok(binding: &Binding, origin: Option<&str>) -> bool {
    origin.is_none_or(|o| o.to_lowercase() == format!("http://{}", binding.expected_host()))
}

/// Express's routing of an exact path: case-sensitive, one trailing slash allowed.
fn is_path(path: &str, route: &str) -> bool {
    path == route || path.strip_suffix('/') == Some(route)
}

/// express.json: the body, when the request says it is JSON. Err: TypeScript's answer.
fn json_body(req: &EdgeRequest, limit: usize) -> Result<Option<Value>, Verdict> {
    let is_json = req.content_type.is_some_and(|t| t.split(';').next().unwrap_or("").trim().eq_ignore_ascii_case("application/json"));
    if !is_json {
        return Ok(None);
    }
    if req.body.len() > limit {
        return Err(error(413, "That upload is too large."));
    }
    if req.body.is_empty() {
        return Ok(None);
    }
    match serde_json::from_slice::<Value>(req.body) {
        Ok(v @ (Value::Object(_) | Value::Array(_))) => Ok(Some(v)),
        Ok(_) | Err(_) => Err(error(400, "The request body is not valid JSON.")),
    }
}

fn hello(access: &mut RemoteAccess, identity: &Identity, device: &RemoteDevice) -> io::Result<Value> {
    let mut out = Map::new();
    out.insert("device".into(), device.to_json());
    out.insert("machine".into(), json!(identity.machine));
    out.insert("capabilities".into(), json!(REMOTE_CAPABILITIES));
    out.insert("instanceId".into(), json!(access.instance_id()?));
    out.insert("platform".into(), json!(identity.platform));
    out.insert("apiVersion".into(), json!(REMOTE_API_VERSION));
    out.insert("server".into(), identity.server.clone());
    Ok(Value::Object(out))
}

/// The pairing exchange: the rate limit first, then the 4 KB body, then the code.
fn pair(access: &mut RemoteAccess, identity: &Identity, req: &EdgeRequest) -> io::Result<Verdict> {
    if let Some(wait) = access.pair_attempt(req.peer.unwrap_or("unknown")) {
        let Verdict::Answer(mut answer) = error(429, format!("Too many pairing attempts. Try again in {wait} s.")) else { unreachable!() };
        answer.headers.insert(1, ("retry-after", wait.to_string()));
        return Ok(Verdict::Answer(answer));
    }
    let body = match json_body(req, PAIR_BODY_LIMIT) {
        Ok(body) => body,
        Err(refused) => return Ok(refused),
    };
    let field = |k: &str| body.as_ref().and_then(|b| b.get(k));
    match access.redeem(field("code"), field("name"), req.peer)? {
        PairResult::Paired { token, device } => {
            let mut out = Map::new();
            out.insert("token".into(), json!(token));
            out.insert("device".into(), device.to_json());
            out.insert("machine".into(), json!(identity.machine));
            out.insert("instanceId".into(), json!(access.instance_id()?));
            out.insert("apiVersion".into(), json!(REMOTE_API_VERSION));
            out.insert("server".into(), identity.server.clone());
            Ok(json_answer(201, Value::Object(out)))
        }
        PairResult::Full => Ok(error(409, "This PodCode has too many paired devices. Remove one first.")),
        PairResult::Invalid | PairResult::Expired => Ok(error(403, "That pairing link was used, expired or replaced. Make a new one on the machine you are pairing with.")),
    }
}

/// Whether the edge's answer to this request names who answers (the pairing exchange and hello):
/// the only requests a listener needs the identity for (ACH-481). Matched as [`request_verdict`]
/// routes them; the oracle replay passes the identity to nothing else.
pub fn needs_identity(method: &str, target: &str) -> bool {
    let path = target.split('?').next().unwrap_or("");
    (method == "POST" && path == PAIR_PATH) || (method == "GET" && is_path(path, HELLO_PATH))
}

/// What the edge does with one request. `identity` is needed only where [`needs_identity`] says
/// so; without it there, the answer is a 500.
pub fn request_verdict(access: &mut RemoteAccess, binding: &Binding, identity: Option<&Identity>, req: &EdgeRequest) -> io::Result<Verdict> {
    if !host_ok(binding, req.host) {
        return Ok(error(403, "This PodCode answers only on its own address."));
    }
    if !origin_ok(binding, req.origin) {
        return Ok(error(403, "Cross-origin request refused."));
    }
    let path = req.target.split('?').next().unwrap_or("");
    if req.method == "POST" && path == PAIR_PATH {
        let Some(identity) = identity else { return Ok(error(500, "Server error.")) };
        return pair(access, identity, req);
    }
    let Some(device) = access.verify(bearer_token(req.authorization).map(Value::from).as_ref(), req.peer)? else {
        let Verdict::Answer(mut answer) = error(401, NOT_PAIRED) else { unreachable!() };
        answer.headers.insert(1, ("www-authenticate", "Bearer realm=\"PodCode\"".into()));
        return Ok(Verdict::Answer(answer));
    };
    if req.method == "GET" && is_path(path, HELLO_PATH) {
        let Some(identity) = identity else { return Ok(error(500, "Server error.")) };
        return Ok(json_answer(200, hello(access, identity, &device)?));
    }
    if req.method == "POST" && is_path(path, PROVE_PATH) {
        let body = match json_body(req, 2 * 1024 * 1024) {
            Ok(body) => body,
            Err(refused) => return Ok(refused),
        };
        let field = |k: &str| body.as_ref().and_then(|b| b.get(k));
        return Ok(match access.prove(field("deviceId"), &binding.expected_host(), field("nonce")) {
            Some(proof) => json_answer(200, json!({ "proof": proof })),
            None => error(404, "No such device here."),
        });
    }
    if device_may_reach(req.method, req.target) {
        return Ok(Verdict::Forward(device));
    }
    Ok(error(404, "Not found."))
}

/// A socket the edge lets through, or the raw answer it closes with.
#[derive(Debug, Clone, PartialEq)]
pub enum UpgradeVerdict {
    Refuse(String),
    Forward { device: RemoteDevice, socket: Socket },
}

/// A socket upgrade as the edge reads it.
#[derive(Debug, Clone, Default)]
pub struct UpgradeRequest<'a> {
    pub target: &'a str,
    pub host: Option<&'a str>,
    pub origin: Option<&'a str>,
    pub authorization: Option<&'a str>,
    /// Sec-WebSocket-Protocol, as sent.
    pub protocols: Option<&'a str>,
    pub peer: Option<&'a str>,
}

/// remoteServer.ts's raw refusal: no body here (the browser-tab refusals with one are R12f's).
fn refuse(status: u16) -> UpgradeVerdict {
    let reason = match status {
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        _ => "Error",
    };
    UpgradeVerdict::Refuse(format!("HTTP/1.1 {status} {reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"))
}

/// What the edge does with one socket upgrade.
pub fn upgrade_verdict(access: &mut RemoteAccess, binding: &Binding, req: &UpgradeRequest) -> io::Result<UpgradeVerdict> {
    // The query string is never read: a token there is no token.
    let Some(socket) = pathname(req.target).and_then(remote_socket) else { return Ok(refuse(404)) };
    if !host_ok(binding, req.host) || !origin_ok(binding, req.origin) {
        return Ok(refuse(403));
    }
    let offered: Vec<&str> = req.protocols.map(|p| p.split(',').map(str::trim).filter(|p| !p.is_empty()).collect()).unwrap_or_default();
    let in_protocol = offered.iter().find_map(|p| p.strip_prefix(REMOTE_TOKEN_PROTOCOL_PREFIX));
    // The server must answer with a protocol the client offered, and never echoes the token one.
    if in_protocol.is_some() && !offered.contains(&REMOTE_PROTOCOL) {
        return Ok(refuse(400));
    }
    let token = bearer_token(req.authorization).or(in_protocol);
    match access.verify(token.map(Value::from).as_ref(), req.peer)? {
        Some(device) => Ok(UpgradeVerdict::Forward { device, socket }),
        None => Ok(refuse(401)),
    }
}

#[cfg(test)]
#[path = "remote_edge_tests.rs"]
mod tests;
