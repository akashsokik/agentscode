//! Commands in a process group of their own (ACH-268, R9 of docs/rust-migration/PLAN.md; section 2's
//! "detached process groups, TERM then KILL"): what the checks, the review sandbox, merge_issue and the
//! restart worker run their git and npm in. A new session on Unix (process-wrap's ProcessSession), a
//! job object on Windows. Past its timeout the whole group gets TERM, then KILL after a grace period;
//! whatever the leader left running in its group when it ended is killed too, so nothing outlives a run.
//! Never through a shell: a program and its arguments.

use process_wrap::tokio::*;
use std::{path::Path, process::Stdio, time::Duration};
use tokio::io::{AsyncRead, AsyncReadExt};

/// What a run gave: its exit code (None when a signal ended it), its output, and whether it timed out.
#[derive(Debug)]
pub struct Run {
    pub code: Option<i32>,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub timed_out: bool,
}

/// One command to run.
pub struct Spec<'a> {
    pub program: &'a str,
    pub args: &'a [&'a str],
    pub cwd: &'a Path,
    /// The whole environment (None: this process's own).
    pub env: Option<&'a [(String, String)]>,
    pub timeout: Duration,
    /// Between TERM and KILL.
    pub grace: Duration,
    /// Output kept per stream: its last this many bytes.
    pub keep: usize,
}

/// Reads a stream to its end, keeping its last `keep` bytes.
async fn tail<R: AsyncRead + Unpin>(stream: Option<R>, keep: usize) -> Vec<u8> {
    let Some(mut stream) = stream else { return Vec::new() };
    let mut out = Vec::new();
    let mut buf = [0u8; 16 * 1024];
    loop {
        match stream.read(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                out.extend_from_slice(&buf[..n]);
                if out.len() > keep * 2 {
                    out.drain(..out.len() - keep);
                }
            }
        }
    }
    if out.len() > keep {
        out.drain(..out.len() - keep);
    }
    out
}

/// Runs a command in its own group, as the module says.
pub async fn run(spec: Spec<'_>) -> std::io::Result<Run> {
    let mut command = CommandWrap::with_new(spec.program, |command| {
        command.args(spec.args).current_dir(spec.cwd).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
        if let Some(env) = spec.env {
            command.env_clear();
            command.envs(env.iter().map(|(k, v)| (k.as_str(), v.as_str())));
        }
    });
    #[cfg(unix)]
    command.wrap(ProcessSession);
    #[cfg(windows)]
    command.wrap(JobObject);
    // Dropped half way (the caller gave up): the group goes with it.
    command.wrap(KillOnDrop);
    let mut child = command.spawn()?;
    let stdout = tokio::spawn(tail(child.stdout().take(), spec.keep));
    let stderr = tokio::spawn(tail(child.stderr().take(), spec.keep));

    let mut timed_out = false;
    let status = match tokio::time::timeout(spec.timeout, child.wait()).await {
        Ok(status) => status?,
        Err(_) => {
            timed_out = true;
            terminate(child.as_mut());
            match tokio::time::timeout(spec.grace, child.wait()).await {
                Ok(status) => status?,
                Err(_) => {
                    let _ = child.start_kill();
                    child.wait().await?
                }
            }
        }
    };
    // Whatever the leader left in its group (a server it started, a sleep in the background) ends now,
    // which also closes the pipes it held.
    kill_group(child.as_mut());
    let stdout = stdout.await.unwrap_or_default();
    let stderr = stderr.await.unwrap_or_default();
    Ok(Run { code: status.code(), stdout, stderr, timed_out })
}

/// The lines scripts/heavy.mjs prints on stderr when a run waits for a slot, then gets one (checks.ts).
pub const HEAVY_WAITING: &[u8] = b"[heavy] waiting for a";
pub const HEAVY_STARTED: &[u8] = b"[heavy] got a";

/// A run that may wait in the heavy-job queue: did it time out still waiting (so nothing ran).
#[derive(Debug)]
pub struct HeavyRun {
    pub run: Run,
    pub queued: bool,
}

/// Where the last of either line starts in `seen`, and whether it is the waiting one.
fn heavy_state(seen: &[u8]) -> Option<bool> {
    let last = |needle: &[u8]| seen.windows(needle.len()).rposition(|w| w == needle);
    match (last(HEAVY_WAITING), last(HEAVY_STARTED)) {
        (None, None) => None,
        (Some(_), None) => Some(true),
        (None, Some(_)) => Some(false),
        (Some(w), Some(s)) => Some(w > s),
    }
}

/// `run`, aware of the heavy-job queue (checks.ts heavyAwareExec, ACH-165 and ACH-166): while the run
/// says on stderr that it waits for a slot, its clock is `queue_max`; when it says it got one, its own
/// timeout starts afresh. Past whichever applies, the group gets TERM, then KILL, as `run` does.
pub async fn run_heavy_aware(spec: Spec<'_>, queue_max: Duration) -> std::io::Result<HeavyRun> {
    let mut command = CommandWrap::with_new(spec.program, |command| {
        command.args(spec.args).current_dir(spec.cwd).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
        if let Some(env) = spec.env {
            command.env_clear();
            command.envs(env.iter().map(|(k, v)| (k.as_str(), v.as_str())));
        }
    });
    #[cfg(unix)]
    command.wrap(ProcessSession);
    #[cfg(windows)]
    command.wrap(JobObject);
    command.wrap(KillOnDrop);
    let mut child = command.spawn()?;
    let stdout = tokio::spawn(tail(child.stdout().take(), spec.keep));
    let (tx, mut rx) = tokio::sync::watch::channel(false);
    let keep = spec.keep;
    let stderr = tokio::spawn({
        let mut stream = child.stderr().take();
        async move {
            let mut out: Vec<u8> = Vec::new();
            let mut waiting = false;
            let Some(stream) = stream.as_mut() else { return out };
            let mut buf = [0u8; 16 * 1024];
            loop {
                match stream.read(&mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        // Looked for in what came, with a little before it, so a split line is seen.
                        let mut seen = out[out.len().saturating_sub(200)..].to_vec();
                        seen.extend_from_slice(&buf[..n]);
                        out.extend_from_slice(&buf[..n]);
                        if out.len() > keep * 2 {
                            out.drain(..out.len() - keep);
                        }
                        if let Some(now) = heavy_state(&seen) {
                            if now != waiting {
                                waiting = now;
                                let _ = tx.send(now);
                            }
                        }
                    }
                }
            }
            if out.len() > keep {
                out.drain(..out.len() - keep);
            }
            out
        }
    });

    let mut waiting = false;
    let mut deadline = tokio::time::Instant::now() + spec.timeout;
    let mut timed_out = false;
    let status = loop {
        tokio::select! {
            status = child.wait() => break status?,
            changed = rx.changed() => {
                if changed.is_ok() {
                    waiting = *rx.borrow_and_update();
                    deadline = tokio::time::Instant::now() + if waiting { queue_max } else { spec.timeout };
                } else {
                    // The stderr reader ended: only the exit or the clock is left.
                    tokio::select! {
                        status = child.wait() => break status?,
                        _ = tokio::time::sleep_until(deadline) => {}
                    }
                    timed_out = true;
                }
            }
            _ = tokio::time::sleep_until(deadline) => timed_out = true,
        }
        if timed_out {
            terminate(child.as_mut());
            break match tokio::time::timeout(spec.grace, child.wait()).await {
                Ok(status) => status?,
                Err(_) => {
                    let _ = child.start_kill();
                    child.wait().await?
                }
            };
        }
    };
    kill_group(child.as_mut());
    let stdout = stdout.await.unwrap_or_default();
    let stderr = stderr.await.unwrap_or_default();
    Ok(HeavyRun { run: Run { code: status.code(), stdout, stderr, timed_out }, queued: timed_out && waiting })
}

/// TERM to the whole group (Windows: the job ends at once; a console has no TERM).
fn terminate(child: &mut dyn ChildWrapper) {
    #[cfg(unix)]
    let _ = child.signal(libc::SIGTERM);
    #[cfg(not(unix))]
    let _ = child.start_kill();
}

/// KILL to whatever is left in the group; nothing left is fine.
pub(crate) fn kill_group(child: &mut dyn ChildWrapper) {
    #[cfg(unix)]
    let _ = child.signal(libc::SIGKILL);
    #[cfg(not(unix))]
    let _ = child.start_kill();
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::time::Instant;

    fn spec<'a>(args: &'a [&'a str], timeout_ms: u64) -> Spec<'a> {
        Spec { program: "/bin/sh", args, cwd: Path::new("/"), env: None, timeout: Duration::from_millis(timeout_ms), grace: Duration::from_millis(300), keep: 1024 * 1024 }
    }

    fn alive(pid: i32) -> bool {
        unsafe { libc::kill(pid, 0) == 0 }
    }

    fn heavy(args: &[&str], timeout_ms: u64, queue_ms: u64) -> HeavyRun {
        let spec = Spec { program: "/bin/sh", args, cwd: Path::new("/"), env: None, timeout: Duration::from_millis(timeout_ms), grace: Duration::from_millis(300), keep: 1024 * 1024 };
        tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(run_heavy_aware(spec, Duration::from_millis(queue_ms))).unwrap()
    }

    #[test]
    fn a_run_waiting_for_a_heavy_slot_runs_on_the_queues_clock_then_its_own() {
        // Waits 600 ms for a slot (past its own 300 ms), then finishes 100 ms after getting it.
        let done = heavy(&["-c", "echo '[heavy] waiting for a slot' >&2; sleep 0.6; echo '[heavy] got a slot' >&2; sleep 0.1; echo done"], 300, 2000);
        assert_eq!((done.run.code, done.run.timed_out, done.queued), (Some(0), false, false), "{:?}", String::from_utf8_lossy(&done.run.stderr));
        assert_eq!(done.run.stdout, b"done\n");
        // Still waiting past the queue's clock: timed out queued, so nothing ran.
        let queued = heavy(&["-c", "echo '[heavy] waiting for a slot' >&2; sleep 5"], 300, 400);
        assert_eq!((queued.run.timed_out, queued.queued), (true, true));
        // Its own timeout runs afresh from the slot: past it, a plain timeout.
        let slow = heavy(&["-c", "echo '[heavy] waiting for a slot' >&2; sleep 0.1; echo '[heavy] got a slot' >&2; sleep 5"], 300, 2000);
        assert_eq!((slow.run.timed_out, slow.queued), (true, false));
        // No queue at all: its own timeout.
        let plain = heavy(&["-c", "sleep 5"], 200, 5000);
        assert_eq!((plain.run.timed_out, plain.queued), (true, false));
    }

    #[test]
    fn the_last_heavy_line_decides() {
        assert_eq!(heavy_state(b"x"), None);
        assert_eq!(heavy_state(b"[heavy] waiting for a slot\n"), Some(true));
        assert_eq!(heavy_state(b"[heavy] waiting for a slot\n[heavy] got a slot\n"), Some(false));
        assert_eq!(heavy_state(b"[heavy] got a slot\n[heavy] waiting for a slot\n"), Some(true));
    }

    #[tokio::test]
    async fn output_and_exit_code_come_back() {
        let done = run(spec(&["-c", "echo out; echo err >&2; exit 3"], 5000)).await.unwrap();
        assert_eq!((done.code, done.timed_out), (Some(3), false));
        assert_eq!(done.stdout, b"out\n");
        assert_eq!(done.stderr, b"err\n");
    }

    #[tokio::test]
    async fn past_its_timeout_the_group_gets_term_then_kill() {
        // Ignores TERM: only the KILL after the grace period ends it.
        let started = Instant::now();
        let stubborn = run(spec(&["-c", "trap '' TERM; echo ready; while :; do sleep 0.05; done"], 200)).await.unwrap();
        assert!(stubborn.timed_out);
        assert_eq!(stubborn.code, None, "ended by a signal");
        assert_eq!(stubborn.stdout, b"ready\n");
        let took = started.elapsed();
        assert!(took >= Duration::from_millis(450) && took < Duration::from_secs(5), "{took:?}");

        // Obeys TERM: ends within the grace period.
        let obliging = run(spec(&["-c", "trap 'exit 7' TERM; while :; do sleep 0.05; done"], 200)).await.unwrap();
        assert!(obliging.timed_out);
        assert_eq!(obliging.code, Some(7));
    }

    #[tokio::test]
    async fn nothing_the_leader_left_in_its_group_outlives_the_run() {
        let dir = std::env::temp_dir().join(format!("podcode-procgroup-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let pid_file = dir.join("pid");
        let script = format!("sleep 30 & echo $! > '{}'; exit 0", pid_file.display());
        let started = Instant::now();
        let done = run(spec(&["-c", &script], 5000)).await.unwrap();
        assert_eq!((done.code, done.timed_out), (Some(0), false));
        // Not waiting out the sleep: it held the output pipe, so only killing it ends the run this soon.
        assert!(started.elapsed() < Duration::from_secs(5), "took {:?}", started.elapsed());
        let pid: i32 = std::fs::read_to_string(&pid_file).unwrap().trim().parse().unwrap();
        let until = Instant::now() + Duration::from_secs(3);
        while alive(pid) && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(!alive(pid), "the background sleep {pid} was left running");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn the_environment_is_the_one_given_and_output_keeps_its_tail() {
        let env = [("ONLY".to_string(), "this".to_string()), ("PATH".to_string(), "/usr/bin:/bin".to_string())];
        let mut s = spec(&["-c", "echo \"$ONLY ${HOME:-nohome}\""], 5000);
        s.env = Some(&env);
        assert_eq!(run(s).await.unwrap().stdout, b"this nohome\n");
        let mut s = spec(&["-c", "i=0; while [ $i -lt 2000 ]; do echo line$i; i=$((i+1)); done"], 5000);
        s.keep = 16;
        let out = run(s).await.unwrap().stdout;
        assert_eq!(out, b"line1998\nline1999\n"[2..].to_vec(), "the last 16 bytes");
    }
}
