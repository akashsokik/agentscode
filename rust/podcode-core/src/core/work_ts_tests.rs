//! tests/work.test.ts, ported (R14 final, ACH-561): the Work view on real repositories, through the
//! core's own Work service (view, changes, diff, cleanup) on a data folder the test makes. Each test
//! names the lines it carries; tests/fixtures/r14-reference/ach561-ledger.json maps every assertion.
//! The fixtures are the original's, command for command.
#![cfg(unix)]

use super::*;
use std::path::PathBuf;
use std::process::Command;

fn git_command(cwd: &Path, args: &[&str]) -> Command {
    let mut command = Command::new("git");
    command.args(["-c", "init.defaultBranch=main", "-c", "core.hooksPath=/dev/null"]).args(args).current_dir(cwd);
    for name in ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"] { command.env_remove(name); }
    command
        .env("GIT_AUTHOR_NAME", "T").env("GIT_AUTHOR_EMAIL", "t@example.com").env("GIT_COMMITTER_NAME", "T").env("GIT_COMMITTER_EMAIL", "t@example.com")
        .env("GIT_CONFIG_GLOBAL", "/dev/null").env("GIT_CONFIG_NOSYSTEM", "1");
    command
}

/// git in `cwd`, as the original's `git`: its trimmed output, or its failure.
pub(super) fn try_git(cwd: &Path, args: &[&str]) -> Result<String, String> {
    let out = git_command(cwd, args).output().expect("git runs");
    if out.status.success() { Ok(String::from_utf8_lossy(&out.stdout).trim().to_string()) } else { Err(String::from_utf8_lossy(&out.stderr).into_owned()) }
}

pub(super) fn git(cwd: &Path, args: &[&str]) -> String {
    try_git(cwd, args).unwrap_or_else(|e| panic!("git {args:?} in {}: {e}", cwd.display()))
}

pub(super) fn commit(cwd: &Path, file: &str, text: &str, message: &str) -> String {
    let at = cwd.join(file);
    std::fs::create_dir_all(at.parent().unwrap()).unwrap();
    std::fs::write(at, text).unwrap();
    git(cwd, &["add", "-A"]);
    git(cwd, &["commit", "-q", "-m", message]);
    git(cwd, &["rev-parse", "HEAD"])
}

pub(super) fn merge(cwd: &Path, branch: &str, message: &str) -> String {
    git(cwd, &["merge", "-q", "--no-ff", branch, "-m", message]);
    git(cwd, &["rev-parse", "HEAD"])
}

pub(super) struct World {
    _tmp: tempfile::TempDir,
    pub dir: PathBuf,
    pub repo: PathBuf,
    pub base: String,
}

/// setup() (work.test.ts:26-49): a project with a GitHub-like remote: feat/a and feat/b merged and
/// pushed, feat/c merged, not pushed.
pub(super) fn setup() -> World {
    let tmp = tempfile::Builder::new().prefix("work-").tempdir().unwrap();
    let dir = std::fs::canonicalize(tmp.path()).unwrap();
    git(&dir, &["init", "-q", "--bare", "remote.git"]);
    git(&dir, &["clone", "-q", "remote.git", "app"]);
    let repo = std::fs::canonicalize(dir.join("app")).unwrap();
    let base = commit(&repo, "README.md", "app\n", "init");
    git(&repo, &["push", "-q", "origin", "main"]);
    for (branch, who) in [("feat/a", "Fen"), ("feat/b", "Cy")] {
        git(&repo, &["checkout", "-q", "-b", branch, "main"]);
        commit(&repo, &format!("{branch}.txt"), branch, &format!("work on {branch}"));
        git(&repo, &["checkout", "-q", "main"]);
        merge(&repo, branch, &format!("Merge {branch} ({who}): the work"));
    }
    git(&repo, &["push", "-q", "origin", "main"]);
    git(&repo, &["checkout", "-q", "-b", "feat/c", "main"]);
    commit(&repo, "c.txt", "c", "work on c");
    git(&repo, &["checkout", "-q", "main"]);
    merge(&repo, "feat/c", "Merge feat/c (Fen, Ada): more work");
    git(&repo, &["branch", "backup/pre-x", "main"]);
    git(&repo, &["branch", "feat/fresh", "main"]); // made from main, never used
    World { _tmp: tmp, dir, repo, base }
}

/// service(dir, agents, messages) (work.test.ts:51-53): the Work service over `<dir>/data`, with these
/// agents and messages and the project "p1" at `<dir>/app`. The original's knownRef said every id is
/// known; here the decisions a task names exist (ACH-D7, ACH-D2, ACH-D15, ACH-D14), in a second project.
pub(super) struct Svc {
    core: Arc<Runtime>,
    inner: Arc<Inner>,
}

pub(super) fn service(world: &World, agents: Value, messages: Value) -> Svc {
    let data = world.dir.join("data");
    std::fs::create_dir_all(&data).unwrap();
    let refs = data.join("projects").join("ACH");
    if !refs.exists() {
        std::fs::create_dir_all(&refs).unwrap();
        let entry = |n: u32| format!("## ACH-D{n}  Decision {n}\n- decided by: Fen\n- date: 2026-11-08\n- why:\n- status: active\n- links:\n\nBody.\n");
        std::fs::write(refs.join("decisions.md"), format!("# Decisions (ACH)\n\n{}", [2, 7, 14, 15].map(entry).join("\n"))).unwrap();
    }
    let state = json!({
        "projects": [
            { "id": "p1", "name": "app", "path": world.repo, "code": "APP" },
            { "id": "p2", "name": "harness", "path": world.dir.join("harness"), "code": "ACH" },
        ],
        "agents": agents,
        "messages": messages,
    });
    std::fs::write(data.join("state.json"), state.to_string()).unwrap();
    let issues = Arc::new(super::super::issues::IssuesService::default());
    let links = Arc::new(IssueLinksService::new(issues.clone()));
    let work = WorkViewService::new(links.clone());
    let inner = work.inner.clone();
    let core = Runtime::boot(&data, vec![issues, links, Arc::new(work)]).expect("the core boots on the test's data folder");
    Svc { core, inner }
}

impl Svc {
    /// `svc.project(project, fresh)`: the project's row.
    pub async fn project(&self, fresh: bool) -> Value {
        self.inner.view(&self.core, Some("p1"), fresh).await.expect("the view")["projects"][0].clone()
    }
    pub async fn changes(&self, kind: &str, id: &str) -> Result<Value, (u16, String)> {
        self.inner.inspect(&self.core, "p1", kind, id, None).await.map(|text| serde_json::from_str(&text).unwrap())
    }
    pub async fn diff(&self, kind: &str, id: &str, file: &str) -> Result<Value, (u16, String)> {
        self.inner.inspect(&self.core, "p1", kind, id, Some(file)).await.map(|text| serde_json::from_str(&text).unwrap())
    }
    pub async fn cleanup(&self, body: Value) -> Result<Value, (u16, String)> {
        self.inner.cleanup(&self.core, body).await.map(|text| serde_json::from_str(&text).unwrap())
    }
}

impl Drop for Svc {
    fn drop(&mut self) { self.core.shutdown(); }
}

fn strs(value: &Value) -> Vec<String> {
    value.as_array().map(|list| list.iter().map(|v| v.as_str().unwrap_or_default().to_string()).collect()).unwrap_or_default()
}

fn find<'a>(list: &'a Value, test: impl Fn(&Value) -> bool) -> Option<&'a Value> {
    list.as_array().and_then(|l| l.iter().find(|v| test(v)))
}

fn by_branch<'a>(view: &'a Value, branch: &str) -> &'a Value {
    find(&view["merged"], |m| m["branch"] == branch).unwrap_or_else(|| panic!("{branch} in the merged list: {}", view["merged"]))
}

/// work.test.ts:116-155.
#[tokio::test(flavor = "multi_thread")]
async fn merges_come_from_mains_record_with_who_reviewer_and_task_pushed_is_origins_main_as_last_fetched() {
    let w = setup();
    let messages = json!([
        { "id": "d1", "conversationId": "c1", "fromAgentId": "s", "fromName": "SuperAgent", "toAgentId": "fen", "toName": "Fen", "text": "IMPLEMENTATION: build feat/a per ACH-D7", "delegation": { "kind": "implementation", "task": "Build feat/a per ACH-D7.\n\nDecisions in force that may apply: ACH-D2", "acceptanceCriteria": "ok" }, "ts": 1, "status": "delivered", "expectsReply": true },
        { "id": "r1", "conversationId": "c2", "replyTo": "d2", "fromAgentId": "rhea", "fromName": "Rhea", "toAgentId": "s", "toName": "SuperAgent", "text": "REVIEW RESULT: PASSED feat/a", "report": { "outcome": "passed", "summary": "APPROVED feat/a", "evidence": "x" }, "ts": 2, "status": "delivered", "expectsReply": false },
    ]);
    let agents = json!([{ "id": "fen", "name": "Fen", "role": "dev", "status": "idle", "worktree": null }, { "id": "rhea", "name": "Rhea", "role": "reviewer", "status": "idle", "worktree": null }]);
    let view = service(&w, agents, messages).project(false).await;
    assert_eq!(view["defaultBranch"], "main");
    assert_eq!(view["remote"], "origin/main");
    assert_eq!(view["notPushed"], 1, "the feat/c merge is local only");
    let mut branches: Vec<String> = view["merged"].as_array().unwrap().iter().map(|m| m["branch"].as_str().unwrap().to_string()).collect();
    branches.sort();
    assert_eq!(branches, ["feat/a", "feat/b", "feat/c"]);
    assert_eq!(by_branch(&view, "feat/a")["pushed"], true);
    assert_eq!(by_branch(&view, "feat/b")["pushed"], true);
    assert_eq!(by_branch(&view, "feat/c")["pushed"], false);
    assert_eq!(by_branch(&view, "feat/a")["agentIds"], json!(["fen"]), "who, from the merge message");
    assert_eq!(by_branch(&view, "feat/a")["reviewer"], "Rhea", "the passing review names it");
    assert_eq!(by_branch(&view, "feat/a")["conversationId"], "c1");
    assert_eq!(by_branch(&view, "feat/a")["refs"], json!(["ACH-D7"]), "the task's own decision, not the appended list");
    assert_eq!(by_branch(&view, "feat/c")["names"], json!(["Fen", "Ada"]));
    assert_eq!(by_branch(&view, "feat/a")["rewritten"], false);
    // The graph: main and its merged branches in lanes, newest first; HEAD, the local main, and GitHub's main where it is.
    let top = &view["graph"][0];
    assert_eq!(top["merge"], true);
    assert_eq!(top["head"], true, "the checked-out commit");
    assert_eq!(find(&top["refs"], |r| r["name"] == "main"), Some(&json!({ "kind": "local", "name": "main" })), "GitHub's main is not here yet");
    assert!(find(&top["refs"], |r| r["name"] == "backup/pre-x").is_some(), "other branches here are pills too");
    assert_eq!(top["key"], "main");
    assert_eq!(top["lane"], 0);
    let pushed_tip = find(&view["graph"], |c| find(&c["refs"], |r| r["kind"] == "remote" && r["name"] == "origin/main").is_some()).expect("origin/main's commit");
    assert_eq!(pushed_tip["names"], json!(["Cy"]), "the feat/b merge, where origin/main is, named from the record");
    let side_commit = find(&view["graph"], |c| c["subject"] == "work on c").expect("feat/c's commit");
    assert_eq!(side_commit["lane"], 1, "a merged branch's own commit sits in its lane");
    assert_eq!(side_commit["key"], "Fen", "that lane is the merge's author's");
    assert_eq!(view["laneOwners"]["Fen"], "fen");
    assert_eq!(view["graphLanes"], 2);
    assert!(view["graph"].as_array().unwrap().len() <= 20);
    assert!(find(&view["graphEdges"], |e| e["lane"] == 1 && e["key"] == "Fen").is_some());
}

/// work.test.ts:157-177.
#[tokio::test(flavor = "multi_thread")]
async fn an_open_branch_is_drawn_on_top_of_main_in_its_owners_lane_a_local_branch_and_its_github_copy_share_a_pill() {
    let w = setup();
    git(&w.repo, &["push", "-q", "origin", "main"]);
    let home = w.dir.join("data").join("agents").join("fen").join("workspace");
    std::fs::create_dir_all(&home).unwrap();
    let wt = home.join("wt-open");
    git(&w.repo, &["worktree", "add", "-q", "-b", "feat/open", wt.to_str().unwrap(), "main"]);
    commit(&wt, "o1.txt", "1", "open one");
    commit(&wt, "o2.txt", "2", "open two");
    git(&w.repo, &["tag", "v1.0", "main"]);
    let agents = json!([{ "id": "fen", "name": "Fen", "role": "dev", "status": "idle", "worktree": null }]);
    let view = service(&w, agents, json!([])).project(true).await;
    let top: Vec<Value> = view["graph"].as_array().unwrap()[..2].iter().map(|c| json!([c["subject"], c["lane"], c["key"]])).collect();
    assert_eq!(json!(top), json!([["open two", 1, "Fen"], ["open one", 1, "Fen"]]), "to the right of main");
    assert_eq!(view["graph"][2]["lane"], 0, "main keeps lane 0");
    assert_eq!(view["graph"][0]["refs"], json!([{ "kind": "local", "name": "feat/open" }]));
    let main = &view["graph"][2];
    assert_eq!(main["head"], true);
    assert_eq!(find(&main["refs"], |r| r["name"] == "main"), Some(&json!({ "kind": "local", "name": "main", "remote": "origin/main" })), "one pill for main and its GitHub copy");
    assert_eq!(main["refs"].as_array().unwrap().last(), Some(&json!({ "kind": "tag", "name": "v1.0" })), "tags last");
    assert!(find(&main["refs"], |r| r["kind"] == "remote").is_none(), "no separate GitHub pill");
}

/// work.test.ts:251-278.
#[tokio::test(flavor = "multi_thread")]
async fn after_main_is_rewritten_merges_still_count_by_record_same_files_map_to_the_new_commit_a_folded_one_has_none() {
    let w = setup();
    let svc = service(&w, json!([]), json!([]));
    let before = svc.project(false).await;
    let original = |branch: &str| by_branch(&before, branch)["originalHash"].as_str().unwrap().to_string();
    // Rewrite: feat/a's merge becomes one commit with the same files; feat/b and feat/c fold into one.
    let tree_a = git(&w.repo, &["rev-parse", &format!("{}^{{tree}}", original("feat/a"))]);
    let tree_c = git(&w.repo, &["rev-parse", &format!("{}^{{tree}}", original("feat/c"))]);
    let new_a = git(&w.repo, &["commit-tree", &tree_a, "-p", &w.base, "-m", "A"]);
    let new_bc = git(&w.repo, &["commit-tree", &tree_c, "-p", &new_a, "-m", "B and C"]);
    git(&w.repo, &["update-ref", "refs/heads/main", &new_bc]);
    git(&w.repo, &["reset", "-q", "--hard", "main"]);
    // git forgets the old commits: no reflog, no unreachable objects.
    git(&w.repo, &["reflog", "expire", "--expire=now", "--all"]);
    git(&w.repo, &["gc", "-q", "--prune=now"]);
    assert!(try_git(&w.repo, &["merge-base", "--is-ancestor", "feat/a", "main"]).is_err(), "git no longer sees feat/a as merged");
    drop(svc);

    let after = service(&w, json!([]), json!([])).project(true).await;
    assert_eq!(by_branch(&after, "feat/a")["hash"], json!(new_a), "same files: the rewritten commit");
    assert_eq!(by_branch(&after, "feat/a")["rewritten"], true);
    assert_eq!(by_branch(&after, "feat/b")["hash"], Value::Null, "folded in with feat/c: no commit of its own");
    assert_eq!(by_branch(&after, "feat/c")["hash"], json!(new_bc));
    assert_eq!(find(&after["graph"], |c| c["hash"] == json!(new_a)).map(|c| strs(&c["names"]).join(",")), Some("Fen".to_string()), "the graph labels the rewritten commit from the record");
    // Cleanup still knows these branches are merged, by record.
    let mut names: Vec<String> = after["cleanup"]["branches"].as_array().unwrap().iter().map(|b| format!("{}:{}", b["name"].as_str().unwrap(), b["by"].as_str().unwrap())).collect();
    names.sort();
    assert_eq!(names, ["feat/a:record", "feat/b:record", "feat/c:record"]);
}
