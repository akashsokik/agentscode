//! The core's Work view (ACH-457): what it reads from the Store as TypeScript's coreContext gave it,
//! the query as Express reads it, and the error row of a build that throws.

use super::*;

#[test]
fn the_query_is_read_as_expresss_query_helper_reads_it() {
    assert_eq!(query(Some("project=abc&fresh=1"), "project"), "abc");
    assert_eq!(query(Some("project=abc&fresh=1"), "fresh"), "1");
    assert_eq!(query(Some("project=a%20b+c"), "project"), "a b c");
    assert_eq!(query(None, "project"), "");
    assert_eq!(query(Some("fresh"), "fresh"), "", "a bare key is ''");
    assert_eq!(query(Some("project=a&project=b"), "project"), "", "repeated: an array, so ''");
    assert_eq!(query(Some("projects=a"), "project"), "");
}

#[test]
fn the_live_context_is_core_contexts_from_the_store() {
    let agents = vec![
        json!({ "id": "a1", "name": "Ada", "role": "dev", "status": "working", "worktree": { "path": "/w/ada" }, "workingIn": { "root": "/w/ada", "projectId": "p" } }),
        json!({ "id": "r1", "name": "Rhea", "role": "reviewer", "status": "idle", "worktree": null }),
        json!({ "id": "x", "name": "NoRole" }),
    ];
    let messages = vec![
        json!({ "id": "m1", "fromAgentId": "s", "toAgentId": "a1", "fromName": "Super", "toName": "Ada", "text": "Do it", "conversationId": "c1",
                "delegation": { "task": "Fix feat/x (ACH-D7, ACH-N9)\n\nDecisions in force that may apply: ACH-D8", "context": "", "acceptanceCriteria": "tests pass" } }),
        json!({ "id": "m2", "fromAgentId": "r1", "toAgentId": "s", "fromName": "Rhea", "toName": "Super", "text": "", "replyTo": "m1", "report": { "outcome": "passed", "summary": "ok" } }),
    ];
    let known = |id: &str| id != "ACH-N9";
    let live = live_from(&agents, &messages, Path::new("/data"), &known);
    assert_eq!(live.agents.len(), 3);
    assert_eq!(live.agents[0].worktree.as_ref().map(|w| w.path.as_str()), Some("/w/ada"));
    assert_eq!(live.agents[0].working_in.as_ref().map(|w| w.root.as_str()), Some("/w/ada"));
    assert!(live.agents[1].worktree.is_none(), "a null worktree is none");
    assert_eq!((live.agents[2].role.as_str(), live.agents[2].status.as_str()), ("", ""));
    let m1 = &live.messages[0];
    assert_eq!(m1.text, "Do it\nFix feat/x (ACH-D7, ACH-N9)\n\nDecisions in force that may apply: ACH-D8\ntests pass", "the empty context is left out");
    assert!(m1.delegation && !m1.report);
    assert_eq!(m1.refs, vec!["ACH-D7".to_string()], "the task's own ids that are known; not the appended decisions");
    let m2 = &live.messages[1];
    assert_eq!((m2.text.as_str(), m2.report, m2.outcome.as_deref(), m2.reply_to.as_deref()), ("ok", true, Some("passed"), Some("m1")));
    assert_eq!(live.agents_dir, std::path::Path::new("/data").join("agents").to_string_lossy(), "joined as the product joins it (ACH-601)");
    assert_eq!(live.data_dir.as_deref(), Some("/data"));
}

#[test]
fn a_folder_is_its_agents_by_worktree_or_home() {
    let dir = tempfile::tempdir().unwrap();
    let agents_dir = dir.path().join("agents");
    std::fs::create_dir_all(agents_dir.join("a2/workspace")).unwrap();
    std::fs::create_dir_all(dir.path().join("wt")).unwrap();
    let agents = vec![
        json!({ "id": "a1", "name": "Ada", "worktree": { "path": dir.path().join("wt").to_string_lossy() } }),
        json!({ "id": "a2", "name": "Bo" }),
    ];
    assert_eq!(owner_of(&dir.path().join("wt"), &agents, &agents_dir).as_deref(), Some("a1"));
    assert_eq!(owner_of(&agents_dir.join("a2/workspace"), &agents, &agents_dir).as_deref(), Some("a2"));
    assert_eq!(owner_of(&agents_dir.join("gone"), &agents, &agents_dir), None, "a home of no agent");
    assert_eq!(owner_of(dir.path(), &agents, &agents_dir), None);
}

#[test]
fn a_build_that_throws_is_the_empty_row_with_its_message() {
    let project = Project { id: "p".into(), name: json!("App"), code: Some("APP".into()), path: "/x".into() };
    let row = error_row(&project, &"é".repeat(400));
    assert_eq!(row["error"].as_str().unwrap().chars().count(), 300, "cut at 300 UTF-16 units");
    assert_eq!(row["defaultBranch"], Value::Null);
    assert_eq!(row["code"], json!("APP"));
    let keys: Vec<&String> = row.as_object().unwrap().keys().collect();
    assert_eq!(keys.last().map(|k| k.as_str()), Some("error"), "`{{ ...empty, error }}`: last");
}

// ---- one build per project at a time (ACH-539) -------------------------------------------------------

use std::collections::VecDeque;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;

/// Builds that end when the test lets them: how many began, how many ran at once at most.
#[derive(Default)]
struct Builds {
    flights: Flights,
    begun: AtomicUsize,
    active: AtomicUsize,
    most: AtomicUsize,
    release: Mutex<VecDeque<tokio::sync::oneshot::Sender<()>>>,
}

type Read = tokio::task::JoinHandle<Value>;

impl Builds {
    /// One read of a project, as a task: `project(project, fresh)`.
    fn read(self: &Arc<Self>, id: &'static str, fresh: bool) -> Read {
        let rig = self.clone();
        tokio::spawn(async move {
            let build = || async {
                let active = rig.active.fetch_add(1, Ordering::SeqCst) + 1;
                rig.most.fetch_max(active, Ordering::SeqCst);
                let n = rig.begun.fetch_add(1, Ordering::SeqCst) + 1;
                let (tx, rx) = tokio::sync::oneshot::channel();
                rig.release.lock().unwrap().push_back(tx);
                let _ = rx.await;
                rig.active.fetch_sub(1, Ordering::SeqCst);
                json!({ "projectId": id, "name": format!("build {n}") })
            };
            rig.flights.row(id, fresh, build).await
        })
    }
    fn begun(&self) -> usize { self.begun.load(Ordering::SeqCst) }
    /// Lets the oldest build still waiting end; false when none waits (one whose read went away
    /// has no one to tell, and is passed over).
    fn release(&self) -> bool {
        loop {
            let Some(end) = self.release.lock().unwrap().pop_front() else { return false };
            if end.send(()).is_ok() { return true; }
        }
    }
    /// Runs every task until this many builds have begun; never more by then.
    async fn until_begun(&self, n: usize, why: &str) {
        for _ in 0..10_000 {
            if self.begun() >= n { break; }
            tokio::task::yield_now().await;
        }
        settle().await;
        assert_eq!(self.begun(), n, "{why}");
    }
    /// Lets builds end, oldest first, until these reads have all ended: what each got.
    async fn finish(&self, reads: Vec<Read>) -> Vec<String> {
        for _ in 0..10_000 {
            if reads.iter().all(Read::is_finished) { break; }
            settle().await;
            if !reads.iter().all(Read::is_finished) { self.release(); }
        }
        let mut names = Vec::new();
        for read in reads { names.push(name(read).await); }
        names
    }
}

/// Every task runs as far as it can.
async fn settle() {
    for _ in 0..50 { tokio::task::yield_now().await; }
}

async fn name(read: Read) -> String {
    read.await.unwrap()["name"].as_str().unwrap().to_string()
}

/// A test that waits on something that never comes fails here, not in the suite's time limit.
async fn within(test: impl std::future::Future<Output = ()>) {
    tokio::time::timeout(std::time::Duration::from_secs(20), test).await.expect("the reads all end");
}

/// tests/transcriptResume.test.ts "Work builds one at a time per project: fresh reads during a build
/// wait for it and share one more", step for step.
#[tokio::test(flavor = "current_thread")]
async fn fresh_reads_during_a_build_wait_for_it_and_share_one_more() {
    within(async {
        let rig = Arc::new(Builds::default());
        let first = rig.read("p1", false);
        rig.until_begun(1, "the first read builds").await;
        let fresh = [rig.read("p1", true), rig.read("p1", true), rig.read("p1", true)];
        let poll = rig.read("p1", false);
        settle().await;
        assert_eq!(rig.begun(), 1, "no second build while one runs");
        assert!(rig.release());
        assert_eq!(name(first).await, "build 1");
        assert_eq!(name(poll).await, "build 1", "a poll shares the build under way");
        rig.until_begun(2, "one more build for the fresh reads").await;
        assert!(rig.release());
        for read in fresh {
            assert_eq!(name(read).await, "build 2");
        }
        assert_eq!(rig.most.load(Ordering::SeqCst), 1, "never two at once");
        // Nothing running: a fresh read builds at once.
        let later = rig.read("p1", true);
        rig.until_begun(3, "a fresh read with nothing under way builds").await;
        assert!(rig.release());
        assert_eq!(name(later).await, "build 3");
    })
    .await;
}

#[tokio::test(flavor = "current_thread")]
async fn a_view_is_kept_until_a_fresh_read_or_a_cleanup_and_each_project_has_its_own() {
    within(async {
        let rig = Arc::new(Builds::default());
        assert_eq!(rig.finish(vec![rig.read("p1", false)]).await, ["build 1"]);
        // Within the 10 s: a poll gets the kept view, and nothing is built.
        assert_eq!(name(rig.read("p1", false)).await, "build 1");
        assert_eq!(rig.begun(), 1);
        // Another project is not this one's view, and builds while this one's fresh read builds.
        let other = rig.read("p2", false);
        rig.until_begun(2, "the other project builds").await;
        let again = rig.read("p1", true);
        rig.until_begun(3, "a fresh read builds beside it").await;
        assert_eq!(rig.most.load(Ordering::SeqCst), 2, "one build each, side by side");
        assert_eq!(rig.finish(vec![other, again]).await, ["build 2", "build 3"]);
        // A cleanup forgets the kept view: the next poll builds.
        rig.flights.forget("p1");
        assert_eq!(rig.finish(vec![rig.read("p1", false)]).await, ["build 4"]);
        assert_eq!(name(rig.read("p2", false)).await, "build 2", "the other project's view is still kept");
        assert_eq!(rig.begun(), 4);
    })
    .await;
}

/// A request dropped while it builds (its client went away) leaves nothing stuck: the reads that
/// shared its build start over, and one of them builds.
#[tokio::test(flavor = "current_thread")]
async fn a_build_whose_read_goes_away_is_built_again_by_a_read_that_shared_it() {
    within(async {
        let rig = Arc::new(Builds::default());
        let first = rig.read("p1", false);
        rig.until_begun(1, "the first read builds").await;
        let (poll, fresh, also) = (rig.read("p1", false), rig.read("p1", true), rig.read("p1", true));
        settle().await;
        first.abort();
        rig.until_begun(2, "one read took the build over, and only one").await;
        // Whichever read took it over: the poll has that build, and the fresh reads one that began
        // after they asked, the same one for both.
        let got = rig.finish(vec![poll, fresh, also]).await;
        assert_eq!(got[0], "build 2");
        assert_eq!(got[1], got[2], "the fresh reads share one build");
        let last = rig.begun();
        assert_eq!(got[1], format!("build {last}"));
        assert!(last <= 3, "at most one more build after the one taken over");
        // Nothing is left under way: a poll gets the kept view, a fresh read builds at once.
        assert_eq!(name(rig.read("p1", false)).await, format!("build {last}"));
        let later = rig.read("p1", true);
        rig.until_begun(last + 1, "a fresh read with nothing under way builds").await;
        assert_eq!(rig.finish(vec![later]).await, [format!("build {}", last + 1)]);
    })
    .await;
}

/// The fresh read the others wait behind goes away: one of them takes its place.
#[tokio::test(flavor = "current_thread")]
async fn a_queued_fresh_read_that_goes_away_hands_its_place_on() {
    within(async {
        let rig = Arc::new(Builds::default());
        let first = rig.read("p1", false);
        rig.until_begun(1, "the first read builds").await;
        let lead = rig.read("p1", true);
        settle().await;
        let (second, third) = (rig.read("p1", true), rig.read("p1", true));
        settle().await;
        lead.abort();
        settle().await;
        assert_eq!(rig.begun(), 1, "still only the first build");
        assert!(rig.release());
        assert_eq!(name(first).await, "build 1");
        rig.until_begun(2, "one more build for the two that are left").await;
        assert_eq!(rig.finish(vec![second, third]).await, ["build 2", "build 2"]);
        assert_eq!((rig.begun(), rig.most.load(Ordering::SeqCst)), (2, 1), "one more, never two at once");
    })
    .await;
}
