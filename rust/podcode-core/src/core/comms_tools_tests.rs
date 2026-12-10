//! The /api/comms dispatch's tests (ACH-342): the TypeScript manager's trace replayed byte for byte,
//! and what this slice refuses before anything is sent.

use super::*;
use crate::core_runtime::comms::{CommsTokens, TurnHost};
use std::collections::HashMap;

/// The turn loop's part as the TypeScript trace had it: who was in a turn, and whose was the user's.
struct Turns(HashMap<String, (bool, bool)>);
impl TurnHost for Turns {
    fn busy(&self, agent: &str) -> bool { self.0.get(agent).is_some_and(|t| t.0) }
    fn in_user_turn(&self, agent: &str) -> bool { self.0.get(agent).is_some_and(|t| t.1) }
    /// manager.ts servesUser: a turn the user gave it (no conversation started by the user here).
    fn user_turn(&self, agent: &str) -> bool { self.in_user_turn(agent) }
}

/// The comms tokens the turn loop minted, by token.
struct Tokens(HashMap<String, String>);
impl CommsTokens for Tokens {
    fn agent_for(&self, token: &str) -> Option<(String, bool)> { self.0.get(token).map(|id| (id.clone(), false)) }
}

/// A home seeded with `files` (relative path to content, `<ROOT>` for the run's folder), its core
/// booted with no services (the test drives the Mailbox itself), and the folder it stands for.
fn seeded(files: &Map<String, Value>) -> (tempfile::TempDir, String, Arc<Runtime>) {
    let dir = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(dir.path()).unwrap().to_str().unwrap().to_string();
    let data = std::path::Path::new(&root).join(".podcode");
    std::fs::create_dir_all(Path::new(&root).join("app")).unwrap();
    for (rel, text) in files {
        let file = data.join(rel);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, text.as_str().unwrap().replace("<ROOT>", &root)).unwrap();
    }
    let core = Runtime::boot(&data, vec![]).unwrap();
    (dir, root, core)
}

use std::path::Path;

/// The files the golden records, as written now, with the run's folder as `<ROOT>`.
fn written(root: &str, like: &Map<String, Value>, also: &[&str]) -> Map<String, Value> {
    let data = Path::new(root).join(".podcode");
    let mut out = Map::new();
    let mut names: Vec<String> = like.keys().cloned().collect();
    for dir in also {
        if let Ok(entries) = std::fs::read_dir(data.join(dir)) {
            for e in entries.flatten() {
                let name = format!("{dir}/{}", e.file_name().to_string_lossy());
                if name.ends_with(".jsonl") && !names.contains(&name) { names.push(name); }
            }
        }
    }
    names.sort();
    for name in names {
        if let Ok(text) = std::fs::read_to_string(data.join(&name)) { out.insert(name, json!(text.replace(root, "<ROOT>"))); }
    }
    out
}

#[tokio::test]
async fn the_comms_tools_replay_the_typescript_managers_trace_byte_for_byte() {
    let file = concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fixtures/mail/core-comms-golden.json");
    let golden: Value = serde_json::from_str(&std::fs::read_to_string(file).expect("the core-comms golden (tests/coreCommsGolden.test.ts writes it)")).unwrap();
    let (_dir, root, core) = seeded(golden["start"].as_object().unwrap());
    let now = golden["now"].as_f64().unwrap();
    let mut n = 0;
    let comms = Comms::with_clock(Box::new(move || now), Box::new(move || { n += 1; format!("u{n}") }));
    let tokens = golden["tokens"].as_object().unwrap().iter().map(|(id, t)| (t.as_str().unwrap().to_string(), id.clone())).collect();
    comms.set_tokens(Arc::new(Tokens(tokens)));
    let turns = golden["turns"].as_object().unwrap().iter().map(|(id, t)| (id.clone(), (t["busy"] == true, t["userTurn"] == true))).collect();
    comms.set_turn_host(Arc::new(Turns(turns)));
    for (i, step) in golden["steps"].as_array().unwrap().iter().enumerate() {
        let out = match comms.comms_call(&core, None, step["token"].as_str().unwrap(), &step["tool"], &step["args"]).await {
            Ok(v) => json!({ "ok": serde_json::from_str::<Value>(&jsjson::to_string(&v).replace(&root, "<ROOT>")).unwrap() }),
            Err(e) => json!({ "status": e.status, "error": e.message }),
        };
        let label = format!("step {i}: {} {}", step["caller"], step["tool"]);
        assert_eq!(jsjson::to_string(&out), jsjson::to_string(&step["out"]), "{label}: the answer");
        core.flush().await.unwrap();
        let want = step["files"].as_object().unwrap();
        let have = written(&root, want, &["transcripts", "channels"]);
        for (name, text) in want {
            let (a, b) = (have.get(name).and_then(Value::as_str).unwrap_or(""), text.as_str().unwrap_or(""));
            if a != b {
                let at = a.chars().zip(b.chars()).take_while(|(x, y)| x == y).count();
                let around = |s: &str| s.chars().skip(at.saturating_sub(150)).take(400).collect::<String>();
                panic!("{label}: {name} differs at {at}\n rust: {}\n   ts: {}", around(a), around(b));
            }
        }
        let mut names: Vec<_> = want.keys().collect();
        names.sort();
        assert_eq!(have.keys().collect::<Vec<_>>(), names, "{label}: the same files");
    }
}
