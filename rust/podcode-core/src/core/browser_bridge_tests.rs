use super::*;

const WAIT: Duration = Duration::from_secs(5);

fn golden() -> Value {
    let file = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/browser/bridge.json");
    serde_json::from_str(&std::fs::read_to_string(file).unwrap()).unwrap()
}

/// The text of the next message the core sent main, as the socket takes it (control first).
async fn next_text(rx: &mut Inbox) -> String {
    match tokio::time::timeout(WAIT, next_queued(rx, "test")).await.expect("a message in time").expect("the outbox is open") {
        Message::Text(text) => text.as_str().to_string(),
        other => panic!("not text: {other:?}"),
    }
}

/// What is queued for main right now, control first; a bulk lane that dropped some reads on.
fn queued_now(rx: &mut Inbox) -> Option<Message> {
    if let Ok(message) = rx.control.try_recv() {
        return Some(message);
    }
    loop {
        match rx.bulk.try_recv() {
            Ok(message) => return Some(message),
            Err(broadcast::error::TryRecvError::Lagged(_)) => continue,
            Err(_) => return None,
        }
    }
}

/// A connected bridge main has said hello on.
fn ready(answer_time: Duration) -> (Arc<BrowserBridge>, u64, Inbox) {
    let bridge = Arc::new(BrowserBridge::new(answer_time));
    let (tx, rx) = outbox();
    let id = bridge.connect(tx);
    assert_eq!(bridge.receive(&json!({ "type": "browser:hello", "version": 2 }), id), Received::Seen(None));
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
    assert_eq!(bridge.receive(&json!({ "type": "browser:hello", "version": 2 }), id), Received::Seen(None));

    let asking = ask(&bridge, "open", json!({ "url": "https://example.com/" }));
    let sent = next_text(&mut rx).await;
    let ask_id = serde_json::from_str::<Value>(&sent).unwrap()["id"].as_str().unwrap().to_string();
    assert_eq!(sent, format!(r#"{{"type":"browser:request","agentId":"a1","op":"open","args":{{"url":"https://example.com/"}},"id":"{ask_id}"}}"#), "BrowserBridge.ask's envelope, the id last");
    assert_eq!(ask_id.len(), 36, "a randomUUID-shaped id");
    assert_eq!(bridge.receive(&json!({ "type": "browser:response", "id": ask_id, "ok": true, "result": { "tab_id": "t1" } }), id), Received::Answer);
    assert_eq!(asking.await.unwrap(), Ok(json!({ "tab_id": "t1" })));
    assert_eq!(bridge.receive(&json!({ "type": "browser:response", "id": ask_id, "ok": true }), id), Received::Seen(None), "answered once; a second answer is ignored");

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
    assert_eq!(bridge.receive(&json!({ "type": "browser:response", "id": sent["id"], "ok": true }), id), Received::Seen(None));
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
    assert_eq!(bridge.receive(&tabs, id), Received::Seen(Some(TabsChange::default())));
    assert_eq!(bridge.tab_list(), vec![json!({ "id": "t1", "agentId": "a1", "url": "https://one-again" }), json!({ "id": "t2", "agentId": null, "url": "https://user" })], "a tab per id, in main's order");
    assert_eq!(bridge.receive(&json!({ "type": "browser:tabs", "tabs": "none" }), id), Received::Seen(None), "not a list: nothing changes");
    assert_eq!(bridge.tab_list().len(), 2);

    let opened = json!({ "type": "browser:event", "event": { "type": "opened", "tab": { "id": "t6", "agentId": "a2" } } });
    assert_eq!(bridge.receive(&opened, id), Received::Seen(Some(TabsChange { opened: Some("t6".into()) })));
    let state = json!({ "type": "browser:event", "event": { "type": "state", "tab": { "id": "t1", "agentId": "a1", "loading": true } } });
    assert_eq!(bridge.receive(&state, id), Received::Seen(Some(TabsChange::default())));
    assert_eq!(bridge.tab_list()[0]["loading"], json!(true), "a change keeps the tab's place");
    let bad = json!({ "type": "browser:event", "event": { "type": "opened", "tab": { "id": "t7" } } });
    assert_eq!(bridge.receive(&bad, id), Received::Seen(None));
    assert_eq!(bridge.receive(&json!({ "type": "browser:event", "event": { "type": "closed", "id": "nope" } }), id), Received::Seen(None));
    assert_eq!(bridge.receive(&json!({ "type": "browser:event", "event": { "type": "closed", "id": "t1" } }), id), Received::Seen(Some(TabsChange::default())));
    assert_eq!(bridge.tab_list().iter().map(|t| t["id"].as_str().unwrap()).collect::<Vec<_>>(), ["t2", "t6"]);
    assert_eq!(bridge.receive(&json!({ "type": "browser:notice", "tabId": "t2", "text": "hi" }), id), Received::Seen(None), "a note for the viewers is TypeScript's");
    assert_eq!(bridge.receive(&json!("text"), id), Received::Seen(None));
}

#[tokio::test]
async fn main_hears_an_agent_is_gone_only_while_it_is_there() {
    let bridge = BrowserBridge::default();
    let (tx, mut rx) = outbox();
    let id = bridge.connect(tx);
    bridge.agent_removed("a1");
    assert!(queued_now(&mut rx).is_none(), "not before main's hello");
    bridge.receive(&json!({ "type": "browser:hello", "version": 2 }), id);
    bridge.agent_removed("a1");
    assert_eq!(next_text(&mut rx).await, r#"{"type":"browser:agent-removed","agentId":"a1"}"#);
}

/// unpackFrame: a 4-byte length, a JSON header naming the tab (1024 bytes at most), then the JPEG.
#[test]
fn a_frame_unpacks_as_unpack_frame_does() {
    let header = br#"{"tabId":"t1"}"#;
    let mut packed = (header.len() as u32).to_be_bytes().to_vec();
    packed.extend_from_slice(header);
    packed.extend_from_slice(b"JPEG");
    assert_eq!(unpack_frame(&packed), Some(("t1".to_string(), &b"JPEG"[..])));
    assert_eq!(unpack_frame(&packed[..3]), None, "too short");
    let mut long = 1025u32.to_be_bytes().to_vec();
    long.extend(std::iter::repeat_n(b' ', 1100));
    assert_eq!(unpack_frame(&long), None, "a header over 1024 bytes");
    let mut no_tab = 2u32.to_be_bytes().to_vec();
    no_tab.extend_from_slice(b"{}");
    assert_eq!(unpack_frame(&no_tab), None);
}


/// ACH-462: the bulk lane keeps only the newest QUEUE_CAPACITY messages while main stalls.
#[tokio::test]
async fn a_stalled_main_keeps_only_the_newest_bulk_messages() {
    let (outbox, mut inbox) = outbox();
    for n in 0..19 { assert!(outbox.send(Queue::Bulk, Message::text(format!("bulk {n}")))); }
    for n in 3..19 {
        assert_eq!(next_queued(&mut inbox, "main-test").await.unwrap(), Message::text(format!("bulk {n}")));
    }
    assert!(queued_now(&mut inbox).is_none());
}

/// ACH-478: a stalled main still gets every tool request and agent-removed notice, first, however
/// many of a paired device's stream ops overflow the bulk lane meanwhile.
#[tokio::test]
async fn a_stalled_main_still_gets_every_tool_request_and_agent_removed() {
    let (bridge, id, mut inbox) = ready(WAIT);
    bridge.agent_removed("gone");
    let asking = ask(&bridge, "list", json!({}));
    while bridge.state.lock().unwrap().asks.is_empty() { tokio::task::yield_now().await; }
    let flood = QUEUE_CAPACITY * 2;
    let streams: Vec<_> = (0..flood).map(|n| {
        let bridge = bridge.clone();
        tokio::spawn(async move { bridge.stream("input", "t1", json!({ "n": n })).await })
    }).collect();
    while bridge.state.lock().unwrap().asks.len() < 1 + flood { tokio::task::yield_now().await; }
    assert_eq!(next_text(&mut inbox).await, r#"{"type":"browser:agent-removed","agentId":"gone"}"#, "the removal, though the bulk lane overflowed after it");
    let request: Value = serde_json::from_str(&next_text(&mut inbox).await).unwrap();
    assert_eq!((request["type"].as_str(), request["agentId"].as_str(), request["op"].as_str()), (Some("browser:request"), Some("a1"), Some("list")));
    // Then the newest 16 stream ops; the oldest fell out of the bulk lane (and were logged).
    let mut kept = Vec::new();
    while let Some(Message::Text(text)) = queued_now(&mut inbox) {
        let op: Value = serde_json::from_str(text.as_str()).unwrap();
        assert_eq!(op["type"], "browser:stream");
        kept.push(op["args"]["n"].as_u64().unwrap() as usize);
    }
    assert_eq!(kept, (flood - QUEUE_CAPACITY..flood).collect::<Vec<_>>());
    // The request is still the agent's to be answered.
    assert_eq!(bridge.receive(&json!({ "type": "browser:response", "id": request["id"], "ok": true, "result": [] }), id), Received::Answer);
    assert_eq!(asking.await.unwrap(), Ok(json!([])));
    for stream in streams { stream.abort(); }
}

/// ACH-476: main's token, handed over the desktop channel (or the core's own), is the only one
/// accepted; the newest one handed over counts. Before one is set, none is.
#[test]
fn only_the_token_handed_over_is_accepted() {
    let bridge = BrowserBridge::default();
    assert!(!bridge.token_ok("a".repeat(64).as_bytes()), "no token yet: nothing is accepted");
    assert!(!bridge.token_ok(b""), "not even an empty one");
    bridge.set_token("c".repeat(64));
    assert!(bridge.token_ok("c".repeat(64).as_bytes()), "main's own");
    assert!(!bridge.token_ok("a".repeat(64).as_bytes()));
    assert!(!bridge.token_ok("c".repeat(63).as_bytes()), "a prefix is not the token");
    // A core restarted by main gets main's token again.
    bridge.set_token("d".repeat(64));
    assert!(bridge.token_ok("d".repeat(64).as_bytes()));
    assert!(!bridge.token_ok("c".repeat(64).as_bytes()));
}

/// ACH-476: browserBridge.ts writeBridgeToken for a core main did not start: 64 hex digits, readable
/// only by this user, a new one each start.
#[test]
fn the_core_s_own_token_is_written_for_this_user_only_and_anew_each_start() {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().join("podcode");
    let first = write_own_token(&data).unwrap();
    assert!(first.len() == 64 && first.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)), "{first}");
    assert_eq!(std::fs::read_to_string(data.join(TOKEN_FILE)).unwrap(), first);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(data.join(TOKEN_FILE), std::fs::Permissions::from_mode(0o644)).unwrap();
    }
    let second = write_own_token(&data).unwrap();
    assert_ne!(first, second);
    assert_eq!(std::fs::read_to_string(data.join(TOKEN_FILE)).unwrap(), second);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(data.join(TOKEN_FILE)).unwrap().permissions().mode() & 0o777, 0o600, "made private again");
    }
}
