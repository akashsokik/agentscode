//! run_check's executor (ACH-310, R9b-1; server/checks.ts): a fixed set of commands that look at a
//! project without changing it, for the SuperAgent, reviewers and testers. git status, log, diff,
//! show, branch, rev-parse and worktree list, and the project's own npm test, typecheck and lint
//! scripts when it has them. Each runs as a program and an argument array built here (never a shell),
//! in a process group of its own (procgroup.rs), with a timeout and an output cap.
//!
//! Git is refused in a repository whose own config names a program git could run (a filter, a GPG
//! program, a textconv, a diff command, an fsmonitor hook). npm scripts run only when the caller may
//! (`scripts`: TypeScript's manager decides, for callers at Full access). With rust.json's "process"
//! family on Rust, TypeScript keeps run_check's entry point (its input, scope and one-check-per-folder
//! rules) and asks this over the keyed /__core/process/run-check route (families/process.rs).
//! testdata/run_check/oracle.mjs records what checks.ts answers; run_check_tests.rs replays it.

use crate::procgroup::{self, Spec};
use serde_json::{json, Value};
use std::path::Path;
use std::time::Duration;

pub const CHECK_COMMANDS: [&str; 10] = ["git status", "git log", "git diff", "git show", "git branch", "git rev-parse", "git worktree list", "npm test", "npm run typecheck", "npm run lint"];
/// Output kept: the end, where test summaries and errors are (UTF-16 units, as JavaScript counts).
pub const CHECK_OUTPUT_CAP: usize = 12_000;
const GIT_TIMEOUT: Duration = Duration::from_secs(20);
const NPM_TIMEOUT: Duration = Duration::from_secs(5 * 60);
/// How long an npm check may wait in the heavy-job queue before it starts (ACH-165, ACH-166).
pub const HEAVY_QUEUE_MAX: Duration = Duration::from_secs(30 * 60);
const EXEC_KEEP: usize = 1024 * 1024;
const GRACE: Duration = Duration::from_secs(2);

/// Git with nothing that runs other programs or writes.
const GIT: [&str; 9] = ["-c", "core.fsmonitor=false", "-c", "core.pager=cat", "-c", "diff.external=", "-c", "log.showSignature=false", "--no-pager"];
/// server/envHygiene.ts GIT_REPO_ENV.
pub const GIT_REPO_ENV: [&str; 4] = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"];

/// A check refused (TypeScript's CheckError: a 403 to the caller).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CheckError(pub String);

/// run_check's options as the caller gave them.
#[derive(Debug, Clone, Default)]
pub struct Options {
    pub r#ref: Option<String>,
    pub count: Option<f64>,
    pub stat: bool,
    /// Whether npm scripts may run (only for callers at Full access).
    pub scripts: bool,
}

/// What runs: the program, its arguments, its timeout and (for npm) the script it names.
#[derive(Debug, Clone, PartialEq)]
pub struct CheckSpec {
    pub bin: &'static str,
    pub args: Vec<String>,
    pub timeout: Duration,
    pub script: Option<&'static str>,
}

/// A revision or range: refs, hashes, HEAD~2, main..feature. Never anything that reads as a flag.
fn valid_ref(value: &str) -> bool {
    let part = |s: &str| !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || "_./~^@{}-".contains(c));
    let whole = part(value) || [3, 2].iter().any(|dots| {
        let sep = ".".repeat(*dots);
        value.find(&sep).is_some_and(|at| part(&value[..at]) && part(&value[at + dots..]))
    });
    whole && value.len() <= 200 && !value.starts_with('-') && !value.contains("..-")
}

fn checked_ref(value: Option<&str>) -> Result<Option<String>, CheckError> {
    match value {
        None => Ok(None),
        Some(v) if valid_ref(v) => Ok(Some(v.to_string())),
        Some(_) => Err(CheckError("That is not a revision run_check can take.".into())),
    }
}

/// checkArgs: the program and arguments for a check; CheckError for anything not on the list.
pub fn check_args(command: &str, options: &Options) -> Result<CheckSpec, CheckError> {
    if !CHECK_COMMANDS.contains(&command) {
        return Err(CheckError(format!("Refused: \"{command}\" is not one of the read-only checks ({}).", CHECK_COMMANDS.join(", "))));
    }
    let r = checked_ref(options.r#ref.as_deref())?;
    let git = |args: Vec<String>| CheckSpec { bin: "git", args: GIT.iter().map(|s| s.to_string()).chain(args).collect(), timeout: GIT_TIMEOUT, script: None };
    let owned = |items: &[&str]| items.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    let npm = |args: &[&str], script: &'static str| CheckSpec { bin: "npm", args: owned(args), timeout: NPM_TIMEOUT, script: Some(script) };
    Ok(match command {
        "git status" => git(owned(&["status", "--porcelain=v1", "--branch"])),
        "git log" => {
            // Math.max(1, Math.min(100, Math.trunc(count ?? 20))), as a JavaScript number prints.
            let n = options.count.unwrap_or(20.0).trunc().clamp(1.0, 100.0);
            let mut args = owned(&["log", "--oneline", "--decorate", "-n"]);
            args.push(podcode_core::js::number_string(n));
            args.extend(r);
            args.push("--".into());
            git(args)
        }
        "git diff" => {
            let mut args = owned(&["diff", "--no-ext-diff", "--no-textconv"]);
            if options.stat {
                args.push("--stat".into());
            }
            args.extend(r);
            args.push("--".into());
            git(args)
        }
        "git show" => git(vec!["show".into(), "--no-ext-diff".into(), "--no-textconv".into(), r.unwrap_or_else(|| "HEAD".into()), "--".into()]),
        "git branch" => git(owned(&["branch", "--list", "-vv", "--no-color"])),
        "git rev-parse" => git(vec!["rev-parse".into(), "--verify".into(), r.unwrap_or_else(|| "HEAD".into())]),
        "git worktree list" => git(owned(&["worktree", "list", "--porcelain"])),
        "npm test" => npm(&["test"], "test"),
        "npm run typecheck" => npm(&["run", "typecheck"], "typecheck"),
        _ => npm(&["run", "lint"], "lint"),
    })
}

/// The environment a check runs in: this process's (or the given base), without the settings that
/// point git at another repository, plus the check's own (runCheck's gitEnv call).
pub fn check_env(base: &[(String, String)]) -> Vec<(String, String)> {
    // Nor the restart and install scripts' path overrides: main.rs drops them from the core's own
    // environment, and a check's is built without them whatever it is given (ACH-N8).
    let overrides: Vec<String> = podcode_core::core_routes::boot::script_override_names().collect();
    let mut env: Vec<(String, String)> = base.iter().filter(|(k, _)| !GIT_REPO_ENV.contains(&k.as_str()) && !overrides.contains(k)).cloned().collect();
    for (k, v) in [("GIT_TERMINAL_PROMPT", "0"), ("GIT_OPTIONAL_LOCKS", "0"), ("NO_COLOR", "1"), ("FORCE_COLOR", "0"), ("CI", "1")] {
        env.retain(|(name, _)| name != k);
        env.push((k.into(), v.into()));
    }
    env
}

/// One command's result as checks.ts's CheckExec gives it.
pub struct Exec {
    pub code: i64,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
    pub queued: bool,
}

async fn exec(bin: &str, args: &[String], cwd: &Path, timeout: Duration, env: &[(String, String)], queue_max: Duration) -> Exec {
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let spec = Spec { program: bin, args: &args, cwd, env: Some(env), timeout, grace: GRACE, keep: EXEC_KEEP };
    match procgroup::run_heavy_aware(spec, queue_max).await {
        Ok(done) => Exec {
            // A signal is no exit code: -1, as Node's close gives null and runCheck reads -1.
            code: done.run.code.map(i64::from).unwrap_or(-1),
            stdout: String::from_utf8_lossy(&done.run.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&done.run.stderr).into_owned(),
            timed_out: done.run.timed_out,
            queued: done.queued,
        },
        Err(err) => Exec { code: -1, stdout: String::new(), stderr: err.to_string(), timed_out: false, queued: false },
    }
}

/// `^(?:filter\..*|gpg\..*|.*\.textconv|diff\..*\.command|core\.fsmonitor)$`, case-insensitively.
fn program_key(key: &str) -> bool {
    let k = key.to_ascii_lowercase();
    k.starts_with("filter.") || k.starts_with("gpg.") || k.ends_with(".textconv") || (k.starts_with("diff.") && k.ends_with(".command") && k.len() > "diff..command".len() - 1) || k == "core.fsmonitor"
}

/// gitConfigProblem: the first key in the repository's own config (local, then worktree, includes
/// followed) that names a program git could run, or None.
async fn git_config_problem(cwd: &Path, env: &[(String, String)], queue_max: Duration) -> Option<String> {
    for scope in ["--local", "--worktree"] {
        let result = exec("git", &["config".into(), scope.into(), "--includes".into(), "--list".into()], cwd, GIT_TIMEOUT, env, queue_max).await;
        if result.code != 0 {
            continue; // no worktree config, or not a repository: nothing set there
        }
        for line in result.stdout.split('\n') {
            let key = line.split('=').next().unwrap_or("").trim();
            let value = line.find('=').map(|i| &line[i + 1..]).unwrap_or(line).trim();
            if key.is_empty() || !program_key(key) {
                continue;
            }
            if key.eq_ignore_ascii_case("core.fsmonitor") && ["", "false", "0", "no", "off"].contains(&value.to_ascii_lowercase().as_str()) {
                continue;
            }
            return Some(key.to_string());
        }
    }
    None
}

/// tail: the end of the output, at most CHECK_OUTPUT_CAP UTF-16 units, with a note when cut.
pub fn tail(text: &str) -> (String, Option<String>) {
    let units: Vec<u16> = text.encode_utf16().collect();
    if units.len() <= CHECK_OUTPUT_CAP {
        return (text.to_string(), None);
    }
    (String::from_utf16_lossy(&units[units.len() - CHECK_OUTPUT_CAP..]), Some(format!("Only the last {CHECK_OUTPUT_CAP} characters.")))
}

/// runCheck: one check in a project folder. A failing command is a result (its exit code and output),
/// not an error. `base_env`: the environment it starts from (this process's in production).
pub async fn run_check(project: &Path, command: &str, options: &Options, base_env: &[(String, String)], queue_max: Duration) -> Result<Value, CheckError> {
    let spec = check_args(command, options)?;
    let env = check_env(base_env);
    if spec.bin == "git" {
        if let Some(key) = git_config_problem(project, &env, queue_max).await {
            return Err(CheckError(format!("Refused: this repository's own git config sets {key}, which names a program git could run. Ask the user to look at it.")));
        }
    }
    if let Some(script) = spec.script {
        if !options.scripts {
            let what = if script == "test" { "test".to_string() } else { format!("run {script}") };
            return Err(CheckError(format!("Refused: npm {what} runs the project's own code, which needs Full access. Delegate it to an agent that can run commands (a tester or developer).")));
        }
        let scripts = std::fs::read_to_string(project.join("package.json")).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()).and_then(|p| p.get("scripts").cloned());
        if !scripts.as_ref().and_then(|s| s.get(script)).is_some_and(Value::is_string) {
            return Err(CheckError(format!("This project has no \"{script}\" script in package.json.")));
        }
    }
    let result = exec(spec.bin, &spec.args, project, spec.timeout, &env, queue_max).await;
    let combined = [result.stdout.as_str(), result.stderr.as_str()].iter().filter(|s| !podcode_core::js::trim(s).is_empty()).copied().collect::<Vec<_>>().join("\n");
    let (output, note) = tail(&combined);
    let timeout_note = if !result.timed_out {
        None
    } else if result.queued {
        Some("Timed out while queued for a heavy-job slot (other agents' suites or builds were running; ACH-165): it never started. Try again later.".to_string())
    } else {
        Some(format!("Stopped after {}s.", spec.timeout.as_secs()))
    };
    let mut out = json!({ "command": command, "exitCode": result.code, "output": output });
    let notes: Vec<String> = [timeout_note, note].into_iter().flatten().collect();
    if !notes.is_empty() {
        out["note"] = json!(notes.join(" "));
    }
    Ok(out)
}

#[cfg(test)]
#[path = "run_check_tests.rs"]
mod tests;
