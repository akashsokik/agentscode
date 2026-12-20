//! ACH-555: restart cleanup assertions from restartSlotCleanup.test.ts at d9c3aac4.
//! Every app/repository path is temporary. Execute records argv; no desktop tool runs.
mod refs;
mod sandbox;
use crate::restart_slot::{Deps, Options};
// Used by the restart slot's tests, which run on Unix only (ACH-601).
#[cfg(unix)]
use crate::restart_slot::{
    self,
    native::{CommandOut, Execute, Native},
    RestartSlot,
};
use serde_json::{json, Value};
#[cfg(unix)]
use std::{
    cell::Cell,
    time::{Duration, SystemTime},
};
use std::{
    cell::RefCell,
    fs,
    path::{Path, PathBuf},
    rc::Rc,
};

#[test]
fn update_prompt_monitors_claim_age_blockers_and_decides_without_extra_questions() {
    let now = 1_796_115_600_000.0; // 2026-12-01 09:00 UTC, as the original test.
    let base = json!({"title":"Do it","text":"Do it","projectId":null,"priority":"none","labels":[],"order":0,"createdAt":now,"updatedAt":now,"by":"super","relations":[]});
    let issue = |id: &str, key: &str, status: &str| {
        let mut i = base.clone();
        i["id"] = json!(id);
        i["key"] = json!(key);
        i["status"] = json!(status);
        i
    };
    let mut blocker = issue("i1", "X-1", "in_progress");
    blocker["relations"] = json!([{"type":"blocks","issueId":"i2"}]);
    let blocked = issue("i2", "X-2", "todo");
    let mut claimed = issue("i3", "X-3", "in_progress");
    claimed["agentId"] = json!("a1");
    claimed["claim"] =
        json!({"agentId":"a1","claimedAt":now-95.0*60_000.0,"leaseUntil":now+60_000.0});
    let mut done = issue("i4", "X-4", "done");
    done["relations"] = json!([{"type":"blocks","issueId":"i3"}]);
    let prompt =
        |issues: &[Value]| crate::superwatch::update_prompt(&[], &[], now, issues, None, &|_| 0);
    let update = prompt(&[blocker, blocked, claimed, done]);
    for text in [
        "Open issues, in order. Agents claim ready ones themselves; you monitor: watch for a claim that stalls, a review nobody picks up, a failed review or a blocked item. Assign one yourself only for a stall, an urgent item or the user's own ask:",
        "] X-2 todo, blocked by X-1: Do it",
        "] X-3 in_progress, claimed 1 h 35 min ago: Do it",
        "You monitor the team: idle agents claim ready issues themselves. Step in where work stalls, loops or fails review, take the steps your Autonomy section allows (merges through take_action after a reviewer's pass, restarts) and tell the user what changed.",
    ] { assert!(update.contains(text), "{text}"); }
    assert!(!update.contains("X-4"));
    assert!(!regex::Regex::new(
        "free agent|give the next todo|delegate_task with its issue|mark it in_progress"
    )
    .unwrap()
    .is_match(&update));
    let empty = prompt(&[]);
    assert!(empty.contains("You monitor the team: idle agents claim ready issues themselves"));
    assert!(empty.contains("decide the rest and report it in one line, with no question"));
    assert!(empty.contains("Use ask_user only for an ask-first step (for_action), the final OK on a finished look demo (look_ok) or restarting an agent the user stopped (stopped_agent), batched into one ask"));
}

#[cfg(unix)] // used by the restart slot's tests, which run on Unix only (ACH-601)
fn run_id(n: usize) -> String {
    format!("0000000{n}-1111-2222-3333-444444444444")
}
#[cfg(unix)] // used by the restart slot's tests, which run on Unix only (ACH-601)
fn build(n: &str) -> String {
    format!("build-{}", n.repeat(40))
}
struct Fixture {
    _root: tempfile::TempDir,
    options: Options,
}
impl Fixture {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let options = Options::from_value(&json!({"repo":root.path().join("repo"),"dataDir":root.path().join("data"),"appPath":root.path().join("installed.app"),"runtime":root.path().join("fixture-runtime")})).unwrap();
        fs::create_dir_all(&options.repo).unwrap();
        fs::create_dir_all(&options.app_path).unwrap();
        Self {
            _root: root,
            options,
        }
    }
    #[cfg(unix)]
    fn make(&self, rel: &str, age: u64) -> PathBuf {
        let dir = self.options.slot_dir().join(rel);
        fs::create_dir_all(&dir).unwrap();
        let at = SystemTime::now() - Duration::from_secs(age * 60);
        fs::File::open(&dir)
            .unwrap()
            .set_times(fs::FileTimes::new().set_accessed(at).set_modified(at))
            .unwrap();
        dir
    }
    #[cfg_attr(not(unix), allow(dead_code))] // its callers are Unix-only tests
    fn names(&self, files: &[PathBuf]) -> Vec<String> {
        let mut names: Vec<_> = files
            .iter()
            .map(|p| {
                p.strip_prefix(self.options.slot_dir())
                    .unwrap()
                    .to_string_lossy()
                    .replace('\\', "/")
            })
            .collect();
        names.sort();
        names
    }
}

#[cfg(unix)]
#[test]
fn cleanup_selects_only_slot_owned_old_builds_and_three_runs_backups() {
    let f = Fixture::new();
    for n in 1..=5 {
        f.make(
            &format!("{}/{}", run_id(n), build(&n.to_string())),
            n as u64 * 10,
        );
        f.make(&format!("{}/previous.app", run_id(n)), n as u64 * 10);
        if n % 2 == 1 {
            f.make(&format!("{}/script-previous.app", run_id(n)), n as u64 * 10);
        }
    }
    f.make(&format!("{}/{}", run_id(1), build("f")), 5);
    f.make("notes/previous.app", 90);
    f.make(&format!("{}/build-not-a-sha", run_id(5)), 90);
    fs::write(
        f.options.slot_dir().join(run_id(4)).join("worker.log"),
        "kept",
    )
    .unwrap();
    std::os::unix::fs::symlink(
        &f.options.app_path,
        f.options
            .slot_dir()
            .join(run_id(4))
            .join("script-previous.app"),
    )
    .unwrap();
    let elsewhere = f._root.path().join("elsewhere");
    fs::create_dir(&elsewhere).unwrap();
    std::os::unix::fs::symlink(
        elsewhere,
        f.options.slot_dir().join(run_id(3)).join(build("e")),
    )
    .unwrap();
    let (builds, backups) = restart_slot::leftovers(&f.options, None).unwrap();
    assert_eq!(restart_slot::KEEP_BACKUPS, 3);
    assert_eq!(
        f.names(&builds),
        (1..=5)
            .map(|n| format!("{}/{}", run_id(n), build(&n.to_string())))
            .collect::<Vec<_>>()
    );
    assert_eq!(
        f.names(&backups),
        [
            format!("{}/previous.app", run_id(4)),
            format!("{}/previous.app", run_id(5)),
            format!("{}/script-previous.app", run_id(5))
        ]
    );
    let (builds, backups) = restart_slot::leftovers(&f.options, Some(&run_id(5))).unwrap();
    assert!(!backups
        .iter()
        .any(|p| p.to_string_lossy().contains(&run_id(5))));
    assert!(!builds
        .iter()
        .any(|p| p.to_string_lossy().contains(&run_id(5))));
    let mut empty = f.options.clone();
    empty.data_dir = f._root.path().join("empty").to_string_lossy().into_owned();
    assert_eq!(
        restart_slot::leftovers(&empty, None).unwrap(),
        (vec![], vec![])
    );
}

// Only cleanup may be reached from an already-terminal journal. Any accidental
// build/restart/health call fails immediately instead of invoking a real service.
struct CleanupOnly {
    removed: Rc<RefCell<Vec<PathBuf>>>,
}
impl Deps for CleanupOnly {
    fn now(&self) -> f64 {
        5.0
    }
    async fn remove_worktree(&self, dir: &Path) -> Option<Result<(), String>> {
        self.removed.borrow_mut().push(dir.to_owned());
        Some(fs::remove_dir_all(dir).map_err(|e| e.to_string()))
    }
    async fn pause(&self, _: f64) {
        panic!("unexpected pause")
    }
    async fn latest_main(&self) -> Result<String, String> {
        panic!("unexpected main read")
    }
    async fn build(&self, _: &str, _: &Path) -> Result<Value, String> {
        panic!("unexpected build")
    }
    async fn bundle(&self, _: &Value) -> Result<Value, String> {
        panic!("unexpected bundle check")
    }
    async fn ready(&self) -> Result<Value, String> {
        panic!("unexpected readiness check")
    }
    async fn signature(&self, _: &str) -> Result<Value, String> {
        panic!("unexpected signature check")
    }
    async fn backup(&self, _: &str, _: &str) -> Result<(), String> {
        panic!("unexpected backup")
    }
    async fn restart(&self, _: &Value, _: &Options, _: &Path) -> Result<Value, String> {
        panic!("unexpected restart")
    }
    async fn served(&self) -> Result<Value, String> {
        panic!("unexpected server check")
    }
    async fn mail(&self) -> Result<Value, String> {
        panic!("unexpected mail read")
    }
    async fn render(&self) -> Result<Value, String> {
        panic!("unexpected browser")
    }
    async fn grants(&self, _: f64) -> Result<Value, String> {
        panic!("unexpected grants check")
    }
}

// Unix only (ACH-601): the restart slot's cleanup, macOS only.
#[cfg(unix)]
#[tokio::test]
async fn final_run_removes_old_worktrees_and_backups_once_and_keeps_installed_app() {
    let f = Fixture::new();
    for n in 1..=5 {
        f.make(
            &format!("{}/{}", run_id(n), build(&n.to_string())),
            n as u64 * 10,
        );
        f.make(&format!("{}/previous.app", run_id(n)), n as u64 * 10);
    }
    fs::write(f.options.slot_dir().join("state.json"),json!({"version":1,"id":run_id(1),"requestedAt":1,"updatedAt":2,"phase":"complete","built":{},"checks":{},"history":[]}).to_string()).unwrap();
    let removed = Rc::new(RefCell::new(Vec::new()));
    let slot = RestartSlot::new(
        f.options.clone(),
        CleanupOnly {
            removed: removed.clone(),
        },
    );
    slot.run().await.unwrap();
    let mut names: Vec<_> = removed
        .borrow()
        .iter()
        .map(|p| p.file_name().unwrap().to_string_lossy().into_owned())
        .collect();
    names.sort();
    assert_eq!(
        names,
        (2..=5).map(|n| build(&n.to_string())).collect::<Vec<_>>()
    );
    assert!(f
        .options
        .slot_dir()
        .join(run_id(1))
        .join(build("1"))
        .exists());
    for n in [1, 2, 3] {
        assert!(f
            .options
            .slot_dir()
            .join(run_id(n))
            .join("previous.app")
            .exists());
    }
    for n in [4, 5] {
        assert!(!f
            .options
            .slot_dir()
            .join(run_id(n))
            .join("previous.app")
            .exists());
    }
    assert!(Path::new(&f.options.app_path).exists());
    let state = restart_slot::read_state(&f.options)
        .unwrap()
        .unwrap()
        .value();
    let logged = state["history"].as_array().unwrap().last().unwrap();
    assert_eq!(logged["phase"], "complete");
    assert!(regex::Regex::new(
        r"^Removed older restart builds and backups: .*build-2{40}.*previous\.app\.$"
    )
    .unwrap()
    .is_match(logged["detail"].as_str().unwrap()));
    slot.run().await.unwrap();
    assert_eq!(
        restart_slot::read_state(&f.options)
            .unwrap()
            .unwrap()
            .value()["history"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
}

// Unix only (ACH-601): the restart slot's cleanup, macOS only; it sets a folder's times through File::open, which Windows refuses.
#[cfg(unix)]
#[test]
fn an_active_run_is_excluded_and_terminal_cleanup_precedes_lease_release() {
    let f = Fixture::new();
    f.make(&format!("{}/{}", run_id(2), build("2")), 20);
    f.make(&format!("{}/{}", run_id(1), build("1")), 10);
    // The original test inspected the TS finally block. Assert the equivalent
    // native terminal guard and release order, in addition to the planner result.
    let source = include_str!("restart_slot/mod.rs");
    assert!(source.contains("if terminal(state.phase()) {\n            let _ = self.clean(&mut state).await;\n        }\n        release.release();"));
    assert!(restart_slot::leftovers(&f.options, Some(&run_id(2)))
        .unwrap()
        .0
        .is_empty());
}

#[cfg(unix)] // used by the restart slot's tests, which run on Unix only (ACH-601)
struct RecordingCommand {
    code: Cell<i64>,
    calls: RefCell<Vec<String>>,
}
#[cfg(unix)]
impl Execute for RecordingCommand {
    async fn run(
        &self,
        bin: &str,
        args: &[String],
        cwd: &Path,
        _: u64,
        _: &[(String, String)],
        _: usize,
    ) -> Result<CommandOut, String> {
        self.calls.borrow_mut().push(format!(
            "{bin} {} @{}",
            args.join(" "),
            cwd.file_name().unwrap().to_string_lossy()
        ));
        Ok(CommandOut {
            code: self.code.get(),
            stdout: String::new(),
            stderr: if self.code.get() == 0 {
                String::new()
            } else {
                "not a worktree".into()
            },
        })
    }
}

// Unix only (ACH-601): the restart slot's cleanup, macOS only.
#[cfg(unix)]
#[tokio::test]
async fn native_cleanup_uses_git_then_removes_and_prunes_only_on_failure() {
    let f = Fixture::new();
    let dir = f.make(&format!("{}/{}", run_id(1), build("a")), 1);
    let native = Native {
        options: f.options.clone(),
        execute: RecordingCommand {
            code: Cell::new(0),
            calls: RefCell::new(vec![]),
        },
        worker: f._root.path().join("unused-worker"),
        zone: chrono_tz::UTC,
    };
    native.remove_worktree(&dir).await.unwrap().unwrap();
    let command = format!("git worktree remove --force {} @repo", dir.display());
    assert_eq!(*native.execute.calls.borrow(), std::slice::from_ref(&command));
    assert!(dir.exists());
    native.execute.calls.borrow_mut().clear();
    native.execute.code.set(1);
    native.remove_worktree(&dir).await.unwrap().unwrap();
    assert_eq!(
        *native.execute.calls.borrow(),
        [command, "git worktree prune @repo".into()]
    );
    assert!(!dir.exists());
}

#[test]
fn native_mcp_names_and_privilege_flags_preserve_the_launcher_contract() {
    use crate::core_runtime::turns_engine::{McpLaunch, COMMS_SERVER};
    let launch = McpLaunch {
        command: "podcode-mcp".into(),
        args: vec![],
        env: vec![],
        tools_url: "http://127.0.0.1:4331/api/comms".into(),
        unavailable: None,
    };
    assert_eq!(COMMS_SERVER, "podcode");
    let ordinary = launch.servers(Some("tok"), "dev", None);
    assert_eq!(ordinary[0]["name"], "podcode");
    let mut keys: Vec<_> = ordinary[0]["env"]
        .as_object()
        .unwrap()
        .keys()
        .filter(|k| k.contains("CODE_"))
        .cloned()
        .collect();
    keys.sort();
    assert_eq!(keys, ["PODCODE_TOKEN", "PODCODE_TOOLS_URL"]);
    let privileged = launch.servers(Some("scratch-token"), "super", None);
    assert_eq!(privileged[0]["args"], json!([]));
    assert_eq!(privileged[0]["env"]["PODCODE_EXECUTIVE"], "1");
    assert_eq!(privileged[0]["env"]["PODCODE_EYES"], "1");
}

mod browser;

mod store_save;

mod restart;

mod remote_create;

mod storage;

mod mail_texts;

mod remote_server;

mod mailbox;

mod super_agent;

mod super_issues;

#[cfg(unix)]
mod push_guard;

mod provider;

mod remote_prs;
