//! The idle issue-link refresh (ACH-567), as tests/issueLinks.test.ts "idle local issue checks reuse
//! Work evidence without Git reads; main changes refresh, including linked worktrees" has it: on six
//! Git layouts, a refresh with nothing new builds nothing (a build is where every Git read is), and a
//! merge on the default branch is built once and closes the issue it names.
#![cfg(unix)]

use super::*;
use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::Ordering;

fn git(cwd: &Path, args: &[&str]) -> String {
    let mut command = Command::new("git");
    command.args(["-c", "init.defaultBranch=main", "-c", "core.hooksPath=/dev/null"]).args(args).current_dir(cwd);
    for name in ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"] { command.env_remove(name); }
    let out = command
        .env("GIT_AUTHOR_NAME", "T").env("GIT_AUTHOR_EMAIL", "t@example.com").env("GIT_COMMITTER_NAME", "T").env("GIT_COMMITTER_EMAIL", "t@example.com")
        .env("GIT_CONFIG_GLOBAL", "/dev/null").env("GIT_CONFIG_NOSYSTEM", "1")
        .output().expect("git runs");
    assert!(out.status.success(), "git {args:?} in {}: {}", cwd.display(), String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

/// branch(repo, name, message, base): work on `name`, merged into `base` with a merge commit.
fn merge_branch(repo: &Path, name: &str, base: &str) {
    git(repo, &["checkout", "-q", "-b", name]);
    std::fs::write(repo.join("work.txt"), "work").unwrap();
    git(repo, &["add", "work.txt"]);
    git(repo, &["commit", "-q", "-m", "work"]);
    git(repo, &["checkout", "-q", base]);
    git(repo, &["merge", "-q", "--no-ff", name, "-m", &format!("Merge {name}")]);
}

struct Rig {
    _tmp: tempfile::TempDir,
    repo: PathBuf,
    core: Arc<Runtime>,
    inner: Arc<Inner>,
    issues: Arc<super::super::issues::IssuesService>,
    issue: String,
}

impl Rig {
    fn builds(&self) -> u64 { self.inner.builds.load(Ordering::SeqCst) }
    fn status(&self) -> String {
        let issue = self.issues.issues().unwrap().store.issue(&self.issue).unwrap();
        issue["status"].as_str().unwrap().to_string()
    }
}

/// setup() with the layout's project folder: the repository's root, a linked worktree, a folder
/// inside either, a link to one, or a checkout whose default branch is not main.
fn rig(kind: &str) -> Rig {
    let tmp = tempfile::Builder::new().prefix("idle-links-").tempdir().unwrap();
    let dir = std::fs::canonicalize(tmp.path()).unwrap();
    let repo = dir.join("repo");
    std::fs::create_dir(&repo).unwrap();
    git(&repo, &["init", "-q"]);
    git(&repo, &["commit", "-q", "--allow-empty", "-m", "base"]);
    let mut project = repo.clone();
    if kind == "custom-default" {
        git(&repo, &["branch", "-m", "main", "trunk"]);
        git(&repo, &["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk"]);
        git(&repo, &["checkout", "-q", "-b", "agent"]);
    }
    if kind.contains("linked") {
        project = dir.join("linked");
        git(&repo, &["worktree", "add", "-q", "-b", "agent", project.to_str().unwrap(), "main"]);
    }
    if kind.contains("nested") {
        project = project.join("packages").join("app");
        std::fs::create_dir_all(&project).unwrap();
    }
    if kind == "symlink-nested" {
        let alias = dir.join("alias");
        std::os::unix::fs::symlink(&project, &alias).unwrap();
        project = alias;
    }
    let data = dir.join("data");
    std::fs::create_dir_all(&data).unwrap();
    std::fs::write(data.join("state.json"), json!({ "projects": [{ "id": "p1", "name": "app", "path": project, "code": "ACH" }], "agents": [], "messages": [] }).to_string()).unwrap();
    let issues = Arc::new(super::super::issues::IssuesService::default());
    let links = Arc::new(IssueLinksService::new(issues.clone()));
    let work = WorkViewService::new(links.clone());
    let inner = work.inner.clone();
    let core = Runtime::boot(&data, vec![issues.clone(), links, Arc::new(work)]).expect("the core boots");
    let made = issues.issues().unwrap().store.add_issue(&podcode_core::superstore::NewIssue { text: json!("Ship the issue"), project_id: Some("p1".into()), by_user: true, title: None, status: None, priority: None, due_date: None, labels: None, parent_id: None }, 1000.0).unwrap();
    assert_eq!(made["key"], "ACH-1");
    Rig { _tmp: tmp, repo, core, inner, issues, issue: made["id"].as_str().unwrap().to_string() }
}

#[tokio::test(flavor = "multi_thread")]
async fn idle_issue_checks_build_nothing_and_a_changed_main_closes_its_issues_on_six_git_layouts() {
    for kind in ["root", "linked", "nested", "linked-nested", "symlink-nested", "custom-default"] {
        let r = rig(kind);
        r.inner.refresh_merges(&r.core).await;
        let baseline = r.builds();
        assert_eq!(baseline, 1, "the first refresh builds the project, kind={kind}");
        r.inner.refresh_merges(&r.core).await;
        r.inner.refresh_merges(&r.core).await;
        assert_eq!(r.builds(), baseline, "no idle Git reads, kind={kind}");
        assert_eq!(r.status(), "todo", "kind={kind}");
        merge_branch(&r.repo, "feat/ACH-1-detect", if kind == "custom-default" { "trunk" } else { "main" });
        r.inner.refresh_merges(&r.core).await;
        assert!(r.builds() > baseline, "main changed: built again, kind={kind}");
        assert_eq!(r.status(), "done", "the merge closed the issue it names, kind={kind}");
        let after_merge = r.builds();
        r.inner.refresh_merges(&r.core).await;
        assert_eq!(r.builds(), after_merge, "new evidence is reused, kind={kind}");
        r.core.shutdown();
    }
}

/// A project with no open issue is never looked at: its repository is not even built once.
#[tokio::test(flavor = "multi_thread")]
async fn a_project_with_no_open_issue_is_left_alone() {
    let r = rig("root");
    r.issues.issues().unwrap().store.update_issue(&r.issue, &podcode_core::superstore::Patch { status: Some(json!("done")), ..Default::default() }, 2000.0, &podcode_core::superstore::Actor::User).unwrap();
    r.inner.refresh_merges(&r.core).await;
    assert_eq!(r.builds(), 0);
    r.core.shutdown();
}

/// The minute tick starts the refresh through the hook Work gives it, without waiting for it.
#[tokio::test(flavor = "multi_thread")]
async fn the_minute_tick_starts_the_refresh() {
    let r = rig("root");
    merge_branch(&r.repo, "feat/ACH-1-detect", "main");
    let comms = Arc::new(super::super::comms::CommsService::new(r.issues.clone()));
    let wakeups = super::super::wakeups::WakeupsService::new(r.issues.clone(), comms);
    let work = WorkViewService { inner: r.inner.clone() };
    wakeups.set_links_refresh(work.links_refresh());
    wakeups.tick_once(&r.core).await;
    for _ in 0..400 {
        if r.status() == "done" { break }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    assert_eq!(r.status(), "done", "the tick's refresh closed the merged issue");
    r.core.shutdown();
}

/// Kai's review of e38ee59a: a merge whose issue could not be saved is not consumed. The next idle
/// refresh, with Git unchanged, builds again and closes it once the issues' file can be written.
#[tokio::test(flavor = "multi_thread")]
async fn a_failed_issue_write_is_retried_on_the_next_refresh_without_new_git_changes() {
    let r = rig("root");
    r.inner.refresh_merges(&r.core).await;
    merge_branch(&r.repo, "feat/ACH-1-detect", "main");
    let blocked = r.core.data_dir.join("super.json.tmp");
    std::fs::create_dir(&blocked).unwrap();
    r.inner.refresh_merges(&r.core).await;
    assert_eq!(r.status(), "todo", "the write failed before closing the issue");
    std::fs::remove_dir(&blocked).unwrap();
    let failed_builds = r.builds();
    r.inner.refresh_merges(&r.core).await;
    assert_eq!(r.status(), "done", "the next idle refresh retries once the disk recovers, with no new commit");
    assert!(r.builds() > failed_builds);
    let settled = r.builds();
    r.inner.refresh_merges(&r.core).await;
    assert_eq!(r.builds(), settled, "applied: idle again, no Git");
    r.core.shutdown();
}
