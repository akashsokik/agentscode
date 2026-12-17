//! ACH-106. Reopen the actual on-disk store and queues at each simulated crash.
//! Capture inputs at the scoped host boundary instead of starting a provider.
use super::*;

fn boot(dir: &std::path::Path) -> Loop {
    let (_, mut actor) = turn_rig(dir);
    actor.st.capture_inputs = Some(Vec::new());
    let core = actor.core.clone();
    let mut store = core.store.try_lock().unwrap();
    actor.boot(&mut store);
    drain(&mut actor, &mut store);
    actor
}

fn drain(actor: &mut Loop, store: &mut Store) {
    while let Some(w) = actor.st.work.pop_front() { actor.work(store, w); }
    actor.st.queues.flush();
    store.flush().unwrap();
}

fn send(actor: &mut Loop, text: &str, images: Value) {
    let core = actor.core.clone();
    let mut store = core.store.try_lock().unwrap();
    actor.send(&mut store, "r", &json!({"text":text,"images":images}), "local").unwrap();
    drain(actor, &mut store);
}

fn sent(actor: &Loop) -> Vec<&str> {
    actor.st.capture_inputs.as_ref().unwrap().iter().map(|i| i.text.lines().next().unwrap()).collect()
}

fn entries(actor: &Loop) -> Vec<Value> {
    crate::transcripts::Transcript::read_recent(&actor.core.data_dir.join("transcripts/r.jsonl"), 500)
}

fn saved(actor: &Loop) -> Map<String, Value> {
    PromptQueues::new(actor.st.queues.file(), Arc::new(|_| {}), std::time::Duration::ZERO, Arc::new(|| 0.0)).load()
}

fn complete(actor: &mut Loop) {
    let core = actor.core.clone();
    let mut store = core.store.try_lock().unwrap();
    let generation = actor.rt.scoped["r"].child().unwrap();
    actor.scoped_call(&mut store, "r", |r, h| {
        r.turn_end(h, generation, json!({"ok":true}).as_object().unwrap().clone());
        r.ready(h, generation);
    });
    drain(actor, &mut store);
}

const CUT: &str = "PodCode restarted; this turn was cut. The messages queued behind it run next.";

#[tokio::test]
async fn two_crashes_skip_running_turns_and_replay_the_rest_once() {
    let dir = turn_dir();
    let mut first = boot(dir.path());
    for text in ["first task", "second task", "third task"] { send(&mut first, text, json!([])); }
    assert_eq!(sent(&first), ["first task"]);
    assert_eq!(first.core.store.try_lock().unwrap().agent("r").unwrap()["queued"], 2);
    let second = boot(dir.path());
    assert_eq!(sent(&second), ["second task"]);
    assert_eq!(second.core.store.try_lock().unwrap().agent("r").unwrap()["queued"], 1);
    assert!(entries(&second).iter().any(|e| e["kind"] == "system" && e["text"] == CUT));
    assert_eq!(entries(&second).iter().filter(|e| e["kind"] == "user").count(), 3);
    let mut third = boot(dir.path());
    assert_eq!(sent(&third), ["third task"]);
    complete(&mut third);
    assert_eq!(third.core.store.try_lock().unwrap().agent("r").unwrap()["queued"], 0);
    assert!(saved(&third).is_empty());
    assert_eq!([sent(&first), sent(&second), sent(&third)].concat(), ["first task", "second task", "third task"]);
    assert!(sent(&boot(dir.path())).is_empty());
}

#[tokio::test]
async fn clean_shutdown_preserves_waiting_prompts_without_cancellation() {
    let dir = turn_dir();
    let mut first = boot(dir.path());
    send(&mut first, "first task", json!([]));
    send(&mut first, "second task", json!([]));
    let queues = first.st.queues.clone();
    first.core.on_shutdown(Box::new(move || queues.freeze()));
    first.core.shutdown();
    let core = first.core.clone();
    let mut store = core.store.try_lock().unwrap();
    first.work(&mut store, Work::Dispose("r".into()));
    drain(&mut first, &mut store);
    assert!(!entries(&first).iter().any(|e| e["kind"] == "system" && str_of(e,"text").starts_with("Queued message cancelled")));
    let second = boot(dir.path());
    assert_eq!(sent(&second), ["second task"]);
    assert!(entries(&second).iter().any(|e| e["kind"] == "system" && e["text"] == CUT));
}

#[tokio::test]
async fn corrupt_queue_does_not_prevent_boot() {
    let dir = turn_dir();
    std::fs::write(dir.path().join("queued-prompts.json"), "not json").unwrap();
    let actor = boot(dir.path());
    assert_eq!(actor.core.store.try_lock().unwrap().agents().count(), 1);
    assert!(sent(&actor).is_empty());
}

#[tokio::test]
async fn stopped_finished_and_removed_queues_stay_empty_and_missing_images_are_omitted() {
    let dir = turn_dir();
    let mut first = boot(dir.path());
    send(&mut first, "first task", json!([]));
    send(&mut first, "second task", json!([]));
    {
        let core = first.core.clone();
        let mut store = core.store.try_lock().unwrap();
        let (reply, _) = oneshot::channel();
        first.command(&mut store, Cmd::Stop {agent:"r".into(),reply});
        drain(&mut first, &mut store);
    }
    assert!(saved(&first).is_empty());
    send(&mut first, "third task", json!([]));
    complete(&mut first);
    assert!(saved(&first).is_empty());
    send(&mut first, "fourth task", json!([]));
    let attachments = Attachments {root:dir.path().join("attachments"),runtime:Arc::new(super::super::super::dreams::SystemClock)};
    let image = attachments.save("r", b"\x89PNG\r\n\x1a\n", &json!("shot.png")).unwrap();
    send(&mut first, "fifth task", json!([image.id]));
    let queue = saved(&first);
    let images = queue["r"][1]["images"].as_array().unwrap();
    assert_eq!(images.len(), 1);
    assert!(!serde_json::to_string(&queue).unwrap().contains("iVBORw0KGgo"));
    std::fs::remove_file(images[0]["path"].as_str().unwrap()).unwrap();
    let mut next = boot(dir.path());
    assert_eq!(sent(&next), ["fifth task"]);
    assert!(next.st.capture_inputs.as_ref().unwrap()[0].images.is_none());
    send(&mut next, "sixth task", json!([]));
    let core = next.core.clone();
    let mut store = core.store.try_lock().unwrap();
    let (reply, _) = oneshot::channel();
    next.command(&mut store, Cmd::Remove {agent:"r".into(),cleanup:"keep".into(),idle_only:false,reply});
    next.st.queues.flush();
    assert!(saved(&next).is_empty());
}

#[path = "ach553_attachments.rs"]
mod ach553_attachments;

#[path = "ach560_switch.rs"]
mod ach560_switch;

#[path = "ach560_removal.rs"]
mod ach560_removal;

#[path = "ach560_channel_turns.rs"]
mod ach560_channel_turns;

#[path = "ach560_host_approval.rs"]
mod ach560_host_approval;

#[path = "ach560_notices.rs"]
mod ach560_notices;

#[path = "ach560_dream_runs.rs"]
mod ach560_dream_runs;
