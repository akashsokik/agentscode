//! ACH-555: storage.test.ts filesystem accounting and cache assertions.
#![cfg(unix)]
use crate::storage::{cache::Cache, scan, Agent, Source, Worktree};
use std::{
    fs,
    os::unix::fs::{symlink, MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
    sync::Arc,
};
struct Fixture {
    dir: tempfile::TempDir,
    source: Source,
}
impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let source = Source {
            data_dir: dir.path().to_owned(),
            worktrees_root: dir.path().join("worktrees"),
            agents: vec![Agent {
                id: "a".into(),
                name: "A".into(),
                color: String::new(),
                name_order: 0,
                worktree: None,
            }],
        };
        Self { dir, source }
    }
    fn file(&self, relative: &str, size: usize) -> PathBuf {
        let p = self.dir.path().join(relative);
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(&p, vec![1; size]).unwrap();
        p
    }
    fn own(&mut self, path: &str) {
        self.source.agents[0].worktree = Some(Worktree {
            path: self.dir.path().join(path),
        });
    }
}
fn blocks(path: &Path) -> u64 {
    fs::metadata(path).unwrap().blocks() * 512
}
#[test]
fn allocated_bytes_split_all_categories_and_keep_unknown_roots() {
    let mut f = Fixture::new();
    for p in [
        "agents/a/memory.md",
        "agents/a/workspace/output",
        "worktrees/owned/output",
        "worktrees/unknown/output",
        "agents/gone/workspace/output",
        "transcripts/a.jsonl",
        "backups/one/output",
    ] {
        f.file(p, 8192);
    }
    f.own("worktrees/owned");
    let r = scan(f.source).unwrap();
    let a = &r.agents[0];
    assert_eq!(r.status, "complete");
    for n in [
        a.home,
        a.workspace,
        a.worktrees,
        r.shared["unassignedWorktrees"],
        r.shared["unassignedAgents"],
        r.shared["transcripts"],
        r.shared["backups"],
    ] {
        assert!(n >= 8192);
    }
    assert_eq!(a.total, a.home + a.workspace + a.worktrees);
    assert_eq!(
        r.total,
        r.agents.iter().map(|a| a.total).sum::<u64>() + r.shared.values().sum::<u64>()
    );
}
#[test]
fn symlinks_are_not_followed_and_hardlinks_across_categories_are_counted_once() {
    let f = Fixture::new();
    let p = f.file("agents/a/workspace/file", 32768);
    fs::hard_link(&p, p.with_file_name("hardlink")).unwrap();
    fs::create_dir(f.dir.path().join("transcripts")).unwrap();
    fs::hard_link(&p, f.dir.path().join("transcripts/alias")).unwrap();
    symlink(std::env::temp_dir(), p.with_file_name("outside")).unwrap();
    symlink(f.dir.path(), p.with_file_name("cycle")).unwrap();
    let r = scan(f.source).unwrap();
    assert_eq!(
        r.agents[0].workspace,
        blocks(&p) + blocks(p.parent().unwrap())
    );
    assert_eq!(r.status, "complete");
}
#[test]
fn linked_root_preserves_attribution_and_ignores_links_below_it() {
    let mut f = Fixture::new();
    f.file("agents/a/workspace/notes", 8192);
    f.file("worktrees/owned/build", 8192);
    let alias = f.dir.path().join("alias");
    symlink(f.dir.path(), &alias).unwrap();
    f.own("worktrees/owned");
    let direct = scan(f.source.clone()).unwrap();
    f.source.data_dir = alias.clone();
    f.source.worktrees_root = alias.join("worktrees");
    f.source.agents[0].worktree = Some(Worktree {
        path: alias.join("worktrees/owned"),
    });
    let linked = scan(f.source).unwrap();
    assert_eq!(linked.status, "complete");
    assert_eq!(linked.total, direct.total);
    assert_eq!(linked.agents, direct.agents);
    assert!(linked.agents[0].worktrees >= 8192);
}
#[test]
fn nested_worktree_is_subtracted_from_workspace_and_counted_once() {
    let mut f = Fixture::new();
    f.file("agents/a/workspace/tree/file", 16384);
    f.own("agents/a/workspace/tree");
    let r = scan(f.source).unwrap();
    assert!(r.agents[0].worktrees >= 16384);
    assert_eq!(
        r.agents[0].workspace,
        blocks(&f.dir.path().join("agents/a/workspace"))
    );
}
#[tokio::test]
async fn cached_values_are_reused_until_forced_or_invalidated() {
    let f = Fixture::new();
    let cache = Cache::default();
    let a = cache
        .get(f.source.clone(), "one".into(), false)
        .await
        .unwrap();
    f.file("new", 16384);
    let cached = cache
        .get(f.source.clone(), "one".into(), false)
        .await
        .unwrap();
    assert!(Arc::ptr_eq(&a, &cached));
    let b = cache
        .get(f.source.clone(), "one".into(), true)
        .await
        .unwrap();
    assert!(b.total > a.total);
    cache.clear().await;
    let after = cache
        .get(f.source.clone(), "one".into(), false)
        .await
        .unwrap();
    assert!(!Arc::ptr_eq(&after, &b));
    // The existing storage::cache::tests::forced_reads_coalesce_cache_expires_and_failures_retry
    // controls the job barrier and its Instant to cover same-flight identity and 60s expiry exactly.
}
#[test]
fn missing_data_errors_but_missing_optional_worktrees_do_not() {
    let mut f = Fixture::new();
    assert_eq!(scan(f.source.clone()).unwrap().status, "complete");
    f.source.data_dir = f.dir.path().join("missing");
    let r = scan(f.source).unwrap();
    assert_eq!(r.status, "error");
    assert!(r.errors > 0);
}
#[test]
fn unreadable_subtree_is_partial_with_one_error_and_nonzero_known_bytes() {
    let f = Fixture::new();
    for i in 0..40 {
        f.file(&format!("agents/a/workspace/file-{i}"), 4096);
    }
    let denied = f.dir.path().join("agents/a/workspace/denied");
    fs::create_dir(&denied).unwrap();
    fs::set_permissions(&denied, fs::Permissions::from_mode(0o000)).unwrap();
    let result = scan(f.source);
    fs::set_permissions(&denied, fs::Permissions::from_mode(0o700)).unwrap();
    let r = result.unwrap();
    assert_eq!(r.status, "partial");
    assert_eq!(r.errors, 1);
    assert!(r.agents[0].workspace > 0);
}
