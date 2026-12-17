//! The usage tracker's tests (ACH-396): TypeScript's tracker and routes (tests/coreUsageGolden.test.ts)
//! replayed through the front door under core=rust, answer for answer and read for read.

use super::*;
use crate::events::NoHooks as NoEventHooks;
use crate::proxy::Front;
use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const KEY: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

fn golden() -> Value {
    let file = concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fixtures/usage/core-tracker-golden.json");
    serde_json::from_str(&std::fs::read_to_string(file).expect("the usage tracker golden (tests/coreUsageGolden.test.ts writes it)")).unwrap()
}

fn usage_window(w: &Value) -> UsageWindow {
    UsageWindow {
        used_percent: w["usedPercent"].as_f64().unwrap(),
        minutes: w["minutes"].as_i64().unwrap(),
        resets_at: w.get("resetsAt").and_then(Value::as_i64),
        model: w.get("model").and_then(Value::as_str).map(str::to_owned),
    }
}

/// The trace's reads, each engine's in turn, counted; each answers after a yield, so a second caller
/// in the same moment finds it in flight.
struct Script {
    queues: Mutex<HashMap<String, VecDeque<Value>>>,
    reads: Mutex<HashMap<String, usize>>,
}

impl Script {
    fn reader(self: &Arc<Self>) -> Reader {
        let script = self.clone();
        Arc::new(move |engine: &str| {
            let (script, engine) = (script.clone(), engine.to_string());
            async move {
                *script.reads.lock().unwrap().entry(engine.clone()).or_default() += 1;
                tokio::task::yield_now().await;
                let outcome = script.queues.lock().unwrap().get_mut(&engine).and_then(VecDeque::pop_front).unwrap_or_else(|| panic!("no read scripted for {engine}"));
                match outcome.get("windows") {
                    Some(windows) => Ok(windows.as_array().unwrap().iter().map(usage_window).collect()),
                    None => Err(UsageError::new(outcome["error"].as_str().unwrap(), outcome["unavailable"] == true)),
                }
            }
            .boxed()
        })
    }

    fn reads(&self) -> Value {
        let reads = self.reads.lock().unwrap();
        let mut names: Vec<_> = reads.keys().cloned().collect();
        names.sort();
        Value::Object(names.into_iter().map(|n| (n.clone(), json!(reads[&n]))).collect())
    }
}

/// (status, the body as written).
async fn http(port: u16, method: &str, path: &str) -> (u16, String) {
    let mut socket = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let head = format!("{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\nx-podcode-user: {KEY}\r\nContent-Length: 0\r\n\r\n");
    socket.write_all(head.as_bytes()).await.unwrap();
    let mut answer = String::new();
    tokio::time::timeout(std::time::Duration::from_secs(10), socket.read_to_string(&mut answer)).await.expect("an answer in time").unwrap();
    let (head, body) = answer.split_once("\r\n\r\n").unwrap();
    assert!(head.to_ascii_lowercase().contains("x-podcode-core: rust"), "the core answered: {head}");
    assert!(head.to_ascii_lowercase().contains("content-type: application/json; charset=utf-8"), "{head}");
    (head.split_whitespace().nth(1).unwrap().parse().unwrap(), body.to_string())
}

fn temp() -> PathBuf {
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    let dir = std::env::temp_dir().join(format!("podcode-core-usage-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

#[tokio::test(flavor = "multi_thread")]
async fn the_tracker_and_its_routes_replay_the_typescript_trace() {
    let golden = golden();
    let start = golden["now"].as_i64().unwrap();
    let now = Arc::new(AtomicI64::new(start));
    let script = Arc::new(Script {
        queues: Mutex::new(golden["reads"].as_object().unwrap().iter().map(|(e, r)| (e.clone(), r.as_array().unwrap().iter().cloned().collect())).collect()),
        reads: Mutex::new(HashMap::new()),
    });
    let clock = now.clone();
    let tracker = UsageTracker::new(script.reader(), Arc::new(move || clock.load(Ordering::SeqCst)));
    let dir = temp();
    let core = Runtime::boot(&dir, vec![Arc::new(UsageService::with(tracker.clone(), golden["engines"].clone()))]).unwrap();
    let context = crate::family::Context::new(dir.clone(), 1, Some(KEY.into()));
    context.set_core(core.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(crate::proxy::serve(listener, Some(Arc::new(Front { upstream: 1, hooks: Arc::new(NoEventHooks), families: Vec::new(), context }))));

    for (i, step) in golden["steps"].as_array().unwrap().iter().enumerate() {
        now.store(start + step["at"].as_i64().unwrap(), Ordering::SeqCst);
        let out = if let Some(method) = step["method"].as_str() {
            let (status, body) = http(port, method, step["path"].as_str().unwrap()).await;
            json!({ "status": status, "body": body })
        } else if let Some(engine) = step["together"].as_str() {
            let (a, b) = tokio::join!(tracker.usage(engine, true), tracker.usage(engine, true));
            json!([jsjson::to_string(&a), jsjson::to_string(&b)])
        } else if let Some(engine) = step["noteLimit"].as_str() {
            tracker.note_limit(engine, usage_window(&step["window"]), now.load(Ordering::SeqCst));
            Value::Null
        } else {
            tracker.cached(step["cached"].as_str().unwrap()).unwrap_or(Value::Null)
        };
        assert_eq!(jsjson::to_string(&out), jsjson::to_string(&step["out"]), "step {i}: the answer");
        assert_eq!(script.reads(), step["reads"], "step {i}: the reads");
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_read_finishes_and_is_kept_when_the_caller_goes() {
    let (tx, rx) = tokio::sync::oneshot::channel::<()>();
    let rx = Arc::new(Mutex::new(Some(rx)));
    let reader: Reader = Arc::new(move |_engine: &str| {
        let rx = rx.lock().unwrap().take();
        async move {
            if let Some(rx) = rx { let _ = rx.await; }
            Ok(vec![UsageWindow { used_percent: 10.0, minutes: 300, resets_at: None, model: None }])
        }
        .boxed()
    });
    let tracker = UsageTracker::new(reader, Arc::new(|| 1_000));
    // The caller gives up while the read waits.
    let asked = tokio::time::timeout(std::time::Duration::from_millis(50), tracker.usage("claude", false)).await;
    assert!(asked.is_err(), "the read was still waiting");
    tx.send(()).unwrap();
    for _ in 0..100 {
        if tracker.cached("claude").is_some() { break; }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    assert_eq!(tracker.cached("claude"), Some(json!({ "windows": [{ "usedPercent": 10.0, "minutes": 300 }], "updatedAt": 1_000 })));
}

// ---- tests/usage.test.ts, its tracker and route tests ported (R14 final, ACH-556) -----------------

fn window(used_percent: f64, minutes: i64, resets_at: Option<i64>) -> UsageWindow {
    UsageWindow { used_percent, minutes, resets_at, model: None }
}

/// usage.test.ts:62-67 engines(): only Claude is installed.
fn only_claude() -> Value {
    json!({
        "claude": { "available": true, "path": "/usr/bin/false", "version": "1" },
        "codex": { "available": false, "path": null, "version": null },
        "orcacode": { "available": false, "path": null, "version": null },
        "antigravity": { "available": false, "path": null, "version": null },
    })
}

/// A reader the test answers by hand: each read waits for `release`.
struct ByHand {
    reads: AtomicUsize,
    waiting: Mutex<VecDeque<tokio::sync::oneshot::Sender<Read>>>,
}

impl ByHand {
    fn new() -> Arc<Self> { Arc::new(ByHand { reads: AtomicUsize::new(0), waiting: Mutex::new(VecDeque::new()) }) }
    fn reader(self: &Arc<Self>) -> Reader {
        let me = self.clone();
        Arc::new(move |_engine: &str| {
            let (tx, rx) = tokio::sync::oneshot::channel();
            me.reads.fetch_add(1, Ordering::SeqCst);
            me.waiting.lock().unwrap().push_back(tx);
            async move { rx.await.expect("the test answers every read") }.boxed()
        })
    }
    fn reads(&self) -> usize { self.reads.load(Ordering::SeqCst) }
    /// Answers the read in flight, once it has started.
    async fn release(&self, windows: Vec<UsageWindow>) {
        for _ in 0..500 {
            let waiting = self.waiting.lock().unwrap().pop_front();
            if let Some(tx) = waiting { tx.send(Ok(windows)).ok().expect("the read still waits"); return; }
            tokio::time::sleep(std::time::Duration::from_millis(2)).await;
        }
        panic!("no read started");
    }
}

/// usage.test.ts:69-89.
#[tokio::test(flavor = "multi_thread")]
async fn the_tracker_reads_lazily_keeps_a_read_and_joins_one_in_flight() {
    let hand = ByHand::new();
    let tracker = UsageTracker::new(hand.reader(), Arc::new(|| 1_000));
    assert_eq!(hand.reads(), 0, "nothing is read until asked");
    let (t1, t2) = (tracker.clone(), tracker.clone());
    let first = tokio::spawn(async move { t1.usage("claude", false).await });
    let second = tokio::spawn(async move { t2.usage("claude", true).await });
    hand.release(vec![window(10.0, 300, None)]).await;
    let (a, b) = (first.await.unwrap(), second.await.unwrap());
    assert_eq!(hand.reads(), 1, "a forced read joins the one in flight");
    assert_eq!(a["windows"], b["windows"]);
    tracker.usage("claude", false).await;
    assert_eq!(hand.reads(), 1, "a fresh read is kept");
    let t3 = tracker.clone();
    let forced = tokio::spawn(async move { t3.usage("claude", true).await });
    hand.release(vec![window(20.0, 300, None)]).await;
    assert_eq!(forced.await.unwrap()["windows"][0]["usedPercent"], 20.0);
    assert_eq!(hand.reads(), 2);
    assert!(!tracker.has("codex", &only_claude()), "an engine that is not installed has no usage");
}

/// usage.test.ts:91-104. Line 103's reader threw a plain Error with a token in it and the footer got
/// "Could not read usage."; a Rust reader can only answer a UsageError (the Reader type), so nothing
/// else can reach the footer. The words themselves are reading_here's for an engine with no reader.
#[tokio::test(flavor = "multi_thread")]
async fn a_failed_read_keeps_the_last_windows_signing_out_clears_them() {
    let next: Arc<Mutex<Read>> = Arc::new(Mutex::new(Ok(vec![window(50.0, 10_080, None)])));
    let answer = next.clone();
    let reader: Reader = Arc::new(move |_engine: &str| {
        let read = answer.lock().unwrap().clone();
        async move { read }.boxed()
    });
    let tracker = UsageTracker::new(reader, Arc::new(|| 1_000));
    assert_eq!(tracker.usage("claude", false).await["windows"].as_array().unwrap().len(), 1);
    *next.lock().unwrap() = Err(UsageError::new("Could not reach Claude usage. Try refreshing again.", false));
    let failed = tracker.usage("claude", true).await;
    assert_eq!(failed["windows"].as_array().unwrap().len(), 1);
    assert!(failed["error"].as_str().unwrap_or("").contains("Could not reach"));
    *next.lock().unwrap() = Err(UsageError::new("Sign in with claude auth login, then refresh usage.", true));
    let out = tracker.usage("claude", true).await;
    assert_eq!((out["windows"].clone(), out["unavailable"].clone()), (json!([]), json!(true)));
    let unread = UsageTracker::reading_here().usage("orcacode", true).await;
    assert!(unread.get("error").is_none_or(|e| e == "Could not read usage."), "only our own messages reach the footer: {unread}");
}

/// A request to the door with the user's key and these headers; (status, body).
async fn ask(port: u16, method: &str, path: &str, headers: &[(&str, &str)]) -> (u16, String) {
    let mut socket = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let mut head = format!("{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\nx-podcode-user: {KEY}\r\nContent-Length: 0\r\n");
    for (name, value) in headers { head.push_str(&format!("{name}: {value}\r\n")); }
    head.push_str("\r\n");
    socket.write_all(head.as_bytes()).await.unwrap();
    let mut answer = String::new();
    tokio::time::timeout(std::time::Duration::from_secs(10), socket.read_to_string(&mut answer)).await.expect("an answer in time").unwrap();
    let (head, body) = answer.split_once("\r\n\r\n").unwrap();
    (head.split_whitespace().nth(1).unwrap().parse().unwrap(), body.to_string())
}

/// The core's usage routes behind the front door, with this tracker and these engines.
async fn usage_door(tracker: Arc<UsageTracker>, engines: Value) -> (u16, PathBuf) {
    let dir = temp();
    let core = Runtime::boot(&dir, vec![Arc::new(UsageService::with(tracker, engines))]).unwrap();
    let context = crate::family::Context::new(dir.clone(), 1, Some(KEY.into()));
    context.set_core(core);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(crate::proxy::serve(listener, Some(Arc::new(Front { upstream: 1, hooks: Arc::new(NoEventHooks), families: Vec::new(), context }))));
    (port, dir)
}

/// usage.test.ts:106-130.
#[tokio::test(flavor = "multi_thread")]
async fn the_usage_route_returns_windows_only_refreshes_on_post_and_404s_an_engine_without_usage() {
    let reads = Arc::new(AtomicUsize::new(0));
    let counted = reads.clone();
    let reader: Reader = Arc::new(move |_engine: &str| {
        counted.fetch_add(1, Ordering::SeqCst);
        async { Ok(vec![window(12.0, 300, Some(1_800_000_000_000))]) }.boxed()
    });
    let (port, dir) = usage_door(UsageTracker::new(reader, Arc::new(|| 1_000)), only_claude()).await;
    let (status, body) = ask(port, "GET", "/api/usage/claude", &[]).await;
    assert_eq!(status, 200);
    let body: Value = serde_json::from_str(&body).unwrap();
    let mut keys: Vec<&String> = body.as_object().unwrap().keys().collect();
    keys.sort();
    assert_eq!(keys, ["updatedAt", "windows"]);
    assert_eq!(body["windows"], json!([{ "usedPercent": 12, "minutes": 300, "resetsAt": 1_800_000_000_000_i64 }]));
    ask(port, "GET", "/api/usage/claude", &[]).await;
    assert_eq!(reads.load(Ordering::SeqCst), 1);
    let origin = format!("http://127.0.0.1:{port}");
    assert_eq!(ask(port, "POST", "/api/usage/claude/refresh", &[("Origin", &origin)]).await.0, 200);
    assert_eq!(reads.load(Ordering::SeqCst), 2);
    let cross_origin = ask(port, "POST", "/api/usage/claude/refresh", &[("Origin", "https://evil.example")]).await;
    assert_eq!(cross_origin.0, 403, "a page elsewhere cannot make the server read again");
    assert_eq!(reads.load(Ordering::SeqCst), 2, "and it did not");
    assert_eq!(ask(port, "GET", "/api/usage/codex", &[]).await.0, 404);
    assert_eq!(ask(port, "GET", "/api/usage/nope", &[]).await.0, 404);
    let _ = std::fs::remove_dir_all(&dir);
}

/// usage.test.ts:166-182: /api/usage/antigravity serves what `agy usage --json` printed (the recorded
/// tests/fixtures/antigravity/usage.json), through the real reader.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn the_route_serves_antigravity_usage_read_from_agy_usage_json() {
    use std::os::unix::fs::PermissionsExt;
    let bins = tempfile::tempdir().unwrap();
    let bin = bins.path().join("agy");
    let recorded = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/fixtures/antigravity/usage.json");
    std::fs::write(&bin, format!("#!/bin/sh\ncat > /dev/null\ncat '{}'\n", recorded.display())).unwrap();
    std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
    let path = bin.clone();
    let reader: Reader = Arc::new(move |engine: &str| {
        assert_eq!(engine, "antigravity");
        let path = path.clone();
        async move { crate::usage_read::read_antigravity(Some(&path), std::time::Duration::from_secs(60)).await }.boxed()
    });
    let tracker = UsageTracker::new(reader, Arc::new(|| 1_000));
    let engines = json!({ "antigravity": { "available": true, "path": bin, "version": "1.5.21" } });
    assert!(tracker.has("antigravity", &engines));
    let (port, dir) = usage_door(tracker, engines).await;
    let (status, body) = ask(port, "GET", "/api/usage/antigravity", &[]).await;
    assert_eq!(status, 200);
    let body: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(body["windows"].as_array().unwrap().len(), 1);
    assert_eq!(body["windows"][0]["usedPercent"].as_f64().unwrap().round(), 38.0);
    assert!(body["updatedAt"].is_number());
    let origin = format!("http://127.0.0.1:{port}");
    assert_eq!(ask(port, "POST", "/api/usage/antigravity/refresh", &[("Origin", &origin)]).await.0, 200);
    let _ = std::fs::remove_dir_all(&dir);
}
