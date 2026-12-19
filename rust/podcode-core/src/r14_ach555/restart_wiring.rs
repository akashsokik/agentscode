//! ACH-555: restartSlotWiring's Decisions entry lifecycle, with a fake slot only.
//! No worker or application is launched. The real native desk, store and watcher run.
use crate::core_runtime::comms::CommsService;
use crate::core_runtime::{
    issues::IssuesService,
    restart_arming::{RestartDesk, Slot, RESTART_POLL_MS},
    runtime::Runtime,
    super_commands::SuperDesk,
    wakeups::WakeupsService,
};
use serde_json::{json, Value};
use std::sync::{
    atomic::{AtomicBool, AtomicUsize, Ordering},
    Arc, Mutex,
};

const RUN: &str = "11111111-2222-3333-4444-555555555555";
const NAMES: [&str; 15] = [
    "target",
    "build",
    "bundle",
    "idle",
    "window_before",
    "unlocked",
    "backup",
    "mail_before",
    "restart",
    "mail_after",
    "served_commit",
    "window_after",
    "signature",
    "render",
    "grants",
];
fn state(phase: &str, target: Option<&str>, checks: &[(&str, &str, &str)]) -> Value {
    let mut value = json!({"version":1,"id":RUN,"requestedAt":1,"updatedAt":2,"phase":phase,"built":{},"history":[],"checks":{}});
    for name in NAMES {
        value["checks"][name] = json!({"status":"pending","detail":"Not checked yet.","at":1});
    }
    for (name, status, detail) in checks {
        value["checks"][*name] = json!({"status":status,"detail":detail,"at":1});
    }
    if let Some(target) = target {
        value["target"] = json!(target);
    }
    value
}
fn complete(phase: &str, target: &str) -> Value {
    state(
        phase,
        Some(target),
        &NAMES
            .iter()
            .map(|n| {
                (
                    *n,
                    "passed",
                    if *n == "backup" {
                        "/data/restart-slot/run/previous.app"
                    } else {
                        "ok"
                    },
                )
            })
            .collect::<Vec<_>>(),
    )
}
struct Stand {
    reads: AtomicUsize,
    on: AtomicBool,
    paths: Mutex<(String, Option<String>)>,
    state: Mutex<Option<Value>>,
    starts: Mutex<Vec<Value>>,
    error: Mutex<Option<String>>,
    /// Whether the slot's worker still runs (ACH-598).
    alive: AtomicBool,
}
impl Slot for Arc<Stand> {
    fn worker_alive(&self, _: &Value) -> Result<bool, String> {
        Ok(self.alive.load(Ordering::SeqCst))
    }
    fn on(&self) -> bool {
        self.on.load(Ordering::SeqCst)
    }
    fn paths(&self) -> (String, Option<String>) {
        self.paths.lock().unwrap().clone()
    }
    fn start(&self, options: &Value) -> Result<Value, String> {
        if let Some(error) = self.error.lock().unwrap().clone() {
            return Err(error);
        }
        self.starts.lock().unwrap().push(options.clone());
        let value = state("queued", None, &[]);
        *self.state.lock().unwrap() = Some(value.clone());
        Ok(value)
    }
    fn read(&self, _: &Value) -> Result<Option<Value>, String> {
        self.reads.fetch_add(1, Ordering::SeqCst);
        Ok(self.state.lock().unwrap().clone())
    }
}
struct Team {
    root: tempfile::TempDir,
    core: Arc<Runtime>,
    issues: Arc<IssuesService>,
    wakeups: Arc<WakeupsService>,
    desk: Arc<SuperDesk>,
    restart: Arc<RestartDesk>,
    slot: Arc<Stand>,
}
impl Team {
    async fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let repo = root.path().join("podcode");
        std::fs::create_dir_all(&repo).unwrap();
        std::fs::write(root.path().join("state.json"),json!({"projects":[{"id":"p","name":"podcode","path":repo,"code":"ACH"}],"agents":[
            {"id":"ada","name":"Ada","role":"dev","engine":"claude","projectIds":["p"],"status":"idle"},
            {"id":"sup","name":"SuperAgent","role":"super","engine":"claude","projectIds":null,"status":"working","currentTask":{"source":"user","summary":"Go."}}],
            "settings":{"superPaused":true,"superAutonomy":"full","superQuietFrom":"00:00","superQuietTo":"00:00"}}).to_string()).unwrap();
        let issues = Arc::new(IssuesService::default());
        let comms = Arc::new(CommsService::new(issues.clone()));
        let wakeups = Arc::new(WakeupsService::with_env(
            issues.clone(),
            comms.clone(),
            crate::core_runtime::wakeups::Env {
                now: Arc::new(|| 1_000_000.),
                ..Default::default()
            },
        ));
        let core = Runtime::boot(
            root.path(),
            vec![issues.clone(), comms.clone(), wakeups.clone()],
        )
        .unwrap();
        core.set_public_port(4320);
        let desk = SuperDesk::new(
            issues.issues().unwrap(),
            comms.comms().unwrap(),
            Arc::new(|| 1_000_000.),
        );
        desk.attach(&core);
        let slot = Arc::new(Stand {
            reads: AtomicUsize::new(0),
            on: AtomicBool::new(true),
            paths: Mutex::new((
                root.path().join("PodCode.app").to_string_lossy().into(),
                Some("/usr/bin/true".into()),
            )),
            state: Mutex::new(None),
            starts: Mutex::new(vec![]),
            error: Mutex::new(None),
            alive: AtomicBool::new(true),
        });
        let restart = RestartDesk::new(
            issues.clone(),
            wakeups.clone(),
            Arc::new(slot.clone()),
            true,
        );
        restart.set_core(&core);
        desk.set_restart(restart.clone());
        Self {
            root,
            core,
            issues,
            wakeups,
            desk,
            restart,
            slot,
        }
    }
    async fn arm(&self, project: bool) -> Result<Value, crate::state::mailbox::MailError> {
        let caller = self.core.store.lock().await.agent("sup").cloned().unwrap();
        let mut input = json!({"kind":"restart","summary":"Restart PodCode onto main","why":"The board is merged.","agent":"Ada","undo":"Restart onto the backup app."});
        if project {
            input["project"] = json!("podcode");
        }
        self.desk
            .call(
                &self.core,
                &caller,
                "take_action",
                input.as_object().unwrap(),
            )
            .await
    }
    fn entries(&self) -> Vec<Value> {
        self.issues.issues().unwrap().store.view(None).unwrap()["log"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|e| e.get("restartSlot").is_some())
            .cloned()
            .collect()
    }
    async fn pending(&self) -> Vec<Value> {
        self.core
            .store
            .lock()
            .await
            .super_pending()
            .iter()
            .filter(|v| v["key"].as_str().unwrap_or("").starts_with("restart:"))
            .cloned()
            .collect()
    }
    fn set(&self, value: Value) {
        *self.slot.state.lock().unwrap() = Some(value);
    }
    async fn tick(&self) {
        tokio::task::yield_now().await;
        tokio::time::advance(std::time::Duration::from_millis(RESTART_POLL_MS)).await;
        tokio::task::yield_now().await;
    }
}

#[tokio::test(start_paused = true)]
async fn arm_retarget_verify_fail_and_resume_the_same_decisions_entry() {
    let t = Team::new().await;
    let a = "a".repeat(40);
    let b = "b".repeat(40);
    let before = t.core.store.lock().await.messages().len();
    let out = t.arm(true).await.unwrap();
    assert_eq!(out["done"], "restart");
    assert!(out["note"]
        .as_str()
        .unwrap()
        .contains("restart slot builds the newest local main"));
    assert_eq!(t.slot.starts.lock().unwrap().len(), 1);
    assert_eq!(
        t.slot.starts.lock().unwrap()[0],
        json!({"repo":t.root.path().join("podcode"),"dataDir":t.core.data_dir,"appPath":t.root.path().join("PodCode.app"),"runtime":"/usr/bin/true","origin":"http://127.0.0.1:4320"})
    );
    let entry = t.entries()[0].clone();
    assert_eq!(t.entries().len(), 1);
    assert_eq!(entry["tool"], "take_action");
    assert_eq!(entry["why"], "The board is merged.");
    assert_eq!(entry["restartSlot"]["id"], RUN);
    assert_eq!(
        entry["restartSlot"]["repo"],
        json!(t.root.path().join("podcode"))
    );
    assert_eq!(entry["restartSlot"]["done"], false);
    assert!(entry["summary"]
        .as_str()
        .unwrap()
        .starts_with("Restart to the newest main: armed."));
    assert_eq!(entry["undo"]["how"], "Restart onto the backup app.");
    assert_eq!(t.core.store.lock().await.messages().len(), before);
    // A real paused-clock watcher replaces the former private Node timer assertion.
    t.set(state("building", Some(&a), &[("target", "passed", &a)]));
    t.tick().await;
    assert_eq!(
        t.entries()[0]["summary"],
        "Restart to aaaaaaa: building it."
    );
    let again = t.arm(true).await.unwrap();
    assert_eq!(t.slot.starts.lock().unwrap().len(), 1);
    assert_eq!(t.entries().len(), 1);
    assert!(again["note"]
        .as_str()
        .unwrap()
        .contains("armed already. It builds the newest local main by itself"));
    t.set(state("building", Some(&b), &[("target", "passed", &b)]));
    t.restart.sync(&t.core).await;
    assert_eq!(
        t.entries()[0]["summary"],
        "Restart to bbbbbbb: building it."
    );
    t.set(state("restarting", Some(&b), &[]));
    let late = t.arm(true).await.unwrap();
    assert_eq!(t.slot.starts.lock().unwrap().len(), 1);
    assert!(late["note"]
        .as_str()
        .unwrap()
        .contains("under way now. Ask again once it is verified"));
    t.set(state(
        "waiting",
        Some(&a),
        &[
            ("target", "passed", &a),
            ("build", "passed", "built"),
            ("bundle", "passed", "one React"),
            ("idle", "waiting", "2 agents mid-turn"),
        ],
    ));
    t.restart.sync(&t.core).await;
    assert_eq!(
        t.entries()[0]["summary"],
        "Restart to aaaaaaa: built, waiting for no agent mid-turn (2 agents mid-turn)."
    );
    let link = t.entries()[0]["restartSlot"].clone();
    assert_eq!(
        link["checks"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v["name"].as_str().unwrap())
            .collect::<Vec<_>>(),
        NAMES
    );
    assert_eq!(
        link["checks"]
            .as_array()
            .unwrap()
            .iter()
            .find(|v| v["name"] == "idle")
            .unwrap(),
        &json!({"name":"idle","status":"waiting","detail":"2 agents mid-turn"})
    );
    t.set(state("restarting", Some(&a), &[]));
    t.restart.sync(&t.core).await;
    assert_eq!(
        t.entries()[0]["summary"],
        "Restart to aaaaaaa: restarting PodCode."
    );
    t.set(state(
        "verifying",
        Some(&a),
        &[
            ("target", "passed", &a),
            ("build", "passed", ""),
            ("bundle", "passed", ""),
            ("restart", "passed", ""),
        ],
    ));
    t.restart.sync(&t.core).await;
    assert_eq!(
        t.entries()[0]["summary"],
        "Restart to aaaaaaa: restarted, checking it (4 of 15 checks passed)."
    );
    assert!(t.pending().await.is_empty());
    t.set(complete("complete", &a));
    t.tick().await;
    assert_eq!(t.entries().len(), 1);
    assert_eq!(t.entries()[0]["id"], entry["id"]);
    assert_eq!(
        t.entries()[0]["summary"],
        "Restart to aaaaaaa: verified, all 15 checks passed."
    );
    assert_eq!(t.entries()[0]["restartSlot"]["done"], true);
    assert_eq!(
        t.entries()[0]["restartSlot"]["backup"],
        "/data/restart-slot/run/previous.app"
    );
    assert_eq!(t.pending().await.len(), 1);
    assert_eq!(
        t.pending().await[0]["text"],
        "Restart to aaaaaaa: verified, all 15 checks passed."
    );
    assert!(t.restart.open_entry().is_none());
    let reads = t.slot.reads.load(Ordering::SeqCst);
    t.tick().await;
    assert_eq!(
        t.slot.reads.load(Ordering::SeqCst),
        reads,
        "the completed entry stops being polled"
    );
    assert_eq!(t.pending().await.len(), 1);
    t.arm(true).await.unwrap();
    assert_eq!(t.slot.starts.lock().unwrap().len(), 2);
    assert_eq!(t.entries().len(), 2);
    t.set(state(
        "needs_attention",
        Some(&a),
        &[
            ("target", "passed", &a),
            ("build", "failed", "npm run dist exited 1"),
        ],
    ));
    t.restart.sync(&t.core).await;
    assert_eq!(t.entries()[0]["summary"],"Restart to aaaaaaa failed: the build check failed: npm run dist exited 1. Nothing was replaced: the installed app is still the last good build.");
    assert!(t.pending().await[0]["text"]
        .as_str()
        .unwrap()
        .contains("build: failed (npm run dist exited 1)"));
    t.arm(true).await.unwrap();
    let mut failed = complete("needs_attention", &b);
    for (n, s, d) in [
        ("signature", "failed", "Authority changed from PodCode Dev"),
        ("render", "pending", "Not checked yet."),
        ("grants", "pending", "Not checked yet."),
    ] {
        failed["checks"][n] = json!({"status":s,"detail":d,"at":1});
    }
    t.set(failed);
    t.restart.sync(&t.core).await;
    assert_eq!(t.entries()[0]["summary"],"Restart to bbbbbbb failed: the signature check failed: Authority changed from PodCode Dev. The last good build is the backup at /data/restart-slot/run/previous.app.");
    assert_eq!(t.entries()[0]["restartSlot"]["done"], true);
}

#[tokio::test(start_paused = true)]
async fn a_new_desk_resumes_the_persisted_entry_then_stops_when_its_slot_is_replaced() {
    let t = Team::new().await;
    t.arm(true).await.unwrap();
    tokio::task::yield_now().await;
    let id = t.entries()[0]["id"].clone();
    let fresh = RestartDesk::new(
        t.issues.clone(),
        t.wakeups.clone(),
        Arc::new(t.slot.clone()),
        true,
    );
    fresh.set_core(&t.core);
    t.set(state(
        "verifying",
        Some(&"a".repeat(40)),
        &[("restart", "passed", "restarted")],
    ));
    fresh.watch();
    tokio::task::yield_now().await;
    assert_eq!(
        t.entries().iter().find(|e| e["id"] == id).unwrap()["summary"],
        "Restart to aaaaaaa: restarted, checking it (1 of 15 checks passed)."
    );
    assert!(fresh.open_entry().is_some());
    let mut replaced = state("queued", None, &[]);
    replaced["id"] = json!("99999999-2222-3333-4444-555555555555");
    t.set(replaced);
    t.tick().await;
    let entry = t.entries().into_iter().find(|e| e["id"] == id).unwrap();
    assert_eq!(entry["summary"],"Restart: its slot record is gone or replaced by another run, so it is no longer followed. Check PodCode by hand.");
    assert_eq!(entry["restartSlot"]["done"], true);
    assert!(fresh.open_entry().is_none());
}

#[tokio::test(start_paused = true)]
async fn missing_project_runtime_start_failure_and_app_switch_refuse_without_a_log_entry() {
    let t = Team::new().await;
    let e = t.arm(false).await.unwrap_err();
    assert_eq!(e.status, 400);
    assert!(e.message.contains("names its project"));
    t.slot.paths.lock().unwrap().1 = None;
    let e = t.arm(true).await.unwrap_err();
    assert_eq!(e.status, 409);
    assert!(e.message.contains("needs Node installed outside PodCode"));
    t.slot.paths.lock().unwrap().1 = Some("/usr/bin/true".into());
    *t.slot.error.lock().unwrap() =
        Some("The native desktop restart slot currently supports macOS only.".into());
    let e = t.arm(true).await.unwrap_err();
    assert_eq!(e.status, 409);
    assert!(e
        .message
        .contains("did not start: The native desktop restart slot currently supports macOS only"));
    assert!(t.entries().is_empty());
    *t.slot.error.lock().unwrap() =
        Some("Use a stable Node runtime outside the replaceable app bundle.".into());
    let e = t.arm(true).await.unwrap_err();
    assert_eq!(e.status, 409);
    assert_eq!(e.message,"The restart slot did not start: Use a stable Node runtime outside the replaceable app bundle.");
    *t.slot.error.lock().unwrap() = None;
    t.slot.on.store(false, Ordering::SeqCst);
    let e = t.arm(true).await.unwrap_err();
    assert_eq!(e.status, 409);
    assert!(e.message.contains("runs only in the PodCode app"));
    assert!(t.entries().is_empty());
    t.slot.on.store(true, Ordering::SeqCst);
    let repo = t.root.path().join("podcode");
    for name in ["scripts/restart-desktop.sh", "rust/podcode-core/Cargo.toml"] {
        let p = repo.join(name);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, "").unwrap();
    }
    t.arm(false).await.unwrap();
    assert_eq!(
        t.slot.starts.lock().unwrap().last().unwrap()["repo"],
        json!(repo)
    );
}

/// ACH-598: the machine rebooted while the slot waited. Its state stayed "waiting" and its worker was
/// gone, so every later restart was answered "armed already" and nothing ran. A run that is not final
/// and has no worker gets a new one (which takes the dead worker's lock and goes on from the journal).
#[tokio::test(start_paused = true)]
async fn a_waiting_run_whose_worker_died_gets_a_new_worker_when_armed_again() {
    let t = Team::new().await;
    let a = "a".repeat(40);
    t.arm(true).await.unwrap();
    assert_eq!(t.slot.starts.lock().unwrap().len(), 1);
    t.set(state("waiting", Some(&a), &[("target", "passed", &a), ("idle", "waiting", "Ada is mid-turn.")]));
    // Its worker still runs: armed already, and nothing is started.
    let again = t.arm(true).await.unwrap();
    assert!(again["note"].as_str().unwrap().contains("armed already"));
    assert_eq!(t.slot.starts.lock().unwrap().len(), 1);
    // The worker is gone: the same run gets a new worker, on the same entry.
    t.slot.alive.store(false, Ordering::SeqCst);
    let revived = t.arm(true).await.unwrap();
    assert_eq!(revived["done"], "restart");
    let starts = t.slot.starts.lock().unwrap().clone();
    assert_eq!(starts.len(), 2, "a new worker for the run");
    assert_eq!(starts[1], starts[0], "with the run's own options");
    assert_eq!(t.entries().len(), 1, "no second Decisions entry");
    // Not again on the next poll: the new worker gets its moment to take the lock.
    t.restart.sync(&t.core).await;
    t.restart.sync(&t.core).await;
    assert_eq!(t.slot.starts.lock().unwrap().len(), 2);
}

/// ACH-598: a run that ended is never given a worker, whatever its lock says.
#[tokio::test(start_paused = true)]
async fn a_finished_run_is_never_given_a_new_worker() {
    let t = Team::new().await;
    let a = "a".repeat(40);
    t.arm(true).await.unwrap();
    t.slot.alive.store(false, Ordering::SeqCst);
    t.set(complete("complete", &a));
    t.restart.sync(&t.core).await;
    assert_eq!(t.slot.starts.lock().unwrap().len(), 1);
}
