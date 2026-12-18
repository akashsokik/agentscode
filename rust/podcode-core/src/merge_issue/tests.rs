//! Replays testdata/merge_issue/cases.json (ACH-406): mergeIssue.ts's own runs in scratch repositories.
//! The same repositories are built here with the same identity and date, so commit ids match; the merge
//! must run the same git commands in the same folders, give each check what TypeScript's saw (the lock
//! as it stood, node_modules linked or not), answer or refuse word for word, and leave main, the refs,
//! the worktrees and the lock as TypeScript left them.
#![cfg_attr(not(unix), allow(dead_code, unused_imports))]

use super::*;
use std::cell::RefCell;
use std::rc::Rc;

fn cases() -> Value {
    serde_json::from_str(include_str!("../../testdata/merge_issue/cases.json")).expect("merge_issue/cases.json")
}

fn pairs(value: &Value) -> Vec<(String, String)> {
    value.as_object().map(|m| m.iter().map(|(k, v)| (k.clone(), v.as_str().unwrap_or_default().to_string())).collect()).unwrap_or_default()
}

/// Paths as $BASE, UUIDs as <uuid1>... by first appearance, this process's pid as <pid>.
struct Masker {
    base: String,
    names: RefCell<Vec<String>>,
}

impl Masker {
    fn mask(&self, text: &str) -> String {
        let text = text.replace(&self.base, "$BASE").replace(&format!("\n{}\n", std::process::id()), "\n<pid>\n");
        let pattern = regex::Regex::new(r"[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}").unwrap();
        pattern
            .replace_all(&text, |c: &regex::Captures| {
                let mut names = self.names.borrow_mut();
                let at = names.iter().position(|n| *n == c[0]).unwrap_or_else(|| {
                    names.push(c[0].to_string());
                    names.len() - 1
                });
                format!("<uuid{}>", at + 1)
            })
            .into_owned()
    }
}

struct Fixture {
    base: PathBuf,
    env: Vec<(String, String)>,
    flags: Vec<String>,
}

impl Fixture {
    fn git(&self, cwd: &Path, args: &[&str]) -> String {
        let mut command = std::process::Command::new("git");
        command.args(&self.flags).args(args).current_dir(cwd);
        for name in crate::run_check::GIT_REPO_ENV {
            command.env_remove(name);
        }
        let out = command.envs(self.env.iter().map(|(k, v)| (k.as_str(), v.as_str()))).output().unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).into_owned()
    }
    fn build(&self, steps: &Value) {
        let repo = self.base.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        for step in steps.as_array().unwrap() {
            if let Some(args) = step.get("git").and_then(Value::as_array) {
                let args: Vec<String> = args.iter().map(|a| a.as_str().unwrap().replace("$BASE", &self.base.to_string_lossy())).collect();
                let cwd = step.get("cwd").and_then(Value::as_str).map(|c| self.base.join(c)).unwrap_or_else(|| repo.clone());
                self.git(&cwd, &args.iter().map(String::as_str).collect::<Vec<_>>());
            }
            if let Some(file) = step.get("write").and_then(Value::as_str) {
                let file = repo.join(file);
                std::fs::create_dir_all(file.parent().unwrap()).unwrap();
                std::fs::write(file, step["text"].as_str().unwrap()).unwrap();
            }
            if let Some(dir) = step.get("mkdir").and_then(Value::as_str) {
                std::fs::create_dir_all(self.base.join(dir)).unwrap();
            }
            if let Some(lock) = step.get("lock").and_then(Value::as_str) {
                std::fs::write(repo.join(".git").join(LOCK_FILE), lock.replace("$PID", &std::process::id().to_string())).unwrap();
            }
        }
    }
}

/// Real git, each command recorded as the oracle records it.
struct Recording {
    git: Git,
    lock_file: PathBuf,
    masker: Rc<Masker>,
    calls: RefCell<Vec<Value>>,
}

impl Runner for Recording {
    async fn run(&self, command: &str, args: &[String], cwd: &Path, timeout_ms: u64, extra: &[(String, String)]) -> Out {
        let token = extra.iter().find(|(k, _)| k == "PODCODE_MERGE_LOCK_TOKEN").map(|(_, v)| v.clone());
        let held = std::fs::read_to_string(&self.lock_file).ok();
        let token_is_lock = matches!((&token, &held), (Some(t), Some(h)) if h.starts_with(&format!("{t}\n")));
        self.calls.borrow_mut().push(json!({
            "command": command, "args": args.iter().map(|a| self.masker.mask(a)).collect::<Vec<_>>(),
            "cwd": self.masker.mask(&cwd.to_string_lossy()), "timeoutMs": timeout_ms, "tokenIsLock": token_is_lock,
        }));
        self.git.run(command, args, cwd, timeout_ms, extra).await
    }
}

/// The oracle's stand-in checks: what each saw, and the answer the scenario scripts.
struct Scripted<'a> {
    fixture: &'a Fixture,
    script: Value,
    lock_file: PathBuf,
    masker: Rc<Masker>,
    seen: RefCell<Vec<Value>>,
}

impl Checker for Scripted<'_> {
    async fn check(&self, name: &str, cwd: &Path, timeout_ms: u64) -> Value {
        let lock = std::fs::read_to_string(&self.lock_file).ok().map(|t| self.masker.mask(&t));
        let modules = cwd.join("node_modules");
        let linked = std::fs::symlink_metadata(&modules).ok().filter(|m| m.file_type().is_symlink() && modules.exists()).map(|_| self.masker.mask(&std::fs::read_link(&modules).unwrap().to_string_lossy()));
        let head = js::trim(&self.fixture.git(cwd, &["log", "-1", "--format=%P %s"])).to_string();
        self.seen.borrow_mut().push(json!({ "name": name, "cwd": self.masker.mask(&cwd.to_string_lossy()), "timeoutMs": timeout_ms, "lock": lock, "modules": linked, "head": head }));
        let scripted = self.script.get(name).cloned().unwrap_or(json!({ "exitCode": 0 }));
        if scripted.get("moveMain") == Some(&Value::Bool(true)) {
            self.fixture.git(&self.fixture.base.join("repo"), &["update-ref", "refs/heads/main", "refs/heads/feat/ACH-212"]);
        }
        let mut out = json!({ "name": name, "exitCode": scripted["exitCode"], "log": format!("{}/{name}.log", cwd.display()) });
        if let Some(failure) = scripted.get("failure") {
            out["failure"] = failure.clone();
        }
        out
    }
}

#[cfg(unix)]
#[tokio::test(flavor = "current_thread")]
async fn every_merge_is_typescripts_command_for_command() {
    let cases = cases();
    let env = pairs(&cases["env"]);
    let flags: Vec<String> = cases["flags"].as_array().unwrap().iter().map(|f| f.as_str().unwrap().to_string()).collect();
    // The merge's own git: this process's environment with the oracle's identity, date and isolation.
    let mut base_env: Vec<(String, String)> = std::env::vars().filter(|(k, _)| !env.iter().any(|(e, _)| e == k)).collect();
    base_env.extend(env.clone());
    for scenario in cases["scenarios"].as_array().unwrap() {
        let name = scenario["name"].as_str().unwrap();
        let dir = tempfile::Builder::new().prefix("podcode-merge-issue-").tempdir().unwrap();
        let base = std::fs::canonicalize(dir.path()).unwrap();
        let fixture = Fixture { base: base.clone(), env: env.clone(), flags: flags.clone() };
        fixture.build(&scenario["steps"]);
        let repo = base.join("repo");
        let merge = &scenario["merge"];
        let sha = scenario["sha"].as_str().unwrap().to_string();
        assert_eq!(sha.len() == 40, scenario["sha"].as_str().unwrap().len() == 40);
        std::fs::create_dir(base.join("tmp")).unwrap();
        let masker = Rc::new(Masker { base: base.to_string_lossy().into_owned(), names: RefCell::new(Vec::new()) });
        let lock_file = repo.join(".git").join(LOCK_FILE);
        let runner = Recording { git: Git { base_env: base_env.clone() }, lock_file: lock_file.clone(), masker: masker.clone(), calls: RefCell::new(Vec::new()) };
        let checker = Scripted { fixture: &fixture, script: scenario["checks"].clone(), lock_file: lock_file.clone(), masker: masker.clone(), seen: RefCell::new(Vec::new()) };
        let options = Options {
            repo: base.join(merge.get("repo").and_then(Value::as_str).unwrap_or("repo")),
            branch: merge["branch"].as_str().unwrap().to_string(),
            sha,
            issue_key: merge.get("issueKey").and_then(Value::as_str).map(String::from),
            temp_root: Some(base.join("tmp")),
            lock_dir: None,
        };
        let answer = match merge_issue(&options, &runner, &checker).await {
            Ok(result) => js::parse(&masker.mask(&js::stringify(&result))).unwrap(),
            Err(error) => json!({ "error": masker.mask(&error) }),
        };
        assert_eq!(answer, scenario["answer"], "{name}: answer");
        assert_eq!(Value::Array(runner.calls.borrow().clone()), scenario["calls"], "{name}: git commands");
        assert_eq!(Value::Array(checker.seen.borrow().clone()), scenario["seen"], "{name}: what the checks saw");
        assert_eq!(js::trim(&fixture.git(&repo, &["rev-parse", "refs/heads/main"])), scenario["main"], "{name}: main");
        assert_eq!(js::trim(&fixture.git(&repo, &["log", "-1", "--format=%H %P %T %s", "refs/heads/main"])), scenario["head"], "{name}: main's commit");
        let refs: Vec<String> = js::trim(&fixture.git(&repo, &["for-each-ref", "--format=%(refname) %(objectname)"])).split('\n').map(String::from).collect();
        assert_eq!(json!(refs), scenario["refs"], "{name}: refs");
        let worktrees: Vec<String> = js::trim(&masker.mask(&fixture.git(&repo, &["worktree", "list", "--porcelain"]))).split('\n').filter(|l| !l.starts_with("HEAD ")).map(String::from).collect();
        assert_eq!(json!(worktrees), scenario["worktrees"], "{name}: worktrees");
        assert_eq!(json!(std::fs::read_to_string(&lock_file).ok().map(|t| masker.mask(&t))), scenario["lock"], "{name}: lock");
        let tmp: Vec<String> = std::fs::read_dir(base.join("tmp")).unwrap().map(|e| masker.mask(&e.unwrap().file_name().to_string_lossy())).collect();
        assert_eq!(json!(tmp), scenario["tmp"], "{name}: temp folder");
    }
}

#[test]
fn issue_keys_and_shas_are_checked_as_typescript_checks_them() {
    assert!(is_issue_key("ACH-213") && is_issue_key("A1-1") && is_issue_key("ABCDEF-123456"));
    assert!(!is_issue_key("A-1") && !is_issue_key("ABCDEFG-1") && !is_issue_key("ach-1") && !is_issue_key("ACH-1234567") && !is_issue_key("ACH-") && !is_issue_key("--no-verify") && !is_issue_key(""));
    assert!(is_full_sha(&"A".repeat(40)) && !is_full_sha(&"g".repeat(40)) && !is_full_sha("abc1234"));
}

/// runMergeCheck's own cases: a stand-in npm runs each scenario's script, with short clocks.
#[cfg(unix)]
#[tokio::test(flavor = "current_thread")]
async fn every_check_is_typescripts() {
    use std::os::unix::fs::PermissionsExt;
    let cases = cases();
    let t = &cases["timing"];
    let ms = |k: &str| t[k].as_u64().unwrap();
    let timing = check::Timing { timeout_ms: ms("timeoutMs"), queue_max_ms: ms("queueMaxMs"), late_ms: ms("lateMs"), grace_ms: ms("graceMs"), drain_ms: ms("drainMs") };
    let times = regex::Regex::new(r"started \d{4}-\d\d-\d\dT[\d:.]+Z, ended \d{4}-\d\d-\d\dT[\d:.]+Z").unwrap();
    let waits = regex::Regex::new(r"waited [\d.]+ (s|minutes?)").unwrap();
    let uuid = regex::Regex::new(r"[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}").unwrap();
    for scenario in cases["checks"].as_array().unwrap() {
        let name = scenario["name"].as_str().unwrap();
        let check_name = scenario["check"].as_str().unwrap();
        let dir = tempfile::Builder::new().prefix("podcode-merge-check-").tempdir().unwrap();
        let base = std::fs::canonicalize(dir.path()).unwrap();
        for sub in ["bin", "work", "scripts"] {
            std::fs::create_dir(base.join(sub)).unwrap();
        }
        let npm = base.join("bin/npm");
        std::fs::write(&npm, format!("#!/bin/sh\n[ \"$1\" = run ] || exit 9\nexec /bin/sh \"{}/scripts/$2.sh\"\n", base.display())).unwrap();
        std::fs::set_permissions(&npm, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::write(base.join(format!("scripts/{check_name}.sh")), format!("{}\n", scenario["script"].as_str().unwrap())).unwrap();
        // Run once before the clock: macOS checks a new executable on its first run, which can take
        // longer than these short clocks while other tests load the machine.
        let _ = std::process::Command::new(&npm).arg("--warm").output();
        // The environment the server would give it: a pending build's paths and a test context included.
        let mut env: Vec<(String, String)> = std::env::vars().filter(|(k, _)| !matches!(k.as_str(), "PATH" | "PODCODE_PREV" | "PODCODE_NEW_BUILD" | "NODE_TEST_CONTEXT" | "GIT_DIR")).collect();
        env.push(("PATH".into(), format!("{}:{}", base.join("bin").display(), std::env::var("PATH").unwrap_or_default())));
        env.extend([("PODCODE_PREV", "/the/real/previous.app"), ("PODCODE_NEW_BUILD", "/the/real/build"), ("NODE_TEST_CONTEXT", "child"), ("GIT_DIR", "/elsewhere/.git")].map(|(k, v)| (k.to_string(), v.to_string())));
        let logs = base.join("logs");
        std::fs::create_dir(&logs).unwrap();
        let clock = std::time::Instant::now();
        let result = check::run_merge_check(check_name, &base.join("work"), timing, &env, &logs).await;
        // What npm left running is stopped once the drain ends (TERM to its group), not 5 s later by KILL.
        if name.contains("left running") {
            assert!(clock.elapsed() < std::time::Duration::from_millis(timing.drain_ms + 2_500), "{name}: drained in {:?}", clock.elapsed());
        }
        let log_path = PathBuf::from(result["log"].as_str().unwrap());
        let log = std::fs::read_to_string(&log_path).unwrap().replace(&base.to_string_lossy().into_owned(), "$BASE");
        let log = waits.replace_all(&times.replace_all(&log, "started <time>, ended <time>"), "waited <span>").into_owned();
        let log_name = uuid.replace(&log_path.file_name().unwrap().to_string_lossy(), "<uuid>").into_owned();
        assert_eq!(result["exitCode"], scenario["exitCode"], "{name}: exit code; log: {log}");
        assert_eq!(result.get("failure").cloned().unwrap_or(Value::Null), scenario["failure"], "{name}: failure");
        assert_eq!(log_name, scenario["logName"].as_str().unwrap(), "{name}: log name");
        // Recorded from mergeIssue.ts, whose contract run used the TypeScript target. That target retired
        // at R14 (ACH-579): the gate's contract run is on the Rust core now, and the rest of the line holds.
        let expected = scenario["log"].as_str().unwrap();
        let expected = if check_name == "test:contract" { expected.replacen("target=ts ", "target=rust ", 1) } else { expected.to_string() };
        assert_eq!(log, expected, "{name}: log");
    }
}

#[test]
fn spans_are_said_as_typescript_says_them() {
    assert_eq!([check::span(900_000.0), check::span(60_000.0), check::span(89_999.0), check::span(2_500.0), check::span(500.0), check::span(1_449.0), check::span(50.0)], ["15 minutes", "1 minute", "1 minute", "2.5 s", "0.5 s", "1.4 s", "0.1 s"]);
}

#[cfg(unix)]
fn stand_in(base: &Path, script: &str) -> Vec<(String, String)> {
    use std::os::unix::fs::PermissionsExt;
    for sub in ["bin", "work", "logs"] {
        std::fs::create_dir_all(base.join(sub)).unwrap();
    }
    let npm = base.join("bin/npm");
    let text = if script.starts_with("#!") { format!("{script}\n") } else { format!("#!/bin/sh\n{script}\n") };
    std::fs::write(&npm, text).unwrap();
    std::fs::set_permissions(&npm, std::fs::Permissions::from_mode(0o755)).unwrap();
    // As above: its first run, before any clock.
    let _ = std::process::Command::new(&npm).output();
    let mut env: Vec<(String, String)> = std::env::vars().filter(|(k, _)| k != "PATH").collect();
    env.push(("PATH".into(), format!("{}:/usr/bin:/bin", base.join("bin").display())));
    env
}

/// ACH-395 in Rust: stalled past its deadline (the runtime blocked), the timer fires late; the check
/// had finished meanwhile, so it passed, and the log says the timer was late.
#[cfg(unix)]
#[tokio::test(flavor = "current_thread")]
async fn a_check_that_finished_while_the_core_was_stalled_passed() {
    let dir = tempfile::tempdir().unwrap();
    let env = stand_in(dir.path(), "sleep 0.3; echo finished");
    let timing = check::Timing { timeout_ms: 400, queue_max_ms: 400, late_ms: 100, grace_ms: 5_000, drain_ms: 1_000 };
    // Blocks this (only) thread from 50 ms to 1.5 s: past the deadline, and past the check's exit.
    tokio::spawn(async {
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        std::thread::sleep(std::time::Duration::from_millis(1_500));
    });
    let result = check::run_merge_check("test", &dir.path().join("work"), timing, &env, &dir.path().join("logs")).await;
    let log = std::fs::read_to_string(result["log"].as_str().unwrap()).unwrap();
    assert_eq!(result["exitCode"], 0, "{log}");
    assert!(log.contains("late (PodCode was stalled), so the check had 5 s more"), "{log}");
}

/// ACH-423 with real cargo, on the scratch repository mergeIssue.test.ts builds too (cargo-fixture.mjs):
/// main renamed what the branch's new test calls, so only the merged tree fails to compile. test:rust
/// refuses the merge in TypeScript's words, and main, the worktrees and the lock stay as they were.
/// Skipped where node, npm or cargo cannot run.
#[cfg(unix)]
#[tokio::test(flavor = "current_thread")]
async fn a_rust_compile_error_only_the_merged_tree_has_blocks_the_merge() {
    for tool in ["node", "npm", "cargo"] {
        if std::process::Command::new(tool).arg("--version").output().is_err() {
            eprintln!("skipped: no {tool} here");
            return;
        }
    }
    let dir = tempfile::Builder::new().prefix("ach423-").tempdir().unwrap();
    let base = std::fs::canonicalize(dir.path()).unwrap();
    let repo = base.join("repo");
    for sub in [&repo, &base.join("tmp"), &base.join("logs")] {
        std::fs::create_dir(sub).unwrap();
    }
    let script = concat!(env!("CARGO_MANIFEST_DIR"), "/testdata/merge_issue/cargo-fixture.mjs");
    let out = std::process::Command::new("node").arg(script).arg(&repo).arg("stale").output().unwrap();
    assert!(out.status.success(), "cargo-fixture.mjs: {}", String::from_utf8_lossy(&out.stderr));
    let fixture: Value = serde_json::from_slice(&out.stdout).unwrap();
    // This process's environment, minus cargo's own for this test run; the fixture's checks queue
    // only among themselves and build into its own rust/target.
    let mut env: Vec<(String, String)> = std::env::vars().filter(|(k, _)| !k.starts_with("CARGO_") || k == "CARGO_HOME").collect();
    env.push(("PODCODE_HEAVY_DIR".into(), repo.join(".git/fixture-heavy").to_string_lossy().into_owned()));
    let options = Options {
        repo: repo.clone(),
        branch: fixture["branch"].as_str().unwrap().into(),
        sha: fixture["sha"].as_str().unwrap().into(),
        issue_key: Some("ACH-423".into()),
        temp_root: Some(base.join("tmp")),
        lock_dir: None,
    };
    let checker = check::Npm { base_env: env.clone(), timing: check::TIMING, log_dir: base.join("logs") };
    let error = merge_issue(&options, &Git { base_env: env }, &checker).await.unwrap_err();
    let (message, log) = error.split_once(" Log: ").unwrap_or((&error, ""));
    assert_eq!(message, "test:rust failed in the pinned merge worktree: it exited with code 101 and named no failing test.");
    let output = std::fs::read_to_string(log).unwrap();
    assert!(output.contains("error[E0425]: cannot find function `greet`"), "{output}");
    let git = |args: &[&str]| String::from_utf8(std::process::Command::new("git").args(args).current_dir(&repo).output().unwrap().stdout).unwrap();
    assert_eq!(git(&["rev-parse", "refs/heads/main"]).trim(), fixture["base"].as_str().unwrap(), "main stays");
    assert_eq!(git(&["worktree", "list", "--porcelain"]).trim().lines().count(), 3, "the pinned worktree is gone");
    assert!(!repo.join(".git").join(LOCK_FILE).exists(), "the lock is released");
}

/// ACH-488: the lock never exists half written. A rival reading it (acquire's stale check, the git
/// hook) between its creation and its write saw no pid, took it for a dead owner's, and broke it, so
/// two merges ran at once; under load the mergeLock contract read it empty. Here one thread takes
/// and releases the lock over and over while another reads it as fast as it can: every lock it
/// finds has its token and pid, and nothing of the making is left behind.
#[test]
fn a_rival_never_reads_the_lock_half_written() {
    let dir = tempfile::tempdir().unwrap();
    let lock_dir = dir.path().to_path_buf();
    let file = lock_dir.join(LOCK_FILE);
    let done = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let reader = {
        let (file, done) = (file.clone(), done.clone());
        std::thread::spawn(move || {
            let (mut seen, mut torn) = (0u64, Vec::new());
            while !done.load(std::sync::atomic::Ordering::SeqCst) {
                if let Ok(text) = std::fs::read_to_string(&file) {
                    seen += 1;
                    let lines: Vec<&str> = text.split('\n').collect();
                    if lines.len() != 3 || lines[0].len() != 36 || lines[1] != std::process::id().to_string() || !lines[2].is_empty() {
                        torn.push(text);
                    }
                }
            }
            (seen, torn)
        })
    };
    for _ in 0..2000 {
        let lock = acquire(&lock_dir).expect("nobody else holds it");
        assert_eq!(acquire(&lock_dir).err().as_deref(), Some(LOCKED), "held: a second merge is refused");
        lock.release();
    }
    done.store(true, std::sync::atomic::Ordering::SeqCst);
    let (seen, torn) = reader.join().unwrap();
    assert!(seen > 0, "the reader saw the lock at all");
    assert!(torn.is_empty(), "{} of {seen} reads found the lock half written, first {:?}", torn.len(), torn.first());
    let left: Vec<_> = std::fs::read_dir(&lock_dir).unwrap().map(|e| e.unwrap().file_name()).collect();
    assert!(left.is_empty(), "nothing left behind: {left:?}");
}

/// ACH-493: two rivals that both judge the same lock stale. The first judges it, then the second
/// judges it too, breaks it and takes the lock; then the first goes on to break. Unlinking whatever
/// is there removed the second's new lock and let both merge. Now the first finds that the lock it
/// judged is gone and is refused, and the second holds it.
#[test]
fn two_rivals_breaking_one_stale_lock_never_both_hold_it() {
    let dir = tempfile::tempdir().unwrap();
    let lock_dir = dir.path().to_path_buf();
    let file = lock_dir.join(LOCK_FILE);
    std::fs::write(&file, "0e5f4b6a-dead-4000-8000-000000000000\n0\n").unwrap();
    let held = std::sync::Arc::new(std::sync::Mutex::new(None));
    {
        let (held, lock_dir) = (held.clone(), lock_dir.clone());
        *AFTER_STALE.lock().unwrap() = Some((lock_dir.clone(), Box::new(move || {
            *held.lock().unwrap() = Some(acquire(&lock_dir));
        })));
    }
    let first = acquire(&lock_dir);
    let second = held.lock().unwrap().take().expect("the rival ran between the stale check and the break");
    let second = second.expect("the rival broke the stale lock and holds it");
    assert_eq!(first.err().as_deref(), Some(LOCKED), "the first finds the lock it judged gone and does not take the rival's");
    assert!(std::fs::read_to_string(&file).unwrap().starts_with(&format!("{}\n", second.token)), "the rival's lock stands");
    second.release();
    let left: Vec<_> = std::fs::read_dir(&lock_dir).unwrap().map(|e| e.unwrap().file_name()).collect();
    assert!(left.is_empty(), "no break marker or temporary lock left: {left:?}");
    // A stale lock with no rival is still broken, as before.
    std::fs::write(&file, "garbage/with/slashes").unwrap();
    let lock = acquire(&lock_dir).expect("a lost owner's lock is broken");
    lock.release();
}

/// ACH-493 (Low 2): a crashed acquire's leftovers (its temporary lock, a break it never finished)
/// are swept once older than LEFTOVER_MS; a live one's are left alone.
#[test]
fn a_crashed_acquires_leftovers_are_swept() {
    let dir = tempfile::tempdir().unwrap();
    let old = dir.path().join(format!(".{LOCK_FILE}.0e5f4b6a-dead"));
    let old_marker = dir.path().join(format!(".{LOCK_FILE}.breaking.0123"));
    let fresh = dir.path().join(format!(".{LOCK_FILE}.live"));
    let other = dir.path().join("HEAD");
    for f in [&old, &old_marker, &fresh, &other] { std::fs::write(f, "x").unwrap(); }
    let long_ago = std::time::SystemTime::now() - std::time::Duration::from_millis(LEFTOVER_MS + 60_000);
    for f in [&old, &old_marker, &other] { std::fs::File::options().write(true).open(f).unwrap().set_modified(long_ago).unwrap(); }
    let lock = acquire(dir.path()).unwrap();
    lock.release();
    assert!(!old.exists() && !old_marker.exists(), "old leftovers swept");
    assert!(fresh.exists(), "a live acquire's file is left alone");
    assert!(other.exists(), "only the lock's own files");
}

/// ACH-493: TypeScript names the same break marker for the same stale lock (mergeIssue.ts
/// markerName), so a break one core is making holds the other's off.
#[test]
fn the_break_marker_is_named_as_typescript_names_it() {
    assert_eq!(marker_name("0e5f4b6a-dead-4000-8000-000000000000\n0\n"), ".podcode-merge.lock.breaking.8cfecbba8cc270b0795593cbd24b93e6");
}

/// Rhea's B1 on b03fdab3: a break marker is a hard link to the stale lock, so its mtime is the
/// lock's. A crashed merge's lock is usually older than LEFTOVER_MS, and sweeping markers by mtime
/// deleted a breaker's marker in flight, so a rival re-linked it and broke the same lock: both held.
/// A marker that is still the lock's inode, linked just now (its ctime), survives a rival's acquire,
/// and the rival is refused.
#[test]
fn an_in_flight_break_of_an_old_lock_holds_a_rival_off() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join(LOCK_FILE);
    let text = "0e5f4b6a-dead-4000-8000-000000000000\n0\n";
    std::fs::write(&file, text).unwrap();
    let ten_minutes_ago = std::time::SystemTime::now() - std::time::Duration::from_secs(600);
    std::fs::File::options().write(true).open(&file).unwrap().set_modified(ten_minutes_ago).unwrap();
    // A breaker's step one: its marker, linked to the old lock (the same inode, the same old mtime).
    let marker = dir.path().join(marker_name(text));
    std::fs::hard_link(&file, &marker).unwrap();
    assert_eq!(acquire(dir.path()).err().as_deref(), Some(LOCKED), "the rival is refused while the break is in flight");
    assert!(marker.exists(), "the in-flight marker was not swept");
    assert_eq!(std::fs::read_to_string(&file).unwrap(), text, "the lock is the breaker's to break");
    // The breaker goes on: the stale lock goes, its marker with it; then it takes the lock.
    std::fs::remove_file(&file).unwrap();
    // A marker left once its lock is gone (an abandoned break) is no longer the lock: swept.
    let lock = acquire(dir.path()).expect("free once the stale lock is gone");
    assert!(!marker.exists(), "a marker that is not the lock is swept");
    lock.release();
}

/// ACH-497 (Rhea's Low on ACH-493): on a filesystem without hard links, the lock is written in place
/// (create_lock's fallback) and a dead owner's lock is broken by unlink-then-create (break_stale's),
/// rather than every merge being refused. Pinned with links made to fail for this folder.
#[test]
fn without_hard_links_the_lock_is_taken_held_and_broken_in_place() {
    let dir = tempfile::tempdir().unwrap();
    let lock_dir = dir.path().to_path_buf();
    let file = lock_dir.join(LOCK_FILE);
    NO_HARD_LINKS.lock().unwrap().push(lock_dir.clone());
    let lock = acquire(&lock_dir).expect("taken, written in place");
    assert_eq!(std::fs::read_to_string(&file).unwrap(), format!("{}\n{}\n", lock.token, std::process::id()), "whole: its token and pid");
    assert_eq!(acquire(&lock_dir).err().as_deref(), Some(LOCKED), "held: a second merge is refused");
    lock.release();
    assert!(!file.exists(), "released");
    // A dead owner's lock: broken, then taken, with no marker (no links to make one).
    std::fs::write(&file, "0e5f4b6a-dead-4000-8000-000000000000\n0\n").unwrap();
    let lock = acquire(&lock_dir).expect("a dead owner's lock is broken without links too");
    assert!(std::fs::read_to_string(&file).unwrap().starts_with(&format!("{}\n", lock.token)));
    lock.release();
    let left: Vec<_> = std::fs::read_dir(&lock_dir).unwrap().map(|e| e.unwrap().file_name()).collect();
    assert!(left.is_empty(), "no temporary lock or marker left: {left:?}");
    NO_HARD_LINKS.lock().unwrap().retain(|d| d != &lock_dir);
}
