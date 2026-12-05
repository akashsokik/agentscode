//! The writer against what TypeScript writes (fixtures/refs-writer/oracle.json, from
//! tests/refsWriterOracle.test.ts), and the single-writer stress test (ACH-309).
use super::*;
use crate::refs::prompt::{refs_text, saw_own_refs, section_key, ProjectLabel, Reader};
use serde_json::json;
use std::collections::{BTreeMap, HashSet};
use std::time::Duration;

fn oracle() -> Value {
    let file = Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/refs-writer/oracle.json");
    serde_json::from_str(&fs::read_to_string(file).unwrap()).unwrap()
}

fn base64(text: &str) -> Vec<u8> {
    let value = |c: u8| match c {
        b'A'..=b'Z' => c - b'A',
        b'a'..=b'z' => c - b'a' + 26,
        b'0'..=b'9' => c - b'0' + 52,
        b'+' => 62,
        b'/' => 63,
        _ => unreachable!(),
    };
    let digits: Vec<u8> = text.bytes().filter(|c| *c != b'=').map(value).collect();
    let mut out = Vec::new();
    for chunk in digits.chunks(4) {
        let n = chunk.iter().enumerate().fold(0u32, |n, (i, d)| n | (u32::from(*d) << (18 - 6 * i)));
        out.extend(n.to_be_bytes()[1..chunk.len()].iter());
    }
    out
}

fn bytes_of(file: &Value) -> Vec<u8> {
    match file.get("text") {
        Some(text) => text.as_str().unwrap().as_bytes().to_vec(),
        None => base64(file["base64"].as_str().unwrap()),
    }
}

fn plant(root: &Path, files: &Value) {
    for (rel, file) in files.as_object().unwrap() {
        let full = root.join(rel);
        fs::create_dir_all(full.parent().unwrap()).unwrap();
        fs::write(full, bytes_of(file)).unwrap();
    }
}

fn snapshot(root: &Path) -> BTreeMap<String, Vec<u8>> {
    fn walk(root: &Path, dir: &Path, out: &mut BTreeMap<String, Vec<u8>>) {
        for entry in fs::read_dir(dir).unwrap().flatten() {
            let path = entry.path();
            if path.is_dir() {
                walk(root, &path, out);
            } else {
                out.insert(path.strip_prefix(root).unwrap().to_string_lossy().replace('\\', "/"), fs::read(&path).unwrap());
            }
        }
    }
    let mut out = BTreeMap::new();
    walk(root, root, &mut out);
    out
}

fn input(v: &Value, key: &str) -> Option<Value> { v.get(key).cloned() }
fn note_input(v: &Value) -> NoteInput {
    NoteInput {
        title: input(v, "title"),
        body: input(v, "body"),
        author: input(v, "author"),
        added_by: v["addedBy"].as_str().unwrap().into(),
        links: input(v, "links"),
        date: input(v, "date"),
        replaces: input(v, "replaces"),
    }
}
fn decision_input(v: &Value) -> DecisionInput {
    DecisionInput {
        title: input(v, "title"),
        decision: input(v, "decision"),
        why: input(v, "why"),
        decided_by: input(v, "decidedBy"),
        added_by: v["addedBy"].as_str().unwrap().into(),
        replaces: input(v, "replaces"),
        links: input(v, "links"),
        date: input(v, "date"),
    }
}
fn outcome<T: serde::Serialize>(result: Result<T>) -> Value {
    match result {
        Ok(v) => json!({ "ok": serde_json::to_value(v).unwrap() }),
        Err(e) => json!({ "error": { "status": e.status, "message": e.message } }),
    }
}

#[tokio::test]
async fn writes_what_typescript_writes() {
    let golden = oracle();
    for case in golden["cases"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let dir = tempfile::tempdir().unwrap();
        plant(dir.path(), &case["files"]);
        let writer = RefsWriter::new(dir.path());
        for (i, op) in case["ops"].as_array().unwrap().iter().enumerate() {
            let code = op["code"].as_str().unwrap_or_default();
            let got = match op["op"].as_str().unwrap() {
                "note" => outcome(writer.add_note(code, &note_input(&op["input"])).await),
                "decision" => outcome(writer.add_decision(code, &decision_input(&op["input"])).await),
                "prepare" => match writer.prepare_note(code, &note_input(&op["input"])).await {
                    Err(e) => json!({ "id": "", "error": { "status": e.status, "message": e.message } }),
                    Ok(prepared) => {
                        let id = prepared.id.clone();
                        let mut out = if op["commit"] == true { outcome(prepared.commit()) } else { json!({ "ok": null }) };
                        out["id"] = json!(id);
                        out
                    }
                },
                "seed" => {
                    let (added, skipped) = writer.seed().await;
                    json!({ "ok": { "added": added, "skipped": skipped } })
                }
                "record" => outcome(writer.record_project(code, op["name"].as_str().unwrap(), op["path"].as_str().unwrap()).await.map(|()| Value::Null)),
                other => panic!("unknown op {other}"),
            };
            assert_eq!(got, case["results"][i], "{name}: op {i}");
        }
        let want: BTreeMap<String, Vec<u8>> = case["after"].as_object().unwrap().iter().map(|(k, v)| (k.clone(), bytes_of(v))).collect();
        let got = snapshot(dir.path());
        assert_eq!(got.keys().collect::<Vec<_>>(), want.keys().collect::<Vec<_>>(), "{name}: files");
        for (rel, bytes) in &want {
            assert_eq!(String::from_utf8_lossy(&got[rel]), String::from_utf8_lossy(bytes), "{name}: {rel}");
            assert_eq!(&got[rel], bytes, "{name}: {rel} bytes");
        }
    }
}

#[test]
fn shows_each_reader_what_typescript_shows() {
    let golden = oracle();
    let prompts = &golden["prompts"];
    let dir = tempfile::tempdir().unwrap();
    plant(dir.path(), &prompts["files"]);
    let files = RefFiles::new(dir.path());
    let projects: Vec<ProjectLabel> = prompts["projects"].as_array().unwrap().iter().map(|p| ProjectLabel { code: p["code"].as_str().unwrap().into(), name: p.get("name").cloned() }).collect();
    for case in prompts["readers"].as_array().unwrap() {
        let reader = match case["reader"]["kind"].as_str().unwrap() {
            "super" => Reader::Super,
            "everywhere" => Reader::Everywhere,
            _ => Reader::Projects(case["reader"]["codes"].as_array().unwrap().iter().map(|c| c.as_str().unwrap().into()).collect()),
        };
        let text = refs_text(&files, &projects, &reader);
        assert_eq!(text, case["text"].as_str().unwrap(), "{reader:?}");
        assert_eq!(section_key(&text), case["key"].as_str().unwrap(), "{reader:?}");
    }
    for lesson in prompts["lessons"].as_array().unwrap() {
        assert_eq!(format!("Lesson: {}", lesson_title(lesson["text"].as_str().unwrap())), lesson["title"].as_str().unwrap());
    }
}

#[test]
fn an_agent_up_to_date_is_not_told_of_its_own_entry() {
    let before = "old index";
    let key = section_key(before);
    // Up to date: the new key replaces the old in place.
    let seen = json!({ "soul": "s", "refs": key, "memory": "m" });
    let next = saw_own_refs(&seen, before, || "new index".into()).unwrap();
    assert_eq!(serde_json::to_string(&next).unwrap(), format!(r#"{{"soul":"s","refs":"{}","memory":"m"}}"#, section_key("new index")));
    // Never shown any, and there was none: added at the end.
    assert_eq!(saw_own_refs(&json!({ "soul": "s" }), "", || "x".into()).unwrap(), json!({ "soul": "s", "refs": section_key("x") }));
    // Behind: it must still be told.
    assert_eq!(saw_own_refs(&json!({ "refs": "stale" }), before, || unreachable!()), None);
    assert_eq!(saw_own_refs(&json!({}), before, || unreachable!()), None);
    // sectionKey is sha256's first 16 hex digits.
    assert_eq!(section_key(""), "e3b0c44298fc1c14");
}

#[test]
fn the_default_date_is_today_in_utc() {
    let dir = tempfile::tempdir().unwrap();
    let files = RefFiles::new(dir.path());
    let entry = files.add_note("ACH", &NoteInput { title: Some(json!("t")), body: Some(json!("b")), author: Some(json!("Ada")), added_by: "Ada".into(), ..Default::default() }).unwrap();
    assert_eq!(entry.date, chrono::Utc::now().format("%Y-%m-%d").to_string());
}

#[tokio::test]
async fn a_dropped_lesson_writes_nothing_and_a_hand_edit_is_refused() {
    let dir = tempfile::tempdir().unwrap();
    let writer = RefsWriter::new(dir.path());
    let lesson = |t: &str| NoteInput { title: Some(json!(t)), body: Some(json!("b")), author: Some(json!("Ada")), added_by: "Ada".into(), date: Some(json!("2026-12-05")), ..Default::default() };
    drop(writer.prepare_note("ACH", &lesson("dropped")).await.unwrap());
    assert!(!dir.path().join("ACH/notes.md").exists());
    // The id it would have had is free again.
    let prepared = writer.prepare_note("ACH", &lesson("kept")).await.unwrap();
    assert_eq!(prepared.id, "ACH-N1");
    // A person adds ACH-N1 by hand while the message is being sent.
    fs::create_dir_all(dir.path().join("ACH")).unwrap();
    fs::write(dir.path().join("ACH/notes.md"), "## ACH-N1  By hand\n").unwrap();
    assert_eq!(prepared.commit().unwrap_err().message, "ACH-N1 was taken before the note was written.");
}

/// Many agents at once on one project: notes, decisions that replace their own last one, and
/// lessons that hold their id across a send that takes the Store. Every id is given once, in
/// order, every lesson keeps the id it was told, and nothing deadlocks.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_adds_never_give_an_id_twice() {
    const AGENTS: usize = 8;
    const ROUNDS: usize = 24;
    let dir = tempfile::tempdir().unwrap();
    let writer = RefsWriter::new(dir.path());
    let store = Arc::new(Mutex::new(0usize));
    let run = async {
        let tasks: Vec<_> = (0..AGENTS)
            .map(|agent| {
                let (writer, store) = (writer.clone(), store.clone());
                tokio::spawn(async move {
                    let mut lessons = Vec::new();
                    let mut last_decision: Option<String> = None;
                    let (mut notes, mut decisions) = (0, 0);
                    for round in 0..ROUNDS {
                        let title = format!("agent {agent} round {round}");
                        match round % 3 {
                            0 => {
                                // A tool call reads the Store first, lets it go, then adds.
                                drop(store.lock().await);
                                writer.add_note("ACH", &NoteInput { title: Some(json!(title)), body: Some(json!("b")), author: Some(json!("A")), added_by: "A".into(), date: Some(json!("2026-12-05")), ..Default::default() }).await.unwrap();
                                notes += 1;
                            }
                            1 => {
                                let entry = writer
                                    .add_decision("ACH", &DecisionInput { title: Some(json!(title)), decision: Some(json!("d")), why: Some(json!("")), decided_by: Some(json!("You")), added_by: "A".into(), date: Some(json!("2026-12-05")), replaces: last_decision.clone().map(Value::String), ..Default::default() })
                                    .await
                                    .unwrap();
                                last_decision = Some(entry.id);
                                decisions += 1;
                            }
                            _ => {
                                let prepared = writer.prepare_note("ACH", &NoteInput { title: Some(json!(format!("Lesson: {title}"))), body: Some(json!("l")), author: Some(json!("A")), added_by: "A".into(), date: Some(json!("2026-12-05")), ..Default::default() }).await.unwrap();
                                // The message is sent: the Store is taken while the lesson waits.
                                {
                                    let mut sent = store.lock().await;
                                    *sent += 1;
                                    tokio::task::yield_now().await;
                                }
                                let id = prepared.id.clone();
                                let entry = prepared.commit().unwrap();
                                assert_eq!(entry.id, id);
                                lessons.push((id, format!("Lesson: {title}")));
                                notes += 1;
                            }
                        }
                    }
                    (lessons, notes, decisions)
                })
            })
            .collect();
        let mut all = Vec::new();
        for task in tasks {
            all.push(task.await.unwrap());
        }
        all
    };
    let results = tokio::time::timeout(Duration::from_secs(60), run).await.expect("the adds deadlocked");
    let (notes, decisions): (usize, usize) = results.iter().fold((0, 0), |(n, d), r| (n + r.1, d + r.2));
    let files = writer.files();
    for (kind, count) in [('N', notes), ('D', decisions)] {
        let entries = files.entries("ACH", kind);
        let ids: HashSet<u32> = entries.iter().map(|e| e.num).collect();
        assert_eq!(entries.len(), count, "{kind}: every add is in the file");
        assert_eq!(ids, (1..=count as u32).collect(), "{kind}: each id once, none skipped");
    }
    let counters: Value = serde_json::from_str(&fs::read_to_string(dir.path().join("ACH/.ids.json")).unwrap()).unwrap();
    assert_eq!(counters, json!({ "D": decisions, "N": notes }));
    // Each agent's chain of decisions: all but its last are replaced.
    let active = files.entries("ACH", 'D').iter().filter(|d| d.current()).count();
    assert_eq!(active, AGENTS);
    let written = files.entries("ACH", 'N');
    for (id, title) in results.iter().flat_map(|r| r.0.iter()) {
        assert_eq!(&written.iter().find(|e| &e.id == id).expect("a lesson's id is in the file").title, title);
    }
}
