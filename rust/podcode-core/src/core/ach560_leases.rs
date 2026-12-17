//! Backdate the store's lease or the last sign of life. No sleeping or
//! process-wide clock changes are needed to reach the expiry boundaries.
use super::*;
use podcode_core::superstore::{ClaimCheck, CLAIM_LEASE_MS};

const MINUTE: f64 = 60000.0;
impl Rig {
    fn claim_at(&self, key: &str, minutes_ago: f64) {
        let check = ClaimCheck {
            in_scope: &|_| true,
            name_of: &|_| "dev".into(),
            role: Some("dev"),
            reviews: false,
        };
        self.actor
            .issues
            .issues()
            .unwrap()
            .store
            .claim_issue(key, "dev", &check, wakeups::now_ms() - minutes_ago * MINUTE)
            .unwrap();
    }
    fn lease(&self, key: &str) -> f64 {
        self.issue(key)["claim"]["leaseUntil"].as_f64().unwrap()
    }
    fn warn(&mut self) {
        let core = self.actor.core.clone();
        let mut store = core.store.try_lock().unwrap();
        self.actor.warn_lapsing(&mut store);
        drain(&mut self.actor, &mut store);
    }
    fn start_work(&mut self) {
        let core = self.actor.core.clone();
        let mut store = core.store.try_lock().unwrap();
        self.actor
            .send(&mut store, "dev", &json!({"text":"Next."}), "local")
            .unwrap();
        drain(&mut self.actor, &mut store);
    }
    fn tool(&mut self, name: &str, summary: &str, status: &str) {
        let core = self.actor.core.clone();
        let mut store = core.store.try_lock().unwrap();
        let draft = json!({"id":uuid(),"kind":"tool","text":"","tool":{"name":name,"summary":summary,"status":status}});
        self.actor
            .glue_call(&mut store, |g, h, a| g.entry(h, a, "dev", &draft));
        drain(&mut self.actor, &mut store);
    }
    async fn expire(&mut self, at: f64) {
        let comms = self.actor.comms.as_ref().unwrap().clone();
        // Expiration needs the real turn host's busy and tool-in-flight view.
        let (tx, _rx) = mpsc::unbounded_channel();
        comms.set_turn_host(Arc::new(Seams(Handle {
            tx,
            view: self.actor.view.clone(),
        })));
        let core = self.actor.core.clone();
        {
            let store = core.store.try_lock().unwrap();
            self.actor.publish(&store);
        }
        comms.issue_desk().unwrap().expire_claims(&core, at).await;
        self.pass(false);
    }
    fn renew(&mut self) {
        let core = self.actor.core.clone();
        let store = core.store.try_lock().unwrap();
        self.actor.renew_claims(&store, "dev", true);
    }
}

#[tokio::test]
async fn warning_is_once_per_lease_and_does_not_renew_it() {
    let _clock = wakeups::TEST_CLOCK.lock().await;
    let mut t = Rig::new();
    let key = t.add("Warn me");
    t.claim_at(&key, 24.0);
    t.warn();
    assert!(t.prompts("lapses in about").is_empty());
    // A separate home for the lease four minutes from expiry.
    let mut t = Rig::new();
    let key = t.add("Warn me");
    t.claim_at(&key, 26.0);
    let lease = t.lease(&key);
    t.warn();
    let messages = t.prompts("lapses in about");
    assert_eq!(messages.len(), 1);
    for part in [
        format!("your claim on {key} \"Warn me\" lapses in about 4 minutes:"),
        format!("call claim_issue {key} to keep it"),
        format!("release_issue {key} so someone else can take it"),
    ] {
        assert!(messages[0].contains(&part));
    }
    t.finish("dev");
    assert_eq!(t.lease(&key), lease);
    t.warn();
    assert_eq!(t.prompts("lapses in about").len(), 1);
    t.dev(&key, "claim_issue").await;
    assert!(t.lease(&key) > lease);
}

#[tokio::test]
async fn renewal_alone_is_not_progress_but_a_tool_on_the_issue_is() {
    let _clock = wakeups::TEST_CLOCK.lock().await;
    for action in ["reclaim", "claim_tool", "work"] {
        let mut t = Rig::new();
        let k = t.add("Re-claimed only");
        t.claim_at(&k, 26.5);
        t.warn();
        assert_eq!(t.prompts("lapses in about").len(), 1);
        let previous = t.lease(&k);
        t.claim_at(&k, 26.0);
        assert!(t.lease(&k) > previous);
        match action {
            "claim_tool" => t.tool(
                "mcp__podcode__claim_issue",
                &json!({"issue_id":k}).to_string(),
                "ok",
            ),
            "work" => t.tool("Bash", &format!("git commit -m 'Refs: {k}'"), "ok"),
            _ => {}
        }
        t.finish("dev");
        t.warn();
        assert_eq!(
            t.prompts("lapses in about").len(),
            if action == "work" { 2 } else { 1 },
            "{action}"
        );
        if action == "reclaim" {
            t.expire(t.lease(&k) + MINUTE).await;
            assert!(t.issue(&k).get("claim").is_none());
            assert_eq!(t.prompts("lapsed:").len(), 1);
        }
    }
}

#[tokio::test]
async fn restart_refreshes_a_stale_lease_and_prompts_once() {
    let _clock = wakeups::TEST_CLOCK.lock().await;
    let mut t = Rig::new();
    let k = t.add("Half built");
    t.claim_at(&k, 31.0);
    assert!(t.lease(&k) < wakeups::now_ms());
    t.actor.core.flush().await.unwrap();
    t.actor.core.shutdown();
    drop(t.actor);
    t.actor = boot(t._dir.path());
    t.pass(false);
    assert_eq!(t.issue(&k)["claim"]["agentId"], "dev");
    assert!(t.lease(&k) > wakeups::now_ms() + CLAIM_LEASE_MS - MINUTE);
    let prompts = t.prompts("PodCode restarted, and you still hold:");
    assert_eq!(prompts.len(), 1);
    assert!(prompts[0].contains(&format!("- {k} \"Half built\": in progress")));
    assert!(prompts[0].contains("or release_issue the ones you are not going on with"));
    t.finish("dev");
    t.pass(false);
    assert_eq!(t.prompts("PodCode restarted, and you still hold:").len(), 1);
}

#[tokio::test]
async fn expired_idle_and_stopped_claims_return_to_todo() {
    let _clock = wakeups::TEST_CLOCK.lock().await;
    for stopped in [false, true] {
        let mut t = Rig::new();
        let k = t.add("Idle claim");
        t.claim_at(&k, 0.0);
        let expiry = t.lease(&k);
        if stopped {
            let (reply, answer) = oneshot::channel();
            {
                let core = t.actor.core.clone();
                let mut store = core.store.try_lock().unwrap();
                t.actor.command(
                    &mut store,
                    Cmd::Stop {
                        agent: "dev".into(),
                        reply,
                    },
                );
                drain(&mut t.actor, &mut store);
            }
            answer.await.unwrap().unwrap();
        }
        t.expire(expiry + 1.0).await;
        assert!(t.issue(&k).get("claim").is_none());
    }
}

#[tokio::test]
async fn active_tools_and_quiet_turns_have_distinct_expiry_thresholds() {
    let _clock = wakeups::TEST_CLOCK.lock().await;
    for (running, first, second) in [(false, 26.0, 40.0), (true, 31.0, 46.0)] {
        let mut t = Rig::new();
        let k = t.add("Long silent build");
        t.start_work();
        t.claim_at(&k, 0.0);
        let base = t.lease(&k) - CLAIM_LEASE_MS;
        t.tool("Bash", "npm test", if running { "running" } else { "ok" });
        for elapsed in [first, second] {
            let quiet = if running { elapsed } else { elapsed - 10.0 };
            t.actor
                .st
                .turn_activity_at
                .insert("dev".into(), (wakeups::now_ms() - quiet * MINUTE) as i64);
            t.expire(base + elapsed * MINUTE).await;
            let issue = t.issue(&k);
            if elapsed == first {
                assert_eq!(issue["claim"]["agentId"], "dev");
            } else {
                assert!(issue.get("claim").is_none());
                assert_eq!(issue["status"], "todo");
            }
        }
    }
}

#[tokio::test]
async fn ongoing_work_keeps_a_single_claim_even_without_its_key() {
    let _clock = wakeups::TEST_CLOCK.lock().await;
    let mut t = Rig::new();
    let k = t.add("Long but busy");
    t.start_work();
    t.claim_at(&k, 0.0);
    let base = t.lease(&k) - CLAIM_LEASE_MS;
    for elapsed in [10, 20, 31, 40, 50, 60, 70] {
        t.tool("Bash", &format!("npm test # run {elapsed}"), "ok");
        t.expire(base + f64::from(elapsed) * MINUTE).await;
        assert_eq!(t.issue(&k)["claim"]["agentId"], "dev");
    }
}

#[tokio::test]
async fn only_the_touched_claim_renews_and_the_other_lapse_waits_for_idle() {
    let _clock = wakeups::TEST_CLOCK.lock().await;
    let mut t = Rig::new();
    let x = t.add("Export to CSV");
    let y = t.add("Import from CSV");
    t.claim_at(&x, 31.0);
    t.claim_at(&y, 31.0);
    t.start_work();
    t.tool(
        "Bash",
        &format!("git checkout -b feat/{x}-export-csv"),
        "ok",
    );
    t.tool("Bash", "npm test", "ok");
    t.tool("Bash", "npm run typecheck", "ok");
    let now = wakeups::now_ms();
    t.expire(now).await;
    assert_eq!(t.issue(&x)["claim"]["agentId"], "dev");
    assert!(t.issue(&y).get("claim").is_none());
    assert_eq!(t.issue(&y)["status"], "todo");
    assert!(t.prompts("lapsed:").is_empty());
    t.finish("dev");
    t.pass(false);
    assert!(t.lease(&x) >= now + CLAIM_LEASE_MS - 1.0);
    let notices = t.prompts("lapsed:");
    assert_eq!(notices.len(), 1);
    assert!(notices[0].contains(&format!("your claim on {y} \"Import from CSV\" lapsed:")));
    assert!(notices[0].contains(&format!(
        "it went back to todo. If you still have work on it, claim_issue {y} again"
    )));
    t.finish("dev");
    t.pass(false);
    assert_eq!(t.prompts("lapsed:").len(), 1);
}

#[tokio::test]
async fn worktree_branch_renews_only_the_named_issue() {
    let _clock = wakeups::TEST_CLOCK.lock().await;
    let mut t = Rig::new();
    let k = t.add("Long branch task");
    let other = t.add("Unrelated claim");
    t.claim_at(&k, 31.0);
    t.claim_at(&other, 31.0);
    t.start_work();
    {
        let mut store = t.actor.core.store.try_lock().unwrap();
        let agent = store.agent_mut("dev").unwrap();
        agent["worktree"] = json!({"branch":format!("feat/{k}-long-task"),"path":t._dir.path()});
        agent.as_object_mut().unwrap().remove("workingIn");
    }
    t.tool("Bash", "npm test", "ok");
    let now = wakeups::now_ms();
    t.renew();
    t.expire(now).await;
    assert_eq!(t.issue(&k)["claim"]["agentId"], "dev");
    assert!(t.lease(&k) > now);
    assert!(t.issue(&other).get("claim").is_none());
}

#[tokio::test]
async fn renewed_and_closed_claims_prune_warning_bookkeeping() {
    let _clock = wakeups::TEST_CLOCK.lock().await;
    let mut t = Rig::new();
    let x = t.add("Released later");
    let y = t.add("Closed later");
    t.start_work();
    t.claim_at(&x, 27.0);
    t.claim_at(&y, 27.0);
    t.tool("Bash", &format!("git commit -m 'Refs: {x} {y}'"), "ok");
    t.finish("dev");
    // Backdate after turn-end renewal, keeping both original claim identities.
    t.claim_at(&x, 26.0);
    t.claim_at(&y, 26.0);
    for _ in 0..2 {
        t.warn();
        t.finish("dev");
    }
    assert_eq!(t.actor.st.upkeep.warning_counts(), [2, 2, 2]);
    t.start_work();
    t.dev(&x, "claim_issue").await;
    t.warn();
    assert_eq!(t.actor.st.upkeep.warning_counts(), [1, 2, 2]);
    t.dev(&x, "release_issue").await;
    t.edit(
        &y,
        Patch {
            status: Some(json!("canceled")),
            ..Default::default()
        },
    );
    t.finish("dev");
    t.warn();
    assert_eq!(t.actor.st.upkeep.warning_counts(), [0, 0, 0]);
}

fn clone_on(key: &str) -> tempfile::TempDir {
    let clone = tempfile::tempdir().unwrap();
    let result = std::process::Command::new("git")
        .args(["init", "-q", "-b", &format!("feat/{key}-visible-polling")])
        .current_dir(clone.path())
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    clone
}

impl Rig {
    async fn read_branch(&mut self, paths: Value) -> String {
        let (tx, mut rx) = mpsc::unbounded_channel();
        self.actor.back = tx;
        self.actor.touch_claims_by_branch("dev", &paths);
        let cmd = tokio::time::timeout(std::time::Duration::from_secs(12), rx.recv())
            .await
            .unwrap()
            .unwrap();
        let Cmd::TouchBranch { folder, branch, .. } = &cmd else {
            panic!("expected a git branch result")
        };
        assert!(branch.is_some());
        let answer = folder.clone();
        let core = self.actor.core.clone();
        let mut store = core.store.try_lock().unwrap();
        self.actor.command(&mut store, cmd);
        drain(&mut self.actor, &mut store);
        answer
    }
}

#[tokio::test]
async fn outside_project_branch_identifies_the_active_claim() {
    let _clock = wakeups::TEST_CLOCK.lock().await;
    let mut t = Rig::new();
    let x = t.add("Active task");
    let y = t.add("Unrelated claim");
    t.claim_at(&x, 31.0);
    t.claim_at(&y, 31.0);
    t.start_work();
    let clone = clone_on(&x);
    let web = clone.path().join("web");
    std::fs::create_dir(&web).unwrap();
    t.actor
        .core
        .store
        .try_lock()
        .unwrap()
        .agent_mut("dev")
        .unwrap()
        .as_object_mut()
        .unwrap()
        .remove("workingIn");
    t.tool(
        "Bash",
        &format!("cd {} && npm test", clone.path().display()),
        "ok",
    );
    assert_eq!(
        t.read_branch(json!([web.join("polling.ts")])).await,
        web.to_string_lossy()
    );
    assert!(t
        .actor
        .core
        .store
        .try_lock()
        .unwrap()
        .agent("dev")
        .unwrap()
        .get("workingIn")
        .is_none());
    let now = wakeups::now_ms();
    t.tool("Bash", "npm run typecheck", "ok");
    t.renew();
    t.expire(now).await;
    assert_eq!(t.issue(&x)["claim"]["agentId"], "dev");
    assert!(t.lease(&x) > now);
    assert!(t.issue(&y).get("claim").is_none());
}

#[tokio::test]
async fn nearest_existing_folder_and_late_branch_result() {
    let _clock = wakeups::TEST_CLOCK.lock().await;
    let mut t = Rig::new();
    let x = t.add("Late branch read");
    let y = t.add("Second claim");
    t.claim_at(&x, 0.0);
    t.claim_at(&y, 0.0);
    let clone = clone_on(&x);
    let root = clone.path();
    std::fs::write(root.join("a.ts"), "").unwrap();
    for path in [
        root.to_owned(),
        root.join("a.ts"),
        root.join("new/deep/b.ts"),
    ] {
        assert_eq!(t.read_branch(json!([path])).await, root.to_string_lossy());
    }
    let (tx, mut rx) = mpsc::unbounded_channel();
    t.actor.back = tx;
    t.actor
        .touch_claims_by_branch("dev", &json!(["relative/path"]));
    t.actor.touch_claims_by_branch("dev", &json!([]));
    // Drop the actor's sender. No outstanding branch probes may own one.
    t.actor.back = mpsc::unbounded_channel().0;
    assert!(
        tokio::time::timeout(std::time::Duration::from_secs(12), rx.recv())
            .await
            .unwrap()
            .is_none()
    );
    let desk = t.actor.comms.as_ref().unwrap().issue_desk().unwrap();
    assert!(!desk.touched("dev", t.issue(&x)["id"].as_str().unwrap()));
}
