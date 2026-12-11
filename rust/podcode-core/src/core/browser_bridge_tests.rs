use super::*;
use std::convert::Infallible;
use std::sync::atomic::{AtomicUsize, Ordering};
use tokio::net::TcpListener;

const WAIT: Duration = Duration::from_secs(5);

fn golden() -> Value {
    let file = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/browser/bridge.json");
    serde_json::from_str(&std::fs::read_to_string(file).unwrap()).unwrap()
}

/// The text of a message the core sent main.
async fn next_text(rx: &mut Inbox) -> String {
    match tokio::time::timeout(WAIT, rx.recv()).await.expect("a message in time").expect("the outbox is open") {
        Message::Text(text) => text.as_str().to_string(),
        other => panic!("not text: {other:?}"),
    }
}

/// A connected bridge main has said hello on.
fn ready(answer_time: Duration) -> (Arc<BrowserBridge>, u64, Inbox) {
    let bridge = Arc::new(BrowserBridge::new(answer_time));
    let (tx, rx) = outbox();
    let id = bridge.connect(tx);
    assert_eq!(bridge.receive(&json!({ "type": "browser:hello", "version": 2 }), id), Received::Relay(None));
    (bridge, id, rx)
}

fn ask(bridge: &Arc<BrowserBridge>, op: &str, args: Value) -> tokio::task::JoinHandle<Result<Value, String>> {
    let bridge = bridge.clone();
    let op = op.to_string();
    tokio::spawn(async move { bridge.request("a1", &op, args).await })
}

#[test]
fn arguments_read_as_zod_reads_them() {
    for case in golden()["args"].as_array().unwrap() {
        let tool = case["tool"].as_str().unwrap();
        match parse_args(tool, &case["args"]) {
            Ok(data) => assert_eq!(js::stringify(&Value::Object(data)), js::stringify(&case["ok"]), "{tool} {}", case["args"]),
            Err(issues) => assert_eq!(Some(issues.as_str()), case["issues"].as_str(), "{tool} {}", case["args"]),
        }
    }
}

#[test]
fn addresses_open_and_refuse_as_shared_browser_ts_says() {
    for case in golden()["addresses"].as_array().unwrap() {
        let input = case["input"].as_str().unwrap();
        let normalized = normalize_address(input);
        assert_eq!(normalized.as_deref(), case["normalized"].as_str(), "{input:?}");
        if let Some(address) = normalized {
            assert_eq!(blocked_reason(&address, 4320), case["blocked4320"].as_str(), "{input:?} on 4320");
            assert_eq!(blocked_reason(&address, 443), case["blocked443"].as_str(), "{input:?} on 443");
        }
    }
    assert_eq!(blocked_reason("ftp://x/", 21), Some("The browser only opens http and https addresses."));
    assert_eq!(blocked_reason("nonsense", 80), Some("That is not a valid URL."));
}

#[test]
fn console_results_compact_as_compact_console_does() {
    for case in golden()["console"].as_array().unwrap() {
        let budget = case["budget"].as_u64().map_or(CONSOLE_BUDGET, |b| b as usize);
        let out = compact_console(case["input"].clone(), budget);
        assert_eq!(js::stringify(&out), js::stringify(&case["output"]), "budget {budget}: {}", js::stringify(&case["input"]).chars().take(200).collect::<String>());
    }
}

#[test]
fn a_long_line_is_cut_at_600_utf16_units_and_a_pair_cut_in_half_loses_its_half() {
    let text = format!("{}\u{1F600} tail", "x".repeat(599));
    let out = compact_console(json!({ "entries": [{ "seq": 1, "level": "log", "text": text }], "next": 2 }), CONSOLE_BUDGET);
    assert_eq!(out["entries"][0]["text"], json!(format!("{}...", "x".repeat(599))), "JavaScript keeps a lone surrogate there; a Rust string cannot");
    let whole = format!("{}\u{1F600} tail", "x".repeat(598));
    let out = compact_console(json!({ "entries": [{ "seq": 1, "level": "log", "text": whole }], "next": 2 }), CONSOLE_BUDGET);
    assert_eq!(out["entries"][0]["text"], json!(format!("{}\u{1F600}...", "x".repeat(598))));
}

#[tokio::test]
async fn an_ask_goes_to_main_with_its_id_and_comes_back_with_its_answer() {
    let bridge = Arc::new(BrowserBridge::new(WAIT));
    let (tx, mut rx) = outbox();
    let id = bridge.connect(tx);
    assert_eq!(bridge.request("a1", "list", json!({})).await, Err(BROWSER_UNAVAILABLE.to_string()), "not before main's hello");
    assert_eq!(bridge.receive(&json!({ "type": "browser:hello", "version": 2 }), id), Received::Relay(None));

    let asking = ask(&bridge, "open", json!({ "url": "https://example.com/" }));
    let sent = next_text(&mut rx).await;
    let ask_id = serde_json::from_str::<Value>(&sent).unwrap()["id"].as_str().unwrap().to_string();
    assert_eq!(sent, format!(r#"{{"type":"browser:request","agentId":"a1","op":"open","args":{{"url":"https://example.com/"}},"id":"{ask_id}"}}"#), "BrowserBridge.ask's envelope, the id last");
    assert_eq!(ask_id.len(), 36, "a randomUUID-shaped id");
    assert_eq!(bridge.receive(&json!({ "type": "browser:response", "id": ask_id, "ok": true, "result": { "tab_id": "t1" } }), id), Received::Answer);
    assert_eq!(asking.await.unwrap(), Ok(json!({ "tab_id": "t1" })));
    assert_eq!(bridge.receive(&json!({ "type": "browser:response", "id": ask_id, "ok": true }), id), Received::Relay(None), "answered once; a second answer is TypeScript's to ignore");

    for (answer, want) in [
        (json!({ "ok": false, "error": "No tab t9. Call browser_list." }), "No tab t9. Call browser_list."),
        (json!({ "ok": false, "error": "" }), "The browser could not do that."),
        (json!({ "ok": "yes", "result": 1 }), "The browser could not do that."),
    ] {
        let asking = ask(&bridge, "close", json!({ "tab_id": "t9" }));
        let sent: Value = serde_json::from_str(&next_text(&mut rx).await).unwrap();
        let mut response = json!({ "type": "browser:response", "id": sent["id"] });
        response.as_object_mut().unwrap().extend(answer.as_object().unwrap().clone());
        assert_eq!(bridge.receive(&response, id), Received::Answer);
        assert_eq!(asking.await.unwrap(), Err(want.to_string()));
    }
    let asking = ask(&bridge, "list", json!({}));
    let sent: Value = serde_json::from_str(&next_text(&mut rx).await).unwrap();
    bridge.receive(&json!({ "type": "browser:response", "id": sent["id"], "ok": true }), id);
    assert_eq!(asking.await.unwrap(), Ok(Value::Null), "an answer with no result");
}

#[tokio::test]
async fn the_newest_connection_wins_and_one_that_closes_fails_its_asks() {
    let (bridge, first, mut first_rx) = ready(WAIT);
    let asking = ask(&bridge, "list", json!({}));
    let sent: Value = serde_json::from_str(&next_text(&mut first_rx).await).unwrap();

    let (tx, mut rx) = outbox();
    let second = bridge.connect(tx);
    assert_eq!(asking.await.unwrap(), Err("The browser connection was replaced. Try again.".to_string()));
    assert_eq!(bridge.receive(&json!({ "type": "browser:response", "id": sent["id"], "ok": true }), first), Received::Stale, "the old connection is no longer heard");
    assert_eq!(bridge.receive(&json!({ "type": "browser:hello", "version": 2 }), first), Received::Stale);
    assert_eq!(bridge.request("a1", "list", json!({})).await, Err(BROWSER_UNAVAILABLE.to_string()), "a new connection waits for its own hello");
    assert!(!bridge.detach(first), "the old connection's close changes nothing");

    bridge.receive(&json!({ "type": "browser:hello", "version": 2 }), second);
    bridge.receive(&json!({ "type": "browser:tabs", "tabs": [{ "id": "t1", "agentId": "a1" }] }), second);
    let asking = ask(&bridge, "list", json!({}));
    next_text(&mut rx).await;
    assert!(bridge.detach(second), "main's tabs go with it");
    assert_eq!(asking.await.unwrap(), Err("The desktop app closed the browser connection. Try again.".to_string()));
    assert!(bridge.tab_list().is_empty());
    assert!(!bridge.detach(second), "once");
    assert_eq!(bridge.request("a1", "list", json!({})).await, Err(BROWSER_UNAVAILABLE.to_string()));

    let (tx, _rx) = outbox();
    let third = bridge.connect(tx);
    assert!(!bridge.detach(third), "no tabs to clear: no change to tell");
}

#[tokio::test]
async fn an_ask_main_leaves_unanswered_times_out_and_its_late_answer_is_not_the_cores() {
    let (bridge, id, mut rx) = ready(Duration::from_millis(60));
    let asking = ask(&bridge, "snapshot", json!({ "tab_id": "t1" }));
    let sent: Value = serde_json::from_str(&next_text(&mut rx).await).unwrap();
    assert_eq!(asking.await.unwrap(), Err("The browser did not answer within 0s.".to_string()));
    assert_eq!(bridge.receive(&json!({ "type": "browser:response", "id": sent["id"], "ok": true }), id), Received::Relay(None));
    assert_eq!(BrowserBridge::default().answer_time, Duration::from_secs(45));
}

#[test]
fn the_tabs_are_mains_last_word() {
    let bridge = BrowserBridge::default();
    let (tx, _rx) = outbox();
    let id = bridge.connect(tx);
    let tabs = json!({ "type": "browser:tabs", "tabs": [
        { "id": "t1", "agentId": "a1", "url": "https://one" },
        { "id": "t2", "agentId": null, "url": "https://user" },
        { "id": "", "agentId": "a1" },
        { "id": "t3" },
        { "id": "t4", "agentId": 7 },
        "t5",
        { "id": "t1", "agentId": "a1", "url": "https://one-again" },
    ] });
    assert_eq!(bridge.receive(&tabs, id), Received::Relay(Some(TabsChange::default())));
    assert_eq!(bridge.tab_list(), vec![json!({ "id": "t1", "agentId": "a1", "url": "https://one-again" }), json!({ "id": "t2", "agentId": null, "url": "https://user" })], "a tab per id, in main's order");
    assert_eq!(bridge.receive(&json!({ "type": "browser:tabs", "tabs": "none" }), id), Received::Relay(None), "not a list: nothing changes");
    assert_eq!(bridge.tab_list().len(), 2);

    let opened = json!({ "type": "browser:event", "event": { "type": "opened", "tab": { "id": "t6", "agentId": "a2" } } });
    assert_eq!(bridge.receive(&opened, id), Received::Relay(Some(TabsChange { opened: Some("t6".into()) })));
    let state = json!({ "type": "browser:event", "event": { "type": "state", "tab": { "id": "t1", "agentId": "a1", "loading": true } } });
    assert_eq!(bridge.receive(&state, id), Received::Relay(Some(TabsChange::default())));
    assert_eq!(bridge.tab_list()[0]["loading"], json!(true), "a change keeps the tab's place");
    let bad = json!({ "type": "browser:event", "event": { "type": "opened", "tab": { "id": "t7" } } });
    assert_eq!(bridge.receive(&bad, id), Received::Relay(None));
    assert_eq!(bridge.receive(&json!({ "type": "browser:event", "event": { "type": "closed", "id": "nope" } }), id), Received::Relay(None));
    assert_eq!(bridge.receive(&json!({ "type": "browser:event", "event": { "type": "closed", "id": "t1" } }), id), Received::Relay(Some(TabsChange::default())));
    assert_eq!(bridge.tab_list().iter().map(|t| t["id"].as_str().unwrap()).collect::<Vec<_>>(), ["t2", "t6"]);
    assert_eq!(bridge.receive(&json!({ "type": "browser:notice", "tabId": "t2", "text": "hi" }), id), Received::Relay(None), "a note for the viewers is TypeScript's");
    assert_eq!(bridge.receive(&json!("text"), id), Received::Relay(None));
}

#[tokio::test]
async fn main_hears_an_agent_is_gone_only_while_it_is_there() {
    let bridge = BrowserBridge::default();
    let (tx, mut rx) = outbox();
    let id = bridge.connect(tx);
    bridge.agent_removed("a1");
    assert!(rx.try_recv().is_err(), "not before main's hello");
    bridge.receive(&json!({ "type": "browser:hello", "version": 2 }), id);
    bridge.agent_removed("a1");
    assert_eq!(next_text(&mut rx).await, r#"{"type":"browser:agent-removed","agentId":"a1"}"#);
}

const KEY: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

/// TypeScript on its own port, answering only TOKEN_ROUTE with its token in memory, for the user's key.
async fn fake_typescript(token: Arc<Mutex<String>>, reads: Arc<AtomicUsize>) -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            let (token, reads) = (token.clone(), reads.clone());
            tokio::spawn(async move {
                let service = hyper::service::service_fn(move |req: Request<Incoming>| {
                    let (token, reads) = (token.clone(), reads.clone());
                    async move {
                        let keyed = req.headers().get("x-podcode-user").is_some_and(|k| k.as_bytes() == KEY.as_bytes());
                        let (status, body) = if req.uri().path() == TOKEN_ROUTE && keyed {
                            reads.fetch_add(1, Ordering::SeqCst);
                            (200, json!({ "token": *token.lock().unwrap() }).to_string())
                        } else {
                            (403, json!({ "error": "The core bridge requires the run key." }).to_string())
                        };
                        Ok::<_, Infallible>(Response::builder().status(status).body(Full::new(Bytes::from(body))).unwrap())
                    }
                });
                let _ = hyper::server::conn::http1::Builder::new().serve_connection(TokioIo::new(socket), service).await;
            });
        }
    });
    port
}

#[tokio::test]
async fn main_s_token_is_cached_and_rotation_is_rechecked_after_the_lookup_bound() {
    let token = Arc::new(Mutex::new("a".repeat(64)));
    let reads = Arc::new(AtomicUsize::new(0));
    let port = fake_typescript(token.clone(), reads.clone()).await;
    let dir = tempfile::tempdir().unwrap();
    let ctx = Context::new(dir.path().to_owned(), port, Some(KEY.into()));
    let bridge = BrowserBridge::default();

    let now = Instant::now();
    assert!(!bridge.token_ok_at(&ctx, b"wrong", now).await);
    assert!(bridge.token_ok(&ctx, "a".repeat(64).as_bytes()).await);
    assert_eq!(reads.load(Ordering::SeqCst), 1, "the token read once is kept");
    assert!(!bridge.token_ok(&ctx, "a".repeat(63).as_bytes()).await, "a prefix is not the token");
    for n in 0..100 {
        assert!(!bridge.token_ok_at(&ctx, format!("guess-{n}").as_bytes(), now).await);
    }
    assert_eq!(reads.load(Ordering::SeqCst), 1, "distinct refused tokens share one lookup bound");

    *token.lock().unwrap() = "b".repeat(64);
    assert!(!bridge.token_ok_at(&ctx, "b".repeat(64).as_bytes(), now + TOKEN_REFRESH_TIME - Duration::from_nanos(1)).await);
    assert!(bridge.token_ok_at(&ctx, "b".repeat(64).as_bytes(), now + TOKEN_REFRESH_TIME).await, "TypeScript started again with a new token");
    assert_eq!(reads.load(Ordering::SeqCst), 2);
    assert!(!bridge.token_ok(&ctx, "a".repeat(64).as_bytes()).await, "the old one is no longer main's");
    assert!(!dir.path().join("browser-bridge.token").exists(), "never a file: TypeScript holds main's token in memory");

    let keyless = Context::new(dir.path().to_owned(), port, None);
    assert!(!BrowserBridge::default().token_ok(&keyless, "b".repeat(64).as_bytes()).await, "without the user's key the core cannot ask, so it refuses");
    let gone = Context::new(dir.path().to_owned(), 1, Some(KEY.into()));
    assert!(!BrowserBridge::default().token_ok(&gone, "b".repeat(64).as_bytes()).await, "without TypeScript it refuses");
}

#[tokio::test]
async fn the_relay_carries_main_and_typescript_both_ways_as_main_would_connect() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let typescript = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let seen = Arc::new(Mutex::new(None));
        let record = seen.clone();
        let mut socket = tokio_tungstenite::accept_hdr_async(stream, move |req: &tokio_tungstenite::tungstenite::handshake::server::Request, response| {
            let header = |name: &str| req.headers().get(name).and_then(|v| v.to_str().ok()).map(String::from);
            *record.lock().unwrap() = Some((req.uri().path().to_string(), header("host"), header(BRIDGE_HEADER), header("origin")));
            Ok(response)
        })
        .await
        .unwrap();
        socket.send(Message::text(PING)).await.unwrap();
        let mut heard = Vec::new();
        while heard.len() < 2 {
            match socket.next().await {
                Some(Ok(message @ (Message::Text(_) | Message::Binary(_)))) => heard.push(message),
                Some(Ok(_)) => {}
                _ => break,
            }
        }
        let seen = seen.lock().unwrap().clone();
        (seen, heard)
    });
    let (to_main, mut main_rx) = outbox();
    let (to_typescript, from_main) = outbox();
    let relay = tokio::spawn(relay(port, "c".repeat(64), from_main, to_main));

    assert_eq!(next_text(&mut main_rx).await, PING, "TypeScript's ping reaches main");
    to_typescript.send(Message::text(r#"{"type":"browser:hello","version":2}"#)).unwrap();
    to_typescript.send(Message::binary(vec![0, 0, 0, 2, b'{', b'}', 0xff])).unwrap();
    let (seen, heard) = tokio::time::timeout(WAIT, typescript).await.unwrap().unwrap();
    assert_eq!(seen, Some(("/browser-bridge".to_string(), Some(format!("127.0.0.1:{port}")), Some("c".repeat(64)), None)), "a local Host, main's token, no Origin");
    assert_eq!(heard, vec![Message::text(r#"{"type":"browser:hello","version":2}"#), Message::binary(vec![0, 0, 0, 2, b'{', b'}', 0xff])]);
    relay.abort();
}


#[tokio::test]
async fn simultaneous_refused_tokens_do_not_fan_out_upstream_reads() {
    let reads = Arc::new(AtomicUsize::new(0));
    let port = fake_typescript(Arc::new(Mutex::new("a".repeat(64))), reads.clone()).await;
    let dir = tempfile::tempdir().unwrap();
    let ctx = Arc::new(Context::new(dir.path().to_owned(), port, Some(KEY.into())));
    let bridge = Arc::new(BrowserBridge::default());
    let now = Instant::now();
    let mut asks = Vec::new();
    for n in 0..32 {
        let (bridge, ctx) = (bridge.clone(), ctx.clone());
        asks.push(tokio::spawn(async move { bridge.token_ok_at(&ctx, format!("wrong-{n}").as_bytes(), now).await }));
    }
    for ask in asks { assert!(!ask.await.unwrap()); }
    assert_eq!(reads.load(Ordering::SeqCst), 1);
    assert!(bridge.token_ok(&ctx, "a".repeat(64).as_bytes()).await, "the known token is never rate limited");
}

#[tokio::test]
async fn an_unavailable_token_is_rate_limited_and_can_be_read_on_the_next_attempt() {
    let token = Arc::new(Mutex::new(String::new()));
    let reads = Arc::new(AtomicUsize::new(0));
    let port = fake_typescript(token.clone(), reads.clone()).await;
    let dir = tempfile::tempdir().unwrap();
    let ctx = Context::new(dir.path().to_owned(), port, Some(KEY.into()));
    let bridge = BrowserBridge::default();
    let now = Instant::now();
    assert!(!bridge.token_ok_at(&ctx, b"wrong", now).await);
    *token.lock().unwrap() = "a".repeat(64);
    assert!(!bridge.token_ok_at(&ctx, "a".repeat(64).as_bytes(), now).await);
    assert_eq!(reads.load(Ordering::SeqCst), 1, "failed lookups consume their attempt too");
    assert!(bridge.token_ok_at(&ctx, "a".repeat(64).as_bytes(), now + TOKEN_REFRESH_TIME).await);
    assert_eq!(reads.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn a_stalled_token_read_refuses_new_guesses_and_cancellation_allows_a_retry() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let dir = tempfile::tempdir().unwrap();
    let ctx = Arc::new(Context::new(dir.path().to_owned(), listener.local_addr().unwrap().port(), Some(KEY.into())));
    let bridge = Arc::new(BrowserBridge::default());
    let now = Instant::now();
    let (asking, context) = (bridge.clone(), ctx.clone());
    let pending = tokio::spawn(async move { asking.token_ok_at(&context, b"first", now).await });
    let (_stalled, _) = tokio::time::timeout(WAIT, listener.accept()).await.unwrap().unwrap();
    let later = now + TOKEN_REFRESH_TIME;
    assert!(!tokio::time::timeout(Duration::from_millis(100), bridge.token_ok_at(&ctx, b"another", later)).await.expect("a guess does not wait behind a stalled lookup"));
    pending.abort();
    assert!(pending.await.unwrap_err().is_cancelled());
    let reads = Arc::new(AtomicUsize::new(0));
    let port = fake_typescript(Arc::new(Mutex::new("a".repeat(64))), reads.clone()).await;
    let recovered = Context::new(dir.path().to_owned(), port, Some(KEY.into()));
    assert!(bridge.token_ok_at(&recovered, "a".repeat(64).as_bytes(), later).await, "cancelling the request releases its lookup slot");
    assert_eq!(reads.load(Ordering::SeqCst), 1);
}


#[tokio::test]
async fn a_stalled_main_keeps_only_the_newest_bounded_messages() {
    let (bridge, _, mut inbox) = ready(WAIT);
    for n in 0..19 { bridge.agent_removed(&format!("a{n}")); }
    let first = next_queued(&mut inbox, "main-test").await.unwrap();
    assert_eq!(first, Message::text(r#"{"type":"browser:agent-removed","agentId":"a3"}"#));
    for n in 4..19 {
        assert_eq!(next_queued(&mut inbox, "main-test").await.unwrap(), Message::text(format!(r#"{{"type":"browser:agent-removed","agentId":"a{n}"}}"#)));
    }
    assert!(inbox.try_recv().is_err());
}

#[tokio::test]
async fn the_relay_queue_discards_old_frames_and_closes_after_the_retained_frames() {
    let (sender, mut inbox) = outbox();
    for n in 0..40 { sender.send(Message::binary(vec![n])).unwrap(); }
    drop(sender);
    for n in 24..40 {
        assert_eq!(next_queued(&mut inbox, "relay-test").await, Some(Message::binary(vec![n])));
    }
    assert_eq!(next_queued(&mut inbox, "relay-test").await, None);
}
