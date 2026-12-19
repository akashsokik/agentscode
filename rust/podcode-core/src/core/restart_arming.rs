//! take_action restart under core=rust (ACH-430): manager.ts armRestart, syncRestart and watchRestart,
//! with restartLine, restartLink and restartReport. take_action itself (its verdicts, approvals and the
//! undo check) is super_commands.rs's (ACH-411); it calls [`RestartDesk::arm`] where takeApprovedAction
//! calls armRestart.
//!
//! The slot is ACH-408's: its worker (restart_slot/worker.rs), started from this binary, and its state
//! file (restart_slot::read_state). Which slot this process may arm is [`mode_of`]'s: started by the
//! desktop app (its channel, ACH-397), the installed app with a Node outside it, as TypeScript's
//! restartPaths; in a contract run, only the run's own scratch paths when the run gives them
//! (PODCODE_CONTRACT_RESTART_SLOT), never the installed app; otherwise none ("not set up here").
//!
//! Its one Decisions entry follows the slot in place: every [`RESTART_POLL_MS`] while it is open, from
//! start-up too (a restart replaces this process), until the slot is verified or failed, when the
//! SuperAgent hears it once through the watcher.

use super::issues::IssuesService;
use super::runtime::Runtime;
use super::super_commands::SuperDesk;
use super::wakeups::WakeupsService;
use crate::state::js;
use crate::state::mailbox::MailError;
use serde_json::{json, Map, Value};
use std::sync::{Arc, Mutex, OnceLock, Weak};

/// Native source marker survives server/ retirement. Pre-Rust source checkouts remain recognized
/// for the explicit source rollback until R14 slice J (docs/rust-migration/R11.md); no TS is read.
pub(crate) fn is_source_repo(dir: &std::path::Path) -> bool {
    dir.join("scripts/restart-desktop.sh").is_file()
        && (dir.join("rust/podcode-core/Cargo.toml").is_file()
            || dir.join("server/restartSlot.ts").is_file())
}

fn fail<T>(status: u16, message: impl Into<String>) -> Result<T, MailError> {
    Err(MailError { status, message: message.into() })
}

/// manager.ts RESTART_POLL_MS: how often an open restart entry is brought in step with its slot.
pub const RESTART_POLL_MS: u64 = 3000;
/// How long after a run's state last changed its worker is taken to be starting, not gone (ACH-598).
const REVIVE_GRACE_MS: f64 = 60_000.0;

/// manager.ts RESTART_CHECKS: the slot's checks, in its order, as the entry names them.
const RESTART_CHECKS: [(&str, &str); 15] = [
    ("target", "target"), ("build", "build"), ("bundle", "bundle guard"), ("idle", "no agent mid-turn"), ("window_before", "signed-in window"),
    ("unlocked", "screen unlocked"), ("backup", "backup"), ("mail_before", "mail before the quit"), ("restart", "restart"), ("mail_after", "mail after the start"),
    ("served_commit", "served commit"), ("window_after", "window after the start"), ("signature", "signature"), ("render", "render"), ("grants", "grants"),
];

/// manager.ts checkName.
fn check_name(name: &str) -> String {
    RESTART_CHECKS.iter().find(|(n, _)| *n == name).map(|(_, said)| said.to_string()).unwrap_or_else(|| name.to_string())
}

fn text(v: Option<&Value>) -> String {
    match v {
        None | Some(Value::Null) => String::new(),
        some => js::string(some),
    }
}

fn head(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

fn check_of<'a>(state: &'a Value, name: &str) -> Option<&'a Value> {
    state.get("checks").and_then(|c| c.get(name)).filter(|c| !c.is_null())
}

/// manager.ts restartLink: the slot's state as the entry keeps it.
pub fn restart_link(state: &Value, repo: &str) -> Value {
    let checks: Vec<Value> = RESTART_CHECKS.iter().map(|(name, _)| {
        let check = check_of(state, name);
        let status = match check.and_then(|c| c.get("status")) {
            None | Some(Value::Null) => "pending".to_string(),
            some => js::string(some),
        };
        json!({ "name": name, "status": status, "detail": js::clip(&text(check.and_then(|c| c.get("detail"))), 300) })
    }).collect();
    let backup = check_of(state, "backup").filter(|b| js::is(b, "status", "passed")).map(|b| b.get("detail").cloned().unwrap_or(Value::Null)).filter(|d| js::truthy(Some(d)));
    let phase = js::string(state.get("phase"));
    let mut link = Map::new();
    link.insert("id".into(), state.get("id").cloned().unwrap_or(Value::Null));
    link.insert("repo".into(), json!(repo));
    link.insert("phase".into(), json!(phase));
    if js::truthy(state.get("target")) {
        link.insert("target".into(), state["target"].clone());
    }
    link.insert("checks".into(), Value::Array(checks));
    if let Some(backup) = backup {
        link.insert("backup".into(), backup);
    }
    link.insert("done".into(), json!(phase == "complete" || phase == "needs_attention"));
    Value::Object(link)
}

/// manager.ts restartLine: the entry's one line for the slot's state.
pub fn restart_line(state: &Value) -> String {
    let to = match state.get("target").and_then(Value::as_str).filter(|t| !t.is_empty()) {
        Some(t) => head(t, 7),
        None => "the newest main".into(),
    };
    let status = |name: &str| check_of(state, name).and_then(|c| c.get("status")).and_then(Value::as_str).map(str::to_string);
    let said = |c: Option<&Value>| js::clip(&text(c.and_then(|c| c.get("detail"))), 160);
    let waiting = RESTART_CHECKS.iter().find(|(n, _)| status(n).as_deref() == Some("waiting"));
    let failed = RESTART_CHECKS.iter().find(|(n, _)| status(n).as_deref() == Some("failed"));
    let passed = RESTART_CHECKS.iter().filter(|(n, _)| status(n).as_deref() == Some("passed")).count();
    match state.get("phase").and_then(Value::as_str).unwrap_or("") {
        "queued" => "Restart to the newest main: armed. The slot builds it, waits for no agent mid-turn and a signed-in window, then restarts PodCode and checks it.".into(),
        "building" => format!("Restart to {to}: building it."),
        "waiting" => format!("Restart to {to}: built, waiting{}.", waiting.map(|(n, _)| format!(" for {} ({})", check_name(n), said(check_of(state, n)))).unwrap_or_default()),
        "restarting" => format!("Restart to {to}: restarting PodCode."),
        "verifying" => format!("Restart to {to}: restarted, checking it ({passed} of {} checks passed).", RESTART_CHECKS.len()),
        "complete" => format!("Restart to {to}: verified, all {} checks passed.", RESTART_CHECKS.len()),
        "needs_attention" => {
            let what = match failed {
                Some((n, _)) => format!("the {} check failed: {}", check_name(n), said(check_of(state, n))),
                None => {
                    let error = js::clip(&text(state.get("error")), 160);
                    if error.is_empty() { "it stopped".into() } else { error }
                }
            };
            let swapped = status("restart").as_deref() == Some("passed");
            let backup = if status("backup").as_deref() == Some("passed") { text(check_of(state, "backup").and_then(|b| b.get("detail"))) } else { String::new() };
            let fallback = if swapped {
                if backup.is_empty() { "PodCode was replaced, and no backup was recorded.".to_string() } else { format!("The last good build is the backup at {backup}.") }
            } else {
                format!("Nothing was replaced: the installed app is still the last good build{}.", if backup.is_empty() { String::new() } else { format!(" (backed up at {backup} too)") })
            };
            format!("Restart to {to} failed: {what}. {fallback}")
        }
        // TypeScript's switch has no other phase: its line is undefined.
        _ => String::new(),
    }
}

/// manager.ts restartReport: the line, and each check that did not pass.
pub fn restart_report(summary: &str, link: &Value) -> String {
    let notable: Vec<String> = link.get("checks").and_then(Value::as_array).cloned().unwrap_or_default().iter().filter(|c| !js::is(c, "status", "passed")).map(|c| {
        let detail = text(c.get("detail"));
        format!("{}: {}{}", check_name(&text(c.get("name"))), text(c.get("status")), if detail.is_empty() { String::new() } else { format!(" ({detail})") })
    }).collect();
    format!("{summary}{}", if notable.is_empty() { String::new() } else { format!(" Checks not passed: {}.", notable.join("; ")) })
}

// ---- the slot ---------------------------------------------------------------------------------------

/// Which restart slot this process may arm.
#[derive(Debug, PartialEq)]
pub enum Mode {
    /// None: "not set up here" (a server the app did not start, or a contract run without paths).
    Off,
    /// The desktop app started it: the installed app, and a Node outside it.
    App,
    /// A contract run's own scratch app and Node (ALL-D20): never the installed app.
    Contract { app_path: String, runtime: Option<String> },
}

/// The mode from what this process knows: a contract run decides by its own paths alone, so it never
/// falls back to the installed app; outside one, the override is never read.
pub fn mode_of(contract_run: bool, contract_paths: Option<&str>, desktop: bool) -> Mode {
    if contract_run {
        let paths = contract_paths.and_then(|t| serde_json::from_str::<Value>(t).ok());
        return match paths.as_ref().and_then(|p| p.get("appPath")).and_then(Value::as_str).filter(|a| std::path::Path::new(a).is_absolute()) {
            Some(app) => Mode::Contract { app_path: app.into(), runtime: paths.as_ref().and_then(|p| p.get("runtime")).and_then(Value::as_str).map(String::from) },
            None => Mode::Off,
        };
    }
    if desktop { Mode::App } else { Mode::Off }
}

/// What arming asks of the slot: stand-ins in tests.
pub trait Slot: Send + Sync {
    /// Whether this process arms the slot at all (TypeScript: restartSlotStart is set).
    fn on(&self) -> bool;
    /// restartSlotPaths: the installed app, and a Node outside it (None: none found).
    fn paths(&self) -> (String, Option<String>);
    /// restartSlotStart: the state it started in, or why it did not start.
    fn start(&self, options: &Value) -> Result<Value, String>;
    /// restartSlotRead: the state file, None when there is none.
    fn read(&self, options: &Value) -> Result<Option<Value>, String>;
    /// Whether the slot's worker still runs (ACH-598). A stand-in with no worker says yes.
    fn worker_alive(&self, _options: &Value) -> Result<bool, String> {
        Ok(true)
    }
}

/// The real slot: ACH-408's worker and state file, in the mode this process is in.
pub struct RealSlot;

impl RealSlot {
    fn mode() -> Mode {
        mode_of(super::wakeups::contract_run(), std::env::var("PODCODE_CONTRACT_RESTART_SLOT").ok().as_deref(), crate::desktop::client().is_some())
    }
}

impl Slot for RealSlot {
    fn on(&self) -> bool {
        Self::mode() != Mode::Off
    }
    fn paths(&self) -> (String, Option<String>) {
        match Self::mode() {
            Mode::Contract { app_path, runtime } => (app_path, runtime),
            // manager.ts restartPaths.
            _ => ("/Applications/PodCode.app".into(), ["/opt/homebrew/bin/node", "/usr/local/bin/node"].into_iter().find(|p| std::path::Path::new(p).exists()).map(String::from)),
        }
    }
    fn start(&self, options: &Value) -> Result<Value, String> {
        let binary = std::env::current_exe().map_err(|e| e.to_string())?;
        let env: Vec<(String, String)> = std::env::vars().collect();
        crate::restart_slot::worker::start(options, &binary, &env, cfg!(target_os = "macos")).map(|started| started.state)
    }
    fn read(&self, options: &Value) -> Result<Option<Value>, String> {
        let options = crate::restart_slot::Options::from_value(options)?;
        crate::restart_slot::read_state(&options).map(|s| s.map(|s| s.value()))
    }
    fn worker_alive(&self, options: &Value) -> Result<bool, String> {
        let options = crate::restart_slot::Options::from_value(options)?;
        Ok(crate::restart_slot::worker_alive(&options))
    }
}

// ---- the desk ---------------------------------------------------------------------------------------

/// take_action's part of an arming: what its Decisions entry says and how it was decided.
pub struct How<'a> {
    pub why: &'a str,
    pub undo: Option<&'a str>,
    pub no_undo: Option<&'a str>,
    pub for_user: bool,
    pub verdict: &'a str,
    /// The SuperAgent's Autonomy level, for an entry acted on without asking.
    pub level: &'a str,
    pub approval: Option<&'a Value>,
}

/// The restart slot's desk: arming, and following the open entry.
pub struct RestartDesk {
    issues: Arc<IssuesService>,
    wakeups: Arc<WakeupsService>,
    slot: Arc<dyn Slot>,
    /// Whether the poll timer runs (tests drive each pass themselves).
    poll: bool,
    following: Mutex<bool>,
    /// When the poll last looked for the worker, and when a new one was last started (ACH-598): each
    /// at most once per [`REVIVE_GRACE_MS`]. Arming looks at once, but never starts a second one sooner.
    looked: Mutex<Option<std::time::Instant>>,
    revived: Mutex<Option<std::time::Instant>>,
    core: OnceLock<Weak<Runtime>>,
}

impl RestartDesk {
    pub fn new(issues: Arc<IssuesService>, wakeups: Arc<WakeupsService>, slot: Arc<dyn Slot>, poll: bool) -> Arc<RestartDesk> {
        Arc::new(RestartDesk { issues, wakeups, slot, poll, following: Mutex::new(false), looked: Mutex::new(None), revived: Mutex::new(None), core: OnceLock::new() })
    }

    pub fn set_core(&self, core: &Arc<Runtime>) {
        let _ = self.core.set(Arc::downgrade(core));
    }

    /// The slot this desk arms and reads (local_update.rs starts through it too, ACH-474).
    pub(crate) fn slot(&self) -> &Arc<dyn Slot> {
        &self.slot
    }

    /// manager.ts restartOptions: the slot's paths for a repository, or why there is none.
    pub(crate) fn options(&self, core: &Runtime, repo: &str) -> Result<Value, String> {
        let (app_path, runtime) = self.slot.paths();
        let Some(runtime) = runtime else { return Err("The restart slot needs Node installed outside PodCode (Homebrew or /usr/local); none was found.".into()) };
        let port = core.public_port().map(|p| p.to_string()).unwrap_or_default();
        Ok(json!({ "repo": repo, "dataDir": core.data_dir, "appPath": app_path, "runtime": runtime, "origin": format!("http://127.0.0.1:{port}") }))
    }

    /// manager.ts openRestartEntry: the restart entry still following its slot, newest first.
    pub(crate) fn open_entry(&self) -> Option<Value> {
        let issues = self.issues.issues()?;
        let view = issues.store.view(None).ok()?;
        view.get("log").and_then(Value::as_array)?.iter().find(|a| a.get("restartSlot").is_some_and(|s| s.is_object() && !js::truthy(s.get("done")))).cloned()
    }

    /// manager.ts ownProject: the one project that holds PodCode's restart scripts.
    async fn own_project(core: &Runtime) -> Option<Value> {
        let store = core.store.lock().await;
        let own: Vec<Value> = store.projects().filter(|p| {
            let dir = std::path::PathBuf::from(js::string(p.get("path")));
            is_source_repo(&dir)
        }).cloned().collect();
        if own.len() == 1 { own.into_iter().next() } else { None }
    }

    /// manager.ts armRestart: arms the slot once; asked again while it is armed, the same entry.
    pub async fn arm(self: &Arc<Self>, desk: &SuperDesk, core: &Runtime, named: Option<&Value>, target: &Value, how: How<'_>) -> Result<Value, MailError> {
        let project = match named {
            Some(p) => Some(p.clone()),
            None => Self::own_project(core).await,
        };
        let Some(project) = project else { return fail(400, "A restart names its project: PodCode's own source, whose newest main it builds.") };
        if !self.slot.on() {
            return fail(409, "The restart slot runs only in the PodCode app; it is not set up here.");
        }
        let repo = js::string(project.get("path"));
        let options = self.options(core, &repo).map_err(|m| MailError { status: 409, message: m })?;
        // The open entry as the slot stands now: a run that finished since is final, and a new one starts.
        if self.open_entry().is_some() {
            self.sync_as(core, true).await;
        }
        if let Some(open) = self.open_entry() {
            let link = &open["restartSlot"];
            let phase = js::string(link.get("phase"));
            let late = phase == "restarting" || phase == "verifying";
            if let Some(a) = how.approval {
                desk.consume_ask(&js::string(a.get("id")), &js::string(open.get("id")))?;
            }
            let note = if late {
                format!("A restart to {} is under way now. Ask again once it is verified, to go to a newer main.", link.get("target").and_then(Value::as_str).map(|t| head(t, 7)).unwrap_or_else(|| "main".into()))
            } else {
                "A restart is armed already. It builds the newest local main by itself, so it takes the newer commits: no second restart.".into()
            };
            return Ok(json!({ "done": "restart", "verdict": how.verdict, "receipt": { "restart": phase, "entry": open.get("id") }, "note": note }));
        }
        let started = self.slot.start(&options).map_err(|m| MailError { status: 409, message: format!("The restart slot did not start: {m}") })?;
        let mut action = Map::new();
        action.insert("tool".into(), json!("take_action"));
        action.insert("why".into(), json!(how.why));
        action.insert("summary".into(), json!(restart_line(&started)));
        if how.for_user {
            action.insert("forUser".into(), json!(true));
        }
        if how.verdict == "act" {
            action.insert("autonomy".into(), json!(how.level));
        }
        if let Some(undo) = how.undo {
            action.insert("undo".into(), json!({ "kind": "reverse", "how": undo, "agentId": js::string(target.get("id")) }));
        } else if let Some(no_undo) = how.no_undo {
            action.insert("noUndo".into(), json!(no_undo));
        }
        action.insert("restartSlot".into(), restart_link(&started, &repo));
        let entry = desk.record_entry(core, action).await?;
        if let Some(a) = how.approval {
            desk.consume_ask(&js::string(a.get("id")), &js::string(entry.get("id")))?;
        }
        self.watch();
        Ok(json!({
            "done": "restart", "verdict": how.verdict, "receipt": { "restart": started.get("phase"), "entry": entry.get("id") },
            "note": "The restart slot builds the newest local main, waits for no agent mid-turn and a signed-in window, restarts PodCode and checks it. Its Decisions entry follows it, and the result comes to you as an update.",
        }))
    }

    /// manager.ts watchRestart: follow the open entry every few seconds until its slot is done.
    pub fn watch(self: &Arc<Self>) {
        if !self.poll || self.open_entry().is_none() {
            return;
        }
        let Some(core) = self.core.get().and_then(Weak::upgrade) else { return };
        {
            let mut following = self.following.lock().unwrap_or_else(|p| p.into_inner());
            if *following {
                return;
            }
            *following = true;
        }
        let desk = self.clone();
        tokio::spawn(async move {
            loop {
                desk.sync(&core).await;
                if desk.open_entry().is_none() {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(RESTART_POLL_MS)).await;
            }
            *desk.following.lock().unwrap_or_else(|p| p.into_inner()) = false;
        });
    }

    /// ACH-598: a run that is not final but has no worker any more (the machine rebooted, or the worker
    /// was killed) would stay "armed" for ever, and every later restart be answered "armed already".
    /// It gets a new worker, which takes the dead one's lock and goes on from the run's journal: it
    /// builds and waits again, or ends the run with what stopped it, and never repeats a quit or swap
    /// (restart_slot steps). Not within [`REVIVE_GRACE_MS`] of the state's last change: a worker just
    /// started has not taken its lock yet.
    fn revive(&self, core: &Runtime, repo: &str, state: &Value, asked: bool) {
        let phase = js::string(state.get("phase"));
        if phase == "complete" || phase == "needs_attention" {
            return;
        }
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0);
        let updated = state.get("updatedAt").and_then(Value::as_f64).unwrap_or(0.0);
        if now - updated < REVIVE_GRACE_MS {
            return;
        }
        let recent = |at: &Mutex<Option<std::time::Instant>>| at.lock().unwrap_or_else(|p| p.into_inner()).is_some_and(|at| at.elapsed().as_millis() < REVIVE_GRACE_MS as u128);
        // A new worker needs a moment to take the lock: never a second one on its heels.
        if recent(&self.revived) {
            return;
        }
        // Looking costs a `ps`: not on every poll. A restart that is asked for looks at once.
        if !asked && recent(&self.looked) {
            return;
        }
        *self.looked.lock().unwrap_or_else(|p| p.into_inner()) = Some(std::time::Instant::now());
        let Ok(options) = self.options(core, repo) else { return };
        if self.slot.worker_alive(&options).unwrap_or(true) {
            return;
        }
        *self.revived.lock().unwrap_or_else(|p| p.into_inner()) = Some(std::time::Instant::now());
        match self.slot.start(&options) {
            Ok(_) => eprintln!("[restart] the restart slot's worker was gone with its run still {phase}: started a new one, which goes on from the run's journal (ACH-598)"),
            Err(why) => eprintln!("[restart] the restart slot's worker is gone and a new one did not start: {why}"),
        }
    }

    /// manager.ts syncRestart: the open entries' lines and checks from their slot's state file, changed
    /// in place; once a slot is verified or failed its entry is final and the SuperAgent hears it once.
    pub async fn sync(&self, core: &Runtime) {
        self.sync_as(core, false).await
    }

    /// [`RestartDesk::sync`]; `asked`: a restart was just asked for, so a worker that is gone is looked
    /// for now, not at the poll's pace.
    async fn sync_as(&self, core: &Runtime, asked: bool) {
        let Some(issues) = self.issues.issues() else { return };
        while let Some(entry) = self.open_entry() {
            let link = entry["restartSlot"].clone();
            let repo = js::string(link.get("repo"));
            let read = self.options(core, &repo).and_then(|options| self.slot.read(&options));
            let (state, unread) = match read {
                Ok(state) => (state, String::new()),
                Err(message) => (None, message),
            };
            if let Some(state) = state.as_ref().filter(|s| s.get("id") == link.get("id")) {
                self.revive(core, &repo, state, asked);
            }
            let (summary, next) = match state.filter(|s| s.get("id") == link.get("id")) {
                Some(state) => (restart_line(&state), restart_link(&state, &repo)),
                None => {
                    // Its record is gone, replaced or unreadable: say so once, and stop following it.
                    let said = if unread.is_empty() { "gone or replaced by another run".to_string() } else { format!("unreadable ({})", js::clip(&unread, 160)) };
                    let mut done = link.as_object().cloned().unwrap_or_default();
                    done.insert("done".into(), json!(true));
                    (format!("Restart: its slot record is {said}, so it is no longer followed. Check PodCode by hand."), Value::Object(done))
                }
            };
            if entry.get("summary") == Some(&json!(summary)) && podcode_core::js::stringify(&next) == podcode_core::js::stringify(&link) {
                return;
            }
            let id = js::string(entry.get("id"));
            let mut patch = Map::new();
            patch.insert("summary".into(), json!(summary));
            patch.insert("restartSlot".into(), next.clone());
            if issues.store.update_action(&id, &patch).is_err() {
                return;
            }
            let _ = issues.publish(core).await;
            if !js::truthy(next.get("done")) {
                return;
            }
            // Through the watcher, as merge_issue's result: kept until the SuperAgent may take a turn.
            self.wakeups.note(core, "restart_slot", &format!("restart:{}", js::string(link.get("id"))), &restart_report(&summary, &next)).await;
        }
    }
}

/// The service: the desk, and at start-up the entry a restart left open is followed again.
pub struct RestartArmingService {
    desk: Arc<RestartDesk>,
}

impl RestartArmingService {
    pub fn new(issues: Arc<IssuesService>, wakeups: Arc<WakeupsService>) -> RestartArmingService {
        RestartArmingService { desk: RestartDesk::new(issues, wakeups, Arc::new(RealSlot), true) }
    }
    /// The desk take_action restart arms through (super_commands.rs).
    pub fn desk(&self) -> Arc<RestartDesk> {
        self.desk.clone()
    }
}

impl super::runtime::Service for RestartArmingService {
    fn name(&self) -> &'static str {
        "restart_arming"
    }
    fn start(&self, core: Arc<Runtime>) {
        self.desk.set_core(&core);
        // A restart replaces this process: its entry is picked up again here (ACH-215).
        if tokio::runtime::Handle::try_current().is_ok() {
            self.desk.watch();
        }
    }
}

#[cfg(test)]
#[path = "restart_arming_tests.rs"]
mod tests;
