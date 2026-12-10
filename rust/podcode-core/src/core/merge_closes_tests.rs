//! The merge closes against TypeScript's (ACH-386): testdata/merge-closes/oracle.mjs runs issueLinks.ts's
//! localMerges and githubMerges on its own SuperStore; this replays each step on the Rust store from the
//! same files, with the same clock and ids, and compares what each step closed and every file after it.

use super::*;
use podcode_core::superstore::Env;
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

struct FakeEnv {
    now: Mutex<f64>,
    ids: AtomicU64,
}

impl Env for FakeEnv {
    fn now_ms(&self) -> f64 { *self.now.lock().unwrap() }
    fn uuid(&self) -> String {
        let n = self.ids.fetch_add(1, Ordering::SeqCst) + 1;
        format!("{n:08x}-0000-4000-8000-{n:012x}")
    }
}

fn files(dir: &std::path::Path) -> BTreeMap<String, String> {
    std::fs::read_dir(dir).unwrap().flatten().map(|e| (e.file_name().to_string_lossy().into_owned(), std::fs::read_to_string(e.path()).unwrap())).collect()
}

#[test]
fn merges_close_issues_as_typescripts_issue_links_close_them() {
    let file = concat!(env!("CARGO_MANIFEST_DIR"), "/testdata/merge-closes/cases.json");
    let cases: Value = serde_json::from_str(&std::fs::read_to_string(file).expect("cases.json (testdata/merge-closes/oracle.mjs writes it)")).unwrap();
    let dir = tempfile::tempdir().unwrap();
    for (name, text) in cases["start"].as_object().unwrap() {
        std::fs::write(dir.path().join(name), text.as_str().unwrap()).unwrap();
    }
    let projects = cases["projects"].as_array().unwrap().clone();
    let codes: Vec<String> = projects.iter().filter_map(|p| p["code"].as_str().map(String::from)).collect();
    let by_project = projects.clone();
    let env = Arc::new(FakeEnv { now: Mutex::new(0.0), ids: AtomicU64::new(cases["ids"].as_u64().unwrap()) });
    let store = SuperStore::new(dir.path(), Arc::new(move |id: &str| by_project.iter().find(|p| p["id"] == id).and_then(|p| p["code"].as_str().map(String::from))), env.clone());
    for (i, (step, want)) in cases["steps"].as_array().unwrap().iter().zip(cases["results"].as_array().unwrap()).enumerate() {
        let now = step["now"].as_f64().unwrap();
        *env.now.lock().unwrap() = now;
        let merged = match step["op"].as_str().unwrap() {
            "local" => local_merges(&store, step["projectId"].as_str().unwrap(), step["records"].as_array().unwrap(), &codes, now),
            _ => github_merges(&store, step["prs"].as_array().unwrap(), &codes, now),
        }
        .unwrap();
        assert_eq!(merged.changed as u64, want["changed"].as_u64().unwrap(), "step {i}: how many it closed");
        let want_files: BTreeMap<String, String> = want["files"].as_object().unwrap().iter().map(|(k, v)| (k.clone(), v.as_str().unwrap().to_string())).collect();
        let have = files(dir.path());
        for (name, text) in &want_files {
            let got = have.get(name).map(String::as_str).unwrap_or("");
            if got != text {
                let at = got.chars().zip(text.chars()).take_while(|(a, b)| a == b).count();
                panic!("step {i}: {name} differs at {at}\n rust: {}\n   ts: {}", got.chars().skip(at.saturating_sub(120)).take(300).collect::<String>(), text.chars().skip(at.saturating_sub(120)).take(300).collect::<String>());
            }
        }
        assert_eq!(have.keys().collect::<Vec<_>>(), want_files.keys().collect::<Vec<_>>(), "step {i}: the same files");
    }
}

/// /^revert\b/i, as JavaScript reads it.
#[test]
fn a_revert_is_the_word_at_the_start() {
    for (text, revert) in [("Revert \"x\"", true), ("revert: y", true), ("REVERT", true), ("Reverted it", false), ("revert_x", false), ("A revert", false), ("", false)] {
        assert_eq!(is_revert(text), revert, "{text:?}");
    }
}
