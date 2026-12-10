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
