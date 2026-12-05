//! The Work view's git (server/work.ts `readGit`): read-only commands only, refused before git runs
//! otherwise; no fsmonitor, hooks, untracked cache, submodule summaries, prompts, optional locks or
//! pathspec magic; without GIT_DIR and the like; at most six at once, 15 s and 8 MB of output each.
//!
//! `status` and `diff` are not run here: TypeScript turns off each filter driver for them first, which
//! this slice has not ported, so asking for one is an `Abort` and the request goes to TypeScript.

use super::text::is_read_only_git;
use std::path::Path;
use std::process::Stdio;
use std::sync::OnceLock;
use std::time::Duration;
use tokio::io::AsyncReadExt;
use tokio::sync::Semaphore;

const FLAGS: [&str; 10] = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "core.untrackedCache=false", "-c", "diff.submodule=short", "-c", "status.submoduleSummary=false"];
const LIMIT: usize = 6;
const TIMEOUT: Duration = Duration::from_secs(15);
const MAX_OUTPUT: usize = 8 * 1024 * 1024;

/// What execFile gives the TypeScript: whether git exited 0, and its stdout as UTF-8 (lossy, as Node decodes).
#[derive(Debug, Clone, PartialEq)]
pub struct GitResult {
    pub ok: bool,
    pub out: String,
}

/// A read this slice cannot answer as TypeScript would (a timeout, too much output, a command it has
/// not ported): the whole request goes to TypeScript.
#[derive(Debug, Clone, PartialEq)]
pub struct Abort(pub String);

fn slots() -> &'static Semaphore {
    static SLOTS: OnceLock<Semaphore> = OnceLock::new();
    SLOTS.get_or_init(|| Semaphore::new(LIMIT))
}

/// One read-only git command in `cwd`. A git that cannot start (no such folder, no git) is a failed
/// read, as execFile reports it; only a timeout or an overflow aborts.
pub async fn read(args: &[&str], cwd: &Path) -> Result<GitResult, Abort> {
    if !is_read_only_git(args) {
        return Err(Abort(format!("not a read-only git command: git {}", args.join(" "))));
    }
    if matches!(args[0], "status" | "diff") {
        return Err(Abort(format!("git {} needs the filter overrides, not ported", args[0])));
    }
    let _slot = slots().acquire().await.map_err(|e| Abort(e.to_string()))?;
    let mut command = tokio::process::Command::new("git");
    command
        .args(FLAGS)
        .args(args)
        .current_dir(cwd)
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
        .env_remove("GIT_COMMON_DIR")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_LITERAL_PATHSPECS", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let Ok(mut child) = command.spawn() else { return Ok(GitResult { ok: false, out: String::new() }) };
    let mut stdout = child.stdout.take().ok_or_else(|| Abort("no stdout".into()))?;
    let run = async {
        let mut out = Vec::new();
        // On the heap: an array here would be held in every future that awaits a read.
        let mut chunk = vec![0u8; 64 * 1024];
        loop {
            let n = stdout.read(&mut chunk).await.map_err(|e| Abort(e.to_string()))?;
            if n == 0 {
                break;
            }
            if out.len() + n > MAX_OUTPUT {
                return Err(Abort("git wrote more than 8 MB".into()));
            }
            out.extend_from_slice(&chunk[..n]);
        }
        let status = child.wait().await.map_err(|e| Abort(e.to_string()))?;
        Ok(GitResult { ok: status.success(), out: String::from_utf8_lossy(&out).into_owned() })
    };
    tokio::time::timeout(TIMEOUT, run).await.map_err(|_| Abort("git took longer than 15 s".into()))?
}
