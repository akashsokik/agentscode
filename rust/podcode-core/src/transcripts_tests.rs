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
