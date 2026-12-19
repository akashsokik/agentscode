//! The restart slot in Rust (ACH-408, R9b-4): server/restartSlot.ts's worker, which builds the newest
//! local main once, waits for a quiet moment, has the target's restart script swap and restart the app,
//! and checks the result. Every path it acts on and every program it runs is given to it (Options, and
//! the Deps it is run with): nothing here names the installed app, the live data folder or a tool.
//!
//! The state is restartSlot.ts's own state.json, written as it writes it, so a TypeScript worker and a
//! Rust one read each other's and exclude each other through the same leases. Each step below is the
//! TypeScript one, in its order, calls to the clock included.

pub mod files;
pub mod lease;
pub mod native;
pub mod worker;
pub mod pure;

use files::{atomic, private_dir, read_json};
use podcode_core::js;
use pure::{is_integer, is_sha, last_units, matches, readiness_problem, same_signature, truthy};
use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};

pub const CHECKS: [&str; 15] = ["target", "build", "bundle", "idle", "window_before", "unlocked", "backup", "mail_before", "restart", "mail_after", "served_commit", "window_after", "signature", "render", "grants"];
/// Outgoing-app backups kept, from the newest runs (ACH-224).
pub const KEEP_BACKUPS: usize = 3;
const DAY_MS: f64 = 24.0 * 60.0 * 60_000.0;

/// RestartSlotOptions: trusted paths from the host, never an agent's.
#[derive(Clone, Debug)]
pub struct Options {
    /// As given, for the files the hooks read back (attempt files, options.json).
    pub raw: Value,
    pub repo: String,
    pub data_dir: String,
    pub app_path: String,
    pub runtime: String,
    pub origin: Option<String>,
    pub chrome: Option<String>,
    pub poll_ms: Option<f64>,
    pub stable_ms: Option<f64>,
    pub wait_ms: Option<f64>,
    pub grants_wait_ms: Option<f64>,
    pub authority: Option<String>,
}

impl Options {
    /// The options as JSON gives them; `validateOptions`' refusals, word for word.
    pub fn from_value(raw: &Value) -> Result<Options, String> {
        let text = |key: &str| raw.get(key).and_then(Value::as_str).map(String::from);
        let number = |key: &str| raw.get(key).and_then(Value::as_f64);
        let options = Options {
            raw: raw.clone(),
            repo: text("repo").unwrap_or_default(),
            data_dir: text("dataDir").unwrap_or_default(),
            app_path: text("appPath").unwrap_or_default(),
            runtime: text("runtime").unwrap_or_default(),
            origin: text("origin"),
            chrome: text("chrome"),
            poll_ms: number("pollMs"),
            stable_ms: number("stableMs"),
            wait_ms: number("waitMs"),
            grants_wait_ms: number("grantsWaitMs"),
            authority: text("authority"),
        };
        for (name, value) in [("repo", &options.repo), ("dataDir", &options.data_dir), ("appPath", &options.app_path), ("runtime", &options.runtime)] {
            if !Path::new(value).is_absolute() || value.contains('\0') {
                return Err(format!("restart slot requires an absolute {name}"));
            }
        }
        let origin = options.origin();
        let url = url::Url::parse(&origin).map_err(|_| "Invalid URL".to_string())?;
        let host = url.host_str().unwrap_or_default();
        if url.scheme() != "http" || !["127.0.0.1", "localhost", "[::1]"].contains(&host) || !url.username().is_empty() || url.password().is_some() || url.path() != "/" || url.query().is_some_and(|q| !q.is_empty()) || url.fragment().is_some_and(|f| !f.is_empty()) {
            return Err("restart origin must be a loopback HTTP origin".into());
        }
        Ok(options)
    }

    /// The app's origin; 127.0.0.1:4320 only when the host gave none, as TypeScript defaults it.
    pub fn origin(&self) -> String {
        self.origin.clone().unwrap_or_else(|| "http://127.0.0.1:4320".into())
    }
    pub fn slot_dir(&self) -> PathBuf {
        Path::new(&self.data_dir).join("restart-slot")
    }
    fn state_path(&self) -> PathBuf {
        self.slot_dir().join("state.json")
    }
    fn poll(&self) -> f64 {
        self.poll_ms.unwrap_or(30_000.0)
    }
    fn wait(&self) -> f64 {
        self.wait_ms.unwrap_or(DAY_MS)
    }
}

/// RestartDependencies: what the slot asks of the world. Errors are their messages.
#[allow(async_fn_in_trait)]
pub trait Deps {
    fn now(&self) -> f64;
    async fn pause(&self, ms: f64);
    async fn latest_main(&self) -> Result<String, String>;
    async fn build(&self, target: &str, job_dir: &Path) -> Result<Value, String>;
    async fn bundle(&self, artifact: &Value) -> Result<Value, String>;
    async fn ready(&self) -> Result<Value, String>;
    async fn signature(&self, app_path: &str) -> Result<Value, String>;
    async fn backup(&self, from: &str, to: &str) -> Result<(), String>;
    async fn restart(&self, plan: &Value, options: &Options, job_dir: &Path) -> Result<Value, String>;
    async fn served(&self) -> Result<Value, String>;
    async fn mail(&self) -> Result<Value, String>;
    async fn render(&self) -> Result<Value, String>;
    async fn grants(&self, since: f64) -> Result<Value, String>;
    /// Removes one of the slot's build worktrees (ACH-224); None: the folder is deleted instead.
    async fn remove_worktree(&self, dir: &Path) -> Option<Result<(), String>>;
}

/// The state as restartSlot.ts holds it: an object whose keys keep the place they were first given,
/// even while `undefined` (stableSince and plan are cleared that way), which JSON then leaves out.
#[derive(Clone, Debug)]
pub struct State {
    map: Map<String, Value>,
    undefined: std::collections::BTreeSet<String>,
}

impl State {
    pub fn from_value(value: Value) -> State {
        State { map: value.as_object().cloned().unwrap_or_default(), undefined: Default::default() }
    }
    pub fn get(&self, key: &str) -> Option<&Value> {
        if self.undefined.contains(key) {
            None
        } else {
            self.map.get(key)
        }
    }
    pub fn set(&mut self, key: &str, value: Value) {
        js::set(&mut self.map, key, value);
        self.undefined.remove(key);
    }
    /// `state[key] = undefined`.
    pub fn unset(&mut self, key: &str) {
        if !self.map.contains_key(key) {
            self.map.insert(key.into(), Value::Null);
        }
        self.undefined.insert(key.into());
    }
    pub fn value(&self) -> Value {
        Value::Object(self.map.iter().filter(|(k, _)| !self.undefined.contains(*k)).map(|(k, v)| (k.clone(), v.clone())).collect())
    }
    pub fn phase(&self) -> &str {
        self.get("phase").and_then(Value::as_str).unwrap_or_default()
    }
    fn id(&self) -> String {
        self.get("id").and_then(Value::as_str).unwrap_or_default().to_string()
    }
    fn num(&self, key: &str) -> Option<f64> {
        self.get(key).and_then(Value::as_f64)
    }
    fn object_mut(&mut self, key: &str) -> &mut Map<String, Value> {
        if !self.get(key).is_some_and(Value::is_object) {
            self.set(key, json!({}));
        }
        self.map.get_mut(key).and_then(Value::as_object_mut).expect("an object, just made")
    }
}

/// `state[key] = value`, where a missing value is `undefined`.
fn set_or_unset(state: &mut State, key: &str, value: Option<&Value>) {
    match value {
        Some(value) => state.set(key, value.clone()),
        None => state.unset(key),
    }
}

/// How long the restarted app is given to answer at all, at the least (ACH-599), and how often it is
/// asked meanwhile (sooner than the run's own poll: a start takes seconds).
const START_GRACE_MS: f64 = 180_000.0;
const START_POLL_MS: f64 = 2_000.0;

fn terminal(phase: &str) -> bool {
    phase == "complete" || phase == "needs_attention"
}

fn new_checks(at: f64) -> Value {
    Value::Object(CHECKS.iter().map(|name| (name.to_string(), json!({ "status": "pending", "detail": "Not checked yet.", "at": js::js_num(at) }))).collect())
}

fn error_text(message: &str) -> String {
    last_units(message, 4000)
}

/// `String(value)` for the details deps hand back.
fn text(value: Option<&Value>) -> String {
    value.map(js::js_string).unwrap_or_else(|| "undefined".into())
}

/// Whether the slot's worker still runs (its worker.lock is held by a live process). A run whose
/// state is not final and whose worker is gone (the machine rebooted, the worker was killed) goes
/// nowhere by itself: a new worker takes the dead one's lock and goes on from the journal (ACH-598).
pub fn worker_alive(options: &Options) -> bool {
    lease::held(&options.slot_dir().join("worker.lock"))
}

/// `readRestartState`: None without one, Err for a file that is not one (never replaced).
pub fn read_state(options: &Options) -> Result<Option<State>, String> {
    let file = options.state_path();
    if !file.exists() {
        return Ok(None);
    }
    let value = read_json(&file).map_err(|e| e.message)?;
    if !crate::restart_state::valid(&value) {
        return Err("Invalid restart-slot state; refusing to replace it.".into());
    }
    Ok(Some(State::from_value(value)))
}

fn save(options: &Options, state: &State) -> Result<(), String> {
    atomic(&options.state_path(), &state.value()).map_err(|e| e.to_string())
}

/// `restartSlotLeftovers(options, active)` (ACH-224): every build worktree but the newest, and the
/// backups of all but the newest KEEP_BACKUPS runs; only real folders the slot names, at their depth
/// under the slot folder, never through a link, never the installed app, never the active run.
pub fn leftovers(options: &Options, active: Option<&str>) -> Result<(Vec<PathBuf>, Vec<PathBuf>), String> {
    let root = options.slot_dir();
    if !root.exists() {
        return Ok((Vec::new(), Vec::new()));
    }
    let real_root = std::fs::canonicalize(&root).map_err(|e| e.to_string())?;
    let installed = std::fs::canonicalize(&options.app_path).ok();
    let ours = |file: &Path, depth: usize| -> Result<Option<f64>, String> {
        let stat = std::fs::symlink_metadata(file).map_err(|e| e.to_string())?;
        if !stat.is_dir() || stat.file_type().is_symlink() {
            return Ok(None);
        }
        let real = std::fs::canonicalize(file).map_err(|e| e.to_string())?;
        let parent = if depth == 1 { real.parent() } else { real.parent().and_then(Path::parent) };
        if parent != Some(real_root.as_path()) || Some(&real) == installed.as_ref() {
            return Ok(None);
        }
        Ok(Some(modified_ms(&stat)))
    };
    let mut builds: Vec<(PathBuf, f64)> = Vec::new();
    let mut runs: Vec<(Vec<PathBuf>, f64)> = Vec::new();
    for run in sorted_names(&root)? {
        let dir = root.join(&run);
        if !is_run_id(&run) || Some(run.as_str()) == active || ours(&dir, 1)?.is_none() {
            continue;
        }
        let mut backups: Vec<(PathBuf, f64)> = Vec::new();
        for name in sorted_names(&dir)? {
            let build = is_build_dir(&name);
            if !build && name != "previous.app" && name != "script-previous.app" {
                continue;
            }
            let file = dir.join(&name);
            let Some(at) = ours(&file, 2)? else { continue };
            if build {
                builds.push((file, at));
            } else {
                backups.push((file, at));
            }
        }
        if !backups.is_empty() {
            let at = backups.iter().map(|b| b.1).fold(f64::NEG_INFINITY, f64::max);
            runs.push((backups.into_iter().map(|b| b.0).collect(), at));
        }
    }
    builds.sort_by(|a, b| js::cmp(b.1 - a.1));
    runs.sort_by(|a, b| js::cmp(b.1 - a.1));
    Ok((builds.into_iter().skip(1).map(|b| b.0).collect(), runs.into_iter().skip(KEEP_BACKUPS).flat_map(|r| r.0).collect()))
}

/// `stat.mtimeMs`.
fn modified_ms(stat: &std::fs::Metadata) -> f64 {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        stat.mtime() as f64 * 1000.0 + (stat.mtime_nsec() as f64 / 1_000_000.0)
    }
    #[cfg(not(unix))]
    {
        stat.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_secs_f64() * 1000.0).unwrap_or(0.0)
    }
}

/// `fs.readdirSync(dir)`: names in the order libuv gives them (strcmp, byte order).
fn sorted_names(dir: &Path) -> Result<Vec<String>, String> {
    let mut names: Vec<String> = std::fs::read_dir(dir).map_err(|e| e.to_string())?.filter_map(|e| e.ok()).map(|e| e.file_name().to_string_lossy().into_owned()).collect();
    names.sort();
    Ok(names)
}

fn is_run_id(name: &str) -> bool {
    let hex = |s: &str, n: usize| s.len() == n && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
    let parts: Vec<&str> = name.split('-').collect();
    parts.len() == 5 && hex(parts[0], 8) && hex(parts[1], 4) && hex(parts[2], 4) && hex(parts[3], 4) && hex(parts[4], 12)
}

fn is_build_dir(name: &str) -> bool {
    name.strip_prefix("build-").is_some_and(is_sha)
}

/// The slot: its options and the dependencies it runs with.
pub struct RestartSlot<D: Deps> {
    pub options: Options,
    deps: D,
}

/// What a run ended with when it did not end in a state: TypeScript's thrown errors.
pub type Thrown = String;

impl<D: Deps> RestartSlot<D> {
    pub fn new(options: Options, deps: D) -> RestartSlot<D> {
        RestartSlot { options, deps }
    }

    pub fn status(&self) -> Result<Option<State>, String> {
        read_state(&self.options)
    }

    /// `request()`: coalesces; a run still under way is returned as it is.
    pub fn request(&self) -> Result<State, Thrown> {
        let held = lease::lease(&self.options.slot_dir().join("request.lock"))?.ok_or("A restart request is already being written.")?;
        let result = (|| {
            let current = self.status()?;
            if let Some(current) = current.filter(|c| !terminal(c.phase())) {
                return Ok(current);
            }
            let now = self.deps.now();
            let state = State::from_value(json!({
                "version": 1, "id": lease::uuid(), "requestedAt": js::js_num(now), "updatedAt": js::js_num(now), "phase": "queued",
                "built": {}, "checks": new_checks(now), "history": [],
            }));
            save(&self.options, &state)?;
            Ok(state)
        })();
        held.release();
        result
    }

    fn check(&self, state: &mut State, name: &str, status: &str, detail: &str) -> Result<(), Thrown> {
        let at = self.deps.now();
        state.set("updatedAt", js::js_num(at));
        js::set(state.object_mut("checks"), name, json!({ "status": status, "detail": last_units(detail, 4000), "at": js::js_num(at) }));
        save(&self.options, state)
    }

    fn phase(&self, state: &mut State, phase: &str, detail: Value) -> Result<(), Thrown> {
        state.set("phase", phase.into());
        let at = self.deps.now();
        state.set("updatedAt", js::js_num(at));
        self.push_history(state, json!({ "at": js::js_num(at), "phase": phase, "detail": detail }));
        save(&self.options, state)
    }

    fn push_history(&self, state: &mut State, entry: Value) {
        let mut history = state.get("history").and_then(Value::as_array).cloned().unwrap_or_default();
        history.push(entry);
        let keep = history.len().saturating_sub(100);
        state.set("history", Value::Array(history.split_off(keep)));
    }

    /// `run()`: one bounded worker; reloads its journal after a restart of its own.
    pub async fn run(&self) -> Result<State, Thrown> {
        let release = lease::lease(&self.options.slot_dir().join("worker.lock"))?.ok_or("The restart slot already has a worker.")?;
        let state = match self.status() {
            Ok(Some(state)) => state,
            Ok(None) => {
                release.release();
                return Err("No restart was requested.".into());
            }
            Err(err) => {
                release.release();
                return Err(err);
            }
        };
        let mut state = state;
        let dir = self.options.slot_dir().join(state.id());
        let outcome = match private_dir(&dir) {
            Err(err) => Err(err.to_string()),
            Ok(()) => self.steps(&mut state, &dir).await,
        };
        let result = match outcome {
            Ok(()) => Ok(()),
            Err(error) => {
                let error = error_text(&error);
                state.set("error", error.clone().into());
                self.phase(&mut state, "needs_attention", error.into())
            }
        };
        if terminal(state.phase()) {
            let _ = self.clean(&mut state).await;
        }
        release.release();
        result.map(|_| state)
    }

    async fn steps(&self, state: &mut State, dir: &Path) -> Result<(), Thrown> {
        if terminal(state.phase()) {
            return Ok(());
        }
        // A recorded quit intent is never replayed blindly after a crash.
        if state.phase() == "restarting" || state.phase() == "verifying" {
            let plan = state.get("plan").cloned().filter(|p| truthy(Some(p)));
            let path_of = |plan: &Value, key: &str| PathBuf::from(text(plan.get(key)));
            let Some(plan) = plan.filter(|p| path_of(p, "afterPath").exists() && path_of(p, "beforePath").exists()) else {
                return Err("Restart interrupted without post-start evidence; refusing to repeat quit/swap.".into());
            };
            let before = read_json(&path_of(&plan, "beforePath")).map_err(|e| e.message)?;
            if !truthy(before.get("ok")) || before.get("target") != plan.get("target") {
                return Err("Restart interrupted without valid quit evidence.".into());
            }
            set_or_unset(state, "restartedAt", before.get("at"));
            self.check(state, "mail_before", "passed", &text(before.get("detail")))?;
            self.check(state, "restart", "passed", "Recovered completed quit/start receipts; no swap repeated.")?;
            return self.verify(state, &plan).await;
        }
        loop {
            if self.deps.now() - state.num("requestedAt").unwrap_or(f64::NAN) > self.options.wait() {
                return Err("Restart slot exceeded its bounded wait.".into());
            }
            let target = self.deps.latest_main().await?;
            if !is_sha(&target) {
                return Err("Local main did not resolve to a full commit.".into());
            }
            if state.get("target").and_then(Value::as_str) != Some(target.as_str()) {
                state.set("target", target.clone().into());
                state.set("checks", new_checks(self.deps.now()));
                state.unset("stableSince");
                state.unset("plan");
                self.phase(state, "building", format!("Targeting newest local main: {target}").into())?;
            }
            self.check(state, "target", "passed", &target)?;
            let mut built = state.get("built").and_then(|b| b.get(&target)).cloned().filter(|b| truthy(Some(b)));
            if built.is_none() {
                self.phase(state, "building", "Building the pinned target once.".into())?;
                js::set(state.object_mut("built"), &target, json!({ "error": "Build started but has not completed. An interrupted build is not retried implicitly." }));
                save(&self.options, state)?;
                match self.deps.build(&target, dir).await {
                    Ok(artifact) => {
                        js::set(state.object_mut("built"), &target, artifact.clone());
                        save(&self.options, state)?;
                        built = Some(artifact);
                    }
                    Err(error) => {
                        js::set(state.object_mut("built"), &target, json!({ "error": error_text(&error) }));
                        save(&self.options, state)?;
                        self.check(state, "build", "failed", &error_text(&error))?;
                        if self.deps.latest_main().await? != target {
                            continue;
                        }
                        return Err(error);
                    }
                }
            }
            let built = built.unwrap_or(Value::Null);
            if built.as_object().is_some_and(|b| b.contains_key("error")) {
                return Err(format!("This target already failed its build: {}", text(built.get("error"))));
            }
            if built.get("commit").and_then(Value::as_str) != Some(target.as_str()) {
                return Err("Build artifact does not match its pinned target.".into());
            }
            self.check(state, "build", "passed", &text(built.get("appPath")))?;
            let guard = self.deps.bundle(&built).await?;
            let guard_ok = truthy(guard.get("ok"));
            self.check(state, "bundle", if guard_ok { "passed" } else { "failed" }, &text(guard.get("detail")))?;
            if !guard_ok {
                return Err(text(guard.get("detail")));
            }
            if self.deps.latest_main().await? != target {
                continue;
            }
            self.phase(state, "waiting", "Waiting for stable idle, an unlocked screen and a signed-in window.".into())?;
            let ready = self.deps.ready().await?;
            let problem = readiness_problem(&ready);
            self.check(state, "idle", if problem.is_none() { "passed" } else { "waiting" }, problem.as_deref().unwrap_or("No agent mid-turn and no queued mail."))?;
            let window = truthy(ready.get("health").and_then(|h| h.get("window")));
            self.check(state, "window_before", if window { "passed" } else { "waiting" }, if window { "Current window signed in." } else { "Current window not signed in." })?;
            let unlocked = ready.get("unlocked") == Some(&Value::Bool(true));
            self.check(state, "unlocked", if unlocked { "passed" } else { "waiting" }, if unlocked { "Screen unlocked." } else { "Screen locked or unknown." })?;
            if problem.is_some() {
                state.unset("stableSince");
                save(&self.options, state)?;
                self.deps.pause(self.options.poll()).await;
                continue;
            }
            // `state.stableSince ??= now()`: the clock is read only when it is unset.
            if state.get("stableSince").is_none_or(Value::is_null) {
                state.set("stableSince", js::js_num(self.deps.now()));
            }
            save(&self.options, state)?;
            if self.deps.now() - state.num("stableSince").unwrap_or(f64::NAN) < self.options.stable_ms.unwrap_or(30_000.0) {
                self.deps.pause(self.options.poll()).await;
                continue;
            }
            let previous = self.deps.signature(&self.options.app_path).await?;
            let signature = built.get("signature").cloned().unwrap_or(Value::Null);
            if !same_signature(&previous, &signature) || signature.get("authority").and_then(Value::as_str) != Some(self.options.authority.as_deref().unwrap_or("PodCode Dev")) {
                return Err("Outgoing and new app signing identity/designated requirement differ.".into());
            }
            let backup_path = dir.join("previous.app");
            let backup_text = backup_path.to_string_lossy().into_owned();
            if !backup_path.exists() {
                self.deps.backup(&self.options.app_path, &backup_text).await?;
            }
            self.check(state, "backup", "passed", &backup_text)?;
            let started = self.deps.now();
            let path = |name: String| Value::String(dir.join(name).to_string_lossy().into_owned());
            let mut plan = json!({
                "target": target, "artifact": built, "previous": previous, "backupPath": backup_text,
                "beforePath": path("before-quit.json".into()), "afterPath": path("after-start.json".into()), "startedAt": js::js_num(started),
            });
            // Receipts are per attempt: a retarget or a deferral never reuses an old snapshot.
            plan["beforePath"] = path(format!("before-{}.json", lease::uuid()));
            plan["afterPath"] = path(format!("after-{}.json", lease::uuid()));
            state.set("plan", plan.clone());
            self.phase(state, "restarting", "Quit intent recorded. Final gates and mail snapshot run inside the restart script.".into())?;
            let result = self.deps.restart(&plan, &self.options, dir).await?;
            let before_path = PathBuf::from(text(plan.get("beforePath")));
            let before = if before_path.exists() { Some(read_json(&before_path).map_err(|e| e.message)?) } else { None };
            if !before.as_ref().is_some_and(|b| truthy(b.get("ok"))) {
                if let Some(before) = &before {
                    let latest = before.get("latest");
                    if truthy(latest) && latest.and_then(Value::as_str).is_some_and(is_sha) && latest.and_then(Value::as_str) != Some(target.as_str()) {
                        self.phase(state, "waiting", before.get("detail").cloned().unwrap_or(Value::Null))?;
                        continue;
                    }
                    if !truthy(before.get("ok")) && before.get("target").and_then(Value::as_str) == Some(target.as_str()) {
                        state.unset("stableSince");
                        self.phase(state, "waiting", before.get("detail").cloned().unwrap_or(Value::Null))?;
                        self.deps.pause(self.options.poll()).await;
                        continue;
                    }
                }
                return Err(format!("Restart command did not produce a successful final barrier: {}", text(result.get("detail"))));
            }
            let before = before.unwrap_or(Value::Null);
            self.check(state, "mail_before", "passed", &text(before.get("detail")))?;
            if result.get("code").and_then(Value::as_f64) != Some(0.0) {
                return Err(format!("Restart command failed; backup retained: {}", text(result.get("detail"))));
            }
            set_or_unset(state, "restartedAt", before.get("at"));
            self.check(state, "restart", "passed", &text(result.get("detail")))?;
            self.phase(state, "verifying", "Checking post-start evidence before the delayed grants check.".into())?;
            return self.verify(state, &plan).await;
        }
    }

    /// What the restarted app serves, asked again while it does not answer (ACH-599). Right after
    /// the swap the new app is still starting, and a refused connection is not a failed restart: two
    /// good restarts were reported "failed: fetch failed" for it, their later checks never run. The
    /// error is final only once the run's own bound (`until`) has passed, and no sooner than
    /// START_GRACE_MS after the first refusal, for a run that restarted near its end. An app that
    /// answers at once costs nothing more than before: the clock is read only after a refusal.
    async fn served_when_up(&self, state: &mut State, until: f64) -> Result<Value, Thrown> {
        let mut deadline: Option<f64> = None;
        loop {
            let error = match self.deps.served().await {
                Ok(served) => return Ok(served),
                Err(error) => error,
            };
            let now = self.deps.now();
            let deadline = *deadline.get_or_insert_with(|| (now + START_GRACE_MS).max(if until.is_nan() { f64::NEG_INFINITY } else { until }));
            if now >= deadline {
                return Err(error);
            }
            self.check(state, "window_after", "waiting", &format!("The new app is not answering yet ({}); asking again.", last_units(&error, 200)))?;
            self.deps.pause(self.options.poll().min(START_POLL_MS)).await;
        }
    }

    async fn verify(&self, state: &mut State, plan: &Value) -> Result<(), Thrown> {
        let evidence = read_json(Path::new(&text(plan.get("afterPath")))).map_err(|e| e.message)?;
        let evidence_ok = truthy(evidence.get("ok"));
        self.check(state, "mail_after", if evidence_ok { "passed" } else { "failed" }, &text(evidence.get("detail")))?;
        if !evidence_ok || evidence.get("target") != plan.get("target") {
            return Err("Mail verification failed or belongs to a different target.".into());
        }
        let target = text(plan.get("target"));
        let commit_of = |served: &Value| served.get("commit").and_then(Value::as_str).unwrap_or_default().to_string();
        let until = state.num("requestedAt").unwrap_or(f64::NAN) + self.options.wait();
        let mut served = self.served_when_up(state, until).await?;
        loop {
            let health = served.get("health");
            let waiting = matches(&commit_of(&served), &target) && truthy(health.and_then(|h| h.get("ok"))) && !truthy(health.and_then(|h| h.get("window"))) && self.deps.now() < until;
            if !waiting {
                break;
            }
            self.check(state, "window_after", "waiting", "New server is up; waiting for its window to sign in.")?;
            self.deps.pause(self.options.poll()).await;
            served = self.served_when_up(state, until).await?;
        }
        let correct = matches(&commit_of(&served), &target);
        let commit = served.get("commit");
        self.check(state, "served_commit", if correct { "passed" } else { "failed" }, &if truthy(commit) { text(commit) } else { "No served commit.".into() })?;
        if !correct {
            return Err("The app is not serving the requested commit.".into());
        }
        let h = served.get("health");
        let count = |key: &str| h.and_then(|h| h.get(key)).filter(|v| is_integer(Some(v))).and_then(Value::as_f64).is_some_and(|n| n >= 0.0);
        let healthy = h.and_then(|h| h.get("ok")) == Some(&Value::Bool(true)) && h.and_then(|h| h.get("window")) == Some(&Value::Bool(true)) && count("askingUser") && count("held");
        self.check(state, "window_after", if healthy { "passed" } else { "failed" }, if healthy { "Healthy server, signed-in window, askingUser/held fields present." } else { "Server/window state is incomplete." })?;
        if !healthy {
            return Err("The restarted window has not signed in.".into());
        }
        let signature = self.deps.signature(&self.options.app_path).await?;
        let signed = same_signature(&signature, &plan["previous"]) && same_signature(&signature, &plan["artifact"]["signature"]);
        self.check(state, "signature", if signed { "passed" } else { "failed" }, &format!("{}; {}", text(signature.get("authority")), text(signature.get("requirement"))))?;
        if !signed {
            return Err("Installed signing authority/designated requirement changed.".into());
        }
        let render = self.deps.render().await?;
        let render_ok = truthy(render.get("ok"));
        self.check(state, "render", if render_ok { "passed" } else { "failed" }, &text(render.get("detail")))?;
        if !render_ok {
            return Err(text(render.get("detail")));
        }
        let since = state.get("restartedAt").filter(|v| !v.is_null()).or(evidence.get("at")).and_then(Value::as_f64).unwrap_or(f64::NAN);
        let remain = self.options.grants_wait_ms.unwrap_or(120_000.0) - (self.deps.now() - since);
        if remain > 0.0 {
            self.deps.pause(remain).await;
        }
        let grants = self.deps.grants(since).await?;
        let grants_ok = truthy(grants.get("ok"));
        self.check(state, "grants", if grants_ok { "passed" } else { "failed" }, &text(grants.get("detail")))?;
        if !grants_ok {
            return Err(text(grants.get("detail")));
        }
        for check in CHECKS {
            if state.get("checks").and_then(|c| c.get(check)).and_then(|c| c.get("status")).and_then(Value::as_str) != Some("passed") {
                return Err(format!("Checklist incomplete: {check}"));
            }
        }
        self.phase(state, "complete", "Restart and every post-start check passed; outgoing app backup retained.".into())
    }

    /// `clean(state)` (ACH-224): older builds and backups go once a run is verified or failed.
    async fn clean(&self, state: &mut State) -> Result<(), Thrown> {
        let (mut removed, mut failed): (Vec<String>, Vec<String>) = (Vec::new(), Vec::new());
        let (builds, backups) = leftovers(&self.options, None).unwrap_or_else(|error| {
            failed.push(error_text(&error));
            (Vec::new(), Vec::new())
        });
        for dir in builds {
            let shown = dir.to_string_lossy().into_owned();
            let outcome = match self.deps.remove_worktree(&dir).await {
                Some(result) => result,
                None => remove_all(&dir),
            };
            match outcome {
                Ok(()) => removed.push(shown),
                Err(error) => failed.push(format!("{shown}: {}", error_text(&error))),
            }
        }
        for dir in backups {
            let shown = dir.to_string_lossy().into_owned();
            match remove_all(&dir) {
                Ok(()) => removed.push(shown),
                Err(error) => failed.push(format!("{shown}: {}", error_text(&error))),
            }
        }
        if removed.is_empty() && failed.is_empty() {
            return Ok(());
        }
        let detail = [
            if removed.is_empty() { String::new() } else { format!("Removed older restart builds and backups: {}.", removed.join(", ")) },
            if failed.is_empty() { String::new() } else { format!("Could not remove: {}.", failed.join("; ")) },
        ]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
        println!("[restart-slot] {detail}");
        let at = self.deps.now();
        state.set("updatedAt", js::js_num(at));
        let phase = state.phase().to_string();
        self.push_history(state, json!({ "at": js::js_num(at), "phase": phase, "detail": detail }));
        save(&self.options, state)
    }
}

/// `fs.rmSync(dir, { recursive: true, force: true })`: gone already is fine; a link is removed, not followed.
pub fn remove_all(dir: &Path) -> Result<(), String> {
    match std::fs::symlink_metadata(dir) {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err.to_string()),
        Ok(meta) if meta.is_dir() && !meta.file_type().is_symlink() => std::fs::remove_dir_all(dir).map_err(|e| e.to_string()),
        Ok(_) => std::fs::remove_file(dir).map_err(|e| e.to_string()),
    }
}

/// `beforeRestartQuit`: the final barrier, run inside the restart script right before it quits the app.
pub async fn before_restart_quit<D: Deps>(options: &Options, plan: &Value, deps: &D) -> Result<Value, Thrown> {
    let target = plan.get("target").cloned().unwrap_or(Value::Null);
    let latest = deps.latest_main().await?;
    if Some(latest.as_str()) != target.as_str() {
        return Ok(json!({ "ok": false, "at": js::js_num(deps.now()), "target": target, "latest": latest, "detail": "Local main advanced; retarget before quitting." }));
    }
    let guard = deps.bundle(&plan["artifact"]).await?;
    if !truthy(guard.get("ok")) {
        return Err(format!("Build guard failed at the final barrier: {}", text(guard.get("detail"))));
    }
    let candidate = deps.signature(&text(plan["artifact"].get("appPath"))).await?;
    if !same_signature(&candidate, &plan["artifact"]["signature"]) {
        return Err("Candidate signature changed while waiting.".into());
    }
    let installed = deps.signature(&options.app_path).await?;
    if !same_signature(&installed, &plan["previous"]) {
        return Err("Installed signing identity changed while waiting.".into());
    }
    if let Some(problem) = readiness_problem(&deps.ready().await?) {
        return Ok(json!({ "ok": false, "at": js::js_num(deps.now()), "target": target, "detail": problem }));
    }
    let final_main = deps.latest_main().await?;
    if Some(final_main.as_str()) != target.as_str() {
        return Ok(json!({ "ok": false, "at": js::js_num(deps.now()), "target": target, "latest": final_main, "detail": "Local main advanced at the final barrier." }));
    }
    let mail = deps.mail().await?;
    Ok(json!({ "ok": true, "at": js::js_num(deps.now()), "target": target, "mail": mail, "detail": "Idle, signed-in, unlocked; mail captured immediately before quit." }))
}

#[cfg(test)]
mod tests;
