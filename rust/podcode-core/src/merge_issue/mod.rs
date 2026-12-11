//! merge_issue in Rust (ACH-406, R9b-2): server/mergeIssue.ts's executor. It takes the shared merge
//! lock (`<common git dir>/podcode-merge.lock`, the same file TypeScript takes, so either side's merge
//! stops the other's), checks the shared checkout and the reviewed SHA, merges in a pinned worktree,
//! runs the checks there, and fast-forwards main only after they pass. Every git command carries the
//! lock's token (PODCODE_MERGE_LOCK_TOKEN), which the merge-lock hook lets through.
//!
//! Git runs through a Runner and the checks through a Checker, both given: the route gives the real
//! ones, the replay of TypeScript's own runs (testdata/merge_issue) gives recording ones.

pub mod check;
pub mod jobs;

use podcode_core::js;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

/// How long a check may run once it has a heavy-job slot.
pub const CHECK_TIMEOUT_MS: u64 = 15 * 60_000;
const GIT_TIMEOUT_MS: u64 = 60_000;
pub const LOCK_FILE: &str = "podcode-merge.lock";
pub const LOCKED: &str = "Another PodCode merge is holding the repository lock.";
/// The checks a merged manifest may add, in mergeIssue.ts's order (OPTIONAL_CHECKS, ACH-423).
pub const OPTIONAL_CHECKS: [&str; 3] = ["test:contract", "test:rust", "lint:rust"];

/// What a git command gave: execFile's exit code (1 for a timeout or a failure to start).
#[derive(Clone, Debug, Default)]
pub struct Out {
    pub code: i64,
    pub stdout: String,
    pub stderr: String,
}

#[allow(async_fn_in_trait)]
pub trait Runner {
    async fn run(&self, command: &str, args: &[String], cwd: &Path, timeout_ms: u64, extra: &[(String, String)]) -> Out;
}

#[allow(async_fn_in_trait)]
pub trait Checker {
    /// One check (`typecheck`, `test`, `test:contract`, `test:rust`, `lint:rust`) in the pinned worktree: its MergeCheck.
    async fn check(&self, name: &str, cwd: &Path, timeout_ms: u64) -> Value;
}

/// MergeIssueOptions.
#[derive(Clone, Debug)]
pub struct Options {
    pub repo: PathBuf,
    pub branch: String,
    pub sha: String,
    pub issue_key: Option<String>,
    pub temp_root: Option<PathBuf>,
    pub lock_dir: Option<PathBuf>,
}

/// Git as mergeIssue.ts's exec runs it: this environment without GIT_DIR and its kin, prompts off.
pub struct Git {
    pub base_env: Vec<(String, String)>,
}

impl Runner for Git {
    async fn run(&self, command: &str, args: &[String], cwd: &Path, timeout_ms: u64, extra: &[(String, String)]) -> Out {
        let mut cmd = tokio::process::Command::new(command);
        cmd.args(args).current_dir(cwd).env_clear().kill_on_drop(true).stdin(std::process::Stdio::null());
        for (k, v) in &self.base_env {
            if !crate::run_check::GIT_REPO_ENV.contains(&k.as_str()) {
                cmd.env(k, v);
            }
        }
        cmd.env("GIT_TERMINAL_PROMPT", "0");
        for (k, v) in extra {
            cmd.env(k, v);
        }
        match tokio::time::timeout(std::time::Duration::from_millis(timeout_ms), cmd.output()).await {
            Ok(Ok(out)) => Out { code: out.status.code().map(i64::from).unwrap_or(1), stdout: String::from_utf8_lossy(&out.stdout).into_owned(), stderr: String::from_utf8_lossy(&out.stderr).into_owned() },
            // A timeout or a failure to start: execFile's error carries no numeric code then.
            _ => Out { code: 1, ..Default::default() },
        }
    }
}

pub(crate) fn uuid() -> String {
    let mut b = [0u8; 16];
    let _ = getrandom::fill(&mut b);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h: String = b.iter().map(|x| format!("{x:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &h[0..8], &h[8..12], &h[12..16], &h[16..20], &h[20..32])
}

fn is_full_sha(text: &str) -> bool {
    text.len() == 40 && text.bytes().all(|b| b.is_ascii_hexdigit())
}

/// `/^[A-Z][A-Z0-9]{1,5}-\d{1,6}$/`.
fn is_issue_key(text: &str) -> bool {
    let Some((code, number)) = text.split_once('-') else { return false };
    let mut chars = code.chars();
    chars.next().is_some_and(|c| c.is_ascii_uppercase())
        && (1..=5).contains(&chars.clone().count())
        && chars.all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
        && (1..=6).contains(&number.len())
        && number.bytes().all(|b| b.is_ascii_digit())
}

/// Node's message for a file operation that failed, as fs.*Sync throws it.
fn fs_error(err: &std::io::Error, syscall: &str, file: &Path) -> String {
    match err.kind() {
        std::io::ErrorKind::NotFound => format!("ENOENT: no such file or directory, {syscall} '{}'", file.display()),
        _ => format!("{err}, {syscall} '{}'", file.display()),
    }
}

/// `path.resolve(from, to)` for these paths: `to` when absolute, else joined, `.` and `..` folded.
fn resolve(from: &Path, to: &str) -> PathBuf {
    let joined = from.join(to);
    let mut out = PathBuf::new();
    for part in joined.components() {
        match part {
            std::path::Component::ParentDir => {
                out.pop();
            }
            std::path::Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// The repository's common git folder: `.git` itself, or what a linked worktree's `.git` file names.
pub fn common_dir(repo: &Path) -> Result<PathBuf, String> {
    let dot_git = repo.join(".git");
    let meta = std::fs::metadata(&dot_git).map_err(|e| fs_error(&e, "stat", &dot_git))?;
    if meta.is_dir() {
        return Ok(dot_git);
    }
    let text = std::fs::read_to_string(&dot_git).map_err(|e| fs_error(&e, "open", &dot_git))?;
    let line = text.lines().find_map(|l| l.strip_prefix("gitdir:")).map(|rest| rest.trim_start()).filter(|rest| !rest.is_empty());
    let Some(gitdir) = line else { return Err("Cannot resolve the repository common git directory.".into()) };
    let admin = resolve(repo, gitdir);
    let commondir = admin.join("commondir");
    let common = std::fs::read_to_string(&commondir).map_err(|e| fs_error(&e, "open", &commondir))?;
    Ok(resolve(&admin, js::trim(&common)))
}

/// The shared merge lock, held: `release` removes it only while it is still this token's.
pub struct Lock {
    file: PathBuf,
    pub token: String,
}

impl Lock {
    pub fn release(&self) {
        if std::fs::read_to_string(&self.file).is_ok_and(|text| text.starts_with(&format!("{}\n", self.token))) {
            let _ = std::fs::remove_file(&self.file);
        }
    }
}

/// The lock, whole before it exists (ACH-488). Its token and pid are written under a name of its
/// own, which is then hard-linked to the lock's name: a rival never reads it half written, so it
/// never takes a lock with no pid yet for a dead owner's and breaks it, and the git hook never lets
/// a checkout through it. The link fails when the lock is there, as `create_new` did. A filesystem
/// without hard links gets the lock written in place, as before.
fn create_lock(file: &Path, token: &str) -> std::io::Result<()> {
    let text = format!("{token}\n{}\n", std::process::id());
    let temp = file.with_file_name(format!(".{LOCK_FILE}.{token}"));
    write_new(&temp, &text)?;
    let linked = hard_link(&temp, file);
    let _ = std::fs::remove_file(&temp);
    match linked {
        Err(err) if err.kind() != std::io::ErrorKind::AlreadyExists => write_new(file, &text),
        linked => linked,
    }
}

/// Lock folders whose filesystem a test makes refuse hard links (ACH-497): the fallbacks' path.
#[cfg(test)]
pub(crate) static NO_HARD_LINKS: std::sync::Mutex<Vec<PathBuf>> = std::sync::Mutex::new(Vec::new());

/// `std::fs::hard_link`, which a test can make fail as a filesystem without hard links does.
fn hard_link(original: &Path, link: &Path) -> std::io::Result<()> {
    #[cfg(test)]
    if link.parent().is_some_and(|dir| NO_HARD_LINKS.lock().unwrap().iter().any(|d| d == dir)) {
        return Err(std::io::Error::from(std::io::ErrorKind::Unsupported));
    }
    std::fs::hard_link(original, link)
}

/// A new file (never an existing one), its owner's only, with `text` in it.
fn write_new(file: &Path, text: &str) -> std::io::Result<()> {
    use std::io::Write;
    let mut open = std::fs::OpenOptions::new();
    open.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        open.mode(0o600);
    }
    open.open(file)?.write_all(text.as_bytes())
}

/// Whether the lock whose text is `text` has lost its owner: no pid, a pid below 1, or no such
/// process (ESRCH). An unreadable lock reads as empty: stale, as before.
fn stale_text(text: &str) -> bool {
    // Number(line): whitespace trimmed, empty is 0, anything else not a number is NaN.
    let line = text.split('\n').nth(1).map(js::trim);
    let pid = match line {
        None => f64::NAN,
        Some("") => 0.0,
        Some(n) => n.parse::<f64>().unwrap_or(f64::NAN),
    };
    if !(pid.is_finite() && pid.fract() == 0.0 && pid.abs() <= 9_007_199_254_740_991.0) || pid < 1.0 {
        return true;
    }
    #[cfg(unix)]
    {
        let Ok(pid) = i32::try_from(pid as i64) else { return true };
        // SAFETY: signal 0 checks that the process exists; nothing is sent.
        if unsafe { libc::kill(pid, 0) } == 0 {
            return false;
        }
        std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
    }
    #[cfg(not(unix))]
    {
        false
    }
}

/// Leftovers older than this are a crashed acquire's: its temporary lock, or a break it never
/// finished (ACH-493). A live acquire holds either for well under a second.
const LEFTOVER_MS: u64 = 5 * 60 * 1000;

/// A crashed acquire's leftovers (Low 2). Temporary locks (`.podcode-merge.lock.<token>`) are swept
/// once their mtime is older than [`LEFTOVER_MS`]: each is written fresh. A break marker is a hard
/// link to the stale lock, so its mtime is that lock's, often old (Rhea's B1 on b03fdab3): one is
/// swept only when it is no longer the lock's inode (its break finished or was abandoned), or, on
/// Unix, when its ctime (which link() sets to now) is older than LEFTOVER_MS. Elsewhere a marker
/// that still is the lock stays.
fn sweep_leftovers(lock_dir: &Path) {
    let Ok(entries) = std::fs::read_dir(lock_dir) else { return };
    let prefix = format!(".{LOCK_FILE}.");
    let breaking = format!(".{LOCK_FILE}.breaking.");
    let lock = std::fs::symlink_metadata(lock_dir.join(LOCK_FILE)).ok();
    let older = |age: Option<std::time::Duration>| age.is_some_and(|age| age.as_millis() as u64 > LEFTOVER_MS);
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.starts_with(&prefix) { continue; }
        let Ok(meta) = std::fs::symlink_metadata(entry.path()) else { continue };
        let leftover = if name.starts_with(&breaking) {
            !lock.as_ref().is_some_and(|lock| same_file(lock, &meta)) || older(changed_age(&meta))
        } else {
            older(meta.modified().ok().and_then(|t| t.elapsed().ok()))
        };
        if leftover { let _ = std::fs::remove_file(entry.path()); }
    }
}

/// Whether two files are one inode (on Unix; elsewhere, never known, so false).
fn same_file(a: &std::fs::Metadata, b: &std::fs::Metadata) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        a.dev() == b.dev() && a.ino() == b.ino()
    }
    #[cfg(not(unix))]
    {
        let _ = (a, b);
        true
    }
}

/// How long ago the inode last changed (its ctime: a link sets it), on Unix; None elsewhere.
fn changed_age(meta: &std::fs::Metadata) -> Option<std::time::Duration> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let changed = std::time::UNIX_EPOCH + std::time::Duration::new(u64::try_from(meta.ctime()).ok()?, u32::try_from(meta.ctime_nsec()).ok()?);
        changed.elapsed().ok()
    }
    #[cfg(not(unix))]
    {
        let _ = meta;
        None
    }
}

/// The break marker's name for a stale lock: its text's SHA-256, the first 16 bytes in hex, so a
/// lock of any content names one plain file, and TypeScript names the same (mergeIssue.ts).
fn marker_name(seen: &str) -> String {
    use sha2::Digest;
    let digest = sha2::Sha256::digest(seen.as_bytes());
    format!(".{LOCK_FILE}.breaking.{}", digest[..16].iter().map(|b| format!("{b:02x}")).collect::<String>())
}

/// Removes the stale lock judged from `seen` (its text), and only that one (ACH-493). Unlinking
/// whatever is at the lock's name let two rivals that both judged it stale both break it: the
/// second removed the first's new lock, and both merged. Here a breaker first hard-links the lock
/// to `.podcode-merge.lock.breaking.<hash of its text>`, which only one rival can create (a link
/// never replaces), and reads that link back: still the stale text, it is the one that may unlink the
/// lock, which nobody else can replace while it is there. Anything else (a rival's new lock, or
/// none) leaves the lock alone. True when the stale lock is gone.
fn break_stale(file: &Path, seen: &str) -> bool {
    let marker = file.with_file_name(marker_name(seen));
    match hard_link(file, &marker) {
        Ok(()) => {}
        // Another breaker's marker, or no lock any more: not this one's to break.
        Err(err) if matches!(err.kind(), std::io::ErrorKind::AlreadyExists | std::io::ErrorKind::NotFound) => return false,
        // No hard links here (Rhea's second finding): break it as before, unlink then create, as
        // create_lock writes in place there, rather than never break a dead owner's lock.
        Err(_) => return std::fs::remove_file(file).is_ok(),
    }
    let ours = std::fs::read_to_string(&marker).is_ok_and(|text| text == seen);
    let removed = ours && std::fs::remove_file(file).is_ok();
    let _ = std::fs::remove_file(&marker);
    removed
}

/// Tests: a rival's acquire, run on that lock folder between the stale check and the break.
#[cfg(test)]
pub(crate) type Rival = (PathBuf, Box<dyn FnOnce() + Send>);
#[cfg(test)]
pub(crate) static AFTER_STALE: std::sync::Mutex<Option<Rival>> = std::sync::Mutex::new(None);

/// `acquire(lockDir)`.
pub fn acquire(lock_dir: &Path) -> Result<Lock, String> {
    std::fs::create_dir_all(lock_dir).map_err(|e| fs_error(&e, "mkdir", lock_dir))?;
    sweep_leftovers(lock_dir);
    let file = lock_dir.join(LOCK_FILE);
    let token = uuid();
    if create_lock(&file, &token).is_err() {
        // The text judged stale: what is broken must be that lock, not one a rival made since.
        let seen = std::fs::read_to_string(&file).unwrap_or_default();
        if !stale_text(&seen) {
            return Err(LOCKED.into());
        }
        #[cfg(test)]
        {
            let hook = AFTER_STALE.lock().unwrap().take_if(|(dir, _)| dir == lock_dir);
            if let Some((_, rival)) = hook { rival(); }
        }
        if !break_stale(&file, &seen) || create_lock(&file, &token).is_err() {
            return Err(LOCKED.into());
        }
    }
    Ok(Lock { file, token })
}

/// `mergeIssue(options)`: the MergeIssueResult, or the refusal TypeScript throws, word for word.
pub async fn merge_issue(options: &Options, runner: &impl Runner, checker: &impl Checker) -> Result<Value, String> {
    let repo = std::fs::canonicalize(&options.repo).map_err(|e| fs_error(&e, "realpath", &options.repo))?;
    let common = common_dir(&repo)?;
    let lock = acquire(options.lock_dir.as_deref().unwrap_or(&common))?;
    let worktree = options.temp_root.clone().unwrap_or_else(std::env::temp_dir).join(format!("podcode-merge-{}", uuid()));
    let added = std::sync::atomic::AtomicBool::new(false);
    let result = steps(options, runner, checker, &repo, &common, &lock, &worktree, &added).await;
    if added.load(std::sync::atomic::Ordering::SeqCst) {
        git(runner, &repo, &lock, &["worktree", "remove", "--force", &worktree.to_string_lossy()]).await;
    }
    lock.release();
    result
}

/// `command(run, cwd, token, ...args)`: git, with the lock's token.
async fn git(runner: &impl Runner, cwd: &Path, lock: &Lock, args: &[&str]) -> Out {
    let args: Vec<String> = args.iter().map(|a| a.to_string()).collect();
    runner.run("git", &args, cwd, GIT_TIMEOUT_MS, &[("PODCODE_MERGE_LOCK_TOKEN".into(), lock.token.clone())]).await
}

#[allow(clippy::too_many_arguments)]
async fn steps(options: &Options, runner: &impl Runner, checker: &impl Checker, repo: &Path, common: &Path, lock: &Lock, worktree: &Path, added: &std::sync::atomic::AtomicBool) -> Result<Value, String> {
    if !is_full_sha(&options.sha) {
        return Err("The reviewed SHA must be a full 40-character commit id.".into());
    }
    if options.issue_key.as_deref().is_some_and(|k| !is_issue_key(k)) {
        return Err("The issue key must look like ACH-213.".into());
    }
    let branch = js::trim(&options.branch);
    let branch = branch.strip_prefix("refs/heads/").unwrap_or(branch).to_string();
    if git(runner, repo, lock, &["check-ref-format", "--branch", &branch]).await.code != 0 {
        return Err("Invalid branch name.".into());
    }
    let current = git(runner, repo, lock, &["symbolic-ref", "--quiet", "--short", "HEAD"]).await;
    if current.code != 0 || js::trim(&current.stdout) != "main" {
        return Err("The shared checkout must be on main.".into());
    }
    if common.join("MERGE_HEAD").exists() {
        return Err("A merge is already in progress in the shared checkout.".into());
    }
    let status = git(runner, repo, lock, &["status", "--porcelain"]).await;
    if status.code != 0 || !js::trim(&status.stdout).is_empty() {
        return Err("The shared checkout must be clean.".into());
    }
    let base = git(runner, repo, lock, &["rev-parse", "--verify", "HEAD^{commit}"]).await;
    let base_sha = js::trim(&base.stdout).to_string();
    if base.code != 0 || !is_full_sha(&base_sha) {
        return Err("Could not resolve the current main commit.".into());
    }
    let tip = git(runner, repo, lock, &["rev-parse", "--verify", &format!("refs/heads/{branch}^{{commit}}")]).await;
    if tip.code != 0 || js::trim(&tip.stdout).to_lowercase() != options.sha.to_lowercase() {
        return Err(format!("{branch} no longer points at the reviewed SHA."));
    }
    // Already in main (merged before a restart, or by hand): nothing to merge, so no checks run (ACH-419).
    // An outcome, not a refusal (ACH-433): main already has it.
    if git(runner, repo, lock, &["merge-base", "--is-ancestor", &options.sha, &base_sha]).await.code == 0 {
        return Ok(json!({ "mergeSha": base_sha, "treeSha": "", "checks": [], "logs": [], "alreadyMerged": true }));
    }
    let preview = git(runner, repo, lock, &["merge-tree", "--write-tree", &base_sha, &options.sha]).await;
    // Exit 1 is a conflict: git names each in its messages ("CONFLICT (content): Merge conflict in a.txt").
    if preview.code == 1 {
        let mut conflicts: Vec<String> = Vec::new();
        for line in preview.stdout.split('\n').filter(|l| l.starts_with("CONFLICT")) {
            let line = js::trim(line).to_string();
            if !conflicts.contains(&line) {
                conflicts.push(line);
            }
        }
        let listed = if conflicts.is_empty() {
            String::new()
        } else {
            let more = if conflicts.len() > 5 { format!("; and {} more", conflicts.len() - 5) } else { String::new() };
            format!(": {}{more}", conflicts.iter().take(5).cloned().collect::<Vec<_>>().join("; "))
        };
        return Err(format!("{branch} conflicts with main{listed}. Merge main into it and resubmit."));
    }
    if preview.code != 0 {
        let why = js::trim(&preview.stderr);
        return Err(format!("Merge conflict preview failed: {}", if why.is_empty() { format!("git merge-tree exited with code {}", preview.code) } else { why.to_string() }));
    }
    let expected_tree = js::trim(&preview.stdout).split_whitespace().next().unwrap_or_default().to_string();
    let worktree_text = worktree.to_string_lossy().into_owned();
    let add = git(runner, repo, lock, &["-c", "core.hooksPath=/dev/null", "worktree", "add", "--detach", &worktree_text, &base_sha]).await;
    if add.code != 0 {
        return Err(format!("Could not create the pinned verification worktree: {}", js::trim(&add.stderr)));
    }
    added.store(true, std::sync::atomic::Ordering::SeqCst);
    let dependencies = worktree.join("node_modules");
    let shared = repo.join("node_modules");
    if !dependencies.exists() && shared.exists() {
        let read = |file: PathBuf| std::fs::read(&file).map_err(|e| fs_error(&e, "open", &file));
        if read(repo.join("package-lock.json"))? == read(worktree.join("package-lock.json"))? {
            link_dir(&shared, &dependencies).map_err(|e| fs_error(&e, "symlink", &dependencies))?;
        }
    }
    let message = format!("Merge {branch}{}: reviewed {}", options.issue_key.as_deref().filter(|k| !k.is_empty()).map(|k| format!(" ({k})")).unwrap_or_default(), options.sha);
    let merge = git(runner, worktree, lock, &["-c", "core.hooksPath=/dev/null", "merge", "--no-ff", "-m", &message, &options.sha]).await;
    if merge.code != 0 {
        return Err(format!("Verified merge failed: {}", js::trim(&merge.stderr)));
    }
    let tree = git(runner, worktree, lock, &["rev-parse", "HEAD^{tree}"]).await;
    let tree_sha = js::trim(&tree.stdout).to_string();
    if tree.code != 0 || tree_sha != expected_tree {
        return Err("The merged worktree tree does not match merge-tree preview.".into());
    }
    let merge_sha = js::trim(&git(runner, worktree, lock, &["rev-parse", "HEAD"]).await.stdout).to_string();
    let mut names = vec!["typecheck", "test"];
    // Other projects need not have PodCode's contract suite or a Rust workspace; the merged manifest
    // says (ACH-293), so a branch whose Rust no longer builds against a newer main never merges (ACH-423).
    let manifest = worktree.join("package.json");
    if manifest.exists() {
        let text = std::fs::read_to_string(&manifest).map_err(|e| fs_error(&e, "open", &manifest))?;
        let parsed: Value = serde_json::from_str(&text).map_err(|e| format!("{e} in JSON"))?;
        for name in OPTIONAL_CHECKS {
            if parsed.get("scripts").and_then(|s| s.get(name)).is_some_and(Value::is_string) {
                names.push(name);
            }
        }
    }
    let (mut checks, mut logs) = (Vec::new(), Vec::new());
    for name in names {
        let result = checker.check(name, worktree, CHECK_TIMEOUT_MS).await;
        let log = result.get("log").cloned().unwrap_or(Value::Null);
        checks.push(result.clone());
        logs.push(log.clone());
        let code = result.get("exitCode").and_then(Value::as_f64).unwrap_or(f64::NAN);
        if code != 0.0 {
            let failure = result.get("failure").and_then(Value::as_str).map(String::from).unwrap_or_else(|| format!("{name} failed in the pinned merge worktree (exit code {}).", js::number_string(code)));
            return Err(format!("{failure} Log: {}", js::js_string(&log)));
        }
    }
    let unchanged = git(runner, repo, lock, &["rev-parse", "HEAD"]).await;
    if unchanged.code != 0 || js::trim(&unchanged.stdout) != base_sha {
        return Err("main moved while verifying; refusing to publish the tested merge.".into());
    }
    let ff = git(runner, repo, lock, &["-c", "core.hooksPath=/dev/null", "merge", "--ff-only", &merge_sha]).await;
    if ff.code != 0 {
        return Err(format!("Could not fast-forward main to verified merge: {}", js::trim(&ff.stderr)));
    }
    Ok(json!({ "mergeSha": merge_sha, "treeSha": tree_sha, "checks": checks, "logs": logs }))
}

/// `fs.symlinkSync(target, link, 'dir')`.
pub(crate) fn link_dir(target: &Path, link: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target, link)
    }
    #[cfg(windows)]
    {
        std::os::windows::fs::symlink_dir(target, link)
    }
}

#[cfg(test)]
mod tests;
