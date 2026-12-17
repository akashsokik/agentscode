//! The Rust Store against the TypeScript Store's golden table (tests/storeGolden.test.ts writes it
//! from tests/fixtures/state/store-cases.ts): the same data folder in, the same bytes out.

use super::*;
use serde_json::json;

fn golden() -> Vec<Value> {
    let file = concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fixtures/state/store-golden.json");
    serde_json::from_str(&fs::read_to_string(file).expect("the Store golden table (tests/storeGolden.test.ts writes it)")).unwrap()
}

fn temp_dir(name: &str) -> PathBuf {
    static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("podcode-store-{name}-{}-{n}", std::process::id()));
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn fill_count(c: &Value, what: &str) -> usize {
    c.pointer(&format!("/fill/{what}")).and_then(Value::as_u64).unwrap_or(0) as usize
}
fn fill_message(n: usize) -> Value { json!({ "id": format!("m{n}"), "conversationId": format!("c{}", if n.is_multiple_of(3) { n } else { 0 }), "ts": n }) }
fn fill_post(n: usize) -> Value { json!({ "id": format!("p{n}"), "channelId": "big" }) }

/// store-cases.ts shrink: each filler record's JSON as `#<n>`, in order.
fn shrink(text: &str, c: &Value) -> String {
    let records = (0..fill_count(c, "messages")).map(|i| (jsjson::to_string(&fill_message(i)), i))
        .chain((0..fill_count(c, "posts")).map(|i| (jsjson::to_string(&fill_post(i)), i)));
    let mut out = String::new();
    let mut at = 0;
    for (record, i) in records {
        let Some(found) = text[at..].find(&record) else { continue };
        out.push_str(&text[at..at + found]);
        out.push_str(&format!("#{i}"));
        at += found + record.len();
    }
    out + &text[at..]
}

#[test]
fn writes_what_the_typescript_store_writes() {
    for c in golden() {
        let name = c["name"].as_str().unwrap();
        let dir = temp_dir("golden");
        // store-cases.ts filled: the case's files with its filler put in.
        if let Some(state) = c.get("state").and_then(Value::as_str) {
            let messages = jsjson::to_string(&Value::Array((0..fill_count(&c, "messages")).map(fill_message).collect()));
            fs::write(dir.join("state.json"), state.replace("\"<messages>\"", &messages)).unwrap();
        }
        fs::create_dir_all(dir.join("channels")).unwrap();
        let posts: String = (0..fill_count(&c, "posts")).map(|i| format!("{}\n", jsjson::to_string(&fill_post(i)))).collect();
        for (id, text) in c.get("posts").and_then(Value::as_object).into_iter().flatten() {
            fs::write(dir.join("channels").join(format!("{id}.jsonl")), text.as_str().unwrap().replace("<posts>", &posts)).unwrap();
        }

        let mut store = Store::open(&dir).unwrap();
        for post in c.get("save").and_then(Value::as_array).into_iter().flatten() { store.save_post(post.clone()).unwrap(); }
        assert_eq!(shrink(&store.snapshot(), &c), c["snapshot"].as_str().unwrap(), "{name}: state.json");

        let memory: Map<String, Value> = store.posts.iter().map(|(id, posts)| (id.clone(), Value::String(shrink(&jsjson::to_string(&Value::Array(posts.clone())), &c)))).collect();
        let want: Map<String, Value> = c["memory"].as_object().unwrap().clone();
        assert_eq!(sorted(memory), sorted(want), "{name}: posts in memory");

        let mut files: Vec<String> = fs::read_dir(dir.join("channels")).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        files.sort();
        let channel_files: Map<String, Value> = files.iter().map(|f| (f.clone(), Value::String(shrink(&fs::read_to_string(dir.join("channels").join(f)).unwrap(), &c)))).collect();
        assert_eq!(Value::Object(channel_files), c["channelFiles"], "{name}: channel files");

        let mut data_dir: Vec<String> = fs::read_dir(&dir).unwrap().map(|e| {
            let f = e.unwrap().file_name().into_string().unwrap();
            match f.split_once(".corrupt-") { Some((head, _)) => format!("{head}.corrupt-<ms>"), None => f }
        }).collect();
        data_dir.sort();
        assert_eq!(json!(data_dir), c["dataDir"], "{name}: data folder");
        fs::remove_dir_all(&dir).unwrap();
    }
}

fn sorted(m: Map<String, Value>) -> Vec<(String, Value)> {
    let mut v: Vec<_> = m.into_iter().collect();
    v.sort_by(|a, b| a.0.cmp(&b.0));
    v
}

#[test]
fn flush_writes_the_snapshot_through_a_temporary_file() {
    let dir = temp_dir("flush");
    let mut store = Store::open(&dir).unwrap();
    store.flush().unwrap();
    let written = fs::read_to_string(dir.join("state.json")).unwrap();
    assert!(written.starts_with("{\"version\":1,") && !written.ends_with('\n'));
    assert!(!dir.join("state.json.tmp").exists());
    fs::write(dir.join("state.json.tmp-async"), "half").unwrap();
    let again = Store::open(&dir).unwrap();
    assert!(!dir.join("state.json.tmp-async").exists(), "a cut-off async save's file is removed on load");
    assert_eq!(again.settings(), store.settings());
    fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn delete_posts_removes_the_channel_file() {
    let dir = temp_dir("delete");
    let mut store = Store::open(&dir).unwrap();
    store.save_post(json!({ "id": "a", "channelId": "c" })).unwrap();
    assert!(dir.join("channels/c.jsonl").exists());
    store.delete_posts("c").unwrap();
    store.delete_posts("c").unwrap();
    assert!(store.posts("c").is_empty() && !dir.join("channels/c.jsonl").exists());
    fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn append_entry_writes_one_json_stringify_line_and_refuses_an_id_that_names_another_folder() {
    let dir = tempfile::tempdir().unwrap();
    let mut store = Store::open(dir.path()).unwrap();
    let entry = serde_json::json!({ "id": "peer:m1", "kind": "peer", "text": "hé \"x\"\n😀", "peer": { "id": "m1", "ts": 5 }, "agentId": "a1", "ts": 1700000000000u64 });
    store.append_entry(&entry).unwrap();
    store.append_entry(&serde_json::json!({ "id": "e2", "agentId": "a1", "kind": "system", "text": "two", "ts": 2 })).unwrap();
    let text = std::fs::read_to_string(dir.path().join("transcripts").join("a1.jsonl")).unwrap();
    assert_eq!(text, "{\"id\":\"peer:m1\",\"kind\":\"peer\",\"text\":\"hé \\\"x\\\"\\n😀\",\"peer\":{\"id\":\"m1\",\"ts\":5},\"agentId\":\"a1\",\"ts\":1700000000000}\n{\"id\":\"e2\",\"agentId\":\"a1\",\"kind\":\"system\",\"text\":\"two\",\"ts\":2}\n");
    for bad in ["", "..", ".", "a/b", "a\\b"] {
        assert!(store.append_entry(&serde_json::json!({ "id": "x", "agentId": bad })).is_err(), "{bad:?}");
    }
    assert!(store.append_entry(&serde_json::json!({ "id": "x" })).is_err(), "no agentId");
    let mut agent = serde_json::json!({ "id": "a9", "name": "Pia" });
    agent["queued"] = serde_json::json!(0);
    assert!(store.agent_mut("a9").is_none(), "no such agent");
}

/// ACH-437: state.json written from the Store's own data into the kept buffer is byte for byte the
/// document the Store used to build first (json! of copies, then jsjson::to_string), and a second
/// flush into the reused buffer writes the same file again.
#[test]
fn the_flush_writes_the_same_bytes_as_the_whole_document() {
    let dir = temp_dir("flush-bytes");
    let undefined = jsjson::undefined();
    fs::write(dir.join("state.json"), jsjson::to_string(&json!({
        "version": 1,
        "agents": [
            { "id": "a1", "name": "Ada \"quoted\"\n", "projectIds": ["p1"], "costUsd": 1.0, "big": 1e21, "small": 0.000001 },
            { "id": "a2", "name": "Bo", "projectIds": null },
            { "id": "a3", "name": "Cy", "projectIds": ["p1", "p2"], "projectId": "stale" },
        ],
        "projects": [{ "id": "p1", "name": "web", "path": "/w" }, { "id": "p2", "name": "api", "path": "C:\\api" }],
        "settings": { "superPaused": false, "x": [1, 2.5, -0.0] },
        "messages": (0..2100).map(|n| json!({ "id": format!("m{n}"), "conversationId": format!("c{}", n % 7), "ts": n, "text": "tab\there \u{1}" })).collect::<Vec<_>>(),
        "conversations": (0..7).map(|n| json!({ "id": format!("c{n}"), "createdAt": n })).collect::<Vec<_>>(),
        "superPending": [{ "agentId": "a1", "key": "k", "text": "t", "at": 1 }],
        "channels": [{ "id": "ch1", "name": "general", "memberIds": ["a1"] }],
    }))).unwrap();
    let mut store = Store::open(&dir).unwrap();
    // A key set to undefined keeps its place and is not written, as JavaScript's JSON.stringify.
    if let Some(a) = store.agents.get_mut("a2").and_then(Value::as_object_mut) { a.insert("gone".into(), undefined.clone()); }
    store.push_message(json!({ "id": "late", "skip": undefined }));

    // The Store's document as it used to be built: copies in a json! Value, then serialised whole.
    let expected = |store: &mut Store| {
        store.trim_messages();
        let agents: Vec<Value> = store.agents.values().map(|a| {
            let mut a = a.clone();
            if let Some(map) = a.as_object_mut() { map.insert("projectId".into(), legacy_project_id(map.get("projectIds"))); }
            a
        }).collect();
        jsjson::to_string(&json!({
            "version": 1,
            "agents": agents,
            "projects": store.projects.values().cloned().collect::<Vec<_>>(),
            "settings": Value::Object(store.settings.clone()),
            "messages": store.messages,
            "conversations": store.conversations,
            "superPending": store.super_pending,
            "channels": store.channels.values().cloned().collect::<Vec<_>>(),
        }))
    };
    let whole = expected(&mut store);
    assert_eq!(store.snapshot(), whole, "snapshot()");
    store.flush().unwrap();
    assert_eq!(fs::read_to_string(dir.join("state.json")).unwrap(), whole, "state.json");
    let spare = |store: &Store| store.writer.state.lock().unwrap().spare.as_ref().map(String::capacity).unwrap_or(0);
    let kept = spare(&store);
    assert!(kept >= whole.len(), "the buffer is kept for the next flush");
    store.flush().unwrap();
    assert_eq!(fs::read_to_string(dir.join("state.json")).unwrap(), whole, "a second flush, same bytes");
    assert_eq!(spare(&store), kept, "and the same buffer");
    assert_eq!(store.messages.len(), MAX_MESSAGES, "trimmed as before");
    let _ = fs::remove_dir_all(&dir);
}

/// ACH-477: writes built in one order and run in another: the older never lands over the newer, and
/// the buffer comes back for the next build (ACH-437's reuse).
#[test]
fn an_older_state_write_never_lands_over_a_newer_one_and_its_buffer_is_reused() {
    let dir = temp_dir("state-writer");
    let mut store = Store::open(&dir).unwrap();
    let mut settings = store.settings().clone();
    settings.insert("order".into(), json!("first"));
    store.replace_settings(settings.clone());
    let older = store.begin_flush();
    settings.insert("order".into(), json!("second"));
    store.replace_settings(settings);
    let newer = store.begin_flush();
    newer.write().unwrap();
    older.write().unwrap();
    let on_disk: Value = serde_json::from_str(&fs::read_to_string(dir.join("state.json")).unwrap()).unwrap();
    assert_eq!(on_disk["settings"]["order"], "second", "the newer state stays");
    // One write at a time: the buffer a write hands back is the next build's.
    let write = store.begin_flush();
    let at = write.body.as_ptr();
    write.write().unwrap();
    let next = store.begin_flush();
    assert_eq!(next.body.as_ptr(), at, "the same buffer, cleared and refilled");
    next.write().unwrap();
    assert!(!dir.join("state.json.tmp").exists(), "the temporary file was renamed over state.json");
}

/// ACH-477 (Ivy's N1): the bytes go to a temporary file renamed over state.json, so a crash mid-write
/// leaves the old file whole: at the rename, state.json is still the old state.
#[test]
fn a_state_write_lands_whole_through_a_temporary_file() {
    let dir = temp_dir("state-tmp");
    let mut store = Store::open(&dir).unwrap();
    let mut settings = store.settings().clone();
    settings.insert("order".into(), json!("old"));
    store.replace_settings(settings.clone());
    store.flush().unwrap();
    let seen = Arc::new(std::sync::Mutex::new(None));
    let saw = seen.clone();
    *store.writer().before_rename.lock().unwrap() = Some(Box::new(move |tmp: &Path, file: &Path| {
        let on_disk: Value = serde_json::from_str(&fs::read_to_string(file).unwrap()).unwrap();
        let next: Value = serde_json::from_str(&fs::read_to_string(tmp).unwrap()).unwrap();
        *saw.lock().unwrap() = Some((on_disk["settings"]["order"].clone(), next["settings"]["order"].clone()));
    }));
    settings.insert("order".into(), json!("new"));
    store.replace_settings(settings);
    store.flush().unwrap();
    assert_eq!(seen.lock().unwrap().take(), Some((json!("old"), json!("new"))), "the new state waits in the temporary file while state.json is whole");
    let on_disk: Value = serde_json::from_str(&fs::read_to_string(dir.join("state.json")).unwrap()).unwrap();
    assert_eq!(on_disk["settings"]["order"], "new");
    assert!(!dir.join("state.json.tmp").exists());
    assert_eq!(store.writer().in_flight(), 0);
}


#[test]
fn mail_index_tracks_appends_duplicate_ids_trimming_and_reopening() {
    let dir = tempfile::tempdir().unwrap();
    let mut store = Store::open(dir.path()).unwrap();
    store.push_message(json!({"id":"dup","conversationId":"old","toAgentId":"a","status":"queued"}));
    for i in 0..MAX_MESSAGES {
        store.push_message(json!({"id":format!("m{i}"),"conversationId":"kept","toAgentId":"b","status":"delivered"}));
    }
    store.push_message(json!({"id":"dup","conversationId":"kept","toAgentId":"b","status":"queued"}));
    assert_eq!(store.message_index("dup"), Some(0));
    assert_eq!(store.conversation_size("old"), 1);
    assert_eq!(store.conversation_size("kept"), MAX_MESSAGES + 1);
    assert_eq!(store.pending_mail("a"), 1);
    store.flush().unwrap();
    let check = |s: &Store| {
        assert_eq!(s.message_index("m0"), None);
        assert_eq!(s.message_index("m1"), Some(0));
        assert_eq!(s.message_index("dup"), Some(MAX_MESSAGES - 1));
        assert_eq!(s.conversation_size("old"), 0);
        assert_eq!(s.conversation_size("kept"), MAX_MESSAGES);
        assert_eq!(s.pending_mail("a"), 0);
        assert_eq!(s.pending_mail("b"), 1);
    };
    check(&store);
    check(&Store::open(dir.path()).unwrap());
}

#[test]
fn channel_windows_keep_legacy_roots_and_reject_cycles_and_cross_channel_links() {
    let posts = vec![
        json!({"id":"root","channelId":"c"}),
        json!({"id":"other","channelId":"d"}),
        json!({"id":"loop","channelId":"c","threadId":"cycle"}),
        json!({"id":"middle","channelId":"c","inReplyTo":"root"}),
        json!({"id":"leaf","channelId":"c","inReplyTo":"middle"}),
        json!({"id":"cycle","channelId":"c","threadId":"loop"}),
        json!({"id":"foreign","channelId":"c","threadId":"other"}),
    ];
    let window = with_thread_roots(&posts, 3);
    assert_eq!(window.iter().filter_map(id_of).collect::<Vec<_>>(), ["root", "leaf", "cycle", "foreign"]);
    assert_eq!(with_thread_roots(&posts, 0), posts);
}

#[test]
fn indexed_recent_mail_respects_global_cutoff_and_missing_timestamps() {
    let dir = tempfile::tempdir().unwrap();
    let mut store = Store::open(dir.path()).unwrap();
    for message in [
        json!({"toAgentId":"a","ts":100}), json!({"toAgentId":"b","ts":0}),
        json!({"toAgentId":"a","ts":50}), json!({"toAgentId":"a"}),
    ] { store.push_message(message); }
    assert_eq!(store.recent_for("a", 50.).collect::<Vec<_>>(), [3, 2]);
    assert_eq!(store.recent_for("a", 0.).collect::<Vec<_>>(), [3, 2, 0]);
}

#[test]
fn append_recreates_a_missing_transcript_directory() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(dir.path()).unwrap();
    fs::rename(dir.path().join("transcripts"), dir.path().join("original")).unwrap();
    store.append_entry(&json!({"agentId":"a","text":"hello"})).unwrap();
    let line = fs::read_to_string(dir.path().join("transcripts/a.jsonl")).unwrap();
    assert_eq!(serde_json::from_str::<Value>(&line).unwrap()["text"], "hello");
}

#[test]
fn conversation_lookup_tracks_first_match_across_trim_and_reload() {
    let dir = tempfile::tempdir().unwrap();
    let mut store = Store::open(dir.path()).unwrap();
    store.push_conversation(json!({"id":"obsolete","createdAt":1}));
    store.push_conversation(json!({"id":"dup","createdAt":2,"stopped":true}));
    store.push_conversation(json!({"id":"dup","createdAt":100,"stopped":false}));
    store.push_conversation(json!({"id":"kept","createdAt":3}));
    assert_eq!(store.conversation_index("dup"), Some(1));
    for i in 0..=MAX_MESSAGES {
        store.push_message(json!({"id":format!("m{i}"),"conversationId":"kept","ts":i+10}));
    }
    store.flush().unwrap();
    for s in [&store, &Store::open(dir.path()).unwrap()] {
        assert_eq!(s.conversation_index("obsolete"), None);
        assert_eq!(s.conversation_index("dup"), Some(0));
        assert_eq!(s.conversations()[0]["stopped"], false);
        assert_eq!(s.conversation_index("kept"), Some(1));
    }
}
