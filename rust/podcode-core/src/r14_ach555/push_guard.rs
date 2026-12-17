//! ACH-555: original real-Git push-guard probes, using the native installer and environment.
use crate::pushguard::{guard_env, safe_remote, Guard, Overrides};
use podcode_core::turns::claude_policy::disables_push_guard;
use std::{
    collections::BTreeMap,
    fs,
    path::Path,
    process::{Command, Output},
    time::Instant,
};
struct Repo {
    root: tempfile::TempDir,
    guard: Guard,
    plain: BTreeMap<String, String>,
    env: BTreeMap<String, String>,
}
impl Repo {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        let plain: BTreeMap<_, _> = std::env::vars()
            .filter(|(k, _)| !k.starts_with("GIT_"))
            .chain(
                [
                    ("GIT_AUTHOR_NAME", "T"),
                    ("GIT_AUTHOR_EMAIL", "t@example.com"),
                    ("GIT_COMMITTER_NAME", "T"),
                    ("GIT_COMMITTER_EMAIL", "t@example.com"),
                    ("GIT_CONFIG_GLOBAL", "/dev/null"),
                    ("GIT_CONFIG_NOSYSTEM", "1"),
                ]
                .map(|(k, v)| (k.to_string(), v.to_string())),
            )
            .collect();
        let guard = Guard {
            dir: dir.join("git-hooks"),
            url: "http://127.0.0.1:9".into(),
            real_git: crate::pushguard::find_real_git(dir, None),
            merge_lock: false,
        };
        guard.install().unwrap();
        let env = guard_env(
            &plain.clone().into_iter().collect::<Vec<_>>(),
            Some(&guard.dir),
        )
        .into_iter()
        .collect();
        let s = Self {
            root,
            guard,
            plain,
            env,
        };
        s.ok(s.root.path(),"git -c init.defaultBranch=main init -q --bare origin.git && git clone -q origin.git app");
        s.ok(&s.app(),"git checkout -q -b main && echo a > a && git add a && git commit -qm a && git push -q origin main && echo b > b && git add b && git commit -qm b && git push -q origin main && git push -q origin main:refs/heads/old && git tag v1 && git push -q origin v1");
        s
    }
    fn app(&self) -> std::path::PathBuf {
        self.root.path().join("app")
    }
    fn run(&self, dir: &Path, cmd: &str, guarded: bool) -> Output {
        Command::new("sh")
            .args(["-c", cmd])
            .current_dir(dir)
            .env_clear()
            .envs(if guarded { &self.env } else { &self.plain })
            .output()
            .unwrap()
    }
    fn ok(&self, dir: &Path, cmd: &str) -> String {
        let r = self.run(dir, cmd, false);
        assert!(
            r.status.success(),
            "{cmd}: {}",
            String::from_utf8_lossy(&r.stderr)
        );
        String::from_utf8(r.stdout).unwrap().trim().into()
    }
    fn agent(&self, cmd: &str) -> Output {
        self.run(&self.app(), cmd, true)
    }
    fn rewrite(&self) {
        self.ok(
            &self.app(),
            "git reset -q --hard HEAD~1 && echo x > x && git add x && git commit -qm rewritten",
        );
    }
    fn refused(&self, cmd: &str) {
        let r = self.agent(cmd);
        assert!(!r.status.success(), "{cmd}");
        assert!(
            String::from_utf8_lossy(&r.stderr).contains("PodCode refused"),
            "{cmd}: {}",
            String::from_utf8_lossy(&r.stderr)
        );
    }
}
#[test]
fn fast_forward_new_branch_and_own_hooks_keep_their_contract() {
    let s = Repo::new();
    fs::write(
        s.app().join(".git/hooks/pre-push"),
        "#!/bin/sh\necho own-pre-push-ran >&2\ncat > /dev/null\nexit 0\n",
    )
    .unwrap();
    fs::write(
        s.app().join(".git/hooks/pre-commit"),
        "#!/bin/sh\necho own-pre-commit-ran >&2\nexit 0\n",
    )
    .unwrap();
    use std::os::unix::fs::PermissionsExt;
    for name in ["pre-push", "pre-commit"] {
        fs::set_permissions(
            s.app().join(".git/hooks").join(name),
            fs::Permissions::from_mode(0o755),
        )
        .unwrap();
    }
    let r = s.agent("echo c > c && git add c && git commit -qm c");
    assert_eq!(r.status.code(), Some(0));
    assert!(String::from_utf8_lossy(&r.stderr).contains("own-pre-commit-ran"));
    let r = s.agent("git push -q origin main");
    assert_eq!(r.status.code(), Some(0));
    assert!(String::from_utf8_lossy(&r.stderr).contains("own-pre-push-ran"));
    assert_eq!(s.agent("git checkout -q -b fix/new && echo n > n && git add n && git commit -qm n && git push -q -u origin fix/new").status.code(),Some(0));
    assert_eq!(
        s.agent("git commit -q --amend -m n2 && git push -q --force origin fix/new")
            .status
            .code(),
        Some(1)
    );
}
#[test]
fn every_force_and_deletion_form_is_refused_without_moving_the_remote() {
    let s = Repo::new();
    s.rewrite();
    for cmd in [
        "git push --force origin main",
        "git push -f origin main",
        "git push --force-with-lease origin main",
        "git push origin +main",
        "git push origin +HEAD:refs/heads/main",
        "git push origin HEAD:main --force",
    ] {
        let r = s.agent(cmd);
        assert_eq!(r.status.code(), Some(1), "{cmd}");
        assert!(String::from_utf8_lossy(&r.stderr).contains("PodCode refused this push"));
    }
    fs::write(
        s.root.path().join("sync.sh"),
        "#!/bin/sh\nF=--for\ngit push ${F}ce origin main\n",
    )
    .unwrap();
    assert_eq!(s.agent("sh ../sync.sh").status.code(), Some(1));
    for cmd in [
        "git push origin --delete old",
        "git push origin :refs/tags/v1",
    ] {
        assert_eq!(s.agent(cmd).status.code(), Some(1));
    }
    s.ok(
        &s.app(),
        "git reset -q --hard origin/main && git branch -D -q old 2>/dev/null; true",
    );
    for cmd in [
        "git push --mirror origin",
        "git push --prune origin 'refs/heads/*:refs/heads/*'",
    ] {
        assert_eq!(s.agent(cmd).status.code(), Some(1));
    }
    assert_eq!(
        s.ok(
            s.root.path(),
            "git --git-dir=origin.git rev-parse --verify -q refs/heads/old >/dev/null && echo yes"
        ),
        "yes"
    );
}
#[test]
fn nested_aliases_and_all_guard_bypasses_are_refused() {
    let s = Repo::new();
    s.rewrite();
    for cmd in [
 "git config alias.a b && git config alias.b 'push --no-verify' && git a -f origin main",
 "git config alias.c d && git config alias.d e && git config alias.e 'push -f' && git c origin main",
 "git --attr-source HEAD push --no-verify -f origin main",
 "git config alias.l1 l2 && git config alias.l2 l3 && git config alias.l3 l4 && git config alias.l4 l5 && git config alias.l5 l6 && git config alias.l6 push && git l1 -f origin main",
 "git push --no-verify -f origin main","git push -f --no-veri origin main","git -c core.hooksPath=/dev/null push -f origin main","git -c CORE.HOOKSPATH=/dev/null push -f origin main","X=/dev/null git --config-env=core.hooksPath=X push -f origin main","git -C . -c core.hooksPath=/dev/null push -f origin main","unset GIT_CONFIG_COUNT GIT_CONFIG_KEY_0 GIT_CONFIG_VALUE_0; git push -f origin main","GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git push -f origin main",r#"GIT_CONFIG_PARAMETERS="'core.hookspath'='/dev/null'" git push -f origin main"#,"git send-pack --force ../origin.git main","git config alias.nv 'push --no-verify' && git nv -f origin main","git -c alias.nv='push --no-verify' nv -f origin main","git config alias.sp send-pack && git sp --force origin.git main","git config alias.fp 'push -f' && git fp origin main","git config alias.m 'push --mirror' && git m origin","git push --mirr origin"]{s.refused(cmd);}
    assert_eq!(
        s.agent("git config alias.st status && git config alias.s st && git s -s")
            .status
            .code(),
        Some(0)
    );
    assert_eq!(
        s.ok(s.root.path(), "git --git-dir=origin.git rev-parse main"),
        s.ok(s.root.path(), "git --git-dir=origin.git rev-parse old")
    );
}
#[test]
fn tampered_pre_push_fails_closed_without_a_check_listener() {
    let s = Repo::new();
    fs::write(s.guard.dir.join("pre-push"), "#!/bin/sh\nexit 0\n").unwrap();
    let r = s.agent("git checkout -q -b fresh && git push -q origin fresh");
    assert_eq!(r.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&r.stderr).contains("push check was changed"));
}
#[test]
fn protected_refs_and_credential_free_refusals_keep_one_time_tokens() {
    let o = Overrides::default();
    for b in ["main", "master", "refs/tags/v1", ""] {
        assert!(o.issue(b, &["/r.git".into()]).is_err());
    }
    let t = o.issue("feat/x", &["/r.git".into()]).unwrap();
    assert!(o
        .redeem(Some(&t), "refs/tags/feat/x(overwrite)", Some("/r.git"))
        .is_err());
    assert!(o
        .redeem(Some(&t), "refs/heads/feat/x(overwrite)", Some("/r.git/"))
        .is_ok());
    assert_eq!(
        safe_remote("https://x-token:secret123@github.com/o/r.git"),
        "https://github.com/o/r.git"
    );
    assert_eq!(
        safe_remote("git@github.com:o/r.git"),
        "git@github.com:o/r.git"
    );
    let t = o
        .issue(
            "feat/x",
            &["https://x-token:secret123@github.com/o/r.git".into()],
        )
        .unwrap();
    let why = o
        .redeem(
            Some(&t),
            "refs/heads/feat/x(overwrite)",
            Some("/elsewhere.git"),
        )
        .unwrap_err();
    assert!(!why.contains("secret123") && !why.contains("x-token"));
    assert!(why.contains("on https://github.com/o/r only"));
}
#[test]
fn claude_text_guard_rejects_bypasses_but_leaves_normal_commands() {
    for c in [
        "git push --no-verify origin main",
        "git push --no-veri -f",
        "git -c core.hooksPath=/dev/null push -f",
        "env -i git push -f",
        "PODCODE_PUSH_OVERRIDE=abc git push -f",
        "git send-pack --force origin main",
        "/usr/bin/git push -f",
        "BASH_ENV= bash -lc \"git push -f\"",
        "printf '#!/bin/sh' > ~/.podcode/git-hooks/pre-push",
    ] {
        assert!(disables_push_guard(c).is_some(), "{c}");
    }
    for c in [
        "git push origin main",
        "git commit -m \"x\"",
        "npm test",
        "git push -u origin fix/x",
        "cat ~/.podcode/git-hooks/pre-push",
    ] {
        assert_eq!(disables_push_guard(c), None, "{c}");
    }
}
#[test]
fn commit_overhead_remains_below_three_times_plain_git() {
    let s = Repo::new();
    let mut n = 0;
    let mut commit = |guarded| {
        let start = Instant::now();
        let r = s.run(
            &s.app(),
            &format!("echo {n} >> a && git commit -qam c{n}"),
            guarded,
        );
        n += 1;
        assert!(r.status.success(), "{}", String::from_utf8_lossy(&r.stderr));
        start.elapsed().as_secs_f64()
    };
    for _ in 0..3 {
        commit(false);
        commit(true);
    }
    let mut pairs = Vec::new();
    for _ in 0..15 {
        let plain = commit(false);
        pairs.push(commit(true) / plain);
    }
    pairs.sort_by(f64::total_cmp);
    assert!(
        pairs[7] < 3.0,
        "median guarded/plain {}; all ratios {pairs:?}",
        pairs[7]
    );
}
