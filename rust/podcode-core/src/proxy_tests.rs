//! The front door on its own: it answers its own routes and what a family owns, and passes nothing
//! on. A request nobody serves gets a 503 naming the route (ACH-581: no TypeScript server behind it).

use crate::proxy::{serve, Front};
use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::{body::Incoming, Request, Response};
use serde_json::{json, Value};
use std::sync::Arc;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};

const KEY: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

async fn start_front_with(families: Vec<Arc<dyn crate::family::Family>>, key: Option<&str>) -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let front = listener.local_addr().unwrap().port();
    tokio::spawn(serve(listener, Some(Arc::new(Front { families, context: crate::family::Context::new(std::env::temp_dir(), key.map(String::from)) }))));
    front
}

/// A raw HTTP/1.1 exchange, so the request goes out exactly as written (Host included).
async fn raw(port: u16, request: &str) -> (u16, String, String) {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    stream.write_all(request.as_bytes()).await.unwrap();
    let mut out = Vec::new();
    stream.read_to_end(&mut out).await.unwrap();
    let text = String::from_utf8_lossy(&out).into_owned();
    let (head, body) = text.split_once("\r\n\r\n").unwrap_or((&text, ""));
    let status = head.split_whitespace().nth(1).and_then(|s| s.parse().ok()).unwrap_or(0);
    (status, head.to_string(), body.to_string())
}

/// The 503 of a request nobody serves: its JSON names the route.
fn not_served(status: u16, body: &str, route: &str) -> bool {
    status == 503 && serde_json::from_str::<Value>(body).ok() == Some(json!({ "error": "no TypeScript server behind podcode-core", "route": route }))
}

/// A route nobody answers gets a 503 naming it, an upgrade included, and nothing is passed on; the
/// front door's own route stays (R13c, ACH-447).
#[tokio::test]
async fn a_route_nobody_serves_gets_a_503_naming_the_route() {
    let front = start_front_with(Vec::new(), None).await;
    let (status, head, body) = raw(front, "POST /api/agents/a1/send?x=1 HTTP/1.1\r\nHost: 127.0.0.1:4320\r\nX-PodCode-User: abc123\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}").await;
    assert!(not_served(status, &body, "POST /api/agents/a1/send"), "{head} {body}");
    assert!(head.to_ascii_lowercase().contains("content-type: application/json"), "{head}");
    let (status, _, body) = raw(front, "GET /ws/terminal/t1 HTTP/1.1\r\nHost: 127.0.0.1:4320\r\nConnection: Upgrade, close\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n").await;
    assert!(not_served(status, &body, "GET /ws/terminal/t1"), "{body}");
    let (status, _, body) = raw(front, "GET /__core/health HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n").await;
    let health: Value = serde_json::from_str(&body).unwrap();
    assert_eq!((status, health["front"].clone(), health["upstream"].clone()), (200, json!(true), json!(0)));
}

struct Pong;
impl crate::family::Family for Pong {
    fn name(&self) -> &'static str {
        "pong"
    }
    fn owns(&self, req: &Request<Incoming>) -> bool {
        req.uri().path() == "/api/pong"
    }
    fn handle<'a>(&'a self, _req: Request<Incoming>, _ctx: &'a crate::family::Context) -> crate::family::Reply<'a> {
        Box::pin(async move { Ok(Response::new(Full::new(Bytes::from("rust pong")).map_err(|never| match never {}).boxed_unsync())) })
    }
}

#[tokio::test]
async fn a_family_answers_what_it_owns_and_nothing_else_is_served() {
    let front = start_front_with(vec![Arc::new(Pong)], Some(KEY)).await;
    let (status, _, body) = raw(front, &format!("GET /api/pong HTTP/1.1\r\nHost: 127.0.0.1:4320\r\nX-PodCode-User: {KEY}\r\nConnection: close\r\n\r\n")).await;
    assert_eq!((status, body.as_str()), (200, "rust pong"));
    let (status, _, body) = raw(front, "GET /api/other HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n").await;
    assert!(not_served(status, &body, "GET /api/other"), "{body}");
}

#[test]
fn only_families_rust_json_gives_to_rust_are_enabled() {
    // The core is Rust's by default (ACH-350), and then every family answers: the TypeScript core here.
    assert_eq!(crate::family::enabled(&crate::switches::Switches::default()).len(), crate::family::all().len());
    let mut switches = crate::switches::Switches { core: "ts".into(), ..Default::default() };
    assert!(crate::family::enabled(&switches).is_empty());
    switches.families.insert("files".into(), "rust".into());
    assert_eq!(crate::family::enabled(&switches).iter().map(|f| f.name()).collect::<Vec<_>>(), vec!["files"]);
    switches.families.insert("unknown".into(), "rust".into());
    assert_eq!(crate::family::enabled(&switches).len(), 1);
    switches.families.insert("files".into(), "ts".into());
    assert!(crate::family::enabled(&switches).is_empty());
    // Under core=rust every family answers, whatever its own switch says (ACH-345).
    switches.core = "rust".into();
    assert_eq!(crate::family::enabled(&switches).len(), crate::family::all().len());
}

#[tokio::test]
async fn an_axum_router_plugs_in_as_a_family() {
    let router = axum::Router::new().route("/api/files/tree", axum::routing::get(|| async { axum::Json(json!({ "from": "rust" })) }));
    let family = crate::family::AxumFamily { name: "files", owns: |req| req.uri().path().starts_with("/api/files/"), router };
    let front = start_front_with(vec![Arc::new(family)], Some(KEY)).await;
    let (status, _, body) = raw(front, &format!("GET /api/files/tree?root=x HTTP/1.1\r\nHost: localhost:4320\r\nX-PodCode-User: {KEY}\r\nConnection: close\r\n\r\n")).await;
    assert_eq!(status, 200);
    assert_eq!(serde_json::from_str::<Value>(&body).unwrap(), json!({ "from": "rust" }));
    let (status, _, body) = raw(front, "GET /api/state HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n").await;
    assert!(not_served(status, &body, "GET /api/state"), "{body}");
}

/// Answers /api/pong/<id> only for id "known"; hands anything else back.
struct Picky;
impl crate::family::Family for Picky {
    fn name(&self) -> &'static str {
        "picky"
    }
    fn owns(&self, req: &Request<Incoming>) -> bool {
        req.uri().path().starts_with("/api/pong/")
    }
    fn handle<'a>(&'a self, req: Request<Incoming>, _ctx: &'a crate::family::Context) -> crate::family::Reply<'a> {
        Box::pin(async move {
            if req.uri().path() == "/api/pong/known" { Ok(Response::new(Full::new(Bytes::from("rust")).map_err(|never| match never {}).boxed_unsync())) } else { Err(req) }
        })
    }
}

#[tokio::test]
async fn a_family_serves_only_what_it_can_prove() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let front = listener.local_addr().unwrap().port();
    let families: Vec<Arc<dyn crate::family::Family>> = vec![Arc::new(Picky)];
    let front_state = Arc::new(Front { families, context: crate::family::Context::new(std::env::temp_dir(), None) });
    tokio::spawn(serve(listener, Some(front_state.clone())));
    let ask = |host: &str, key: &str, path: &str| format!("GET {path} HTTP/1.1\r\nHost: {host}\r\nX-PodCode-User: {key}\r\nConnection: close\r\n\r\n");
    // No key given to the front door yet: the family is inert.
    let (status, _, body) = raw(front, &ask("127.0.0.1:1", KEY, "/api/pong/known")).await;
    assert!(status != 200 && body != "rust", "no key: nothing is served ({status})");
    front_state.context.set_user_key(Some(KEY.into()));
    let (status, _, body) = raw(front, &ask("127.0.0.1:1", KEY, "/api/pong/known")).await;
    assert_eq!((status, body.as_str()), (200, "rust"), "local, keyed, known: the family serves it");
    for (host, key, why) in [("127.0.0.1:1", &KEY[1..], "a wrong key"), ("127.0.0.1:1", "", "no key"), ("evil.example:1", KEY, "a foreign Host")] {
        let (status, _, body) = raw(front, &ask(host, key, "/api/pong/known")).await;
        assert!(matches!(status, 401 | 403) && body != "rust", "{why}: refused, got {status}");
    }
    // An entity the family cannot confirm: handed back, and then nobody serves it.
    let (status, _, body) = raw(front, &ask("127.0.0.1:1", KEY, "/api/pong/unknown")).await;
    assert!(not_served(status, &body, "GET /api/pong/unknown"), "{body}");
}

#[test]
fn local_hosts() {
    for host in ["127.0.0.1", "127.0.0.1:4320", "localhost:1", "LOCALHOST", "[::1]:4320"] { assert!(crate::family::is_local_host(host), "{host}"); }
    for host in ["evil.example", "127.0.0.1.evil:1", "[::2]:1", ""] { assert!(!crate::family::is_local_host(host), "{host}"); }
}

/// R6's shape (ACH-265): proves its caller from a Bearer header itself; reads the body and routes by
/// `tool`, answering "mine" and leaving everything else unserved.
struct Caller;
impl crate::family::Family for Caller {
    fn name(&self) -> &'static str {
        "comms"
    }
    fn owns(&self, req: &Request<Incoming>) -> bool {
        req.uri().path() == "/api/comms"
    }
    fn checks_caller(&self, req: &Request<Incoming>) -> bool {
        req.headers().get("authorization").and_then(|v| v.to_str().ok()).map(|v| v.starts_with("Bearer ")).unwrap_or(false)
    }
    fn handle<'a>(&'a self, req: Request<Incoming>, _ctx: &'a crate::family::Context) -> crate::family::Reply<'a> {
        Box::pin(async move {
            match crate::proxy::read_small_body(req, 64 * 1024, std::time::Duration::from_secs(5)).await {
                crate::proxy::SmallBody::Untouched(req) => Err(req),
                crate::proxy::SmallBody::Failed(response) => Ok(response),
                crate::proxy::SmallBody::Read(parts, bytes) => {
                    let tool = serde_json::from_slice::<Value>(&bytes).ok().and_then(|v| v["tool"].as_str().map(String::from)).unwrap_or_default();
                    if tool == "mine" {
                        Ok(Response::new(Full::new(Bytes::from("rust answered")).map_err(|never| match never {}).boxed_unsync()))
                    } else {
                        Ok(crate::proxy::not_served_route(&parts.method, parts.uri.path()))
                    }
                }
            }
        })
    }
}

fn comms(host: &str, auth: &str, body: &str) -> String {
    format!("POST /api/comms HTTP/1.1\r\nHost: {host}\r\n{auth}Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len())
}

#[tokio::test]
async fn a_family_that_checks_its_caller_is_reached_without_the_user_key_but_only_on_a_local_host() {
    let front = start_front_with(vec![Arc::new(Caller)], Some(KEY)).await;
    let (status, _, body) = raw(front, &comms("127.0.0.1:4320", "Authorization: Bearer agent-token\r\n", r#"{"tool":"mine"}"#)).await;
    assert_eq!((status, body.as_str()), (200, "rust answered"), "a Bearer caller on a local Host reaches the family, no x-podcode-user");
    // A foreign Host never reaches it.
    let (status, _, body) = raw(front, &comms("evil.example:4320", "Authorization: Bearer agent-token\r\n", r#"{"tool":"mine"}"#)).await;
    assert!(status != 200 && body != "rust answered", "a foreign Host: {status}");
    // No Bearer: the family does not claim the caller, and without the key it is not reached.
    let (status, _, body) = raw(front, &comms("127.0.0.1:4320", "", r#"{"tool":"mine"}"#)).await;
    assert!(status != 200 && body != "rust answered", "no Bearer: {status}");
    // A core with no user key yet: nothing is served, whoever calls (ACH-N198).
    let front = start_front_with(vec![Arc::new(Caller)], None).await;
    let (status, _, body) = raw(front, &comms("127.0.0.1:4320", "Authorization: Bearer agent-token\r\n", r#"{"tool":"mine"}"#)).await;
    assert!(status != 200 && body != "rust answered", "no user key yet: {status}");
}

#[tokio::test]
async fn a_family_that_does_not_opt_in_still_needs_the_user_key() {
    let front = start_front_with(vec![Arc::new(Pong)], Some(KEY)).await;
    let (status, _, body) = raw(front, "GET /api/pong HTTP/1.1\r\nHost: 127.0.0.1:4320\r\nAuthorization: Bearer agent-token\r\nConnection: close\r\n\r\n").await;
    assert!(status != 200 && body != "rust pong", "a Bearer token opens nothing for a family that does not check callers ({status})");
}

/// A body a family read but does not answer, and one it left untouched (chunked), end the same
/// way: nobody serves the route.
#[tokio::test]
async fn a_body_a_family_does_not_answer_is_not_served() {
    let front = start_front_with(vec![Arc::new(Caller)], Some(KEY)).await;
    let (status, _, body) = raw(front, &comms("127.0.0.1:4320", "Authorization: Bearer agent-token\r\n", r#"{"tool":"ref_add"}"#)).await;
    assert!(not_served(status, &body, "POST /api/comms"), "{body}");
    let chunked = "POST /api/comms HTTP/1.1\r\nHost: 127.0.0.1:4320\r\nAuthorization: Bearer t\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\nf\r\n{\"tool\":\"mine\"}\r\n0\r\n\r\n";
    let (status, _, body) = raw(front, chunked).await;
    assert!(not_served(status, &body, "POST /api/comms"), "chunked: {status}");
}

// ACH-314: a body that says both Content-Length and Transfer-Encoding: chunked is never read by a
// family: Transfer-Encoding wins (RFC 9112 6.3), so the length cannot be trusted.
//
// On the wire, hyper's own parser already drops the Content-Length of such a request
// (proto/h1/role.rs). The guard is for a request that reaches a family carrying both anyway.
// `BothHeaders` puts the length back on a real chunked request before asking, and the guard must
// still hand it back.
#[tokio::test]
async fn read_small_body_never_reads_a_chunked_body_even_with_a_length() {
    let front = start_front_with(vec![Arc::new(BothHeaders)], Some(KEY)).await;
    let (status, _, body) = raw(front, &both_headers()).await;
    assert_eq!((status, body.as_str()), (200, "untouched"), "a request with Content-Length and Transfer-Encoding: chunked must be handed back unread");
}

fn both_headers() -> String {
    "POST /api/comms HTTP/1.1\r\nHost: 127.0.0.1:4320\r\nAuthorization: Bearer t\r\nContent-Length: 15\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\nf\r\n{\"tool\":\"mine\"}\r\n0\r\n\r\n".to_string()
}

/// A family that sees a chunked request with its Content-Length put back (hyper's parser dropped it),
/// and says whether read_small_body read it.
struct BothHeaders;
impl crate::family::Family for BothHeaders {
    fn name(&self) -> &'static str {
        "comms"
    }
    fn owns(&self, req: &Request<Incoming>) -> bool {
        req.uri().path() == "/api/comms"
    }
    fn checks_caller(&self, _req: &Request<Incoming>) -> bool {
        true
    }
    fn handle<'a>(&'a self, mut req: Request<Incoming>, _ctx: &'a crate::family::Context) -> crate::family::Reply<'a> {
        Box::pin(async move {
            assert!(req.headers().contains_key(hyper::header::TRANSFER_ENCODING));
            req.headers_mut().insert(hyper::header::CONTENT_LENGTH, hyper::header::HeaderValue::from_static("15"));
            let answer = match crate::proxy::read_small_body(req, 64 * 1024, std::time::Duration::from_secs(5)).await {
                crate::proxy::SmallBody::Untouched(_) => "untouched",
                crate::proxy::SmallBody::Read(..) => "read",
                crate::proxy::SmallBody::Failed(_) => "failed",
            };
            Ok(Response::new(Full::new(Bytes::from(answer)).map_err(|never| match never {}).boxed_unsync()))
        })
    }
}

fn push_guard(path: &str, host: &str, key: Option<&str>, body: &str) -> String {
    let key = key.map(|k| format!("x-podcode-user: {k}\r\n")).unwrap_or_default();
    format!("POST {path} HTTP/1.1\r\nHost: {host}\r\n{key}Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len())
}

/// ACH-268: the process family's keyed /__core/ routes. Without the key, or with a wrong one, the core
/// refuses (403); with it, a token. A foreign Host or a core with no key yet stops at the front
/// door's own gate, as for every family (ACH-312), and gets no token.
#[tokio::test]
async fn the_push_guards_keyed_core_routes_are_refused_in_the_core_without_the_key() {
    let process = || -> Vec<Arc<dyn crate::family::Family>> { vec![Arc::new(crate::families::process::ProcessFamily::default())] };
    let front = start_front_with(process(), Some(KEY)).await;
    let override_body = r#"{"branch":"feature","remotes":["/tmp/r.git"]}"#;
    for key in [None, Some("f".repeat(64))] {
        let (status, _, body) = raw(front, &push_guard("/__core/push-guard/override", "127.0.0.1:4320", key.as_deref(), override_body)).await;
        assert_eq!(status, 403, "{key:?}: {body}");
        assert!(!body.contains(KEY));
    }
    let (status, _, body) = raw(front, &push_guard("/__core/push-guard/override", "127.0.0.1:4320", Some(KEY), override_body)).await;
    assert_eq!(status, 200);
    assert_eq!(serde_json::from_str::<Value>(&body).unwrap()["token"].as_str().map(str::len), Some(24));
    // The hooks' open redeem route, keyless on a local Host: the core answers it.
    let (status, _, _) = raw(front, &push_guard("/api/push-guard/redeem", "127.0.0.1:4320", None, r#"{"token":"x","refs":""}"#)).await;
    assert_eq!(status, 403);
    // The front door's gate: a foreign Host, or a core without the key yet, gets no token.
    let (status, _, body) = raw(front, &push_guard("/__core/push-guard/override", "evil.example:4320", Some(KEY), override_body)).await;
    assert!(status != 200 && !body.contains("token"), "a foreign Host: {status}");
    let unkeyed = start_front_with(process(), None).await;
    let (status, _, body) = raw(unkeyed, &push_guard("/__core/push-guard/override", "127.0.0.1:4320", None, override_body)).await;
    assert!(status != 200 && !body.contains("token"), "no key yet: {status}");
}
