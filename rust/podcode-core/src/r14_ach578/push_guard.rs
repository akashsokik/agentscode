//! ACH-578: tests/pushGuard.test.ts's last retained sites, natively. The real process family serves
//! the hooks' POST /api/push-guard/check and /redeem on a loopback port, described at boot as under
//! core=rust (families/process.rs `boot`), and the core's own turn-start check
//! (Runtime::ensure_push_guard) puts back what changed. Real repositories, real git, real shells.
use crate::core_runtime::runtime::Runtime;
use crate::core_runtime::super_commands::{main_lines, push_remotes};
use crate::families::process::ProcessFamily;
use crate::family::{Context, Family};
use crate::pushguard::{guard_env, safe_remote, Overrides};
use podcode_core::turns::claude_policy::disables_push_guard;
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    process::Output,
    sync::Arc,
};

/// pushGuard.test.ts BASE: the environment without GIT_ variables, git's identity and no user config.
fn base() -> BTreeMap<String, String> {
    std::env::vars()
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
        .collect()
}

/// The variable a push names its token in (pre-push.sh), spelled in parts so the agents' own text
/// check on shell commands does not read this source as a made-up override.
const OVERRIDE_VAR: &str = concat!("PODCODE_PUSH", "_OVERRIDE");

fn text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

/// `sh -c cmd` in `cwd` with exactly `env`.
async fn sh(cwd: &Path, cmd: &str, env: &BTreeMap<String, String>) -> Output {
    tokio::process::Command::new("sh")
        .args(["-c", cmd])
        .current_dir(cwd)
        .env_clear()
        .envs(env)
        .output()
        .await
        .unwrap()
}

/// setup(): a clone with a bare origin, its guard written and served by the process family at boot.
struct Live {
    root: tempfile::TempDir,
    hooks: PathBuf,
    core: Arc<Runtime>,
    plain: BTreeMap<String, String>,
    agent: BTreeMap<String, String>,
}

impl Live {
    async fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let data = fs::canonicalize(root.path()).unwrap().join("data");
        fs::create_dir_all(&data).unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let ctx = Context::new(data.clone(), crate::proxy::NO_TYPESCRIPT, None);
        let core = Runtime::boot(&data, Vec::new()).unwrap();
        ctx.set_core(core.clone());
        ctx.set_public_port(port);
        let front = Arc::new(crate::proxy::Front { upstream: crate::proxy::NO_TYPESCRIPT, hooks: Arc::new(crate::events::NoHooks), families: Vec::new(), context: ctx });
        let family = Arc::new(ProcessFamily::default());
        family.boot(&front);
        let hooks = data.join("git-hooks");
        assert!(fs::read_to_string(hooks.join("pre-push")).unwrap().contains(&format!("url='http://127.0.0.1:{port}'")), "the hooks ask the family on this port");
        let (f, fr) = (family.clone(), front.clone());
        tokio::spawn(async move {
            use hyper::server::conn::http1;
            use hyper_util::rt::TokioIo;
            loop {
                let Ok((stream, _)) = listener.accept().await else { return };
                let (family, front) = (f.clone(), fr.clone());
                tokio::spawn(async move {
                    let service = hyper::service::service_fn(move |req| {
                        let (family, front) = (family.clone(), front.clone());
                        async move {
                            Ok::<_, std::convert::Infallible>(match family.handle(req, &front.context).await {
                                Ok(answer) => answer,
                                Err(_) => crate::proxy::full(hyper::StatusCode::NOT_FOUND, "text/plain", "handed back"),
                            })
                        }
                    });
                    let _ = http1::Builder::new().serve_connection(TokioIo::new(stream), service).await;
                });
            }
        });
        let plain = base();
        let agent: BTreeMap<_, _> = guard_env(&plain.clone().into_iter().collect::<Vec<_>>(), Some(&hooks)).into_iter().collect();
        let live = Live { root, hooks, core, plain, agent };
        live.ok(live.root.path(), "git -c init.defaultBranch=main init -q --bare origin.git && git clone -q origin.git app").await;
        live.ok(&live.app(), "git checkout -q -b main && echo a > a && git add a && git commit -qm a && git push -q origin main && echo b > b && git add b && git commit -qm b && git push -q origin main && git push -q origin main:refs/heads/old && git tag v1 && git push -q origin v1").await;
        live
    }
    fn app(&self) -> PathBuf {
        self.root.path().join("app")
    }
    fn dir(&self) -> PathBuf {
        self.root.path().to_path_buf()
    }
    /// `ok`: a command run as the user would, which must succeed.
    async fn ok(&self, cwd: &Path, cmd: &str) -> String {
        let r = sh(cwd, cmd, &self.plain).await;
        assert_eq!(r.status.code(), Some(0), "{cmd}\n{}", text(&r.stderr));
        text(&r.stdout).trim().to_string()
    }
    /// `s.sh(cwd, cmd)`: a command run in an agent's shell (the guard's environment).
    async fn agent_sh(&self, cwd: &Path, cmd: &str) -> Output {
        sh(cwd, cmd, &self.agent).await
    }
}

/// T7 (Rhea round 4) and L3, L5: a force-push the user approved is one feature branch on that
/// project's remote, once. A made-up token, a token file, another repository or another branch do nothing.
#[tokio::test(flavor = "multi_thread")]
async fn an_approved_force_push_is_one_feature_branch_on_the_projects_remote_once() {
    let s = Live::new().await;
    let remote = s.ok(&s.app(), "git remote get-url --push origin").await;
    s.ok(&s.app(), "git checkout -q -b feat origin/old && git reset -q --hard HEAD~1 && echo x > x && git add x && git commit -qm rewritten").await;
    let live = &s;
    let push = move |token: String, target: &'static str| {
        let (app, cmd) = (live.app(), format!("{OVERRIDE_VAR}={token} git push -q --force origin {target}"));
        async move { live.agent_sh(&app, &cmd).await }
    };
    assert_eq!(push("deadbeefdeadbeefdeadbeef".into(), "HEAD:old").await.status.code(), Some(1), "a made-up token");
    // T7: a token file the agent writes itself, where tokens used to live.
    fs::create_dir_all(s.hooks.join("overrides")).unwrap();
    fs::write(s.hooks.join("overrides").join("a".repeat(24)), "x").unwrap();
    assert_eq!(push("a".repeat(24), "HEAD:old").await.status.code(), Some(1), "a forged token file");
    // L5: bound to the project's remote, not only the branch name. take_action force_push issues into
    // the process's one set of tokens, the one the family redeems from (ACH-429).
    let overrides = crate::pushguard::shared();
    let elsewhere = overrides.issue("old", &["/some/other/repo.git".into()]).unwrap();
    let r0 = push(elsewhere, "HEAD:old").await;
    assert_eq!(r0.status.code(), Some(1), "another repository");
    assert!(text(&r0.stderr).contains("did not take the token: the token is for old on /some/other/repo only"), "{}", text(&r0.stderr));
    // L3: a wrong ref does not use the token up; the right push still goes.
    let token = overrides.issue("old", &[remote]).unwrap();
    let r1 = push(token.clone(), "HEAD:main").await;
    assert_eq!(r1.status.code(), Some(1), "another branch");
    assert!(text(&r1.stderr).contains("the token is for old only; it is still good for that push"), "{}", text(&r1.stderr));
    let r = push(token.clone(), "HEAD:old").await;
    assert_eq!(r.status.code(), Some(0), "{}", text(&r.stderr));
    assert!(text(&r.stderr).contains("the force-push you approved, once"), "{}", text(&r.stderr));
    s.ok(&s.app(), "git commit -q --amend -m again").await;
    assert_eq!(push(token, "HEAD:old").await.status.code(), Some(1), "used once");
    assert!(Overrides::default().redeem(Some("not-a-token"), "", None).is_err());
    assert!(overrides.redeem(Some("not-a-token"), "", None).is_err());
    s.core.shutdown();
}

/// T12: a changed pre-push is put back before the push (the shim asks the family's check route) and
/// before each turn (the core's own check), and the files put back are named.
#[tokio::test(flavor = "multi_thread")]
async fn a_changed_pre_push_is_put_back_before_the_push_and_before_each_turn() {
    let s = Live::new().await;
    s.ok(&s.app(), "git reset -q --hard HEAD~1 && echo x > x && git add x && git commit -qm rewritten").await;
    fs::write(s.hooks.join("pre-push"), "#!/bin/sh\nexit 0\n").unwrap();
    let r = s.agent_sh(&s.app(), "git push -f origin main").await;
    assert_eq!(r.status.code(), Some(1), "{}", text(&r.stderr));
    assert!(text(&r.stderr).contains("PodCode refused this push"), "{}", text(&r.stderr));
    fs::write(s.hooks.join("bin").join("git"), "#!/bin/sh\nexec /usr/bin/git \"$@\"\n").unwrap();
    assert_eq!(s.core.ensure_push_guard().unwrap(), vec!["bin/git".to_string()]);
    assert_eq!(s.core.ensure_push_guard().unwrap(), Vec::<String>::new());
    s.core.shutdown();
}

/// PodCode's git stays first in login shells (bash -l, zsh -l, which Claude Code and Codex use); the
/// user's own BASH_ENV and ZDOTDIR still run. Only an absent shell skips; any other failure fails.
#[tokio::test(flavor = "multi_thread")]
async fn podcodes_git_stays_first_in_login_shells_and_the_users_startup_files_still_run() {
    let s = Live::new().await;
    let shim = s.hooks.join("bin").join("git").to_string_lossy().into_owned();
    let check = |shell: &'static str, flags: Vec<&'static str>, command: &'static str, env: BTreeMap<String, String>, expected: String, cwd: Option<PathBuf>| async move {
        let mut c = tokio::process::Command::new(shell);
        c.args(&flags).arg(command).env_clear().envs(&env);
        if let Some(cwd) = cwd { c.current_dir(cwd); }
        let flag = flags.join(" ");
        match c.output().await {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => eprintln!("skipped: {shell} is not installed: {e}"),
            Err(e) => panic!("{shell} {flag}: {e}"),
            Ok(r) => {
                assert_eq!(r.status.code(), Some(0), "{shell} {flag}: status={:?}; {}", r.status.code(), text(&r.stderr));
                assert_eq!(text(&r.stdout).trim().split('\n').next_back().unwrap_or(""), expected, "{shell} {flag}");
            }
        }
    };
    let mut home = s.agent.clone();
    home.insert("HOME".into(), s.dir().to_string_lossy().into_owned());
    for (shell, flag) in [("bash", "-c"), ("bash", "-lc"), ("zsh", "-c"), ("zsh", "-lc"), ("zsh", "-ic"), ("sh", "-c")] {
        check(shell, vec![flag], "command -v git", home.clone(), shim.clone(), Some(s.app())).await;
    }
    // The BASH_ENV file puts the shim back first after anything reset PATH.
    let r = sh(&s.dir(), "PATH=/usr/bin:/bin; . \"$BASH_ENV\"; command -v git", &s.agent).await;
    assert_eq!(text(&r.stdout).trim(), shim);
    let user = s.dir().join("userz");
    fs::create_dir(&user).unwrap();
    fs::write(user.join(".zshenv"), "export MINE=zshenv\n").unwrap();
    fs::write(s.dir().join("mybashenv"), "export MINE=bashenv\n").unwrap();
    let mut mine = s.plain.clone();
    mine.insert("ZDOTDIR".into(), user.to_string_lossy().into_owned());
    mine.insert("BASH_ENV".into(), s.dir().join("mybashenv").to_string_lossy().into_owned());
    let env: BTreeMap<_, _> = guard_env(&mine.into_iter().collect::<Vec<_>>(), Some(&s.hooks)).into_iter().collect();
    check("zsh", vec!["-c"], "echo $MINE", env.clone(), "zshenv".into(), None).await;
    // ACH-291: this explicit startup file, independently of ambient profile/rc scripts.
    check("bash", vec!["--noprofile", "--norc", "-c"], "echo $MINE", env, "bashenv".into(), None).await;
    let path = |env: &[(String, String)]| env.iter().find(|(k, _)| k == "PATH").map(|(_, v)| v.clone());
    let once = guard_env(&[("PATH".into(), "/usr/bin".into())], Some(Path::new("/h")));
    assert_eq!(path(&once).as_deref(), Some("/h/bin:/usr/bin"));
    assert_eq!(path(&guard_env(&once, Some(Path::new("/h")))).as_deref(), Some("/h/bin:/usr/bin"), "not added twice");
    s.core.shutdown();
}

/// Rhea's follow-ups M1, L1: the main lines are origin/HEAD read without its remote, init.defaultBranch
/// and the usual names; never the checked-out feature branch.
#[tokio::test(flavor = "multi_thread")]
async fn main_lines_read_origin_head_without_its_remote_and_init_default_branch() {
    let root = tempfile::tempdir().unwrap();
    let dir = root.path();
    let env = base();
    let git = |args: &'static str| {
        let env = env.clone();
        async move {
            let r = sh(dir, &format!("git {args}"), &env).await;
            assert_eq!(r.status.code(), Some(0), "{}", text(&r.stderr));
        }
    };
    git("-c init.defaultBranch=stable init -q && git commit -q --allow-empty -m a && git config init.defaultBranch release").await;
    git("checkout -q -b feature/brainy-orca").await;
    let lines = main_lines(dir).await;
    for name in ["main", "master", "develop", "trunk", "release"] {
        assert!(lines.contains(name), "{name}");
    }
    assert!(!lines.contains("feature/brainy-orca"), "the checkout's own branch is a feature branch");
    // A clone whose remote's HEAD is a name of its own: "origin/production" is "production".
    git("update-ref refs/remotes/origin/production HEAD && git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/production").await;
    let lines = main_lines(dir).await;
    assert!(lines.contains("production"), "{lines:?}");
    assert!(!lines.contains("origin/production"));
}

/// Rhea L7, L8: the push remotes are what git pushes to (insteadOf applied, the raw value too); a
/// refusal never shows credentials.
#[tokio::test(flavor = "multi_thread")]
async fn push_remotes_apply_instead_of_and_a_refusal_never_shows_credentials() {
    let root = tempfile::tempdir().unwrap();
    let dir = root.path();
    let r = sh(dir, "git init -q && git remote add origin fake:web.git && git config url./srv/repos/.insteadOf fake: && git remote add gh https://x-token:secret123@github.com/o/r.git", &base()).await;
    assert_eq!(r.status.code(), Some(0), "{}", text(&r.stderr));
    let remotes = push_remotes(dir).await;
    assert!(remotes.iter().any(|r| r == "/srv/repos/web.git"), "{}", remotes.join(" "));
    assert!(remotes.iter().any(|r| r == "fake:web.git"), "and the raw value");
    assert_eq!(safe_remote("https://x-token:secret123@github.com/o/r.git"), "https://github.com/o/r.git");
    assert_eq!(safe_remote("git@github.com:o/r.git"), "git@github.com:o/r.git", "an scp-style address has a user, not a secret");
    let overrides = Overrides::default();
    let token = overrides.issue("feat/x", &["https://x-token:secret123@github.com/o/r.git".into()]).unwrap();
    let why = overrides.redeem(Some(&token), "refs/heads/feat/x(overwrite)", Some("/elsewhere.git")).unwrap_err();
    assert!(!why.contains("secret123") && !why.contains("x-token"), "{why}");
    assert!(why.contains("on https://github.com/o/r only"), "{why}");
}

/// The ac7b814 regression: a hooks-path override on init, commit or config runs under the shim (what
/// test fixtures do in an agent's shell); a push drops it, so the check still runs.
#[tokio::test(flavor = "multi_thread")]
async fn a_hooks_path_override_runs_except_on_a_push_where_it_is_dropped() {
    let s = Live::new().await;
    let fixture_dir = s.dir().join("fixture");
    let fixture = s.agent_sh(&s.dir(), "git -c core.hooksPath=/dev/null init -q fixture && cd fixture && echo a > a && git add a && git -c core.hooksPath=/dev/null -c user.name=t -c user.email=t@t commit -qm a && git -c core.hooksPath=/dev/null config user.name T").await;
    assert_eq!(fixture.status.code(), Some(0), "{}", text(&fixture.stderr));
    assert!(fixture_dir.join(".git").exists());
    // An alias or include defined with -c on an ordinary command is harmless too.
    assert_eq!(s.agent_sh(&fixture_dir, "git -c alias.st=status -c include.path=/dev/null status -s").await.status.code(), Some(0));
    // A push with the override goes through PodCode's check all the same: a fast-forward goes, a
    // force-push is refused by the check.
    let ff = s.agent_sh(&s.app(), "echo y > y && git add y && git commit -qm y && git -c init.defaultBranch=main -c core.hooksPath=/dev/null push -q origin main").await;
    assert_eq!(ff.status.code(), Some(0), "{}", text(&ff.stderr));
    s.ok(&s.app(), "git reset -q --hard HEAD~1 && echo x > x && git add x && git commit -qm rewritten").await;
    for cmd in ["git -c core.hooksPath=/dev/null push -f origin main", "git -c core.hooksPath=/dev/null -c user.name=t push -f origin main", "git config alias.pp push && git -c core.hooksPath=/dev/null pp -f origin main"] {
        let r = s.agent_sh(&s.app(), cmd).await;
        assert_ne!(r.status.code(), Some(0), "{cmd}");
        assert!(text(&r.stderr).contains("PodCode refused"), "{cmd}: {}", text(&r.stderr));
    }
    // The Claude text check matches: a hooks-path mention is refused only next to a push.
    assert_eq!(disables_push_guard("git -c core.hooksPath=/dev/null init -q repo"), None);
    assert_eq!(disables_push_guard("git -c core.hooksPath=/dev/null commit -qm x"), None);
    assert!(disables_push_guard("git -c core.hooksPath=/dev/null push -f origin main").is_some());
    s.core.shutdown();
}
