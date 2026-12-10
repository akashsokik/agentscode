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
