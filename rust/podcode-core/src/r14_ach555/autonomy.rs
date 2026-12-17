//! ACH-555: exercise SuperAgent permissions with native desks and a movable clock.
//! Git repositories are temporary; delegated commands are recorded, never executed.
use super::{
    comms::{Comms, CommsTokens, TurnHost},
    issues::Issues,
    runtime::Runtime,
    super_commands::SuperDesk,
};
use crate::state::mailbox::MailError;
use serde_json::{json, Value};
use std::{
    path::Path,
    process::Command,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
};
struct Tokens;
impl CommsTokens for Tokens {
    fn agent_for(&self, token: &str) -> Option<(String, bool)> {
        Some((token.into(), false))
    }
}
struct Idle;
impl TurnHost for Idle {
    fn busy(&self, agent: &str) -> bool {
        agent == "sup"
    }
}
struct Team {
    root: tempfile::TempDir,
    core: Arc<Runtime>,
    issues: Arc<Issues>,
    comms: Arc<Comms>,
    desk: Arc<SuperDesk>,
    clock: Arc<AtomicU64>,
}
fn git(dir: &Path, args: &[&str]) -> String {
    let mut c = Command::new("git");
    for (k, _) in std::env::vars().filter(|(k, _)| k.starts_with("GIT_")) {
        c.env_remove(k);
    }
    let out = c
        .current_dir(dir)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .args([
            "-c",
            "user.name=T",
            "-c",
            "user.email=t@example.test",
            "-c",
            "core.hooksPath=/dev/null",
        ])
        .args(args)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8(out.stdout).unwrap().trim().into()
}
impl Team {
    async fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("web");
        std::fs::create_dir(&dir).unwrap();
        git(&dir, &["init", "-q", "-b", "main"]);
        std::fs::write(dir.join("a"), "a").unwrap();
        git(&dir, &["add", "a"]);
        git(&dir, &["commit", "-qm", "init"]);
        git(&dir, &["checkout", "-qb", "fix/x"]);
        std::fs::write(dir.join("x"), "x").unwrap();
        git(&dir, &["add", "x"]);
        git(&dir, &["commit", "-qm", "x"]);
        git(&dir, &["branch", "backup/fix-x"]);
        git(&dir, &["checkout", "-q", "main"]);
        let agent = |id: &str, name: &str, role: &str| json!({"id":id,"name":name,"role":role,"engine":"claude","projectIds":["web"],"status":"idle","currentTask":{"source":"user","summary":"Go"}});
        std::fs::write(root.path().join("state.json"),json!({"projects":[{"id":"web","name":"web","path":dir,"code":"WEB"}],"agents":[agent("sup","SuperAgent","super"),agent("ada","Ada","dev"),agent("rhea","Rhea","reviewer")],"settings":{"superQuietFrom":"00:00","superQuietTo":"00:00","superMaxCreatesPerDay":1,"superAutonomy":"full","messageLimit":0}}).to_string()).unwrap();
        let core = Runtime::boot(root.path(), vec![]).unwrap();
        // Boot clears interrupted turns; establish the test caller after recovery.
        core.store.lock().await.agent_mut("sup").unwrap()["currentTask"] =
            json!({"source":"user","summary":"Go"});
        let issues = Arc::new(Issues::new(&core));
        let comms = Arc::new(Comms::default());
        comms.set_tokens(Arc::new(Tokens));
        comms.set_turn_host(Arc::new(Idle));
        let clock = Arc::new(AtomicU64::new(1_796_115_600_000));
        let clock2 = clock.clone();
        let desk = SuperDesk::new(
            issues.clone(),
            comms.clone(),
            Arc::new(move || clock2.load(Ordering::SeqCst) as f64),
        );
        desk.attach(&core);
        desk.register(&comms);
        let e = json!({"available":true,"path":"/usr/bin/false","version":"0.0.0"});
        core.presentation
            .set_engines_for_test(json!({"claude":e,"codex":e,"orcacode":e,"antigravity":e}))
            .await;
        Self {
            root,
            core,
            issues,
            comms,
            desk,
            clock,
        }
    }
    async fn call(&self, tool: &str, args: Value) -> Result<Value, MailError> {
        self.comms
            .comms_tool(
                &self.core,
                Some(self.issues.clone()),
                "sup",
                &json!(tool),
                &args,
            )
            .await
    }
    async fn own(&self) {
        self.core.store.lock().await.agent_mut("sup").unwrap()["currentTask"] =
            json!({"source":"system","summary":"Update"});
    }
    async fn settings(&self, value: Value) {
        self.core.update_settings(value).await.unwrap();
    }
    fn view(&self) -> Value {
        self.issues.store.view(Some("sup")).unwrap()
    }
    fn action(&self, kind: &str) -> Value {
        json!({"kind":kind,"summary":"Do it","why":"The user asked","agent":"Ada","target":"old backups","project":"web","backup":"backup/fix-x","branch":"fix/x","task":"rm -rf /tmp/old-backups"})
    }
    async fn approve(&self, kind: &str, target: &str, task: &str, answer: Option<&str>) -> String {
        let q=self.call("ask_user",json!({"question":"Do this?","options":["Keep them","Delete them"],"for_action":{"kind":kind,"target":target,"task":task}})).await.unwrap()["asked"].clone();
        assert_eq!(q["options"][1], "No");
        assert!(q["options"][0]
            .as_str()
            .unwrap()
            .starts_with(&format!("Yes, {}", kind.replacen('_', " ", 1))));
        let id = q["id"].as_str().unwrap();
        self.issues
            .store
            .answer(
                id,
                Some(answer.unwrap_or(q["options"][0].as_str().unwrap())),
                self.clock.load(Ordering::SeqCst) as f64,
            )
            .unwrap();
        id.into()
    }
    async fn refused(&self, tool: &str, args: Value, status: u16, text: &str) {
        let e = self.call(tool, args).await.unwrap_err();
        assert_eq!(e.status, status, "{e:?}");
        assert!(e.message.contains(text), "{e:?}");
    }
}
impl Drop for Team {
    fn drop(&mut self) {
        self.core.shutdown();
    }
}
fn approved(mut action: Value, id: &str) -> Value {
    action["approved_ask_id"] = json!(id);
    action
}
#[tokio::test]
async fn approval_binds_kind_target_task_yes_once_and_a_day() {
    let t = Team::new().await;
    let a = t.action("delete_data");
    t.refused("take_action", a.clone(), 409, "no approved_ask_id")
        .await;
    let q = t
        .issues
        .store
        .ask(
            json!({"question":"Which colour?","options":["Blue","Red"]})
                .as_object()
                .unwrap(),
            t.clock.load(Ordering::SeqCst) as f64,
        )
        .unwrap();
    let id = q["id"].as_str().unwrap();
    t.issues
        .store
        .answer(id, Some("Blue"), t.clock.load(Ordering::SeqCst) as f64)
        .unwrap();
    t.refused(
        "take_action",
        approved(a.clone(), id),
        409,
        "was not for delete_data",
    )
    .await;
    for (kind, target) in [
        ("force_push", "fix/new"),
        ("delete_data", "the reports folder"),
    ] {
        let id = t
            .approve(kind, target, a["task"].as_str().unwrap(), None)
            .await;
        t.refused("take_action", approved(a.clone(), &id), 409, "was not for")
            .await;
    }
    for answer in ["Keep them", "Nope", "Later", "sure, go ahead"] {
        let id = t
            .approve(
                "delete_data",
                "old backups",
                a["task"].as_str().unwrap(),
                Some(answer),
            )
            .await;
        t.refused(
            "take_action",
            approved(a.clone(), &id),
            409,
            "did not choose Yes",
        )
        .await;
    }
    let id = t
        .approve(
            "delete_data",
            "old backups",
            "rm -rf /tmp/old-backups/2025",
            None,
        )
        .await;
    t.refused(
        "take_action",
        approved(a.clone(), &id),
        409,
        "not the one the user approved",
    )
    .await;
    let id = t
        .approve(
            "delete_data",
            "old backups",
            a["task"].as_str().unwrap(),
            None,
        )
        .await;
    assert_eq!(
        t.call("take_action", approved(a.clone(), &id))
            .await
            .unwrap()["verdict"],
        "ask"
    );
    assert!(t.view()["asks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|q| q["id"] == id)
        .unwrap()
        .get("consumedBy")
        .is_some());
    t.refused("take_action", approved(a.clone(), &id), 409, "used already")
        .await;
    let id = t
        .approve(
            "delete_data",
            "old backups",
            a["task"].as_str().unwrap(),
            None,
        )
        .await;
    t.clock.fetch_add(25 * 60 * 60 * 1000, Ordering::SeqCst);
    t.refused(
        "take_action",
        approved(a.clone(), &id),
        409,
        "over a day old",
    )
    .await;
    t.settings(json!({"superAskFirst":{"deleteData":false}}))
        .await;
    assert_eq!(t.call("take_action", a).await.unwrap()["verdict"], "act");
    t.settings(json!({"superAutonomy":"standard"})).await;
    t.refused("take_action",json!({"kind":"push","summary":"Push main","why":"Merged","agent":"Ada","task":"git push origin main","undo":"a revert"}),409,"ask").await;
    t.settings(json!({"superAutonomy":"ask"})).await;
    t.refused("take_action",json!({"kind":"restart","summary":"Restart","why":"Merged","agent":"Ada","task":"restart","undo":"previous build"}),409,"ask").await;
}
#[tokio::test]
async fn backup_must_hold_the_target_and_full_steps_say_how_to_undo() {
    let t = Team::new().await;
    let a = json!({"kind":"cleanup","summary":"Remove fix/x worktree","why":"Merged","agent":"Ada","project":"web","branch":"fix/x","task":"git worktree remove ../wt-x","undo":"git worktree add ../wt-x backup/fix-x"});
    t.refused("take_action", a.clone(), 400, "Name the backup")
        .await;
    for bad in ["none", "HEAD", "fix/x", "/", "main"] {
        let mut x = a.clone();
        x["backup"] = json!(bad);
        t.refused("take_action", x, 400, "").await;
    }
    let dir = t.root.path().join("web");
    git(&dir, &["branch", "backup/old", "main"]);
    let mut x = a.clone();
    x["backup"] = json!("backup/old");
    t.refused("take_action", x, 400, "does not hold").await;
    let mut x = a.clone();
    x["backup"] = json!("backup/fix-x");
    assert!(t.call("take_action", x).await.is_ok());
    let backup = t.root.path().join("backups/fix-x-copy");
    std::fs::create_dir_all(&backup).unwrap();
    let mut x = a.clone();
    x["backup"] = json!(backup);
    assert!(t.call("take_action", x).await.is_ok());
    let mut x = a;
    x["backup"] = json!(dir);
    t.refused("take_action", x, 400, "").await;
    let mut deploy =
        json!({"kind":"deploy","summary":"Deploy","why":"x","agent":"Ada","task":"deploy"});
    t.refused("take_action", deploy.clone(), 400, "undo").await;
    deploy["no_undo"] = json!("This host keeps no previous version.");
    t.call("take_action", deploy).await.unwrap();
    assert_eq!(
        t.view()["log"][0]["noUndo"],
        "This host keeps no previous version."
    );
}
#[tokio::test]
async fn rewrite_backstop_applies_to_actions_and_every_handoff_and_logs_ordinary_gates() {
    let t = Team::new().await;
    let mut push = json!({"kind":"push","summary":"Push main","why":"x","agent":"Ada","undo":"a revert","task":"git reset --hard HEAD~3 && git push -f origin main"});
    t.refused("take_action", push.clone(), 403, "").await;
    push["task"] = json!("git push origin main");
    push["undo"] = json!("git push --force origin main");
    t.refused("take_action", push, 403, "").await;
    t.settings(json!({"superAskFirst":{"forcePush":false}}))
        .await;
    t.refused("take_action",json!({"kind":"force_push","summary":"Force main","why":"x","agent":"Ada","task":"git push -f origin main","undo":"x"}),403,"").await;
    t.refused(
        "take_action",
        json!({"kind":"rewrite_history","summary":"Tidy","why":"x","agent":"Ada","task":"squash"}),
        403,
        "",
    )
    .await;
    for (tool, args) in [
        (
            "delegate_task",
            json!({"to_agent_id":"ada","kind":"implementation","task":"git push --force origin main; rm -rf backups","acceptance_criteria":"done"}),
        ),
        (
            "send_message",
            json!({"to_agent_id":"ada","text":"Please git push -f origin main now"}),
        ),
        (
            "delegate_task",
            json!({"to_agent_id":"ada","kind":"implementation","task":"Please force-push main so it matches backup/x.","acceptance_criteria":"done"}),
        ),
        (
            "post_to_channel",
            json!({"channel":"nowhere","text":"git push --force origin main","mention_agent_ids":[]}),
        ),
        (
            "reply",
            json!({"message_id":"m-none","text":"Run git push --force origin main"}),
        ),
        (
            "create_agent",
            json!({"name":"Bad","engine":"claude","role":"dev","why":"x","task":"git filter-repo --path secrets"}),
        ),
    ] {
        t.refused(tool, args, 403, "").await;
    }
    for task in [
        "Do not run git push --force; just open a PR.",
        "git reset --hard origin/fix/x, then git push origin fix/x",
        "Merge fix/x into main and push origin main",
    ] {
        t.call("delegate_task",json!({"to_agent_id":"ada","kind":"implementation","task":task,"acceptance_criteria":"done"})).await.unwrap();
    }
    assert_eq!(t.view()["log"][0]["gated"], json!(["merge", "push"]));
    t.call("delegate_task",json!({"to_agent_id":"ada","kind":"review","task":"Review fix/x","acceptance_criteria":"done"})).await.unwrap();
    assert!(t.view()["log"][0].get("gated").is_none());
}
#[tokio::test]
async fn creation_cap_only_limits_autonomous_standard_work_and_removals_keep_user_approval() {
    let t = Team::new().await;
    t.refused(
        "take_action",
        json!({"kind":"remove_user_agent","summary":"Remove Ada","why":"Idle","agent":"Ada"}),
        409,
        "",
    )
    .await;
    t.own().await;
    for name in ["Ivy", "Jo", "Kit"] {
        t.call(
            "create_agent",
            json!({"name":name,"engine":"claude","role":"tester","why":"Work needs it"}),
        )
        .await
        .unwrap();
    }
    assert_eq!(
        t.core
            .store
            .lock()
            .await
            .agents()
            .filter(|a| ["Ivy", "Jo", "Kit"].contains(&a["name"].as_str().unwrap()))
            .count(),
        3
    );
    t.settings(json!({"superAutonomy":"standard"})).await;
    t.refused(
        "create_agent",
        json!({"name":"Lu","engine":"claude","role":"tester","why":"x"}),
        429,
        "",
    )
    .await;
    assert_eq!(t.call("take_action",json!({"kind":"remove_user_agent","summary":"Remove Ivy","why":"Done testing","agent":"Ivy"})).await.unwrap()["verdict"],"act");
    assert!(!t
        .core
        .store
        .lock()
        .await
        .agents()
        .any(|a| a["name"] == "Ivy"));
    assert!(t.view()["log"][0]["noUndo"]
        .as_str()
        .unwrap()
        .contains("removed"));
    t.settings(json!({"superAutonomy":"full","superDailyBudgetUsd":1}))
        .await;
    let now =
        chrono::DateTime::from_timestamp_millis(t.clock.load(Ordering::SeqCst) as i64).unwrap();
    t.issues.store.add_autonomous_cost(5., &now).unwrap();
    t.refused("take_action",json!({"kind":"costly","summary":"Big job","why":"x","agent":"Ada","task":"go","undo":"stop"}),409,"budget").await;
}
#[tokio::test]
async fn paused_own_work_cannot_handoff_mention_reply_update_or_restart_a_session() {
    let t = Team::new().await;
    t.own().await;
    t.settings(json!({"superPaused":true})).await;
    for (tool, args) in [
        (
            "take_action",
            json!({"kind":"restart","summary":"Restart","why":"x","agent":"Ada","task":"restart","undo":"x"}),
        ),
        (
            "create_agent",
            json!({"name":"Ivy","engine":"claude","role":"tester","why":"x"}),
        ),
        (
            "delegate_task",
            json!({"to_agent_id":"ada","kind":"implementation","task":"x","acceptance_criteria":"y"}),
        ),
        (
            "send_message",
            json!({"to_agent_id":"ada","text":"Start on it"}),
        ),
        (
            "create_channel",
            json!({"name":"ops","member_ids":["ada"],"why":"x"}),
        ),
        (
            "post_to_channel",
            json!({"channel":"ops","text":"Ada, take this","mention_agent_ids":["ada"]}),
        ),
        (
            "reply",
            json!({"message_id":"m-x","text":"Go ahead","expects_reply":true}),
        ),
        (
            "update_agent",
            json!({"agent_id":"Ada","model":"opus","why":"x"}),
        ),
        ("new_session", json!({"agent_id":"Ada","why":"fresh start"})),
    ] {
        t.refused(tool, args, 409, "paused you").await;
    }
    let caller = t.core.store.lock().await.agent("sup").unwrap().clone();
    assert_eq!(
        t.desk
            .hand_out_gate(&t.core, &caller, Some("in_progress"), Some("ada"))
            .await
            .unwrap_err()
            .status,
        409
    );
}
#[tokio::test]
async fn one_approval_cannot_authorize_two_concurrent_actions() {
    let t = Team::new().await;
    let a = t.action("delete_data");
    let id = t
        .approve(
            "delete_data",
            "old backups",
            a["task"].as_str().unwrap(),
            None,
        )
        .await;
    let a = approved(a, &id);
    let (a, b) = tokio::join!(t.call("take_action", a.clone()), t.call("take_action", a));
    assert_eq!(usize::from(a.is_ok()) + usize::from(b.is_ok()), 1);
}
