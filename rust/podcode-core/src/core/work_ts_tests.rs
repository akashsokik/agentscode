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

fn real(path: &Path) -> PathBuf {
    std::fs::canonicalize(path).unwrap_or_else(|e| panic!("{}: {e}", path.display()))
}

fn text(path: &Path) -> String { path.to_str().unwrap().to_string() }

fn has(list: &Value, test: impl Fn(&Value) -> bool) -> bool { find(list, test).is_some() }

fn names(list: &Value, key: &str) -> Vec<String> {
    list.as_array().map(|l| l.iter().map(|v| v[key].as_str().unwrap_or_default().to_string()).collect()).unwrap_or_default()
}

/// The cleanup folder whose real path is `path`.
fn folder<'a>(view: &'a Value, path: &Path) -> Option<&'a Value> {
    find(&view["cleanup"]["folders"], |f| f["path"].as_str().is_some_and(|p| std::fs::canonicalize(p).is_ok_and(|r| r == path)))
}

fn fen() -> Value { json!([{ "id": "fen", "name": "Fen", "role": "dev", "status": "idle", "worktree": null }]) }

fn none() -> Value { json!([]) }

// ---- small pieces -------------------------------------------------------------------------------

/// work.test.ts:57-69.
#[test]
fn only_read_only_git_commands_are_allowed_for_the_view() {
    use crate::work::text::is_read_only_git;
    let reads: [&[&str]; 11] = [
        &["reflog", "show", "refs/heads/main"], &["worktree", "list", "--porcelain"], &["rev-list", "--count", "a..b"], &["log", "-1"],
        &["status", "--porcelain"], &["rev-parse", "--show-toplevel"], &["merge-base", "--is-ancestor", "a", "b"], &["for-each-ref", "refs/heads"],
        &["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], &["merge-base", "a", "b"],
        &["diff", "--no-ext-diff", "--no-textconv", "--quiet", "a", "b", "--", "f"],
    ];
    for args in reads { assert!(is_read_only_git(args), "{}", args.join(" ")); }
    let writes: [&[&str]; 20] = [
        &["fetch"], &["pull"], &["push"], &["worktree", "remove", "x"], &["worktree", "prune"], &["worktree", "list"], &["branch", "-D", "x"], &["status"],
        &["merge-base", "--fork-point", "a"], &["diff", "a", "b"], &["diff", "--no-ext-diff", "--quiet", "a", "b"], &["reset", "--hard"], &["checkout", "x"], &["gc"], &["reflog", "expire"], &["log", "--output=/tmp/x"], &["update-ref", "x", "y"],
        &["symbolic-ref", "HEAD", "refs/heads/x"], &["symbolic-ref", "--short", "HEAD", "refs/remotes/x"], &["config", "x", "y"],
    ];
    for args in writes { assert!(!is_read_only_git(args), "{}", args.join(" ")); }
}

/// work.test.ts:71-74.
#[tokio::test]
async fn read_git_refuses_anything_that_is_not_a_read_before_git_runs() {
    use crate::work::git::read;
    let refused = |args: &'static [&'static str]| async move { read(args, Path::new("/")).await.expect_err("refused").0 };
    assert!(refused(&["fetch"]).await.to_lowercase().contains("not a read-only git command"));
    assert!(refused(&["branch", "-D", "main"]).await.to_lowercase().contains("not a read-only git command"));
}

/// The child of the test below: with a hook's GIT_DIR and GIT_INDEX_FILE in this process's own
/// environment from its start, the view's git reads the repository it is given. Does nothing unless
/// that test started it.
#[tokio::test]
async fn hook_child() {
    let Ok(repo) = std::env::var("PODCODE_TEST_HOOK_REPO") else { return };
    use crate::work::git::read;
    let dir = read(&["rev-parse", "--path-format=absolute", "--absolute-git-dir"], Path::new(&repo)).await.unwrap();
    let status = read(&["status", "--porcelain"], Path::new(&repo)).await.unwrap();
    println!("HOOK_RESULT {}", json!({ "dir": dir.out.trim(), "status": status.out.trim() }));
}

/// work.test.ts:76-100: started from a git hook (GIT_DIR and GIT_INDEX_FILE set when the process
/// starts), the view reads its own repository. A child process, as the original's: this test binary
/// again, running only `hook_child`, with the hook's variables in its environment.
#[test]
fn started_from_a_git_hook_the_view_reads_its_own_repository() {
    let tmp = tempfile::tempdir().unwrap();
    let victim = tmp.path().join("victim");
    std::fs::create_dir_all(&victim).unwrap();
    git(&victim, &["init", "-q"]);
    git(&victim, &["commit", "-q", "--allow-empty", "-m", "victim"]);
    let repo = tmp.path().join("own");
    std::fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-q"]);
    std::fs::write(repo.join("a.txt"), "a\n").unwrap();
    let index_before = std::fs::read(victim.join(".git").join("index")).unwrap();
    let out = Command::new(std::env::current_exe().unwrap())
        .args(["core_runtime::work_view::ts_tests::hook_child", "--exact", "--nocapture", "--test-threads=1"])
        .env("GIT_DIR", victim.join(".git"))
        .env("GIT_INDEX_FILE", victim.join(".git").join("index"))
        .env("PODCODE_TEST_HOOK_REPO", &repo)
        .output()
        .unwrap();
    let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
    let line = stdout.lines().find_map(|l| l.split("HOOK_RESULT ").nth(1)).unwrap_or_else(|| panic!("the child's answer: {stdout}\n{}", String::from_utf8_lossy(&out.stderr)));
    let answer: Value = serde_json::from_str(line).unwrap();
    assert_eq!(PathBuf::from(answer["dir"].as_str().unwrap()), real(&repo.join(".git")), "git ran on the folder it was given");
    assert_eq!(answer["status"], "?? a.txt");
    assert_eq!(std::fs::read(victim.join(".git").join("index")).unwrap(), index_before, "the hook's repository is untouched");
}

/// work.test.ts:102-114, its server lines (108 and 110): task ids and worktree lists parse safely.
/// The shared lines (mentionsBranch, namesInMergeSubject) stay in tests/work.test.ts.
#[test]
fn task_ids_and_worktree_lists_parse_safely() {
    assert_eq!(super::super::work_writer::task_refs("Build it per ACH-D15 and ACH-D14.\n\nDecisions in force that may apply (check with ref_get): ACH-D2 x; ACH-D1 y"), ["ACH-D15", "ACH-D14"]);
    let parsed = crate::work::text::parse_worktrees("worktree /r\nHEAD aaa\nbranch refs/heads/main\n\nworktree /w\nHEAD bbb\ndetached\nlocked\n\nworktree /gone\nHEAD ccc\nbranch refs/heads/x\nprunable gitdir file points to non-existent location\n");
    let rows: Vec<Value> = parsed.iter().map(|w| { let j = w.to_json(); json!([j["path"], j["branch"], j["locked"], j["prunable"]]) }).collect();
    assert_eq!(json!(rows), json!([["/r", "main", false, false], ["/w", null, true, false], ["/gone", "x", false, true]]));
}

// ---- merges, pushed ---------------------------------------------------------------------------------

/// work.test.ts:280-300.
#[tokio::test(flavor = "multi_thread")]
async fn a_branch_merged_through_another_branch_counts_as_merged_by_record_also_after_a_rewrite() {
    let w = setup();
    git(&w.repo, &["checkout", "-q", "-b", "feat/x", &w.base]);
    commit(&w.repo, "x.txt", "x", "work on x");
    git(&w.repo, &["checkout", "-q", "-b", "feat/y", "feat/x"]);
    commit(&w.repo, "y.txt", "y", "work on y");
    git(&w.repo, &["checkout", "-q", "main"]);
    merge(&w.repo, "feat/y", "Merge feat/y (Cy): x and y");
    let svc = service(&w, none(), none());
    svc.project(false).await;
    drop(svc);
    // Rewrite main to a single commit with the same files, and let git forget the old ones.
    let tree = git(&w.repo, &["rev-parse", "main^{tree}"]);
    let everything = git(&w.repo, &["commit-tree", &tree, "-p", &w.base, "-m", "everything"]);
    git(&w.repo, &["update-ref", "refs/heads/main", &everything]);
    git(&w.repo, &["reset", "-q", "--hard", "main"]);
    git(&w.repo, &["reflog", "expire", "--expire=now", "--all"]);
    let view = service(&w, none(), none()).project(true).await;
    let by = |name: &str| find(&view["cleanup"]["branches"], |b| b["name"] == name).map(|b| b["by"].clone());
    assert_eq!(by("feat/x"), Some(json!("record")), "feat/x went in through feat/y");
    assert_eq!(by("feat/y"), Some(json!("record")));
    assert!(!has(&view["inProgress"], |b| b["branch"] == "feat/x" || b["branch"] == "feat/y"));
}

/// work.test.ts:302-308.
#[tokio::test(flavor = "multi_thread")]
async fn pushed_nothing_local_only_means_everything_merged_is_on_github_rewritten_or_not() {
    let w = setup();
    git(&w.repo, &["push", "-q", "origin", "main"]);
    let view = service(&w, none(), none()).project(true).await;
    assert_eq!(view["notPushed"], 0);
    assert!(view["merged"].as_array().unwrap().iter().all(|m| m["pushed"] == true));
}

// ---- in progress and cleanup ----------------------------------------------------------------------

/// work.test.ts:312-333.
#[tokio::test(flavor = "multi_thread")]
async fn in_progress_ahead_and_behind_main_changes_last_commit_symlinks_are_not_work() {
    let w = setup();
    let wt = w.dir.join("data").join("agents").join("fen").join("workspace").join("wt-d");
    git(&w.repo, &["worktree", "add", "-q", "-b", "feat/d", &text(&wt), "main"]);
    commit(&wt, "d1.txt", "1", "d one");
    commit(&wt, "d2.txt", "2", "d two");
    commit(&w.repo, "main-only.txt", "m", "main moves on");
    std::fs::write(wt.join("d1.txt"), "changed").unwrap();
    std::fs::write(wt.join("new.txt"), "new").unwrap();
    std::os::unix::fs::symlink(&w.dir, wt.join("node_modules")).unwrap();
    let view = service(&w, fen(), none()).project(true).await;
    let d = find(&view["inProgress"], |b| b["branch"] == "feat/d").expect("feat/d in progress");
    assert_eq!(d["ahead"], 2);
    assert_eq!(d["behind"], 1);
    assert_eq!(d["changed"], 1);
    assert_eq!(d["untracked"], 1, "new.txt; the node_modules link is not counted");
    assert_eq!(d["last"]["subject"], "d two");
    assert_eq!(d["agentName"], "Fen", "owner from the folder being under its home");
    assert_eq!(d["state"], "open");
    assert_eq!(crate::work::worktrees::folder_changes("?? node_modules\n M a.ts\n?? b.txt\n!! dist/\n!! .env\n", &wt), json!({ "changed": 1, "untracked": 2, "links": 1, "built": 1, "ignored": [".env"] }));
}

/// A worktree of `branch` under the agent's home, as the originals' `add`: its real path.
fn add_worktree(w: &World, home: &Path, name: &str, branch: &str) -> PathBuf {
    let p = home.join(name);
    git(&w.repo, &["worktree", "add", "-q", &text(&p), branch]);
    real(&p)
}

fn fen_home(w: &World) -> PathBuf {
    let home = w.dir.join("data").join("agents").join("fen").join("workspace");
    std::fs::create_dir_all(&home).unwrap();
    home
}

/// work.test.ts:335-372.
#[tokio::test(flavor = "multi_thread")]
async fn cleanup_lists_merged_work_only_never_main_or_backup_never_a_live_agents_worktree_a_locked_one_or_a_new_branch_dirty_folders_flagged() {
    let w = setup();
    let home = fen_home(&w);
    let clean = add_worktree(&w, &home, "wt-a", "feat/a");
    let dirty = add_worktree(&w, &home, "wt-b", "feat/b");
    std::fs::write(dirty.join("feat/b.txt"), "edited").unwrap();
    let linked = add_worktree(&w, &home, "wt-c", "feat/c");
    std::os::unix::fs::symlink(&w.dir, linked.join("node_modules")).unwrap();
    let live = home.join("wt-live");
    git(&w.repo, &["worktree", "add", "-q", "-b", "feat/live", &text(&live), "feat/a"]);
    let locked = home.join("wt-locked");
    git(&w.repo, &["worktree", "add", "-q", "-b", "feat/locked", &text(&locked), "feat/a"]);
    git(&w.repo, &["worktree", "lock", &text(&locked)]);
    let fresh = home.join("wt-fresh");
    // A worktree another tool made, outside PodCode's data folder: never PodCode's to remove.
    let foreign = w.dir.join("other-tool").join("wt");
    git(&w.repo, &["worktree", "add", "-q", "-b", "feat/foreign", &text(&foreign), "feat/a"]);
    git(&w.repo, &["worktree", "add", "-q", &text(&fresh), "feat/fresh"]);
    let agents = json!([{ "id": "x", "name": "X", "role": "dev", "status": "idle", "worktree": { "path": live, "cwd": live, "branch": "feat/live" } }]);
    let view = service(&w, agents, none()).project(true).await;
    assert!(folder(&view, &clean).is_some_and(|f| f["dirty"] != true));
    assert_eq!(folder(&view, &dirty).expect("the dirty folder")["dirty"], true, "a changed file: dirty");
    assert_eq!(folder(&view, &linked).expect("the linked folder")["dirty"], false, "only a symlink: not dirty");
    assert_eq!(folder(&view, &linked).unwrap()["changes"]["links"], 1);
    assert!(folder(&view, &real(&live)).is_none(), "a live agent's worktree");
    assert!(folder(&view, &real(&locked)).is_none(), "a locked worktree");
    assert!(folder(&view, &real(&fresh)).is_none(), "a branch made from main and never used is new, not merged");
    assert!(folder(&view, &w.repo).is_none(), "never the project's own folder");
    assert!(folder(&view, &real(&foreign)).is_none(), "never a worktree made outside PodCode");
    let branches = names(&view["cleanup"]["branches"], "name");
    let listed = |name: &str| branches.iter().any(|b| b == name);
    assert!(!listed("main") && !listed("backup/pre-x") && !listed("feat/fresh"));
    assert!(!listed("feat/live") && !listed("feat/locked"), "still checked out in a folder that stays");
    assert_eq!(find(&view["cleanup"]["branches"], |b| b["name"] == "feat/a").map(|b| b["inFolder"].clone()), Some(folder(&view, &clean).unwrap()["path"].clone()));
    assert!(view["inProgress"].as_array().unwrap().iter().all(|b| b["branch"] != "feat/fresh" || b["ahead"] == 0));
}

fn skipped(result: &Value, test: impl Fn(&str, &str) -> bool) -> bool {
    has(&result["skipped"], |s| test(s["item"].as_str().unwrap_or(""), s["why"].as_str().unwrap_or("")))
}

/// work.test.ts:374-404.
#[tokio::test(flavor = "multi_thread")]
async fn cleanup_removes_exactly_what_was_ticked_rechecked_now_a_dirty_folder_needs_a_second_yes_links_stay_intact() {
    let w = setup();
    let home = fen_home(&w);
    let clean = add_worktree(&w, &home, "wt-a", "feat/a");
    let dirty = add_worktree(&w, &home, "wt-b", "feat/b");
    std::fs::write(dirty.join("feat/b.txt"), "edited").unwrap();
    let linked = add_worktree(&w, &home, "wt-c", "feat/c");
    let foreign = w.dir.join("other-tool").join("wt");
    git(&w.repo, &["worktree", "add", "-q", "-b", "feat/foreign", &text(&foreign), "feat/a"]);
    let target = w.dir.join("kept");
    std::fs::create_dir(&target).unwrap();
    std::fs::write(target.join("file"), "keep").unwrap();
    std::os::unix::fs::symlink(&target, linked.join("node_modules")).unwrap();
    let svc = service(&w, none(), none());
    let (clean_s, dirty_s, linked_s, foreign_s) = (text(&clean), text(&dirty), text(&linked), text(&foreign));
    let first = svc.cleanup(json!({ "projectId": "p1", "folders": [clean_s, dirty_s, linked_s, "/etc", foreign_s], "forceFolders": [foreign_s], "branches": ["feat/a", "main", "backup/pre-x", "feat/fresh", "feat/b"] })).await.unwrap();
    let mut removed = strs(&first["removed"]["folders"]);
    removed.sort();
    let mut want = vec![clean_s.clone(), linked_s.clone()];
    want.sort();
    assert_eq!(removed, want);
    assert!(skipped(&first, |item, why| item == dirty_s && why.contains("uncommitted")));
    assert!(skipped(&first, |item, _| item == "/etc"));
    assert!(skipped(&first, |item, _| item == foreign_s) && foreign.exists(), "a worktree another tool made stays, even when asked");
    assert_eq!(first["removed"]["branches"], json!(["feat/a"]));
    for name in ["main", "backup/pre-x", "feat/fresh"] { assert!(skipped(&first, |item, _| item == name), "{name}"); }
    assert!(skipped(&first, |item, why| item == "feat/b" && why.contains("checked out")), "its folder stayed");
    assert_eq!(std::fs::read_to_string(target.join("file")).unwrap(), "keep", "the link went, never what it points to");
    assert!(dirty.exists());
    let second = svc.cleanup(json!({ "projectId": "p1", "folders": [dirty_s], "forceFolders": [dirty_s], "branches": ["feat/b"] })).await.unwrap();
    assert_eq!(second["removed"], json!({ "folders": [dirty_s], "branches": ["feat/b"] }));
    assert!(!git(&w.repo, &["branch", "--list", "main"]).is_empty(), "main is still there");
    assert!(!git(&w.repo, &["branch", "--list", "backup/pre-x"]).is_empty());
}

/// work.test.ts:406-425. The original wrapped the service's git runner to list every call and checked
/// each was a read. The Rust view has one way to run git, work::git::read, which refuses anything
/// that is not a read before git runs (the test above); what the calls did not do is checked the same
/// way: refs, reflogs and both indexes are as they were.
#[tokio::test(flavor = "multi_thread")]
async fn reading_the_view_changes_nothing_in_the_repository() {
    let w = setup();
    let wt = w.dir.join("wt-a");
    git(&w.repo, &["worktree", "add", "-q", &text(&wt), "feat/a"]);
    std::fs::write(wt.join("feat/a.txt"), "edited").unwrap();
    let snapshot = || {
        let refs = git(&w.repo, &["for-each-ref", "--format=%(refname) %(objectname)"]);
        let logs = String::from_utf8(Command::new("find").arg(w.repo.join(".git").join("logs")).args(["-type", "f", "-exec", "cat", "{}", "+"]).output().unwrap().stdout).unwrap();
        let index = std::fs::metadata(w.repo.join(".git").join("index")).unwrap().modified().unwrap();
        let wt_index = std::fs::metadata(w.repo.join(".git").join("worktrees").join("wt-a").join("index")).unwrap().modified().unwrap();
        format!("{refs}\n{logs}\n{index:?}\n{wt_index:?}")
    };
    let before = snapshot();
    let view = service(&w, none(), none()).project(true).await;
    assert_eq!(snapshot(), before, "refs, reflogs and both indexes untouched");
    assert!(view["merged"].as_array().is_some_and(|m| m.len() == 3), "and the view was built: {view}");
}

// ---- evidence before cleanup (Rhea's review of 579d48e) -------------------------------------------

/// work.test.ts:444-463.
#[tokio::test(flavor = "multi_thread")]
async fn a_merge_undone_by_a_reset_is_not_merged_no_merged_row_no_branch_no_folder_for_cleanup() {
    let w = setup();
    let home = fen_home(&w);
    let wt = home.join("wt-u");
    git(&w.repo, &["worktree", "add", "-q", "-b", "feat/u", &text(&wt), "main"]);
    commit(&wt, "u.txt", "u", "work on u");
    merge(&w.repo, "feat/u", "Merge feat/u (Fen): u");
    let svc = service(&w, none(), none());
    let before = svc.project(true).await;
    assert!(has(&before["merged"], |m| m["branch"] == "feat/u"));
    drop(svc);
    git(&w.repo, &["reset", "-q", "--hard", "HEAD~1"]);
    let svc = service(&w, none(), none());
    let view = svc.project(true).await;
    assert!(!has(&view["merged"], |m| m["branch"] == "feat/u"), "the undone merge is not listed as merged");
    assert!(!has(&view["cleanup"]["branches"], |b| b["name"] == "feat/u"), "its branch is not offered for deletion");
    assert!(folder(&view, &real(&wt)).is_none(), "nor its folder");
    assert!(has(&view["inProgress"], |b| b["branch"] == "feat/u"), "it is work in progress again");
    drop(svc);
    let tried = service(&w, none(), none()).cleanup(json!({ "projectId": "p1", "folders": [text(&wt)], "branches": ["feat/u"] })).await.unwrap();
    assert_eq!(tried["removed"], json!({ "folders": [], "branches": [] }));
}

/// work.test.ts:465-482.
#[tokio::test(flavor = "multi_thread")]
async fn a_merge_kept_only_in_a_backup_ref_from_before_a_rewrite_counts_and_says_where_its_commits_are() {
    let w = setup();
    let before = service(&w, none(), none()).project(false).await;
    let merge_a = by_branch(&before, "feat/a")["originalHash"].as_str().unwrap().to_string();
    // Rewrite main without the old commits: feat/a's merge kept as one commit with its files, then a commit
    // that changes them (as when private text was removed), so feat/b and feat/c are neither on main nor the same.
    git(&w.repo, &["branch", "-f", "backup/pre-x", "main"]);
    let tree = git(&w.repo, &["rev-parse", &format!("{merge_a}^{{tree}}")]);
    let a = git(&w.repo, &["commit-tree", &tree, "-p", &w.base, "-m", "A"]);
    git(&w.repo, &["update-ref", "refs/heads/main", &a]);
    git(&w.repo, &["reset", "-q", "--hard", "main"]);
    std::fs::write(w.repo.join("README.md"), "rewritten\n").unwrap();
    git(&w.repo, &["commit", "-qam", "rewritten history"]);
    let view = service(&w, none(), none()).project(true).await;
    let c = find(&view["merged"], |m| m["branch"] == "feat/c");
    assert_eq!(c.map(|c| c["evidence"].clone()), Some(json!({ "kind": "backup", "backup": "backup/pre-x" })), "kept in the backup, which holds feat/a's merge, proven on main");
    assert_eq!(find(&view["cleanup"]["branches"], |b| b["name"] == "feat/c").map(|b| b["backup"].clone()), Some(json!("backup/pre-x")));
    assert_eq!(find(&view["merged"], |m| m["branch"] == "feat/a").map(|m| m["evidence"]["kind"].clone()), Some(json!("content")));
}

/// work.test.ts:484-493.
#[tokio::test(flavor = "multi_thread")]
async fn a_folder_an_agent_is_working_in_is_never_listed_whether_or_not_it_is_its_recorded_worktree() {
    let w = setup();
    let home = w.dir.join("data").join("agents").join("cy").join("workspace");
    std::fs::create_dir_all(&home).unwrap();
    let wt = home.join("wt-a");
    git(&w.repo, &["worktree", "add", "-q", &text(&wt), "feat/a"]);
    let agents = json!([{ "id": "cy", "name": "Cy", "role": "dev", "status": "working", "worktree": null, "workingIn": { "projectId": "p1", "root": real(&wt), "branch": "feat/a", "at": 1 } }]);
    let view = service(&w, agents, none()).project(true).await;
    assert!(folder(&view, &real(&wt)).is_none());
}

/// work.test.ts:495-519.
#[tokio::test(flavor = "multi_thread")]
async fn ignored_files_build_output_is_noted_anything_else_makes_the_folder_need_a_second_yes() {
    use std::io::Write;
    let w = setup();
    // Ignore rules every worktree shares (feat/a and feat/b have no .gitignore of their own).
    std::fs::OpenOptions::new().append(true).open(w.repo.join(".git").join("info").join("exclude")).unwrap().write_all(b"dist/\n.env\n").unwrap();
    let home = fen_home(&w);
    let built = home.join("wt-built");
    git(&w.repo, &["worktree", "add", "-q", &text(&built), "feat/a"]);
    std::fs::create_dir(built.join("dist")).unwrap();
    std::fs::write(built.join("dist").join("app.js"), "x").unwrap();
    let secret = home.join("wt-secret");
    git(&w.repo, &["worktree", "add", "-q", &text(&secret), "feat/b"]);
    std::fs::write(secret.join(".env"), "TOKEN=1").unwrap();
    let svc = service(&w, none(), none());
    let view = svc.project(true).await;
    let (built_row, secret_row) = (folder(&view, &real(&built)).expect("the built folder"), folder(&view, &real(&secret)).expect("the secret folder"));
    assert_eq!(built_row["dirty"], false, "only build output: not dirty");
    assert_eq!(built_row["changes"]["built"], 1);
    assert_eq!(secret_row["dirty"], true, ".env: dirty");
    assert_eq!(secret_row["changes"]["ignored"], json!([".env"]));
    let built_listed = built_row["path"].clone();
    let result = svc.cleanup(json!({ "projectId": "p1", "folders": [text(&built), text(&secret)], "branches": [] })).await.unwrap();
    assert_eq!(result["removed"]["folders"], json!([built_listed]));
    assert!(secret.join(".env").exists(), "the .env folder stays without a second yes");
}

/// work.test.ts:521-536.
#[tokio::test(flavor = "multi_thread")]
async fn a_folder_with_another_worktree_inside_it_is_never_listed_so_remove_anyway_cannot_take_it() {
    let w = setup();
    let home = fen_home(&w);
    let outer = home.join("wt-outer");
    git(&w.repo, &["worktree", "add", "-q", &text(&outer), "feat/a"]);
    let inner = outer.join("nested");
    git(&w.repo, &["worktree", "add", "-q", "-b", "feat/inner", &text(&inner), "main"]);
    commit(&inner, "i.txt", "i", "inner work");
    let svc = service(&w, none(), none());
    let view = svc.project(true).await;
    assert!(folder(&view, &real(&outer)).is_none());
    let tried = svc.cleanup(json!({ "projectId": "p1", "folders": [text(&outer)], "forceFolders": [text(&outer)], "branches": [] })).await.unwrap();
    assert_eq!(tried["removed"]["folders"], json!([]));
    assert!(inner.join("i.txt").exists());
}

/// work.test.ts:538-548.
#[tokio::test(flavor = "multi_thread")]
async fn branch_names_that_look_like_options_are_deleted_as_names_never_read_as_options() {
    let w = setup();
    let feat_a = git(&w.repo, &["rev-parse", "feat/a"]);
    git(&w.repo, &["update-ref", "refs/heads/-p", &feat_a]);
    let svc = service(&w, none(), none());
    let view = svc.project(true).await;
    assert!(has(&view["cleanup"]["branches"], |b| b["name"] == "-p"));
    let result = svc.cleanup(json!({ "projectId": "p1", "folders": [], "branches": ["-p"] })).await.unwrap();
    assert_eq!(result["removed"]["branches"], json!(["-p"]));
    assert_eq!(git(&w.repo, &["for-each-ref", "refs/heads/-p"]), "");
    assert!(!git(&w.repo, &["rev-parse", "feat/a"]).is_empty(), "feat/a is untouched");
}

fn base_names(list: Vec<&Value>) -> Vec<String> {
    list.into_iter().map(|f| Path::new(f["path"].as_str().unwrap()).file_name().unwrap().to_string_lossy().into_owned()).collect()
}

fn missing(view: &Value) -> Vec<&Value> {
    view["cleanup"]["folders"].as_array().unwrap().iter().filter(|f| f["reason"] == "missing").collect()
}

/// work.test.ts:550-571.
#[tokio::test(flavor = "multi_thread")]
async fn a_worktree_whose_folder_is_gone_only_its_own_record_is_removed_and_only_inside_the_data_folder() {
    let w = setup();
    let home = fen_home(&w);
    let gone = home.join("wt-gone");
    git(&w.repo, &["worktree", "add", "-q", &text(&gone), "feat/a"]);
    let kept = home.join("wt-kept");
    git(&w.repo, &["worktree", "add", "-q", &text(&kept), "feat/b"]);
    let outside = w.dir.join("outside-gone");
    git(&w.repo, &["worktree", "add", "-q", &text(&outside), "feat/c"]);
    std::fs::remove_dir_all(&gone).unwrap();
    std::fs::remove_dir_all(&outside).unwrap();
    let svc = service(&w, none(), none());
    let view = svc.project(true).await;
    assert_eq!(base_names(missing(&view)), ["wt-gone"], "the one outside the data folder is not listed");
    let listed = missing(&view)[0]["path"].clone();
    let result = svc.cleanup(json!({ "projectId": "p1", "folders": [listed, text(&outside)], "branches": [] })).await.unwrap();
    assert_eq!(result["removed"]["folders"].as_array().unwrap().len(), 1);
    let left = git(&w.repo, &["worktree", "list", "--porcelain"]);
    assert!(!left.contains("wt-gone"));
    assert!(left.contains("wt-kept") && left.contains("outside-gone"), "other records are intact");
}

/// work.test.ts:573-587.
#[tokio::test(flavor = "multi_thread")]
async fn a_gone_worktree_git_records_under_the_old_data_folder_name_a_link_to_the_new_one_is_still_ours() {
    let w = setup();
    fen_home(&w);
    std::os::unix::fs::symlink(w.dir.join("data"), w.dir.join("old-data")).unwrap();
    let gone = real(&w.dir).join("data").join("agents").join("fen").join("workspace").join("wt-gone");
    git(&w.repo, &["worktree", "add", "-q", &text(&gone), "feat/a"]);
    // A record made before the move names ~/.agentscode/... (git keeps the path it was given when the
    // folder was real); that name is now a link to ~/.podcode. Write the record that way.
    let record = w.repo.join(".git").join("worktrees").join("wt-gone").join("gitdir");
    std::fs::write(&record, format!("{}\n", real(&w.dir).join("old-data").join("agents").join("fen").join("workspace").join("wt-gone").join(".git").display())).unwrap();
    std::fs::remove_dir_all(&gone).unwrap();
    assert!(git(&w.repo, &["worktree", "list", "--porcelain"]).contains("old-data"));
    let view = service(&w, none(), none()).project(true).await;
    assert_eq!(base_names(missing(&view)), ["wt-gone"]);
}

/// work.test.ts:589-610.
#[tokio::test(flavor = "multi_thread")]
async fn a_merge_undone_after_a_backup_was_taken_is_not_merged_a_backup_counts_only_when_main_itself_was_rewritten() {
    let w = setup();
    let home = fen_home(&w);
    for name in ["v", "u"] {
        let wt = home.join(format!("wt-{name}"));
        git(&w.repo, &["worktree", "add", "-q", "-b", &format!("feat/{name}"), &text(&wt), "main"]);
        commit(&wt, &format!("{name}.txt"), name, &format!("work on {name}"));
        merge(&w.repo, &format!("feat/{name}"), &format!("Merge feat/{name} (Fen): {name}"));
    }
    let svc = service(&w, none(), none());
    svc.project(true).await;
    drop(svc);
    git(&w.repo, &["branch", "backup/before-undo", "main"]);
    git(&w.repo, &["reset", "-q", "--hard", "HEAD~1"]);
    let view = service(&w, none(), none()).project(true).await;
    assert!(!has(&view["merged"], |m| m["branch"] == "feat/u"), "not merged, though backup/before-undo holds it");
    assert!(has(&view["merged"], |m| m["branch"] == "feat/v" && m["evidence"]["kind"] == "main"), "feat/v is still on main");
    assert!(has(&view["inProgress"], |b| b["branch"] == "feat/u"), "feat/u is in progress again");
    assert!(!has(&view["cleanup"]["branches"], |b| b["name"] == "feat/u"));
    assert!(!has(&view["cleanup"]["folders"], |f| f["branch"] == "feat/u"));
    assert_eq!(find(&view["cleanup"]["branches"], |b| b["name"] == "feat/v").map(|b| b["evidence"].clone()), Some(json!("main")), "a plain merge reads as merged, not \"by record\"");
}

/// work.test.ts:612-626.
#[tokio::test(flavor = "multi_thread")]
async fn file_names_are_never_pathspec_magic_an_odd_name_cannot_exclude_itself_from_the_content_proof() {
    let w = setup();
    git(&w.repo, &["checkout", "-q", "-b", "feat/p", "main"]);
    commit(&w.repo, "y.txt", "y", "y");
    commit(&w.repo, ":!x.txt", "only on the branch", "odd name");
    git(&w.repo, &["checkout", "-q", "main"]);
    merge(&w.repo, "feat/p", "Merge feat/p (Fen): p");
    service(&w, none(), none()).project(true).await;
    // Undo the merge, then bring only y.txt to main by another route.
    git(&w.repo, &["reset", "-q", "--hard", "HEAD~1"]);
    commit(&w.repo, "y.txt", "y", "y on main");
    let view = service(&w, none(), none()).project(true).await;
    assert!(!has(&view["merged"], |m| m["branch"] == "feat/p"), "\":!x.txt\" is not on main, so the branch is not proven");
    assert!(!has(&view["cleanup"]["branches"], |b| b["name"] == "feat/p"));
}

// ---- selected work inspection (ACH-D24) ---------------------------------------------------------

fn paths(changes: &Value) -> Vec<String> { names(&changes["files"], "path") }

fn sorted(mut list: Vec<String>) -> Vec<String> { list.sort(); list }

fn set_modified(file: &Path, unix_seconds: u64) {
    let at = std::time::UNIX_EPOCH + std::time::Duration::from_secs(unix_seconds);
    std::fs::File::options().write(true).open(file).unwrap().set_modified(at).unwrap();
}

fn diff_of(answer: &Value) -> &str { answer["diff"].as_str().unwrap_or_default() }

/// work.test.ts:630-646.
#[tokio::test(flavor = "multi_thread")]
async fn commit_inspection_reads_the_selected_revision_including_root_commits_and_first_parent_merges() {
    let w = setup();
    let svc = service(&w, none(), none());
    let view = svc.project(false).await;
    let merged = by_branch(&view, "feat/c")["originalHash"].as_str().unwrap().to_string();
    std::fs::write(w.repo.join("c.txt"), "not the selected commit\n").unwrap();
    let changes = svc.changes("merge", &merged).await.unwrap();
    assert_eq!(changes["basis"], "commit");
    assert_eq!(paths(&changes), ["c.txt"]);
    let diff = svc.diff("merge", &merged, "c.txt").await.unwrap();
    assert!(diff_of(&diff).contains("+c"));
    assert!(!diff_of(&diff).contains("not the selected commit"));
    let initial = svc.changes("commit", &w.base).await.unwrap();
    assert_eq!(paths(&initial), ["README.md"]);
    assert!(diff_of(&svc.diff("commit", &w.base, "README.md").await.unwrap()).contains("+app"));
}

/// work.test.ts:648-668.
#[tokio::test(flavor = "multi_thread")]
async fn branch_inspection_uses_its_own_worktree_and_switches_between_branch_and_uncommitted_changes() {
    let w = setup();
    let open = w.dir.join("open");
    git(&w.repo, &["worktree", "add", "-q", "-b", "feat/inspect", &text(&open), "main"]);
    commit(&open, "branch.txt", "first\n", "branch change");
    let svc = service(&w, none(), none());
    let id = text(&real(&open));
    let committed = svc.changes("branch", &id).await.unwrap();
    assert_eq!(committed["basis"], "branch");
    assert_eq!(paths(&committed), ["branch.txt"]);
    std::fs::write(open.join("branch.txt"), "first\nsecond\n").unwrap();
    std::fs::write(open.join("new.txt"), "new\n").unwrap();
    std::fs::write(open.join("empty.txt"), "").unwrap();
    let dirty = svc.changes("branch", &id).await.unwrap();
    assert_eq!(dirty["basis"], "uncommitted");
    assert_eq!(sorted(paths(&dirty)), ["branch.txt", "empty.txt", "new.txt"]);
    assert_eq!(find(&dirty["files"], |f| f["path"] == "empty.txt").expect("empty.txt")["added"], 0);
    assert!(diff_of(&svc.diff("branch", &id, "branch.txt").await.unwrap()).contains("+second"));
    assert!(diff_of(&svc.diff("branch", &id, "new.txt").await.unwrap()).contains("+new"));
    assert_eq!(git(&w.repo, &["status", "--porcelain"]), "", "main checkout untouched");
}

/// work.test.ts:670-687.
#[tokio::test(flavor = "multi_thread")]
async fn work_inspection_rejects_unlisted_targets_and_files_and_does_not_follow_untracked_symlinks_outside_the_worktree() {
    let w = setup();
    let open = w.dir.join("open");
    git(&w.repo, &["worktree", "add", "-q", "-b", "feat/inspect", &text(&open), "main"]);
    commit(&open, "branch.txt", "first\n", "branch change");
    let secret = w.dir.join("outside.txt");
    std::fs::write(&secret, "outside workspace\n").unwrap();
    std::os::unix::fs::symlink(&secret, open.join("linked.txt")).unwrap();
    let svc = service(&w, none(), none());
    let id = text(&real(&open));
    assert!(svc.changes("branch", &text(&w.dir)).await.unwrap_err().1.contains("no longer in this project"));
    assert!(svc.changes("commit", "--output=oops").await.unwrap_err().1.contains("no longer in this view"));
    assert!(svc.diff("branch", &id, "../outside.txt").await.unwrap_err().1.contains("not in these changes"));
    let changed = svc.changes("branch", &id).await.unwrap();
    assert!(has(&changed["files"], |f| f["path"] == "linked.txt"));
    let linked = svc.diff("branch", &id, "linked.txt").await.unwrap();
    assert!(diff_of(&linked).contains(&text(&secret)), "shows link target string");
    assert!(!diff_of(&linked).contains("outside workspace"), "never reads the link target contents");
}

/// work.test.ts:689-700.
#[tokio::test(flavor = "multi_thread")]
async fn inspection_treats_unusual_git_file_names_literally_and_disables_external_diff_programs() {
    let w = setup();
    let unusual = [":!literal.txt", "-option.txt", "tab\tname.txt", "line\nname.txt"];
    for name in unusual { std::fs::write(w.repo.join(name), "literal\n").unwrap(); }
    git(&w.repo, &["add", "-A"]);
    git(&w.repo, &["commit", "-q", "-m", "unusual files"]);
    let hash = git(&w.repo, &["rev-parse", "HEAD"]);
    git(&w.repo, &["config", "diff.external", "/definitely-not-a-diff-program"]);
    let svc = service(&w, none(), none());
    let changes = svc.changes("commit", &hash).await.unwrap();
    assert_eq!(sorted(paths(&changes)), sorted(unusual.iter().map(|n| n.to_string()).collect()));
    for name in unusual { assert!(diff_of(&svc.diff("commit", &hash, name).await.unwrap()).contains("+literal"), "{name:?}"); }
}

/// work.test.ts:702-711.
#[tokio::test(flavor = "multi_thread")]
async fn last_fetch_metadata_is_separate_from_the_time_work_was_refreshed() {
    let w = setup();
    let fetch_head = w.repo.join(".git").join("FETCH_HEAD");
    std::fs::write(&fetch_head, "").unwrap();
    set_modified(&fetch_head, 1_735_787_045); // 2025-01-02T03:04:05Z
    let svc = service(&w, none(), none());
    assert_eq!(svc.project(true).await["fetchedAt"], 1_735_787_045_000_i64);
    assert_eq!(svc.project(true).await["fetchedAt"], 1_735_787_045_000_i64, "a refresh is not a fetch");
}

/// A filter driver that leaves a marker when git runs it.
fn marker_filter(w: &World) -> (PathBuf, PathBuf) {
    use std::os::unix::fs::PermissionsExt;
    let marker = w.dir.join("filter-ran");
    let filter = w.dir.join("filter.sh");
    std::fs::write(&filter, format!("#!/bin/sh\ntouch '{}'\ncat\n", marker.display())).unwrap();
    std::fs::set_permissions(&filter, std::fs::Permissions::from_mode(0o755)).unwrap();
    (marker, filter)
}

/// work.test.ts:713-731.
#[tokio::test(flavor = "multi_thread")]
async fn work_status_and_diffs_never_execute_configured_clean_or_process_filters() {
    let w = setup();
    let filtered = w.dir.join("filtered");
    git(&w.repo, &["worktree", "add", "-q", "-b", "feat/filtered", &text(&filtered), "main"]);
    commit(&filtered, "filtered.txt", "before\n", "filtered file");
    let (marker, filter) = marker_filter(&w);
    std::fs::write(filtered.join(".gitattributes"), "filtered.txt filter=Review.With.Dots\n").unwrap();
    git(&w.repo, &["config", "filter.Review.With.Dots.clean", &text(&filter)]);
    git(&w.repo, &["config", "filter.Review.With.Dots.process", &text(&filter)]);
    git(&w.repo, &["config", "filter.Review.With.Dots.required", "true"]);
    std::fs::write(filtered.join("filtered.txt"), "after\n").unwrap();
    let svc = service(&w, none(), none());
    let id = text(&real(&filtered));
    let changes = svc.changes("branch", &id).await.unwrap();
    assert!(has(&changes["files"], |f| f["path"] == "filtered.txt"));
    assert!(diff_of(&svc.diff("branch", &id, "filtered.txt").await.unwrap()).contains("+after"));
    assert!(!marker.exists());
}

/// work.test.ts:733-755.
#[tokio::test(flavor = "multi_thread")]
async fn cleanup_removes_a_worktree_without_executing_configured_clean_or_process_filters() {
    let w = setup();
    let home = fen_home(&w);
    let wt = home.join("wt-a");
    git(&w.repo, &["worktree", "add", "-q", &text(&wt), "feat/a"]);
    let (marker, filter) = marker_filter(&w);
    // Every file goes through the repository's driver, the worktree's included (info/ is shared).
    std::fs::write(w.repo.join(".git").join("info").join("attributes"), "* filter=Cleanup.Marker\n").unwrap();
    git(&w.repo, &["config", "filter.Cleanup.Marker.clean", &text(&filter)]);
    git(&w.repo, &["config", "filter.Cleanup.Marker.process", &text(&filter)]);
    git(&w.repo, &["config", "filter.Cleanup.Marker.required", "true"]);
    // The same content with another time: git must read the file again, through the filter, to call it clean.
    set_modified(&wt.join("feat/a.txt"), 981_173_106); // 2001-02-03T04:05:06Z
    let real_wt = text(&real(&wt));
    let result = service(&w, none(), none()).cleanup(json!({ "projectId": "p1", "folders": [real_wt], "branches": [] })).await.unwrap();
    assert!(!marker.exists(), "the configured filter never ran");
    assert_eq!(result["removed"]["folders"], json!([real_wt]), "{}", result["skipped"]);
    assert!(!wt.exists());
}

/// work.test.ts:757-780. The original counted fs.openSync calls on the worktree's numbered files (500
/// for the summary, 1 for a diff). Here a read shows in the answer itself: a listed untracked file's
/// `added` is its line count only when it was read (1 for "new\n", 0 otherwise), so 500 reads are 500
/// rows with added 1; and the one diff succeeds with every other numbered file made unreadable.
#[tokio::test(flavor = "multi_thread")]
async fn untracked_summary_work_is_capped_and_selecting_one_diff_does_not_read_every_untracked_file() {
    use std::os::unix::fs::PermissionsExt;
    let w = setup();
    let many = w.dir.join("many");
    git(&w.repo, &["worktree", "add", "-q", "-b", "feat/many", &text(&many), "main"]);
    commit(&many, "branch.txt", "branch\n", "branch change");
    for n in 0..510 { std::fs::write(many.join(format!("{n:03}.txt")), "new\n").unwrap(); }
    let svc = service(&w, none(), none());
    let id = text(&real(&many));
    svc.project(false).await;
    let changes = svc.changes("branch", &id).await.unwrap();
    let files = changes["files"].as_array().unwrap();
    assert_eq!(files.len(), 500);
    assert_eq!(changes["truncated"], true);
    assert_eq!(files.iter().filter(|f| f["status"] == "??" && f["added"] == 1).count(), 500, "each of the 500 listed files was read, and no other is listed");
    for n in 0..510 {
        if n != 1 { std::fs::set_permissions(many.join(format!("{n:03}.txt")), std::fs::Permissions::from_mode(0o000)).unwrap(); }
    }
    let one = svc.diff("branch", &id, "001.txt").await.unwrap();
    assert!(diff_of(&one).contains("+new"), "only the selected file is read: the others cannot be");
}

/// work.test.ts:782-794.
#[tokio::test(flavor = "multi_thread")]
async fn dependency_setup_symlinks_do_not_hide_the_branch_diff() {
    let w = setup();
    let linked = w.dir.join("linked-deps");
    git(&w.repo, &["worktree", "add", "-q", "-b", "feat/linked-deps", &text(&linked), "main"]);
    commit(&linked, "branch.txt", "branch work\n", "branch change");
    std::os::unix::fs::symlink(&w.dir, linked.join("node_modules")).unwrap();
    let svc = service(&w, none(), none());
    let id = text(&real(&linked));
    let changes = svc.changes("branch", &id).await.unwrap();
    assert_eq!(changes["basis"], "branch");
    assert_eq!(paths(&changes), ["branch.txt"]);
    std::fs::write(linked.join("new.txt"), "new\n").unwrap();
    assert_eq!(paths(&svc.changes("branch", &id).await.unwrap()), ["new.txt"]);
}

/// work.test.ts:796-820.
#[tokio::test(flavor = "multi_thread")]
async fn cleanup_preserves_dirty_submodules_even_with_a_dependency_link_that_would_allow_forced_removal() {
    let w = setup();
    let source = w.dir.join("submodule-source");
    std::fs::create_dir(&source).unwrap();
    git(&source, &["init", "-q"]);
    commit(&source, "nested.txt", "committed\n", "nested base");
    let wt = w.dir.join("data").join("submodule-worktree");
    std::fs::create_dir_all(w.dir.join("data")).unwrap();
    git(&w.repo, &["worktree", "add", "-q", "-b", "feat/submodule", &text(&wt), "main"]);
    git(&wt, &["-c", "protocol.file.allow=always", "submodule", "add", "-q", &text(&source), "sub"]);
    git(&wt, &["commit", "-q", "-am", "add submodule"]);
    merge(&w.repo, "feat/submodule", "Merge feat/submodule (Hal): nested work");
    std::fs::write(wt.join("sub").join("nested.txt"), "uncommitted nested work\n").unwrap();
    std::os::unix::fs::symlink(&w.dir, wt.join("node_modules")).unwrap();
    let svc = service(&w, none(), none());
    assert!(!has(&svc.project(true).await["cleanup"]["folders"], |f| f["branch"] == "feat/submodule"));
    let result = svc.cleanup(json!({ "projectId": "p1", "folders": [text(&wt)], "branches": ["feat/submodule"], "forceFolders": [] })).await.unwrap();
    assert_eq!(result["removed"], json!({ "folders": [], "branches": [] }));
    assert_eq!(std::fs::read_to_string(wt.join("sub").join("nested.txt")).unwrap(), "uncommitted nested work\n");
    // Removing the index entries must not bypass protection for an initialized submodule.
    git(&wt, &["rm", "--cached", "-f", "sub", ".gitmodules"]);
    std::fs::remove_file(wt.join(".gitmodules")).unwrap();
    let forced = svc.cleanup(json!({ "projectId": "p1", "folders": [text(&wt)], "branches": [], "forceFolders": [text(&wt)] })).await.unwrap();
    assert_eq!(forced["removed"]["folders"], json!([]));
    assert_eq!(std::fs::read_to_string(wt.join("sub").join("nested.txt")).unwrap(), "uncommitted nested work\n");
}

/// work.test.ts:822-849.
#[tokio::test(flavor = "multi_thread")]
async fn old_active_branches_retain_their_owner_lanes_when_recent_main_history_fills_the_graph_window() {
    let w = setup();
    let agents = [("fen", "Fen"), ("ada", "Ada")];
    let mut tips = Vec::new();
    for (i, (id, _)) in agents.iter().enumerate() {
        let wt = w.dir.join("data").join("agents").join(id).join("workspace").join("branch");
        git(&w.repo, &["worktree", "add", "-q", "-b", &format!("feat/{id}-old"), &text(&wt), "main"]);
        if i > 0 { commit(&wt, &format!("{id}-1.txt"), "one", "old branch parent"); }
        tips.push(commit(&wt, &format!("{id}-2.txt"), "two", "old branch tip"));
    }
    for i in 0..25 { commit(&w.repo, "recent.txt", &i.to_string(), &format!("recent main {i}")); }
    let records: Vec<Value> = agents.iter().map(|(id, name)| json!({ "id": id, "name": name, "role": "dev", "status": "idle", "worktree": null })).collect();
    let view = service(&w, json!(records), none()).project(true).await;
    let graph = view["graph"].as_array().unwrap();
    assert_eq!(graph.len(), 20);
    assert!(graph.iter().any(|c| c["head"] == true && c["key"] == "main"), "main is retained");
    for (i, tip) in tips.iter().enumerate() {
        let row = graph.iter().find(|c| c["hash"] == json!(tip)).expect("old active tip is visible");
        assert_eq!(row["key"], agents[i].1);
        assert!(row["lane"].as_u64().unwrap() > 0);
        assert_eq!(view["laneOwners"][agents[i].1], agents[i].0);
        assert!(has(&view["graphEdges"], |e| e["key"] == agents[i].1));
    }
    let position = |hash: &Value| graph.iter().position(|c| &c["hash"] == hash);
    for (i, c) in graph.iter().enumerate() {
        if c["key"] == "main" { assert_eq!(c["lane"], 0, "sparse context never shifts main to a side lane"); }
        for parent in c["parents"].as_array().unwrap() {
            if let Some(at) = position(parent) { assert!(at > i, "a visible parent stays below its child"); }
        }
    }
}

/// work.test.ts:851-867.
#[tokio::test(flavor = "multi_thread")]
async fn sparse_graph_retains_git_ancestry_order_across_omitted_commits_in_stacked_active_branches() {
    let w = setup();
    let mut tips = Vec::new();
    for (name, base) in [("a", "main"), ("b", "feat/stack-a")] {
        let wt = w.dir.join("data").join("agents").join(name).join("workspace").join("branch");
        git(&w.repo, &["worktree", "add", "-q", "-b", &format!("feat/stack-{name}"), &text(&wt), base]);
        for i in 0..4 { commit(&wt, &format!("{name}.txt"), &i.to_string(), &format!("stack {name} {i}")); }
        tips.push(git(&wt, &["rev-parse", "HEAD"]));
    }
    for i in 0..26 { commit(&w.repo, "recent.txt", &i.to_string(), &format!("recent main {i}")); }
    let view = service(&w, none(), none()).project(true).await;
    let graph = view["graph"].as_array().unwrap();
    let index = |hash: &str| graph.iter().position(|c| c["hash"] == hash);
    assert_eq!(graph.len(), 20);
    assert!(index(&tips[1]).is_some() && index(&tips[0]) > index(&tips[1]), "descendant B appears before ancestor A even with a gap");
    let on_main: HashSet<String> = git(&w.repo, &["rev-list", "--first-parent", "main"]).split('\n').map(str::to_string).collect();
    for c in graph { if on_main.contains(c["hash"].as_str().unwrap()) { assert_eq!(c["lane"], 0); } }
}

/// work.test.ts:869-883.
#[tokio::test(flavor = "multi_thread")]
async fn cleanup_branches_come_in_code_point_order_the_same_on_every_machine_not_the_locales() {
    let w = setup();
    // Where ICU and code points disagree: case (Z before a; ICU puts it last) and punctuation ('-' before
    // '_'; ICU the other way). Not feat/B beside feat/b: a case-insensitive disk cannot hold both refs.
    for branch in ["feat/Zed", "feat/a-x", "feat/a_x"] {
        git(&w.repo, &["checkout", "-q", "-b", branch, "main"]);
        commit(&w.repo, &format!("{}.txt", branch.replace('/', "-")), branch, &format!("work on {branch}"));
        git(&w.repo, &["checkout", "-q", "main"]);
        merge(&w.repo, branch, &format!("Merge {branch}"));
    }
    let view = service(&w, none(), none()).project(true).await;
    let listed = names(&view["cleanup"]["branches"], "name");
    assert_eq!(listed, ["feat/Zed", "feat/a", "feat/a-x", "feat/a_x", "feat/b", "feat/c"]);
    // What `[...names].sort((a, b) => a.localeCompare(b, 'en'))` gives for these names (ICU's order).
    assert_ne!(listed, ["feat/a", "feat/a_x", "feat/a-x", "feat/b", "feat/c", "feat/Zed"], "the locale would order these otherwise");
}
