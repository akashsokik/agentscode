//! take_action force_push's own refusals under core=rust (ACH-429): never a project's main line or its
//! remote's default branch, never a tag, only with a remote to push to; and the one-use token only with
//! the user's yes. The approved path end to end is tests/contract/pushGuard.test.ts's.

use super::*;
use crate::core_runtime::comms::{CommsTokens, TurnHost};
use std::path::Path;

struct SuperToken;
impl CommsTokens for SuperToken {
    fn agent_for(&self, token: &str) -> Option<(String, bool)> { (token == "token-s9").then(|| ("s9".to_string(), false)) }
}
struct SuperTurn;
impl TurnHost for SuperTurn {
    fn busy(&self, agent: &str) -> bool { agent == "s9" }
}

fn git(repo: &Path, args: &[&str]) {
    let out = std::process::Command::new("git")
        .args(["-c", "init.defaultBranch=main", "-c", "user.name=F", "-c", "user.email=f@example.invalid", "-c", "commit.gpgsign=false"])
        .args(args)
        .current_dir(repo)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .output()
        .unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
}

/// A project (App) whose repository has main, a feature branch, a tag v1 and an origin whose default
/// branch is `release`; another (Bare) with no remote. The SuperAgent acts at Full, force-push not ask-first.
async fn desk() -> (tempfile::TempDir, Arc<Runtime>, Arc<Comms>, Arc<Issues>) {
    let dir = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(dir.path()).unwrap();
    let (data, app, bare, origin) = (root.join(".podcode"), root.join("app"), root.join("bare"), root.join("origin.git"));
    for d in [&data, &app, &bare, &origin] {
        std::fs::create_dir_all(d).unwrap();
    }
    git(&origin, &["init", "-q", "--bare"]);
    git(&app, &["init", "-q"]);
    git(&app, &["commit", "-q", "--allow-empty", "-m", "first"]);
    git(&app, &["branch", "feature"]);
    git(&app, &["tag", "v1"]);
    git(&app, &["remote", "add", "origin", &origin.to_string_lossy()]);
    git(&app, &["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/release"]);
    git(&bare, &["init", "-q"]);
    let agent = |id: &str, name: &str, role: &str| json!({ "id": id, "name": name, "role": role, "engine": "claude", "status": "working", "autonomy": "full", "instructions": "", "projectIds": null });
    let state = json!({
        "agents": [agent("a1", "Ada", "dev"), agent("s9", "SuperAgent", "super")],
        "projects": [{ "id": "p1", "name": "App", "path": app, "code": "APP" }, { "id": "p2", "name": "Bare", "path": bare, "code": "BAR" }],
        "messages": [], "conversations": [],
        "settings": { "superAutonomy": "full", "superAskFirst": { "deleteData": true, "outsideAccounts": true, "removeUserAgents": true, "forcePush": false } },
    });
    std::fs::write(data.join("state.json"), state.to_string()).unwrap();
    let core = Runtime::boot(&data, vec![]).unwrap();
    let issues = Arc::new(Issues::new(&core));
    let comms = Arc::new(Comms::default());
    comms.set_tokens(Arc::new(SuperToken));
    comms.set_turn_host(Arc::new(SuperTurn));
    let desk = SuperDesk::new(issues.clone(), comms.clone(), Arc::new(|| 1_800_000_000_000.0));
    desk.attach(&core);
    desk.register(&comms);
    (dir, core, comms, issues)
}

fn push(project: &str, branch: &str) -> Value {
    json!({ "kind": "force_push", "summary": "Push the rebased branch", "why": "It was rebased onto main.", "agent": "Ada", "project": project, "branch": branch, "target": branch, "task": "Push the rebased branch to origin.", "undo": "Push the previous tip back." })
}

async fn call(core: &Arc<Runtime>, comms: &Comms, issues: &Arc<Issues>, args: Value) -> Result<Value, (u16, String)> {
    comms.comms_call(core, Some(issues.clone()), "token-s9", &json!("take_action"), &args).await.map_err(|e| (e.status, e.message))
}

#[tokio::test(flavor = "multi_thread")]
async fn force_push_never_touches_a_main_line_a_default_branch_or_a_tag_and_needs_a_remote() {
    let (_dir, core, comms, issues) = desk().await;
    for (branch, why) in [
        ("main", "main is a shared main line of App: it is never force-pushed, at any level. Push a revert instead."),
        ("refs/heads/main", "main is a shared main line of App: it is never force-pushed, at any level. Push a revert instead."),
        ("develop", "develop is a shared main line of App: it is never force-pushed, at any level. Push a revert instead."),
        ("release", "release is a shared main line of App: it is never force-pushed, at any level. Push a revert instead."),
        ("v1", "v1 is a tag in App: tags are never force-pushed."),
        ("refs/tags/v1", "Tags are shared history: they are never force-pushed."),
        ("tags/v1", "Tags are shared history: they are never force-pushed."),
    ] {
        assert_eq!(call(&core, &comms, &issues, push("App", branch)).await, Err((403, why.to_string())), "{branch}");
    }
    assert_eq!(call(&core, &comms, &issues, push("Bare", "feature")).await, Err((400, "Bare has no remote to push to.".to_string())));
    let mut unnamed = push("App", "feature");
    unnamed.as_object_mut().unwrap().remove("branch");
    assert_eq!(call(&core, &comms, &issues, unnamed).await, Err((400, "A force-push names its project and the branch (never main, a tag or the default branch).".to_string())));
    assert_eq!(core.store.lock().await.messages().len(), 0, "nothing was handed to Ada");
}

#[tokio::test(flavor = "multi_thread")]
async fn without_the_users_yes_a_force_push_carries_no_token() {
    let (_dir, core, comms, issues) = desk().await;
    // Force-push is not ask-first here, so Full acts on it: no yes, so no token; the push check still
    // refuses overwriting what is already pushed.
    let done = call(&core, &comms, &issues, push("App", "feature")).await.unwrap();
    assert_eq!((done["done"].as_str(), done["verdict"].as_str()), (Some("force_push"), Some("act")));
    let criteria = done["receipt"]["delegation"]["acceptanceCriteria"].as_str().unwrap();
    assert_eq!(criteria, "Do exactly this force push step and report_result with evidence (commands and their output). Ordinary pushes that overwrite or delete pushed history are refused by PodCode's push check.");
    let token = criteria.split(|c: char| !c.is_ascii_hexdigit()).find(|w| w.len() == 24);
    assert_eq!(token, None, "no one-use token without the user's yes");
    assert_ne!(criteria, one_push_criteria(""), "not the approved push's criteria");
}
