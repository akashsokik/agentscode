//! tests/fileCache.test.ts, natively (ACH-570): parse-once, the racy window, a missing file, and the
//! read counts of soul.md, memory.md, user.md and the notes through their stores.

use super::*;
use crate::dreams::homes::AgentHomes;
use crate::dreams::profile::{Meta, ProfileStore};
use crate::dreams::{Agent, Runtime};
use crate::refs::writer::{NoteInput, RefFiles};
use serde_json::json;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, SystemTime};

/// Makes a file look written `seconds` ago, as a file is between prompts.
fn aged(file: &Path, seconds: u64) {
    let handle = std::fs::OpenOptions::new().write(true).open(file).unwrap();
    handle.set_modified(SystemTime::now() - Duration::from_secs(seconds)).unwrap();
}
fn age(file: &Path) { aged(file, 60) }

/// A parser that counts its calls.
struct Counted(AtomicUsize);
impl Counted {
    fn new() -> Self { Self(AtomicUsize::new(0)) }
    fn parse(&self, text: &str) -> Vec<String> {
        self.0.fetch_add(1, Ordering::SeqCst);
        text.split('\n').map(str::to_string).collect()
    }
    fn parses(&self) -> usize { self.0.load(Ordering::SeqCst) }
}

#[test]
fn a_file_is_parsed_once_while_it_is_unchanged_and_again_after_any_write_replaced_in_place_or_the_same_size() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("notes.md");
    std::fs::write(&file, "one\ntwo\n").unwrap();
    age(&file);
    let cache = FileCache::new();
    let p = Counted::new();
    assert_eq!(*cache.read(&file, |t| p.parse(t)).unwrap(), ["one", "two", ""]);
    cache.read(&file, |t| p.parse(t)).unwrap();
    cache.read(&file, |t| p.parse(t)).unwrap();
    assert_eq!(p.parses(), 1, "unchanged: parsed once");
    assert_eq!(cache.reads(&file), 1, "and read once");

    // Replaced (a new inode), as atomic writers do.
    let tmp = dir.path().join("notes.md.tmp");
    std::fs::write(&tmp, "three\n").unwrap();
    std::fs::rename(&tmp, &file).unwrap();
    age(&file);
    assert_eq!(*cache.read(&file, |t| p.parse(t)).unwrap(), ["three", ""]);
    assert_eq!(p.parses(), 2);

    // In place, the same size: only the time moved.
    std::fs::write(&file, "THREE\n").unwrap();
    aged(&file, 30);
    assert_eq!(*cache.read(&file, |t| p.parse(t)).unwrap(), ["THREE", ""]);
    assert_eq!(p.parses(), 3);
    cache.read(&file, |t| p.parse(t)).unwrap();
    assert_eq!(p.parses(), 3);

    // forget drops it, for a writer that writes in place.
    cache.forget(&file);
    cache.read(&file, |t| p.parse(t)).unwrap();
    assert_eq!(p.parses(), 4);
}

#[test]
fn a_file_modified_within_the_racy_window_is_read_again_next_time_so_a_coarse_mtime_never_hides_a_write() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("soul.md");
    std::fs::write(&file, "x").unwrap();
    let mtime = file_stamp(&file).unwrap().mtime_ms;
    let now = Arc::new(Mutex::new(mtime + RACY_MS - 1.0));
    let clock = now.clone();
    let cache = FileCache::with_clock(move || *clock.lock().unwrap());
    let p = Counted::new();
    cache.read(&file, |t| p.parse(t)).unwrap();
    cache.read(&file, |t| p.parse(t)).unwrap();
    assert_eq!(p.parses(), 2, "too fresh to keep");
    *now.lock().unwrap() = mtime + RACY_MS;
    cache.read(&file, |t| p.parse(t)).unwrap();
    cache.read(&file, |t| p.parse(t)).unwrap();
    assert_eq!(p.parses(), 3, "kept once it settled");
    assert!(!settled(mtime, mtime + RACY_MS - 1.0) && settled(mtime, mtime + RACY_MS));
}

#[test]
fn a_missing_file_is_the_read_error_or_the_value_passed_for_it_and_what_is_returned_is_shared_not_copied() {
    let dir = tempfile::tempdir().unwrap();
    let cache = FileCache::new();
    let nope = dir.path().join("nope.md");
    assert_eq!(cache.read(&nope, str::to_string).unwrap_err().kind(), io::ErrorKind::NotFound);
    // With a value for a missing file: that value, and the file is not even tried.
    let before = cache.reads(&nope);
    assert_eq!(*cache.read_or(&nope, |t| vec![t.to_string()], Vec::new).unwrap(), Vec::<String>::new());
    assert_eq!(cache.reads(&nope), before, "not even tried");
    assert_eq!(file_stamp(&nope), None);

    // What is kept cannot be changed by a caller: every caller holds the same value, behind an Arc.
    let file = dir.path().join("list.json");
    std::fs::write(&file, r#"[{"a":[1]}]"#).unwrap();
    age(&file);
    let parse = |text: &str| serde_json::from_str::<serde_json::Value>(text).unwrap();
    let first = cache.read(&file, parse).unwrap();
    let second = cache.read(&file, parse).unwrap();
    assert!(Arc::ptr_eq(&first, &second), "one parsed value for both callers");
    assert_eq!(*second, json!([{ "a": [1] }]));
    // The same file asked for as another type is parsed again, never handed over as the wrong one.
    assert_eq!(*cache.read(&file, |text| text.len()).unwrap(), 11);
    // A file that went away gives the missing value, and nothing of it is kept.
    std::fs::remove_file(&file).unwrap();
    assert_eq!(*cache.read_or(&file, parse, || json!(null)).unwrap(), json!(null));
}

struct Clock;
impl Runtime for Clock {
    fn now(&self) -> i64 { SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).unwrap().as_millis() as i64 }
    fn uuid(&self) -> String {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        format!("{:08x}-0000-4000-8000-000000000000", 0x0a11_ce00 + NEXT.fetch_add(1, Ordering::SeqCst))
    }
}

#[test]
fn soul_and_memory_are_read_once_per_version_with_hand_edits_and_the_apps_own_writes_seen_at_once() {
    let dir = tempfile::tempdir().unwrap();
    let homes = AgentHomes::new(dir.path().to_path_buf(), Arc::new(Clock));
    let agent = Agent { id: "k1".into(), name: "Kit".into(), instructions: "Be brief.".into() };
    let home = homes.ensure(&agent).unwrap();
    let soul = home.join("soul.md");
    age(&soul);
    let reads = |file: &Path| shared().reads(file);
    let before = reads(&soul);
    assert_eq!(homes.read_soul(&agent).unwrap(), "Be brief.");
    assert_eq!(homes.read_soul(&agent).unwrap(), "Be brief.");
    assert_eq!(reads(&soul) - before, 1, "one read for two prompts");

    // A hand edit (in place) shows on the next prompt.
    std::fs::write(&soul, "Be thorough.\n").unwrap();
    assert_eq!(homes.read_soul(&agent).unwrap(), "Be thorough.");
    // The app's own write too, even within the same mtime tick.
    homes.write_soul(&agent, "Be kind.").unwrap();
    assert_eq!(homes.read_soul(&agent).unwrap(), "Be kind.");

    homes.remember(&agent, &json!("The build runs on port 4320."), &json!("Found it."), None).unwrap();
    let memory = home.join("memory.md");
    age(&memory);
    let before = reads(&memory);
    assert_eq!(homes.memory(&agent).unwrap().len(), 1);
    assert_eq!(homes.memory(&agent).unwrap().len(), 1);
    assert_eq!(reads(&memory) - before, 1, "one read for two prompts");
    homes.remember(&agent, &json!("Tests run through heavy.mjs."), &json!("Found it."), None).unwrap();
    let texts = |homes: &AgentHomes| homes.memory(&agent).unwrap().into_iter().map(|e| e.text).collect::<Vec<_>>();
    assert_eq!(texts(&homes), ["The build runs on port 4320.", "Tests run through heavy.mjs."]);
    let first = homes.memory(&agent).unwrap().remove(0);
    homes.forget(&agent, &first.id).unwrap();
    assert_eq!(texts(&homes), ["Tests run through heavy.mjs."]);
    // A store made anew for the next prompt shares what is kept.
    age(&memory);
    let again = AgentHomes::new(dir.path().to_path_buf(), Arc::new(Clock));
    texts(&again);
    let before = reads(&memory);
    texts(&AgentHomes::new(dir.path().to_path_buf(), Arc::new(Clock)));
    assert_eq!(reads(&memory), before, "a new store for the next prompt reads nothing");
}

#[test]
fn user_md_and_the_notes_and_decisions_are_read_once_per_version_with_writes_and_hand_edits_seen_at_once() {
    let dir = tempfile::tempdir().unwrap();
    let profile = ProfileStore::new(dir.path().to_path_buf(), Arc::new(Clock));
    profile.add(&json!("Prefers short replies."), &json!("They said so."), Meta::default()).unwrap();
    let user_md = dir.path().join("user.md");
    age(&user_md);
    let refs = RefFiles::new(dir.path().join("projects"));
    let note = |title: &str| NoteInput { title: Some(json!(title)), body: Some(json!(format!("{title}, in full."))), author: Some(json!("Cy")), added_by: "Cy".into(), ..Default::default() };
    refs.add_note("ACM", &note("First")).unwrap();
    let notes = refs.root.join("ACM").join("notes.md");
    age(&notes);
    let reads = |file: &Path| shared().reads(file);

    let before = reads(&user_md);
    profile.entries();
    profile.entries();
    assert_eq!(reads(&user_md) - before, 1);
    let mut text = std::fs::read_to_string(&user_md).unwrap();
    text.push_str("\n## 0123abcd (2026-12-05T17:00:00Z)\nLikes flat UIs.\nWhy: Said so.\n");
    std::fs::write(&user_md, text).unwrap();
    assert!(profile.entries().iter().any(|e| e.text == "Likes flat UIs."), "a hand edit shows");
    profile.add(&json!("Works late."), &json!("Seen."), Meta::default()).unwrap();
    assert!(profile.entries().iter().any(|e| e.text == "Works late."));

    let ids = |kind: char| refs.entries("ACM", kind).into_iter().map(|e| e.id).collect::<Vec<_>>();
    let before = reads(&notes);
    assert_eq!(ids('N'), ["ACM-N1"]);
    refs.entries("ACM", 'N');
    crate::refs::prompt::index(&refs, "ACM");
    assert_eq!(reads(&notes) - before, 1, "the prompt index and the list share one read");
    refs.add_note("ACM", &note("Second")).unwrap();
    assert_eq!(ids('N'), ["ACM-N1", "ACM-N2"]);
    assert_eq!(ids('D'), Vec::<String>::new(), "no decisions file yet");
}
