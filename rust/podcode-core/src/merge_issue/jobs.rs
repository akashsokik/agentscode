//! merge_issue's start and status (ACH-406), and review_sandbox's (ACH-407). TypeScript's manager asks
//! the core to start a run and then asks how it stands; the run goes on here in the background (its
//! checks take minutes).
//!
//! A start is idempotent per key. A run still going is that one; a run that ended well is never run
//! again (its result stands); only one that failed may run anew. So an answer lost on the way back
//! costs nothing: TypeScript asks the status, and asking to start again starts nothing twice. A merge
//! is known by its issue and SHA (main moves once); a sandbox run by the run id TypeScript made for it.

use serde_json::{json, Value};
use std::future::Future;
use std::sync::{Mutex, OnceLock};

#[derive(Clone, Debug, PartialEq)]
pub enum State {
    Running,
    Done(Value),
    Failed(String),
}

#[derive(Clone, Debug)]
struct Job {
    id: String,
    state: State,
}

/// Finished runs kept for their status: the newest this many.
const KEEP: usize = 200;

/// One table of background runs: `done` is the state word of one that ended well ("merged").
pub struct Jobs {
    table: OnceLock<Mutex<indexmap::IndexMap<String, Job>>>,
    done: &'static str,
}

/// merge_issue's merges (ACH-406).
pub static MERGES: Jobs = Jobs::new("merged");

impl Jobs {
    pub const fn new(done: &'static str) -> Jobs {
        Jobs { table: OnceLock::new(), done }
    }

    fn table(&self) -> std::sync::MutexGuard<'_, indexmap::IndexMap<String, Job>> {
        self.table.get_or_init(Default::default).lock().unwrap_or_else(|p| p.into_inner())
    }

    fn view(&self, job: &Job) -> Value {
        match &job.state {
            State::Running => json!({ "id": job.id, "state": "running" }),
            State::Done(result) => json!({ "id": job.id, "state": self.done, "result": result }),
            State::Failed(error) => json!({ "id": job.id, "state": "failed", "error": error }),
        }
    }

    /// Starts the run `key` names with `run`, unless it is running or done already: how it stands.
    pub fn start<F, Fut>(&'static self, key: String, run: F) -> Value
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<Value, String>> + Send + 'static,
    {
        let mut table = self.table();
        if let Some(job) = table.get(&key).filter(|j| !matches!(j.state, State::Failed(_))) {
            return self.view(job);
        }
        let job = Job { id: super::uuid(), state: State::Running };
        let answer = self.view(&job);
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
            let mut table = self.table();
            if let Some(job) = table.get_mut(&key).filter(|j| j.id == id) {
                job.state = match outcome {
                    Ok(result) => State::Done(result),
                    Err(error) => State::Failed(error),
                };
            }
        });
        answer
    }

    /// How the run `key` names stands: running, done (its result), failed (why), or unknown.
    pub fn status(&self, key: &str) -> Value {
        let table = self.table();
        table.get(key).map(|job| self.view(job)).unwrap_or_else(|| json!({ "state": "unknown" }))
    }
}

/// What a merge is known by: its issue (or, with none, its repository) and its SHA.
pub fn key(issue_key: Option<&str>, repo: &str, sha: &str) -> String {
    format!("{}\u{0}{}", issue_key.filter(|k| !k.is_empty()).unwrap_or(repo), sha.to_lowercase())
}

/// A merge started with `run`, unless it is running or merged already.
pub fn start<F, Fut>(key: String, run: F) -> Value
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = Result<Value, String>> + Send + 'static,
{
    MERGES.start(key, run)
}

/// How the merge `key` names stands.
pub fn status(key: &str) -> Value {
    MERGES.status(key)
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
