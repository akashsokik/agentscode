//! The remote family end to end, on a front door with a core: the admin routes on the front door,
//! and the LAN listener (contract loopback) pairing a device and serving its requests and sockets
//! from the core. These pin the trust chain: the peer is the socket's, nothing is served without the
//! user's key, the front door never serves /__remote, and revoking a device ends its connections.
//! Nothing goes to a TypeScript server (ACH-581).

use super::*;
use crate::family::Context;
use podcode_core::remote_local_network::{Options, ProbeOutcome};
use std::sync::Mutex as StdMutex;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

const KEY: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const STANDS_FOR: &str = "100.64.0.7";

/// The front door with the remote family on and a core behind it, its LAN listener standing in for
/// STANDS_FOR on loopback.
struct Door {
    port: u16,
    front: Arc<Front>,
    family: Arc<RemoteFamily>,
    core: Arc<crate::core_runtime::Runtime>,
    _dir: tempfile::TempDir,
}

impl Drop for Door {
    fn drop(&mut self) {
        self.core.shutdown();
    }
}

fn stand_in_check() -> LocalNetworkCheck {
    LocalNetworkCheck::new(Options {
        platform: "darwin".into(),
        release: "25.6.0".into(),
        gateway: Box::new(|| Box::pin(async { Ok(Some("192.168.1.1".to_string())) })),
        connect: Box::new(|_, _, _| Box::pin(async { Ok(ProbeOutcome::Error("EHOSTUNREACH".into())) })),
        now: Box::new(|| 1_800_000_000_000.0),
    })
}

async fn door(key: Option<&str>) -> Door {
    door_with_core_port(key, None).await
}

/// `core_port`: what the core takes for its own door, when a test stands in for it; else the door's.
async fn door_with_core_port(key: Option<&str>, core_port: Option<u16>) -> Door {
    let dir = tempfile::tempdir().unwrap();
    let family = Arc::new(RemoteFamily::new());
    let context = Context::new(dir.path().to_path_buf(), key.map(String::from));
    let core = crate::core_runtime::Runtime::boot(dir.path(), crate::core_runtime::runtime::services()).unwrap();
    context.set_core(core.clone());
    let front = Arc::new(Front { families: vec![family.clone() as Arc<dyn Family>], context });
    let remote = Remote::new(&front, Some(STANDS_FOR.into()), stand_in_check());
    assert!(family.remote.set(remote.clone()).is_ok());
    remote.start();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    core.set_public_port(core_port.unwrap_or(port));
    tokio::spawn(proxy::serve(listener, Some(front.clone())));
    Door { port, front, family, core, _dir: dir }
}

async fn free_port() -> u16 {
    let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    l.local_addr().unwrap().port()
}

/// One request over a fresh connection: (status, headers as text, body).
async fn send(port: u16, method: &str, target: &str, headers: &[(&str, &str)], body: &str) -> (u16, String, String) {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let mut head = format!("{method} {target} HTTP/1.1\r\nConnection: close\r\nContent-Length: {}\r\n", body.len());
    for (k, v) in headers {
        head.push_str(&format!("{k}: {v}\r\n"));
    }
    stream.write_all(format!("{head}\r\n{body}").as_bytes()).await.unwrap();
    let mut raw = Vec::new();
    // A hang is a failure, never a stuck run.
    tokio::time::timeout(Duration::from_secs(10), stream.read_to_end(&mut raw)).await.expect("an answer within 10 s").unwrap();
    let text = String::from_utf8_lossy(&raw).into_owned();
    let (head, body) = text.split_once("\r\n\r\n").unwrap_or((&text, ""));
    let status = head.split(' ').nth(1).and_then(|s| s.parse().ok()).unwrap_or(0);
    // A chunked body: its chunks joined.
    let body = if head.to_ascii_lowercase().contains("transfer-encoding: chunked") { dechunk(body) } else { body.to_string() };
    (status, head.to_string(), body)
}

fn dechunk(mut body: &str) -> String {
    let mut out = String::new();
    while let Some((size, rest)) = body.split_once("\r\n") {
        let n = usize::from_str_radix(size.trim(), 16).unwrap_or(0);
        if n == 0 {
            break;
        }
        out.push_str(&rest[..n]);
        body = &rest[n + 2..];
    }
    out
}

impl Door {
    async fn local(&self, method: &str, target: &str, body: Option<Value>) -> (u16, Value) {
        let host = format!("127.0.0.1:{}", self.port);
        let mut headers = vec![("Host", host.as_str()), ("x-podcode-user", KEY)];
        if body.is_some() {
            headers.push(("Content-Type", "application/json"));
        }
        let (status, _, text) = send(self.port, method, target, &headers, &body.map(|b| b.to_string()).unwrap_or_default()).await;
        (status, serde_json::from_str(&text).unwrap_or(Value::Null))
    }

    /// Turns remote access on at a free port; the LAN port and the Host a device sends.
    async fn turn_on(&self) -> (u16, String) {
        // free_port lets its port go before the listener takes it, so a test running beside this one can
        // get the same port first (the ACH-569 merge gate failed so, with "port-in-use"): another port then.
        let (mut port, mut status, mut state) = (0, 0, Value::Null);
        for _ in 0..10 {
            port = free_port().await;
            (status, state) = self.local("PATCH", "/api/remote", Some(json!({ "enabled": true, "port": port }))).await;
            if state["error"]["code"] != "port-in-use" { break }
        }
        assert_eq!(status, 200, "{state}");
        assert_eq!(state["state"], "listening", "{state}");
        assert_eq!(state["url"], format!("http://{STANDS_FOR}:{port}"));
        (port, format!("{STANDS_FOR}:{port}"))
    }

    /// A device paired over the LAN listener; who answers is the core's own (core_identity):
    /// (token, device id).
    async fn pair(&self, lan: u16, host: &str) -> (String, String) {
        let (status, pairing) = self.local("POST", "/api/remote/pairing", None).await;
        assert_eq!(status, 201, "{pairing}");
        let code = pairing["link"].as_str().unwrap().split('#').nth(1).unwrap().to_string();
        let body = json!({ "code": code, "name": "M3 laptop" }).to_string();
        let (status, _, text) = send(lan, "POST", "/api/remote/pair", &[("Host", host), ("Content-Type", "application/json")], &body).await;
        assert_eq!(status, 201, "{text}");
        let paired: Value = serde_json::from_str(&text).unwrap();
        assert!(paired["machine"].is_string(), "who answers: {paired}");
        (paired["token"].as_str().unwrap().to_string(), paired["device"]["id"].as_str().unwrap().to_string())
    }
}

#[test]
fn the_loopback_bind_exists_only_in_a_contract_run() {
    assert_eq!(contract_loopback(true, Some("100.64.0.7")), Some("100.64.0.7".into()));
    assert_eq!(contract_loopback(true, Some("192.168.1.20")), Some("192.168.1.20".into()));
    assert_eq!(contract_loopback(false, Some("100.64.0.7")), None, "outside a contract run: ignored");
    for refused in ["127.0.0.1", "0.0.0.0", "8.8.8.8", "", "localhost"] {
        assert_eq!(contract_loopback(true, Some(refused)), None, "{refused}");
    }
    assert_eq!(contract_loopback(true, None), None);
}

#[tokio::test(flavor = "multi_thread")]
async fn off_by_default_settings_answer_and_nothing_listens() {
    let d = door(Some(KEY)).await;
    let (status, state) = d.local("GET", "/api/remote", None).await;
    assert_eq!(status, 200);
    assert_eq!(state["enabled"], false);
    assert_eq!(state["state"], "off");
    assert_eq!(state["addresses"][0]["address"], STANDS_FOR, "a contract run's stand-in address");
    assert_eq!(d.local("POST", "/api/remote/pairing", None).await, (409, json!({ "error": "Turn remote access on first." })));
    let (status, network) = d.local("GET", "/api/remote/local-network", None).await;
    assert_eq!((status, network["state"].clone()), (200, json!("blocked")), "the injected probe, never the real network");
}

/// The family switched on (by rust.json, or by core=rust, where every family is the core's) is not
/// remote access turned on: only remote.json's switch opens a port, as TypeScript's RemoteControl
/// decides it. Without it, nothing listens, on any address.
#[tokio::test(flavor = "multi_thread")]
async fn the_family_on_never_opens_a_port_by_itself() {
    let d = door(Some(KEY)).await;
    let remote = d.family.remote.get().expect("booted").clone();
    assert!(remote.inner.lock().unwrap().lan.running.is_none(), "booted with remote access off: nothing bound");
    // A remote.json that names an address and port but is switched off binds nothing either.
    let port = free_port().await;
    let dir = d.front.context.data_dir.clone();
    std::fs::write(dir.join("remote.json"), format!("{{\n  \"enabled\": false,\n  \"address\": \"{STANDS_FOR}\",\n  \"port\": {port}\n}}\n")).unwrap();
    let again = Remote::new(&d.front, Some(STANDS_FOR.into()), stand_in_check());
    again.start();
    assert!(again.inner.lock().unwrap().lan.running.is_none());
    assert!(TcpStream::connect(("127.0.0.1", port)).await.is_err(), "nothing listens");
    // Switched on in remote.json: then, and only then, it listens.
    std::fs::write(dir.join("remote.json"), format!("{{\n  \"enabled\": true,\n  \"address\": \"{STANDS_FOR}\",\n  \"port\": {port}\n}}\n")).unwrap();
    let on = Remote::new(&d.front, Some(STANDS_FOR.into()), stand_in_check());
    on.start();
    assert!(on.inner.lock().unwrap().lan.running.is_some());
    assert!(TcpStream::connect(("127.0.0.1", port)).await.is_ok());
    on.stop();
}

#[tokio::test(flavor = "multi_thread")]
async fn the_front_door_never_serves_the_internal_prefix() {
    let d = door(Some(KEY)).await;
    let host = format!("127.0.0.1:{}", d.port);
    for target in ["/__remote/api/state", "/__remote", "/__REMOTE/identity", "/__remote/revoked/dev_0011223344556677"] {
        let (status, _, body) = send(d.port, "GET", target, &[("Host", &host), ("x-podcode-user", KEY), ("x-podcode-device", "dev_0011223344556677")], "").await;
        assert_eq!(status, 404, "{target}: {body}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_paired_device_is_served_by_the_core_and_only_with_its_token() {
    let d = door(Some(KEY)).await;
    let (lan, host) = d.turn_on().await;
    let (token, _) = d.pair(lan, &host).await;
    let bearer = format!("Bearer {token}");
    // The device names another device and makes up a user key; it says it comes from elsewhere.
    let (status, _, body) = send(lan, "GET", "/api/state?x=1", &[("Host", &host), ("Authorization", &bearer), ("x-podcode-device", "dev_ffffffffffffffff"), ("X-PodCode-User", "made up"), ("Cookie", "podcode_user=stolen"), ("X-Forwarded-For", "1.2.3.4")], "").await;
    assert_eq!(status, 200, "{body}");
    assert!(serde_json::from_str::<Value>(&body).unwrap()["agents"].is_array(), "the core's own state: {body}");
    // The peer is the socket's, never a header's.
    let (_, devices) = d.local("GET", "/api/remote/devices", None).await;
    assert_eq!(devices[0]["lastAddress"], "127.0.0.1");
    // Who answers is named on each hello, from the core.
    for target in ["/api/remote/hello", "/api/remote/hello/", "/api/remote/hello?x=1"] {
        let (status, _, body) = send(lan, "GET", target, &[("Host", &host), ("Authorization", &bearer)], "").await;
        assert_eq!(status, 200, "{body}");
        assert!(serde_json::from_str::<Value>(&body).unwrap()["machine"].is_string(), "{target}: {body}");
    }
    // Not a remote route: answered at the edge.
    let (status, _, _) = send(lan, "GET", "/api/settings", &[("Host", &host), ("Authorization", &bearer)], "").await;
    assert_eq!(status, 404);
    // No token: 401 at the edge.
    let (status, head, _) = send(lan, "GET", "/api/state", &[("Host", &host)], "").await;
    assert_eq!(status, 401);
    assert!(head.to_ascii_lowercase().contains("www-authenticate: bearer realm=\"podcode\""));
}

#[tokio::test(flavor = "multi_thread")]
async fn without_the_users_key_nothing_is_served() {
    let d = door(Some(KEY)).await;
    let (lan, host) = d.turn_on().await;
    let (token, _) = d.pair(lan, &host).await;
    d.front.context.set_user_key(None);
    let (status, _, body) = send(lan, "GET", "/api/state", &[("Host", &host), ("Authorization", &format!("Bearer {token}"))], "").await;
    assert_eq!(status, 503, "{body}");
}

/// ACH-484: the core holds everything a paired device had (its requests, sockets, terminals, tabs
/// and mail), so revoking it ends that in the core: its open socket ends at once, and its token
/// opens nothing.
#[tokio::test(flavor = "multi_thread")]
async fn a_devices_socket_opens_with_its_token_as_a_protocol_and_revoking_ends_it() {
    let d = door(Some(KEY)).await;
    let (lan, host) = d.turn_on().await;
    let (token, device) = d.pair(lan, &host).await;
    let mut socket = TcpStream::connect(("127.0.0.1", lan)).await.unwrap();
    let request = format!("GET /ws HTTP/1.1\r\nHost: {host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Protocol: podcode.v1, podcode.token.{token}\r\nx-podcode-device: dev_ffffffffffffffff\r\n\r\n");
    socket.write_all(request.as_bytes()).await.unwrap();
    let mut buf = vec![0u8; 64 * 1024];
    let n = tokio::time::timeout(Duration::from_secs(10), socket.read(&mut buf)).await.expect("an answer within 10 s").unwrap();
    let answer = String::from_utf8_lossy(&buf[..n]).into_owned();
    assert!(answer.starts_with("HTTP/1.1 101"), "{answer}");
    assert!(!answer.contains(token.split('.').nth(1).unwrap()), "the token offered as a protocol is not echoed");
    // Revoked from Settings: the socket ends here.
    let (status, _) = d.local("DELETE", &format!("/api/remote/devices/{device}"), None).await;
    assert_eq!(status, 204);
    let ended = tokio::time::timeout(Duration::from_secs(5), async {
        // The greeting's frames may still be unread; then the end.
        loop {
            match socket.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(_) => continue,
            }
        }
    })
    .await;
    assert!(ended.is_ok(), "the socket ends at once");
    // And the token no longer opens anything.
    let (status, _, _) = send(lan, "GET", "/api/state", &[("Host", &host), ("Authorization", &format!("Bearer {token}"))], "").await;
    assert_eq!(status, 401);
}

/// A device's feed joins the core hub before its 101, as remoteServer.ts adds the client in the tick
/// it answers (ACH-489): while the join waits (here on the Store) the handshake waits too, and an
/// event sent the moment the feed opens comes after the greeting, never lost.
#[tokio::test(flavor = "multi_thread")]
async fn a_devices_feed_is_in_the_hub_before_it_opens() {
    use futures_util::StreamExt;
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    let d = door(Some(KEY)).await;
    let core = d.core.clone();
    let (lan, host) = d.turn_on().await;
    let (token, _) = d.pair(lan, &host).await;
    let mut request = format!("ws://{host}/ws").into_client_request().unwrap();
    request.headers_mut().insert("authorization", format!("Bearer {token}").parse().unwrap());
    let store = core.store.lock().await;
    let stream = TcpStream::connect(("127.0.0.1", lan)).await.unwrap();
    let connect = tokio::spawn(tokio_tungstenite::client_async(request, stream));
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(!connect.is_finished(), "no 101 while the feed cannot join yet");
    assert_eq!(core.hub.clients(), 0);
    drop(store);
    let (mut feed, _) = tokio::time::timeout(Duration::from_secs(10), connect).await.expect("the handshake in time").unwrap().unwrap();
    assert_eq!(core.hub.clients(), 1, "joined by the time its feed is open");
    let event = podcode_core::core_routes::events::ServerEvent::parse(json!({ "type": "agentRemoved", "id": "a1" })).unwrap();
    core.hub.broadcast(&event, None, podcode_core::core_routes::events::Audience::All);
    for kind in ["snapshot", "terminals", "browserTabs", "agentRemoved"] {
        let frame = tokio::time::timeout(Duration::from_secs(10), feed.next()).await.expect("a frame in time").unwrap().unwrap();
        let frame: Value = serde_json::from_str(frame.into_text().unwrap().as_str()).unwrap();
        assert_eq!(frame["type"], kind, "the greeting, then the event sent as the feed opened");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn revoking_ends_the_devices_open_connection_too() {
    let d = door(Some(KEY)).await;
    let (lan, host) = d.turn_on().await;
    let (token, device) = d.pair(lan, &host).await;
    // A kept-alive connection that carried the device's request.
    let mut conn = TcpStream::connect(("127.0.0.1", lan)).await.unwrap();
    conn.write_all(format!("GET /api/state HTTP/1.1\r\nHost: {host}\r\nAuthorization: Bearer {token}\r\n\r\n").as_bytes()).await.unwrap();
    let mut buf = vec![0u8; 64 * 1024];
    let n = tokio::time::timeout(Duration::from_secs(10), conn.read(&mut buf)).await.expect("an answer within 10 s").unwrap();
    assert!(String::from_utf8_lossy(&buf[..n]).starts_with("HTTP/1.1 200"));
    assert_eq!(d.local("DELETE", &format!("/api/remote/devices/{device}"), None).await.0, 204);
    let ended = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            match conn.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(_) => continue,
            }
        }
    })
    .await;
    assert!(ended.is_ok(), "the connection ends at once");
}

#[tokio::test(flavor = "multi_thread")]
async fn turning_it_off_closes_the_listener() {
    let d = door(Some(KEY)).await;
    let (lan, _) = d.turn_on().await;
    assert!(TcpStream::connect(("127.0.0.1", lan)).await.is_ok());
    let (status, state) = d.local("PATCH", "/api/remote", Some(json!({ "enabled": false }))).await;
    assert_eq!((status, state["state"].clone()), (200, json!("off")));
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(TcpStream::connect(("127.0.0.1", lan)).await.is_err(), "nothing listens");
    d.family.stop();
}

/// What reached the recording door: method, target and headers (lower-case names).
type Reached = Vec<(String, String, Vec<(String, String)>)>;

/// A door that records each request and answers 204, standing in for the core's own port.
async fn recording_door(seen: Arc<StdMutex<Reached>>) -> u16 {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else { continue };
            let seen = seen.clone();
            tokio::spawn(async move {
                let service = service_fn(move |req: Request<Incoming>| {
                    let seen = seen.clone();
                    async move {
                        let headers = req.headers().iter().map(|(k, v)| (k.as_str().to_string(), v.to_str().unwrap_or("").to_string())).collect();
                        seen.lock().unwrap().push((req.method().to_string(), req.uri().to_string(), headers));
                        Ok::<_, std::convert::Infallible>(empty(StatusCode::NO_CONTENT))
                    }
                });
                let _ = http1::Builder::new().serve_connection(TokioIo::new(stream), service).await;
            });
        }
    });
    port
}

/// ACH-569: the terminals devices opened end with the listener, as their sockets do (remoteServer.ts
/// closeAll). Each is ended as its own device would end it, once, and the registry is empty after.
#[tokio::test(flavor = "multi_thread")]
async fn turning_it_off_ends_every_terminal_a_device_opened() {
    // The core's own door is a recording stand-in here: what the core is asked shows in `seen`.
    let seen: Arc<StdMutex<Reached>> = Arc::default();
    let d = door_with_core_port(Some(KEY), Some(recording_door(seen.clone()).await)).await;
    d.turn_on().await;
    let remote = d.family.remote.get().unwrap();
    for (device, terminal) in [("dev_a", "t1"), ("dev_a", "t2"), ("dev_b", "t3")] { remote.devices.note_terminal(device, terminal); }
    let (status, state) = d.local("PATCH", "/api/remote", Some(json!({ "enabled": false }))).await;
    assert_eq!((status, state["state"].clone()), (200, json!("off")));
    // Ended by the time "off" is answered, as TypeScript's closeAll ended them before it answered.
    let header_of = |headers: &[(String, String)], name: &str| headers.iter().filter(|(k, _)| k == name).map(|(_, v)| v.clone()).collect::<Vec<_>>().join(",");
    let mut asked: Vec<(String, String, String)> = seen.lock().unwrap().iter().filter(|(_, target, _)| target.starts_with("/api/terminals/")).map(|(method, target, headers)| (method.clone(), target.clone(), header_of(headers, "x-podcode-device"))).collect();
    asked.sort();
    assert_eq!(asked, [("DELETE", "/api/terminals/t1", "dev_a"), ("DELETE", "/api/terminals/t2", "dev_a"), ("DELETE", "/api/terminals/t3", "dev_b")].map(|(m, t, d)| (m.to_string(), t.to_string(), d.to_string())));
    assert!(remote.devices.listener_closed().is_empty(), "nothing is kept for a listener that is gone");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_foreign_origin_write_changes_nothing() {
    let d = door(Some(KEY)).await;
    let host = format!("127.0.0.1:{}", d.port);
    let (status, _, body) = send(d.port, "PATCH", "/api/remote", &[("Host", &host), ("x-podcode-user", KEY), ("Origin", "http://evil.example"), ("Content-Type", "application/json")], r#"{"enabled":true}"#).await;
    assert!(status >= 400, "refused: {status} {body}");
    let (_, state) = d.local("GET", "/api/remote", None).await;
    assert_eq!(state["enabled"], false, "nothing changed here");
}
