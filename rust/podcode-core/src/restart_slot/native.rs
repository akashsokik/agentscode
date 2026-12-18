//! restartSlot.ts's native dependencies (ACH-408): git, codesign, ditto, ioreg, ps, log, the desktop
//! build, the restart script, the app's origin, a headless Chrome, all through an Execute given to it.
//! The programs are restartSlot.ts's, at the same paths, with the same arguments and timeouts; the app,
//! the data folder, the repository, the Node runtime, the origin and Chrome come from the Options. Tests
//! give a recording Execute: nothing here runs a tool or touches an app of its own accord.
//!
//! One difference by design: the restart script calls its hooks back as `"$RUNTIME" "$ENTRY" --hook plan`.
//! TypeScript passes a Node runtime and its staged script; this passes the staged worker binary (`worker`)
//! and the word `restart-slot`, which main.rs takes as the hooks' entry.

use super::files::{atomic, read_json};
use super::pure::{grants_verdict, last_units, matches, screen_unlocked, snapshot_mail, GRANTS_BASELINE_MS, TCC_FAILURE_PREDICATE};
use super::{Deps, Options};
use podcode_core::js;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::time::Duration;

/// What a command gave: RestartCommand's answer.
#[derive(Clone, Debug, Default)]
pub struct CommandOut {
    pub code: i64,
    pub stdout: String,
    pub stderr: String,
}

/// RestartCommand: runs `bin` with `args` in `cwd`, `extra` added to the environment, its stdout kept
/// to its last `output_cap` characters. Err: it could not be started.
#[allow(async_fn_in_trait)]
pub trait Execute {
    async fn run(&self, bin: &str, args: &[String], cwd: &Path, timeout_ms: u64, extra: &[(String, String)], output_cap: usize) -> Result<CommandOut, String>;
}

const DEFAULT_CAP: usize = 16_000;
const MB: usize = 1024 * 1024;
pub const CHROME: &str = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
/// The entry word the restart script's hooks call the staged worker with.
pub const HOOK_ENTRY: &str = "restart-slot";

/// The native dependencies: the options, how commands run, the staged worker the hooks call back, and
/// the zone the grants check stamps its window in.
pub struct Native<E: Execute> {
    pub options: Options,
    pub execute: E,
    pub worker: PathBuf,
    pub zone: chrono_tz::Tz,
}

fn basename(bin: &str) -> &str {
    bin.rsplit('/').next().unwrap_or(bin)
}

fn app_dist(app: &str) -> PathBuf {
    Path::new(app).join("Contents").join("Resources").join("app").join("out").join("dist")
}

fn text_of(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

fn now_ms() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0)
}

impl<E: Execute> Native<E> {
    fn repo(&self) -> &Path {
        Path::new(&self.options.repo)
    }

    async fn run(&self, bin: &str, args: &[&str], cwd: &Path, timeout_ms: u64) -> Result<CommandOut, String> {
        self.run_with(bin, args, cwd, timeout_ms, &[], DEFAULT_CAP).await
    }

    async fn run_with(&self, bin: &str, args: &[&str], cwd: &Path, timeout_ms: u64, extra: &[(String, String)], cap: usize) -> Result<CommandOut, String> {
        let args: Vec<String> = args.iter().map(|a| a.to_string()).collect();
        self.execute.run(bin, &args, cwd, timeout_ms, extra, cap).await
    }

    /// `successful(bin, args, cwd, timeout)`: its stdout and stderr, or "<program> failed (<code>): ...".
    async fn successful(&self, bin: &str, args: &[&str], cwd: &Path, timeout_ms: u64) -> Result<String, String> {
        let out = self.run(bin, args, cwd, timeout_ms).await?;
        if out.code != 0 {
            return Err(format!("{} failed ({}): {}", basename(bin), out.code, if out.stderr.is_empty() { &out.stdout } else { &out.stderr }));
        }
        Ok(out.stdout + &out.stderr)
    }

    /// `health(options)`: the app's /api/health when it says ok, else None.
    async fn health(&self) -> Option<Value> {
        let value = fetch_json(&format!("{}/api/health", self.options.origin())).await.ok()?;
        (value.get("ok") == Some(&Value::Bool(true))).then_some(value)
    }

    /// A build's stamp (build.json in the app's dist), as readJson gives it.
    fn stamp(app: &str) -> Result<Value, String> {
        read_json(&app_dist(app).join("build.json")).map_err(|e| e.message)
    }
}

/// `fetch(url)` then `.json()`, within 5 s. A failure to reach it is Node's "fetch failed".
async fn fetch_json(url: &str) -> Result<Value, String> {
    let client = reqwest::Client::builder().timeout(Duration::from_secs(5)).build().map_err(|_| "fetch failed".to_string())?;
    let response = client.get(url).send().await.map_err(|_| "fetch failed".to_string())?;
    let text = response.text().await.map_err(|_| "fetch failed".to_string())?;
    js::parse(&text).ok_or_else(|| format!("Unexpected token in JSON from {url}"))
}

impl<E: Execute> Deps for Native<E> {
    fn now(&self) -> f64 {
        now_ms()
    }

    async fn pause(&self, ms: f64) {
        tokio::time::sleep(Duration::from_millis(ms.max(0.0) as u64)).await;
    }

    async fn latest_main(&self) -> Result<String, String> {
        Ok(js::trim(&self.successful("git", &["-c", "core.fsmonitor=false", "rev-parse", "--verify", "refs/heads/main^{commit}"], self.repo(), 20_000).await?).to_string())
    }

    async fn signature(&self, app_path: &str) -> Result<Value, String> {
        self.successful("/usr/bin/codesign", &["--verify", "--deep", "--strict", app_path], self.repo(), 30_000).await?;
        let detail = self.successful("/usr/bin/codesign", &["-dvv", app_path], self.repo(), 20_000).await?;
        let requirement = self.successful("/usr/bin/codesign", &["-d", "-r-", app_path], self.repo(), 20_000).await?;
        let authority = regex::Regex::new(r"(?m)^Authority=([^\r\n]+)$").expect("a fixed pattern").captures(&detail).map(|c| c[1].to_string()).unwrap_or_default();
        let designated = regex::Regex::new(r"(?m)^designated =>[^\r\n]+$").expect("a fixed pattern").find(&requirement).map(|m| m.as_str().to_string()).unwrap_or_default();
        if authority.is_empty() || designated.is_empty() {
            return Err("Missing code-signing authority/designated requirement.".into());
        }
        Ok(json!({ "authority": authority, "requirement": designated }))
    }

    async fn build(&self, target: &str, job_dir: &Path) -> Result<Value, String> {
        let source = job_dir.join(format!("build-{target}"));
        let source_text = text_of(&source);
        self.successful("git", &["worktree", "add", "--detach", &source_text, target], self.repo(), 30_000).await?;
        let modules = source.join("node_modules");
        if !modules.exists() {
            link_dir(&self.repo().join("node_modules"), &modules).map_err(|e| e.to_string())?;
        }
        let guard = text_of(&source.join("scripts").join("bundle-guard.mjs"));
        self.successful(&self.options.runtime, &[&guard, "pre", &source_text], &source, 20_000).await?;
        self.successful("npm", &["run", "dist:mac"], &source, 40 * 60_000).await.map_err(|e| no_cargo(&e).unwrap_or(e))?;
        let app = text_of(&source.join("release").join("mac-arm64").join("PodCode.app"));
        let stamp = Self::stamp(&app)?;
        if !stamp.get("commit").and_then(Value::as_str).is_some_and(|c| !c.is_empty() && matches(c, target)) {
            return Err("Built app has the wrong build stamp.".into());
        }
        let signature = self.signature(&app).await?;
        Ok(json!({ "commit": target, "sourcePath": source_text, "appPath": app, "signature": signature }))
    }

    async fn bundle(&self, artifact: &Value) -> Result<Value, String> {
        let app = artifact.get("appPath").and_then(Value::as_str).unwrap_or_default().to_string();
        let commit = artifact.get("commit").and_then(Value::as_str).unwrap_or_default();
        let stamp = Self::stamp(&app)?;
        if !stamp.get("commit").and_then(Value::as_str).is_some_and(|c| !c.is_empty() && matches(c, commit)) {
            return Ok(json!({ "ok": false, "detail": "Candidate build stamp changed after preparation." }));
        }
        let source = PathBuf::from(artifact.get("sourcePath").and_then(Value::as_str).unwrap_or_default());
        let guard = text_of(&source.join("scripts").join("bundle-guard.mjs"));
        self.successful(&self.options.runtime, &[&guard, "post", &text_of(&app_dist(&app))], &source, 20_000).await?;
        Ok(json!({ "ok": true, "detail": "ACH-200 bundle guard passed." }))
    }

    async fn ready(&self) -> Result<Value, String> {
        let health = self.health().await;
        let lock = self.run_with("/usr/sbin/ioreg", &["-n", "Root", "-d1", "-a"], self.repo(), 10_000, &[], MB).await?;
        let unlocked = screen_unlocked(&lock.stdout, lock.code == 0);
        let processes = self.run_with("/bin/ps", &["-axo", "command="], self.repo(), 10_000, &[], MB).await?;
        if processes.code != 0 {
            return Err("Could not determine whether another build is running.".into());
        }
        let builder = regex::Regex::new(r"electron-builder|scripts/dist-mac\.mjs|vite build --outDir").expect("a fixed pattern");
        let building = processes.stdout.split('\n').any(|line| builder.is_match(line) && !line.contains("restartSlot"));
        Ok(json!({ "health": health, "unlocked": unlocked, "building": building }))
    }

    async fn backup(&self, from: &str, to: &str) -> Result<(), String> {
        self.successful("/usr/bin/ditto", &[from, to], self.repo(), 120_000).await.map(|_| ())
    }

    async fn restart(&self, plan: &Value, options: &Options, job_dir: &Path) -> Result<Value, String> {
        let source = PathBuf::from(plan["artifact"].get("sourcePath").and_then(Value::as_str).unwrap_or_default());
        let script = source.join("scripts").join("restart-desktop.sh");
        let text = std::fs::read_to_string(&script).map_err(|e| match e.kind() {
            std::io::ErrorKind::NotFound => format!("ENOENT: no such file or directory, open '{}'", script.display()),
            _ => e.to_string(),
        })?;
        if !text.contains("slot_hook --before-quit") || !text.contains("slot_hook --after-start") {
            return Err("This target lacks managed restart hooks; refusing an unverified quit.".into());
        }
        let file = job_dir.join(format!("attempt-{}.json", super::lease::uuid()));
        atomic(&file, &json!({ "options": options.raw, "plan": plan })).map_err(|e| e.to_string())?;
        let port = url::Url::parse(&options.origin()).ok().and_then(|u| u.port()).map(|p| p.to_string()).unwrap_or_else(|| "80".into());
        let extra = vec![
            ("PODCODE_APP".to_string(), options.app_path.clone()),
            ("PODCODE_NEW_BUILD".to_string(), plan["artifact"].get("appPath").and_then(Value::as_str).unwrap_or_default().to_string()),
            ("PODCODE_PORT".to_string(), port),
            // The script rolls back a failed copy itself; this keeps a separate untouched backup.
            ("PODCODE_PREV".to_string(), text_of(&job_dir.join("script-previous.app"))),
        ];
        let (script, worker, file) = (text_of(&script), text_of(&self.worker), text_of(&file));
        let out = self.run_with("/bin/sh", &[&script, "--when-idle", "--slot-hook", &worker, HOOK_ENTRY, &file], self.repo(), 24 * 60 * 60_000, &extra, DEFAULT_CAP).await?;
        Ok(json!({ "code": out.code, "detail": last_units(&(out.stdout + &out.stderr), 4000) }))
    }

    async fn served(&self) -> Result<Value, String> {
        let build = fetch_json(&format!("{}/build.json", self.options.origin())).await?;
        let commit = build.get("commit").and_then(Value::as_str).unwrap_or_default().to_string();
        Ok(json!({ "commit": commit, "health": self.health().await }))
    }

    async fn mail(&self) -> Result<Value, String> {
        let state = read_json(&Path::new(&self.options.data_dir).join("state.json")).map_err(|e| e.message)?;
        snapshot_mail(&state, &js::js_num(now_ms()))
    }

    async fn render(&self) -> Result<Value, String> {
        let chrome = self.options.chrome.clone().unwrap_or_else(|| CHROME.to_string());
        let profile = tempfile::Builder::new().prefix("podcode-restart-render-").rand_bytes(6).tempdir_in(std::env::temp_dir()).map_err(|e| e.to_string())?;
        let origin = self.options.origin();
        let user_data = format!("--user-data-dir={}", profile.path().display());
        let result = self.run_with(&chrome, &["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", &user_data, "--virtual-time-budget=10000", "--dump-dom", &origin], self.repo(), 30_000, &[], MB).await;
        let _ = std::fs::remove_dir_all(profile.path());
        let result = result?;
        let root = regex::Regex::new(r#"(?is)<div[^>]*id="root"[^>]*>(.*?)</body>"#).expect("a fixed pattern").captures(&result.stdout).map(|c| c[1].to_string()).unwrap_or_default();
        let scripts = regex::Regex::new(r"(?is)<script\b[^>]*>.*?</script>").expect("a fixed pattern");
        let styles = regex::Regex::new(r"(?is)<style\b[^>]*>.*?</style>").expect("a fixed pattern");
        let tags = regex::Regex::new(r"<[^>]+>").expect("a fixed pattern");
        let spaces = regex::Regex::new(r"\s+").expect("a fixed pattern");
        let text = spaces.replace_all(&tags.replace_all(&styles.replace_all(&scripts.replace_all(&root, " "), " "), " "), " ").into_owned();
        let text = js::trim(&text).to_string();
        let failed = regex::Regex::new(r"(?i)could not load|error occurred|application error").expect("a fixed pattern");
        let ok = result.code == 0 && !text.is_empty() && !failed.is_match(&text);
        let shown: String = String::from_utf16_lossy(&text.encode_utf16().take(160).collect::<Vec<u16>>());
        Ok(json!({ "ok": ok, "detail": if text.is_empty() { "Headless #root is blank.".to_string() } else { format!("Headless #root renders: {shown}") } }))
    }

    async fn grants(&self, since: f64) -> Result<Value, String> {
        // Two windows: since the restart, and the week before it (ACH-250).
        let stamp = |at: f64| chrono::DateTime::<chrono::Utc>::from_timestamp_millis(at as i64).map(|t| t.with_timezone(&self.zone).format("%Y-%m-%d %H:%M:%S").to_string()).unwrap_or_default();
        let unreadable = |out: &CommandOut| out.code != 0 || regex::Regex::new(r"(?i)not permitted|permission denied|must be root").expect("a fixed pattern").is_match(&out.stderr);
        let show = |extra: Vec<String>| async move {
            let mut args: Vec<String> = vec!["show".into(), "--style".into(), "compact".into()];
            args.extend(extra);
            args.extend(["--predicate".to_string(), TCC_FAILURE_PREDICATE.to_string()]);
            self.execute.run("/usr/bin/log", &args, self.repo(), 120_000, &[], DEFAULT_CAP).await
        };
        let after = show(vec!["--start".into(), stamp(since)]).await?;
        if unreadable(&after) {
            return Ok(json!({ "ok": false, "detail": format!("Could not read tccd grants evidence: {}", after.stderr) }));
        }
        let before = show(vec!["--start".into(), stamp(since - GRANTS_BASELINE_MS), "--end".into(), stamp(since)]).await?;
        // Without a readable baseline every failure counts as new, as before ACH-250.
        Ok(grants_verdict(if unreadable(&before) { "" } else { &before.stdout }, &after.stdout))
    }

    async fn remove_worktree(&self, dir: &Path) -> Option<Result<(), String>> {
        // A build is a worktree of the repo: git removes it and its record; a stale one is pruned (ACH-224).
        let dir_text = text_of(dir);
        Some(async {
            let removed = self.run("git", &["worktree", "remove", "--force", &dir_text], self.repo(), 60_000).await?;
            if removed.code == 0 {
                return Ok(());
            }
            super::remove_all(dir)?;
            self.run("git", &["worktree", "prune"], self.repo(), 30_000).await?;
            Ok(())
        }
        .await)
    }
}

/// `fs.symlinkSync(target, link, 'dir')`.
fn link_dir(target: &Path, link: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target, link)
    }
    #[cfg(windows)]
    {
        std::os::windows::fs::symlink_dir(target, link)
    }
}

/// The real RestartCommand (`command` in restartSlot.ts): in a process group of its own, with this
/// environment less the restart and install scripts' overrides and GIT_DIR and its kin, then `extra`
/// on top (the restart script's own PODCODE_APP and the rest go to it, and only to it), LC_ALL=C and
/// no git prompts. Past its timeout the group gets TERM (code 124), and KILL 5 s later.
pub struct Command {
    pub base_env: Vec<(String, String)>,
}

fn dropped(name: &str) -> bool {
    let script = ["PODCODE_", "AGENTSCODE_"].iter().any(|p| name.strip_prefix(p).is_some_and(|rest| podcode_core::core_routes::boot::SCRIPT_OVERRIDES.contains(&rest)));
    script || matches!(name, "GIT_DIR" | "GIT_WORK_TREE" | "GIT_INDEX_FILE" | "GIT_COMMON_DIR")
}

/// The environment `command` gives: `{ ...env, ...extra, LC_ALL, GIT_TERMINAL_PROMPT }`, less the dropped
/// names, then `extra` again.
pub fn command_env(base: &[(String, String)], extra: &[(String, String)]) -> Vec<(String, String)> {
    let mut env = serde_json::Map::new();
    for (k, v) in base.iter().chain(extra) {
        env.insert(k.clone(), Value::String(v.clone()));
    }
    env.insert("LC_ALL".into(), "C".into());
    env.insert("GIT_TERMINAL_PROMPT".into(), "0".into());
    env.retain(|k, _| !dropped(k));
    for (k, v) in extra {
        env.insert(k.clone(), Value::String(v.clone()));
    }
    env.into_iter().map(|(k, v)| (k, v.as_str().unwrap_or_default().to_string())).collect()
}

/// A build that failed because its shell found no cargo (ACH-588): what to do about it, with npm's own
/// words after. None for any other failure.
pub fn no_cargo(error: &str) -> Option<String> {
    let missing = ["cargo: command not found", "cargo: not found", "spawn cargo ENOENT"].iter().any(|said| error.contains(said));
    missing.then(|| format!("cargo is not installed where the restart slot looks ($CARGO_HOME/bin, ~/.cargo/bin, {}), so podcode-core could not be built. Install Rust with rustup, or set CARGO_HOME, then restart again. {error}", super::worker::WORKER_PATH.replace(':', ", ")))
}

impl Execute for Command {
    async fn run(&self, bin: &str, args: &[String], cwd: &Path, timeout_ms: u64, extra: &[(String, String)], output_cap: usize) -> Result<CommandOut, String> {
        use tokio::io::AsyncReadExt;
        let mut command = tokio::process::Command::new(bin);
        command.args(args).current_dir(cwd).env_clear().envs(command_env(&self.base_env, extra)).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped()).kill_on_drop(true);
        #[cfg(unix)]
        command.process_group(0);
        let mut child = command.spawn().map_err(|e| if e.kind() == std::io::ErrorKind::NotFound { format!("spawn {bin} ENOENT") } else { e.to_string() })?;
        let group = child.id();
        let (mut stdout, mut stderr) = (child.stdout.take(), child.stderr.take());
        let read_all = |stream: Option<tokio::process::ChildStdout>| async move {
            let mut out = Vec::new();
            if let Some(mut stream) = stream {
                let _ = stream.read_to_end(&mut out).await;
            }
            out
        };
        let read_err = |stream: Option<tokio::process::ChildStderr>| async move {
            let mut out = Vec::new();
            if let Some(mut stream) = stream {
                let _ = stream.read_to_end(&mut out).await;
            }
            out
        };
        let reading = async { tokio::join!(read_all(stdout.take()), read_err(stderr.take())) };
        let waiting = async {
            let (outputs, status) = tokio::join!(reading, child.wait());
            (outputs, status)
        };
        tokio::pin!(waiting);
        let mut timed_out = false;
        let ((out, err), status) = tokio::select! {
            done = &mut waiting => done,
            _ = tokio::time::sleep(Duration::from_millis(timeout_ms)) => {
                timed_out = true;
                signal_group(group, Signal::Term);
                tokio::select! {
                    done = &mut waiting => done,
                    _ = tokio::time::sleep(Duration::from_millis(5_000)) => {
                        signal_group(group, Signal::Kill);
                        waiting.await
                    }
                }
            }
        };
        let keep = |bytes: Vec<u8>, cap: usize| {
            let text = String::from_utf8_lossy(&bytes).into_owned();
            last_units(&text, cap)
        };
        let code = if timed_out { 124 } else { status.ok().and_then(|s| s.code()).map(i64::from).unwrap_or(-1) };
        Ok(CommandOut { code, stdout: keep(out, output_cap), stderr: keep(err, DEFAULT_CAP) })
    }
}

enum Signal {
    Term,
    Kill,
}

fn signal_group(group: Option<u32>, signal: Signal) {
    #[cfg(unix)]
    if let Some(pgid) = group.and_then(|g| i32::try_from(g).ok()).filter(|g| *g > 0) {
        let number = match signal {
            Signal::Term => libc::SIGTERM,
            Signal::Kill => libc::SIGKILL,
        };
        // SAFETY: kill(2) on a process group; nothing else is touched.
        unsafe {
            libc::kill(-pgid, number);
        }
    }
    #[cfg(not(unix))]
    {
        let _ = (group, signal);
    }
}
