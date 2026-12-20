//! Parity with server/store.ts, and the allocation rule (ACH-263).
//!
//! testdata/transcripts/cases.json is TypeScript's own answer: oracle.mjs runs store.ts's Store through
//! each scenario and records the bytes the entries route would send after every step. These tests
//! replay the same file operations and require the same bytes, with reads of every size from one
//! byte up, so lines span reads everywhere.

use super::*;
use serde_json::Value;
use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::Cell;
use std::fs;
use std::io::Write;
use std::path::PathBuf;

// ---- allocation counting -----------------------------------------------------------------------

/// Counts the allocations made on this thread while counting is on (other tests' threads are not counted).
struct Counting;

thread_local! {
    static ON: Cell<bool> = const { Cell::new(false) };
    static COUNT: Cell<u64> = const { Cell::new(0) };
}

fn note() {
    let _ = ON.try_with(|on| {
        if on.get() {
            let _ = COUNT.try_with(|n| n.set(n.get() + 1));
        }
    });
}

unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        note();
        System.alloc(layout)
    }
    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        note();
        System.alloc_zeroed(layout)
    }
    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        note();
        System.realloc(ptr, layout, new_size)
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        System.dealloc(ptr, layout)
    }
}

#[global_allocator]
static ALLOC: Counting = Counting;

/// How many allocations `f` makes on this thread.
fn allocations(f: impl FnOnce()) -> u64 {
    COUNT.with(|n| n.set(0));
    ON.with(|on| on.set(true));
    f();
    ON.with(|on| on.set(false));
    COUNT.with(|n| n.get())
}

// ---- helpers -----------------------------------------------------------------------------------

/// A folder of its own under the temp folder (never a listing of it, ALL-N39), removed on drop.
struct Scratch(PathBuf);

impl Scratch {
    fn new(name: &str) -> Self {
        use std::sync::atomic::{AtomicU64, Ordering};
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let dir = std::env::temp_dir().join(format!("podcode-transcripts-{}-{}-{}", std::process::id(), name, NEXT.fetch_add(1, Ordering::Relaxed)));
        fs::create_dir_all(&dir).unwrap();
        Scratch(dir)
    }
    fn file(&self) -> PathBuf {
        self.0.join("agent-1.jsonl")
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn append(path: &Path, data: &[u8]) {
    fs::OpenOptions::new().create(true).append(true).open(path).unwrap().write_all(data).unwrap();
}

fn read(t: &mut Transcript, path: &Path, from: Option<&str>) -> String {
    t.sync(path).unwrap();
    let mut out = Vec::new();
    t.write_entries(from, &mut out);
    String::from_utf8(out).expect("the answer is UTF-8")
}

fn fnv(bytes: &[u8]) -> String {
    let mut h: u64 = 0xcbf29ce484222325;
    for &b in bytes {
        h = (h ^ u64::from(b)).wrapping_mul(0x100000001b3);
    }
    format!("{h:016x}")
}

// ---- parity with store.ts ----------------------------------------------------------------------

#[test]
fn same_bytes_as_store_ts_for_every_case_and_read_size() {
    let cases: Value = serde_json::from_str(include_str!("../testdata/transcripts/cases.json")).unwrap();
    let cases = cases.as_array().unwrap();
    assert!(cases.len() >= 6, "the oracle's cases are there");
    for chunk in [CHUNK, 4096, 64, 7, 1] {
        for case in cases {
            let name = case["name"].as_str().unwrap();
            let scratch = Scratch::new("parity");
            let path = scratch.file();
            let mut t = Transcript::with_chunk(chunk);
            for (s, step) in case["steps"].as_array().unwrap().iter().enumerate() {
                let data = &step["data"];
                match step["op"].as_str().unwrap() {
                    "append" => append(&path, data.as_str().unwrap().as_bytes()),
                    "replace" => {
                        let next = scratch.0.join("agent-1.jsonl.new");
                        fs::write(&next, data.as_str().unwrap()).unwrap();
                        fs::rename(&next, &path).unwrap();
                    }
                    "rewrite" => fs::write(&path, data.as_str().unwrap()).unwrap(),
                    "truncate" => fs::OpenOptions::new().write(true).open(&path).unwrap().set_len(data.as_u64().unwrap()).unwrap(),
                    "delete" => {
                        let _ = fs::remove_file(&path);
                    }
                    other => panic!("unknown op {other}"),
                }
                for r in step["reads"].as_array().unwrap() {
                    let from = r["from"].as_str();
                    let got = read(&mut t, &path, from);
                    let at = format!("{name}, step {s}, from {from:?}, read size {chunk}");
                    if let Some(want) = r["out"].as_str() {
                        assert_eq!(got, want, "{at}");
                    } else {
                        let head: String = got.chars().take(300).collect();
                        assert_eq!(head, r["head"].as_str().unwrap(), "{at}: the start");
                        assert_eq!(got.len() as u64, r["len"].as_u64().unwrap(), "{at}: the length");
                        assert_eq!(fnv(got.as_bytes()), r["fnv"].as_str().unwrap(), "{at}: the hash");
                    }
                }
            }
        }
    }
}

#[test]
fn a_cold_read_and_a_line_by_line_read_agree() {
    // The two-pass cold read must end exactly where reading the same lines one append at a time does.
    let scratch = Scratch::new("cold-warm");
    let path = scratch.file();
    let mut warm = Transcript::new();
    for i in 0..1300u32 {
        let id = if i % 5 == 4 { i / 3 } else { i };
        append(&path, format!("{{\"id\":\"w{id}\",\"n\":{i},\"text\":\"line {i}\"}}\n").as_bytes());
        if i % 97 == 0 {
            warm.sync(&path).unwrap();
        }
    }
    append(&path, b"{\"id\":\"w1299\",\"pending\":true}");
    let (mut a, mut b) = (Vec::new(), Vec::new());
    warm.sync(&path).unwrap();
    warm.write_entries(None, &mut a);
    let mut cold = Transcript::new();
    cold.sync(&path).unwrap();
    cold.write_entries(None, &mut b);
    assert_eq!(String::from_utf8(a).unwrap(), String::from_utf8(b).unwrap());
    assert_eq!(cold.recent.len(), RECENT_ENTRIES);
}

#[test]
fn no_file_is_no_transcript() {
    let scratch = Scratch::new("none");
    let mut t = Transcript::new();
    assert!(!t.sync(&scratch.file()).unwrap());
    assert_eq!(read(&mut t, &scratch.file(), None), "[]");
    assert_eq!(read(&mut t, &scratch.file(), Some("x")), r#"{"entries":[],"complete":false}"#);
}

// ---- memory ------------------------------------------------------------------------------------

/// 600 ids, so the first 100 have fallen out of the newest 500.
fn seeded(path: &Path) {
    let mut text = String::new();
    for i in 0..600 {
        text.push_str(&format!("{{\"id\":\"k{i}\",\"kind\":\"agent\",\"text\":\"entry {i} with some words\"}}\n"));
    }
    append(path, text.as_bytes());
}

/// Lines a read discards: updates to ids that fell out, torn lines, blank lines, not JSON at all.
fn discarded(n: usize) -> Vec<u8> {
    let mut text = String::new();
    for i in 0..n {
        match i % 4 {
            0 => text.push_str(&format!("{{\"id\":\"k{}\",\"text\":\"an update nobody keeps\",\"tool\":{{\"output\":\"a \\\"quoted\\\" \\u00e9 \\ud83d\\ude00 x\",\"n\":[1,2.5,1e21]}}}}\n", i % 100)),
            1 => text.push_str("{\"id\":\"torn\",\"text\":\"cut\n"),
            2 => text.push('\n'),
            _ => text.push_str("not json\n"),
        }
    }
    text.into_bytes()
}

#[test]
fn discarded_lines_allocate_nothing() {
    // The same work with 10 or 4,000 discarded lines costs the same allocations: none per line.
    let warm = |n: usize| {
        let scratch = Scratch::new("alloc-warm");
        let path = scratch.file();
        seeded(&path);
        let mut t = Transcript::new();
        t.sync(&path).unwrap();
        append(&path, &discarded(n));
        allocations(|| {
            t.sync(&path).unwrap();
        })
    };
    let (few, many) = (warm(10), warm(4000));
    assert_eq!(few, many, "a warm read: {few} allocations for 10 discarded lines, {many} for 4,000");

    let cold = |n: usize| {
        let scratch = Scratch::new("alloc-cold");
        let path = scratch.file();
        seeded(&path);
        append(&path, &discarded(n));
        let mut t = Transcript::new();
        allocations(|| {
            t.sync(&path).unwrap();
        })
    };
    let (few, many) = (cold(10), cold(4000));
    assert_eq!(few, many, "a cold read: {few} allocations for 10 discarded lines, {many} for 4,000");
}

// ACH-231: compare incremental reads to a full, independent merge in file order.
fn full_read(path: &Path) -> Vec<Value> {
    let mut entries = IndexMap::<String, Value>::new();
    for line in fs::read_to_string(path).unwrap_or_default().lines() {
        let Ok(Value::Object(fields)) = serde_json::from_str(line) else { continue };
        let id = fields["id"].as_str().unwrap().to_owned();
        let entry = entries.entry(id).or_insert_with(|| serde_json::json!({}));
        entry.as_object_mut().unwrap().extend(fields);
    }
    entries.into_values().collect()
}

fn cached(t: &mut Transcript, path: &Path) -> Vec<Value> {
    serde_json::from_str(&read(t, path, None)).unwrap()
}

#[test]
fn every_append_and_cut_matches_a_full_merge_for_each_window() {
    use serde_json::json;
    let scratch = Scratch::new("batches");
    let path = scratch.file();
    // Match the JS generator's binary64 arithmetic and seed from transcriptCache.test.ts.
    let mut seed = 7.0;
    let mut next = || {
        seed = (seed * 1103515245.0 + 12345.0) % 2147483648.0;
        seed / 2147483648.0
    };
    let mut caches = [1, 7, 400, RECENT_ENTRIES].map(|limit| Transcript { limit, ..Transcript::new() });
    let mut n = 0usize;
    for batch in 0..30 {
        let mut text = String::new();
        for _ in 0..1 + (next() * 80.0) as usize {
            let roll = next();
            let mut entry = if roll < 0.6 || n == 0 {
                n += 1;
                let pad = "x".repeat((next() * 50.0) as usize);
                json!({"id":format!("e{}",n-1),"kind":"agent","text":format!("entry {n} é 漢 {pad}")})
            } else if roll < 0.85 {
                json!({"id":format!("e{}",(n-1).saturating_sub((next()*5.0) as usize)),"text":format!("updated {batch}"),"done":true})
            } else if roll < 0.95 {
                json!({"id":format!("e{}",(next()*n as f64) as usize),"kind":"tool","result":format!("late {batch}")})
            } else {
                text.push_str("{\"id\":\"torn\",\"kind\":\"ag\n");
                continue;
            };
            entry["agentId"] = json!("a1");
            entry["ts"] = json!(1);
            text.push_str(&entry.to_string());
            text.push('\n');
        }
        let cut = if next() < 0.3 { text.len() - 5 } else { text.len() };
        for part in [&text.as_bytes()[..cut], &text.as_bytes()[cut..]] {
            if part.is_empty() { continue; }
            append(&path, part);
            let expected = full_read(&path);
            for cache in &mut caches {
                let start = expected.len().saturating_sub(cache.limit);
                assert_eq!(cached(cache, &path), expected[start..], "batch {batch}, limit {}", cache.limit);
            }
        }
    }
    assert!(n > RECENT_ENTRIES);
    assert_eq!(caches[3].recent.len(), RECENT_ENTRIES);
    assert_eq!(Transcript::read_recent(&path, 5000), full_read(&path));
}

#[test]
fn append_reads_only_new_bytes_and_retains_unchanged_fields() {
    use serde_json::json;
    let scratch = Scratch::new("incremental");
    let path = scratch.file();
    let mut cache = Transcript::new();
    let original = "{\"id\":\"a\",\"text\":\"first\"}\n{\"id\":\"b\",\"text\":\"second\"}\n";
    fs::write(&path, original).unwrap();
    assert_eq!(cached(&mut cache, &path), full_read(&path));
    fs::write(&path, original.replace("first","FIRST")).unwrap();
    append(&path, b"{\"id\":\"c\",\"text\":\"third\"}\n{\"id\":\"b\",\"done\":true}\n");
    let got = cached(&mut cache, &path);
    assert_eq!(got, vec![json!({"id":"a","text":"first"}), json!({"id":"b","text":"second","done":true}), json!({"id":"c","text":"third"})]);
    assert_eq!(cached(&mut cache, &path), got);
}

#[test]
#[cfg_attr(windows, ignore = "ACH-602: no file identity on Windows, so a rename-over is not noticed")]
fn cache_restarts_on_truncation_replacement_rewrite_and_deletion() {
    let scratch = Scratch::new("replace");
    let path = scratch.file();
    let mut t = Transcript::new();
    let rows = |prefix: &str, count: usize, text: &str| (0..count)
        .map(|i| format!("{{\"id\":\"{prefix}{i}\",\"text\":\"{text}\"}}\n")).collect::<String>();
    fs::write(&path, rows("e",5,"first")).unwrap();
    assert_eq!(cached(&mut t,&path).len(),5);
    fs::write(&path, rows("n",1,"new")).unwrap();
    assert_eq!(cached(&mut t,&path),full_read(&path));
    let other = path.with_extension("next");
    fs::write(&other, rows("r",4,"new")).unwrap();
    fs::rename(other,&path).unwrap();
    let replaced = cached(&mut t,&path);
    assert_eq!(replaced.iter().map(|e| e["id"].as_str().unwrap()).collect::<Vec<_>>(),["r0","r1","r2","r3"]);
    assert_eq!(replaced,full_read(&path));
    // As in the original fixture the old final byte must change, or this is indistinguishable
    // from an append (the same-byte case is covered separately).
    let rewritten = rows("w",6,"rewritten with longer text");
    assert_ne!(rewritten.as_bytes()[t.offset as usize - 1], b'\n');
    fs::write(&path, rewritten).unwrap();
    assert_eq!(cached(&mut t,&path),full_read(&path));
    fs::remove_file(&path).unwrap();
    assert!(cached(&mut t,&path).is_empty());
    assert!(Transcript::read_recent(&path,5000).is_empty());
    append(&path,rows("z",1,"again").as_bytes());
    assert_eq!(cached(&mut t,&path),full_read(&path));
}

#[test]
fn seven_byte_reads_preserve_split_characters_and_a_complete_unterminated_update() {
    let scratch = Scratch::new("chunks");
    let path = scratch.file();
    let mut t = Transcript::with_chunk(7);
    for i in 0..40 {
        append(&path, format!("{{\"id\":\"e{i}\",\"text\":\"é漢字𐍈 {i}\"}}\n").as_bytes());
    }
    assert_eq!(cached(&mut t,&path),full_read(&path));
    append(&path, b"{\"id\":\"e5\",\"text\":\"no newline yet\"}");
    assert_eq!(cached(&mut t,&path),full_read(&path));
    append(&path, "\n{\"id\":\"half\",\"text\":\"é".as_bytes());
    assert_eq!(cached(&mut t,&path),full_read(&path));
}
