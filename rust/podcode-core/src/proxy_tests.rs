//! The front door against a stand-in TypeScript server: requests and upgrades pass unchanged.

use crate::{
    events::{EventHooks, NoHooks},
    proxy::{serve, Front},
};
use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use http_body_util::{BodyExt, Full};
use hyper::{body::Incoming, server::conn::http1, service::service_fn, Request, Response};
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use std::{convert::Infallible, sync::Arc};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::broadcast,
};
use tokio_tungstenite::{
    tungstenite::{client::IntoClientRequest, handshake::derive_accept_key, protocol::Role, Message},
    WebSocketStream,
};

/// The stand-in server: echoes requests as JSON; /status/403 refuses; upgrades become WebSockets
/// that echo every frame, and /ws first sends a snapshot.
async fn upstream_handle(mut req: Request<Incoming>) -> Result<Response<Full<Bytes>>, Infallible> {
    let path = req.uri().path().to_string();
    if let Some(key) = req.headers().get("sec-websocket-key").cloned() {
        if path == "/refuse" {
            return Ok(Response::builder().status(403).body(Full::new(Bytes::from("no ticket"))).unwrap());
        }
        let on = hyper::upgrade::on(&mut req);
        tokio::spawn(async move {
            let Ok(io) = on.await else { return };
            let mut ws = WebSocketStream::from_raw_socket(TokioIo::new(io), Role::Server, None).await;
            if path == "/ws" {
                let _ = ws.send(Message::text(r#"{"type":"snapshot","agents":[],"terminals":[]}"#)).await;
            }
            while let Some(Ok(message)) = ws.next().await {
                if message.is_close() || ws.send(message).await.is_err() {
                    break;
                }
            }
        });
        return Ok(Response::builder()
            .status(101)
            .header("upgrade", "websocket")
            .header("connection", "Upgrade")
            .header("sec-websocket-accept", derive_accept_key(key.as_bytes()))
            .body(Full::new(Bytes::new()))
            .unwrap());
    }
    if path == "/status/403" {
        return Ok(Response::builder().status(403).header("www-authenticate", "PodCode-User").body(Full::new(Bytes::from("refused"))).unwrap());
    }
    let method = req.method().to_string();
    let target = req.uri().to_string();
    let headers: Value = req.headers().iter().map(|(k, v)| (k.as_str().to_string(), json!(v.to_str().unwrap_or("")))).collect::<serde_json::Map<_, _>>().into();
    let body = req.into_body().collect().await.map(|b| String::from_utf8_lossy(&b.to_bytes()).into_owned()).unwrap_or_default();
    let reply = json!({ "method": method, "target": target, "headers": headers, "body": body });
    Ok(Response::builder().header("content-type", "application/json").header("x-upstream", "ts").body(Full::new(Bytes::from(reply.to_string()))).unwrap())
}

async fn start_upstream() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        loop {
            let (stream, _) = listener.accept().await.unwrap();
            tokio::spawn(async move {
                let _ = http1::Builder::new().serve_connection(TokioIo::new(stream), service_fn(upstream_handle)).with_upgrades().await;
            });
        }
    });
    port
}

async fn start_front(upstream: u16, hooks: Arc<dyn EventHooks>) -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(serve(listener, Some(Arc::new(Front { upstream, hooks, families: Vec::new(), context: crate::family::Context::new(std::env::temp_dir(), upstream, None) }))));
    port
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

#[tokio::test]
async fn requests_pass_with_their_host_origin_key_query_and_body() {
    let front = start_front(start_upstream().await, Arc::new(NoHooks)).await;
    let (status, head, body) = raw(front, "POST /api/agents/a1/send?x=1&y=two HTTP/1.1\r\nHost: 127.0.0.1:4320\r\nOrigin: http://127.0.0.1:4320\r\nX-PodCode-User: abc123\r\nContent-Type: application/json\r\nContent-Length: 11\r\nConnection: close\r\n\r\n{\"t\":\"hi\"}\n").await;
    assert_eq!(status, 200);
    assert!(head.to_ascii_lowercase().contains("x-upstream: ts"), "the server's own headers come back");
    let echo: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(echo["method"], "POST");
    assert_eq!(echo["target"], "/api/agents/a1/send?x=1&y=two");
    assert_eq!(echo["headers"]["host"], "127.0.0.1:4320", "Host as the client sent it, not the upstream's");
    assert_eq!(echo["headers"]["origin"], "http://127.0.0.1:4320");
    assert_eq!(echo["headers"]["x-podcode-user"], "abc123");
    assert_eq!(echo["body"], "{\"t\":\"hi\"}\n");
}

#[tokio::test]
async fn a_refusal_comes_back_as_the_server_sent_it() {
    let front = start_front(start_upstream().await, Arc::new(NoHooks)).await;
    let (status, head, body) = raw(front, "GET /status/403 HTTP/1.1\r\nHost: 127.0.0.1:4320\r\nConnection: close\r\n\r\n").await;
    assert_eq!(status, 403);
    assert!(head.to_ascii_lowercase().contains("www-authenticate: podcode-user"));
    assert_eq!(body, "refused");
}

#[tokio::test]
async fn its_own_health_route_and_a_502_when_typescript_is_down() {
    let closed = { let l = TcpListener::bind("127.0.0.1:0").await.unwrap(); l.local_addr().unwrap().port() };
    let front = start_front(closed, Arc::new(NoHooks)).await;
    let (status, _, body) = raw(front, "GET /__core/health HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n").await;
    assert_eq!(status, 200);
    assert_eq!(serde_json::from_str::<Value>(&body).unwrap()["front"], true);
    let (status, _, body) = raw(front, "GET /api/state HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n").await;
    assert_eq!(status, 502);
    assert!(body.contains("not answering"));
}

async fn connect(front: u16, path: &str) -> WebSocketStream<tokio_tungstenite::MaybeTlsStream<TcpStream>> {
    let mut request = format!("ws://127.0.0.1:{front}{path}").into_client_request().unwrap();
    request.headers_mut().insert("origin", "http://127.0.0.1:4320".parse().unwrap());
    tokio_tungstenite::connect_async(request).await.unwrap().0
}

#[tokio::test]
async fn upgrades_are_joined_byte_for_byte_binary_frames_included() {
    let front = start_front(start_upstream().await, Arc::new(NoHooks)).await;
    let mut ws = connect(front, "/ws/terminal/t1").await;
    let bytes = vec![0u8, 1, 2, 255, 254, 0, 10];
    ws.send(Message::binary(bytes.clone())).await.unwrap();
    assert_eq!(ws.next().await.unwrap().unwrap(), Message::binary(bytes));
    ws.send(Message::text("é ✓")).await.unwrap();
    assert_eq!(ws.next().await.unwrap().unwrap(), Message::text("é ✓"));
    // /ws with no active hooks: joined too, the snapshot unchanged.
    let mut events = connect(front, "/ws?ticket=abc").await;
    assert_eq!(events.next().await.unwrap().unwrap(), Message::text(r#"{"type":"snapshot","agents":[],"terminals":[]}"#));
}

#[tokio::test]
async fn a_refused_upgrade_comes_back_refused() {
    let front = start_front(start_upstream().await, Arc::new(NoHooks)).await;
    let request = format!("ws://127.0.0.1:{front}/refuse").into_client_request().unwrap();
    let err = tokio_tungstenite::connect_async(request).await.unwrap_err();
    assert!(err.to_string().contains("403"), "{err}");
}

struct OwnsTerminals(broadcast::Sender<String>);
impl EventHooks for OwnsTerminals {
    fn active(&self) -> bool {
        true
    }
    fn patch_snapshot(&self, snapshot: &mut Value) -> bool {
        snapshot["terminals"] = json!([{ "id": "rust-term" }]);
        true
    }
    fn subscribe(&self) -> Option<broadcast::Receiver<String>> {
        Some(self.0.subscribe())
    }
}

#[tokio::test]
async fn with_hooks_ws_is_relayed_the_snapshot_patched_and_own_events_merged() {
    let (tx, _) = broadcast::channel(8);
    let front = start_front(start_upstream().await, Arc::new(OwnsTerminals(tx.clone()))).await;
    let mut ws = connect(front, "/ws?ticket=abc").await;
    let snapshot: Value = serde_json::from_str(ws.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
    assert_eq!(snapshot, json!({ "type": "snapshot", "agents": [], "terminals": [{ "id": "rust-term" }] }));
    // The server's frames still come through unchanged (the stand-in echoes).
    ws.send(Message::text(r#"{"type":"agent","n":1}"#)).await.unwrap();
    assert_eq!(ws.next().await.unwrap().unwrap(), Message::text(r#"{"type":"agent","n":1}"#));
    // And the front door's own events are merged in.
    tx.send(r#"{"type":"terminals","terminals":[]}"#.to_string()).unwrap();
    assert_eq!(ws.next().await.unwrap().unwrap(), Message::text(r#"{"type":"terminals","terminals":[]}"#));
}

struct Pong;
impl crate::family::Family for Pong {
    fn name(&self) -> &'static str {
        "pong"
    }
    fn owns(&self, req: &Request<Incoming>) -> bool {
        req.uri().path() == "/api/pong"
    }
    fn handle<'a>(&'a self, _req: Request<Incoming>, ctx: &'a crate::family::Context) -> crate::family::Reply<'a> {
        Box::pin(async move { Ok(Response::new(Full::new(Bytes::from(format!("rust pong, upstream {}", ctx.upstream))).map_err(|never| match never {}).boxed_unsync())) })
    }
}

#[tokio::test]
async fn a_family_answers_what_it_owns_and_everything_else_still_goes_to_typescript() {
    let upstream = start_upstream().await;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let front = listener.local_addr().unwrap().port();
    let families: Vec<Arc<dyn crate::family::Family>> = vec![Arc::new(Pong)];
    tokio::spawn(serve(listener, Some(Arc::new(Front { upstream, hooks: Arc::new(NoHooks), families, context: crate::family::Context::new(std::env::temp_dir(), upstream, Some(KEY.into())) }))));
    let (status, _, body) = raw(front, "GET /api/pong HTTP/1.1\r\nHost: 127.0.0.1:4320\r\nX-PodCode-User: 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\r\nConnection: close\r\n\r\n").await;
    assert_eq!((status, body), (200, format!("rust pong, upstream {upstream}")));
    let (status, head, _) = raw(front, "GET /api/other HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n").await;
    assert_eq!(status, 200);
    assert!(head.to_ascii_lowercase().contains("x-upstream: ts"));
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
    let upstream = start_upstream().await;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let front = listener.local_addr().unwrap().port();
    let router = axum::Router::new().route("/api/files/tree", axum::routing::get(|| async { axum::Json(json!({ "from": "rust" })) }));
    let family = crate::family::AxumFamily { name: "files", owns: |req| req.uri().path().starts_with("/api/files/"), router };
    let families: Vec<Arc<dyn crate::family::Family>> = vec![Arc::new(family)];
    tokio::spawn(serve(listener, Some(Arc::new(Front { upstream, hooks: Arc::new(NoHooks), families, context: crate::family::Context::new(std::env::temp_dir(), upstream, Some(KEY.into())) }))));
    let (status, _, body) = raw(front, "GET /api/files/tree?root=x HTTP/1.1\r\nHost: localhost:4320\r\nX-PodCode-User: 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\r\nConnection: close\r\n\r\n").await;
    assert_eq!(status, 200);
    assert_eq!(serde_json::from_str::<Value>(&body).unwrap(), json!({ "from": "rust" }));
    let (status, head, _) = raw(front, "GET /api/state HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n").await;
    assert_eq!(status, 200);
    assert!(head.to_ascii_lowercase().contains("x-upstream: ts"));
}

const KEY: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

/// Answers /api/pong/<id> only for id "known"; hands anything else back to TypeScript.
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
async fn a_family_serves_only_what_it_can_prove_and_typescript_answers_the_rest() {
    let upstream = start_upstream().await;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let front = listener.local_addr().unwrap().port();
    let families: Vec<Arc<dyn crate::family::Family>> = vec![Arc::new(Picky)];
    let front_state = Arc::new(Front { upstream, hooks: Arc::new(NoHooks), families, context: crate::family::Context::new(std::env::temp_dir(), upstream, None) });
    tokio::spawn(serve(listener, Some(front_state.clone())));
    let ask = |host: &str, key: &str, path: &str| format!("GET {path} HTTP/1.1\r\nHost: {host}\r\nX-PodCode-User: {key}\r\nConnection: close\r\n\r\n");
    let from_ts = |head: &str| head.to_ascii_lowercase().contains("x-upstream: ts");
    // No key given to the front door yet: inert, TypeScript answers.
    let (_, head, _) = raw(front, &ask("127.0.0.1:1", KEY, "/api/pong/known")).await;
    assert!(from_ts(&head), "no key: everything to TS");
    front_state.context.set_user_key(Some(KEY.into()));
    let (_, head, body) = raw(front, &ask("127.0.0.1:1", KEY, "/api/pong/known")).await;
    assert!(!from_ts(&head) && body == "rust", "local, keyed, known: Rust serves it");
    for (host, key, path, why) in [
        ("127.0.0.1:1", &KEY[1..], "/api/pong/known", "a wrong key"),
        ("127.0.0.1:1", "", "/api/pong/known", "no key"),
        ("evil.example:1", KEY, "/api/pong/known", "a foreign Host"),
        ("127.0.0.1:1", KEY, "/api/pong/unknown", "an entity the family cannot confirm"),
    ] {
        let (_, head, _) = raw(front, &ask(host, key, path)).await;
        assert!(from_ts(&head), "{why}: TypeScript answers");
    }
}

#[test]
fn local_hosts() {
    for host in ["127.0.0.1", "127.0.0.1:4320", "localhost:1", "LOCALHOST", "[::1]:4320"] { assert!(crate::family::is_local_host(host), "{host}"); }
    for host in ["evil.example", "127.0.0.1.evil:1", "[::2]:1", ""] { assert!(!crate::family::is_local_host(host), "{host}"); }
}

/// R6's shape (ACH-265): proves its caller from a Bearer header itself; reads the body and routes by
/// `tool`, answering "mine" and passing everything else to TypeScript with its bytes as they came.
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
    fn handle<'a>(&'a self, req: Request<Incoming>, ctx: &'a crate::family::Context) -> crate::family::Reply<'a> {
        Box::pin(async move {
            match crate::proxy::read_small_body(req, 64 * 1024, std::time::Duration::from_secs(5)).await {
                crate::proxy::SmallBody::Untouched(req) => Err(req),
                crate::proxy::SmallBody::Failed(response) => Ok(response),
                crate::proxy::SmallBody::Read(parts, bytes) => {
                    let tool = serde_json::from_slice::<Value>(&bytes).ok().and_then(|v| v["tool"].as_str().map(String::from)).unwrap_or_default();
                    if tool == "mine" {
                        Ok(Response::new(Full::new(Bytes::from("rust answered")).map_err(|never| match never {}).boxed_unsync()))
                    } else {
                        Ok(crate::proxy::forward_buffered(ctx.upstream, parts, bytes).await)
                    }
                }
            }
        })
    }
}

async fn start_front_with(families: Vec<Arc<dyn crate::family::Family>>, key: Option<&str>) -> (u16, u16) {
    let upstream = start_upstream().await;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let front = listener.local_addr().unwrap().port();
    tokio::spawn(serve(listener, Some(Arc::new(Front { upstream, hooks: Arc::new(NoHooks), families, context: crate::family::Context::new(std::env::temp_dir(), upstream, key.map(String::from)) }))));
    (front, upstream)
}

fn comms(host: &str, auth: &str, body: &str) -> String {
    format!("POST /api/comms HTTP/1.1\r\nHost: {host}\r\n{auth}Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len())
}

#[tokio::test]
async fn a_family_that_checks_its_caller_is_reached_without_the_user_key_but_only_on_a_local_host() {
    let (front, _) = start_front_with(vec![Arc::new(Caller)], Some(KEY)).await;
    let (status, _, body) = raw(front, &comms("127.0.0.1:4320", "Authorization: Bearer agent-token\r\n", r#"{"tool":"mine"}"#)).await;
    assert_eq!((status, body.as_str()), (200, "rust answered"), "a Bearer caller on a local Host reaches the family, no x-podcode-user");
    // A foreign Host never reaches it: TypeScript answers (and refuses it there).
    let (_, head, _) = raw(front, &comms("evil.example:4320", "Authorization: Bearer agent-token\r\n", r#"{"tool":"mine"}"#)).await;
    assert!(head.to_ascii_lowercase().contains("x-upstream: ts"));
    // No Bearer: the family does not claim the caller, and without the key it goes to TypeScript.
    let (_, head, _) = raw(front, &comms("127.0.0.1:4320", "", r#"{"tool":"mine"}"#)).await;
    assert!(head.to_ascii_lowercase().contains("x-upstream: ts"));
    // A core with no user key yet: nothing is served in Rust, whoever calls (ACH-N198).
    let (front, _) = start_front_with(vec![Arc::new(Caller)], None).await;
    let (_, head, _) = raw(front, &comms("127.0.0.1:4320", "Authorization: Bearer agent-token\r\n", r#"{"tool":"mine"}"#)).await;
    assert!(head.to_ascii_lowercase().contains("x-upstream: ts"));
}

#[tokio::test]
async fn a_family_that_does_not_opt_in_still_needs_the_user_key() {
    let (front, _) = start_front_with(vec![Arc::new(Pong)], Some(KEY)).await;
    let (_, head, _) = raw(front, "GET /api/pong HTTP/1.1\r\nHost: 127.0.0.1:4320\r\nAuthorization: Bearer agent-token\r\nConnection: close\r\n\r\n").await;
    assert!(head.to_ascii_lowercase().contains("x-upstream: ts"), "a Bearer token opens nothing for a family that does not check callers");
}

#[tokio::test]
async fn a_read_body_handed_on_reaches_typescript_byte_for_byte() {
    let (front, _) = start_front_with(vec![Arc::new(Caller)], Some(KEY)).await;
    let body = "{\"tool\":\"ref_add\",\"args\":{\"text\":\"caf\u{e9} \u{2014} \u{1f600}\"}}";
    let (status, head, echoed) = raw(front, &comms("127.0.0.1:4320", "Authorization: Bearer agent-token\r\nX-Extra: kept\r\n", body)).await;
    assert_eq!(status, 200);
    assert!(head.to_ascii_lowercase().contains("x-upstream: ts"));
    let echo: Value = serde_json::from_str(&echoed).unwrap();
    assert_eq!(echo["method"], "POST");
    assert_eq!(echo["target"], "/api/comms");
    assert_eq!(echo["body"], body, "the same bytes");
    assert_eq!(echo["headers"]["authorization"], "Bearer agent-token");
    assert_eq!(echo["headers"]["x-extra"], "kept");
    assert_eq!(echo["headers"]["host"], "127.0.0.1:4320");
    assert_eq!(echo["headers"]["content-length"], body.len().to_string());
    // Too big, or chunked: untouched, so it streams to TypeScript as it came.
    let big = format!("{{\"tool\":\"mine\",\"pad\":\"{}\"}}", "x".repeat(70 * 1024));
    let (_, head, echoed) = raw(front, &comms("127.0.0.1:4320", "Authorization: Bearer agent-token\r\n", &big)).await;
    assert!(head.to_ascii_lowercase().contains("x-upstream: ts"));
    assert_eq!(serde_json::from_str::<Value>(&echoed).unwrap()["body"], big);
    let chunked = "POST /api/comms HTTP/1.1\r\nHost: 127.0.0.1:4320\r\nAuthorization: Bearer t\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\nf\r\n{\"tool\":\"mine\"}\r\n0\r\n\r\n";
    let (_, head, echoed) = raw(front, chunked).await;
    assert!(head.to_ascii_lowercase().contains("x-upstream: ts"));
    assert_eq!(serde_json::from_str::<Value>(&echoed).unwrap()["body"], "{\"tool\":\"mine\"}");
}

// ACH-314: a body that says both Content-Length and Transfer-Encoding: chunked is never read by a
// family: Transfer-Encoding wins (RFC 9112 6.3), so the length cannot be trusted.
//
// On the wire, hyper's own parser already drops the Content-Length of such a request
// (proto/h1/role.rs), so it reaches TypeScript untouched with or without read_small_body's guard.
// The guard is for a request that reaches a family carrying both anyway. `BothHeaders` puts the
// length back on a real chunked request before asking, and the guard must still hand it back.
#[tokio::test]
async fn a_body_with_both_a_length_and_chunked_goes_to_typescript_as_it_came() {
    let (front, _) = start_front_with(vec![Arc::new(Caller)], Some(KEY)).await;
    let (_, head, echoed) = raw(front, &both_headers()).await;
    assert!(head.to_ascii_lowercase().contains("x-upstream: ts"), "{head}");
    assert_eq!(serde_json::from_str::<Value>(&echoed).unwrap()["body"], "{\"tool\":\"mine\"}");
}

#[tokio::test]
async fn read_small_body_never_reads_a_chunked_body_even_with_a_length() {
    let (front, _) = start_front_with(vec![Arc::new(BothHeaders)], Some(KEY)).await;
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
/// refuses (403) and TypeScript never sees the call; with it, a token. A foreign Host or a core with no
/// key yet stops at the front door's own gate, as for every family (ACH-312), where TypeScript answers.
#[tokio::test]
async fn the_push_guards_keyed_core_routes_are_refused_in_the_core_without_the_key() {
    let process = || -> Vec<Arc<dyn crate::family::Family>> { vec![Arc::new(crate::families::process::ProcessFamily::default())] };
    let (front, _) = start_front_with(process(), Some(KEY)).await;
    let override_body = r#"{"branch":"feature","remotes":["/tmp/r.git"]}"#;
    for key in [None, Some("f".repeat(64))] {
        let (status, head, body) = raw(front, &push_guard("/__core/push-guard/override", "127.0.0.1:4320", key.as_deref(), override_body)).await;
        assert_eq!(status, 403, "{key:?}: {body}");
        assert!(!head.to_ascii_lowercase().contains("x-upstream: ts"), "never reaches TypeScript");
        assert!(!body.contains(KEY));
    }
    let (status, head, body) = raw(front, &push_guard("/__core/push-guard/override", "127.0.0.1:4320", Some(KEY), override_body)).await;
    assert_eq!(status, 200);
    assert!(!head.to_ascii_lowercase().contains("x-upstream: ts"));
    assert_eq!(serde_json::from_str::<Value>(&body).unwrap()["token"].as_str().map(str::len), Some(24));
    // The hooks' open redeem route, keyless on a local Host: the core answers it.
    let (status, head, _) = raw(front, &push_guard("/api/push-guard/redeem", "127.0.0.1:4320", None, r#"{"token":"x","refs":""}"#)).await;
    assert_eq!(status, 403);
    assert!(!head.to_ascii_lowercase().contains("x-upstream: ts"));
    // The front door's gate: a foreign Host, or a core without the key yet, goes to TypeScript.
    let (_, head, _) = raw(front, &push_guard("/__core/push-guard/override", "evil.example:4320", Some(KEY), override_body)).await;
    assert!(head.to_ascii_lowercase().contains("x-upstream: ts"));
    let (unkeyed, _) = start_front_with(process(), None).await;
    let (_, head, _) = raw(unkeyed, &push_guard("/__core/push-guard/override", "127.0.0.1:4320", None, override_body)).await;
    assert!(head.to_ascii_lowercase().contains("x-upstream: ts"));
}

/// R13c (ACH-447): with no TypeScript server behind it, a route the core does not answer gets the
/// contract stand-in's 503 naming it, an upgrade included, and nothing is passed on; its own route stays.
#[tokio::test]
async fn with_no_typescript_server_the_rest_gets_a_503_naming_the_route() {
    let front = start_front(crate::proxy::NO_TYPESCRIPT, Arc::new(NoHooks)).await;
    let (status, head, body) = raw(front, "POST /api/agents/a1/send?x=1 HTTP/1.1\r\nHost: 127.0.0.1:4320\r\nX-PodCode-User: abc123\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}").await;
    assert_eq!(status, 503, "{head}");
    assert!(head.to_ascii_lowercase().contains("content-type: application/json"), "{head}");
    assert_eq!(serde_json::from_str::<Value>(&body).unwrap(), json!({ "error": "no TypeScript server behind podcode-core", "route": "POST /api/agents/a1/send" }));
    let (status, _, body) = raw(front, "GET /ws/terminal/t1 HTTP/1.1\r\nHost: 127.0.0.1:4320\r\nConnection: Upgrade, close\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n").await;
    assert_eq!((status, serde_json::from_str::<Value>(&body).unwrap()["route"].clone()), (503, json!("GET /ws/terminal/t1")));
    let (status, _, body) = raw(front, "GET /__core/health HTTP/1.1\r\nHost: 127.0.0.1:4320\r\nConnection: close\r\n\r\n").await;
    assert_eq!((status, serde_json::from_str::<Value>(&body).unwrap()["upstream"].clone()), (200, json!(0)));
}
