//! ACH-554: immutable branch-range caching, failure retries and both moving endpoints.
use super::*;
use crate::core_runtime::ref_mentions::IssueRef;
use std::cell::Cell;
use std::process::Command;
fn change(repo: &Path, args: &[&str]) {
    let out = Command::new("git")
        .args([
            "-c",
            "init.defaultBranch=main",
            "-c",
            "core.hooksPath=/dev/null",
        ])
        .args(args)
        .current_dir(repo)
        .env("GIT_AUTHOR_NAME", "T")
        .env("GIT_AUTHOR_EMAIL", "t@example.com")
        .env("GIT_COMMITTER_NAME", "T")
        .env("GIT_COMMITTER_EMAIL", "t@example.com")
        .env(
            "GIT_CONFIG_GLOBAL",
            if cfg!(windows) { "NUL" } else { "/dev/null" },
        )
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
        .env_remove("GIT_COMMON_DIR")
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
}
#[tokio::test]
async fn commit_ranges_retry_failed_reads_cache_exact_hashes_and_invalidate_each_endpoint() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    std::fs::create_dir(&repo).unwrap();
    change(&repo, &["init"]);
    change(&repo, &["commit", "--allow-empty", "-m", "base"]);
    change(&repo, &["checkout", "-b", "feat/ACH-1-cache"]);
    change(&repo, &["commit", "--allow-empty", "-m", "Use ACH-D41"]);
    change(&repo, &["checkout", "main"]);
    let project = LinkProject {
        id: "p1".into(),
        path: repo.to_string_lossy().into(),
        code: Some("ACH".into()),
    };
    let projects = vec![project.clone()];
    let issues = vec![json!({"id":"i1","key":"ACH-1","projectId":"p1"})];
    let mut links = IssueLinks::new(dir.path().join("transcripts"));
    let src = Sources {
        project_codes: vec!["ACH".into()],
        ..Default::default()
    };
    let issue = IssueRef {
        key: "ACH-1",
        project_id: Some("p1"),
        delegation_id: None,
    };
    let reads = Cell::new(0);
    let fail = Cell::new(true);
    let runner = async |args: &[&str], cwd: &Path| {
        if args[0] == "log" {
            reads.set(reads.get() + 1);
            assert_eq!(args[1], "-500");
            assert!(hex40(args[3]));
            assert!(hex40(args[5]));
            if fail.replace(false) {
                return Ok(git::GitResult {
                    ok: false,
                    out: String::new(),
                });
            }
        }
        git::read(args, cwd).await
    };
    links
        .index_commits(&project, "main", &projects, &issues, &runner)
        .await;
    assert!(links.mentions.issue_decisions(&src, &issue).is_empty());
    links
        .index_commits(&project, "main", &projects, &issues, &runner)
        .await;
    assert_eq!(reads.get(), 2, "failed read retried");
    links
        .index_commits(&project, "main", &projects, &issues, &runner)
        .await;
    assert_eq!(reads.get(), 2, "same branch/main reused");
    change(
        &repo,
        &["commit", "--allow-empty", "-m", "unrelated main change"],
    );
    links
        .index_commits(&project, "main", &projects, &issues, &runner)
        .await;
    assert_eq!(reads.get(), 3, "main moved");
    change(&repo, &["checkout", "feat/ACH-1-cache"]);
    change(&repo, &["commit", "--allow-empty", "-m", "Also use ALL-D1"]);
    change(&repo, &["checkout", "main"]);
    links
        .index_commits(&project, "main", &projects, &issues, &runner)
        .await;
    assert_eq!(reads.get(), 4, "branch moved");
    let ids: Vec<_> = links
        .mentions
        .issue_decisions(&src, &issue)
        .into_iter()
        .map(|(id, _)| id)
        .collect();
    assert_eq!(ids, ["ACH-D41", "ALL-D1"]);
}
