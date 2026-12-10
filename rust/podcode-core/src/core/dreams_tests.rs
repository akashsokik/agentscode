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

/// A slow model (ACH-361): it tells when it is asked, then answers only once the test lets it, with a
/// reply a dream would record. A dream that was not stopped writes its record then.
struct Thinking {
    entered: tokio::sync::Notify,
    release: tokio::sync::Semaphore,
}

impl Model for Thinking {
    fn run<'a>(&'a self, _request: dreams::dream::ModelRequest<'a>) -> std::pin::Pin<Box<dyn std::future::Future<Output = dreams::Result<dreams::dream::ModelResult>> + Send + 'a>> {
        Box::pin(async move {
            self.entered.notify_one();
            self.release.acquire().await.expect("open").forget();
            Ok(dreams::dream::ModelResult { text: json!({ "diary": "Learned tabs.", "ops": [{ "op": "add", "text": "Use tabs for indentation." }] }).to_string(), tokens: None, cost_usd: None })
        })
    }
}

/// The dream files a run would leave in the agent's home.
fn dream_files(home: &std::path::Path) -> Vec<String> {
    ["dreams.jsonl", "dreams.md", "memory.md", ".dream.lock"].iter().filter(|f| home.join(f).exists()).map(|f| f.to_string()).collect()
}

async fn until_unlocked(home: &std::path::Path) {
    for _ in 0..200 {
        if !home.join(".dream.lock").exists() {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    panic!("the dream's lock was never released");
}

/// ACH-361 (Rhea's B1): under core=rust, dreaming turned off mid-dream, or the agent removed, stops the
/// dream, which writes nothing: no record, no dreams.md, no memory, no profile, as manager.ts aborts it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_dream_stops_and_writes_nothing_when_dreaming_goes_off_or_the_agent_is_removed() {
    let dir = std::env::temp_dir().join(format!("podcode-dreams-abort-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join("transcripts")).unwrap();
    std::fs::write(dir.join("state.json"), r#"{"agents":[{"id":"a1","name":"Ada","instructions":"Build it.","dreaming":true,"createdAt":1}],"projects":[]}"#).unwrap();
    std::fs::write(dir.join("transcripts/a1.jsonl"), "{\"id\":\"u1\",\"kind\":\"user\",\"text\":\"Always use tabs for indentation.\",\"ts\":1}\n").unwrap();
    let model = Arc::new(Thinking { entered: tokio::sync::Notify::new(), release: tokio::sync::Semaphore::new(0) });
    let service = Arc::new(DreamsService::with_model(model.clone()));
    let core = Runtime::boot(&dir, vec![service.clone()]).unwrap();
    let inner = service.inner().expect("started");
    let home = dir.join("agents/a1");

    // Dreaming turned off while the model thinks.
    assert_eq!(inner.dream_now_route("a1").await.unwrap(), json!({ "ok": true }));
    assert_eq!(inner.dream_now_route("a1").await.unwrap_err().status, 409, "the lock is taken before the answer");
    model.entered.notified().await;
    super::super::lifecycle::update_agent(&core, "a1", &json!({ "dreaming": false })).await.unwrap();
    model.release.add_permits(1);
    until_unlocked(&home).await;
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    assert_eq!(dream_files(&home), Vec::<String>::new(), "nothing written");
    let switches: Vec<Value> = std::fs::read_to_string(home.join("dreaming.jsonl")).unwrap().lines().map(|l| serde_json::from_str(l).unwrap()).collect();
    assert_eq!(switches.iter().map(|s| s["on"].clone()).collect::<Vec<_>>(), [json!(false)], "the switch is noted, as dreamer.toggled does");
    assert_eq!(inner.dream_now_route("a1").await.unwrap_err().message, "Dreaming is off for Ada.");

    // The stopped dream never took its answer: take it back, so the next dream waits for its own.
    if let Ok(left) = model.release.try_acquire() { left.forget(); }

    // On again, dreaming; then the agent is removed.
    super::super::lifecycle::update_agent(&core, "a1", &json!({ "dreaming": true })).await.unwrap();
    inner.dream_now_route("a1").await.unwrap();
    model.entered.notified().await;
    super::super::lifecycle::remove_agent(&core, "a1", "keep").await.unwrap();
    model.release.add_permits(1);
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    // Nothing written, in the home (archived away) nor anywhere else in the data folder.
    let written = String::from_utf8_lossy(&std::process::Command::new("find").arg(&dir).args(["-name", "dreams.*", "-o", "-name", "memory.md"]).output().unwrap().stdout).into_owned();
    assert_eq!(written, "", "nothing written for a removed agent");
    assert_eq!(inner.dream_now_route("a1").await.unwrap_err().status, 404, "forgotten here too");
    std::fs::remove_dir_all(&dir).unwrap();
}
