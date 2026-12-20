//! Literal reviewSandbox.test.ts fixtures: real scratch git trees and Node tests.
//! These commands run only inside temporary repositories, never the live app.
use crate::review_sandbox::{self, Check, Mutation, Options};
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
};

const LIB: &str = "export function add(a, b) {\n  return a + b;\n}\n";
const LIB_TEST: &str = "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../lib.mjs';\ntest('add', () => assert.equal(add(2, 3), 5));\n";
fn strings(v: &[&str]) -> Vec<String> {
    v.iter().map(|s| s.to_string()).collect()
}
fn suite() -> Check {
    Check {
        name: "suite".into(),
        command: strings(&["node", "--test"]),
        timeout_ms: Some(60_000),
    }
}
fn write(root: &Path, name: &str, text: &str) {
    let p = root.join(name);
    fs::create_dir_all(p.parent().unwrap()).unwrap();
    fs::write(p, text).unwrap();
}
fn git(repo: &Path, args: &[&str]) -> String {
    let mut cmd = Command::new("git");
    cmd.current_dir(repo).args([
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.hooksPath=/dev/null",
    ]);
    for key in crate::run_check::GIT_REPO_ENV.iter().chain(&[
        "GIT_AUTHOR_NAME",
        "GIT_AUTHOR_EMAIL",
        "GIT_COMMITTER_NAME",
        "GIT_COMMITTER_EMAIL",
    ]) {
        cmd.env_remove(key);
    }
    let out = cmd
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8(out.stdout).unwrap().trim().to_owned()
}
struct Project {
    _root: tempfile::TempDir,
    repo: PathBuf,
    sha: String,
    tmp: PathBuf,
    before: [String; 3],
}
impl Project {
    fn new(feature: impl FnOnce(&Path)) -> Self {
        let root = tempfile::tempdir().unwrap();
        let repo = root.path().join("repo");
        fs::create_dir(&repo).unwrap();
        git(&repo, &["init", "-q", "-b", "main"]);
        // LF in the checkouts the sandbox makes: Git for Windows sets core.autocrlf in its system config,
        // and the mutations edit the text as written (ACH-601).
        git(&repo, &["config", "core.autocrlf", "false"]);
        write(&repo, "lib.mjs", LIB);
        write(&repo, "tests/lib.test.mjs", LIB_TEST);
        git(&repo, &["add", "-A"]);
        git(&repo, &["commit", "-qm", "base"]);
        git(&repo, &["checkout", "-qb", "feat"]);
        feature(&repo);
        git(&repo, &["add", "-A"]);
        git(&repo, &["commit", "-qm", "feature"]);
        let sha = git(&repo, &["rev-parse", "HEAD"]);
        git(&repo, &["checkout", "-q", "main"]);
        write(&repo, "NOTES.md", "Main moved on.\n");
        git(&repo, &["add", "-A"]);
        git(&repo, &["commit", "-qm", "main moves"]);
        let before = [
            git(&repo, &["rev-parse", "HEAD"]),
            git(&repo, &["branch", "--show-current"]),
            git(&repo, &["branch", "--list"]),
        ];
        let tmp = root.path().join("tmp");
        fs::create_dir(&tmp).unwrap();
        Self {
            _root: root,
            repo,
            sha,
            tmp,
            before,
        }
    }
    fn options(&self) -> Options {
        Options {
            repo: self.repo.clone(),
            sha: self.sha.clone(),
            node_modules: Some(None),
            checks: Some(vec![suite()]),
            tmp_root: Some(self.tmp.clone()),
            ..Default::default()
        }
    }
    fn untouched(&self) {
        assert_eq!(git(&self.repo, &["rev-parse", "HEAD"]), self.before[0]);
        assert_eq!(
            git(&self.repo, &["branch", "--show-current"]),
            self.before[1]
        );
        assert_eq!(git(&self.repo, &["branch", "--list"]), self.before[2]);
        assert_eq!(git(&self.repo, &["status", "--porcelain"]), "");
        assert_eq!(
            git(&self.repo, &["worktree", "list", "--porcelain"])
                .lines()
                .filter(|l| l.starts_with("worktree "))
                .count(),
            1
        );
    }
}
async fn check(options: &Options) -> Value {
    review_sandbox::review_sandbox(options, &std::env::vars().collect::<Vec<_>>())
        .await
        .unwrap()
}

#[tokio::test]
async fn merged_tree_runs_the_branch_only_test_and_keeps_logs_not_worktrees() {
    let p = Project::new(|repo| {
        write(
            repo,
            "lib.mjs",
            &format!("{LIB}export function mul(a, b) {{\n  return a * b;\n}}\n"),
        );
        write(repo,"tests/mul.test.mjs","import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { mul } from '../lib.mjs';\ntest('mul only on the branch', () => assert.equal(mul(2, 3), 6));\n");
    });
    let mut options = p.options();
    options.sha = p.sha[..10].into();
    let result = check(&options).await;
    assert!(result.get("error").is_none());
    assert_eq!(result["sha"], p.sha);
    assert_eq!(result["baseSha"], git(&p.repo, &["rev-parse", "main"]));
    assert_eq!(result["merged"], true);
    assert_eq!(result["conflicts"], json!([]));
    assert_eq!(
        result["tree"],
        git(&p.repo, &["merge-tree", "--write-tree", "main", &p.sha])
    );
    let suite = &result["checks"][0];
    assert_eq!(suite["exitCode"], 0);
    assert_eq!(
        suite["counts"],
        json!({"tests":2,"pass":2,"fail":0,"skipped":0})
    );
    assert!(fs::read_to_string(suite["log"].as_str().unwrap())
        .unwrap()
        .contains("mul only on the branch"));
    assert_eq!(result["ok"], true);
    let logs = Path::new(result["logs"].as_str().unwrap());
    assert!(logs.join("merge.log").exists());
    assert!(!logs.parent().unwrap().join("merged").exists());
    p.untouched();
}
#[tokio::test]
async fn merge_conflicts_return_paths_without_running_checks() {
    let p = Project::new(|repo| write(repo, "lib.mjs", &LIB.replace("a + b", "b + a")));
    write(&p.repo, "lib.mjs", &LIB.replace("a + b", "a + b + 0"));
    git(&p.repo, &["commit", "-qam", "main changes add"]);
    let result = check(&p.options()).await;
    assert_eq!(result["merged"], false);
    assert_eq!(result["conflicts"], json!(["lib.mjs"]));
    assert_eq!(result["tree"], Value::Null);
    assert_eq!(result["checks"], json!([]));
    assert_eq!(result["ok"], false);
    assert!(result.get("error").is_none());
    assert_eq!(git(&p.repo, &["status", "--porcelain"]), "");
    assert_eq!(
        git(&p.repo, &["worktree", "list", "--porcelain"])
            .lines()
            .filter(|l| l.starts_with("worktree "))
            .count(),
        1
    );
}
#[tokio::test]
async fn a_failed_suite_preserves_counts_and_runs_the_next_check() {
    let p = Project::new(|repo| write(repo, "lib.mjs", &LIB.replace("a + b", "a - b")));
    let mut options = p.options();
    options.checks.as_mut().unwrap().push(Check {
        name: "lint".into(),
        command: strings(&["node", "-e", "process.exit(0)"]),
        timeout_ms: None,
    });
    let result = check(&options).await;
    assert_eq!(result["merged"], true);
    assert_eq!(result["checks"][0]["exitCode"], 1);
    assert_eq!(
        result["checks"][0]["counts"],
        json!({"tests":1,"pass":0,"fail":1,"skipped":0})
    );
    assert_eq!(result["checks"][1]["exitCode"], 0);
    assert_eq!(result["ok"], false);
    p.untouched();
}
#[tokio::test]
async fn mutations_are_undone_between_tests_and_do_not_decide_ok() {
    let p = Project::new(|repo| write(repo, "README.md", "Docs.\n"));
    let edit = |from: &str, to: &str| {
        strings(&["node","-e",&format!("const fs = require('fs'); fs.writeFileSync('lib.mjs', fs.readFileSync('lib.mjs', 'utf8').replace({}, {}));",json!(from),json!(to))])
    };
    let mut options = p.options();
    options.mutations = vec![
        Mutation {
            name: "swap the operator".into(),
            apply: edit("a + b", "a * b"),
            test: None,
        },
        Mutation {
            name: "rename a parameter".into(),
            apply: edit(
                "(a, b) {\n  return a + b",
                "(x, b) {\n  const a = x;\n  return a + b",
            ),
            test: None,
        },
        Mutation {
            name: "nothing".into(),
            apply: strings(&["node", "-e", "0"]),
            test: None,
        },
        Mutation {
            name: "after the undo".into(),
            apply: edit("return", "return  "),
            test: Some(suite().command),
        },
    ];
    let result = check(&options).await;
    let rows: Vec<_> = result["mutations"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| json!([m["name"], m["applied"], m["caught"]]))
        .collect();
    assert_eq!(
        rows,
        vec![
            json!(["swap the operator", true, true]),
            json!(["rename a parameter", true, false]),
            json!(["nothing", false, false]),
            json!(["after the undo", true, false])
        ]
    );
    assert_eq!(result["ok"], true);
    p.untouched();
}
#[cfg(unix)]
#[tokio::test]
async fn modules_are_linked_without_nesting_and_build_variables_are_removed() {
    let p = Project::new(|repo| write(repo, "README.md", "Docs.\n"));
    let modules = p._root.path().join("modules");
    fs::create_dir(&modules).unwrap();
    let mut options = p.options();
    options.node_modules = Some(Some(modules.clone()));
    options.env = vec![("REVIEW_MARK".into(), "yes".into())];
    options.checks=Some(vec![Check{name:"look".into(),command:strings(&["node","-e","const fs = require('fs'); console.log(fs.readlinkSync('node_modules'), process.env.PODCODE_NEW_BUILD ?? 'unset', process.env.REVIEW_MARK)"]),timeout_ms:None}]);
    let mut env = std::env::vars().collect::<Vec<_>>();
    env.push(("PODCODE_NEW_BUILD".into(), "/tmp/should-not-leak".into()));
    let result = review_sandbox::review_sandbox(&options, &env)
        .await
        .unwrap();
    assert_eq!(result["checks"][0]["exitCode"], 0);
    assert_eq!(
        fs::read_to_string(result["checks"][0]["log"].as_str().unwrap())
            .unwrap()
            .trim(),
        format!("{} unset yes", modules.display())
    );
    assert!(!modules.join("node_modules").exists());
    p.untouched();
}
#[test]
fn reporter_counts_and_default_check_commands_are_preserved() {
    assert_eq!(
        review_sandbox::test_counts(
            "ℹ tests 12\nℹ suites 0\nℹ pass 10\nℹ fail 1\nℹ cancelled 0\nℹ skipped 1\n"
        ),
        Some(json!({"tests":12,"pass":10,"fail":1,"skipped":1}))
    );
    assert_eq!(
        review_sandbox::test_counts("# tests 3\n# pass 3\n# fail 0\n"),
        Some(json!({"tests":3,"pass":3,"fail":0,"skipped":0}))
    );
    assert_eq!(review_sandbox::test_counts("no summary"), None);
    let defaults = review_sandbox::default_checks();
    assert_eq!(
        defaults.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(),
        ["typecheck", "suite", "bundle-guard"]
    );
    assert_eq!(
        defaults[0].command,
        strings(&[
            "node",
            "scripts/heavy.mjs",
            "suite",
            "--",
            "npm",
            "run",
            "-s",
            "typecheck:now",
            "--"
        ])
    );
    assert_eq!(
        defaults[1].command,
        strings(&[
            "node",
            "scripts/heavy.mjs",
            "suite",
            "--",
            "npm",
            "run",
            "-s",
            "test:now",
            "--"
        ])
    );
    assert!(regex::Regex::new(r"^node scripts/heavy\.mjs build -- sh -c node scripts/bundle-guard\.mjs pre && npx vite build --outDir out/sandbox-dist .*&& node scripts/bundle-guard\.mjs post out/sandbox-dist$").unwrap().is_match(&defaults[2].command.join(" ")));
}

#[tokio::test]
async fn failed_commands_time_out_validate_before_git_and_leave_no_worktree() {
    let p = Project::new(|repo| write(repo, "README.md", "Docs.\n"));
    let mut options = p.options();
    options.checks = Some(vec![
        Check {
            name: "missing".into(),
            command: strings(&["/nonexistent/podcode-check"]),
            timeout_ms: None,
        },
        Check {
            name: "slow".into(),
            command: strings(&["node", "-e", "setTimeout(() => {}, 60_000)"]),
            timeout_ms: Some(400),
        },
    ]);
    let result = check(&options).await;
    assert_eq!(
        result["checks"]
            .as_array()
            .unwrap()
            .iter()
            .map(|c| json!([c["name"], c["exitCode"], c["timedOut"]]))
            .collect::<Vec<_>>(),
        vec![json!(["missing", null, false]), json!(["slow", null, true])]
    );
    assert!(result["checks"][0]["error"]
        .as_str()
        .unwrap()
        .contains("ENOENT"));
    assert!(result["checks"][1]["error"]
        .as_str()
        .unwrap()
        .contains("Timed out"));
    assert!(result["checks"][1]["ms"].as_f64().unwrap() < 15_000.0);
    assert_eq!(result["ok"], false);
    p.untouched();
    // Rust's Check contains an owned Vec, so a JS command getter cannot throw here.
    // Exercise the native rejected-command path as well; it must leave the tree clean.
    options.checks = Some(vec![Check {
        name: "empty".into(),
        command: vec![],
        timeout_ms: None,
    }]);
    let empty = check(&options).await;
    assert_eq!(empty["ok"], false);
    assert_eq!(empty["checks"][0]["error"], "The command is empty.");
    p.untouched();
    let folders = || {
        fs::read_dir(&p.tmp)
            .unwrap()
            .filter(|e| {
                e.as_ref()
                    .unwrap()
                    .file_name()
                    .to_string_lossy()
                    .starts_with("review-sandbox-")
            })
            .count()
    };
    let made = folders();
    for sha in [
        "-c".into(),
        "--output=/tmp/x".into(),
        "abc".into(),
        "g".repeat(40),
        format!("{}0", p.sha),
    ] {
        let mut invalid = p.options();
        invalid.sha = sha;
        let error = review_sandbox::review_sandbox(&invalid, &std::env::vars().collect::<Vec<_>>())
            .await
            .unwrap_err();
        assert!(error.contains("7 to 40 hex"));
    }
    let mut invalid = p.options();
    invalid.base = Some("--upload-pack=x".into());
    assert!(
        review_sandbox::review_sandbox(&invalid, &std::env::vars().collect::<Vec<_>>())
            .await
            .unwrap_err()
            .contains("Not a branch or commit")
    );
    assert_eq!(folders(), made);
    p.untouched();
    let mut missing = p.options();
    missing.sha = "deadbeefdeadbeef".into();
    assert!(check(&missing).await["error"]
        .as_str()
        .unwrap()
        .contains("is not a commit"));
    p.untouched();
}

#[cfg(unix)]
#[tokio::test]
async fn a_linked_repository_is_resolved_before_git_reads_it() {
    let root = tempfile::tempdir().unwrap();
    let root = fs::canonicalize(root.path()).unwrap();
    let repo = root.join("project");
    fs::create_dir(&repo).unwrap();
    let link = root.join("link");
    std::os::unix::fs::symlink(&repo, &link).unwrap();
    let result = check(&Options {
        repo: link,
        sha: "d".repeat(40),
        tmp_root: Some(root),
        ..Default::default()
    })
    .await;
    assert_eq!(
        result["error"],
        format!("{} is not a commit in {}.", "d".repeat(40), repo.display())
    );
}
