use super::*;
#[cfg(unix)]
use std::os::unix::fs::{symlink, MetadataExt};
use std::sync::atomic::{AtomicU64, Ordering};
struct Fixture(PathBuf);
impl Fixture {
    fn new() -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let serial = NEXT.fetch_add(1, Ordering::Relaxed);
        let p = std::env::temp_dir().join(format!(
            "podcode-storage-{}-{stamp}-{serial}",
            std::process::id()
        ));
        fs::create_dir_all(&p).unwrap();
        Self(p)
    }
    fn write(&self, name: &str, size: usize) -> PathBuf {
        let p = self.0.join(name);
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(&p, vec![1; size]).unwrap();
        p
    }
    fn source(&self) -> Source {
        Source {
            data_dir: self.0.clone(),
            worktrees_root: self.0.join("worktrees"),
            agents: vec![Agent {
                id: "a".into(),
                name: "A".into(),
                color: "#02b5a2".into(),
                name_order: 0,
                worktree: None,
            }],
        }
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
#[cfg(unix)]
fn allocated_bytes_links_and_nested_ownership() {
    let f = Fixture::new();
    let file = f.write("agents/a/workspace/tree/file", 32768);
    f.write("agents/a/memory.md", 8192);
    f.write("worktrees/unknown/file", 8192);
    f.write("agents/gone/file", 8192);
    f.write("backups/one/file", 8192);
    fs::create_dir_all(f.0.join("transcripts")).unwrap();
    fs::hard_link(&file, f.0.join("transcripts/alias")).unwrap();
    symlink(&f.0, f.0.join("agents/a/workspace/cycle")).unwrap();
    symlink("/no/such/path", f.0.join("agents/a/workspace/broken")).unwrap();
    let mut source = f.source();
    source.agents[0].worktree = Some(Worktree {
        path: f.0.join("agents/a/workspace/tree"),
    });
    let got = scan(source).unwrap();
    assert_eq!(got.status, "complete");
    assert_eq!(got.errors, 0);
    assert_eq!(
        got.agents[0].worktrees,
        (fs::metadata(file).unwrap().blocks()
            + fs::metadata(f.0.join("agents/a/workspace/tree"))
                .unwrap()
                .blocks())
            * 512
    );
    assert!(got.shared["unassignedAgents"] >= 8192);
    assert!(got.shared["unassignedWorktrees"] >= 8192);
    assert!(got.shared["backups"] >= 8192);
    assert_eq!(
        got.total,
        got.agents.iter().map(|a| a.total).sum::<u64>() + got.shared.values().sum::<u64>()
    );
}
#[test]
#[cfg(unix)]
fn linked_root_missing_optional_root_and_missing_data() {
    let f = Fixture::new();
    f.write("agents/a/workspace/file", 8192);
    symlink(&f.0, f.0.join("alias")).unwrap();
    let direct = scan(f.source()).unwrap();
    let mut source = f.source();
    source.data_dir = f.0.join("alias");
    source.worktrees_root = source.data_dir.join("worktrees");
    let linked = scan(source).unwrap();
    assert_eq!(direct.total, linked.total);
    assert_eq!(direct.agents, linked.agents);
    assert_eq!(linked.status, "complete");
    let mut missing = f.source();
    missing.data_dir = f.0.join("missing");
    assert_eq!(scan(missing).unwrap().status, "error");
}
#[test]
#[cfg(unix)]
fn hardlinks_choose_utf16_order_and_external_worktree_symlink_is_partial() {
    let f = Fixture::new();
    let file = f.write("agents/a/workspace/\u{10000}", 8192);
    fs::hard_link(file, f.0.join("agents/a/workspace/\u{e000}")).unwrap();
    let mut source = f.source();
    source.agents[0].worktree = Some(Worktree {
        path: f.0.join("agents/a/workspace/\u{10000}"),
    });
    let got = scan(source).unwrap();
    assert!(
        got.agents[0].worktrees >= 8192,
        "UTF-16 picks the astral name first"
    );
    let external = Fixture::new();
    symlink(&f.0, external.0.join("linked")).unwrap();
    let mut source = f.source();
    source.worktrees_root = external.0.join("linked");
    assert_eq!(scan(source).unwrap().status, "partial");
}
#[test]
#[cfg(unix)]
fn tie_order_comes_from_ts_and_unknown_paths_do_not_claim_worktrees() {
    let f = Fixture::new();
    let mut source = f.source();
    source.agents[0].name_order = 1;
    source.agents[0].worktree = Some(Worktree {
        path: PathBuf::from("/outside"),
    });
    source.agents.push(Agent {
        id: "b".into(),
        name: "B".into(),
        color: "#ff852f".into(),
        name_order: 0,
        worktree: None,
    });
    let got = scan(source).unwrap();
    assert_eq!(
        got.agents.iter().map(|a| a.id.as_str()).collect::<Vec<_>>(),
        ["b", "a"]
    );
    assert!(got.started_at.ends_with('Z'));
    assert_eq!(got.started_at.len(), 24);
}
