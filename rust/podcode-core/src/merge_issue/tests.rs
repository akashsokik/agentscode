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
