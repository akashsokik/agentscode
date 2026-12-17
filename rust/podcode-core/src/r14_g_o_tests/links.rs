//! ACH-554: exact issueLinks merge identity, reopening and closing-phrase vectors.
use crate::core_runtime::merge_closes::{github_merges, local_merges};
use podcode_core::superstore::{Actor, Env, NewIssue, Patch, SuperStore};
use serde_json::{json, Value};
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc,
};
struct Clock {
    ids: AtomicU64,
    reads: AtomicU64,
}
impl Env for Clock {
    fn now_ms(&self) -> f64 {
        self.reads.fetch_add(1, Ordering::SeqCst);
        1000.0
    }
    fn uuid(&self) -> String {
        format!("id-{}", self.ids.fetch_add(1, Ordering::SeqCst))
    }
}
struct Rig {
    dir: tempfile::TempDir,
    store: SuperStore,
    clock: Arc<Clock>,
    issue: Value,
}
impl Rig {
    fn new(at: f64) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let clock = Arc::new(Clock {
            ids: AtomicU64::new(1),
            reads: AtomicU64::new(0),
        });
        let store = SuperStore::new(
            dir.path(),
            Arc::new(|_: &str| Some("ACH".into())),
            clock.clone(),
        );
        let issue = Value::Object(
            store
                .add_issue(
                    &NewIssue {
                        text: json!("Ship the issue"),
                        project_id: Some("p1".into()),
                        by_user: true,
                        ..Default::default()
                    },
                    at,
                )
                .unwrap(),
        );
        Self {
            dir,
            store,
            clock,
            issue,
        }
    }
    fn current(&self) -> Value {
        Value::Object(
            self.store
                .issue(self.issue["id"].as_str().unwrap())
                .unwrap(),
        )
    }
    fn patch(&self, p: Value, at: f64) {
        self.store
            .update_issue(
                self.issue["id"].as_str().unwrap(),
                &Patch::from_json(p.as_object().unwrap()),
                at,
                &Actor::User,
            )
            .unwrap();
    }
    fn reopen(&mut self, at: f64) {
        self.patch(json!({"status":"todo"}), at);
        self.store = SuperStore::new(
            self.dir.path(),
            Arc::new(|_: &str| Some("ACH".into())),
            self.clock.clone(),
        );
    }
    fn local(&self, records: &[Value], now: f64) -> usize {
        local_merges(&self.store, "p1", records, &["ACH".into()], now)
            .unwrap()
            .changed
    }
    fn github(&self, prs: &[Value], now: f64) -> usize {
        github_merges(&self.store, prs, &["ACH".into()], now)
            .unwrap()
            .changed
    }
}
fn last(v: &Value) -> &Value {
    v["activity"].as_array().unwrap().last().unwrap()
}
fn record(hash: char, at: u64) -> Value {
    json!({"hash":hash.to_string().repeat(40),"branch":"feat/ACH-1-work","at":at,"tree":"","tip":"","subject":"Merge the issue branch","names":[],"refs":[]})
}
fn pr(hash: char, number: u64, at: u64) -> Value {
    json!({"repo":"a/b","number":number,"projects":[{"id":"p1"}],"state":"merged","branch":"feat/ACH-1-work","title":"Ship","body":"","mergedAt":chrono::DateTime::from_timestamp_millis(at as i64).unwrap().to_rfc3339_opts(chrono::SecondsFormat::Millis,true),"mergeCommit":hash.to_string().repeat(40)})
}

#[test]
fn github_branch_title_and_body_require_merge_evidence_and_new_identity_after_reopen() {
    for field in ["branch", "title", "body"] {
        let mut r = Rig::new(1000.0);
        let mut p = pr('a', 12, 5000);
        p["branch"] = json!("fix/x");
        p[field] = json!(if field == "branch" {
            "feat/ACH-1-ship"
        } else {
            "Fixes ACH-1"
        });
        let mut closed = p.clone();
        closed["state"] = json!("closed");
        let mut no_commit = p.clone();
        no_commit["mergeCommit"] = Value::Null;
        assert_eq!(r.github(&[closed, no_commit], 5000.0), 0);
        assert_eq!(r.github(std::slice::from_ref(&p), 5000.0), 1);
        assert_eq!(r.current()["status"], "done");
        assert!(last(&r.current())["text"]
            .as_str()
            .unwrap()
            .contains("a/b#12"));
        assert_eq!(
            last(&r.current())["ref"],
            format!("a/b#12:{}", "a".repeat(40))
        );
        r.reopen(6000.0);
        assert_eq!(r.github(std::slice::from_ref(&p), 6000.0), 0);
        p["mergeCommit"] = json!("b".repeat(40));
        p["mergedAt"] = pr('b', 12, 7000)["mergedAt"].clone();
        assert_eq!(r.github(&[p], 7000.0), 1);
    }
}
#[test]
fn explicit_pr_branch_obeys_project_scope_and_revert_rules() {
    let r = Rig::new(1000.0);
    r.patch(json!({"branch":"fix/explicitly-linked"}), 1000.0);
    let other = r
        .store
        .add_issue(
            &NewIssue {
                text: json!("Other project"),
                project_id: Some("p2".into()),
                by_user: true,
                ..Default::default()
            },
            1000.0,
        )
        .unwrap();
    r.store
        .update_issue(
            other["id"].as_str().unwrap(),
            &Patch::from_json(
                json!({"branch":"fix/explicitly-linked"})
                    .as_object()
                    .unwrap(),
            ),
            1000.0,
            &Actor::User,
        )
        .unwrap();
    let mut p = pr('a', 3, 5000);
    p["branch"] = json!("fix/another");
    p["title"] = json!("Follow-up work");
    p["body"] = json!("See ACH-1");
    assert_eq!(r.github(std::slice::from_ref(&p), 5000.0), 0);
    assert_eq!(r.current()["status"], "todo");
    p["branch"] = json!("fix/explicitly-linked");
    p["title"] = json!("Revert the work");
    assert_eq!(r.github(std::slice::from_ref(&p), 5000.0), 0);
    p["title"] = json!("Follow-up work");
    assert_eq!(r.github(&[p], 5000.0), 1);
    assert_eq!(r.current()["status"], "done");
    assert_eq!(
        r.store.issue(other["id"].as_str().unwrap()).unwrap()["status"],
        "todo"
    );
}
#[test]
fn whole_second_creation_closes_but_reopening_requires_a_later_second() {
    let mut r = Rig::new(1001.0);
    let first = record('a', 1000);
    assert_eq!(r.local(std::slice::from_ref(&first), 1500.0), 1);
    r.reopen(2001.0);
    assert_eq!(r.local(std::slice::from_ref(&first), 2500.0), 0);
    let next = record('b', 2000);
    assert_eq!(r.local(&[first.clone(), next.clone()], 2500.0), 0);
    assert_eq!(r.current()["status"], "todo");
    assert_eq!(
        r.local(&[first.clone(), next.clone(), record('c', 3000)], 3500.0),
        1
    );
    assert_eq!(r.current()["status"], "done");
    assert_eq!(r.local(&[first, next], 3500.0), 0);
}
#[test]
fn closed_local_events_are_consumed_durably_before_a_reopen() {
    let mut r = Rig::new(1001.0);
    let a = record('a', 2000);
    let b = record('b', 2000);
    assert_eq!(r.local(std::slice::from_ref(&a), 2100.0), 1);
    assert_eq!(r.local(&[a.clone(), b.clone()], 2100.0), 0);
    assert_eq!(r.current()["status"], "done");
    assert!(last(&r.current())["text"]
        .as_str()
        .unwrap()
        .contains(&"b".repeat(40)));
    assert_eq!(last(&r.current())["kind"], "comment");
    r.reopen(2500.0);
    assert_eq!(r.local(&[a.clone(), b.clone()], 2900.0), 0);
    assert_eq!(r.current()["status"], "todo");
    assert_eq!(r.local(&[a, b, record('c', 2000)], 2900.0), 0);
    assert_eq!(r.local(&[record('d', 3000)], 3500.0), 1);
}
#[test]
fn closed_github_events_use_pr_identity_and_commit_and_are_consumed_durably() {
    let mut r = Rig::new(1001.0);
    let a = pr('a', 1, 2000);
    let b = pr('b', 2, 2000);
    assert_eq!(r.github(std::slice::from_ref(&a), 2100.0), 1);
    assert_eq!(r.github(&[a.clone(), b.clone()], 2100.0), 0);
    r.reopen(2500.0);
    assert_eq!(r.github(&[a, b], 2900.0), 0);
    assert_eq!(r.current()["status"], "todo");
    assert_eq!(r.github(&[pr('a', 3, 2000)], 2900.0), 0);
    assert_eq!(r.github(&[pr('a', 4, 3000)], 3500.0), 1);
}
#[test]
fn unseen_historical_local_and_github_events_cannot_reclose_in_the_reopen_second() {
    let mut r = Rig::new(1001.0);
    let a = record('a', 2000);
    assert_eq!(r.local(std::slice::from_ref(&a), 2100.0), 1);
    r.reopen(2500.0);
    assert_eq!(r.local(&[a, record('b', 2000)], 3000.0), 0);
    assert_eq!(r.current()["status"], "todo");
    assert_eq!(r.github(&[pr('b', 2, 2000)], 3000.0), 0);
    assert_eq!(r.current()["status"], "todo");
}
#[test]
fn only_activity_ref_is_a_merge_identity_not_a_hash_in_diagnostics() {
    let mut r = Rig::new(1001.0);
    let a = record('a', 2000);
    r.store.update_issue(r.issue["id"].as_str().unwrap(),&Patch::from_json(json!({"activityText":format!("Diagnostics mentioned {}, before the merge happened.","a".repeat(40))}).as_object().unwrap()),1500.0,&Actor::Git).unwrap();
    assert_eq!(r.local(std::slice::from_ref(&a), 2100.0), 1);
    assert_eq!(last(&r.current())["ref"], a["hash"]);
    r.reopen(2500.0);
    let count = r.current()["activity"].as_array().unwrap().len();
    assert_eq!(r.local(&[a], 4000.0), 0);
    assert_eq!(r.current()["activity"].as_array().unwrap().len(), count);
    assert_eq!(r.current()["status"], "todo");
}
#[test]
fn all_original_github_closing_phrase_vectors() {
    let cases = [
        ("Follow-up to ACH-1", "See ACH-1", false),
        ("Ship follow-up", "Follow-up to ACH-1", false),
        ("ACH-1 follow-up", "", false),
        ("Ship", "Fixes ISO-9001; see ACH-1", false),
        ("Ship", "Refixes ACH-1", false),
        ("Fixes ACH-D43", "See ACH-1", false),
        ("fIxEs ach-1", "", true),
        ("Ship", "cLoSeS AcH-1", true),
        ("Closes: ACH-1", "", true),
        ("Ship", "cLoSeS:\n ach-001", true),
        ("Ship", "Resolves : ACH-1", true),
        ("Ship", "Fixes:ACH-1", true),
        ("Ship", "See: ACH-1", false),
        ("Ship", "Closes:: ACH-1", false),
        ("Ship", "Resolves ACH-001.", true),
        ("Ship", "Follow-up to ACH-1. Fixes ACH-1.", true),
        ("Ship", "Follow-up to ACH-1. Fixes: ACH-1.", true),
        ("ACH-1 follow-up. FIXES ach-001.", "", true),
        ("Follow-up", "See ACH-1", true),
    ];
    for (n, (title, body, closes)) in cases.into_iter().enumerate() {
        let r = Rig::new(1000.0);
        let mut p = pr('a', 1, 5000);
        p["branch"] = json!(if n == 18 { "feat/ach-1-work" } else { "fix/x" });
        p["title"] = json!(title);
        p["body"] = json!(body);
        assert_eq!(
            r.github(&[p], 5000.0),
            usize::from(closes),
            "{title} / {body}"
        );
        assert_eq!(
            r.current()["status"],
            if closes { "done" } else { "todo" },
            "{title} / {body}"
        );
    }
}

#[test]
fn merge_batches_read_once_and_reuse_updates_to_skip_the_duplicate() {
    for source in ["local", "github"] {
        let r = Rig::new(1000.0);
        r.clock.reads.store(0, Ordering::SeqCst);
        let changed = if source == "local" {
            let a = record('a', 2000);
            r.local(&[a.clone(), record('b', 3000), a], 4000.0)
        } else {
            let a = pr('a', 1, 2000);
            r.github(&[a.clone(), pr('b', 2, 2000), a], 4000.0)
        };
        assert_eq!(changed, 1);
        // SuperStore stamps its files once per read via Env::now_ms: the one initial list
        // plus two atomic update reads. A duplicate event never performs a third update.
        assert_eq!(
            r.clock.reads.load(Ordering::SeqCst),
            3,
            "{source}: one initial read plus two updates"
        );
        assert_eq!(
            r.current()["activity"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|a| a.get("ref").is_some())
                .count(),
            2
        );
    }
}
#[test]
fn merge_batches_continue_past_pruned_history_and_close_both_live_issues() {
    for source in ["local", "github"] {
        let r = Rig::new(1000.0);
        r.patch(json!({"status":"done"}), 2000.0);
        for i in 2..=50 {
            r.store
                .add_issue(
                    &NewIssue {
                        text: json!(format!("Old done {i}")),
                        project_id: Some("p1".into()),
                        by_user: true,
                        status: Some(json!("done")),
                        ..Default::default()
                    },
                    2000.0 + f64::from(i),
                )
                .unwrap();
        }
        let first = r
            .store
            .add_issue(
                &NewIssue {
                    text: json!("First new issue"),
                    project_id: Some("p1".into()),
                    by_user: true,
                    ..Default::default()
                },
                10000.0,
            )
            .unwrap();
        let last = r
            .store
            .add_issue(
                &NewIssue {
                    text: json!("Last new issue"),
                    project_id: Some("p1".into()),
                    by_user: true,
                    ..Default::default()
                },
                10001.0,
            )
            .unwrap();
        let keys = [
            first["key"].as_str().unwrap(),
            r.issue["key"].as_str().unwrap(),
            last["key"].as_str().unwrap(),
        ];
        let records: Vec<_> = keys
            .iter()
            .enumerate()
            .map(|(i, k)| {
                let at = 30000 + i as u64 * 1000;
                let hash = ['a', 'b', 'c'][i];
                let mut row = if source == "local" {
                    record(hash, at)
                } else {
                    pr(hash, i as u64 + 1, at)
                };
                row["branch"] = json!(format!("feat/{k}-retention"));
                row
            })
            .collect();
        r.clock.reads.store(0, Ordering::SeqCst);
        let changed = if source == "local" {
            r.local(&records, 40000.0)
        } else {
            r.github(&records, 40000.0)
        };
        assert_eq!(changed, 2);
        assert_eq!(
            r.clock.reads.load(Ordering::SeqCst),
            4,
            "{source}: one list plus three update attempts, including the pruned issue"
        );
        assert_eq!(
            r.store.issue(first["id"].as_str().unwrap()).unwrap()["status"],
            "done"
        );
        assert_eq!(
            r.store.issue(last["id"].as_str().unwrap()).unwrap()["status"],
            "done"
        );
        assert_eq!(
            r.store
                .issue(r.issue["id"].as_str().unwrap())
                .unwrap_err()
                .status,
            404
        );
    }
}
#[test]
fn a_store_write_error_is_propagated_and_is_not_treated_as_pruned_history() {
    let r = Rig::new(1000.0);
    let original = std::fs::read(r.dir.path().join("issues.json")).unwrap();
    let temp = r.dir.path().join("super.json.tmp");
    std::fs::create_dir(&temp).unwrap();
    let expected = std::fs::write(&temp, "x").unwrap_err().to_string();
    let error = local_merges(
        &r.store,
        "p1",
        &[record('a', 2000)],
        &["ACH".into()],
        4000.0,
    )
    .unwrap_err();
    assert_eq!(error.status, 500);
    assert_eq!(error.message, expected);
    assert_eq!(
        std::fs::read(r.dir.path().join("issues.json")).unwrap(),
        original
    );
}
