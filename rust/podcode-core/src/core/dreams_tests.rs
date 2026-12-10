//! The dreams service's own pieces; the routes are proved end to end by the contracts
//! (tests/contract/memory.test.ts, userProfile.test.ts, dreams.test.ts, walkthroughs.test.ts),
//! which run against TypeScript and against this core.

use super::*;
use std::path::PathBuf;

#[test]
fn a_transcript_reads_as_typescripts_store_reads_it() {
    let dir = std::env::temp_dir().join(format!("podcode-dreams-transcript-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join("a.jsonl");
    std::fs::write(&file, "{\"id\":\"1\",\"text\":\"one\"}\n{\"id\":\"2\",\"text\":\"two\"}\n{\"id\":\"1\",\"text\":\"one, edited\"}\n{\"id\":\"3\",\"te").unwrap();
    let entries = read_transcript(&file);
    assert_eq!(entries, vec![json!({ "id": "1", "text": "one, edited" }), json!({ "id": "2", "text": "two" })]);
    assert!(read_transcript(&dir.join("missing.jsonl")).is_empty());
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn ids_are_version_4_uuids() {
    let id = dreams::Runtime::uuid(&SystemClock);
    assert_eq!(id.len(), 36);
    assert_eq!(&id[14..15], "4");
    assert!(matches!(&id[19..20], "8" | "9" | "a" | "b"));
    assert_ne!(id, dreams::Runtime::uuid(&SystemClock));
}

fn booted(name: &str) -> (PathBuf, Arc<Runtime>, Arc<Inner>) {
    let dir = std::env::temp_dir().join(format!("podcode-dreams-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("state.json"), r#"{"agents":[{"id":"a1","name":"Ada","instructions":"Build it."}],"projects":[]}"#).unwrap();
    let service = Arc::new(DreamsService::default());
    let core = Runtime::boot(&dir, vec![service.clone()]).unwrap();
    let inner = service.inner().expect("started");
    (dir, core, inner)
}

fn ada() -> Agent {
    Agent { id: "a1".into(), name: "Ada".into(), instructions: "Build it.".into() }
}

#[test]
fn the_tools_remember_and_forget_in_the_agents_memory() {
    let (dir, _core, inner) = booted("tools");
    let first = inner.remember(&ada(), &json!("Tests live in spec/."), &json!("The user said so.")).unwrap();
    assert!(first.added);
    let again = inner.remember(&ada(), &json!("Tests live in spec/."), &Value::Null).unwrap();
    assert!(!again.added, "the same text is not added twice");
    let memory = std::fs::read_to_string(dir.join("agents/a1/memory.md")).unwrap();
    assert!(memory.contains("Tests live in spec/."));
    inner.forget(&ada(), &first.entry.id).unwrap();
    assert_eq!(inner.forget(&ada(), &first.entry.id).unwrap_err().status, 404);
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn an_agent_unlearns_only_what_it_taught_the_profile() {
    let (dir, _core, inner) = booted("profile");
    let learned = inner.learn(&ada(), &json!("Prefers short replies."), &Value::Null).unwrap();
    assert!(learned.added);
    assert!(std::fs::read_to_string(dir.join("user.md")).unwrap().contains("Prefers short replies."));
    let bo = Agent { id: "b2".into(), name: "Bo".into(), instructions: String::new() };
    assert_eq!(inner.unlearn(&bo, &learned.entry.id).unwrap_err().status, 403);
    assert_eq!(inner.unlearn(&ada(), "nope").unwrap_err().status, 404);
    inner.unlearn(&ada(), &learned.entry.id).unwrap();
    assert!(!std::fs::read_to_string(dir.join("user.md")).unwrap_or_default().contains("Prefers short replies."));
    std::fs::remove_dir_all(&dir).unwrap();
}

/// A note (undo, the soul proposal) is the core's addEntry: written by the core Store once the
/// route applies it, as one JSON.stringify line in addEntry's key order (ACH-342).
#[tokio::test]
async fn a_note_goes_through_the_core_store_as_add_entry_writes_it() {
    let (dir, _core, inner) = booted("note");
    inner.host.note("a1", "Undid the dream from this morning.");
    let file = dir.join("transcripts").join("a1.jsonl");
    assert!(!file.exists(), "nothing written until the route applies it");
    inner.apply_effects().await;
    let text = std::fs::read_to_string(&file).unwrap();
    assert_eq!(text.lines().count(), 1);
    let entry: Value = serde_json::from_str(text.trim_end()).unwrap();
    assert_eq!(entry.as_object().unwrap().keys().collect::<Vec<_>>(), ["id", "kind", "text", "agentId", "ts"]);
    assert_eq!((entry["kind"].as_str(), entry["text"].as_str(), entry["agentId"].as_str()), (Some("system"), Some("Undid the dream from this morning."), Some("a1")));
    assert!(entry["ts"].is_u64() && text.ends_with("}\n"), "a whole-number time, as JSON.stringify writes it: {text}");
    std::fs::remove_dir_all(&dir).unwrap();
}
