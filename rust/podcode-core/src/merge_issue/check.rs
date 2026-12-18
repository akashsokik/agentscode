//! runMergeCheck in Rust (ACH-406): one of the merge's checks (`npm run <name>`) in the pinned worktree,
//! in a process group of its own, its whole output kept in a log (ACH-293). Its clock runs from when it
//! has a heavy-job slot, and the queue's while scripts/heavy.mjs says it waits for one (ACH-166). A
//! timer that fires well past its deadline means this process was stalled, so the check gets a grace
//! period to be seen exiting. Once npm exits, whatever it left holding the output has a drain period,
//! then is stopped; the check keeps npm's own exit code (ACH-395). The log ends with a line of what the
//! gate saw, and a failure says what happened, as mergeIssue.ts says it.

use crate::procgroup::{HEAVY_STARTED, HEAVY_WAITING};
use podcode_core::js;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::AsyncReadExt;
use tokio::time::Instant;

/// A check's clocks, in milliseconds (MergeCheckTiming).
#[derive(Clone, Copy, Debug)]
pub struct Timing {
    pub timeout_ms: u64,
    pub queue_max_ms: u64,
    pub late_ms: u64,
    pub grace_ms: u64,
    pub drain_ms: u64,
}

/// CHECK_TIMING: 15 minutes with a slot, the heavy queue's 30 while waiting, 5 s late is a stall.
pub const TIMING: Timing = Timing { timeout_ms: super::CHECK_TIMEOUT_MS, queue_max_ms: 30 * 60_000, late_ms: 5_000, grace_ms: 60_000, drain_ms: 10_000 };
/// After TERM, the group gets KILL and the output stops being read.
const KILL_AFTER: Duration = Duration::from_secs(5);

/// mergeCheckEnv: git's environment (without GIT_DIR and its kin, prompts off), without a pending
/// desktop build's paths or a test runner's context (ACH-223).
pub fn merge_check_env(base: &[(String, String)]) -> Vec<(String, String)> {
    let mut env: Vec<(String, String)> = base
        .iter()
        .filter(|(k, _)| !crate::run_check::GIT_REPO_ENV.contains(&k.as_str()) && !matches!(k.as_str(), "GIT_TERMINAL_PROMPT" | "PODCODE_NEW_BUILD" | "PODCODE_PREV" | "NODE_TEST_CONTEXT"))
        .cloned()
        .collect();
    env.push(("GIT_TERMINAL_PROMPT".into(), "0".into()));
    env
}

/// `span(ms)`: "15 minutes", "1 minute", "2.5 s".
pub fn span(ms: f64) -> String {
    let round = |x: f64| (x + 0.5).floor();
    if ms >= 60_000.0 {
        let minutes = round(ms / 60_000.0);
        return format!("{} minute{}", js::number_string(minutes), if minutes == 1.0 { "" } else { "s" });
    }
    format!("{} s", js::number_string(round(ms / 100.0) / 10.0))
}

fn iso(ms: i64) -> String {
    chrono::DateTime::<chrono::Utc>::from_timestamp_millis(ms).map(|t| t.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()).unwrap_or_default()
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// A signal's name, as Node gives it on `close`.
fn signal_name(signal: i32) -> String {
    #[cfg(unix)]
    {
        let named = [(libc::SIGHUP, "SIGHUP"), (libc::SIGINT, "SIGINT"), (libc::SIGQUIT, "SIGQUIT"), (libc::SIGABRT, "SIGABRT"), (libc::SIGKILL, "SIGKILL"), (libc::SIGSEGV, "SIGSEGV"), (libc::SIGPIPE, "SIGPIPE"), (libc::SIGALRM, "SIGALRM"), (libc::SIGTERM, "SIGTERM"), (libc::SIGUSR1, "SIGUSR1"), (libc::SIGUSR2, "SIGUSR2"), (libc::SIGBUS, "SIGBUS")];
        if let Some((_, name)) = named.iter().find(|(n, _)| *n == signal) {
            return name.to_string();
        }
    }
    format!("SIG{signal}")
}

#[derive(Clone, Copy, PartialEq)]
enum Stopped {
    Running,
    Queued,
}

/// `runMergeCheck(name, cwd, timing)`: its MergeCheck. `base_env` is the environment it starts from;
/// the log goes in `log_dir` (the system's temp folder, as os.tmpdir()).
pub async fn run_merge_check(name: &str, cwd: &Path, timing: Timing, base_env: &[(String, String)], log_dir: &Path) -> Value {
    let log = log_dir.join(format!("podcode-merge-{}-{}.log", name.replace(':', "-"), super::uuid()));
    let mut env = merge_check_env(base_env);
    // The contract suite runs against the Rust core: the TypeScript target retired at R14 (ACH-579).
    if name == "test:contract" {
        env.retain(|(k, _)| k != "PODCODE_CONTRACT_TARGET");
        env.push(("PODCODE_CONTRACT_TARGET".into(), "rust".into()));
    }
    let started = now_ms();
    // A process group of npm's own (Node's `detached`): npm's own exit is seen when it happens, and the
    // group is what a stop signals, whatever npm left running in it.
    let mut command = tokio::process::Command::new("npm");
    command.args(["run", name]).current_dir(cwd).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).env_clear().envs(env.iter().map(|(k, v)| (k.as_str(), v.as_str()))).kill_on_drop(true);
    #[cfg(unix)]
    command.process_group(0);

    let mut output: Vec<u8> = Vec::new();
    let (mut waiting, mut waited_ms, mut late_seen, mut graced, mut leftover) = (false, 0.0_f64, 0.0_f64, false, false);
    let mut waited_since = Instant::now();
    let mut stopped: Option<Stopped> = None;
    let (code, signal, error): (Option<i32>, Option<String>, Option<String>);
    match command.spawn() {
        Err(err) => {
            let message = if err.kind() == std::io::ErrorKind::NotFound { "spawn npm ENOENT".to_string() } else { err.to_string() };
            (code, signal, error) = (None, None, Some(message));
        }
        Ok(mut child) => {
            let group = child.id();
            let mut stdout = child.stdout.take();
            let mut stderr = child.stderr.take();
            let (mut out_open, mut err_open) = (stdout.is_some(), stderr.is_some());
            let mut stderr_tail: Vec<u8> = Vec::new();
            let mut deadline = Instant::now() + Duration::from_millis(timing.timeout_ms);
            let mut check_armed = true;
            let mut drain_at: Option<Instant> = None;
            let mut kill_at: Option<Instant> = None;
            let mut exit: Option<std::process::ExitStatus> = None;
            let (mut out_buf, mut err_buf) = ([0u8; 16 * 1024], [0u8; 16 * 1024]);
            let far = Instant::now() + Duration::from_secs(365 * 24 * 3600);
            while out_open || err_open || exit.is_none() {
                tokio::select! {
                    // As Node's loop: after a stall, timers run before the exit or the output is read.
                    biased;
                    _ = tokio::time::sleep_until(deadline), if check_armed && exit.is_none() => {
                        let late = deadline.elapsed().as_secs_f64() * 1000.0;
                        // Fired well past its deadline: this process was stalled, and the check's exit may be
                        // waiting to be seen. A finished check is not a timeout.
                        if late > timing.late_ms as f64 && !graced {
                            graced = true;
                            late_seen = late_seen.max(late);
                            deadline = Instant::now() + Duration::from_millis(timing.grace_ms);
                        } else {
                            check_armed = false;
                            stopped = Some(if waiting { Stopped::Queued } else { Stopped::Running });
                            terminate(&mut child, group);
                            kill_at = kill_at.or(Some(Instant::now() + KILL_AFTER));
                        }
                    },
                    _ = tokio::time::sleep_until(drain_at.unwrap_or(far)), if drain_at.is_some() => {
                        drain_at = None;
                        leftover = true;
                        terminate(&mut child, group);
                        kill_at = kill_at.or(Some(Instant::now() + KILL_AFTER));
                    },
                    _ = tokio::time::sleep_until(kill_at.unwrap_or(far)), if kill_at.is_some() => {
                        kill_at = None;
                        kill(&mut child, group);
                        // A process that left the group can still hold the output: stop reading it.
                        out_open = false;
                        err_open = false;
                    },
                    read = async { stdout.as_mut().unwrap().read(&mut out_buf).await }, if out_open => match read {
                        Ok(n) if n > 0 => output.extend_from_slice(&out_buf[..n]),
                        _ => out_open = false,
                    },
                    read = async { stderr.as_mut().unwrap().read(&mut err_buf).await }, if err_open => match read {
                        Ok(n) if n > 0 => {
                            let chunk = &err_buf[..n];
                            output.extend_from_slice(chunk);
                            // While heavy.mjs says the check waits for a slot, the clock is the queue's; once it
                            // has one, its own starts afresh. A slot line read after npm exited changes nothing.
                            let mut seen = stderr_tail[stderr_tail.len().saturating_sub(200)..].to_vec();
                            seen.extend_from_slice(chunk);
                            stderr_tail = seen[seen.len().saturating_sub(400)..].to_vec();
                            let last = |needle: &[u8]| seen.windows(needle.len()).rposition(|w| w == needle);
                            let state = match (last(HEAVY_WAITING), last(HEAVY_STARTED)) {
                                (None, None) => None,
                                (Some(w), Some(s)) => Some(w > s),
                                (w, _) => Some(w.is_some()),
                            };
                            if exit.is_none() && state.is_some_and(|now| now != waiting) {
                                waiting = !waiting;
                                if waiting {
                                    waited_since = Instant::now();
                                } else {
                                    waited_ms += waited_since.elapsed().as_secs_f64() * 1000.0;
                                }
                                graced = false;
                                deadline = Instant::now() + Duration::from_millis(if waiting { timing.queue_max_ms } else { timing.timeout_ms });
                                check_armed = true;
                            }
                        }
                        _ => err_open = false,
                    },
                    status = child.wait(), if exit.is_none() => {
                        // npm is done; its output ends once everything holding it is. What it left
                        // running gets the drain period, then is stopped.
                        exit = Some(status.unwrap_or_else(|_| std::process::ExitStatus::default()));
                        check_armed = false;
                        drain_at = Some(Instant::now() + Duration::from_millis(timing.drain_ms));
                    },
                }
            }
            let status = exit.unwrap_or_default();
            #[cfg(unix)]
            let killed_by = {
                use std::os::unix::process::ExitStatusExt;
                status.signal()
            };
            #[cfg(not(unix))]
            let killed_by: Option<i32> = None;
            (code, signal, error) = (status.code(), killed_by.map(signal_name), None);
        }
    }
    if waiting {
        waited_ms += waited_since.elapsed().as_secs_f64() * 1000.0;
    }
    let ended = now_ms();
    // A check that exited 0 passed, whatever a timer thought of it.
    let exit_code: i64 = if code == Some(0) { 0 } else if stopped.is_some() { 124 } else { code.map(i64::from).unwrap_or(1) };
    let code_text = code.map(|c| c.to_string()).unwrap_or_else(|| "none".into());
    let mut saw = vec![format!("exit code {code_text}{}{}", signal.as_ref().map(|s| format!(", signal {s}")).unwrap_or_default(), error.as_ref().map(|e| format!(" ({e})")).unwrap_or_default())];
    if exit_code != 0 && stopped == Some(Stopped::Running) {
        saw.push(format!("stopped after {}", span(timing.timeout_ms as f64)));
    }
    if exit_code != 0 && stopped == Some(Stopped::Queued) {
        saw.push(format!("stopped after {} waiting for a heavy-job slot", span(timing.queue_max_ms as f64)));
    }
    saw.push(format!("started {}, ended {}", iso(started), iso(ended)));
    if waited_ms > 0.0 {
        saw.push(format!("waited {} for a heavy-job slot", span(waited_ms)));
    }
    if late_seen > 0.0 {
        saw.push(format!("a timer fired {} late (PodCode was stalled), so the check had {} more", span(late_seen), span(timing.grace_ms as f64)));
    }
    if leftover {
        saw.push(format!("what it left running still held its output {} after it exited, and was stopped", span(timing.drain_ms as f64)));
    }
    let text = String::from_utf8_lossy(&output).into_owned();
    let newline = if !text.is_empty() && !text.ends_with('\n') { "\n" } else { "" };
    let _ = std::fs::write(&log, format!("{text}{newline}[merge gate] {name}: {}.\n", saw.join("; ")));
    let log_text = log.to_string_lossy().into_owned();
    if exit_code == 0 {
        return json!({ "name": name, "exitCode": 0, "log": log_text });
    }
    let failure = failure_text(name, &text, stopped, code, signal.as_deref(), error.as_deref(), late_seen, timing);
    json!({ "name": name, "exitCode": exit_code, "log": log_text, "failure": failure })
}

/// What the issue is told: stopped waiting or running, the failing tests the reporters named, or the exit.
#[allow(clippy::too_many_arguments)]
fn failure_text(name: &str, text: &str, stopped: Option<Stopped>, code: Option<i32>, signal: Option<&str>, error: Option<&str>, late: f64, timing: Timing) -> String {
    let ansi = regex::Regex::new(r"\x1b\[[0-9;]*m").expect("a fixed pattern");
    let named = regex::Regex::new(r"^\s*(?:not ok\b|[\u{2716}\u{2717}\u{00d7}])").expect("a fixed pattern");
    let plain = ansi.replace_all(text, "");
    let mut failures: Vec<String> = Vec::new();
    for line in plain.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)) {
        if named.is_match(line) {
            let line = js::trim(line).to_string();
            if !failures.contains(&line) {
                failures.push(line);
            }
        }
    }
    let stalled = if late > 0.0 { format!(" PodCode itself was stalled for {} meanwhile.", span(late)) } else { String::new() };
    match stopped {
        Some(Stopped::Queued) => format!("{name} never started in the pinned merge worktree: it waited {} for a heavy-job slot while other suites or builds ran (ACH-165).{stalled}", span(timing.queue_max_ms as f64)),
        Some(Stopped::Running) => format!("{name} timed out after {} in the pinned merge worktree and was stopped.{stalled}", span(timing.timeout_ms as f64)),
        None if !failures.is_empty() => {
            let joined: String = failures.iter().take(3).cloned().collect::<Vec<_>>().join("; ");
            let units: Vec<u16> = joined.encode_utf16().take(500).collect();
            format!("{name} failed in the pinned merge worktree: {}", String::from_utf16_lossy(&units))
        }
        None => format!(
            "{name} failed in the pinned merge worktree: it exited with code {}{}{} and named no failing test.{stalled}",
            code.map(|c| c.to_string()).unwrap_or_else(|| "none".into()),
            signal.map(|s| format!(" (signal {s})")).unwrap_or_default(),
            error.map(|e| format!(" ({e})")).unwrap_or_default()
        ),
    }
}

/// A signal to npm's whole group (its id is the group's); gone already is fine.
#[cfg(unix)]
fn signal_group(group: Option<u32>, signal: i32) {
    if let Some(pgid) = group.and_then(|g| i32::try_from(g).ok()).filter(|g| *g > 0) {
        // SAFETY: kill(2) with a negative pid signals that process group; it touches no memory here.
        unsafe {
            libc::kill(-pgid, signal);
        }
    }
}

/// TERM to npm's whole group (Windows: npm itself, at once).
fn terminate(child: &mut tokio::process::Child, group: Option<u32>) {
    #[cfg(unix)]
    {
        let _ = child;
        signal_group(group, libc::SIGTERM);
    }
    #[cfg(not(unix))]
    {
        let _ = group;
        let _ = child.start_kill();
    }
}

/// KILL to what is left of the group.
fn kill(child: &mut tokio::process::Child, group: Option<u32>) {
    #[cfg(unix)]
    {
        let _ = child;
        signal_group(group, libc::SIGKILL);
    }
    #[cfg(not(unix))]
    {
        let _ = group;
        let _ = child.start_kill();
    }
}

/// The real checker: each check as run_merge_check runs it, from this environment.
pub struct Npm {
    pub base_env: Vec<(String, String)>,
    pub timing: Timing,
    pub log_dir: PathBuf,
}

impl super::Checker for Npm {
    async fn check(&self, name: &str, cwd: &Path, _timeout_ms: u64) -> Value {
        run_merge_check(name, cwd, self.timing, &self.base_env, &self.log_dir).await
    }
}
