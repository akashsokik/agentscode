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

/// TERM to the whole group (Windows: the job ends at once; a console has no TERM).
fn terminate(child: &mut dyn ChildWrapper) {
    #[cfg(unix)]
    let _ = child.signal(libc::SIGTERM);
    #[cfg(not(unix))]
    let _ = child.start_kill();
}

/// KILL to whatever is left in the group; nothing left is fine.
fn kill_group(child: &mut dyn ChildWrapper) {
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
