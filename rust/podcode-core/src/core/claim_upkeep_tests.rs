//! The claim upkeep's own checks (ACH-388; ACH-434, Ivy's L1): the lapse warning (once per lease),
//! quiet hours holding PodCode's claim turns, the notices (lapsed, assigned, split, resume after a
//! restart) and a failed review sent back. Each runs the turn loop as the core runs it, on a scratch
//! data folder, and reads the system lines PodCode writes in the agents' transcripts. No engine is
//! installed, so each claim turn fails at once and frees its slot; the line is written first.
//! tests/contract/claimUpkeep.test.ts holds the same steps against TypeScript's core.

use super::*;
use crate::core_runtime::comms::CommsService;
use crate::core_runtime::issues::{Issues, IssuesService};
use podcode_core::superstore::{ClaimCheck, NewIssue, Patch};

const MINUTE: f64 = 60_000.0;

/// The claim clock (manager.ts claimClock), as the upkeep reads it.
fn now() -> f64 { crate::core_runtime::wakeups::now_ms() }

struct Rig {
    _dir: Option<tempfile::TempDir>,
    path: std::path::PathBuf,
    turns: Arc<TurnsService>,
    issues: Arc<IssuesService>,
    comms: Arc<CommsService>,
    core: Arc<Runtime>,
}

fn developer(id: &str, name: &str) -> Value {
    json!({ "id": id, "name": name, "engine": "antigravity", "role": "dev", "autonomy": "full", "projectIds": ["p1"], "status": "idle" })
}

/// Ada and Bo, developers on APP, with these settings over quiet hours off (a fresh home has them
/// on from 22:00, so run in the evening every notice would be held); the turn loop booted and idle.
async fn rig(settings: Value) -> Rig {
    let mut settings = settings;
    for (key, off) in [("superQuietFrom", "00:00"), ("superQuietTo", "00:00")] {
        if settings.get(key).is_none() { settings[key] = json!(off); }
    }
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().to_path_buf();
    std::fs::create_dir_all(path.join("app")).unwrap();
    std::fs::write(path.join("state.json"), json!({
        "projects": [{ "id": "p1", "name": "App", "path": path.join("app"), "code": "APP", "createdAt": 1 }],
        "agents": [developer("a1", "Ada"), developer("a2", "Bo")],
        "settings": settings,
    }).to_string()).unwrap();
    let mut rig = boot(&path).await;
    rig._dir = Some(dir);
    rig
}

/// The core on `path`, its turn loop past its boot.
async fn boot(path: &std::path::Path) -> Rig {
    let issues = Arc::new(IssuesService::default());
    let comms = Arc::new(CommsService::new(issues.clone()));
    let tools = Arc::new(crate::core_runtime::issue_tools::IssueToolsService::new(issues.clone(), comms.clone()));
    let turns = Arc::new(TurnsService::new(comms.clone(), issues.clone()));
    // As runtime.rs services() orders them: the issue tools give the upkeep its desk.
    let core = Runtime::boot(path, vec![issues.clone(), comms.clone(), tools, turns.clone()]).unwrap();
    let rig = Rig { _dir: None, path: path.to_path_buf(), turns, issues, comms, core };
    rig.idle().await;
    rig
}

impl Rig {
    fn desk(&self) -> Arc<Issues> { self.issues.issues().unwrap() }

    fn add(&self, title: &str, parent: Option<&str>) -> Issue {
        let input = NewIssue { text: json!(title), project_id: Some("p1".into()), by_user: true, title: None, status: None, priority: None, due_date: None, labels: None, parent_id: parent.map(String::from) };
        self.desk().store.add_issue(&input, now()).unwrap()
    }

    /// `agent` claims `key` at `at`: its lease ends 30 minutes after.
    fn claim(&self, key: &str, agent: &str, at: f64) {
        let check = ClaimCheck { in_scope: &|_| true, name_of: &|_| String::new(), role: Some("dev"), reviews: false };
        self.desk().store.claim_issue(key, agent, &check, at).unwrap();
    }

    async fn send(&self, cmd: Cmd) {
        self.turns.handle.get().unwrap().tx.send(cmd).unwrap();
        self.idle().await;
    }

    /// Until the loop has run everything sent before, and what that sent itself.
    async fn idle(&self) {
        for _ in 0..3 {
            loop {
                let (tx, rx) = oneshot::channel();
                self.turns.handle.get().unwrap().tx.send(Cmd::Idle { reply: tx }).unwrap();
                if rx.await.map(|left| left.is_empty()).unwrap_or(true) { break; }
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    }

    /// The agent idle again, as after a turn that went well: with no engine here a claim turn fails,
    /// and an agent in error is held from PodCode's turns, so a second notice could never show.
    async fn idle_again(&self, agent: &str) {
        if let Some(a) = self.core.store.lock().await.agent_mut(agent) { js::set(a, "status", json!("idle")); }
    }

    /// The system lines in an agent's transcript, in order.
    fn lines(&self, agent: &str) -> Vec<String> {
        let text = std::fs::read_to_string(self.path.join("transcripts").join(format!("{agent}.jsonl"))).unwrap_or_default();
        text.lines().filter_map(|l| serde_json::from_str::<Value>(l).ok()).filter(|e| e["kind"] == "system").filter_map(|e| e["text"].as_str().map(String::from)).collect()
    }

    fn told(&self, agent: &str, part: &str) -> usize { self.lines(agent).iter().filter(|l| l.contains(part)).count() }
}

/// Quiet hours around this minute, in the core's own reading of the time of day.
fn quiet_now() -> Value {
    let minute = crate::core_runtime::wakeups::minute_of_day(None, now());
    let at = |m: u32| format!("{:02}:{:02}", (m / 60) % 24, m % 60);
    json!({ "superQuietFrom": at((minute + 1440 - 5) % 1440), "superQuietTo": at((minute + 60) % 1440) })
}

#[tokio::test(flavor = "multi_thread")]
async fn a_lease_about_to_lapse_is_warned_of_once() {
    let _clock = crate::core_runtime::wakeups::TEST_CLOCK.lock().await;
    let rig = rig(json!({})).await;
    let issue = rig.add("Hold this one", None);
    let key = is(&issue, "key").to_string();
    // Claimed 26 minutes ago: its 30-minute lease ends within the warning's 5.
    rig.claim(&key, "a1", now() - 26.0 * MINUTE);
    rig.send(Cmd::ClaimTick { warn: true, max: None }).await;
    assert_eq!(rig.told("a1", &format!("Ada's claim on {key} lapses in about 4 min.")), 1, "{:?}", rig.lines("a1"));
    rig.idle_again("a1").await;
    rig.send(Cmd::ClaimTick { warn: true, max: None }).await;
    assert_eq!(rig.told("a1", "lapses in about"), 1, "once per lease: {:?}", rig.lines("a1"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_lease_further_off_is_not_warned_of_yet() {
    let _clock = crate::core_runtime::wakeups::TEST_CLOCK.lock().await;
    let rig = rig(json!({})).await;
    let key = is(&rig.add("Plenty of time", None), "key").to_string();
    rig.claim(&key, "a1", now() - 20.0 * MINUTE);
    rig.send(Cmd::ClaimTick { warn: true, max: None }).await;
    assert_eq!(rig.told("a1", "lapses in about"), 0, "10 minutes left is outside the warning's 5");
}

#[tokio::test(flavor = "multi_thread")]
async fn quiet_hours_hold_podcodes_claim_turns() {
    let _clock = crate::core_runtime::wakeups::TEST_CLOCK.lock().await;
    let rig = rig(quiet_now()).await;
    let added = rig.add("Hold this one", None);
    let key = is(&added, "key").to_string();
    rig.claim(&key, "a1", now() - 26.0 * MINUTE);
    rig.send(Cmd::ClaimTick { warn: true, max: None }).await;
    let issue = rig.desk().store.issue(is(&added, "id")).unwrap();
    rig.send(Cmd::SentBack { issue: Value::Object(issue), reviewer: "Kai".into(), findings: "The test is flaky.".into() }).await;
    assert_eq!(rig.lines("a1"), Vec::<String>::new(), "no warning and no sent-back turn in quiet hours");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_lapsed_claim_is_told_to_its_holder() {
    let _clock = crate::core_runtime::wakeups::TEST_CLOCK.lock().await;
    let rig = rig(json!({})).await;
    let key = is(&rig.add("Let go", None), "key").to_string();
    rig.claim(&key, "a1", now() - 31.0 * MINUTE);
    rig.desk().store.expire_claims(&|_, _, _| false, now()).unwrap();
    rig.send(Cmd::IssuesChanged).await;
    assert_eq!(rig.told("a1", &format!("Ada's claim on {key} lapsed.")), 1, "{:?}", rig.lines("a1"));
    rig.idle_again("a1").await;
    rig.send(Cmd::IssuesChanged).await;
    assert_eq!(rig.told("a1", "lapsed."), 1, "told once");
}

#[tokio::test(flavor = "multi_thread")]
async fn the_superagents_assignment_is_told_to_the_agent() {
    let _clock = crate::core_runtime::wakeups::TEST_CLOCK.lock().await;
    let rig = rig(json!({})).await;
    let issue = rig.add("Take this", None);
    let key = is(&issue, "key").to_string();
    let patch = Patch { agent_id: Some(json!("a2")), ..Patch::default() };
    rig.desk().store.update_issue(is(&issue, "id"), &patch, now(), &Actor::Super).unwrap();
    rig.send(Cmd::IssuesChanged).await;
    assert_eq!(rig.told("a2", &format!("{key} was assigned to Bo; it holds the claim now.")), 1, "{:?}", rig.lines("a2"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_split_parent_is_released_and_its_holder_told() {
    let _clock = crate::core_runtime::wakeups::TEST_CLOCK.lock().await;
    let rig = rig(json!({})).await;
    let parent = rig.add("Too big", None);
    let key = is(&parent, "key").to_string();
    rig.claim(&key, "a1", now());
    let part = rig.add("The first part", Some(is(&parent, "id")));
    rig.desk().store.release_split_parents(&Actor::Podcode, now()).unwrap();
    rig.send(Cmd::IssuesChanged).await;
    assert_eq!(rig.told("a1", &format!("{key} was split; PodCode released Ada's claim on it.")), 1, "{:?}", rig.lines("a1"));
    let _ = part;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_claim_that_outlived_a_restart_is_asked_about_once() {
    let _clock = crate::core_runtime::wakeups::TEST_CLOCK.lock().await;
    let first = rig(json!({})).await;
    let key = is(&first.add("Before the restart", None), "key").to_string();
    first.claim(&key, "a1", now());
    let path = first.path.clone();
    // PodCode starts again on the same folder: Ada is asked to resume or release, once.
    let second = boot(&path).await;
    second.send(Cmd::ClaimTick { warn: false, max: Some(0) }).await;
    assert_eq!(second.told("a1", &format!("PodCode restarted; Ada still holds {key}.")), 1, "{:?}", second.lines("a1"));
    second.idle_again("a1").await;
    second.send(Cmd::ClaimTick { warn: false, max: Some(0) }).await;
    assert_eq!(second.told("a1", "PodCode restarted;"), 1, "asked once");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_failed_review_goes_back_to_its_developer() {
    let _clock = crate::core_runtime::wakeups::TEST_CLOCK.lock().await;
    let rig = rig(json!({})).await;
    let added = rig.add("Reviewed", None);
    let key = is(&added, "key").to_string();
    rig.claim(&key, "a1", now());
    let issue = rig.desk().store.issue(is(&added, "id")).unwrap();
    rig.send(Cmd::SentBack { issue: Value::Object(issue), reviewer: "Kai".into(), findings: "The test is flaky.".into() }).await;
    assert_eq!(rig.told("a1", &format!("{key} failed review by Kai; PodCode sent it back to Ada.")), 1, "{:?}", rig.lines("a1"));
}

/// A turn PodCode started to warn of a lapse renews only what the holder then works on: one that did
/// nothing leaves the lease running out, as manager.ts turnEnded renews before it forgets the warning
/// (ACH-159). The core queued its renewal behind that forgetting, so such a turn renewed the claim.
#[tokio::test(flavor = "multi_thread")]
async fn a_warning_turn_that_does_nothing_leaves_the_lease_running_out() {
    let _clock = crate::core_runtime::wakeups::TEST_CLOCK.lock().await;
    let rig = rig(json!({})).await;
    let added = rig.add("Hold this one", None);
    let key = is(&added, "key").to_string();
    rig.claim(&key, "a1", now() - 26.0 * MINUTE);
    rig.send(Cmd::ClaimTick { warn: true, max: None }).await;
    assert_eq!(rig.told("a1", "lapses in about"), 1, "{:?}", rig.lines("a1"));
    let issue = rig.desk().store.issue(is(&added, "id")).unwrap();
    let left = (issue["claim"]["leaseUntil"].as_f64().unwrap() - now()) / MINUTE;
    assert!(left < 5.0, "the lease still ends within the warning's 5 minutes, not renewed: {left:.1} min left");
}

/// ACH-465: a claim past its lease whose holder is working is checked under the issue store's own
/// lock (expire_claims' `working`). The check read the issues again, a second lock on the same thread
/// that never returned: the core's one thread stopped, /api/health with it, whenever a list_ready_issues
/// or the minute's tick met such a claim. Run on a thread of its own, so the old code fails here
/// instead of hanging the suite.
#[tokio::test]
async fn an_expired_claim_of_a_working_holder_is_checked_without_taking_the_issue_lock_twice() {
    let rig = rig(json!({})).await;
    let key = rig.add("Held while working", None).get("key").and_then(Value::as_str).unwrap().to_string();
    rig.claim(&key, "a1", now() - 31.0 * MINUTE);
    rig.core.store.lock().await.agent_mut("a1").unwrap()["status"] = json!("working");
    let desk = rig.comms.comms().and_then(|c| c.issue_desk()).expect("the issue tools' desk");
    let core = rig.core.clone();
    let (done, finished) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        runtime.block_on(desk.expire_claims(&core, now()));
        let _ = done.send(());
    });
    assert!(finished.recv_timeout(std::time::Duration::from_secs(10)).is_ok(), "expire_claims never returned: it took the issue store's lock twice");
    // Its only claim, and it is working on it: kept, as TypeScript's claimTouched keeps it.
    let issue = rig.desk().store.issues().unwrap().into_iter().find(|g| g.get("key").and_then(Value::as_str) == Some(key.as_str())).unwrap();
    assert_eq!(issue.get("claim").and_then(|c| c.get("agentId")), Some(&json!("a1")));
}

/// manager.ts claimWorking's stuck rule, which the issue tools' expire_claims now applies as the turn
/// loop does (ACH-465): a runner still busy after its turn (Antigravity's, until agy's process closes)
/// keeps its holder's claim only while that turn was heard from lately.
#[test]
fn a_turn_is_alive_while_heard_from_within_the_quiet_limit_or_the_age_rule_with_a_tool_running() {
    let now = 100.0 * MINUTE;
    let at = |minutes_ago: f64| Some((now - minutes_ago * MINUTE) as i64);
    assert!(super::turn_alive(None, false, now), "never heard from: alive, as `last === undefined`");
    assert!(super::turn_alive(at(15.0), false, now));
    assert!(!super::turn_alive(at(31.0), false, now), "quiet past 15 minutes: stuck, so the lease lapses");
    assert!(super::turn_alive(at(31.0), true, now), "a tool call still running: the 45-minute age rule");
    assert!(!super::turn_alive(at(46.0), true, now));
}

#[tokio::test]
async fn daily_spend_blocks_autonomous_claim_warnings() {
    let _clock = crate::core_runtime::wakeups::TEST_CLOCK.lock().await;
    let rig = rig(json!({"superDailyBudgetUsd":1})).await;
    let at = chrono::DateTime::from_timestamp_millis(now() as i64).unwrap().with_timezone(&podcode_core::localtime::process_zone());
    rig.desk().store.add_autonomous_cost(1.0, &at).unwrap();
    let key = is(&rig.add("Wait for tomorrow", None), "key").to_string();
    rig.claim(&key, "a1", now() - 26.0 * MINUTE);
    rig.send(Cmd::ClaimTick { warn: true, max: None }).await;
    assert_eq!(rig.told("a1", "lapses in about"), 0);
    let issue = rig.desk().store.issue_by_ref(&key).unwrap();
    rig.send(Cmd::SentBack { issue: Value::Object(issue), reviewer: "Kai".into(), findings: "Please fix".into() }).await;
    assert!(rig.lines("a1").is_empty(), "an exhausted budget also holds failed-review turns");
}

// ACH-560. Inspect bookkeeping without making the fields public in production.
impl Upkeep {
    pub(in crate::core_runtime::turns) fn warning_counts(&self) -> [usize; 3] {
        [self.lapse_warned.len(), self.lapse_warned_progress.len(), self.claim_tool_work.len()]
    }
}
