//! The wire against fake machines on 127.0.0.1: the relay's secret goes first, each request and
//! socket carries the machine's own Host and token, failures keep Node's codes, the feed drives the
//! connection, and the relays pass frames and close codes on.

use super::super::core::*;
use super::super::relay::{attach_browser, attach_terminal};
use super::super::route::{DirectRoute, Dial, TargetFuture};
use super::*;
use crate::remote_store::{MachineStore, PlainSealer};
use futures_util::SinkExt;
use serde_json::{json, Map};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::handshake::server::{Request as WsRequest, Response as WsResponse};
use tokio_tungstenite::tungstenite::protocol::{frame::coding::CloseCode, CloseFrame, Role};

const TOKEN: &str = "dev_0123456789abcdef.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const MACHINE: &str = "mach_0123abcd";

/// Every connection to 127.0.0.1:`port`, opening with 32 bytes of 7.
struct Relay(u16);

impl MachineRoute for Relay {
    fn target<'a>(&'a self, _id: Option<&'a str>, _host: &'a str, _port: u16) -> TargetFuture<'a> {
        let port = self.0;
        Box::pin(async move { Ok(MachineTarget { host: "127.0.0.1".into(), port, prefix: Some(vec![7; 32]) }) })
    }
}

fn dial(port: u16) -> Arc<dyn MachineRoute> {
    let dial: Dial = Arc::new(move |_, _| ("127.0.0.1".to_string(), port));
    Arc::new(DirectRoute { dial: Some(dial) })
}

fn dest() -> Dest {
    Dest { id: Some(MACHINE.into()), host: "100.64.0.7".into(), port: 4330 }
}

fn options(timeout_ms: u64) -> CallOptions {
    CallOptions { method: "POST".into(), path: "/api/remote/messages?x=1".into(), token: Some(TOKEN.into()), body: Some(b"{\"a\":1}".to_vec()), content_type: Some("application/json".into()), file_name: Some("shot.png".into()), timeout_ms, keep_alive: true }
}

/// Reads one HTTP request head (after `skip` bytes), answers `answer`, and hands back what came.
async fn serve_once(listener: TcpListener, skip: usize, answer: &'static [u8]) -> (Vec<u8>, String) {
    let (mut socket, _) = listener.accept().await.unwrap();
    let mut prefix = vec![0; skip];
    socket.read_exact(&mut prefix).await.unwrap();
    let mut head = vec![];
    while !head.ends_with(b"\r\n\r\n") {
        let mut byte = [0; 1];
        socket.read_exact(&mut byte).await.unwrap();
        head.push(byte[0]);
    }
    let text = String::from_utf8(head).unwrap();
    let length: usize = text.lines().find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length: ").map(|v| v.trim().parse().unwrap())).unwrap_or(0);
    let mut body = vec![0; length];
    socket.read_exact(&mut body).await.unwrap();
    socket.write_all(answer).await.unwrap();
    (prefix, format!("{text}{}", String::from_utf8(body).unwrap()))
}

#[tokio::test]
async fn a_call_opens_with_the_relay_secret_and_carries_the_machines_host_and_token() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(serve_once(listener, 32, b"HTTP/1.1 201 Created\r\nContent-Type: application/json\r\nContent-Length: 11\r\n\r\n{\"id\":\"m1\"}"));
    let caller = HttpCaller { route: Arc::new(Relay(port)) };
    let answer = caller.call(dest(), options(5000)).await.unwrap();
    let (prefix, request) = server.await.unwrap();
    assert_eq!(prefix, vec![7; 32], "the secret before any HTTP byte");
    let lower = request.to_ascii_lowercase();
    assert!(request.starts_with("POST /api/remote/messages?x=1 HTTP/1.1\r\n"), "{request}");
    assert!(lower.contains("host: 100.64.0.7:4330\r\n"), "the machine's own Host, not the relay's: {request}");
    assert!(request.contains(&format!("Bearer {TOKEN}")), "{request}");
    assert!(lower.contains("content-type: application/json\r\n") && lower.contains("x-file-name: shot.png\r\n"), "{request}");
    assert!(request.ends_with("{\"a\":1}"), "{request}");
    assert_eq!(answer.status, 201);
    assert_eq!(answer.header("content-type"), Some("application/json"));
    assert_eq!(answer.body, b"{\"id\":\"m1\"}");
}

#[tokio::test]
async fn failures_keep_nodes_codes() {
    // Nothing listens there any more.
    let closed = TcpListener::bind("127.0.0.1:0").await.unwrap().local_addr().unwrap().port();
    let refused = HttpCaller { route: dial(closed) }.call(dest(), options(5000)).await.unwrap_err();
    assert_eq!(refused.code, "ECONNREFUSED");

    // It accepts and never answers.
    let silent = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = silent.local_addr().unwrap().port();
    let _hold = tokio::spawn(async move {
        let (_socket, _) = silent.accept().await.unwrap();
        tokio::time::sleep(Duration::from_secs(5)).await;
    });
    let late = HttpCaller { route: dial(port) }.call(dest(), options(100)).await.unwrap_err();
    assert_eq!(late, ConnectError::new("ETIMEDOUT", "No answer in time."));

    // An answer over 32 MB.
    let big = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = big.local_addr().unwrap().port();
    tokio::spawn(async move {
        let (mut socket, _) = big.accept().await.unwrap();
        let mut buf = vec![0; 4096];
        let _ = socket.read(&mut buf).await;
        let size = MAX_RESPONSE + 1;
        let _ = socket.write_all(format!("HTTP/1.1 200 OK\r\nContent-Length: {size}\r\n\r\n").as_bytes()).await;
        let chunk = vec![b'x'; 1024 * 1024];
        for _ in 0..33 {
            if socket.write_all(&chunk).await.is_err() {
                break;
            }
        }
    });
    let too_big = HttpCaller { route: dial(port) }.call(dest(), options(10_000)).await.unwrap_err();
    assert_eq!(too_big, ConnectError::new("ETOOBIG", "The answer was too large."));
}

// ---- a Machines over the real wire ----------------------------------------------------------------

struct NoLocal;

impl LocalView for NoLocal {
    fn snapshot(&self) -> BoxFuture<'_, Option<Value>> {
        Box::pin(async { Some(json!({ "agents": [], "projects": [], "approvals": [], "messages": [], "conversations": [] })) })
    }
    fn terminals(&self) -> BoxFuture<'_, Option<Vec<Value>>> {
        Box::pin(async { Some(vec![]) })
    }
    fn busy(&self, _ids: Vec<String>) -> BoxFuture<'_, Option<Map<String, Value>>> {
        Box::pin(async { Some(Map::new()) })
    }
}

/// Answers every call with the hello.
struct Hello;

impl Caller for Hello {
    fn call(&self, _dest: Dest, _o: CallOptions) -> BoxFuture<'static, Result<CallResult, ConnectError>> {
        let body = json!({ "machine": "mini.local", "capabilities": ["browser"], "instanceId": "inst_0123456789abcdef", "apiVersion": 1, "server": null });
        Box::pin(async move { Ok(CallResult { status: 200, headers: vec![("content-type".into(), "application/json".into())], body: body.to_string().into_bytes() }) })
    }
}

fn machines(port: u16, dir: &std::path::Path, events: Arc<Mutex<Vec<Value>>>) -> Arc<Machines> {
    let record = json!({ "version": 1, "machines": [{ "id": MACHINE, "name": "Mac mini", "host": "100.64.0.7", "port": 4330, "deviceId": "dev_0123456789abcdef", "addedAt": 1000, "seal": "none", "token": TOKEN }] });
    std::fs::write(dir.join("machines.json"), record.to_string()).unwrap();
    let mut store = MachineStore::new(dir, Box::new(PlainSealer), Box::new(|| 0.0));
    store.load();
    let timings = Timings { feed_silence_ms: 2000, ..Timings::default() };
    Machines::new(Deps {
        store,
        hub: Arc::new(move |e| events.lock().unwrap().push(e)),
        local: Arc::new(NoLocal),
        local_network: None,
        route: dial(port),
        caller: Arc::new(Hello),
        feeds: Arc::new(WsFeeds::new(timings.clone())),
        timings,
        device_name: Arc::new(|| "Laptop".into()),
        now: Arc::new(|| 5000.0),
        ids: Box::new(|n| vec![1; n]),
        nonces: Box::new(|n| vec![2; n]),
    })
}

/// A fake machine's WebSocket side: checks the upgrade (or refuses it with `status`), then `then`.
async fn machine_socket(listener: TcpListener, path: &'static str, status: Option<u16>) -> Option<WebSocketStream<TcpStream>> {
    let (socket, _) = listener.accept().await.unwrap();
    let check = move |req: &WsRequest, mut res: WsResponse| {
        assert_eq!(req.uri().path(), path);
        assert_eq!(req.headers()["host"], "100.64.0.7:4330", "the machine's own Host");
        assert_eq!(req.headers()["authorization"], format!("Bearer {TOKEN}").as_str());
        assert_eq!(req.headers()["sec-websocket-protocol"], "podcode.v1");
        if let Some(status) = status {
            let mut refusal = tokio_tungstenite::tungstenite::handshake::server::ErrorResponse::new(None);
            *refusal.status_mut() = http::StatusCode::from_u16(status).unwrap();
            return Err(refusal);
        }
        res.headers_mut().insert("sec-websocket-protocol", http::HeaderValue::from_static("podcode.v1"));
        Ok(res)
    };
    tokio_tungstenite::accept_hdr_async(socket, check).await.ok()
}

async fn until(what: &str, mut ok: impl FnMut() -> bool) {
    for _ in 0..200 {
        if ok() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("timed out waiting for {what}");
}

#[tokio::test]
async fn the_feed_connects_the_machine_and_its_close_backs_off() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let dir = tempfile::tempdir().unwrap();
    let events = Arc::new(Mutex::new(vec![]));
    let m = machines(port, dir.path(), events.clone());
    let server = tokio::spawn(async move {
        let mut ws = machine_socket(listener, "/ws", None).await.unwrap();
        ws.send(Message::text(json!({ "type": "snapshot", "data": { "agents": [{ "id": "a1", "name": "Mini Ada" }] } }).to_string())).await.unwrap();
        ws.send(Message::Ping(vec![1].into())).await.unwrap();
        tokio::time::sleep(Duration::from_millis(100)).await;
        ws.close(None).await.unwrap();
    });
    m.start();
    until("connected", || m.get(MACHINE).unwrap().state() == "connected").await;
    assert_eq!(m.paired()["agents"][0]["id"], format!("{MACHINE}--a1"));
    server.await.unwrap();
    // Up less than 10 s: backed off, not retried at once.
    until("unreachable", || m.get(MACHINE).unwrap().state() == "unreachable").await;
    assert_eq!(m.get(MACHINE).unwrap().view()["message"], "Mac mini cannot be reached right now.");
    m.close();
}

#[tokio::test]
async fn a_feed_refused_with_401_revokes() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let dir = tempfile::tempdir().unwrap();
    let m = machines(port, dir.path(), Arc::default());
    let server = tokio::spawn(machine_socket(listener, "/ws", Some(401)));
    m.start();
    until("revoked", || m.get(MACHINE).unwrap().state() == "revoked").await;
    let _ = server.await;
    m.close();
}

/// A page's socket (the server side handed to the relay) and the page itself.
fn page_pair() -> (WebSocketStream<tokio::io::DuplexStream>, impl std::future::Future<Output = WebSocketStream<tokio::io::DuplexStream>>) {
    let (ours, theirs) = tokio::io::duplex(1 << 20);
    let page = WebSocketStream::from_raw_socket(theirs, Role::Client, None);
    (futures_util::FutureExt::now_or_never(WebSocketStream::from_raw_socket(ours, Role::Server, None)).unwrap(), page)
}

/// A fake machine's accept: the remote subprotocol echoed, as its listener does.
async fn accept_ws(socket: TcpStream) -> WebSocketStream<TcpStream> {
    tokio_tungstenite::accept_hdr_async(socket, |_req: &WsRequest, mut res: WsResponse| {
        res.headers_mut().insert("sec-websocket-protocol", http::HeaderValue::from_static("podcode.v1"));
        Ok(res)
    })
    .await
    .unwrap()
}

fn close_of(message: Option<Result<Message, tungstenite::Error>>) -> (u16, String) {
    match message {
        Some(Ok(Message::Close(Some(frame)))) => (u16::from(frame.code), frame.reason.to_string()),
        other => panic!("expected a close, got {other:?}"),
    }
}

#[tokio::test]
async fn relays_hold_early_input_and_map_close_codes() {
    // One listener plays the machine: its first socket is the feed, the next a terminal or a tab.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let dir = tempfile::tempdir().unwrap();
    let m = machines(port, dir.path(), Arc::default());
    let listener = Arc::new(listener);
    let feed_listener = listener.clone();
    tokio::spawn(async move {
        let (socket, _) = feed_listener.accept().await.unwrap();
        let mut ws = accept_ws(socket).await;
        ws.send(Message::text(json!({ "type": "snapshot", "data": {} }).to_string())).await.unwrap();
        tokio::time::sleep(Duration::from_secs(10)).await;
    });
    m.start();
    until("connected", || m.get(MACHINE).unwrap().state() == "connected").await;

    // A terminal: keystrokes sent before it opens arrive first, in order; output comes back; its close is passed on.
    let (relay_side, page_side) = page_pair();
    let relay = tokio::spawn(attach_terminal(m.clone(), format!("{MACHINE}--t 1"), relay_side));
    let mut page = page_side.await;
    page.send(Message::binary(b"ls\r".to_vec())).await.unwrap();
    let accept = listener.clone();
    let mut machine = {
        let (socket, _) = accept.accept().await.unwrap();
        tokio_tungstenite::accept_hdr_async(socket, |req: &WsRequest, mut res: WsResponse| {
            assert_eq!(req.uri().path(), "/ws/terminal/t%201");
            assert_eq!(req.headers()["host"], "100.64.0.7:4330");
            res.headers_mut().insert("sec-websocket-protocol", http::HeaderValue::from_static("podcode.v1"));
            Ok(res)
        })
        .await
        .unwrap()
    };
    assert_eq!(machine.next().await.unwrap().unwrap(), Message::binary(b"ls\r".to_vec()));
    machine.send(Message::binary(b"file\r\n".to_vec())).await.unwrap();
    assert_eq!(page.next().await.unwrap().unwrap(), Message::binary(b"file\r\n".to_vec()));
    machine.send(Message::Close(Some(CloseFrame { code: CloseCode::from(4000), reason: "bye".into() }))).await.unwrap();
    assert_eq!(close_of(page.next().await), (4000, "bye".into()));
    relay.await.unwrap();

    // A browser tab its machine refuses (403): 4403 with its reason.
    let (relay_side, page_side) = page_pair();
    let relay = tokio::spawn(attach_browser(m.clone(), format!("{MACHINE}--tab1"), relay_side));
    let mut page = page_side.await;
    let (socket, _) = listener.accept().await.unwrap();
    let refusal = tokio_tungstenite::accept_hdr_async(socket, |_req: &WsRequest, _res: WsResponse| {
        let mut refusal = tokio_tungstenite::tungstenite::handshake::server::ErrorResponse::new(None);
        *refusal.status_mut() = http::StatusCode::FORBIDDEN;
        Err(refusal)
    });
    let _ = refusal.await;
    assert_eq!(close_of(page.next().await), (4403, "That tab does not show on other machines.".into()));
    relay.await.unwrap();

    // An unknown machine: 4404 at once.
    let (relay_side, page_side) = page_pair();
    let relay = tokio::spawn(attach_terminal(m.clone(), "mach_ffffffff--t1".into(), relay_side));
    let mut page = page_side.await;
    assert_eq!(close_of(page.next().await), (4404, "That terminal is not reachable.".into()));
    relay.await.unwrap();

    // Removing the machine closes a relay with 4404.
    let (relay_side, page_side) = page_pair();
    let relay = tokio::spawn(attach_terminal(m.clone(), format!("{MACHINE}--t2"), relay_side));
    let mut page = page_side.await;
    let (socket, _) = listener.accept().await.unwrap();
    let _machine = accept_ws(socket).await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    m.remove(MACHINE).await.unwrap();
    assert_eq!(close_of(page.next().await), (4404, "The machine was removed.".into()));
    relay.await.unwrap();
}

/// This machine's own view cannot be read (the server holding it not answering yet).
struct Unreadable;

impl LocalView for Unreadable {
    fn snapshot(&self) -> BoxFuture<'_, Option<Value>> {
        Box::pin(async { None })
    }
    fn terminals(&self) -> BoxFuture<'_, Option<Vec<Value>>> {
        Box::pin(async { None })
    }
    fn busy(&self, _ids: Vec<String>) -> BoxFuture<'_, Option<Map<String, Value>>> {
        Box::pin(async { None })
    }
}

#[tokio::test]
async fn no_snapshot_goes_out_without_this_machines_own_part() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let dir = tempfile::tempdir().unwrap();
    let events = Arc::new(Mutex::new(vec![]));
    let hub_events = events.clone();
    let record = json!({ "version": 1, "machines": [{ "id": MACHINE, "name": "Mac mini", "host": "100.64.0.7", "port": 4330, "deviceId": "dev_0123456789abcdef", "addedAt": 1000, "seal": "none", "token": TOKEN }] });
    std::fs::write(dir.path().join("machines.json"), record.to_string()).unwrap();
    let mut store = MachineStore::new(dir.path(), Box::new(PlainSealer), Box::new(|| 0.0));
    store.load();
    let timings = Timings { feed_silence_ms: 2000, ..Timings::default() };
    let m = Machines::new(Deps {
        store,
        hub: Arc::new(move |e| hub_events.lock().unwrap().push(e)),
        local: Arc::new(Unreadable),
        local_network: None,
        route: dial(port),
        caller: Arc::new(Hello),
        feeds: Arc::new(WsFeeds::new(timings.clone())),
        timings,
        device_name: Arc::new(|| "Laptop".into()),
        now: Arc::new(|| 5000.0),
        ids: Box::new(|n| vec![1; n]),
        nonces: Box::new(|n| vec![2; n]),
    });
    tokio::spawn(async move {
        let mut ws = machine_socket(listener, "/ws", None).await.unwrap();
        ws.send(Message::text(json!({ "type": "snapshot", "data": { "agents": [{ "id": "a1" }] } }).to_string())).await.unwrap();
        ws.send(Message::text(json!({ "type": "terminals", "terminals": [{ "id": "t1" }] }).to_string())).await.unwrap();
        tokio::time::sleep(Duration::from_secs(2)).await;
    });
    m.start();
    until("connected", || m.get(MACHINE).unwrap().state() == "connected").await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    let kinds: Vec<String> = events.lock().unwrap().iter().map(|e| e["type"].as_str().unwrap().to_string()).collect();
    assert!(!kinds.iter().any(|k| k == "snapshot" || k == "terminals"), "{kinds:?}");
    assert!(kinds.iter().any(|k| k == "machines"), "the machines' own events still go out: {kinds:?}");
    m.close();
}
