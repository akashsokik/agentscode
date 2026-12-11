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
/// reply a dream would record, so a dream that was not stopped writes its record then. A run dropped
/// before it answered (the dream aborted) is counted: that is the abort itself (ACH-443).
struct Thinking {
    entered: tokio::sync::Notify,
    release: tokio::sync::Semaphore,
    dropped: std::sync::atomic::AtomicUsize,
}

/// Counts its run as dropped unless the run answered.
struct Unanswered<'a>(&'a std::sync::atomic::AtomicUsize, bool);

impl Drop for Unanswered<'_> {
    fn drop(&mut self) {
        if !self.1 {
            self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        }
    }
}

impl Model for Thinking {
    fn run<'a>(&'a self, _request: dreams::dream::ModelRequest<'a>) -> std::pin::Pin<Box<dyn std::future::Future<Output = dreams::Result<dreams::dream::ModelResult>> + Send + 'a>> {
        Box::pin(async move {
            let mut unanswered = Unanswered(&self.dropped, false);
            self.entered.notify_one();
            self.release.acquire().await.expect("open").forget();
            unanswered.1 = true;
            Ok(dreams::dream::ModelResult { text: json!({ "diary": "Learned tabs.", "ops": [{ "op": "add", "text": "Use tabs for indentation." }] }).to_string(), tokens: None, cost_usd: None })
        })
    }
}

/// Every file under `dir` a dream would write (dreams.jsonl, dreams.md, memory.md), by a walk of the
/// folder: the same on every platform.
fn dream_files(dir: &std::path::Path) -> Vec<String> {
    let mut found = Vec::new();
    let mut folders = vec![dir.to_path_buf()];
    while let Some(folder) = folders.pop() {
        let Ok(entries) = std::fs::read_dir(&folder) else { continue };
        for entry in entries.flatten() {
            let path = entry.path();
            if entry.file_type().is_ok_and(|t| t.is_dir()) {
                folders.push(path);
            } else if path.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.starts_with("dreams.") || n == "memory.md") {
                found.push(path.strip_prefix(dir).unwrap_or(&path).to_string_lossy().into_owned());
            }
        }
    }
    found.sort();
    found
}

/// Waits up to two seconds for `done`, else fails with `what`.
async fn wait_for(what: &str, mut done: impl FnMut() -> bool) {
    for _ in 0..200 {
        if done() {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    panic!("{what}");
}

/// ACH-361 (Rhea's B1) and ACH-443: under core=rust, dreaming turned off mid-dream, or the agent
/// removed, aborts the dream at once (the model's run is dropped and the lock released, before it could
/// answer), and nothing is written: no record, no dreams.md, no memory, as manager.ts aborts it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_dream_stops_and_writes_nothing_when_dreaming_goes_off_or_the_agent_is_removed() {
    use std::sync::atomic::Ordering;
    let dir = std::env::temp_dir().join(format!("podcode-dreams-abort-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join("transcripts")).unwrap();
    std::fs::write(dir.join("state.json"), r#"{"agents":[{"id":"a1","name":"Ada","instructions":"Build it.","dreaming":true,"createdAt":1}],"projects":[]}"#).unwrap();
    std::fs::write(dir.join("transcripts/a1.jsonl"), "{\"id\":\"u1\",\"kind\":\"user\",\"text\":\"Always use tabs for indentation.\",\"ts\":1}\n").unwrap();
    let model = Arc::new(Thinking { entered: tokio::sync::Notify::new(), release: tokio::sync::Semaphore::new(0), dropped: Default::default() });
    let service = Arc::new(DreamsService::with_model(model.clone()));
    let core = Runtime::boot(&dir, vec![service.clone()]).unwrap();
    let inner = service.inner().expect("started");
    let home = dir.join("agents/a1");

    // Dreaming turned off while the model thinks: the dream is aborted at once, its lock released,
    // before the model could answer.
    assert_eq!(inner.dream_now_route("a1").await.unwrap(), json!({ "ok": true }));
    assert_eq!(inner.dream_now_route("a1").await.unwrap_err().status, 409, "the lock is taken before the answer");
    model.entered.notified().await;
    super::super::lifecycle::update_agent(&core, "a1", &json!({ "dreaming": false })).await.unwrap();
    wait_for("dreaming off did not abort the dream", || model.dropped.load(Ordering::SeqCst) == 1).await;
    wait_for("the dream's lock was never released", || !home.join(".dream.lock").exists()).await;
    // Its answer would come now: nobody takes it, and nothing is written.
    model.release.add_permits(1);
    assert_eq!(dream_files(&dir), Vec::<String>::new(), "nothing written");
    assert_eq!(model.release.available_permits(), 1, "no dream asked for the answer");
    let switches: Vec<Value> = std::fs::read_to_string(home.join("dreaming.jsonl")).unwrap().lines().map(|l| serde_json::from_str(l).unwrap()).collect();
    assert_eq!(switches.iter().map(|s| s["on"].clone()).collect::<Vec<_>>(), [json!(false)], "the switch is noted, as dreamer.toggled does");
    assert_eq!(inner.dream_now_route("a1").await.unwrap_err().message, "Dreaming is off for Ada.");
    if let Ok(left) = model.release.try_acquire() { left.forget(); }

    // On again, dreaming; then the agent is removed: aborted at once as well.
    super::super::lifecycle::update_agent(&core, "a1", &json!({ "dreaming": true })).await.unwrap();
    inner.dream_now_route("a1").await.unwrap();
    model.entered.notified().await;
    super::super::lifecycle::remove_agent(&core, "a1", "keep").await.unwrap();
    wait_for("removing the agent did not abort the dream", || model.dropped.load(Ordering::SeqCst) == 2).await;
    model.release.add_permits(1);
    // Nothing written, in the home (archived away) nor anywhere else in the data folder.
    assert_eq!(dream_files(&dir), Vec::<String>::new(), "nothing written for a removed agent");
    assert_eq!(model.release.available_permits(), 1, "no dream asked for the answer");
    assert_eq!(inner.dream_now_route("a1").await.unwrap_err().status, 404, "forgotten here too");
    std::fs::remove_dir_all(&dir).unwrap();
}

/// A model that answers every dream with one reply.
struct Answers(String);

impl Model for Answers {
    fn run<'a>(&'a self, _request: dreams::dream::ModelRequest<'a>) -> std::pin::Pin<Box<dyn std::future::Future<Output = dreams::Result<dreams::dream::ModelResult>> + Send + 'a>> {
        Box::pin(async move { Ok(dreams::dream::ModelResult { text: self.0.clone(), tokens: None, cost_usd: None }) })
    }
}

/// The events of one type a hub client has been sent so far.
fn events_of(rx: &mut tokio::sync::mpsc::UnboundedReceiver<String>, kind: &str) -> Vec<Value> {
    let mut found = Vec::new();
    while let Ok(text) = rx.try_recv() {
        let event: Value = serde_json::from_str(&text).unwrap();
        if event["type"] == kind {
            found.push(event);
        }
    }
    found
}

/// ACH-544: after a dream that changed memory, what two agents with dreaming on both remember is
/// offered for the profile, once, and the app is told (manager.ts dreamed -> promote). An agent with
/// dreaming off takes no part.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_dream_that_changed_memory_offers_what_two_agents_both_remember() {
    let dir = std::env::temp_dir().join(format!("podcode-dreams-promote-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join("transcripts")).unwrap();
    std::fs::write(dir.join("state.json"), r#"{"agents":[{"id":"a1","name":"Ada","instructions":"","dreaming":true,"createdAt":1},{"id":"n1","name":"Nova","instructions":"","dreaming":true,"createdAt":2},{"id":"c1","name":"Cy","instructions":"","dreaming":false,"createdAt":3}],"projects":[]}"#).unwrap();
    std::fs::write(dir.join("transcripts/a1.jsonl"), "{\"id\":\"u1\",\"kind\":\"user\",\"text\":\"Never use emojis in any reply.\",\"ts\":1}\n").unwrap();
    let reply = json!({ "memory": [{ "op": "add", "text": "Never use emojis in any reply.", "evidence": ["d1"] }], "user": [], "diary": "No emojis." });
    let service = Arc::new(DreamsService::with_model(Arc::new(Answers(reply.to_string()))));
    let core = Runtime::boot(&dir, vec![service.clone()]).unwrap();
    let inner = service.inner().expect("started");
    let agent = |id: &str, name: &str| Agent { id: id.into(), name: name.into(), instructions: String::new() };
    inner.remember(&agent("n1", "Nova"), &json!("The user wants no emojis in replies."), &Value::Null).unwrap();
    inner.remember(&agent("n1", "Nova"), &json!("Releases go out on Fridays."), &Value::Null).unwrap();
    inner.remember(&agent("c1", "Cy"), &json!("No emojis in replies, the user said."), &Value::Null).unwrap();
    let (_client, mut rx) = core.hub.join(None);

    inner.dream_now_route("a1").await.unwrap();
    wait_for("the dream offered no promotion", || !inner.host.profile.proposals().is_empty()).await;
    let proposals = inner.host.profile.proposals();
    assert_eq!(proposals.len(), 1, "only the shared fact");
    assert_eq!(proposals[0]["kind"], "promotion");
    assert_eq!(proposals[0]["text"], "Never use emojis in any reply.", "worded as the shortest source");
    assert_eq!(proposals[0]["from"], "Ada, Nova");
    assert_eq!(proposals[0]["sources"].as_array().unwrap().iter().map(|s| s["agentName"].clone()).collect::<Vec<_>>(), [json!("Ada"), json!("Nova")], "Cy has dreaming off");
    wait_for("the app was not told of the proposal", || events_of(&mut rx, "profile").iter().any(|e| e["profile"]["proposals"].as_array().is_some_and(|p| p.len() == 1))).await;

    // Offered once: asked again, nothing is added.
    inner.promote().await;
    assert_eq!(inner.host.profile.proposals().len(), 1);
    // A rejected promotion is not offered again.
    inner.host.profile.decide(proposals[0]["id"].as_str().unwrap(), false).unwrap();
    inner.promote().await;
    assert!(inner.host.profile.proposals().is_empty());
    std::fs::remove_dir_all(&dir).unwrap();
}

/// ACH-544: a hand edit of user.md, found when the profile is read for a prompt, is sent to the app
/// (manager.readProfile). The first read, and a read that finds nothing changed, send nothing.
#[tokio::test]
async fn a_hand_edit_of_user_md_found_at_a_prompt_is_sent_to_the_app() {
    let (dir, core, inner) = booted("hand-edit");
    let (_client, mut rx) = core.hub.join(None);
    let control = core.dreams().expect("the dreams control");
    let read = || control.profile_read(&inner.host.profile.entries());
    read();
    assert!(events_of(&mut rx, "profile").is_empty(), "the first read has nothing to compare with");
    let entry = Entry { id: "abcd1234".into(), text: "Prefers British spelling.".into(), why: None, created_at: 1_794_218_400_000, agent_id: None, from: None, dream_id: None };
    std::fs::write(dir.join("user.md"), dreams::profile::render_profile(&[entry])).unwrap();
    read();
    let sent = events_of(&mut rx, "profile");
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0]["profile"]["entries"][0]["id"], "abcd1234");
    read();
    assert!(events_of(&mut rx, "profile").is_empty(), "sent once");
    // A change made in the app is not a hand edit: its own event is the only one.
    inner.learn(&ada(), &json!("Keep replies short."), &Value::Null).unwrap();
    assert_eq!(events_of(&mut rx, "profile").len(), 1);
    read();
    assert!(events_of(&mut rx, "profile").is_empty());
    std::fs::remove_dir_all(&dir).unwrap();
}
