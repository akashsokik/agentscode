//! ACH-554: fixed-clock claim scenarios retained from the g-o TypeScript suites.
use crate::core_runtime::{
    comms::{Comms, CommsTokens, TurnHost},
    issue_tools::IssueTools,
    issues::Issues,
    super_commands::SuperDesk,
    Runtime,
};
use crate::state::mailbox::MailError;
use podcode_core::superstore::{Actor, Env, NewIssue, Patch, CLAIM_LEASE_MS};
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
};
const MIN: f64 = 60_000.0;
struct Clock {
    now: Mutex<f64>,
    ids: AtomicU64,
}
impl Env for Clock {
    fn now_ms(&self) -> f64 {
        *self.now.lock().unwrap()
    }
    fn uuid(&self) -> String {
        format!("u{}", self.ids.fetch_add(1, Ordering::SeqCst))
    }
}
struct Tokens;
impl CommsTokens for Tokens {
    fn agent_for(&self, t: &str) -> Option<(String, bool)> {
        Some((t.into(), false))
    }
}
#[derive(Default)]
struct Turns {
    idle: Mutex<HashSet<String>>,
}
impl TurnHost for Turns {
    fn busy(&self, id: &str) -> bool {
        !self.idle.lock().unwrap().contains(id)
    }
    fn user_turn(&self, id: &str) -> bool {
        self.busy(id)
    }
    fn in_user_turn(&self, id: &str) -> bool {
        self.busy(id)
    }
}
struct Rig {
    _dir: tempfile::TempDir,
    core: Arc<Runtime>,
    issues: Arc<Issues>,
    comms: Arc<Comms>,
    tools: Arc<IssueTools>,
    clock: Arc<Clock>,
    turns: Arc<Turns>,
}
impl Rig {
    async fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let agents=[("a","Ada","dev",json!(["p1"])),("b","Bo","dev",json!(["p1"])),("c","Cy","dev",json!(["p2"])),("all","Al","dev",Value::Null),("l","Lea","lead",json!(["p1"])),("s","SuperAgent","super",Value::Null)].map(|(id,name,role,projects)|json!({"id":id,"name":name,"role":role,"engine":"claude","autonomy":"full","projectIds":projects,"status":"working","currentTask":{"source":"user","summary":"Keep going."}}));
        std::fs::write(dir.path().join("state.json"),json!({"agents":agents,"projects":[{"id":"p1","name":"web","code":"WEB","path":dir.path().join("web")},{"id":"p2","name":"api","code":"API","path":dir.path().join("api")}],"settings":{"superQuietFrom":"00:00","superQuietTo":"00:00","superPaused":false}}).to_string()).unwrap();
        let core = Runtime::boot(dir.path(), vec![]).unwrap();
        let clock = Arc::new(Clock {
            now: Mutex::new(1796119200000.0),
            ids: AtomicU64::new(1),
        });
        let issues = Arc::new(Issues::with_env(&core, clock.clone()));
        issues.refresh_codes(&core).await;
        let c = clock.clone();
        let ids = clock.clone();
        let comms = Arc::new(Comms::with_clock(
            Box::new(move || c.now_ms()),
            Box::new(move || ids.uuid()),
        ));
        comms.set_tokens(Arc::new(Tokens));
        let turns = Arc::new(Turns::default());
        comms.set_turn_host(turns.clone());
        let c = clock.clone();
        let tools =
            IssueTools::with_clock(issues.clone(), comms.clone(), Box::new(move || c.now_ms()));
        tools.register();
        let c = clock.clone();
        let desk = SuperDesk::new(issues.clone(), comms.clone(), Arc::new(move || c.now_ms()));
        desk.attach(&core);
        desk.register(&comms);
        Self {
            _dir: dir,
            core,
            issues,
            comms,
            tools,
            clock,
            turns,
        }
    }
    fn now(&self) -> f64 {
        self.clock.now_ms()
    }
    fn advance(&self, ms: f64) {
        *self.clock.now.lock().unwrap() += ms;
    }
    fn add(&self, text: &str) -> Value {
        Value::Object(
            self.issues
                .store
                .add_issue(
                    &NewIssue {
                        text: json!(text),
                        project_id: Some("p1".into()),
                        by_user: true,
                        ..Default::default()
                    },
                    self.now(),
                )
                .unwrap(),
        )
    }
    fn issue(&self, x: &Value) -> Value {
        Value::Object(self.issues.store.issue(x["id"].as_str().unwrap()).unwrap())
    }
    fn patch(&self, x: &Value, patch: Value, by: &Actor) -> Value {
        Value::Object(
            self.issues
                .store
                .update_issue(
                    x["id"].as_str().unwrap(),
                    &Patch::from_json(patch.as_object().unwrap()),
                    self.now(),
                    by,
                )
                .unwrap(),
        )
    }
    async fn call(&self, id: &str, tool: &str, args: Value) -> Result<Value, MailError> {
        self.comms
            .comms_call(
                &self.core,
                Some(self.issues.clone()),
                id,
                &json!(tool),
                &args,
            )
            .await
    }
    async fn ok(&self, id: &str, tool: &str, args: Value) -> Value {
        self.call(id, tool, args).await.unwrap()
    }
    async fn idle(&self, id: &str) {
        self.turns.idle.lock().unwrap().insert(id.into());
        self.core.store.lock().await.agent_mut(id).unwrap()["status"] = json!("idle");
    }
    async fn work(&self, id: &str) {
        self.turns.idle.lock().unwrap().remove(id);
        self.core.store.lock().await.agent_mut(id).unwrap()["status"] = json!("working");
    }
    async fn ready(&self, id: &str) -> Vec<Value> {
        self.ok(id, "list_ready_issues", json!({})).await["issues"]
            .as_array()
            .unwrap()
            .iter()
            .map(|i| i["key"].clone())
            .collect()
    }
    async fn claim(&self, id: &str, x: &Value) {
        self.ok(id, "claim_issue", json!({"issue_id":x["key"]}))
            .await;
    }
    async fn rejected(&self, id: &str, tool: &str, args: Value, status: u16, prefix: &str) {
        let e = self.call(id, tool, args).await.unwrap_err();
        assert_eq!(e.status, status);
        assert!(e.message.starts_with(prefix), "{}", e.message);
    }
}
fn last(v: &Value) -> &Value {
    v["activity"].as_array().unwrap().last().unwrap()
}

#[tokio::test]
async fn stale_owners_are_refused_after_expiry_and_reassignment() {
    let r = Rig::new().await;
    let x = r.add("Port the parser");
    r.claim("a", &x).await;
    r.idle("a").await;
    r.advance(CLAIM_LEASE_MS + MIN);
    assert_eq!(r.ready("b").await, vec![x["key"].clone()]);
    r.work("a").await;
    r.rejected(
        "a",
        "submit_issue",
        json!({"issue_id":x["key"]}),
        409,
        &format!(
            "claim_lost: {} is no longer yours (lease expired)",
            x["key"].as_str().unwrap()
        ),
    )
    .await;
    for (tool, args) in [
        ("post_progress", json!({"note":"Still on it."})),
        ("release_issue", json!({})),
        ("fail_issue", json!({"reason":"x"})),
        ("cancel_issue", json!({"reason":"x"})),
    ] {
        let mut args = args;
        args["issue_id"] = x["key"].clone();
        r.rejected("a", tool, args, 409, "claim_lost:").await;
    }
    r.claim("b", &x).await;
    assert_eq!(r.issue(&x)["claim"]["agentId"], "b");
    let y = r.add("Port the printer");
    r.claim("a", &y).await;
    r.patch(&y, json!({"agentId":"b"}), &Actor::User);
    let e = r
        .call(
            "a",
            "post_progress",
            json!({"issue_id":y["key"],"note":"More."}),
        )
        .await
        .unwrap_err();
    assert!(e.message.starts_with("claim_lost:") && e.message.contains("(reassigned)"));
    let z = r.add("Never Ada's");
    r.claim("b", &z).await;
    r.rejected(
        "a",
        "submit_issue",
        json!({"issue_id":z["key"]}),
        409,
        "You do not hold a claim",
    )
    .await;
}
#[tokio::test]
async fn failed_issues_block_until_retry_and_canceled_issues_release_dependents() {
    let r = Rig::new().await;
    let x = r.add("Call the billing API");
    let y = r.add("Show the invoice");
    r.patch(
        &x,
        json!({"relations":[{"type":"blocks","issueId":y["id"]}]}),
        &Actor::User,
    );
    r.claim("a", &x).await;
    let failed = r
        .ok(
            "a",
            "fail_issue",
            json!({"issue_id":x["key"],"reason":"The billing sandbox is down."}),
        )
        .await["failed"]
        .clone();
    assert_eq!(failed["status"], "needs_you");
    assert_eq!(
        failed["failed"],
        json!({"at":r.now() as u64,"agentId":"a","reason":"The billing sandbox is down."})
    );
    assert!(failed.get("claim").is_none());
    assert!(failed.get("agentId").is_none());
    assert!(r.ready("b").await.is_empty());
    assert_eq!(
        r.ok("b", "list_ready_issues", json!({})).await["blocked"],
        1
    );
    let retried = r.patch(&x, json!({"status":"todo"}), &Actor::User);
    assert!(retried.get("failed").is_none());
    assert_eq!(last(&retried)["text"], "retried");
    assert_eq!(r.ready("b").await, vec![x["key"].clone()]);
    r.claim("b", &x).await;
    r.ok(
        "b",
        "fail_issue",
        json!({"issue_id":x["key"],"reason":"Still down."}),
    )
    .await;
    r.ok(
        "s",
        "update_issue",
        json!({"issue_id":x["key"],"status":"todo","why":"The sandbox is back."}),
    )
    .await;
    assert_eq!(r.issue(&x)["status"], "todo");
    assert!(r.issue(&x).get("failed").is_none());
    r.claim("a", &x).await;
    r.ok(
        "a",
        "fail_issue",
        json!({"issue_id":x["key"],"reason":"Timeouts."}),
    )
    .await;
    assert_eq!(
        r.call("b", "reopen_issue", json!({"issue_id":x["key"]}))
            .await
            .unwrap_err()
            .status,
        409
    );
    let e = r
        .call(
            "a",
            "reopen_issue",
            json!({"issue_id":x["key"],"note":"Raised the timeout."}),
        )
        .await
        .unwrap_err();
    assert_eq!(e.status, 409);
    assert!(e
        .message
        .contains("failed; the user or the SuperAgent retries it"));
    assert_eq!(r.issue(&x)["status"], "needs_you");
    assert_eq!(r.issue(&x)["failed"]["agentId"], "a");
    assert_eq!(
        r.patch(&x, json!({"status":"todo"}), &Actor::User)["status"],
        "todo"
    );
    r.claim("a", &x).await;
    let canceled = r
        .ok(
            "a",
            "cancel_issue",
            json!({"issue_id":x["key"],"reason":"Billing moved to another team."}),
        )
        .await["canceled"]
        .clone();
    assert_eq!(canceled["status"], "canceled");
    assert!(canceled.get("claim").is_none());
    assert_eq!(
        last(&r.issue(&y))["text"],
        format!(
            "Blocker {} was canceled; check scope.",
            x["key"].as_str().unwrap()
        )
    );
    assert_eq!(
        r.call("b", "reopen_issue", json!({"issue_id":x["key"]}))
            .await
            .unwrap_err()
            .status,
        409
    );
    r.ok("a", "reopen_issue", json!({"issue_id":x["key"]}))
        .await;
    assert_eq!(r.issue(&x)["status"], "todo");
}
#[tokio::test]
async fn progress_renews_the_exact_lease_and_expired_progress_is_claim_lost() {
    let r = Rig::new().await;
    let x = r.add("Write the migration");
    r.claim("a", &x).await;
    let first = r.issue(&x)["claim"]["leaseUntil"].as_f64().unwrap();
    r.advance(20.0 * MIN);
    r.ok(
        "a",
        "post_progress",
        json!({"issue_id":x["key"],"note":"Schema done; data next."}),
    )
    .await;
    let after = r.issue(&x);
    assert_eq!(after["claim"]["leaseUntil"], r.now() + CLAIM_LEASE_MS);
    assert!(after["claim"]["leaseUntil"].as_f64().unwrap() > first);
    let post = last(&after);
    assert_eq!(post["kind"], "comment");
    assert_eq!(post["by"], json!({"kind":"agent","id":"a"}));
    assert_eq!(post["text"], "Schema done; data next.");
    r.idle("a").await;
    r.advance(CLAIM_LEASE_MS + MIN);
    r.ready("b").await;
    r.work("a").await;
    r.rejected(
        "a",
        "post_progress",
        json!({"issue_id":x["key"],"note":"Data done."}),
        409,
        "claim_lost:",
    )
    .await;
}
#[tokio::test]
async fn row_actions_and_agent_tools_enforce_the_same_failure_and_release_ownership() {
    let r = Rig::new().await;
    let x = r.add("Migrate the cron jobs");
    let key = x["key"].as_str().unwrap();
    r.claim("a", &x).await;
    r.ok(
        "a",
        "fail_issue",
        json!({"issue_id":key,"reason":"No staging host."}),
    )
    .await;
    assert_eq!(
        r.issues
            .store
            .retry_issue(key, &Actor::Agent("a".into()), r.now())
            .unwrap_err()
            .status,
        403
    );
    for (agent, status) in [("a", "todo"), ("b", "canceled")] {
        assert_eq!(
            r.issues
                .store
                .update_issue(
                    x["id"].as_str().unwrap(),
                    &Patch {
                        status: Some(json!(status)),
                        ..Default::default()
                    },
                    r.now(),
                    &Actor::Agent(agent.into())
                )
                .unwrap_err()
                .status,
            403
        );
    }
    assert_eq!(r.issue(&x)["status"], "needs_you");
    assert_eq!(r.issue(&x)["failed"]["agentId"], "a");
    r.issues
        .store
        .retry_issue(key, &Actor::Super, r.now())
        .unwrap();
    let after = r.issue(&x);
    assert_eq!(after["status"], "todo");
    assert!(after.get("failed").is_none());
    assert_eq!(last(&after)["by"], json!({"kind":"super"}));
    assert_eq!(last(&after)["text"], "retried");
    r.claim("b", &x).await;
    r.issues
        .store
        .cancel_issue(key, &Actor::User, None, r.now(), None)
        .unwrap();
    let ended = r.issue(&x);
    assert_eq!(ended["status"], "canceled");
    assert!(ended.get("agentId").is_none());
    let release = ended["activity"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["kind"] == "release" && e["from"] == "b")
        .unwrap();
    assert_eq!(release["by"], json!({"kind":"user"}));
    assert_eq!(release["text"], "canceled");
    assert_eq!(last(&ended)["text"], "canceled by the user");
    let e = r
        .call("b", "post_progress", json!({"issue_id":key,"note":"More."}))
        .await
        .unwrap_err();
    assert!(e.message.starts_with("claim_lost:") && e.message.contains("(canceled)"));
    let y = r.add("Trim the logs");
    r.claim("a", &y).await;
    for tool in ["release_issue", "cancel_issue"] {
        r.rejected(
            "b",
            tool,
            json!({"issue_id":y["key"],"reason":"Not needed."}),
            409,
            "You do not hold a claim",
        )
        .await;
    }
    assert_eq!(r.issue(&y)["claim"]["agentId"], "a");
}

#[tokio::test]
async fn claim_renewal_and_idle_expiry_keep_the_original_minute_boundaries() {
    let r = Rig::new().await;
    *r.clock.now.lock().unwrap() = 1796115600000.0;
    let x = r.add("Write the migration");
    r.claim("a", &x).await;
    assert_eq!(r.issue(&x)["claim"]["leaseUntil"], r.now() + CLAIM_LEASE_MS);
    r.advance(20.0 * MIN);
    let again = r.ok("a", "claim_issue", json!({"issue_id":x["key"]})).await;
    assert_eq!(again["renewed"], true);
    assert_eq!(r.issue(&x)["claim"]["leaseUntil"], r.now() + CLAIM_LEASE_MS);
    // A live TurnHost is the upkeep boundary; the real engine-activity clock is exercised by
    // tests/contract/claimUpkeep.test.ts's ACH-469 alive/not-alive pair as well.
    for _ in 0..3 {
        r.advance(15.0 * MIN);
        r.tools.expire_claims(&r.core, r.now()).await;
    }
    assert!(r.ready("b").await.is_empty());
    assert_eq!(r.issue(&x)["claim"]["agentId"], "a");
    r.idle("a").await;
    r.issues
        .store
        .renew_claims("a", r.now(), &|_| true, &|_| true)
        .unwrap();
    assert_eq!(r.issue(&x)["claim"]["leaseUntil"], r.now() + CLAIM_LEASE_MS);
    r.advance(CLAIM_LEASE_MS - MIN);
    assert!(r.ready("b").await.is_empty());
    r.advance(2.0 * MIN);
    assert_eq!(r.ready("b").await, vec![x["key"].clone()]);
    let freed = r.issue(&x);
    assert_eq!(freed["status"], "todo");
    assert!(freed.get("claim").is_none());
    assert!(freed.get("agentId").is_none());
    assert_eq!(
        last(&freed),
        &json!({"at":r.now() as u64,"by":{"kind":"podcode"},"kind":"release","from":"a","text":"lease expired"})
    );
    r.claim("b", &x).await;
}
#[tokio::test]
async fn review_retains_claim_and_returning_it_to_work_renews_the_lease() {
    let r = Rig::new().await;
    let x = r.add("Add rate limits");
    r.claim("a", &x).await;
    let submitted = r
        .ok(
            "a",
            "submit_issue",
            json!({"issue_id":x["key"],"note":"On feat/x, 4 tests."}),
        )
        .await;
    assert_eq!(submitted["submitted"]["status"], "in_review");
    r.advance(3.0 * CLAIM_LEASE_MS);
    r.ready("b").await;
    assert_eq!(r.issue(&x)["claim"]["agentId"], "a");
    r.patch(&x, json!({"status":"in_progress"}), &Actor::User);
    assert_eq!(r.issue(&x)["claim"]["leaseUntil"], r.now() + CLAIM_LEASE_MS);
    r.idle("a").await;
    r.advance(5.0 * MIN);
    assert!(r.ready("b").await.is_empty());
    assert_eq!(r.issue(&x)["claim"]["agentId"], "a");
    r.patch(&x, json!({"status":"done"}), &Actor::User);
    assert!(r.issue(&x).get("claim").is_none());
}
#[tokio::test]
async fn scope_release_logs_the_exact_actor_reason_and_time() {
    let r = Rig::new().await;
    let web = r.add("Web work");
    let api = Value::Object(
        r.issues
            .store
            .add_issue(
                &NewIssue {
                    text: json!("API work"),
                    project_id: Some("p2".into()),
                    by_user: true,
                    ..Default::default()
                },
                r.now(),
            )
            .unwrap(),
    );
    let loose = Value::Object(
        r.issues
            .store
            .add_issue(
                &NewIssue {
                    text: json!("Work in no project"),
                    by_user: true,
                    ..Default::default()
                },
                r.now(),
            )
            .unwrap(),
    );
    assert_eq!(r.ready("a").await, vec![web["key"].clone()]);
    assert_eq!(r.ready("c").await, vec![api["key"].clone()]);
    let mut got = r.ready("all").await;
    got.sort_by_key(Value::to_string);
    let mut want = vec![web["key"].clone(), api["key"].clone(), loose["key"].clone()];
    want.sort_by_key(Value::to_string);
    assert_eq!(got, want);
    assert_eq!(
        r.call("c", "claim_issue", json!({"issue_id":web["key"]}))
            .await
            .unwrap_err()
            .status,
        403
    );
    assert_eq!(
        r.call("a", "claim_issue", json!({"issue_id":loose["key"]}))
            .await
            .unwrap_err()
            .status,
        403
    );
    r.claim("all", &loose).await;
    for tool in ["release_issue", "submit_issue"] {
        assert_eq!(
            r.call("a", tool, json!({"issue_id":loose["key"]}))
                .await
                .unwrap_err()
                .status,
            409
        );
    }
    let released = r
        .ok(
            "all",
            "release_issue",
            json!({"issue_id":loose["key"],"note":"Needs a decision first."}),
        )
        .await;
    assert_eq!(released["released"]["status"], "todo");
    assert_eq!(
        last(&r.issue(&loose)),
        &json!({"at":r.now() as u64,"by":{"kind":"agent","id":"all"},"kind":"release","from":"all","text":"Needs a decision first."})
    );
}

#[tokio::test]
async fn a_claim_during_a_paired_handoff_stands_for_a_lead_but_moves_for_the_superagent() {
    use crate::core_runtime::comms::{CommsHooks, HookFuture, Pairing};
    struct Paired {
        entered: tokio::sync::Notify,
        go: tokio::sync::Notify,
    }
    impl CommsHooks for Paired {
        fn pairing(&self) -> HookFuture<'_, Pairing> {
            Box::pin(async {
                Pairing {
                    agents: vec![
                        json!({"id":"mach_0a1b2c3d--rex","name":"Rex","role":"dev","projectIds":null,"machine":{"name":"Other Mac"}}),
                    ],
                    projects: vec![],
                    can_message: vec!["mach_0a1b2c3d".into()],
                }
            })
        }
        fn send_paired<'a>(
            &'a self,
            _: &'a str,
            _: &'a Value,
        ) -> HookFuture<'a, Result<Value, MailError>> {
            Box::pin(async move {
                self.entered.notify_one();
                self.go.notified().await;
                Ok(json!({"id":"remote-receipt","toName":"Rex"}))
            })
        }
    }
    let r = Rig::new().await;
    for (owner, title) in [
        ("l", "Raced against a lead"),
        ("s", "Raced against the SuperAgent"),
    ] {
        let x = r.add(title);
        let paired = Arc::new(Paired {
            entered: tokio::sync::Notify::new(),
            go: tokio::sync::Notify::new(),
        });
        r.comms.set_hooks(paired.clone());
        let args = json!({"to_agent_id":"mach_0a1b2c3d--rex","kind":"implementation","task":"Build it.","acceptance_criteria":"Tests pass.","issue":x["key"]});
        let send = r.call(owner, "delegate_task", args);
        let during = async {
            paired.entered.notified().await;
            r.claim("a", &x).await;
            paired.go.notify_one();
        };
        let (sent, ()) = tokio::join!(send, during);
        let sent = sent.unwrap();
        let got = r.issue(&x);
        if owner == "l" {
            assert_eq!(got["claim"]["agentId"], "a");
            assert_eq!(got["agentId"], "a");
            assert!(sent["issueNote"].as_str().unwrap().contains(&format!(
                "{} was claimed by Ada while this was being sent",
                x["key"].as_str().unwrap()
            )));
            assert!(got["activity"]
                .as_array()
                .unwrap()
                .iter()
                .any(|e| e["kind"] == "comment"
                    && e["text"]
                        .as_str()
                        .unwrap_or("")
                        .contains("not assigned: it was claimed meanwhile")));
        } else {
            assert_eq!(got["agentId"], "mach_0a1b2c3d--rex");
            assert!(got.get("claim").is_none());
            assert!(got["activity"]
                .as_array()
                .unwrap()
                .iter()
                .any(|e| e["kind"] == "release" && e["from"] == "a" && e["text"] == "reassigned"));
        }
    }
}

#[tokio::test]
async fn a_stuck_turn_does_not_keep_an_expired_claim() {
    struct Stuck;
    impl TurnHost for Stuck {
        fn busy(&self, _: &str) -> bool {
            true
        }
        fn user_turn(&self, _: &str) -> bool {
            true
        }
        fn in_user_turn(&self, _: &str) -> bool {
            true
        }
        fn turn_alive(&self, _: &str, _: f64) -> bool {
            false
        }
    }
    let r = Rig::new().await;
    let x = r.add("Held by a stuck turn");
    r.claim("a", &x).await;
    r.comms.set_turn_host(Arc::new(Stuck));
    r.advance(CLAIM_LEASE_MS + MIN);
    // The real activity cutoff is separately asserted by claim_turns::stuck_activity_uses_the_original_cutoff.
    assert_eq!(r.ready("b").await, vec![x["key"].clone()]);
    assert_eq!(last(&r.issue(&x))["text"], "lease expired");
}

#[test]
fn unowned_review_is_named_only_when_it_has_no_assignee() {
    let issue = |status: &str, assigned: bool| {
        let mut v = json!({"id":"i1","key":"WEB-1","title":"Ship it","text":"Ship it","projectId":null,"status":status,"priority":"none","labels":[],"relations":[],"activity":[],"order":0,"createdAt":0,"updatedAt":0,"by":"user"});
        if assigned {
            v["agentId"] = json!("a1");
        }
        v
    };
    let prompt = |v| crate::superwatch::update_prompt(&[], &[], 0.0, &[v], None, &|_| 0);
    assert!(prompt(issue("in_review", false))
        .contains("1. [i1] WEB-1 in_review, unowned in review: Ship it"));
    assert!(!prompt(issue("in_review", true)).contains("unowned"));
    assert!(!prompt(issue("todo", false)).contains("unowned"));
}

#[tokio::test]
async fn durable_claim_keeps_the_exact_lease_and_stopped_release_keeps_the_exact_clock() {
    let r = Rig::new().await;
    let x = r.add("Ship the importer");
    r.claim("a", &x).await;
    let lease = r.issue(&x)["claim"].clone();
    r.core.flush().await.unwrap();
    let reopened = Runtime::boot(r._dir.path(), vec![]).unwrap();
    let issues = Issues::with_env(&reopened, r.clock.clone());
    let got = issues.store.issue(x["id"].as_str().unwrap()).unwrap();
    assert_eq!(got["claim"], lease);
    assert_eq!(got["status"], "in_progress");
    r.ok("a", "submit_issue", json!({"issue_id":x["key"]}))
        .await;
    r.issues
        .store
        .free_claims(
            &|g| g.get("claim").is_some_and(|c| c["agentId"] == "a"),
            "stopped",
            r.now(),
            &Actor::Podcode,
        )
        .unwrap();
    assert_eq!(
        last(&r.issue(&x)),
        &json!({"at":r.now() as u64,"by":{"kind":"podcode"},"kind":"release","from":"a","text":"stopped"})
    );
}

#[tokio::test]
async fn user_release_records_the_exact_clock_and_actor() {
    let r = Rig::new().await;
    let x = r.add("Ship the exporter");
    r.claim("a", &x).await;
    let released = Value::Object(
        r.issues
            .store
            .release_issue(x["id"].as_str().unwrap(), &Actor::User, None, r.now())
            .unwrap(),
    );
    assert_eq!(
        last(&released),
        &json!({"at":r.now() as u64,"by":{"kind":"user"},"kind":"release","from":"a","text":"released by the user"})
    );
}
