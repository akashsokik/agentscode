//! The core runtime's tests (ACH-339): the lock both ways, every recorded home loaded and saved back
//! byte for byte, and the front door under core=rust: a /ws client gets hub events, a core route
//! that no slice ported answers 503 without reaching TypeScript, and the rest still goes there.

use super::*;
use crate::core_runtime::router::{not_ported, CoreRequest, Handler};
use crate::events::NoHooks;
use crate::proxy::Front;
#[cfg(unix)]
use crate::switches::Lock;
use crate::switches::Switches;
use futures_util::StreamExt;
use hyper::Method;
use podcode_core::core_routes::events::{Audience, ServerEvent};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicUsize, Ordering};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

fn temp(name: &str) -> PathBuf {
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    let dir = std::env::temp_dir().join(format!("podcode-core-runtime-{name}-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn copy_dir(src: &Path, dst: &Path) {
    std::fs::create_dir_all(dst).unwrap();
    for entry in std::fs::read_dir(src).unwrap() {
        let entry = entry.unwrap();
        let to = dst.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() { copy_dir(&entry.path(), &to) } else { std::fs::copy(entry.path(), to).unwrap(); }
    }
}

// ---- the lock -------------------------------------------------------------------------------------

#[test]
fn the_lock_names_the_core_only_under_core_rust() {
    // The core is Rust's by default (ACH-350): the TypeScript core, as rust.json's rollback sets it.
    let mut switches = Switches { core: "ts".into(), ..Switches::default() };
    switches.families.insert("files".into(), "rust".into());
    assert_eq!(crate::core_runtime::lock_owns(&switches), vec!["files"]);
    switches.core = "rust".into();
    let owns = crate::core_runtime::lock_owns(&switches);
    assert_eq!(owns.last().map(String::as_str), Some("core"));
    let mut families: Vec<String> = crate::family::all().iter().map(|f| f.name().to_string()).collect();
    families.sort();
    families.dedup();
    assert_eq!(owns[..owns.len() - 1], families[..], "under core=rust every family is Rust's (ACH-345)");
}

#[cfg(unix)]
#[test]
fn the_core_does_not_start_while_another_live_process_holds_the_lock() {
    let dir = temp("lock-held");
    // Another process (alive), holding the data dir as the core.
    let mut other = std::process::Command::new("sleep").arg("30").spawn().unwrap();
    std::fs::write(dir.join(crate::switches::LOCK_FILE), json!({ "pid": other.id(), "startedAt": 1, "owns": ["core"] }).to_string()).unwrap();
    let err = Lock::acquire(&dir, &["core".into()]).unwrap_err();
    assert!(err.contains(&format!("pid {}", other.id())), "{err}");
    other.kill().unwrap();
    other.wait().unwrap();
    // Once it is gone, its lock is taken over, and this one names the core.
    let lock = Lock::acquire(&dir, &["core".into()]).unwrap();
    let held: Value = serde_json::from_str(&std::fs::read_to_string(dir.join(crate::switches::LOCK_FILE)).unwrap()).unwrap();
    assert_eq!(held["pid"], json!(std::process::id()));
    assert_eq!(held["owns"], json!(["core"]));
    drop(lock);
    assert!(!dir.join(crate::switches::LOCK_FILE).exists(), "the lock goes with the core");
    std::fs::remove_dir_all(&dir).unwrap();
}

// ---- the recorded homes ---------------------------------------------------------------------------

#[test]
fn every_recorded_home_loads_and_saves_back_byte_for_byte() {
    let homes = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/contract/homes");
    let golden: Value = serde_json::from_str(&std::fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/core-homes/saved.json")).expect("the core-homes golden (tests/coreHomesGolden.test.ts writes it)")).unwrap();
    let eras = golden.as_object().unwrap();
    assert!(eras.len() >= 4, "every era");
    // shared/avatar.ts LEGACY_SHAPES, written out here so the check does not lean on the port.
    let legacy = [("circle", "disc"), ("squircle", "tile"), ("triangle", "dome"), ("pebble", "bean"), ("capsule", "arch"), ("blob", "cloud"), ("diamond", "almond")];
    for (era, want) in eras {
        let want = want.as_str().unwrap();
        let dir = temp("home");
        copy_dir(&homes.join(era), &dir);
        let before = std::fs::read_to_string(dir.join("state.json")).unwrap();
        // The Store alone, as tests/coreHomesGolden.test.ts records TypeScript's: opening writes nothing.
        let mut store = crate::state::store::Store::open(&dir).unwrap();
        assert_eq!(std::fs::read_to_string(dir.join("state.json")).unwrap(), before, "{era}: opening writes nothing");
        assert_eq!(store.snapshot(), want, "{era}: what TypeScript writes back");
        store.flush().unwrap();
        assert_eq!(std::fs::read_to_string(dir.join("state.json")).unwrap(), want, "{era}: saved back");
        drop(store);
        std::fs::remove_dir_all(&dir).unwrap();
        // Booting also runs manager.ts init's homes (ACH-566), looks and project codes (ACH-380):
        // each agent's home is its folder in this data dir, wherever it was recorded; first-set
        // shape names move; a project without a valid code of its own gets one; and nothing else
        // changes. A home that needs none of it is not written at all.
        let dir = temp("home");
        copy_dir(&homes.join(era), &dir);
        let moved = legacy.iter().fold(want.to_string(), |s, (old, new)| s.replace(&format!("\"shape\":\"{old}\""), &format!("\"shape\":\"{new}\"")));
        let _core = Runtime::boot(&dir, vec![]).unwrap();
        let written = std::fs::read_to_string(dir.join("state.json")).unwrap();
        let without_codes = |text: &str| -> (Value, Vec<String>) {
            let mut state: Value = serde_json::from_str(text).unwrap();
            let codes = state["projects"].as_array_mut().unwrap().iter_mut().map(|p| p.as_object_mut().unwrap().remove("code").and_then(|c| c.as_str().map(String::from)).unwrap_or_default()).collect();
            (state, codes)
        };
        let valid = |c: &str| podcode_core::refs::is_code(c) && c != "ALL";
        let own = |codes: &[String]| codes.iter().all(|c| valid(c)) && codes.iter().collect::<std::collections::HashSet<_>>().len() == codes.len();
        let (mut expected, had) = without_codes(&moved);
        for agent in expected["agents"].as_array_mut().into_iter().flatten() {
            let id = agent["id"].as_str().unwrap().to_string();
            agent["home"] = json!(dir.join("agents").join(id));
        }
        if written == before {
            assert!(moved == want && own(&had), "{era}: not written, yet a look or a code needed changing");
        } else {
            let (have, codes) = without_codes(&written);
            assert_eq!(have, expected, "{era}: booting moves only looks and project codes");
            assert!(own(&codes), "{era}: every project has a code of its own: {codes:?}");
            for (old, new) in had.iter().zip(&codes) {
                if valid(old) { assert_eq!(old, new, "{era}: a valid code is kept"); }
            }
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }
    // The newest era is already in today's form: loaded and saved back, it is the file itself.
    let newest = eras.keys().max().unwrap();
    assert_eq!(eras[newest].as_str().unwrap(), std::fs::read_to_string(homes.join(newest).join("state.json")).unwrap());
}

// ---- the front door under core=rust ---------------------------------------------------------------

/// A stand-in TypeScript server: answers a /ws handshake with 101 (its accept value computed from
/// the key, as ws does), and anything else with 200 "ts <path>"; counts what reached it.
async fn fake_typescript(hits: Arc<AtomicUsize>) -> u16 {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else { break };
            let hits = hits.clone();
            tokio::spawn(async move {
                let mut buf = vec![0u8; 8192];
                let mut read = 0;
                while !buf[..read].windows(4).any(|w| w == b"\r\n\r\n") {
                    let Ok(n) = socket.read(&mut buf[read..]).await else { return };
                    if n == 0 { return; }
                    read += n;
                }
                hits.fetch_add(1, Ordering::SeqCst);
                let head = String::from_utf8_lossy(&buf[..read]).to_string();
                let path = head.split_whitespace().nth(1).unwrap_or("").to_string();
                let key = head.lines().find_map(|l| l.strip_prefix("sec-websocket-key: ").or_else(|| l.strip_prefix("Sec-WebSocket-Key: "))).map(str::trim);
                if let Some(key) = key {
                    use sha1::Digest;
                    let accept = data_encoding::BASE64.encode(&sha1::Sha1::digest(format!("{key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11").as_bytes()));
                    let _ = socket.write_all(format!("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n").as_bytes()).await;
                    // TypeScript's side of the socket: its own (stale) snapshot, which must never reach the page.
                    let _ = socket.write_all(&[0x81, 0x05, b's', b't', b'a', b'l', b'e']).await;
                    tokio::time::sleep(std::time::Duration::from_secs(5)).await;
                } else {
                    let body = format!("ts {path}");
                    let _ = socket.write_all(format!("HTTP/1.1 200 OK\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len()).as_bytes()).await;
                }
            });
        }
    });
    port
}

const KEY: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

struct Door {
    port: u16,
    core: Arc<Runtime>,
    typescript: Arc<AtomicUsize>,
    dir: PathBuf,
}

async fn door(services: Vec<Arc<dyn Service>>) -> Door { door_with(services, Vec::new()).await }

/// The front door under core=rust with these families switched on in rust.json.
async fn door_with(services: Vec<Arc<dyn Service>>, families: Vec<Arc<dyn crate::family::Family>>) -> Door {
    door_at(temp("door"), services, families).await
}

/// The same, on a home already written in `dir` (state.json seeded before the core boots).
async fn door_at(dir: PathBuf, services: Vec<Arc<dyn Service>>, families: Vec<Arc<dyn crate::family::Family>>) -> Door {
    let typescript = Arc::new(AtomicUsize::new(0));
    let upstream = fake_typescript(typescript.clone()).await;
    let core = Runtime::boot(&dir, services).unwrap();
    let mut context = crate::family::Context::new(dir.clone(), upstream, Some(KEY.into()));
    // No built web app, whatever the environment says: a shell started by the installed app carries
    // its PODCODE_ASSET_ROOTS, and these tests expect the core's answers without one (ACH-563).
    context.assets = None;
    context.set_core(core.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(crate::proxy::serve(listener, Some(Arc::new(Front { upstream, hooks: Arc::new(NoHooks), families, context }))));
    Door { port, core, typescript, dir }
}

/// One request; (status, the core marker if any, body).
async fn send(port: u16, method: &str, path: &str, headers: &[(&str, String)]) -> (u16, Option<String>, String) {
    let mut socket = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let mut head = format!("{method} {path} HTTP/1.1\r\nConnection: close\r\nContent-Length: 0\r\n");
    if !headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("host")) { head.push_str(&format!("Host: 127.0.0.1:{port}\r\n")); }
    for (k, v) in headers { head.push_str(&format!("{k}: {v}\r\n")); }
    head.push_str("\r\n");
    socket.write_all(head.as_bytes()).await.unwrap();
    let mut text = String::new();
    tokio::time::timeout(std::time::Duration::from_secs(10), socket.read_to_string(&mut text)).await.expect("an answer in time").unwrap();
    let (head, body) = text.split_once("\r\n\r\n").unwrap_or((&text, ""));
    let status = head.split_whitespace().nth(1).unwrap().parse().unwrap();
    let marker = head.lines().find_map(|l| l.to_ascii_lowercase().strip_prefix("x-podcode-core: ").map(String::from));
    (status, marker, body.to_string())
}

fn key() -> (&'static str, String) { ("x-podcode-user", KEY.to_string()) }

/// ACH-538: write well past the 4 MiB limit before reading the answer. Dropping the remaining
/// request body used to reset a client still writing to either attachment route.
#[tokio::test]
async fn oversized_attachments_return_413_while_the_client_finishes_writing() {
    let door = door(vec![Arc::new(crate::core_runtime::dreams::DreamsService::default())]).await;
    let port = door.port;
    let chunk = vec![7u8; 64 * 1024];
    let chunks = 12 * 1024 * 1024 / chunk.len();
    let chunk_head = format!("{:x}\r\n", chunk.len());
    for (scope, chunked) in [("agents", false), ("channels", true)] {
        let framing = if chunked { "Transfer-Encoding: chunked".into() } else { format!("Content-Length: {}", chunks * chunk.len()) };
        let mut socket = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let head = format!("POST /api/{scope}/a1/attachments HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: http://127.0.0.1:{port}\r\nx-podcode-user: {KEY}\r\nContent-Type: application/octet-stream\r\n{framing}\r\nConnection: close\r\n\r\n");
        let mut answer = String::new();
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            socket.write_all(head.as_bytes()).await.unwrap();
            for _ in 0..chunks {
                if chunked { socket.write_all(chunk_head.as_bytes()).await.unwrap(); }
                socket.write_all(&chunk).await.expect("upload must finish without a reset");
                if chunked { socket.write_all(b"\r\n").await.unwrap(); }
            }
            if chunked { socket.write_all(b"0\r\n\r\n").await.unwrap(); }
            socket.read_to_string(&mut answer).await.unwrap();
        }).await.expect("the upload and response finish in time");
        let (head, body) = answer.split_once("\r\n\r\n").unwrap();
        assert!(head.starts_with("HTTP/1.1 413 "), "{head}");
        assert_eq!(body, r#"{"error":"That upload is too large."}"#);
    }
    std::fs::remove_dir_all(&door.dir).unwrap();
}

async fn waiting_for(what: &str, mut until: impl FnMut() -> bool) {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    while !until() {
        assert!(std::time::Instant::now() < deadline, "timed out waiting for {what}");
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_ws_client_gets_hub_events_and_never_typescripts_frames() {
    let door = door(vec![]).await;
    let mut request = format!("ws://127.0.0.1:{}/ws", door.port).into_client_request().unwrap();
    request.headers_mut().insert("x-podcode-user", KEY.parse().unwrap());
    let connect = tokio_tungstenite::connect_async(request);
    let (mut client, response) = tokio::time::timeout(std::time::Duration::from_secs(10), connect).await.expect("the handshake in time").unwrap();
    assert_eq!(response.headers().get("x-podcode-core").map(|v| v.to_str().unwrap()), Some("rust"), "the core serves /ws");
    assert_eq!(door.typescript.load(Ordering::SeqCst), 0, "the core checks the handshake itself (ACH-452)");
    waiting_for("the client to join the hub", || door.core.hub.clients() == 1).await;
    // The greeting first, as server/app.ts sends it on connect (ACH-345).
    for kind in ["snapshot", "terminals", "build"] {
        let frame = tokio::time::timeout(std::time::Duration::from_secs(10), client.next()).await.expect("a greeting frame in time").unwrap().unwrap();
        let frame: Value = serde_json::from_str(frame.into_text().unwrap().as_str()).unwrap();
        assert_eq!(frame["type"], kind);
    }
    let event = ServerEvent::parse(json!({ "type": "agentRemoved", "id": "a1" })).unwrap();
    door.core.hub.broadcast(&event, None, Audience::All);
    let frame = tokio::time::timeout(std::time::Duration::from_secs(10), client.next()).await.expect("a frame in time").unwrap().unwrap();
    assert_eq!(frame.into_text().unwrap().as_str(), r#"{"type":"agentRemoved","id":"a1"}"#, "the hub's event, not TypeScript's frame");
    std::fs::remove_dir_all(&door.dir).unwrap();
}

/// server/app.ts adds a client to the hub in the tick it answers 101, so a window whose socket is
/// open gets every event after (ACH-489). The core joins it before its 101: while the join waits
/// (here on the Store; on a loaded Mac, on the engines' first probes) the handshake waits too,
/// and an event sent the moment the socket opens comes after the greeting, never lost.
#[tokio::test(flavor = "multi_thread")]
async fn a_ws_client_is_in_the_hub_before_its_socket_opens() {
    let door = door(vec![]).await;
    let mut request = format!("ws://127.0.0.1:{}/ws", door.port).into_client_request().unwrap();
    request.headers_mut().insert("x-podcode-user", KEY.parse().unwrap());
    let store = door.core.store.lock().await;
    let connect = tokio::spawn(tokio_tungstenite::connect_async(request));
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    assert!(!connect.is_finished(), "no 101 while the client cannot join yet");
    assert_eq!(door.core.hub.clients(), 0);
    drop(store);
    let (mut client, _) = tokio::time::timeout(std::time::Duration::from_secs(10), connect).await.expect("the handshake in time").unwrap().unwrap();
    assert_eq!(door.core.hub.clients(), 1, "joined by the time its socket is open");
    let event = ServerEvent::parse(json!({ "type": "agentRemoved", "id": "a1" })).unwrap();
    door.core.hub.broadcast(&event, None, Audience::All);
    for kind in ["snapshot", "terminals", "build", "agentRemoved"] {
        let frame = tokio::time::timeout(std::time::Duration::from_secs(10), client.next()).await.expect("a frame in time").unwrap().unwrap();
        let frame: Value = serde_json::from_str(frame.into_text().unwrap().as_str()).unwrap();
        assert_eq!(frame["type"], kind, "the greeting, then the event sent as the socket opened");
    }
    std::fs::remove_dir_all(&door.dir).unwrap();
}

// ---- the app's socket under core=rust (ACH-452) ----------------------------------------------------

/// A request as written; what the door sent back up to the end of its head, or "" when it closed
/// the connection with nothing sent.
async fn answer_head(port: u16, request: String) -> String {
    let mut socket = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    socket.write_all(request.as_bytes()).await.unwrap();
    let mut got = Vec::new();
    let mut buf = [0u8; 4096];
    let reading = async {
        while !got.windows(4).any(|w| w == b"\r\n\r\n") {
            match socket.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(n) => got.extend_from_slice(&buf[..n]),
            }
        }
    };
    tokio::time::timeout(std::time::Duration::from_secs(10), reading).await.expect("an answer or a close in time");
    String::from_utf8_lossy(&got).to_string()
}

/// A /ws upgrade from `host` with these headers.
fn ws_upgrade(host: &str, headers: &[(&str, &str)]) -> String {
    let mut head = format!("GET /ws HTTP/1.1\r\nHost: {host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n");
    for (k, v) in headers { head.push_str(&format!("{k}: {v}\r\n")); }
    head + "\r\n"
}

/// A JSON POST; (status, head, body).
async fn post_json(port: u16, path: &str, content_type: &str, body: &str, headers: &[(&str, String)]) -> (u16, String, String) {
    let mut socket = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let mut head = format!("POST {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\n", body.len());
    for (k, v) in headers { head.push_str(&format!("{k}: {v}\r\n")); }
    socket.write_all(format!("{head}\r\n{body}").as_bytes()).await.unwrap();
    let mut text = String::new();
    tokio::time::timeout(std::time::Duration::from_secs(10), socket.read_to_string(&mut text)).await.expect("an answer in time").unwrap();
    let (head, body) = text.split_once("\r\n\r\n").unwrap_or((&text, ""));
    (head.split_whitespace().nth(1).unwrap().parse().unwrap(), head.to_string(), body.to_string())
}

#[tokio::test(flavor = "multi_thread")]
async fn the_core_issues_a_ws_ticket_and_a_page_opens_the_socket_with_it_once() {
    let door = door(vec![]).await;
    let origin = format!("http://127.0.0.1:{}", door.port);
    let (status, head, body) = post_json(door.port, "/api/auth/socket-ticket", "application/json", r#"{"path":"/ws"}"#, &[key(), ("Origin", origin.clone())]).await;
    assert_eq!(status, 200, "{body}");
    let head = head.to_ascii_lowercase();
    assert!(head.contains("cache-control: no-store") && head.contains("x-podcode-core: rust") && head.contains("content-type: application/json; charset=utf-8"), "{head}");
    let answer: Value = serde_json::from_str(&body).unwrap();
    let ticket = answer["ticket"].as_str().unwrap().to_string();
    assert_eq!(answer.as_object().unwrap().len(), 1, "only the ticket: {body}");
    // The page's socket (web/browserAuth.ts): no key, the ticket as its subprotocol, echoed back.
    let mut request = format!("ws://127.0.0.1:{}/ws", door.port).into_client_request().unwrap();
    request.headers_mut().insert("origin", origin.parse().unwrap());
    request.headers_mut().insert("sec-websocket-protocol", format!("podcode-ticket.{ticket}").parse().unwrap());
    let (mut client, response) = tokio::time::timeout(std::time::Duration::from_secs(10), tokio_tungstenite::connect_async(request)).await.expect("the handshake in time").unwrap();
    assert_eq!(response.headers()["sec-websocket-protocol"], format!("podcode-ticket.{ticket}").as_str());
    let frame = tokio::time::timeout(std::time::Duration::from_secs(10), client.next()).await.expect("the greeting in time").unwrap().unwrap();
    assert_eq!(serde_json::from_str::<Value>(frame.into_text().unwrap().as_str()).unwrap()["type"], "snapshot");
    // Used up: the same ticket again gets nothing, the connection closed.
    let again = ws_upgrade(&format!("127.0.0.1:{}", door.port), &[("Origin", &origin), ("Sec-WebSocket-Protocol", &format!("podcode-ticket.{ticket}"))]);
    assert_eq!(answer_head(door.port, again).await, "", "a ticket opens one socket");
    assert_eq!(door.typescript.load(Ordering::SeqCst), 0, "TypeScript saw none of it");
    std::fs::remove_dir_all(&door.dir).unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_refused_ws_handshake_is_closed_with_nothing_sent() {
    let door = door(vec![]).await;
    let host = format!("127.0.0.1:{}", door.port);
    let origin = format!("http://{host}");
    let protocol = |ticket: String| format!("podcode-ticket.{ticket}");
    let refused = [
        ("no key and no ticket", ws_upgrade(&host, &[])),
        ("the key from another Origin", ws_upgrade(&host, &[("x-podcode-user", KEY), ("Origin", "https://evil.example")])),
        ("the key from another local page", ws_upgrade(&host, &[("x-podcode-user", KEY), ("Origin", "http://127.0.0.1:1")])),
        ("the key with a foreign Host", ws_upgrade("example.com", &[("x-podcode-user", KEY)])),
        // A page on a rebound name with a good ticket: only the Host check stops it.
        ("a ticket with a foreign Host", ws_upgrade(&format!("example.com:{}", door.port), &[("Origin", &origin), ("Sec-WebSocket-Protocol", &protocol(door.core.tickets.issue("/ws", &origin)))])),
        ("the key as a cookie", ws_upgrade(&host, &[("Cookie", &format!("podcode_user={KEY}"))])),
        ("a terminal's ticket", ws_upgrade(&host, &[("Origin", &origin), ("Sec-WebSocket-Protocol", &protocol(door.core.tickets.issue("/ws/terminal/t1", &origin)))])),
        ("another Origin's ticket", ws_upgrade(&host, &[("Origin", &origin), ("Sec-WebSocket-Protocol", &protocol(door.core.tickets.issue("/ws", "http://localhost:1")))])),
        ("a ticket with no Origin", ws_upgrade(&host, &[("Sec-WebSocket-Protocol", &protocol(door.core.tickets.issue("/ws", &origin)))])),
        ("a made-up ticket", ws_upgrade(&host, &[("Origin", &origin), ("Sec-WebSocket-Protocol", &protocol("0".repeat(64)))])),
    ];
    for (what, request) in refused {
        assert_eq!(answer_head(door.port, request).await, "", "{what}");
    }
    assert!(!door.core.window.load(std::sync::atomic::Ordering::Relaxed), "no window signed in");
    assert_eq!(door.typescript.load(Ordering::SeqCst), 0, "TypeScript saw none of it");
    // Another token is a browser session's or nobody's: the core holds the sessions (ACH-454), so a
    // made-up one is refused and a live one opens, and TypeScript is asked about neither.
    assert_eq!(answer_head(door.port, ws_upgrade(&host, &[("x-podcode-user", &"f".repeat(64))])).await, "", "not a session");
    let token = door.core.sessions.new_browser_session();
    let session = answer_head(door.port, ws_upgrade(&host, &[("x-podcode-user", &token)])).await;
    assert!(session.starts_with("HTTP/1.1 101"), "{session}");
    assert_eq!(door.typescript.load(Ordering::SeqCst), 0, "the core checked the session itself");
    std::fs::remove_dir_all(&door.dir).unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_ticket_signs_the_window_in_and_the_key_leaves_it_unused() {
    let door = door(vec![]).await;
    let host = format!("127.0.0.1:{}", door.port);
    let origin = format!("http://{host}");
    let ticket = door.core.tickets.issue("/ws", &origin);
    let offered = format!("podcode-ticket.{ticket}");
    // The key lets this one in: the ticket is not what decided, so it stays usable.
    let with_key = answer_head(door.port, ws_upgrade(&host, &[("x-podcode-user", KEY), ("Origin", &origin), ("Sec-WebSocket-Protocol", &offered)])).await;
    assert!(with_key.starts_with("HTTP/1.1 101"), "{with_key}");
    assert!(with_key.to_ascii_lowercase().contains(&format!("sec-websocket-protocol: {offered}")), "{with_key}");
    door.core.window.store(false, std::sync::atomic::Ordering::Relaxed);
    let with_ticket = answer_head(door.port, ws_upgrade(&host, &[("Origin", &origin), ("Sec-WebSocket-Protocol", &offered)])).await;
    assert!(with_ticket.starts_with("HTTP/1.1 101"), "{with_ticket}");
    assert!(door.core.window.load(std::sync::atomic::Ordering::Relaxed), "the ticket signed the window in (windowSignedIn)");
    // ws's own checks after the guard's: a bad version is its 400, not a closed connection.
    let bad = answer_head(door.port, ws_upgrade(&host, &[("x-podcode-user", KEY)]).replace("Sec-WebSocket-Version: 13", "Sec-WebSocket-Version: 12")).await;
    assert!(bad.starts_with("HTTP/1.1 400") && bad.contains("13, 8"), "{bad}");
    std::fs::remove_dir_all(&door.dir).unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_ticket_request_is_checked_here_and_every_sockets_is_the_cores() {
    let door = door(vec![]).await;
    let origin = format!("http://127.0.0.1:{}", door.port);
    let invalid = r#"{"error":"Invalid socket ticket request."}"#;
    fn with(extra: &[(&'static str, String)]) -> Vec<(&'static str, String)> { let mut h = vec![key()]; h.extend(extra.iter().cloned()); h }
    let o = ("Origin", origin.clone());
    assert_eq!(post_json(door.port, "/api/auth/socket-ticket", "application/json", r#"{"path":"/ws"}"#, &with(&[])).await.2, invalid, "no Origin");
    assert_eq!(post_json(door.port, "/api/auth/socket-ticket", "application/json", r#"{"path":"/ws/other"}"#, &with(std::slice::from_ref(&o))).await.2, invalid);
    assert_eq!(post_json(door.port, "/api/auth/socket-ticket", "application/json", r#"{"path":1}"#, &with(std::slice::from_ref(&o))).await.2, invalid);
    assert_eq!(post_json(door.port, "/api/auth/socket-ticket", "application/json", "{}", &with(std::slice::from_ref(&o))).await.2, invalid);
    assert_eq!(post_json(door.port, "/api/auth/socket-ticket", "text/plain", r#"{"path":"/ws"}"#, &with(std::slice::from_ref(&o))).await.2, invalid, "not read as JSON");
    assert_eq!(post_json(door.port, "/api/auth/socket-ticket", "application/json", r#"{"path":"/ws"}"#, &with(std::slice::from_ref(&o))).await.0, 200);
    assert_eq!(post_json(door.port, "/api/auth/socket-ticket/", "application/json", r#"{"path":"/ws"}"#, &with(std::slice::from_ref(&o))).await.0, 200, "one trailing slash, as Express");
    // The guards first: no key, a foreign Origin.
    let (status, head, _) = post_json(door.port, "/api/auth/socket-ticket", "application/json", r#"{"path":"/ws"}"#, std::slice::from_ref(&o)).await;
    assert!(status == 401 && head.contains("PodCode-User"), "{head}");
    assert_eq!(post_json(door.port, "/api/auth/socket-ticket", "application/json", r#"{"path":"/ws"}"#, &with(&[("Origin", "https://evil.example".into())])).await.0, 403);
    assert_eq!(post_json(door.port, "/API/auth/socket-ticket", "application/json", r#"{"path":"/ws"}"#, std::slice::from_ref(&o)).await.0, 401, "another casing: the core's guard");
    assert_eq!(post_json(door.port, "/API/auth/socket-ticket", "application/json", r#"{"path":"/ws"}"#, &with(std::slice::from_ref(&o))).await.0, 404, "and no route");
    assert_eq!(door.typescript.load(Ordering::SeqCst), 0, "none of these reached TypeScript");
    // A terminal's and a paired machine's tab's: the core checks those sockets too (ACH-455).
    for path in ["/ws/terminal/t1", "/ws/browser/mach_0123abcd--tab_1"] {
        let (status, head, body) = post_json(door.port, "/api/auth/socket-ticket", "application/json", &format!(r#"{{"path":"{path}"}}"#), &with(std::slice::from_ref(&o))).await;
        assert_eq!(status, 200, "{path}: {body}");
        assert!(head.to_ascii_lowercase().contains("x-podcode-core: rust"), "{head}");
        assert!(serde_json::from_str::<Value>(&body).unwrap()["ticket"].as_str().is_some_and(|t| t.len() == 64), "{body}");
    }
    assert_eq!(door.typescript.load(Ordering::SeqCst), 0, "still none reached TypeScript");
    std::fs::remove_dir_all(&door.dir).unwrap();
}

// ---- a page's terminal socket under core=rust (ACH-455) -------------------------------------------

fn terminals_family() -> Arc<dyn crate::family::Family> { Arc::new(crate::families::terminals::TerminalsFamily::new()) }

/// Opens a page socket with these headers (and a subprotocol); its 101's subprotocol and the close it
/// gets first: (code, reason).
async fn page_close(port: u16, path: &str, headers: &[(&str, String)], protocol: Option<&str>) -> (Option<String>, u16, String) {
    let mut request = format!("ws://127.0.0.1:{port}{path}").into_client_request().unwrap();
    for (k, v) in headers { request.headers_mut().insert(hyper::header::HeaderName::from_bytes(k.as_bytes()).unwrap(), v.parse().unwrap()); }
    if let Some(p) = protocol { request.headers_mut().insert("sec-websocket-protocol", p.parse().unwrap()); }
    let (mut client, response) = tokio::time::timeout(std::time::Duration::from_secs(10), tokio_tungstenite::connect_async(request)).await.expect("the handshake in time").expect("a 101");
    let echoed = response.headers().get("sec-websocket-protocol").map(|v| v.to_str().unwrap().to_string());
    loop {
        match tokio::time::timeout(std::time::Duration::from_secs(10), client.next()).await.expect("a close in time") {
            Some(Ok(tokio_tungstenite::tungstenite::Message::Close(Some(frame)))) => return (echoed, frame.code.into(), frame.reason.to_string()),
            Some(Ok(_)) => continue,
            other => panic!("no close frame: {other:?}"),
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_pages_terminal_socket_is_checked_here_and_served_by_the_terminals_family() {
    let door = door_with(vec![], vec![terminals_family()]).await;
    let host = format!("127.0.0.1:{}", door.port);
    let origin = format!("http://{host}");
    let o = ("Origin", origin.clone());
    // The key, as Electron's window: an unknown terminal opens, then closes with 4404.
    assert_eq!(page_close(door.port, "/ws/terminal/term_x", &[key(), o.clone()], None).await, (None, 4404, "No such terminal.".into()));
    // A browser page's ticket for that path: the subprotocol echoed, used once.
    let ticket = door.core.tickets.issue("/ws/terminal/term_x", &origin);
    let offered = format!("podcode-ticket.{ticket}");
    assert_eq!(page_close(door.port, "/ws/terminal/term_x", std::slice::from_ref(&o), Some(&offered)).await, (Some(offered.clone()), 4404, "No such terminal.".into()));
    let again = ws_upgrade(&host, &[("Origin", &origin), ("Sec-WebSocket-Protocol", &offered)]).replace("GET /ws ", "GET /ws/terminal/term_x ");
    assert_eq!(answer_head(door.port, again).await, "", "once only");
    // Refused with nothing sent: /ws's ticket, another terminal's, a foreign page, a foreign Host, no key.
    let refused = |path: &str, headers: &[(&str, &str)]| ws_upgrade(&host, headers).replace("GET /ws ", &format!("GET {path} "));
    let ws_ticket = format!("podcode-ticket.{}", door.core.tickets.issue("/ws", &origin));
    let other_ticket = format!("podcode-ticket.{}", door.core.tickets.issue("/ws/terminal/term_y", &origin));
    for (what, request) in [
        ("no key, no ticket", refused("/ws/terminal/term_x", &[("Origin", &origin)])),
        ("/ws's ticket", refused("/ws/terminal/term_x", &[("Origin", &origin), ("Sec-WebSocket-Protocol", &ws_ticket)])),
        ("another terminal's ticket", refused("/ws/terminal/term_x", &[("Origin", &origin), ("Sec-WebSocket-Protocol", &other_ticket)])),
        ("the key from a foreign page", refused("/ws/terminal/term_x", &[("x-podcode-user", KEY), ("Origin", "https://evil.example")])),
        ("the key under a foreign Host", ws_upgrade(&format!("evil.example:{}", door.port), &[("x-podcode-user", KEY), ("Origin", &origin)]).replace("GET /ws ", "GET /ws/terminal/term_x ")),
        ("a terminal id app.ts never takes", refused(&format!("/ws/terminal/{}", "a".repeat(65)), &[("x-podcode-user", KEY)])),
        ("an id with a dot", refused("/ws/terminal/a.b", &[("x-podcode-user", KEY)])),
        ("this Mac's tab: native views, no socket", refused("/ws/browser/tab_1", &[("x-podcode-user", KEY)])),
        ("a paired machine's tab with no machines", refused("/ws/browser/mach_0123abcd--tab_1", &[("x-podcode-user", KEY)])),
    ] {
        assert_eq!(answer_head(door.port, request).await, "", "{what}");
    }
    // The path comes first: a ticket for an id too long for a socket is never used up on it.
    let long = format!("/ws/terminal/{}", "b".repeat(70));
    let kept = format!("podcode-ticket.{}", door.core.tickets.issue(&long, &origin));
    assert_eq!(answer_head(door.port, refused(&long, &[("Origin", &origin), ("Sec-WebSocket-Protocol", &kept)])).await, "");
    assert!(door.core.tickets.redeem(kept.trim_start_matches("podcode-ticket."), &long, Some(&origin)), "still there");
    assert_eq!(door.typescript.load(Ordering::SeqCst), 0, "TypeScript saw none of it");
    std::fs::remove_dir_all(&door.dir).unwrap();
}

/// A real shell through the core's lane: the terminals family serves the socket the core checked,
/// opened as a browser page opens it (a ticket, no key).
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_browser_page_types_into_its_shell_through_the_core() {
    use futures_util::SinkExt;
    std::env::set_var("SHELL", "/bin/sh");
    let dir = temp("shell");
    let folder = dir.join("project");
    std::fs::create_dir_all(&folder).unwrap();
    let state = json!({ "agents": [], "projects": [{ "id": "p1", "name": "One", "path": folder.to_string_lossy(), "createdAt": 1_700_000_000_000u64 }] });
    std::fs::write(dir.join("state.json"), state.to_string()).unwrap();
    let door = door_at(dir, vec![], vec![terminals_family()]).await;
    let origin = format!("http://127.0.0.1:{}", door.port);
    let (status, _, body) = post_json(door.port, "/api/terminals", "application/json", r#"{"projectId":"p1","cols":80,"rows":24}"#, &[key(), ("Origin", origin.clone())]).await;
    assert_eq!(status, 201, "{body}");
    let id = serde_json::from_str::<Value>(&body).unwrap()["id"].as_str().unwrap().to_string();
    let path = format!("/ws/terminal/{id}");
    let ticket = door.core.tickets.issue(&path, &origin);
    let mut request = format!("ws://127.0.0.1:{}{path}", door.port).into_client_request().unwrap();
    request.headers_mut().insert("origin", origin.parse().unwrap());
    request.headers_mut().insert("sec-websocket-protocol", format!("podcode-ticket.{ticket}").parse().unwrap());
    let (mut client, _) = tokio::time::timeout(std::time::Duration::from_secs(10), tokio_tungstenite::connect_async(request)).await.expect("the handshake in time").unwrap();
    client.send(tokio_tungstenite::tungstenite::Message::binary(b"echo core-$((40+2))\r".to_vec())).await.unwrap();
    let mut seen = String::new();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    while !seen.contains("core-42") {
        assert!(std::time::Instant::now() < deadline, "no answer from the shell: {seen:?}");
        match tokio::time::timeout(std::time::Duration::from_secs(10), client.next()).await.expect("output in time") {
            Some(Ok(tokio_tungstenite::tungstenite::Message::Binary(bytes))) => seen.push_str(&String::from_utf8_lossy(&bytes)),
            Some(Ok(_)) => {}
            other => panic!("the socket ended: {other:?} after {seen:?}"),
        }
    }
    let _ = client.close(None).await;
    assert_eq!(door.typescript.load(Ordering::SeqCst), 0, "TypeScript saw none of it");
    let _ = send(door.port, "DELETE", &format!("/api/terminals/{id}"), &[key(), ("Origin", origin)]).await;
    std::fs::remove_dir_all(&door.dir).unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_terminal_socket_no_family_serves_opens_and_closes_with_4404() {
    let door = door(vec![]).await;
    assert_eq!(page_close(door.port, "/ws/terminal/term_x", &[key()], None).await, (None, 4404, "No such terminal.".into()));
    assert_eq!(door.typescript.load(Ordering::SeqCst), 0);
    std::fs::remove_dir_all(&door.dir).unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn core_routes_answer_here_behind_typescripts_guards_and_never_reach_it() {
    struct Memory;
    impl Service for Memory {
        fn name(&self) -> &'static str { "test" }
        fn routes(&self, router: &mut CoreRouter) -> Result<(), String> {
            let handler: Handler = Arc::new(|r: CoreRequest| Box::pin(async move {
                crate::proxy::full(hyper::StatusCode::OK, "application/json", format!(r#"{{"user":{},"id":"{}"}}"#, r.user, r.params.get("id").cloned().unwrap_or_default()))
            }));
            router.register(Method::GET, "/api/agents/:id/memory", handler)
        }
    }
    let door = door(vec![Arc::new(Memory)]).await;
    let core = Some("rust".to_string());
    assert_eq!(send(door.port, "GET", "/api/agents/a1/memory", &[key()]).await, (200, core.clone(), r#"{"user":true,"id":"a1"}"#.into()), "a registered core route");
    assert_eq!(send(door.port, "GET", "/api/agents/a1/memory/", &[key()]).await.0, 200, "one trailing slash, as Express allows");
    assert_eq!(send(door.port, "GET", "/API/Agents/a1/Memory", &[key()]).await, (404, core.clone(), r#"{"error":"Not found."}"#.into()), "case-sensitive like server/app.ts: its own 404, from the core, never TypeScript's");
    let (status, marker, body) = send(door.port, "GET", "/api/agents/a1/memory", &[]).await;
    assert_eq!((status, marker), (401, core.clone()), "no key: TypeScript's 401, from the core");
    assert!(body.contains("not signed in"), "{body}");
    assert_eq!(send(door.port, "GET", "/api/state", &[key()]).await, (503, core.clone(), r#"{"error":"core route not ported"}"#.into()));
    assert_eq!(send(door.port, "GET", "/API/State", &[key()]).await, (404, core.clone(), r#"{"error":"Not found."}"#.into()), "never TypeScript's stale Store, whatever the case");
    assert_eq!(send(door.port, "GET", "/api/no-such-thing", &[key()]).await, (404, core.clone(), r#"{"error":"Not found."}"#.into()), "an unknown /api path: server/app.ts's 404, answered by the core");
    assert_eq!(send(door.port, "GET", "/api/state", &[key(), ("Host", "evil.example".into())]).await.0, 403, "only localhost");
    assert_eq!(send(door.port, "POST", "/api/state", &[key(), ("Origin", "http://evil.example".into())]).await.0, 403, "a foreign origin");
    let (status, marker, body) = send(door.port, "GET", "/api/health", &[]).await;
    assert_eq!((status, marker), (200, core.clone()), "/api/health is open and the core's from the start");
    let health: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(health, json!({ "ok": true, "busyAgents": 0, "askingUser": 0, "queued": 0, "held": 0, "window": true, "rendererError": null }), "the key was used: a window is signed in (UserKey.windowSignedIn)");
    assert_eq!(door.typescript.load(Ordering::SeqCst), 0, "no core request reached TypeScript");
    // The paired machines are the core's (ACH-483): with no machines family here, TypeScript's /api
    // 404, from the core; TypeScript never mounts them under core=rust.
    assert_eq!(send(door.port, "GET", "/api/machines", &[key()]).await, (404, core.clone(), r#"{"error":"Not found."}"#.into()), "the core's, not TypeScript's");
    assert_eq!(send(door.port, "GET", "/api/machines/m1/archive", &[key()]).await, (404, core.clone(), r#"{"error":"Not found."}"#.into()));
    assert_eq!(send(door.port, "GET", "/api/machines", &[]).await.0, 401, "the user's key first, as TypeScript's guards");
    assert_eq!(send(door.port, "GET", "/api/remote/hello", &[key()]).await, (200, None, "ts /api/remote/hello".into()), "R12's remote listener stays TypeScript's, unmarked");
    // The web app's pages are the core's statics (ACH-456) and /login the core's sign-in (ACH-454):
    // with no built app here, a page is Express's 404, from the core.
    let (status, _, body) = send(door.port, "GET", "/issues", &[]).await;
    assert_eq!(status, 404);
    assert!(body.contains("Cannot GET /issues"), "{body}");
    assert_eq!(door.typescript.load(Ordering::SeqCst), 1, "only R12's route reached TypeScript");
    std::fs::remove_dir_all(&door.dir).unwrap();
}

/// A browser's sign-in session is the core's under core=rust (ACH-454): one the core issued is the
/// user's, with no question to TypeScript, and the window counts as signed in; one it never issued
/// is refused with the key's 401.
#[tokio::test(flavor = "multi_thread")]
async fn a_browser_session_the_core_issued_is_the_users() {
    struct Memory;
    impl Service for Memory {
        fn name(&self) -> &'static str { "test" }
        fn routes(&self, router: &mut CoreRouter) -> Result<(), String> {
            let handler: Handler = Arc::new(|r: CoreRequest| Box::pin(async move { crate::proxy::full(hyper::StatusCode::OK, "application/json", format!(r#"{{"user":{}}}"#, r.user)) }));
            router.register(Method::GET, "/api/agents/:id/memory", handler)
        }
    }
    let door = door(vec![Arc::new(Memory)]).await;
    let health = |body: String| serde_json::from_str::<Value>(&body).unwrap()["window"].clone();
    assert_eq!(health(send(door.port, "GET", "/api/health", &[]).await.2), json!(false), "no window yet");
    let (status, _, body) = send(door.port, "GET", "/api/agents/a1/memory", &[("x-podcode-user", "a-browser-session".into())]).await;
    assert_eq!(status, 401, "a session the core never issued: {body}");
    assert_eq!(health(send(door.port, "GET", "/api/health", &[]).await.2), json!(false), "still no window");
    let session = door.core.sessions.new_browser_session();
    let (status, _, body) = send(door.port, "GET", "/api/agents/a1/memory", &[("x-podcode-user", session)]).await;
    assert_eq!((status, body.as_str()), (200, r#"{"user":true}"#), "the core's own session");
    assert_eq!(health(send(door.port, "GET", "/api/health", &[]).await.2), json!(true), "a window is signed in");
    assert_eq!(send(door.port, "GET", "/api/agents/a1/memory", &[]).await.0, 401, "no header: the key's refusal");
    assert_eq!(door.typescript.load(Ordering::SeqCst), 0, "TypeScript was never asked");
    std::fs::remove_dir_all(&door.dir).unwrap();
}

/// The agents' tool calls and the routes a family owns stay in the core, with the family switched
/// on or off (Kai's B1 on ACH-339).
#[tokio::test(flavor = "multi_thread")]
async fn comms_and_family_routes_never_leave_the_core() {
    let core = Some("rust".to_string());
    let bearer = ("Authorization", "Bearer agent-token".to_string());
    let comms = r#"{"tool":"send_message","args":{"to_agent_id":"b","text":"hi"}}"#;
    // Every family switched off: their routes are core routes, 503 until a slice ports them.
    let door = door_with(vec![], Vec::new()).await;
    for (method, path, headers) in [
        ("POST", "/api/comms", vec![bearer.clone(), ("Content-Type", "application/json".into())]),
        ("GET", "/api/agents/a1/entries", vec![key()]),
        ("POST", "/api/storage/refresh", vec![key()]),
        ("GET", "/api/refs", vec![key()]),
        ("GET", "/api/terminals", vec![key()]),
    ] {
        let (status, marker, _) = send(door.port, method, path, &headers).await;
        assert_eq!((status, marker), (503, core.clone()), "{method} {path} with every family off");
    }
    assert_eq!(door.typescript.load(Ordering::SeqCst), 0, "none of them reached TypeScript");
    std::fs::remove_dir_all(&door.dir).unwrap();

    // The refs family switched on, which owns POST /api/comms under core=ts and passes the tools it
    // does not answer to TypeScript itself: under core=rust the core keeps the tool calls.
    let door = door_with(vec![], vec![Arc::new(crate::families::refs::Refs)]).await;
    let mut socket = tokio::net::TcpStream::connect(("127.0.0.1", door.port)).await.unwrap();
    socket.write_all(format!("POST /api/comms HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\nAuthorization: Bearer agent-token\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{comms}", door.port, comms.len()).as_bytes()).await.unwrap();
    let mut text = String::new();
    tokio::time::timeout(std::time::Duration::from_secs(10), socket.read_to_string(&mut text)).await.expect("an answer in time").unwrap();
    assert!(text.starts_with("HTTP/1.1 503"), "{text}");
    assert!(text.to_ascii_lowercase().contains("x-podcode-core: rust"), "{text}");
    assert!(!text.contains("ts /api/comms"), "TypeScript's answer never reaches the agent: {text}");
    assert_eq!(door.typescript.load(Ordering::SeqCst), 0, "the tool call never reached TypeScript");
    std::fs::remove_dir_all(&door.dir).unwrap();
}

#[test]
fn a_service_that_registers_a_route_it_cannot_own_stops_the_boot() {
    struct Greedy;
    impl Service for Greedy {
        fn name(&self) -> &'static str { "greedy" }
        fn routes(&self, router: &mut CoreRouter) -> Result<(), String> {
            router.register(Method::GET, "/api/remote/hello", Arc::new(|_| Box::pin(async { not_ported() })))
        }
    }
    let dir = temp("greedy");
    let err = Runtime::boot(&dir, vec![Arc::new(Greedy)]).err().unwrap();
    assert!(err.contains("greedy") && err.contains("not a core route"), "{err}");
    std::fs::remove_dir_all(&dir).unwrap();
}

/// ACH-364: under core=rust the terminals, storage and refs families answer from the core, never by
/// asking TypeScript (its door counter stays at 0). The browser-session check and the /ws/terminal
/// handshake stay TypeScript's (the auth lane until R13); neither is on these paths.
#[tokio::test(flavor = "multi_thread")]
async fn the_families_answer_from_the_core_without_asking_typescript() {
    let families: Vec<Arc<dyn crate::family::Family>> = vec![
        Arc::new(crate::families::terminals::TerminalsFamily::new()),
        Arc::new(crate::families::storage::Storage::default()),
        Arc::new(crate::families::refs::Refs),
    ];
    let door = door_with(vec![], families).await;
    let with_key = [key()];
    let status = |r: (u16, Option<String>, String)| (r.0, r.2);
    assert_eq!(status(send(door.port, "GET", "/api/terminals", &with_key).await), (200, "[]".into()));
    assert_eq!(status(send(door.port, "GET", "/api/terminals/busy?ids=a,b", &with_key).await), (200, "{}".into()));
    assert_eq!(status(send(door.port, "POST", "/api/terminals", &with_key).await), (404, r#"{"error":"No project with that id."}"#.into()), "the project from the core's Store");
    assert_eq!(send(door.port, "DELETE", "/api/terminals/t1", &with_key).await.0, 404);
    let scan = send(door.port, "GET", "/api/storage", &with_key).await.0;
    if cfg!(unix) { assert_eq!(scan, 200, "a scan of the core's data dir"); }
    assert_eq!(send(door.port, "GET", "/api/internal/storage/source", &with_key).await.0, 200);
    assert_eq!(send(door.port, "GET", "/api/internal/storage/source", &[("x-podcode-user", "a-browser-session".to_string())]).await.0, 401, "the desktop key only");
    assert_eq!(status(send(door.port, "POST", "/api/storage/reveal", &with_key).await), (400, r#"{"error":"Choose a PodCode folder."}"#.into()));
    assert_eq!(send(door.port, "GET", "/api/refs", &with_key).await.0, 200);
    assert_eq!(status(send(door.port, "GET", "/api/refs/not-an-id", &with_key).await), (400, r#"{"error":"Give an id such as ACH-D7."}"#.into()));
    assert_eq!(status(send(door.port, "GET", "/api/refs/ACH-D9", &with_key).await), (404, r#"{"error":"There is no note or decision ACH-D9."}"#.into()));
    assert_eq!(send(door.port, "POST", "/api/terminals", &[key(), ("Origin", "http://evil.example".into())]).await.0, 403, "TypeScript's guards come before a family's answer");
    // A header that is not the key is no question to TypeScript (the core holds sessions, ACH-454);
    // nothing on these paths asks it.
    assert_eq!(door.typescript.load(Ordering::SeqCst), 0);
    std::fs::remove_dir_all(&door.dir).unwrap();
}

// ---- the Store's write lifecycle (ACH-342) ----------------------------------------------------------

#[tokio::test]
async fn a_burst_of_saves_is_one_write_and_a_clean_store_writes_nothing() {
    let dir = temp("flush");
    let core = Runtime::boot(&dir, vec![]).unwrap();
    assert!(!core.flush().await.unwrap(), "nothing changed: nothing written");
    {
        let mut store = core.store.lock().await;
        for _ in 0..10 { store.save(); }
    }
    tokio::time::sleep(FLUSH_EVERY * 3).await;
    let store = core.store.lock().await;
    assert_eq!(store.flushes(), 1, "ten saves, one write");
    assert!(!store.dirty());
    assert!(dir.join("state.json").exists());
}

/// ACH-279: poll the shutdown flush while the background snapshot is outstanding. Its
/// caller may be cancelled before it can observe the disk error and mark the Store dirty.
#[tokio::test]
async fn shutdown_retries_a_failed_in_flight_snapshot() {
    let dir = tempfile::tempdir().unwrap();
    let core = Runtime::boot(dir.path(), vec![]).unwrap();
    let file = dir.path().join("state.json");
    std::fs::create_dir(&file).unwrap();
    let write = {
        let mut store = core.store.lock().await;
        store.set_project(json!({"id":"p1","name":"p1","path":"/p/p1","createdAt":1}));
        store.save();
        store.begin_flush()
    };
    let shutdown = core.flush();
    tokio::pin!(shutdown);
    assert!(futures_util::poll!(&mut shutdown).is_pending());
    assert!(write.write().is_err(), "rename over the directory must fail");
    std::fs::remove_dir(&file).unwrap();
    assert!(shutdown.await.unwrap(), "shutdown must save the failed snapshot");
    let reopened = Store::open(dir.path()).unwrap();
    assert_eq!(reopened.projects().next().unwrap()["id"], "p1");
    assert!(!dir.path().join("state.json.tmp").exists());
    assert!(!core.store.lock().await.dirty());
}

/// A failed synchronous save can be followed by the ordinary background flush. An
/// abandoned old snapshot must not cause another write after a newer one succeeds.
#[tokio::test]
async fn failed_inline_save_is_retried_but_superseded_writes_are_clean() {
    let dir = tempfile::tempdir().unwrap();
    let core = Runtime::boot(dir.path(), vec![]).unwrap();
    let file = dir.path().join("state.json");
    std::fs::create_dir(&file).unwrap();
    {
        let mut store = core.store.lock().await;
        store.save();
        assert!(store.flush().is_err());
        assert!(store.dirty(), "a failed inline write must stay pending");
        std::fs::remove_dir(&file).unwrap();
    }
    assert!(core.flush().await.unwrap());
    let mut store = core.store.lock().await;
    let older = store.begin_flush();
    store.flush().unwrap();
    drop(older);
    assert!(!store.dirty());
}

#[tokio::test]
async fn a_failed_write_stays_dirty_for_the_next_try() {
    let dir = temp("flush-fail");
    let core = Runtime::boot(&dir, vec![]).unwrap();
    // state.json as a folder: the write's rename fails.
    std::fs::create_dir_all(dir.join("state.json")).unwrap();
    core.store.lock().await.save();
    assert!(core.flush().await.is_err());
    assert!(core.store.lock().await.dirty(), "kept for the next try");
    std::fs::remove_dir_all(dir.join("state.json")).unwrap();
    assert!(core.flush().await.unwrap(), "written once the way is clear");
    assert!(dir.join("state.json").is_file());
}

/// ACH-410: GET /api/core/messages is every message the Store holds, for TypeScript's reads under
/// core=rust (server/coreReads.ts): the snapshot has the last 500 only. The user's key only.
#[tokio::test(flavor = "multi_thread")]
async fn the_whole_mail_is_one_read_and_the_snapshot_keeps_the_last_500() {
    let dir = temp("mail");
    let messages: Vec<Value> = (0..600).map(|i| json!({ "id": format!("m{i}"), "conversationId": "c1", "fromAgentId": "a1", "fromName": "Ada", "toAgentId": "b2", "toName": "Bo", "text": format!("text {i}"), "expectsReply": false, "ts": 1_700_000_000_000u64 + i, "status": "delivered" })).collect();
    let state = json!({ "agents": [], "projects": [], "messages": messages, "conversations": [{ "id": "c1", "startedBy": "a1", "messageLimit": 0, "stopped": false, "createdAt": 1_700_000_000_000u64 }] });
    std::fs::write(dir.join("state.json"), state.to_string()).unwrap();
    let issues = Arc::new(super::super::issues::IssuesService::default());
    let door = door_at(dir, vec![issues.clone(), Arc::new(super::super::comms::CommsService::new(issues))], Vec::new()).await;
    let (status, marker, body) = send(door.port, "GET", "/api/core/messages", &[key()]).await;
    assert_eq!((status, marker.as_deref()), (200, Some("rust")));
    let all: Vec<Value> = serde_json::from_str(&body).unwrap();
    assert_eq!(all.len(), 600, "every message");
    assert_eq!((all[0]["id"].as_str(), all[599]["id"].as_str()), (Some("m0"), Some("m599")), "oldest first, as the Store keeps them");
    assert_eq!(send(door.port, "GET", "/api/core/messages", &[]).await.0, 401, "the user's key only");
    std::fs::remove_dir_all(&door.dir).unwrap();
}

/// ACH-477: the state.json write runs after the Store's lock is let go, so GET /api/health and every
/// Store route answer while it writes (Tess's ACH-349 soak: p99 126 ms against TypeScript's 29 with
/// the write under the lock). Here the write is held open; the Store must be free meanwhile.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_state_json_write_runs_with_the_store_free() {
    let dir = temp("flush-unlocked");
    let core = Runtime::boot(&dir, vec![]).unwrap();
    let (entered_tx, entered_rx) = std::sync::mpsc::channel::<()>();
    let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
    let release_rx = std::sync::Mutex::new(release_rx);
    {
        let store = core.store.lock().await;
        *store.writer().during_write.lock().unwrap() = Some(Box::new(move || {
            let _ = entered_tx.send(());
            let _ = release_rx.lock().unwrap().recv_timeout(std::time::Duration::from_secs(10));
        }));
    }
    core.store.lock().await.save();
    let flushing = tokio::spawn({ let core = core.clone(); async move { core.flush().await } });
    tokio::task::spawn_blocking(move || entered_rx.recv_timeout(std::time::Duration::from_secs(10)).expect("the write began")).await.unwrap();
    let free = core.store.try_lock().is_ok();
    // The Store is clean now, but its write has not landed: a flush (the exit's, an idle check's)
    // waits for it rather than report nothing to write while it is still on its way (Ivy's B1).
    let exit_flush = tokio::spawn({ let core = core.clone(); async move { core.flush().await } });
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    let waited = !exit_flush.is_finished();
    let none_on_disk = !dir.join("state.json").exists();
    release_tx.send(()).unwrap();
    assert!(free, "the Store's lock is free while state.json is written");
    assert!(none_on_disk, "the write is held");
    assert!(waited, "a flush finding the Store clean waits for the write in flight");
    assert!(flushing.await.unwrap().unwrap(), "written");
    assert!(!exit_flush.await.unwrap().unwrap(), "nothing more to write, once the other landed");
    assert!(dir.join("state.json").is_file());
    assert!(!core.store.lock().await.dirty());
    assert_eq!(core.store.lock().await.state_writer().in_flight(), 0);
}

/// ACH-550: the Store keeps JavaScript's undefined as a marker (js::UNDEFINED) in its records (a
/// message's replyTo, a task's fields). Nothing that leaves the core carries it: GET /api/state and a
/// window's first frames leave the key out, as JSON.stringify did, and so does a later event.
#[tokio::test(flavor = "multi_thread")]
async fn the_undefined_marker_never_leaves_the_core_in_state_or_on_the_socket() {
    let door = door(super::services()).await;
    door.core.presentation.set_engines_for_test(json!({})).await;
    let marker = || crate::state::jsjson::undefined();
    let agent = json!({
        "id": "a1", "name": "Ada", "engine": "claude", "role": "dev", "projectIds": null, "status": "idle",
        "error": marker(), "avatar": { "shape": 1, "color": 2, "kind": marker(), "list": [1, marker()] },
    });
    door.core.store.lock().await.set_agent(agent.clone());
    let clean = |agent: &Value| {
        assert_eq!(agent["name"], "Ada");
        assert!(agent.get("error").is_none(), "a key set to undefined is left out: {agent}");
        assert_eq!(agent["avatar"], json!({ "shape": 1, "color": 2, "list": [1, null] }), "at any depth; null in an array");
    };

    let (status, _, body) = send(door.port, "GET", "/api/state", &[key()]).await;
    assert_eq!(status, 200, "{body}");
    assert!(!body.contains(podcode_core::js::UNDEFINED) && !body.contains("undefined"), "the marker is in /api/state: {body}");
    let state: Value = serde_json::from_str(&body).unwrap();
    clean(state["agents"].as_array().unwrap().iter().find(|a| a["id"] == "a1").expect("the agent"));

    let mut request = format!("ws://127.0.0.1:{}/ws", door.port).into_client_request().unwrap();
    request.headers_mut().insert("x-podcode-user", KEY.parse().unwrap());
    let (mut client, _) = tokio::time::timeout(std::time::Duration::from_secs(10), tokio_tungstenite::connect_async(request)).await.expect("the handshake in time").unwrap();
    async fn frame<S: futures_util::Stream<Item = Result<tokio_tungstenite::tungstenite::Message, tokio_tungstenite::tungstenite::Error>> + Unpin>(client: &mut S) -> String {
        tokio::time::timeout(std::time::Duration::from_secs(10), client.next()).await.expect("a frame in time").unwrap().unwrap().into_text().unwrap().to_string()
    }
    let snapshot = frame(&mut client).await;
    assert!(!snapshot.contains(podcode_core::js::UNDEFINED) && !snapshot.contains("undefined"), "the marker is in the greeting: {snapshot}");
    let snapshot: Value = serde_json::from_str(&snapshot).unwrap();
    assert_eq!(snapshot["type"], "snapshot");
    clean(snapshot["data"]["agents"].as_array().unwrap().iter().find(|a| a["id"] == "a1").expect("the agent"));
    for kind in ["terminals", "build"] { assert_eq!(serde_json::from_str::<Value>(&frame(&mut client).await).unwrap()["type"], kind); }

    // An event made from the same record, as the core's services make theirs.
    door.core.hub.broadcast(&ServerEvent::parse(json!({ "type": "agent", "agent": agent })).unwrap(), None, Audience::All);
    let event = frame(&mut client).await;
    assert!(!event.contains(podcode_core::js::UNDEFINED) && !event.contains("undefined"), "the marker is in an event: {event}");
    clean(&serde_json::from_str::<Value>(&event).unwrap()["agent"]);
    door.core.shutdown();
    std::fs::remove_dir_all(&door.dir).unwrap();
}

/// ACH-562: with no TypeScript server behind, a Settings remote route (the remote family's) without
/// the user's key is refused here with TypeScript's 401, each of the seven; it was a 503 from the
/// stand-in for the missing server. A foreign Host is the guards' 403 first, and with the key the
/// route goes on as before.
#[tokio::test(flavor = "multi_thread")]
async fn a_familys_route_without_the_users_key_is_refused_here_when_there_is_no_typescript_server() {
    let dir = temp("remote-401");
    let core = Runtime::boot(&dir, vec![]).unwrap();
    let mut context = crate::family::Context::new(dir.clone(), crate::proxy::NO_TYPESCRIPT, Some(KEY.into()));
    context.assets = None;
    context.set_core(core.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let families: Vec<Arc<dyn crate::family::Family>> = vec![Arc::new(crate::families::remote::RemoteFamily::new())];
    tokio::spawn(crate::proxy::serve(listener, Some(Arc::new(Front { upstream: crate::proxy::NO_TYPESCRIPT, hooks: Arc::new(NoHooks), families, context }))));
    let routes = [("GET", "/api/remote"), ("PATCH", "/api/remote"), ("POST", "/api/remote/pairing"), ("DELETE", "/api/remote/pairing"), ("GET", "/api/remote/devices"), ("DELETE", "/api/remote/devices/x"), ("GET", "/api/remote/local-network")];
    let signed_out = r#"{"error":"This window is not signed in to PodCode's server. Quit PodCode and open it again."}"#;
    for (method, path) in routes {
        let (status, _, body) = send(port, method, path, &[]).await;
        assert_eq!((status, body.as_str()), (401, signed_out), "{method} {path} without the key");
        let (status, _, _) = send(port, method, path, &[("x-podcode-user", "wrong".to_string())]).await;
        assert_eq!(status, 401, "{method} {path} with a wrong key");
        let (status, _, body) = send(port, method, path, &[key()]).await;
        assert_ne!(status, 401, "{method} {path} with the key goes on to the family: {body}");
    }
    let (status, _, body) = send(port, "GET", "/api/remote", &[("host", "example.com".to_string())]).await;
    assert_eq!((status, body.as_str()), (403, r#"{"error":"PodCode only answers on localhost."}"#), "the Host guard comes first");
    let _ = std::fs::remove_dir_all(&dir);
}

/// tests/userAuth.test.ts:159-166 (R14 final, ACH-556): an API made without a key refuses everything
/// rather than being open. The core with no user's key given (the front door before the desktop app
/// hands it over) answers 401, marked as the key's refusal, whatever key is sent.
#[tokio::test(flavor = "multi_thread")]
async fn an_api_made_without_a_key_refuses_everything_rather_than_being_open() {
    let dir = temp("no-key");
    let core = Runtime::boot(&dir, super::services()).unwrap();
    let context = crate::family::Context::new(dir.clone(), 1, None);
    context.set_core(core.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(crate::proxy::serve(listener, Some(Arc::new(Front { upstream: 1, hooks: Arc::new(NoHooks), families: Vec::new(), context }))));
    assert_eq!(send(port, "GET", "/api/state", &[]).await.0, 401);
    assert_eq!(send(port, "GET", "/api/state", &[key()]).await.0, 401, "no key was ever given, so none is right");
    assert_eq!(send(port, "GET", "/api/state", &[("x-podcode-user", String::new())]).await.0, 401, "an empty key is not the missing one");
    core.shutdown();
    std::fs::remove_dir_all(&dir).unwrap();
}
