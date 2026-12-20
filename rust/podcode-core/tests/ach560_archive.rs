//! ACH-560: exercise the native archive with real files and injectable move failures.
use podcode_core::dreams::{archive::*, Result};
use serde_json::{json, Value};
use std::{fs, io, path::{Path, PathBuf}};

struct NoGit;
impl Git for NoGit {
    fn run(&self, args: &[String], cwd: &Path) -> Result<String> {
        panic!("unexpected git {args:?} in {}", cwd.display())
    }
}
struct CrossDevice(bool);
impl MoveOps for CrossDevice {
    fn rename(&self, _: &Path, _: &Path) -> io::Result<()> {
        Err(io::ErrorKind::CrossesDevices.into())
    }
    fn copy(&self, from: &Path, to: &Path) -> io::Result<()> {
        if self.0 {
            Filesystem.copy(from, to)
        } else {
            fs::create_dir(to)?;
            fs::write(to.join("partial"), "incomplete")?;
            Err(io::Error::other("disk full"))
        }
    }
}
fn save(root: &Path, ops: &dyn MoveOps) -> Result<Option<Value>> {
    archive(&Input {
        home: &root.join("agents/id1"),
        archive_root: &root.join("archive"),
        agent: json!({"id":"id1","name":"Ada","role":"dev","engine":"claude","projectId":null}),
        transcript: Some(&root.join("source.jsonl")),
        extras: &[Extra {
            from: root.join("uploads"),
            name: "attachments".into(),
        }],
        now: 1_794_297_083_234,
        git: &NoGit,
        moves: ops,
    })
}
fn folder(record: &Value) -> &Path {
    Path::new(record["dir"].as_str().unwrap())
}
fn write(file: &Path, text: &str) {
    fs::create_dir_all(file.parent().unwrap()).unwrap();
    fs::write(file, text).unwrap();
}
#[test]
fn collision_suffixes_preserve_all_versions() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    assert_eq!(slug("Ada / Lovelace!!"), "ada-lovelace");
    assert_eq!(slug("***"), "agent");
    for (version, suffix) in [("one", ""), ("two", "-2"), ("three", "-3")] {
        write(&root.join("agents/id1/soul.md"), version);
        let row = save(root, &Filesystem).unwrap().unwrap();
        assert_eq!(
            folder(&row),
            root.join(format!("archive/id1-ada-20261110-075123{suffix}"))
        );
        assert_eq!(row["archivedAt"], "2026-11-10T07:51:23.234Z");
        assert!(!root.join("agents/id1").exists());
    }
    let mut versions: Vec<_> = list(&root.join("archive"))
        .iter()
        .map(|row| fs::read_to_string(folder(row).join("soul.md")).unwrap())
        .collect();
    versions.sort();
    assert_eq!(versions, ["one", "three", "two"]);
}
#[test]
fn extras_never_replace_home_files_even_on_cross_device_moves() {
    for ops in [&Filesystem as &dyn MoveOps, &CrossDevice(true)] {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        write(
            &root.join("agents/id1/attachments/home-file.txt"),
            "precious home file",
        );
        write(&root.join("uploads/img.png"), "img");
        let row = save(root, ops).unwrap().unwrap();
        let path = folder(&row);
        assert_eq!(
            fs::read(path.join("attachments/home-file.txt")).unwrap(),
            b"precious home file"
        );
        assert_eq!(
            fs::read(path.join(ARCHIVE_EXTRAS).join("attachments/img.png")).unwrap(),
            b"img"
        );
        assert!(!root.join("uploads").exists());
        let meta: Value =
            serde_json::from_slice(&fs::read(path.join(ARCHIVE_META)).unwrap()).unwrap();
        assert_eq!(
            meta["extras"],
            json!([{"name":"attachments","path":Path::new(ARCHIVE_EXTRAS).join("attachments"),"action":"moved"}])
        );
        assert!(meta.get("dir").is_none());
        assert_eq!(list(&root.join("archive")), vec![row]);
    }
}
#[test]
fn missing_home_still_archives_transcript_and_uploads() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    assert!(save(root, &Filesystem).unwrap().is_none());
    write(&root.join("source.jsonl"), "{\"id\":\"1\"}\n");
    write(&root.join("uploads/img.png"), "img");
    let row = save(root, &Filesystem).unwrap().unwrap();
    assert_eq!(row["noHome"], true);
    assert_eq!(row["worktrees"], json!([]));
    assert_eq!(
        fs::read(folder(&row).join(ARCHIVE_TRANSCRIPT)).unwrap(),
        b"{\"id\":\"1\"}\n"
    );
    assert_eq!(
        fs::read(
            folder(&row)
                .join(ARCHIVE_EXTRAS)
                .join("attachments/img.png")
        )
        .unwrap(),
        b"img"
    );
    assert!(root.join("source.jsonl").exists());
    assert_eq!(list(&root.join("archive")), vec![row]);
}
#[test]
fn failed_copy_is_cleaned_up_and_original_survives() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write(&root.join("agents/id1/memory.md"), "kept\n");
    let err = save(root, &CrossDevice(false)).unwrap_err();
    assert!(err.message.contains("disk full"));
    assert_eq!(
        fs::read(root.join("agents/id1/memory.md")).unwrap(),
        b"kept\n"
    );
    assert_eq!(fs::read_dir(root.join("archive")).unwrap().count(), 0);
    #[cfg(unix)]
    std::os::unix::fs::symlink("/nowhere", root.join("agents/id1/link")).unwrap();
    let row = save(root, &CrossDevice(true)).unwrap().unwrap();
    assert!(!root.join("agents/id1").exists());
    assert_eq!(fs::read(folder(&row).join("memory.md")).unwrap(), b"kept\n");
    #[cfg(unix)]
    assert_eq!(
        fs::read_link(folder(&row).join("link")).unwrap(),
        Path::new("/nowhere")
    );
}
#[test]
fn post_move_failures_leave_the_originals_recoverable() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write(&root.join("agents/id1/soul.md"), "soul");
    write(
        &root.join("agents/id1/.archived.json/child"),
        "block metadata",
    );
    write(&root.join("agents/id1/transcript.jsonl"), "existing");
    write(&root.join("source.jsonl"), "original");
    write(&root.join("agents/id1/.archive-extras"), "file");
    write(&root.join("uploads/img.png"), "img");
    let row = save(root, &Filesystem).unwrap().unwrap();
    assert!(row["metaError"].is_string());
    assert!(row["transcriptError"].is_string());
    assert_eq!(row["extras"][0]["action"], "failed");
    assert_eq!(row["extras"][0]["path"], json!(root.join("uploads")));
    assert!(row["extras"][0]["error"].is_string());
    assert_eq!(fs::read(root.join("uploads/img.png")).unwrap(), b"img");
    assert_eq!(fs::read(root.join("source.jsonl")).unwrap(), b"original");
    assert_eq!(
        fs::read(folder(&row).join("transcript.jsonl")).unwrap(),
        b"existing"
    );
    assert_eq!(fs::read(folder(&row).join("soul.md")).unwrap(), b"soul");
    assert!(!root.join("agents/id1").exists());
    assert!(list(&root.join("archive")).is_empty());
}
#[test]
fn search_is_bounded_and_ignores_dependencies() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let marker = "gitdir: /repo/.git/worktrees/linked\n";
    write(&root.join("node_modules/pkg/.git"), marker);
    let deep = root.join("d/".repeat(120));
    write(&deep.join(".git"), marker);
    assert!(find_worktrees(root, 50).is_empty());
    let found = find_worktrees(root, 200);
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].dir, deep);
}

struct LocalGit;
impl Git for LocalGit {
    fn run(&self, args: &[String], cwd: &Path) -> Result<String> {
        let mut command = std::process::Command::new("git");
        // Avoid inheriting a parent repo's index, gitdir, aliases, or hooks.
        for (key, _) in std::env::vars_os() {
            if key.to_string_lossy().starts_with("GIT_") {
                command.env_remove(key);
            }
        }
        let out = command
            .current_dir(cwd)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env(
                "GIT_CONFIG_GLOBAL",
                if cfg!(windows) { "NUL" } else { "/dev/null" },
            )
            .args([
                "-c",
                "user.name=test",
                "-c",
                "user.email=test@example.invalid",
                "-c",
                "core.hooksPath=/dev/null",
                "-c",
                "core.fsmonitor=false",
            ])
            .args(args)
            .output()?;
        if !out.status.success() {
            return Err(podcode_core::dreams::Error::new(
                500,
                String::from_utf8_lossy(&out.stderr),
            ));
        }
        Ok(String::from_utf8(out.stdout).unwrap())
    }
}
/// The canonical path, without Windows' verbatim `\\?\` prefix: git cannot make folders under a
/// `//?/C:/...` path (ACH-601).
fn real(path: &Path) -> PathBuf {
    let real = path.canonicalize().unwrap();
    match real.to_str().and_then(|s| s.strip_prefix(r"\\?\")) {
        Some(plain) if !plain.starts_with("UNC\\") => PathBuf::from(plain),
        _ => real,
    }
}
fn git(dir: &Path, args: &[&str]) -> String {
    LocalGit
        .run(&args.iter().map(|a| a.to_string()).collect::<Vec<_>>(), dir)
        .unwrap()
}
fn init(repo: &Path) {
    write(&repo.join("app.ts"), "export const a = 1;\n");
    git(repo, &["init", "-q", "-b", "main"]);
    git(repo, &["add", "app.ts"]);
    git(repo, &["commit", "-qm", "first"]);
}
fn add(repo: &Path, branch: &str, dir: &Path) {
    git(
        repo,
        &["worktree", "add", "-q", "-b", branch, dir.to_str().unwrap()],
    );
}
fn archive_checkout(root: &Path) -> Value {
    archive(&Input {
        home: &root.join("agents/a"),
        archive_root: &root.join("archive"),
        agent: json!({"id":"a","name":"Ada","role":"dev","engine":"claude","projectId":null}),
        transcript: None,
        extras: &[],
        now: 1_794_297_083_234,
        git: &LocalGit,
        moves: &Filesystem,
    })
    .unwrap()
    .unwrap()
}
#[test]
fn repair_dirty_and_unregister_clean_even_after_data_directory_move() {
    let tmp = tempfile::tempdir().unwrap();
    let root = real(tmp.path());
    let data = root.join(".podcode");
    let work = data.join("agents/a/workspace");
    let repo = root.join("repo");
    init(&repo);
    let clean = work.join("nested/wt-clean");
    let dirty = work.join("wt-dirty");
    add(&repo, "feat/dirty", &dirty);
    add(&repo, "feat/clean", &clean);
    write(&dirty.join("app.ts"), "changed\n");
    write(&dirty.join("notes.txt"), "untracked\n");
    #[cfg(unix)]
    {
        let old = root.join(".agentscode");
        std::os::unix::fs::symlink(&data, &old).unwrap();
        write(
            &repo.join(".git/worktrees/wt-clean/gitdir"),
            &format!(
                "{}\n",
                old.join("agents/a/workspace/nested/wt-clean/.git")
                    .display()
            ),
        );
    }
    assert!(clean.exists());
    let row = archive_checkout(&data);
    let reports = row["worktrees"].as_array().unwrap();
    assert_eq!(reports.len(), 2);
    for (path, branch, dirty, action) in [
        ("wt-dirty", "feat/dirty", true, "repaired"),
        ("nested/wt-clean", "feat/clean", false, "unregistered"),
    ] {
        // Rebuilt from its parts, so the separators are the platform's, as the product's (ACH-601).
        let path: PathBuf = Path::new("workspace").join(path).components().collect();
        assert!(reports.contains(&json!({"path":path,"repo":repo,"branch":branch,"dirty":dirty,"action":action})),"{reports:?}");
    }
    let meta: Value =
        serde_json::from_slice(&fs::read(folder(&row).join(ARCHIVE_META)).unwrap()).unwrap();
    assert_eq!(meta["worktrees"], row["worktrees"]);
    assert!(!dirty.exists() && !clean.exists());
    let moved = folder(&row).join("workspace/wt-dirty");
    assert_eq!(fs::read(moved.join("app.ts")).unwrap(), b"changed\n");
    assert_eq!(
        git(&moved, &["status", "--porcelain"]),
        " M app.ts\n?? notes.txt\n"
    );
    let list = git(&repo, &["worktree", "list", "--porcelain"]);
    assert!(list.contains(&format!("worktree {}", moved.to_string_lossy().replace('\\', "/"))));
    for stale in [
        dirty.to_str().unwrap(),
        clean.to_str().unwrap(),
        "feat/clean",
    ] {
        assert!(!list.contains(stale), "{list}");
    }
    assert_eq!(
        fs::read(folder(&row).join("workspace/nested/wt-clean/app.ts")).unwrap(),
        b"export const a = 1;\n"
    );
    git(&repo, &["branch", "-D", "feat/clean"]);
}
#[test]
fn a_repository_inside_the_workspace_keeps_its_clean_checkout() {
    let tmp = tempfile::tempdir().unwrap();
    let root = real(tmp.path());
    let work = root.join("agents/a/workspace");
    let repo = work.join("clone");
    init(&repo);
    add(&repo, "side", &work.join("side"));
    let row = archive_checkout(&root);
    let moved = folder(&row).join("workspace");
    let side = moved.join("side");
    assert_eq!(row["worktrees"].as_array().unwrap().len(), 1);
    assert_eq!(row["worktrees"][0]["action"], "repaired");
    assert_eq!(row["worktrees"][0]["dirty"], false);
    assert_eq!(
        row["worktrees"][0]["path"],
        json!(Path::new("workspace").join("side"))
    );
    // git prints the worktree with "/" on every platform (ACH-601).
    assert!(
        git(&moved.join("clone"), &["worktree", "list", "--porcelain"])
            .contains(&format!("worktree {}", side.to_string_lossy().replace('\\', "/")))
    );
    assert_eq!(
        git(&side, &["rev-parse", "--abbrev-ref", "HEAD"]).trim(),
        "side"
    );
}
#[test]
fn unmounted_and_live_sibling_indexes_are_untouched() {
    let tmp = tempfile::tempdir().unwrap();
    let root = real(tmp.path());
    let repo = root.join("repo");
    init(&repo);
    let external = root.join("ext/other");
    add(&repo, "other", &external);
    write(&external.join("staged.txt"), "staged\n");
    git(&external, &["add", "staged.txt"]);
    fs::rename(root.join("ext"), root.join("unmounted")).unwrap();
    let mine = root.join("agents/a/workspace/a/b/c/d/e/f/mine");
    add(&repo, "mine", &mine);
    let sibling = root.join("agents/b/workspace");
    let clean = sibling.join("clean");
    let dirty = sibling.join("dirty");
    add(&repo, "b-clean", &clean);
    add(&repo, "b-dirty", &dirty);
    write(&dirty.join("app.ts"), "changed\n");
    let home = root.join("agents/a");
    #[cfg(unix)]
    std::os::unix::fs::symlink(&dirty, home.join("linked")).unwrap();
    write(
        &home.join("node_modules/pkg/.git"),
        "gitdir: /nowhere/.git/worktrees/x\n",
    );
    let found = find_worktrees(&home, 50_000);
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].dir, mine);
    let row = archive_checkout(&root);
    assert_eq!(row["worktrees"].as_array().unwrap().len(), 1);
    assert_eq!(
        row["worktrees"][0]["path"],
        json!(mine.strip_prefix(&home).unwrap().components().collect::<PathBuf>())
    );
    assert_eq!(row["worktrees"][0]["action"], "unregistered");
    let admin = repo.join(".git/worktrees");
    assert_eq!(fs::read_dir(&admin).unwrap().count(), 3);
    assert!(admin.join("other/index").is_file());
    let list = git(&repo, &["worktree", "list", "--porcelain"]);
    for path in [&clean, &dirty] {
        assert!(list.contains(&format!("worktree {}", path.to_string_lossy().replace('\\', "/"))));
    }
    assert!(!list.contains("refs/heads/mine"));
    assert_eq!(git(&dirty, &["status", "--porcelain"]).trim(), "M app.ts");
    assert_eq!(git(&clean, &["status", "--porcelain"]).trim(), "");
    fs::rename(root.join("unmounted"), root.join("ext")).unwrap();
    assert_eq!(
        git(&external, &["status", "--porcelain"]).trim(),
        "A  staged.txt"
    );
}

#[test]
fn a_partial_extra_copy_and_failed_transcript_keep_sources_and_record_failures() {
    struct DenyExtra;
    impl MoveOps for DenyExtra {
        fn rename(&self, from: &Path, to: &Path) -> io::Result<()> {
            if from.ends_with("uploads") {
                return Err(io::ErrorKind::CrossesDevices.into());
            }
            fs::rename(from, to)
        }
        fn copy(&self, _: &Path, to: &Path) -> io::Result<()> {
            fs::create_dir_all(to)?;
            fs::write(to.join("half"), "partial")?;
            Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "EACCES: permission denied (simulated mid-copy)",
            ))
        }
    }
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write(
        &root.join("agents/id1/attachments/home-file.txt"),
        "precious home file",
    );
    fs::create_dir(root.join("agents/id1/transcript.jsonl")).unwrap();
    write(&root.join("source.jsonl"), "{}\n");
    write(&root.join("uploads/img.png"), "img");
    let row = save(root, &DenyExtra).unwrap().unwrap();
    assert!(!root.join("agents/id1").exists());
    assert_eq!(
        fs::read(folder(&row).join("attachments/home-file.txt")).unwrap(),
        b"precious home file"
    );
    assert!(!folder(&row)
        .join(ARCHIVE_EXTRAS)
        .join("attachments")
        .exists());
    assert_eq!(fs::read(root.join("uploads/img.png")).unwrap(), b"img");
    let meta: Value =
        serde_json::from_slice(&fs::read(folder(&row).join(ARCHIVE_META)).unwrap()).unwrap();
    assert_eq!(meta["extras"].as_array().unwrap().len(), 1);
    assert_eq!(meta["extras"][0]["action"], "failed");
    assert_eq!(meta["extras"][0]["path"], json!(root.join("uploads")));
    assert!(meta["extras"][0]["error"]
        .as_str()
        .unwrap()
        .contains("EACCES"));
    assert_eq!(list(&root.join("archive")).len(), 1);
    assert!(row["transcriptError"].is_string());
    assert_eq!(fs::read(root.join("source.jsonl")).unwrap(), b"{}\n");
}

#[test]
fn truncation_warns_once_at_the_configured_limit() {
    // Capture only this search's stderr without changing the process-wide logger.
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "search_is_bounded_and_ignores_dependencies",
            "--nocapture",
        ])
        .output()
        .unwrap();
    assert!(output.status.success());
    assert!(String::from_utf8_lossy(&output.stdout).contains("1 passed"));
    let stderr = String::from_utf8(output.stderr).unwrap();
    let warnings: Vec<_> = stderr
        .lines()
        .filter(|line| line.contains("[archive]"))
        .collect();
    assert_eq!(warnings.len(), 1, "{stderr}");
    assert!(warnings[0].contains("stopped looking for worktrees under "));
    assert!(warnings[0].contains(" after 50 folders"));
}
