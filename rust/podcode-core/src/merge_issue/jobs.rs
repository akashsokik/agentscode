//! merge_issue's start and status (ACH-406). TypeScript's manager asks the core to start a merge and
//! then asks how it stands; the merge runs here in the background (its checks take minutes).
//!
//! A start is idempotent per issue and SHA. A merge still running is that one; a merge that merged is
//! never run again (its result stands); only one that failed, which left main as it was, may run anew.
//! So an answer lost on the way back costs nothing: TypeScript asks the status, and asking to start
//! again starts nothing twice.

use serde_json::{json, Value};
use std::future::Future;
use std::sync::{Mutex, OnceLock};

#[derive(Clone, Debug, PartialEq)]
pub enum State {
    Running,
    Merged(Value),
    Failed(String),
}

#[derive(Clone, Debug)]
struct Job {
    id: String,
    state: State,
}

/// Finished merges kept for their status: the newest this many.
const KEEP: usize = 200;

fn jobs() -> &'static Mutex<indexmap::IndexMap<String, Job>> {
    static JOBS: OnceLock<Mutex<indexmap::IndexMap<String, Job>>> = OnceLock::new();
    JOBS.get_or_init(Default::default)
}

/// What a merge is known by: its issue (or, with none, its repository) and its SHA.
pub fn key(issue_key: Option<&str>, repo: &str, sha: &str) -> String {
    format!("{}\u{0}{}", issue_key.filter(|k| !k.is_empty()).unwrap_or(repo), sha.to_lowercase())
}

fn view(job: &Job) -> Value {
    match &job.state {
        State::Running => json!({ "id": job.id, "state": "running" }),
        State::Merged(result) => json!({ "id": job.id, "state": "merged", "result": result }),
        State::Failed(error) => json!({ "id": job.id, "state": "failed", "error": error }),
    }
}

/// Starts the merge `key` names with `run`, unless it is running or merged already: how it stands.
pub fn start<F, Fut>(key: String, run: F) -> Value
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = Result<Value, String>> + Send + 'static,
{
    let mut table = jobs().lock().unwrap_or_else(|p| p.into_inner());
    if let Some(job) = table.get(&key).filter(|j| !matches!(j.state, State::Failed(_))) {
        return view(job);
    }
    let job = Job { id: super::uuid(), state: State::Running };
    let answer = view(&job);
    table.shift_remove(&key);
    table.insert(key.clone(), job.clone());
    // The oldest finished ones go first; a running one is never forgotten.
    while table.len() > KEEP {
        let Some(old) = table.iter().position(|(_, j)| j.state != State::Running) else { break };
        table.shift_remove_index(old);
    }
    drop(table);
    let id = job.id;
    let work = run();
    tokio::spawn(async move {
        let outcome = work.await;
        let mut table = jobs().lock().unwrap_or_else(|p| p.into_inner());
        if let Some(job) = table.get_mut(&key).filter(|j| j.id == id) {
            job.state = match outcome {
                Ok(result) => State::Merged(result),
                Err(error) => State::Failed(error),
            };
        }
    });
    answer
}

/// How the merge `key` names stands: running, merged (its result), failed (why), or unknown.
pub fn status(key: &str) -> Value {
    let table = jobs().lock().unwrap_or_else(|p| p.into_inner());
    table.get(key).map(view).unwrap_or_else(|| json!({ "state": "unknown" }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    async fn settled(key: &str) -> Value {
        for _ in 0..200 {
            let now = status(key);
            if now["state"] != "running" {
                return now;
            }
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        panic!("{key} never finished");
    }

    #[tokio::test]
    async fn a_merge_runs_once_per_issue_and_sha_and_a_failed_one_may_run_again() {
        let runs = Arc::new(AtomicUsize::new(0));
        let (gate_tx, gate_rx) = tokio::sync::oneshot::channel::<()>();
        let counted = runs.clone();
        let key = key(Some("ACH-1"), "/repo", "ABC");
        assert_eq!(status(&key), json!({ "state": "unknown" }));
        let first = start(key.clone(), move || async move {
            counted.fetch_add(1, Ordering::SeqCst);
            let _ = gate_rx.await;
            Ok(json!({ "mergeSha": "m" }))
        });
        assert_eq!(first["state"], "running");
        // Asked again while it runs, or after an answer was lost: the same merge, not a second.
        let again = start(key.clone(), || async { panic!("never a second merge") });
        assert_eq!(again, first);
        gate_tx.send(()).unwrap();
        let done = settled(&key).await;
        assert_eq!(done, json!({ "id": first["id"], "state": "merged", "result": { "mergeSha": "m" } }));
        // Merged: asking to start it again gives its result, and runs nothing.
        assert_eq!(start(key.clone(), || async { panic!("never a second merge") }), done);
        assert_eq!(runs.load(Ordering::SeqCst), 1);
        // Another SHA of the same issue, or the same SHA in other letters, is known apart / the same.
        assert_eq!(super::key(Some("ACH-1"), "/repo", "abc"), key);
        assert_ne!(super::key(Some("ACH-1"), "/repo", "abd"), key);
        assert_ne!(super::key(None, "/repo", "abc"), key);
        // A failed merge left main as it was: it may run again, as a new job.
        let failing = super::key(Some("ACH-2"), "/repo", "f00");
        let failed = start(failing.clone(), || async { Err("Another PodCode merge is holding the repository lock.".to_string()) });
        let after = settled(&failing).await;
        assert_eq!(after, json!({ "id": failed["id"], "state": "failed", "error": "Another PodCode merge is holding the repository lock." }));
        let retried = start(failing.clone(), || async { Ok(json!({ "mergeSha": "n" })) });
        assert_ne!(retried["id"], failed["id"]);
        assert_eq!(settled(&failing).await["state"], "merged");
    }
}
