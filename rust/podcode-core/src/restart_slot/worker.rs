//! The restart worker's start and its entry (ACH-408): launchRestartWorker and the worker's own entry
//! point (restartSlot.ts entrypoint), in Rust.
//!
//! `start` stages a copy of this binary in the run's folder (outside the app bundle it will replace),
//! writes the options there, and launches the copy in a session of its own, so it outlives the core
//! (and the app) it was started from. The copy then runs `restart-slot --worker options.json`; the
//! restart script calls its hooks back as `<copy> restart-slot --before-quit|--after-start attempt.json`.

use super::files::{atomic, private_dir, read_json};
use super::native::{Command, Native};
use super::pure::{compare_mail, matches, truthy};
use super::{before_restart_quit, Deps, Options, RestartSlot};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

/// The worker's fixed PATH (workerEnvironment), without the user's shell setup.
pub const WORKER_PATH: &str = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";

/// The worker's PATH: WORKER_PATH after cargo's folder, $CARGO_HOME/bin or else ~/.cargo/bin, where
/// rustup puts it. The build compiles podcode-core (npm run dist:mac, build:core), and the slot runs
/// without the login shell's PATH (ACH-588).
pub fn worker_path(base: &[(String, String)]) -> String {
    let get = |name: &str| base.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str()).filter(|v| !v.is_empty());
    let cargo_home = get("CARGO_HOME").map(PathBuf::from).or_else(|| get("HOME").map(|home| Path::new(home).join(".cargo")));
    match cargo_home {
        Some(home) => format!("{}:{WORKER_PATH}", home.join("bin").display()),
        None => WORKER_PATH.to_string(),
    }
}

/// The worker's environment (workerEnvironment): this one with LC_ALL=C and a fixed PATH (worker_path),
/// without any PODCODE_ or AGENTSCODE_ setting, GIT_DIR and its kin, ELECTRON_RUN_AS_NODE or
/// NODE_OPTIONS, and with PODCODE_HOME set to the slot's data folder. It never hands the app's
/// credentials on.
pub fn worker_env(base: &[(String, String)], data_dir: &str) -> Vec<(String, String)> {
    let mut env = serde_json::Map::new();
    for (k, v) in base {
        env.insert(k.clone(), Value::String(v.clone()));
    }
    env.insert("LC_ALL".into(), "C".into());
    env.insert("PATH".into(), worker_path(base).into());
    env.retain(|k, _| !(k.starts_with("PODCODE_") || k.starts_with("AGENTSCODE_") || matches!(k.as_str(), "GIT_DIR" | "GIT_WORK_TREE" | "GIT_INDEX_FILE" | "GIT_COMMON_DIR" | "ELECTRON_RUN_AS_NODE" | "NODE_OPTIONS")));
    env.insert("PODCODE_HOME".into(), data_dir.into());
    env.into_iter().map(|(k, v)| (k, v.as_str().unwrap_or_default().to_string())).collect()
}

/// A slot whose only use of its dependencies is the clock: request() at start.
struct Clock;

impl Deps for Clock {
    fn now(&self) -> f64 {
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0)
    }
    async fn pause(&self, _ms: f64) {}
    async fn latest_main(&self) -> Result<String, String> {
        Err("not here".into())
    }
    async fn build(&self, _: &str, _: &Path) -> Result<Value, String> {
        Err("not here".into())
    }
    async fn bundle(&self, _: &Value) -> Result<Value, String> {
        Err("not here".into())
    }
    async fn ready(&self) -> Result<Value, String> {
        Err("not here".into())
    }
    async fn signature(&self, _: &str) -> Result<Value, String> {
        Err("not here".into())
    }
    async fn backup(&self, _: &str, _: &str) -> Result<(), String> {
        Err("not here".into())
    }
    async fn restart(&self, _: &Value, _: &Options, _: &Path) -> Result<Value, String> {
        Err("not here".into())
    }
    async fn served(&self) -> Result<Value, String> {
        Err("not here".into())
    }
    async fn mail(&self) -> Result<Value, String> {
        Err("not here".into())
    }
    async fn render(&self) -> Result<Value, String> {
        Err("not here".into())
    }
    async fn grants(&self, _: f64) -> Result<Value, String> {
        Err("not here".into())
    }
    async fn remove_worktree(&self, _: &Path) -> Option<Result<(), String>> {
        None
    }
}

/// What a start gave: the worker's pid and the state it follows.
pub struct Started {
    pub pid: u32,
    pub state: Value,
}

/// `launchRestartWorker(options)`: its refusals word for word, then one detached worker, staged from
/// `binary` (this core's own executable in the app). `macos` is whether this is the platform it runs on.
pub fn start(raw: &Value, binary: &Path, base_env: &[(String, String)], macos: bool) -> Result<Started, String> {
    let options = Options::from_value(raw)?;
    if !macos {
        return Err("The native desktop restart slot currently supports macOS only.".into());
    }
    let runtime = std::fs::canonicalize(&options.runtime).map_err(|e| fs_error(&e, "realpath", &options.runtime))?;
    let installed = std::fs::canonicalize(&options.app_path).map_err(|e| fs_error(&e, "realpath", &options.app_path))?;
    let name = runtime.file_name().map(|n| n.to_string_lossy().to_lowercase()).unwrap_or_default();
    if !matches!(name.as_str(), "node" | "nodejs" | "node.exe" | "nodejs.exe") || runtime == installed || runtime.starts_with(&installed) {
        return Err("Use a stable Node runtime outside the replaceable app bundle.".into());
    }
    let state = RestartSlot::new(options.clone(), Clock).request()?;
    let dir = options.slot_dir().join(state.get("id").and_then(Value::as_str).unwrap_or_default());
    private_dir(&dir).map_err(|e| e.to_string())?;
    // Outside the bundle the restart replaces: a copy of this binary in the run's own folder.
    let entry = dir.join("restart-worker");
    if !entry.exists() {
        std::fs::copy(binary, &entry).map_err(|e| e.to_string())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&entry, std::fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())?;
        }
    }
    let config = dir.join("options.json");
    if !config.exists() {
        atomic(&config, raw).map_err(|e| e.to_string())?;
    }
    let log = open_log(&dir.join("worker.log")).map_err(|e| e.to_string())?;
    let mut command = std::process::Command::new(&entry);
    command
        .args([super::native::HOOK_ENTRY, "--worker"])
        .arg(&config)
        .current_dir(&options.repo)
        .env_clear()
        .envs(worker_env(base_env, &options.data_dir))
        .stdin(std::process::Stdio::null())
        .stdout(log.try_clone().map_err(|e| e.to_string())?)
        .stderr(log);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // SAFETY: setsid() only makes the child a session leader; it is async-signal-safe.
        unsafe {
            command.pre_exec(|| {
                libc::setsid();
                Ok(())
            });
        }
    }
    let child = command.spawn().map_err(|_| "Restart worker did not start.".to_string())?;
    let pid = child.id();
    // Never waited on here: it outlives this process.
    drop(child);
    Ok(Started { pid, state: state.value() })
}

fn open_log(file: &Path) -> std::io::Result<std::fs::File> {
    let mut open = std::fs::OpenOptions::new();
    open.append(true).create(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        open.mode(0o600);
    }
    open.open(file)
}

fn fs_error(err: &std::io::Error, syscall: &str, file: &str) -> String {
    match err.kind() {
        std::io::ErrorKind::NotFound => format!("ENOENT: no such file or directory, {syscall} '{file}'"),
        _ => format!("{err}, {syscall} '{file}'"),
    }
}

/// The native dependencies a worker or a hook runs with: real commands from this environment, this
/// staged binary for the hooks, and the process's zone for the grants window.
fn native(options: Options) -> Native<Command> {
    Native {
        options,
        execute: Command { base_env: std::env::vars().collect() },
        worker: std::env::current_exe().unwrap_or_default(),
        zone: podcode_core::localtime::process_zone(),
    }
}

/// `entrypoint()`: `--worker options.json`, or a hook with its attempt file. The process's exit code.
pub async fn entry(args: &[String]) -> i32 {
    match run_entry(args).await {
        Ok(code) => code,
        Err(error) => {
            eprintln!("[restart-slot] {}", super::pure::last_units(&error, 4000));
            1
        }
    }
}

async fn run_entry(args: &[String]) -> Result<i32, String> {
    let (Some(mode), Some(file)) = (args.first(), args.get(1)) else {
        return Err("Use --worker options.json or a fixed restart-slot hook.".into());
    };
    if !matches!(mode.as_str(), "--worker" | "--before-quit" | "--after-start") {
        return Err("Use --worker options.json or a fixed restart-slot hook.".into());
    }
    let file = PathBuf::from(file);
    if mode == "--worker" {
        let raw = read_json(&file).map_err(|e| e.message)?;
        let options = Options::from_value(&raw)?;
        let state = RestartSlot::new(options.clone(), native(options)).run().await?;
        return Ok(if state.phase() == "complete" { 0 } else { 1 });
    }
    let attempt = read_json(&file).map_err(|e| e.message)?;
    let options = Options::from_value(&attempt["options"])?;
    let plan = attempt["plan"].clone();
    let deps = native(options.clone());
    let path_of = |key: &str| PathBuf::from(plan.get(key).and_then(Value::as_str).unwrap_or_default());
    if mode == "--before-quit" {
        let receipt = before_restart_quit(&options, &plan, &deps).await?;
        atomic(&path_of("beforePath"), &receipt).map_err(|e| e.to_string())?;
        return Ok(if truthy(receipt.get("ok")) { 0 } else { 1 });
    }
    let before = read_json(&path_of("beforePath")).map_err(|e| e.message)?;
    if !truthy(before.get("ok")) || !truthy(before.get("mail")) || before.get("target") != plan.get("target") {
        return Err("Missing pre-quit mail evidence.".into());
    }
    let target = plan.get("target").and_then(Value::as_str).unwrap_or_default().to_string();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(180);
    loop {
        if let Ok(served) = deps.served().await {
            let commit = served.get("commit").and_then(Value::as_str).unwrap_or_default();
            if truthy(served.get("health").and_then(|h| h.get("ok"))) && matches(commit, &target) {
                break;
            }
        }
        if std::time::Instant::now() > deadline {
            return Err("Target server did not become ready for immediate mail comparison.".into());
        }
        deps.pause(500.0).await;
    }
    let state = read_json(&Path::new(&options.data_dir).join("state.json")).map_err(|e| e.message)?;
    let mut evidence = compare_mail(&before["mail"], &state);
    evidence["at"] = podcode_core::js::js_num(deps.now());
    evidence["target"] = plan.get("target").cloned().unwrap_or(Value::Null);
    atomic(&path_of("afterPath"), &evidence).map_err(|e| e.to_string())?;
    Ok(if truthy(evidence.get("ok")) { 0 } else { 1 })
}

/// Whether a value is a start's answer TypeScript's manager reads: `{ pid, state }`.
pub fn started_json(started: &Started) -> Value {
    json!({ "pid": started.pid, "state": started.state })
}
