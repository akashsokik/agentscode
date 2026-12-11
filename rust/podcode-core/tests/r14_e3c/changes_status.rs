use podcode_core::git::{git_diff, git_status};
use serde_json::{json, Value};
use std::{fs, path::Path, process::Command};

fn git(root: &Path, args: &[&str]) {
    let mut cmd = Command::new("git");
    cmd.args(["-c", "user.name=t", "-c", "user.email=t@t"])
        .args(args)
        .current_dir(root)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1");
    for key in [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_INDEX_FILE",
        "GIT_COMMON_DIR",
    ] {
        cmd.env_remove(key);
    }
    let out = cmd.output().unwrap();
    assert!(
        out.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
}

fn repo() -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    let p = dir.path();
    git(p, &["init", "-q", "-b", "feat/x"]);
    fs::create_dir_all(p.join("src/index")).unwrap();
    fs::create_dir(p.join("docs")).unwrap();
    fs::write(p.join("src/index/worker.ts"), "a\nb\nc\nd\ne\nf\ng\nh\n").unwrap();
    fs::write(p.join("docs/keyboard.md"), "1\n2\n3\n").unwrap();
    fs::write(p.join("package.json"), "{}\n").unwrap();
    git(p, &["add", "-A"]);
    git(p, &["commit", "-q", "-m", "base"]);
    git(
        p,
        &[
            "mv",
            "src/index/worker.ts",
            "src/index/search-index.worker.ts",
        ],
    );
    fs::write(
        p.join("src/index/search-index.worker.ts"),
        "a\nb\nc\nd\ne\nf\ng\nh\ni\n",
    )
    .unwrap();
    git(p, &["add", "-A"]);
    fs::remove_file(p.join("docs/keyboard.md")).unwrap();
    fs::write(p.join("package.json"), "{\"a\":1}\n").unwrap();
    fs::write(p.join("src/index/new.ts"), "x\ny\n").unwrap();
    dir
}
fn file<'a>(status: &'a Value, name: &str) -> &'a Value {
    status["files"]
        .as_array()
        .unwrap()
        .iter()
        .find(|f| f["path"] == name)
        .unwrap()
}
fn executable(path: &Path, text: &str) {
    fs::write(path, text).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
    }
}

#[test]
fn numstat_keeps_new_name_counts_and_binary_zero() {
    // Exercise the original numstat vectors through real Git: rename 1/0, pkg 2/3, binary -/-.
    // The private porcelain vector remains in git::r14_e3c_porcelain_vector.
    let dir = tempfile::tempdir().unwrap();
    let p = dir.path();
    git(p, &["init", "-q", "-b", "main"]);
    fs::create_dir(p.join("src")).unwrap();
    fs::write(p.join("src/old.ts"), "a\nb\nc\nd\ne\nf\ng\nh\n").unwrap();
    fs::write(p.join("pkg.json"), "one\ntwo\nthree\n").unwrap();
    fs::write(p.join("img.png"), b"\0old").unwrap();
    git(p, &["add", "-A"]);
    git(p, &["commit", "-q", "-m", "base"]);
    git(p, &["mv", "src/old.ts", "src/new.ts"]);
    fs::write(p.join("src/new.ts"), "a\nb\nc\nd\ne\nf\ng\nh\ni\n").unwrap();
    fs::write(p.join("pkg.json"), "new\nlines\n").unwrap();
    fs::write(p.join("img.png"), b"\0new").unwrap();
    git(p, &["add", "-A"]);
    let status = git_status(p, None);
    for (name, added, removed) in [("src/new.ts", 1, 0), ("pkg.json", 2, 3), ("img.png", 0, 0)] {
        let f = file(&status, name);
        assert_eq!(
            json!({"added":f["added"],"removed":f["removed"]}),
            json!({"added":added,"removed":removed})
        );
    }
    assert!(!status["files"]
        .as_array()
        .unwrap()
        .iter()
        .any(|f| f["path"] == "src/old.ts"));
}
#[test]
fn changes_report_all_kinds_and_rename_counts() {
    let d = repo();
    let s = git_status(d.path(), None);
    assert_eq!(s["isRepo"], true);
    assert_eq!(s["branch"], "feat/x");
    assert_eq!(
        *file(&s, "src/index/search-index.worker.ts"),
        json!({"path":"src/index/search-index.worker.ts","status":"R","added":1,"removed":0,"from":"src/index/worker.ts"})
    );
    assert_eq!(file(&s, "docs/keyboard.md")["status"], "D");
    assert_eq!(file(&s, "docs/keyboard.md")["removed"], 3);
    assert_eq!(file(&s, "package.json")["status"], "M");
    assert_eq!(file(&s, "src/index/new.ts")["status"], "??");
    assert_eq!(file(&s, "src/index/new.ts")["added"], 2);
    assert_eq!(
        s["files"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|f| f.get("from").is_some())
            .count(),
        1
    );
}
#[test]
fn a_subfolder_uses_relative_paths_including_rename_source() {
    let d = repo();
    let s = git_status(&d.path().join("src"), None);
    let f = s["files"]
        .as_array()
        .unwrap()
        .iter()
        .find(|f| f["status"] == "R")
        .unwrap();
    assert_eq!(
        json!({"path":f["path"],"from":f["from"]}),
        json!({"path":"index/search-index.worker.ts","from":"index/worker.ts"})
    );
    assert!(!s["files"]
        .as_array()
        .unwrap()
        .iter()
        .any(|f| f["path"] == "package.json"));
}
#[test]
fn status_does_not_run_repository_fsmonitor() {
    let d = repo();
    let probe = tempfile::tempdir().unwrap();
    let marker = probe.path().join("ran");
    let script = probe.path().join("fsmonitor.sh");
    executable(
        &script,
        &format!("#!/bin/sh\ntouch '{}'\n", marker.display()),
    );
    git(
        d.path(),
        &["config", "core.fsmonitor", script.to_str().unwrap()],
    );
    assert!(!git_status(d.path(), None)["files"]
        .as_array()
        .unwrap()
        .is_empty());
    assert!(!marker.exists());
}
#[test]
fn outside_git_is_empty() {
    let d = tempfile::tempdir().unwrap();
    let s = git_status(d.path(), None);
    assert_eq!(
        json!({"isRepo":s["isRepo"],"files":s["files"]}),
        json!({"isRepo":false,"files":[]})
    );
}
#[test]
fn status_and_diff_never_run_repository_programs() {
    let d = repo();
    let p = d.path();
    let probe = tempfile::tempdir().unwrap();
    let marker = probe.path().join("ran.txt");
    let script = probe.path().join("prog.sh");
    fs::write(
        p.join(".gitattributes"),
        "*.txt filter=evil diff=evil\n*.json filter=evil diff=evil\n",
    )
    .unwrap();
    fs::write(p.join("notes.txt"), "one\ntwo\n").unwrap();
    executable(
        &script,
        &format!(
            "#!/bin/sh\nprintf '%s ' \"$0\" >> '{}'\ncat\n",
            marker.display()
        ),
    );
    for key in [
        "core.fsmonitor",
        "filter.evil.clean",
        "filter.evil.process",
        "diff.external",
        "diff.evil.textconv",
        "diff.evil.command",
        "core.pager",
    ] {
        git(p, &["config", key, script.to_str().unwrap()]);
    }
    git(
        p,
        &["config", "core.hooksPath", probe.path().to_str().unwrap()],
    );
    let s = git_status(p, None);
    assert!(s["files"]
        .as_array()
        .unwrap()
        .iter()
        .any(|f| f["path"] == "package.json"));
    let tracked = git_diff(p, "package.json").unwrap();
    assert_eq!(tracked["status"], "M");
    let lines = tracked["diff"]
        .as_str()
        .unwrap()
        .lines()
        .collect::<Vec<_>>();
    assert!(lines.contains(&"-{}"));
    assert!(lines.contains(&"+{\"a\":1}"));
    let untracked = git_diff(p, "notes.txt").unwrap();
    assert_eq!(untracked["status"], "??");
    assert!(untracked["diff"]
        .as_str()
        .unwrap()
        .lines()
        .any(|s| s == "+one"));
    let renamed = git_diff(p, "src/index/search-index.worker.ts").unwrap();
    assert!(renamed["diff"].as_str().unwrap().lines().any(|s| s == "+i"));
    assert!(!marker.exists());
}
#[test]
fn unborn_and_detached_branches_keep_the_original_shape() {
    let d = tempfile::tempdir().unwrap();
    git(d.path(), &["init", "-q", "-b", "main"]);
    fs::write(d.path().join("x.ts"), "x\n").unwrap();
    let s = git_status(d.path(), None);
    assert_eq!(s["branch"], "main");
    assert_eq!(
        s["files"]
            .as_array()
            .unwrap()
            .iter()
            .map(|f| f["status"].clone())
            .collect::<Vec<_>>(),
        vec![json!("??")]
    );
    let d = repo();
    git(d.path(), &["stash", "-q", "--include-untracked"]);
    git(d.path(), &["checkout", "-q", "--detach"]);
    assert_eq!(git_status(d.path(), None)["branch"], Value::Null);
}
#[test]
fn http_workspace_symlinks_and_traversal_stay_inside() {
    let d = tempfile::tempdir().unwrap();
    let p = d.path();
    let root = p.join("ws");
    fs::create_dir(&root).unwrap();
    fs::write(p.join("outside.txt"), "x").unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(p.join("outside.txt"), root.join("link.txt")).unwrap();
    #[cfg(windows)]
    std::os::windows::fs::symlink_file(p.join("outside.txt"), root.join("link.txt")).unwrap();
    assert_eq!(
        podcode_core::files::resolve_inside(&root, "link.txt")
            .unwrap_err()
            .status,
        403
    );
    assert_eq!(
        podcode_core::files::resolve_inside(&root, "../outside.txt")
            .unwrap_err()
            .status,
        403
    );
    assert_eq!(
        podcode_core::files::resolve_inside(&root, "").unwrap().1,
        fs::canonicalize(root).unwrap()
    );
}
