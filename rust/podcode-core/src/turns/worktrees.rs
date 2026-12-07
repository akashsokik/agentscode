//! An agent's own worktree (server/worktrees.ts): a new branch from the project's current commit, in a
//! folder under the data folder so the project checkout stays untouched; removed with the branch kept.
//! git runs as TypeScript's gitRun runs it: only the settings that point it at a repository removed.

use super::TurnError;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const GIT_MS: u64 = 30_000;
const SLOW_GIT_MS: u64 = 120_000;

struct GitResult {
    ok: bool,
    stdout: String,
    stderr: String,
}

/// `gitRun(cwd, args, timeout)`: git with GIT_DIR and its kin removed; not ok on a failure or a timeout.
fn git(cwd: &Path, args: &[&str], timeout_ms: u64) -> GitResult {
    let child = Command::new("git")
        .args(args)
        .current_dir(cwd)
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
        .env_remove("GIT_COMMON_DIR")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn();
    let Ok(mut child) = child else { return GitResult { ok: false, stdout: String::new(), stderr: String::new() } };
    let (mut out, mut err) = (child.stdout.take().unwrap(), child.stderr.take().unwrap());
    let reader = std::thread::spawn(move || {
        use std::io::Read;
        let (mut o, mut e) = (Vec::new(), Vec::new());
        let _ = out.read_to_end(&mut o);
        let _ = err.read_to_end(&mut e);
        (o, e)
    });
    let until = Instant::now() + Duration::from_millis(timeout_ms);
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if Instant::now() < until => std::thread::sleep(Duration::from_millis(5)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };
    let (o, e) = reader.join().unwrap_or_default();
    GitResult { ok: status.is_some_and(|s| s.success()), stdout: String::from_utf8_lossy(&o).into_owned(), stderr: String::from_utf8_lossy(&e).into_owned() }
}

/// worktrees.ts slug: lower case, runs of anything but a-z0-9 a dash, trimmed, at most 32.
fn slug(text: &str) -> String {
    let lower = text.to_lowercase();
    let mut out = String::new();
    let mut dash = false;
    for c in lower.chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            out.push(c);
            dash = false;
        } else if !dash {
            out.push('-');
            dash = true;
        }
    }
    let trimmed: String = out.trim_matches('-').chars().take(32).collect();
    if trimmed.is_empty() { "agent".into() } else { trimmed }
}

/// describe.ts clip: one line, at most `max`, "..." when cut.
fn clip(text: &str, max: usize) -> String {
    let flat: String = {
        let mut out = String::new();
        let mut space = false;
        for c in text.chars() {
            if crate::js::is_space(c) {
                if !space {
                    out.push(' ');
                }
                space = true;
            } else {
                out.push(c);
                space = false;
            }
        }
        crate::js::trim(&out).to_string()
    };
    if crate::js::length(&flat) > max {
        let mut units = 0;
        let cut = flat.char_indices().find(|(_, c)| {
            units += c.len_utf16();
            units > max - 1
        });
        format!("{}...", cut.map_or(flat.as_str(), |(i, _)| &flat[..i]))
    } else {
        flat
    }
}

/// worktrees.ts gitError: git's words without "fatal:" or "error:" (and the space after) at a line's start, clipped.
fn git_error(r: &GitResult) -> String {
    static RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let re = RE.get_or_init(|| regex::Regex::new(&format!(r"(?m)^(?:fatal|error):[{}]*", super::whereabouts::SPACE)).expect("pattern"));
    let text = if r.stderr.is_empty() { &r.stdout } else { &r.stderr };
    clip(&re.replace_all(text, ""), 300)
}

fn sha1_hex(text: &str) -> String {
    use sha1::{Digest, Sha1};
    Sha1::digest(text.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

/// `path.relative(a, b)` between two absolute paths.
fn relative(from: &Path, to: &Path) -> String {
    let f: Vec<_> = from.components().collect();
    let t: Vec<_> = to.components().collect();
    let common = f.iter().zip(&t).take_while(|(a, b)| a == b).count();
    let mut parts: Vec<String> = vec!["..".into(); f.len() - common];
    parts.extend(t[common..].iter().map(|c| c.as_os_str().to_string_lossy().into_owned()));
    parts.join("/")
}

/// An agent's worktree, as shared/types.ts Worktree.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Worktree {
    pub path: String,
    pub cwd: String,
    pub branch: String,
    pub base: String,
    pub base_commit: String,
    pub repo_root: String,
    pub git_dir: String,
}

impl Worktree {
    pub fn json(&self) -> Value {
        json!({ "path": self.path, "cwd": self.cwd, "branch": self.branch, "base": self.base, "baseCommit": self.base_commit, "repoRoot": self.repo_root, "gitDir": self.git_dir })
    }
}

/// A new worktree on a new branch from the project's current commit.
pub fn create_worktree(project_path: &Path, agent_name: &str, requested_branch: Option<&str>, worktrees_dir: &Path) -> Result<Worktree, TurnError> {
    let top = git(project_path, &["rev-parse", "--show-toplevel"], GIT_MS);
    if !top.ok {
        return Err(TurnError::new(400, "This project is not a git repository, so the agent cannot get its own worktree."));
    }
    let repo_root = top.stdout.trim().to_string();
    let root = PathBuf::from(&repo_root);
    let head = git(&root, &["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], GIT_MS);
    if !head.ok {
        return Err(TurnError::new(400, "The repository has no commits yet. Make a first commit, then try again."));
    }
    let base_commit = head.stdout.trim().to_string();
    let current = git(&root, &["branch", "--show-current"], GIT_MS).stdout.trim().to_string();
    let base = if current.is_empty() { base_commit.chars().take(8).collect() } else { current };
    let common = git(&root, &["rev-parse", "--git-common-dir"], GIT_MS);
    let git_dir = super::whereabouts::resolve(&repo_root, common.stdout.trim());
    let branch = match requested_branch.map(str::trim).filter(|b| !b.is_empty()) {
        Some(b) => b.to_string(),
        None => {
            let mut bytes = [0u8; 2];
            let _ = getrandom::fill(&mut bytes);
            format!("agent/{}-{:02x}{:02x}", slug(agent_name), bytes[0], bytes[1])
        }
    };
    if !git(&root, &["check-ref-format", "--branch", &branch], GIT_MS).ok {
        return Err(TurnError::new(400, format!("\"{branch}\" is not a valid branch name.")));
    }
    if git(&root, &["show-ref", "--verify", "--quiet", &format!("refs/heads/{branch}")], GIT_MS).ok {
        return Err(TurnError::new(409, format!("Branch {branch} already exists. Pick another name.")));
    }
    let base_name = root.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let repo_key = format!("{}-{}", slug(&base_name), &sha1_hex(&repo_root)[..6]);
    // branch.replace(/[^\w.-]+/g, '-')
    let mut folder = String::new();
    let mut dash = false;
    for c in branch.chars() {
        if c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-') {
            folder.push(c);
            dash = false;
        } else if !dash {
            folder.push('-');
            dash = true;
        }
    }
    let dir = worktrees_dir.join(&repo_key).join(&folder);
    let dir_text = dir.to_string_lossy().into_owned();
    if dir.exists() {
        return Err(TurnError::new(409, format!("{dir_text} already exists. Pick another branch name.")));
    }
    if let Some(parent) = dir.parent() {
        std::fs::create_dir_all(parent).map_err(|e| TurnError::new(500, e.to_string()))?;
    }
    let add = git(&root, &["worktree", "add", "-b", &branch, &dir_text, &base_commit], SLOW_GIT_MS);
    if !add.ok {
        return Err(TurnError::new(400, format!("Could not create the worktree: {}", git_error(&add))));
    }
    // A project in a subfolder of its repository works in the same subfolder of the worktree.
    let real = |p: &Path| std::fs::canonicalize(p).map_err(|e| TurnError::new(500, e.to_string()));
    let rel = relative(&real(&root)?, &real(project_path)?);
    let cwd = if !rel.is_empty() && !rel.starts_with("..") { dir.join(&rel) } else { dir.clone() };
    std::fs::create_dir_all(&cwd).map_err(|e| TurnError::new(500, e.to_string()))?;
    Ok(Worktree { path: dir_text, cwd: cwd.to_string_lossy().into_owned(), branch, base, base_commit, repo_root, git_dir })
}

/// Removes the worktree folder; the branch is always kept. Without `force`, git refuses uncommitted changes.
pub fn remove_worktree(worktree: &Worktree, force: bool) -> Result<(), TurnError> {
    let root = PathBuf::from(&worktree.repo_root);
    if !Path::new(&worktree.path).is_dir() {
        git(&root, &["worktree", "prune"], GIT_MS);
        return Ok(());
    }
    let mut args = vec!["worktree", "remove"];
    if force {
        args.push("--force");
    }
    args.push(&worktree.path);
    let result = git(&root, &args, SLOW_GIT_MS);
    if !result.ok {
        return Err(TurnError::new(409, format!("Could not remove the worktree: {}", git_error(&result))));
    }
    Ok(())
}
