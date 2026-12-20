//! The engine handoff, whereabouts and worktrees against TypeScript's own (testdata/turns/b_oracle.mjs).

use super::handoff::{handoff_body, handoff_note, last_session, switched_text, Held};
use super::whereabouts::{command_paths, locate, tool_paths, Place};
#[cfg(unix)]
use super::worktrees::{create_worktree, remove_worktree, Worktree};
use crate::js;
use serde_json::Value;
#[cfg(unix)]
use std::path::{Path, PathBuf};

fn cases() -> Value {
    js::parse(include_str!("../../testdata/turns/b_cases.json")).expect("b_cases.json")
}

fn s(v: &Value, k: &str) -> String {
    v.get(k).and_then(Value::as_str).unwrap_or_default().to_string()
}

#[test]
fn handoffs_and_notes_match_typescript() {
    let c = cases();
    for (n, case) in c["handoff"].as_array().unwrap().iter().enumerate() {
        let input = &case["input"];
        let entries = input["entries"].as_array().cloned().unwrap_or_default();
        let session: Vec<Value> = last_session(&entries).iter().map(|e| e["id"].clone()).collect();
        assert_eq!(Value::Array(session), case["session"], "case {n}: the last session");
        let held: Vec<Held> = input.get("held").and_then(Value::as_array).into_iter().flatten().map(|h| Held { key: s(h, "key"), title: s(h, "title"), status: s(h, "status") }).collect();
        let body = handoff_body(&entries, input.get("lastSummary").and_then(Value::as_str), &held, input.get("branch").and_then(Value::as_str));
        assert_eq!(body, case["body"].as_str().unwrap(), "case {n}: the body");
    }
    for note in c["notes"].as_array().unwrap() {
        assert_eq!(handoff_note(&s(note, "from"), &s(note, "to"), &s(note, "body")), s(note, "note"));
        assert_eq!(switched_text(&s(note, "to")), s(note, "switched"));
    }
}

// TypeScript's answers were recorded on POSIX paths; Windows' rules are tested in
// tests/ach602_whereabouts.rs and engine_host::nodepath (ACH-602).
#[cfg_attr(windows, ignore = "POSIX-recorded answers; Windows rules are tested in tests/ach602_whereabouts.rs")]
#[test]
fn whereabouts_match_typescript() {
    let c = cases();
    for case in c["commands"].as_array().unwrap() {
        let got = command_paths(&s(case, "command"), &s(case, "cwd"), Some(&s(case, "home")));
        assert_eq!(serde_json::json!(got), case["paths"], "command {:?}", s(case, "command"));
    }
    for case in c["tools"].as_array().unwrap() {
        let got = tool_paths(&s(case, "name"), case["input"].as_object().unwrap(), &s(case, "cwd"), Some("/Users/me"));
        assert_eq!(serde_json::json!(got), case["paths"], "tool {} {}", s(case, "name"), case["input"]);
    }
    let places: Vec<Place> = c["places"].as_array().unwrap().iter().map(|p| Place { root: s(p, "root"), project_id: s(p, "projectId"), branch: p.get("branch").and_then(Value::as_str).map(str::to_string), agent_id: p.get("agentId").and_then(Value::as_str).map(str::to_string) }).collect();
    for case in c["locate"].as_array().unwrap() {
        let got = locate(&s(case, "target"), &places).map(|p| p.root.clone());
        let want = case["place"].get("root").and_then(Value::as_str).map(str::to_string);
        assert_eq!(got, want, "locate {}", s(case, "target"));
    }
}

#[test]
fn worktree_names_hash_as_node_does() {
    for case in cases()["sha1s"].as_array().unwrap() {
        use sha1::{Digest, Sha1};
        let hex: String = Sha1::digest(s(case, "text").as_bytes()).iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(hex, s(case, "hex"));
    }
}

/// The oracle's repository, built the same way: same files, identity and dates, so the same commits.
#[cfg(unix)]
fn setup(root: &Path, script: &[Value], env: &serde_json::Map<String, Value>) {
    for step in script {
        let a: Vec<String> = step.as_array().unwrap().iter().map(|v| v.as_str().unwrap().to_string()).collect();
        match a[0].as_str() {
            "mkdir" => std::fs::create_dir_all(root.join(&a[1])).unwrap(),
            "write" => std::fs::write(root.join(&a[1]), &a[2]).unwrap(),
            _ => {
                let mut cmd = std::process::Command::new("git");
                cmd.args(&a[2..]).current_dir(root.join(&a[1]));
                for (k, v) in env {
                    cmd.env(k, v.as_str().unwrap());
                }
                assert!(cmd.output().unwrap().status.success(), "setup {a:?}");
            }
        }
    }
}

// TypeScript recorded these paths on POSIX ($ROOT/wt/...). On Windows the same worktrees have drive
// letters and backslashes, and GIT_CONFIG_GLOBAL=/dev/null names no file, so the replay runs on Unix only.
#[cfg(unix)]
#[test]
fn worktrees_match_typescript() {
    let c = cases();
    let wt = &c["worktrees"];
    let root = std::env::temp_dir().join(format!("podcode-wt-rust-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&root).unwrap();
    setup(&root, wt["setup"].as_array().unwrap(), wt["gitEnv"].as_object().unwrap());
    let real = std::fs::canonicalize(&root).unwrap();
    let (real_s, root_s) = (real.to_string_lossy().into_owned(), root.to_string_lossy().into_owned());
    let norm = |text: &str| -> String {
        let t = text.replace(&real_s, "$ROOT").replace(&root_s, "$ROOT");
        let hash = regex::Regex::new("repo-[0-9a-f]{6}").unwrap();
        let rand = regex::Regex::new("(agent[/-]ada-lovelace-)[0-9a-f]{4}").unwrap();
        rand.replace_all(&hash.replace_all(&t, "repo-HASH"), "${1}XXXX").into_owned()
    };
    let mut made: Vec<Worktree> = Vec::new();
    let mut failures = Vec::new();
    for (n, step) in wt["steps"].as_array().unwrap().iter().enumerate() {
        let a = step["args"].as_array().unwrap();
        let key = made.first().map(|w| Path::new(&w.path).parent().unwrap().file_name().unwrap().to_string_lossy().into_owned()).unwrap_or_default();
        let at = |p: &str| -> PathBuf {
            let wt0 = made.first().map(|w| Path::new(&w.path).strip_prefix(&root).or_else(|_| Path::new(&w.path).strip_prefix(&real)).unwrap().to_string_lossy().into_owned()).unwrap_or_default();
            root.join(p.replace("@KEY", &key).replace("@WT0", &wt0))
        };
        let got: Result<Value, super::TurnError> = match step["op"].as_str().unwrap() {
            "create" => create_worktree(&at(a[0].as_str().unwrap()), a[1].as_str().unwrap(), a[2].as_str(), &root.join("wt")).map(|w| {
                let v = w.json();
                made.push(w);
                v
            }),
            "remove" => remove_worktree(&made[a[0].as_u64().unwrap() as usize], a[1].as_bool().unwrap()).map(|()| Value::Null),
            "mkdir" => {
                std::fs::create_dir_all(at(a[0].as_str().unwrap())).unwrap();
                Ok(Value::Null)
            }
            _ => {
                std::fs::write(at(a[0].as_str().unwrap()), a[1].as_str().unwrap()).unwrap();
                Ok(Value::Null)
            }
        };
        let (mine, want) = match (&got, step.get("value"), step.get("error")) {
            (Ok(v), Some(w), _) => (norm(&js::stringify(v)), js::stringify(w)),
            (Err(e), _, Some(w)) => (format!("{} {}", e.status, norm(&e.message)), format!("{} {}", w["status"], s(w, "message"))),
            _ => (format!("{got:?}"), js::stringify(step)),
        };
        if mine != want {
            failures.push(format!("step {n} ({}): {mine}\n  where TypeScript gave {want}", step["op"]));
        }
        let exists: Vec<bool> = made.iter().map(|w| Path::new(&w.path).exists()).collect();
        if serde_json::json!(exists) != step["exists"] {
            failures.push(format!("step {n}: worktrees exist {exists:?} where TypeScript had {}", step["exists"]));
        }
    }
    let _ = std::fs::remove_dir_all(&root);
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}
