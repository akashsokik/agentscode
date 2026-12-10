//! review_sandbox in Rust (ACH-407, R9b-3): server/reviewSandbox.ts's executor. The submitted commit is
//! trial-merged onto local main in a detached worktree under a fresh folder; the merged tree's own
//! checks run there, each through its scripts/heavy.mjs; optional mutations show whether the tests catch
//! a change. The worktree is removed whatever happens; the logs stay. The shared checkout is only read:
//! no checkout, merge or branch there.
//!
//! As TypeScript runs it, every command (git included) runs without a shell in a process group of its
//! own, its stdout and stderr together in the order they came, and the group is killed past its timeout.
//! Two deliberate differences, both on the side of leaving less behind:
//! - git runs without GIT_DIR and its kin from this process's environment (merge_issue's Git does the
//!   same, ACH-406): an inherited GIT_DIR would point every command at another repository;
//! - once a command's own process exits, whatever it left running in its group is killed and its
//!   output read to the end (ACH-395's rule for the merge checks); TypeScript waited for the output to
//!   close, so a leftover holding it turned a finished check into a timeout 45 minutes later.
//!
//! The process family's keyed routes start it in the background and say how it stands
//! (families/process.rs, the run id TypeScript made for the run, merge_issue::jobs).

use crate::merge_issue::jobs::Jobs;
use podcode_core::js;
use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};
use tokio::io::AsyncReadExt;

#[cfg(test)]
mod tests;

/// review_sandbox runs (ACH-407), by the run id TypeScript made for each.
pub static RUNS: Jobs = Jobs::new("done");

const GIT_TIMEOUT_MS: u64 = 120_000;
/// Once a command exits and its group is killed, how long its output is still read: what holds it after
/// that is outside the group (it left it, or inherited the pipe from a spawn on another thread).
pub const DRAIN: Duration = Duration::from_secs(2);
pub const CHECK_TIMEOUT_MS: u64 = 45 * 60_000;
/// Who the trial merge commit is by: never the user's own identity.
const MERGER: [&str; 4] = ["-c", "user.name=PodCode review sandbox", "-c", "user.email=review-sandbox@podcode.invalid"];

/// One check: a name, and the command run in the merged tree, without a shell.
#[derive(Clone, Debug)]
pub struct Check {
    pub name: String,
    pub command: Vec<String>,
    /// How long it may take, waiting for a heavy slot included (CHECK_TIMEOUT_MS by default).
    pub timeout_ms: Option<u64>,
}

/// A mutation: a command that changes the merged tree, then the test command that should now fail.
#[derive(Clone, Debug)]
pub struct Mutation {
    pub name: String,
    pub apply: Vec<String>,
    /// The suite check's command by default.
    pub test: Option<Vec<String>>,
}

/// SandboxOptions.
#[derive(Clone, Debug, Default)]
pub struct Options {
    pub repo: PathBuf,
    pub sha: String,
    /// Local main by default.
    pub base: Option<String>,
    /// None: the repo's own node_modules; Some(None): none linked.
    pub node_modules: Option<Option<PathBuf>>,
    /// default_checks() when None.
    pub checks: Option<Vec<Check>>,
    pub mutations: Vec<Mutation>,
    /// The system temp folder by default.
    pub tmp_root: Option<PathBuf>,
    /// Added to the checks' environment.
    pub env: Vec<(String, String)>,
}

fn strings(parts: &[&str]) -> Vec<String> {
    parts.iter().map(|s| s.to_string()).collect()
}

/// DEFAULT_CHECKS: the checks a reviewer runs (ACH-165 slots, ACH-200 guard), with the tree's own scripts.
pub fn default_checks() -> Vec<Check> {
    vec![
        Check { name: "typecheck".into(), command: strings(&["node", "scripts/heavy.mjs", "suite", "--", "npm", "run", "-s", "typecheck:now", "--"]), timeout_ms: None },
        Check { name: "suite".into(), command: strings(&["node", "scripts/heavy.mjs", "suite", "--", "npm", "run", "-s", "test:now", "--"]), timeout_ms: None },
        Check {
            name: "bundle-guard".into(),
            command: strings(&[
                "node", "scripts/heavy.mjs", "build", "--", "sh", "-c",
                "node scripts/bundle-guard.mjs pre && npx vite build --outDir out/sandbox-dist --emptyOutDir --logLevel warn && node scripts/bundle-guard.mjs post out/sandbox-dist",
            ]),
            timeout_ms: None,
        },
    ]
}

/// `testCounts(log)`: node's test summary ("ℹ tests 12" or "# tests 12", the last of each), or None.
pub fn test_counts(log: &str) -> Option<Value> {
    let read = |key: &str| -> Option<u64> {
        let pattern = regex::Regex::new(&format!(r"(?m)^(?:ℹ|#) {key} (\d+)\s*$")).expect("a fixed pattern");
        pattern.captures_iter(log).last().and_then(|c| c[1].parse::<u64>().ok())
    };
    let tests = read("tests")?;
    Some(json!({ "tests": tests, "pass": read("pass").unwrap_or(0), "fail": read("fail").unwrap_or(0), "skipped": read("skipped").unwrap_or(0) }))
}

/// What a command gave: its exit code (None when it did not finish), its output, and why not.
pub struct Run {
    pub code: Option<i32>,
    pub out: String,
    pub timed_out: bool,
    pub error: Option<String>,
}

fn spawn_error(program: &str, err: &std::io::Error) -> String {
    match err.kind() {
        // As Node says it: the command, then the code.
        std::io::ErrorKind::NotFound => format!("spawn {program} ENOENT"),
        std::io::ErrorKind::PermissionDenied => format!("spawn {program} EACCES"),
        _ => err.to_string(),
    }
}

enum Event {
    Out(usize),
    Err(usize),
    OutEnd,
    ErrEnd,
    Exited(Option<i32>),
    Timeout,
}

/// `run(cwd, command, {timeoutMs, env, log})`: never through a shell, in a group of its own, killed with
/// its group past the timeout; the log (when given) is its output and, after, what went wrong.
pub async fn run(cwd: &Path, command: &[String], timeout_ms: u64, env: &[(String, String)], log: Option<&Path>) -> Run {
    let finish = |r: Run| {
        if let Some(log) = log {
            let _ = std::fs::write(log, format!("{}{}", r.out, r.error.as_ref().map(|e| format!("\n[sandbox] {e}\n")).unwrap_or_default()));
        }
        r
    };
    let Some((program, args)) = command.split_first() else {
        return finish(Run { code: None, out: String::new(), timed_out: false, error: Some("The command is empty.".into()) });
    };
    use process_wrap::tokio::*;
    let mut wrapped = CommandWrap::with_new(program, |c| {
        c.args(args).current_dir(cwd).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).env_clear();
        c.envs(env.iter().map(|(k, v)| (k.as_str(), v.as_str())));
    });
    #[cfg(unix)]
    wrapped.wrap(ProcessSession);
    #[cfg(windows)]
    wrapped.wrap(JobObject);
    wrapped.wrap(KillOnDrop);
    let mut child = match wrapped.spawn() {
        Ok(child) => child,
        Err(err) => {
            // Node reports a folder that is not there as the command not found.
            return finish(Run { code: None, out: String::new(), timed_out: false, error: Some(spawn_error(program, &err)) });
        }
    };
    let mut stdout = child.stdout().take();
    let mut stderr = child.stderr().take();
    let (mut out_open, mut err_open) = (stdout.is_some(), stderr.is_some());
    let mut output: Vec<u8> = Vec::new();
    let (mut out_buf, mut err_buf) = ([0u8; 16 * 1024], [0u8; 16 * 1024]);
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    let mut timed_out = false;
    let mut exit: Option<Option<i32>> = None;
    // Once the command is gone or killed: the end of reading what is left of its output.
    let mut drained_by: Option<Instant> = None;
    while out_open || err_open || exit.is_none() {
        let stop = drained_by.unwrap_or(deadline);
        let event = tokio::select! {
            read = async { stdout.as_mut().unwrap().read(&mut out_buf).await }, if out_open => match read {
                Ok(n) if n > 0 => Event::Out(n),
                _ => Event::OutEnd,
            },
            read = async { stderr.as_mut().unwrap().read(&mut err_buf).await }, if err_open => match read {
                Ok(n) if n > 0 => Event::Err(n),
                _ => Event::ErrEnd,
            },
            status = child.wait(), if exit.is_none() => Event::Exited(status.ok().and_then(|s| s.code())),
            _ = tokio::time::sleep_until(stop.into()) => Event::Timeout,
        };
        match event {
            Event::Out(n) => output.extend_from_slice(&out_buf[..n]),
            Event::Err(n) => output.extend_from_slice(&err_buf[..n]),
            Event::OutEnd => out_open = false,
            Event::ErrEnd => err_open = false,
            Event::Exited(code) => {
                exit = Some(code);
                // Whatever it left running in its group goes now, which closes the output it held.
                crate::procgroup::kill_group(child.as_mut());
                drained_by.get_or_insert(Instant::now() + DRAIN);
            }
            Event::Timeout if drained_by.is_some() => {
                // The drain is over: what still holds the output is outside the group. Stop reading;
                // the command's exit stands (none, if even a KILL did not end it).
                (out_open, err_open) = (false, false);
                exit.get_or_insert(None);
            }
            Event::Timeout => {
                // Past its time: the whole group is killed, and what it wrote is read for the drain.
                timed_out = true;
                crate::procgroup::kill_group(child.as_mut());
                drained_by = Some(Instant::now() + DRAIN);
            }
        }
    }
    // Nothing of the group outlives the run.
    crate::procgroup::kill_group(child.as_mut());
    let out = String::from_utf8_lossy(&output).into_owned();
    if timed_out {
        let error = format!("Timed out after {} s.", js::number_string((timeout_ms as f64 / 1000.0 + 0.5).floor()));
        return finish(Run { code: None, out, timed_out, error: Some(error) });
    }
    finish(Run { code: exit.flatten(), out, timed_out, error: None })
}

/// Git as the sandbox runs it: this environment without GIT_DIR and its kin, prompts off.
async fn git(base_env: &[(String, String)], cwd: &Path, args: &[&str], log: Option<&Path>) -> Run {
    let mut env: Vec<(String, String)> = base_env.iter().filter(|(k, _)| !crate::run_check::GIT_REPO_ENV.contains(&k.as_str()) && k != "GIT_TERMINAL_PROMPT").cloned().collect();
    env.push(("GIT_TERMINAL_PROMPT".into(), "0".into()));
    let command: Vec<String> = std::iter::once("git").chain(args.iter().copied()).map(String::from).collect();
    run(cwd, &command, GIT_TIMEOUT_MS, &env, log).await
}

/// `checkEnv(extra)`: this environment and `extra`, without a pending desktop build's variables, and as
/// a run of its own (no NODE_TEST_CONTEXT, which would send the merged tree's summary to the caller's runner).
fn check_env(base_env: &[(String, String)], extra: &[(String, String)]) -> Vec<(String, String)> {
    let mut env: Vec<(String, String)> = Vec::new();
    for (k, v) in base_env.iter().chain(extra) {
        env.retain(|(have, _)| have != k);
        env.push((k.clone(), v.clone()));
    }
    env.retain(|(k, _)| !matches!(k.as_str(), "PODCODE_NEW_BUILD" | "PODCODE_PREV" | "NODE_TEST_CONTEXT"));
    env
}

/// `/^[0-9a-f]{7,40}$/i`.
fn is_sha(text: &str) -> bool {
    (7..=40).contains(&text.len()) && text.bytes().all(|b| b.is_ascii_hexdigit())
}

/// `/^[A-Za-z0-9._][A-Za-z0-9._/-]*$/`.
fn is_base(text: &str) -> bool {
    let ok = |b: u8| b.is_ascii_alphanumeric() || b == b'.' || b == b'_';
    let mut bytes = text.bytes();
    bytes.next().is_some_and(ok) && bytes.all(|b| ok(b) || b == b'/' || b == b'-')
}

/// `safeName(name)`.
fn safe_name(name: &str) -> String {
    let pattern = regex::Regex::new(r"[^a-zA-Z0-9._-]+").expect("a fixed pattern");
    let replaced = pattern.replace_all(name, "-");
    let units: Vec<u16> = replaced.encode_utf16().take(60).collect();
    let cut = String::from_utf16_lossy(&units);
    if cut.is_empty() { "check".into() } else { cut }
}

/// `fs.mkdtempSync(prefix)`: six random letters and digits after it, made only if new.
fn mkdtemp(root: &Path, prefix: &str) -> std::io::Result<PathBuf> {
    const CHARS: &[u8] = b"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    for _ in 0..100 {
        let mut bytes = [0u8; 6];
        getrandom::fill(&mut bytes).map_err(|e| std::io::Error::other(e.to_string()))?;
        let suffix: String = bytes.iter().map(|b| CHARS[*b as usize % CHARS.len()] as char).collect();
        let dir = root.join(format!("{prefix}{suffix}"));
        match std::fs::create_dir(&dir) {
            Ok(()) => return Ok(dir),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        }
    }
    Err(std::io::Error::other("no free temporary folder name"))
}

fn is_link(file: &Path) -> bool {
    std::fs::symlink_metadata(file).is_ok_and(|m| m.file_type().is_symlink())
}

fn trimmed(text: &str) -> String {
    js::trim(text).to_string()
}

fn path_text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

/// The SandboxResult being built, its keys in TypeScript's order.
struct Result_ {
    sha: String,
    base: String,
    base_sha: String,
    merged: bool,
    conflicts: Vec<String>,
    tree: Option<String>,
    checks: Vec<Value>,
    mutations: Vec<Value>,
    ok: bool,
    logs: String,
    error: Option<String>,
}

impl Result_ {
    fn json(&self) -> Value {
        let mut map = Map::new();
        map.insert("sha".into(), json!(self.sha));
        map.insert("base".into(), json!(self.base));
        map.insert("baseSha".into(), json!(self.base_sha));
        map.insert("merged".into(), json!(self.merged));
        map.insert("conflicts".into(), json!(self.conflicts));
        map.insert("tree".into(), json!(self.tree));
        map.insert("checks".into(), Value::Array(self.checks.clone()));
        map.insert("mutations".into(), Value::Array(self.mutations.clone()));
        map.insert("ok".into(), json!(self.ok));
        map.insert("logs".into(), json!(self.logs));
        if let Some(error) = &self.error {
            map.insert("error".into(), json!(error));
        }
        Value::Object(map)
    }
}

/// `path.resolve(p)` for the repository: absolute as given, else from the current folder.
/// The folder itself, links resolved once (ACH-433, as merge_issue's): every git call reads the same
/// repository, and a link pointed elsewhere mid-run moves nothing. A folder that is not there stays as named.
fn resolve(repo: &Path) -> PathBuf {
    let named = if repo.is_absolute() { repo.to_path_buf() } else { std::env::current_dir().map(|d| d.join(repo)).unwrap_or_else(|_| repo.to_path_buf()) };
    std::fs::canonicalize(&named).unwrap_or(named)
}

/// `reviewSandbox(options)`: the SandboxResult, or the refusal TypeScript throws (a SHA or base that is
/// not one, or no fresh folder), word for word. A failed merge or check is in the result.
pub async fn review_sandbox(options: &Options, base_env: &[(String, String)]) -> Result<Value, String> {
    let repo = resolve(&options.repo);
    let base = options.base.clone().unwrap_or_else(|| "main".into());
    // Checked before any git call (ACH-213): neither may read as a git option ("-…").
    if !is_sha(&options.sha) {
        return Err("The submitted SHA must be 7 to 40 hex characters.".into());
    }
    if !is_base(&base) {
        return Err(format!("Not a branch or commit to merge onto: {base}"));
    }
    let root = options.tmp_root.clone().unwrap_or_else(std::env::temp_dir);
    let dir = mkdtemp(&root, "review-sandbox-").map_err(|e| format!("{e}, mkdtemp '{}'", root.join("review-sandbox-XXXXXX").display()))?;
    let logs = dir.join("logs");
    std::fs::create_dir(&logs).map_err(|e| format!("{e}, mkdir '{}'", logs.display()))?;
    let tree = dir.join("merged");
    let mut result = Result_ { sha: options.sha.clone(), base: base.clone(), base_sha: String::new(), merged: false, conflicts: vec![], tree: None, checks: vec![], mutations: vec![], ok: false, logs: path_text(&logs), error: None };
    let mut added = false;
    steps(options, base_env, &repo, &base, &tree, &logs, &mut result, &mut added).await;
    // Whatever happened: the worktree goes, and git forgets it; the logs stay.
    if added {
        git(base_env, &repo, &["worktree", "remove", "--force", &path_text(&tree)], None).await;
    }
    let _ = std::fs::remove_dir_all(&tree);
    git(base_env, &repo, &["worktree", "prune"], None).await;
    Ok(result.json())
}

#[allow(clippy::too_many_arguments)]
async fn steps(options: &Options, base_env: &[(String, String)], repo: &Path, base: &str, tree: &Path, logs: &Path, result: &mut Result_, added: &mut bool) {
    let sha = git(base_env, repo, &["rev-parse", "--verify", "--quiet", &format!("{}^{{commit}}", options.sha)], None).await;
    let base_sha = git(base_env, repo, &["rev-parse", "--verify", "--quiet", &format!("{base}^{{commit}}")], None).await;
    if sha.code != Some(0) {
        result.error = Some(format!("{} is not a commit in {}.", options.sha, repo.display()));
        return;
    }
    if base_sha.code != Some(0) {
        result.error = Some(format!("{base} is not a commit in {}.", repo.display()));
        return;
    }
    result.sha = trimmed(&sha.out);
    result.base_sha = trimmed(&base_sha.out);
    // A detached worktree: no branch is made or moved, and the shared checkout's files are not touched.
    let tree_text = path_text(tree);
    let add = git(base_env, repo, &["worktree", "add", "--detach", &tree_text, &result.base_sha], Some(&logs.join("worktree.log"))).await;
    if add.code != Some(0) {
        let why = if trimmed(&add.out).is_empty() { add.error.clone().unwrap_or_else(|| "undefined".into()) } else { trimmed(&add.out) };
        result.error = Some(format!("Could not add the sandbox worktree: {why}"));
        return;
    }
    *added = true;
    let mut merge_args: Vec<&str> = MERGER.to_vec();
    merge_args.extend(["merge", "--no-ff", "--no-edit", result.sha.as_str()]);
    let merge = git(base_env, tree, &merge_args, Some(&logs.join("merge.log"))).await;
    if merge.code != Some(0) {
        let unmerged = git(base_env, tree, &["diff", "--name-only", "--diff-filter=U"], None).await;
        result.conflicts = unmerged.out.split('\n').map(trimmed).filter(|s| !s.is_empty()).collect();
        git(base_env, tree, &["merge", "--abort"], None).await;
        if result.conflicts.is_empty() {
            let why = if trimmed(&merge.out).is_empty() { merge.error.clone().unwrap_or_else(|| "undefined".into()) } else { trimmed(&merge.out) };
            result.error = Some(format!("The merge failed: {why}"));
        }
        return;
    }
    result.merged = true;
    let merged_tree = trimmed(&git(base_env, tree, &["rev-parse", "HEAD^{tree}"], None).await.out);
    result.tree = (!merged_tree.is_empty()).then_some(merged_tree);
    // Deps: the repo's own node_modules, linked only when the tree has none (ACH-N160, ALL-N36: a second
    // link into an existing one makes the self-link that broke the 0.4.2 builds).
    let modules = match &options.node_modules {
        None => Some(repo.join("node_modules")),
        Some(given) => given.clone(),
    };
    let here = tree.join("node_modules");
    if let Some(modules) = modules.filter(|m| m.exists()) {
        if !here.exists() && !is_link(&here) {
            if let Err(e) = crate::merge_issue::link_dir(&modules, &here) {
                result.ok = false;
                result.error = Some(format!("{e}, symlink '{}' -> '{}'", modules.display(), here.display()));
                return;
            }
        }
    }
    let env = check_env(base_env, &options.env);
    let checks = options.checks.clone().unwrap_or_else(default_checks);
    for check in &checks {
        let log = logs.join(format!("{}.log", safe_name(&check.name)));
        let started = Instant::now();
        let r = run(tree, &check.command, check.timeout_ms.unwrap_or(CHECK_TIMEOUT_MS), &env, Some(&log)).await;
        let mut entry = Map::new();
        entry.insert("name".into(), json!(check.name));
        entry.insert("command".into(), json!(check.command));
        entry.insert("exitCode".into(), json!(r.code));
        entry.insert("timedOut".into(), json!(r.timed_out));
        entry.insert("ms".into(), json!(started.elapsed().as_millis() as u64));
        entry.insert("log".into(), json!(path_text(&log)));
        if let Some(counts) = test_counts(&r.out) {
            entry.insert("counts".into(), counts);
        }
        if let Some(error) = r.error {
            entry.insert("error".into(), json!(error));
        }
        result.checks.push(Value::Object(entry));
    }
    let suite = checks.iter().find(|c| c.name == "suite").map(|c| c.command.clone());
    for mutation in &options.mutations {
        let log = logs.join(format!("mutation-{}.log", safe_name(&mutation.name)));
        let test = mutation.test.clone().or_else(|| suite.clone());
        run(tree, &mutation.apply, GIT_TIMEOUT_MS, &env, None).await;
        let applied = !trimmed(&git(base_env, tree, &["status", "--porcelain", "--untracked-files=no"], None).await.out).is_empty();
        let code = match (&test, applied) {
            (Some(test), true) => run(tree, test, CHECK_TIMEOUT_MS, &env, Some(&log)).await.code,
            _ => None,
        };
        if !applied {
            let _ = std::fs::write(&log, "The mutation changed no tracked file.\n");
        }
        result.mutations.push(json!({ "name": mutation.name, "applied": applied, "caught": applied && code.is_some_and(|c| c != 0), "exitCode": code, "log": path_text(&log) }));
        // Back to the merged tree for the next one.
        git(base_env, tree, &["reset", "--hard", "--quiet", "HEAD"], None).await;
    }
    result.ok = result.checks.iter().all(|c| c["exitCode"] == json!(0));
}
