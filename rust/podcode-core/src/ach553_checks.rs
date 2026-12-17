//! ACH-553. The checks.ts policy, real Git fixtures and process boundary.
use super::*;
use std::fs;
use std::os::unix::fs::PermissionsExt;

fn env(dir: &Path) -> Vec<(String, String)> {
    vec![
        (
            "PATH".into(),
            format!("{}:{}", dir.display(), std::env::var("PATH").unwrap()),
        ),
        ("HOME".into(), dir.display().to_string()),
        ("GIT_CONFIG_NOSYSTEM".into(), "1".into()),
        ("GIT_CONFIG_GLOBAL".into(), "/dev/null".into()),
    ]
}

fn stub(dir: &Path, name: &str, body: &str) {
    let p = dir.join(name);
    fs::write(&p, format!("#!/bin/sh\n{body}\n")).unwrap();
    fs::set_permissions(p, fs::Permissions::from_mode(0o755)).unwrap();
}

#[tokio::test]
async fn rejects_before_exec_and_builds_safe_arguments() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    stub(dir, "git", "touch ran");
    for command in [
        "git push",
        "git commit",
        "git checkout main",
        "git reset --hard",
        "git clean -fd",
        "npm install",
        "npm run build",
        "npm publish",
        "rm -rf /",
        "sh -c ls",
        "git",
        "",
    ] {
        assert!(
            check_args(command, &Options::default()).is_err(),
            "{command}"
        );
    }
    assert!(
        run_check(
            dir,
            "git push",
            &Options::default(),
            &env(dir),
            HEAVY_QUEUE_MAX
        )
        .await
        .is_err()
    );
    for revision in ["--output=/tmp/x", "-p", "main..-x", "a b", "x;rm"] {
        assert!(
            check_args(
                "git log",
                &Options {
                    r#ref: Some(revision.into()),
                    ..Default::default()
                }
            )
            .is_err(),
            "{revision}"
        );
    }
    assert!(!dir.join("ran").exists());
    let diff = check_args(
        "git diff",
        &Options {
            stat: true,
            r#ref: Some("main..feature".into()),
            ..Default::default()
        },
    )
    .unwrap()
    .args;
    for flag in [
        "core.fsmonitor=false",
        "core.pager=cat",
        "diff.external=",
        "--no-pager",
        "--no-ext-diff",
        "--no-textconv",
    ] {
        assert!(diff.iter().any(|s| s == flag), "{flag}");
    }
    assert!(diff.ends_with(&["--stat".into(), "main..feature".into(), "--".into()]));
    let log = check_args(
        "git log",
        &Options {
            count: Some(500.),
            ..Default::default()
        },
    )
    .unwrap();
    assert!(
        log.args
            .ends_with(&["-n".into(), "100".into(), "--".into()])
    );
}

#[tokio::test]
async fn npm_requires_full_access_and_a_script_and_keeps_the_output_tail() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path().canonicalize().unwrap();
    let base = env(&dir);
    stub(
        &dir,
        "npm",
        &format!(
            r#"printf '%s\n' "$PWD" "$#" "$1" > invoked
printf '%0{}d' 0
printf '2 failing' >&2
exit 1"#,
            CHECK_OUTPUT_CAP + 10
        ),
    );
    let allow = Options {
        scripts: true,
        ..Default::default()
    };
    assert!(
        run_check(
            &dir,
            "npm test",
            &Options::default(),
            &base,
            HEAVY_QUEUE_MAX
        )
        .await
        .unwrap_err()
        .0
        .contains("Full access")
    );
    assert!(
        run_check(&dir, "npm test", &allow, &base, HEAVY_QUEUE_MAX)
            .await
            .unwrap_err()
            .0
            .contains("no \"test\" script")
    );
    assert!(!dir.join("invoked").exists());
    fs::write(
        dir.join("package.json"),
        r#"{"scripts":{"test":"node --test","typecheck":"tsc"}}"#,
    )
    .unwrap();
    let result = run_check(&dir, "npm test", &allow, &base, HEAVY_QUEUE_MAX)
        .await
        .unwrap();
    assert_eq!(
        fs::read_to_string(dir.join("invoked")).unwrap(),
        format!("{}\n1\ntest\n", dir.display())
    );
    assert_eq!(result["exitCode"], 1);
    let output = result["output"].as_str().unwrap();
    assert!(output.ends_with("2 failing"));
    assert_eq!(output.len(), CHECK_OUTPUT_CAP);
    assert!(result["note"].as_str().unwrap().contains("last"));
    assert!(
        run_check(&dir, "npm run lint", &allow, &base, HEAVY_QUEUE_MAX)
            .await
            .unwrap_err()
            .0
            .contains("no \"lint\" script")
    );
}

fn git(dir: &Path, args: &[&str]) -> String {
    let result = Command::new("git")
        .current_dir(dir)
        .env_clear()
        .envs(env(dir))
        .args(["-c", "user.email=t@t", "-c", "user.name=T"])
        .args(args)
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "{args:?} {}",
        String::from_utf8_lossy(&result.stderr)
    );
    String::from_utf8(result.stdout).unwrap().trim().into()
}
fn repo(dir: &Path, subject: &str) {
    git(dir, &["init", "-q", "-b", "main"]);
    fs::write(dir.join("a.txt"), "one\n").unwrap();
    git(dir, &["add", "."]);
    git(dir, &["commit", "-qm", subject]);
    fs::write(dir.join("a.txt"), "two\n").unwrap();
}

#[tokio::test]
async fn git_reads_own_status_log_and_head_even_under_a_hook() {
    let tmp = tempfile::tempdir().unwrap();
    let other = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    repo(dir, "First");
    repo(other.path(), "Victim");
    let mut base = env(dir);
    let opts = Options {
        count: Some(5.),
        ..Default::default()
    };
    let check = |command| run_check(dir, command, &opts, &base, HEAVY_QUEUE_MAX);
    let status = check("git status").await.unwrap();
    assert_eq!(status["exitCode"], 0);
    assert!(
        status["output"]
            .as_str()
            .unwrap()
            .contains("## main\n M a.txt")
    );
    assert!(
        check("git log").await.unwrap()["output"]
            .as_str()
            .unwrap()
            .contains("First")
    );
    assert!(!dir.join(".git/index.lock").exists());
    let victim = other.path().join(".git");
    let index = victim.join("index");
    let before = fs::read(&index).unwrap();
    base.push(("GIT_DIR".into(), victim.display().to_string()));
    base.push(("GIT_INDEX_FILE".into(), index.display().to_string()));
    fs::write(dir.join("new.txt"), "x\n").unwrap();
    let opts = Options::default();
    let head = run_check(dir, "git rev-parse", &opts, &base, HEAVY_QUEUE_MAX)
        .await
        .unwrap();
    assert_eq!(
        head["output"].as_str().unwrap().trim(),
        git(dir, &["rev-parse", "HEAD"])
    );
    let status = run_check(dir, "git status", &opts, &base, HEAVY_QUEUE_MAX)
        .await
        .unwrap();
    assert!(status["output"].as_str().unwrap().contains("?? new.txt"));
    assert_eq!(fs::read(index).unwrap(), before);
}

#[tokio::test]
async fn local_program_filters_and_included_gpg_are_refused() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path().canonicalize().unwrap();
    repo(&dir, "First");
    let base = env(&dir);
    let opts = Options::default();
    let check = |cmd| run_check(&dir, cmd, &opts, &base, HEAVY_QUEUE_MAX);
    git(&dir, &["config", "filter.evil.clean", "touch ran; cat"]);
    fs::write(dir.join(".gitattributes"), "* filter=evil\n").unwrap();
    for cmd in ["git status", "git diff", "git log", "git show"] {
        assert!(
            check(cmd)
                .await
                .unwrap_err()
                .0
                .contains("filter.evil.clean"),
            "{cmd}"
        );
    }
    assert!(!dir.join("ran").exists());
    git(&dir, &["config", "--unset", "filter.evil.clean"]);
    let included = dir.join("extra.cfg");
    fs::write(
        &included,
        "[gpg]\n\tprogram = fake-gpg\n[log]\n\tshowSignature = true\n",
    )
    .unwrap();
    git(
        &dir,
        &["config", "include.path", included.to_str().unwrap()],
    );
    assert!(
        check("git log")
            .await
            .unwrap_err()
            .0
            .contains("gpg.program")
    );
    git(&dir, &["config", "--unset", "include.path"]);
    git(&dir, &["config", "core.fsmonitor", "false"]);
    assert_eq!(check("git log").await.unwrap()["exitCode"], 0);
}
