//! Replays testdata/review_sandbox/cases.json (ACH-407): reviewSandbox.ts's own runs in scratch
//! repositories. The same repositories are built here with the same date, so commit ids match; the
//! sandbox must run the same git commands in the same folders (the same recording shim on PATH), answer
//! or refuse word for word, keep the same logs with the same text, and leave main, the refs, the
//! worktrees and the temp folder as TypeScript left them.
#![cfg_attr(not(unix), allow(dead_code, unused_imports))]

use super::*;

fn cases() -> Value {
    serde_json::from_str(include_str!("../../testdata/review_sandbox/cases.json")).expect("review_sandbox/cases.json")
}

fn pairs(value: &Value) -> Vec<(String, String)> {
    value.as_object().map(|m| m.iter().map(|(k, v)| (k.clone(), v.as_str().unwrap_or_default().to_string())).collect()).unwrap_or_default()
}

fn strs(value: &Value) -> Vec<String> {
    value.as_array().map(|a| a.iter().map(|s| s.as_str().unwrap().to_string()).collect()).unwrap_or_default()
}

const GIT_LOGS: [&str; 2] = ["worktree.log", "merge.log"];

struct Scratch {
    base: PathBuf,
    real_git: String,
    flags: Vec<String>,
    env: Vec<(String, String)>,
}

impl Scratch {
    fn mask(&self, text: &str) -> String {
        let text = text.replace(&*self.base.to_string_lossy(), "$BASE");
        regex::Regex::new(r"review-sandbox-[A-Za-z0-9]{6}").unwrap().replace_all(&text, "review-sandbox-<tmp>").into_owned()
    }

    fn git(&self, args: &[&str]) -> String {
        let mut command = std::process::Command::new(&self.real_git);
        command.args(&self.flags).args(args).current_dir(self.base.join("repo"));
        for name in crate::run_check::GIT_REPO_ENV.iter().chain(&["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"]) {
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
            if let Some(args) = step.get("git") {
                let args = strs(args);
                self.git(&args.iter().map(String::as_str).collect::<Vec<_>>());
            }
            if let Some(file) = step.get("write").and_then(Value::as_str) {
                let file = repo.join(file);
                std::fs::create_dir_all(file.parent().unwrap()).unwrap();
                std::fs::write(file, step["text"].as_str().unwrap()).unwrap();
            }
            if let Some(dir) = step.get("mkdir").and_then(Value::as_str) {
                std::fs::create_dir_all(self.base.join(dir)).unwrap();
            }
        }
    }

    fn list(&self, dir: &Path, prefix: &str) -> Vec<Value> {
        let mut names: Vec<String> = std::fs::read_dir(dir).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
        // JavaScript's default sort: by UTF-16 code units, which is byte order for these names.
        names.sort();
        let mut out = Vec::new();
        for name in names {
            let file = dir.join(&name);
            if std::fs::symlink_metadata(&file).unwrap().is_dir() {
                out.push(json!({ "name": self.mask(&format!("{prefix}{name}/")) }));
                out.extend(self.list(&file, &format!("{prefix}{name}/")));
            } else if GIT_LOGS.contains(&name.as_str()) {
                out.push(json!({ "name": self.mask(&format!("{prefix}{name}")) }));
            } else {
                out.push(json!({ "name": self.mask(&format!("{prefix}{name}")), "text": self.mask(&std::fs::read_to_string(&file).unwrap()) }));
            }
        }
        out
    }
}

fn checks_of(value: &Value) -> Option<Vec<Check>> {
    value.as_array().map(|a| a.iter().map(|c| Check { name: c["name"].as_str().unwrap().into(), command: strs(&c["command"]), timeout_ms: c.get("timeoutMs").and_then(Value::as_u64) }).collect())
}

fn mutations_of(value: &Value) -> Vec<Mutation> {
    value.as_array().map(|a| a.iter().map(|m| Mutation { name: m["name"].as_str().unwrap().into(), apply: strs(&m["apply"]), test: m.get("test").map(strs) }).collect()).unwrap_or_default()
}

/// One scenario, run here as the oracle ran it there: what to compare.
#[cfg(unix)]
async fn replay(case: &Value, flags: &[String], fixed: &[(String, String)]) -> Value {
    let dir = tempfile::Builder::new().prefix("podcode-review-sandbox-").tempdir().unwrap();
    let base = std::fs::canonicalize(dir.path()).unwrap();
    let real_git = String::from_utf8(std::process::Command::new("/bin/sh").args(["-c", "command -v git"]).output().unwrap().stdout).unwrap().trim().to_string();
    let scratch = Scratch { base: base.clone(), real_git: real_git.clone(), flags: flags.to_vec(), env: fixed.to_vec() };
    scratch.build(&case["steps"]);
    std::fs::create_dir(base.join("tmp")).unwrap();
    let bin = base.join("bin");
    std::fs::create_dir(&bin).unwrap();
    let calls = base.join("calls");
    let shim = bin.join("git");
    std::fs::write(&shim, format!("#!/bin/sh\n{{ pwd -P; for a in \"$@\"; do printf '%s\\037' \"$a\"; done; printf '\\036'; }} >> \"$SANDBOX_CALLS\"\nexec \"{real_git}\" \"$@\"\n")).unwrap();
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&shim, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    let feature = scratch.git(&["rev-parse", "feat"]).trim().to_string();
    let run = &case["run"];
    let sha = match run.get("sha").and_then(Value::as_str) {
        Some("short") => feature[..10].to_string(),
        Some(given) => given.to_string(),
        None => feature,
    };
    // This process's environment as the oracle's was: the fixed variables, the shim first on PATH, no identity.
    let mut env: Vec<(String, String)> = std::env::vars().filter(|(k, _)| !matches!(k.as_str(), "GIT_AUTHOR_NAME" | "GIT_AUTHOR_EMAIL" | "GIT_COMMITTER_NAME" | "GIT_COMMITTER_EMAIL" | "PATH" | "SANDBOX_CALLS")).collect();
    env.retain(|(k, _)| !fixed.iter().any(|(f, _)| f == k));
    env.extend(fixed.iter().cloned());
    env.push(("PATH".into(), format!("{}:{}", bin.display(), std::env::var("PATH").unwrap_or_default())));
    env.push(("SANDBOX_CALLS".into(), calls.to_string_lossy().into_owned()));
    let options = Options {
        repo: base.join("repo"),
        sha: sha.clone(),
        base: run.get("base").and_then(Value::as_str).map(String::from),
        node_modules: if run.get("nodeModules").and_then(Value::as_str) == Some("default") { None } else { Some(None) },
        checks: run.get("checks").and_then(checks_of),
        mutations: mutations_of(&run["mutations"]),
        tmp_root: Some(base.join("tmp")),
        env: run.get("env").map(pairs).unwrap_or_default(),
    };
    let answer = match review_sandbox(&options, &env).await {
        Ok(mut result) => {
            for check in result["checks"].as_array_mut().unwrap() {
                check["ms"] = json!(0);
            }
            serde_json::from_str(&scratch.mask(&result.to_string())).unwrap()
        }
        Err(error) => json!({ "error": scratch.mask(&error) }),
    };
    let recorded = std::fs::read_to_string(&calls).unwrap_or_default();
    let calls: Vec<Value> = recorded
        .split('\u{1e}')
        .filter(|c| !c.is_empty())
        .map(|call| {
            let (cwd, rest) = call.split_once('\n').unwrap();
            let mut args: Vec<&str> = rest.split('\u{1f}').collect();
            args.pop();
            json!({ "cwd": scratch.mask(cwd), "args": args.iter().map(|a| scratch.mask(a)).collect::<Vec<_>>() })
        })
        .collect();
    let lines = |text: String| -> Vec<String> { js::trim(&text).split('\n').map(String::from).collect() };
    json!({
        "name": case["name"],
        "steps": case["steps"],
        "run": case["run"],
        "answer": answer,
        "calls": calls,
        "sha": sha,
        "main": js::trim(&scratch.git(&["log", "-1", "--format=%H %P %s", "refs/heads/main"])),
        "refs": lines(scratch.git(&["for-each-ref", "--format=%(refname) %(objectname)"])),
        "worktrees": lines(scratch.git(&["worktree", "list", "--porcelain"])).into_iter().filter(|l| l.starts_with("worktree ")).map(|l| scratch.mask(&l)).collect::<Vec<_>>(),
        "status": js::trim(&scratch.git(&["status", "--porcelain"])),
        "tmp": scratch.list(&base.join("tmp"), ""),
    })
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn every_sandbox_typescript_ran_runs_the_same_here() {
    let cases = cases();
    let flags = strs(&cases["flags"]);
    let fixed = pairs(&cases["env"]);
    let scenarios = cases["scenarios"].as_array().unwrap();
    assert_eq!(scenarios.len(), 15);
    for case in scenarios {
        let here = replay(case, &flags, &fixed).await;
        assert_eq!(here, *case, "{}", case["name"]);
    }
}

#[test]
fn test_counts_reads_the_last_summary_of_either_reporter() {
    assert_eq!(test_counts("no summary"), None);
    assert_eq!(test_counts("ℹ tests 3\nℹ pass 2\nℹ fail 1\n"), Some(json!({ "tests": 3, "pass": 2, "fail": 1, "skipped": 0 })));
    assert_eq!(test_counts("# tests 2\n# pass 2\n# tests 5  \r\n# pass 4\n# skipped 1"), Some(json!({ "tests": 5, "pass": 4, "fail": 0, "skipped": 1 })));
    assert_eq!(test_counts("x # tests 3\n"), None, "only at a line's start");
}

#[test]
fn names_shas_and_bases_are_checked_as_typescript_checks_them() {
    assert_eq!(safe_name("missing/one"), "missing-one");
    assert_eq!(safe_name("a  b//c"), "a-b-c");
    assert_eq!(safe_name("ü"), "-");
    assert_eq!(safe_name(""), "check");
    assert_eq!(safe_name(&"x".repeat(80)).len(), 60);
    assert!(is_sha("abc1234") && is_sha(&"A".repeat(40)) && !is_sha("abc123") && !is_sha(&"a".repeat(41)) && !is_sha("--output"));
    assert!(is_base("main") && is_base("origin/feat-x") && is_base("_x") && !is_base("-x") && !is_base("/x") && !is_base("") && !is_base("a b"));
}

/// The deliberate difference: once the command exits, what it left running in its group is killed and
/// its exit stands (TypeScript waited for the output to close, so this was a timeout there). Nothing of
/// the group survives: the leftover's own pid is gone when run() returns.
#[cfg(unix)]
#[tokio::test]
async fn what_a_command_left_running_does_not_hold_its_result_or_outlive_it() {
    let dir = tempfile::tempdir().unwrap();
    let started = Instant::now();
    let command = strings(&["sh", "-c", "(sleep 37; echo late) & echo $! > leftover.pid; echo done; exit 4"]);
    let env: Vec<(String, String)> = std::env::vars().collect();
    let log = dir.path().join("x.log");
    let r = run(dir.path(), &command, 60_000, &env, Some(&log)).await;
    assert!(started.elapsed() < Duration::from_secs(10), "not held by the leftover: {:?}", started.elapsed());
    assert_eq!((r.code, r.timed_out, r.error), (Some(4), false, None));
    assert_eq!(std::fs::read_to_string(log).unwrap(), "done\n");
    let pid: i32 = std::fs::read_to_string(dir.path().join("leftover.pid")).unwrap().trim().parse().unwrap();
    let mut gone = false;
    for _ in 0..100 {
        // SAFETY: signal 0 only asks whether the process exists.
        if unsafe { libc::kill(pid, 0) } != 0 {
            gone = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(gone, "the leftover {pid} outlived run()");
}

/// Output held open by a process outside the group (it left with setsid, or inherited the pipe from a
/// spawn on another thread): run() reads it for the drain only, then returns with the command's exit.
#[cfg(unix)]
#[tokio::test]
async fn output_held_outside_the_group_is_read_for_the_drain_only() {
    let dir = tempfile::tempdir().unwrap();
    let started = Instant::now();
    let command = strings(&["sh", "-c", "perl -e 'use POSIX; POSIX::setsid(); open(my $f, \">\", \"escaped.pid\"); print $f $$; close $f; sleep 30' & sleep 0.2; echo done; exit 3"]);
    let env: Vec<(String, String)> = std::env::vars().collect();
    let r = run(dir.path(), &command, 60_000, &env, None).await;
    let elapsed = started.elapsed();
    if let Ok(pid) = std::fs::read_to_string(dir.path().join("escaped.pid")) {
        // SAFETY: kill(2) on the process this test started.
        unsafe { libc::kill(pid.trim().parse().unwrap_or(0), libc::SIGKILL) };
    }
    assert!(elapsed < DRAIN + Duration::from_secs(3), "held {elapsed:?}");
    assert_eq!((r.code, r.timed_out, r.out.as_str()), (Some(3), false, "done\n"));
}

/// ACH-433: a repository named by a link is read in the folder it resolves to; one that is not there
/// stays as named, so its refusal is unchanged.
#[cfg(unix)]
#[test]
fn a_repository_named_by_a_link_is_read_where_it_resolves() {
    let scratch = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(scratch.path()).unwrap();
    let project = root.join("project");
    std::fs::create_dir_all(&project).unwrap();
    std::os::unix::fs::symlink(&project, root.join("link")).unwrap();
    assert_eq!(super::resolve(&root.join("link")), project);
    assert_eq!(super::resolve(&root.join("nowhere")), root.join("nowhere"));
}
