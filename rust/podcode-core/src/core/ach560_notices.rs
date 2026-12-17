//! ACH-560: let the actual claim upkeep decide whether to prompt. Capture
//! the input at the provider boundary, including the task classification.
use super::*;
use crate::core_runtime::{
    comms::{CommsTokens, TurnHost},
    super_commands::SuperDesk,
    wakeups,
};
use podcode_core::superstore::{Actor, NewIssue, Patch};

struct Callers;
impl CommsTokens for Callers {
    fn agent_for(&self, token: &str) -> Option<(String, bool)> {
        Some((token.into(), false))
    }
}
impl TurnHost for Callers {
    fn busy(&self, _: &str) -> bool {
        true
    }
    fn user_turn(&self, _: &str) -> bool {
        true
    }
    fn in_user_turn(&self, _: &str) -> bool {
        true
    }
}

struct Rig {
    actor: Loop,
    _dir: tempfile::TempDir,
}
impl Rig {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let agents:Vec<_>=[("dev","dev"),("lead","lead"),("rex","reviewer"),("r","reviewer"),("sup","super")].into_iter().map(|(id,role)|json!({
 "id":id,"name":id,"engine":"claude","role":role,"autonomy":"full","status":"idle","projectIds":if id=="sup"{Value::Null}else{json!(["p"])},"workspace":dir.path()
 })).collect();
        std::fs::write(dir.path().join("state.json"),json!({"agents":agents,"projects":[{"id":"p","name":"App","code":"APP","path":dir.path(),"leadId":"lead"}],"settings":{"superQuietFrom":"00:00","superQuietTo":"00:00"}}).to_string()).unwrap();
        let actor = boot(dir.path());
        let comms = actor.comms.as_ref().unwrap();
        comms.set_tokens(Arc::new(Callers));
        comms.set_turn_host(Arc::new(Callers));
        let sup = SuperDesk::new(
            actor.issues.issues().unwrap(),
            comms.clone(),
            Arc::new(wakeups::now_ms),
        );
        sup.attach(&actor.core);
        sup.register(comms);
        Self { actor, _dir: dir }
    }
    fn add(&self, title: &str) -> String {
        let x = self
            .actor
            .issues
            .issues()
            .unwrap()
            .store
            .add_issue(
                &NewIssue {
                    text: json!(title),
                    by_user: true,
                    project_id: Some("p".into()),
                    ..Default::default()
                },
                wakeups::now_ms(),
            )
            .unwrap();
        x["key"].as_str().unwrap().into()
    }
    fn issue(&self, key: &str) -> Value {
        Value::Object(
            self.actor
                .issues
                .issues()
                .unwrap()
                .store
                .issue_by_ref(key)
                .unwrap(),
        )
    }
    fn edit(&self, key: &str, patch: Patch) {
        self.actor
            .issues
            .issues()
            .unwrap()
            .store
            .update_issue(
                self.issue(key)["id"].as_str().unwrap(),
                &patch,
                wakeups::now_ms(),
                &Actor::User,
            )
            .unwrap();
    }
    async fn call(&self, who: &str, name: &str, args: Value) -> Value {
        self.actor
            .comms
            .as_ref()
            .unwrap()
            .comms_call(
                &self.actor.core,
                self.actor.issues.issues(),
                who,
                &json!(name),
                &args,
            )
            .await
            .unwrap_or_else(|e| panic!("{who} {name}: {} {}", e.status, e.message))
    }
    async fn dev(&self, key: &str, name: &str) {
        self.call("dev", name, json!({"issue_id":key})).await;
    }
    async fn delegate(&self, key: &str, from: &str, to: &str, kind: &str) {
        self.call(from,"delegate_task",json!({"issue":key,"to_agent_id":to,"kind":kind,"task":"Do it.","acceptance_criteria":"Tests pass."})).await;
    }
    async fn ready(&self, who: &str, key: &str) -> bool {
        self.call(who, "list_ready_issues", json!({})).await["issues"]
            .as_array()
            .unwrap()
            .iter()
            .any(|x| x["key"] == key)
    }
    fn pass(&mut self, offer: bool) {
        let core = self.actor.core.clone();
        let mut store = core.store.try_lock().unwrap();
        self.actor.settle_claims(&mut store);
        if offer {
            self.actor.prompt_to_claim(&mut store, "r");
        }
        drain(&mut self.actor, &mut store);
    }
    fn prompts(&self, needle: &str) -> Vec<&str> {
        self.actor
            .st
            .capture_inputs
            .as_ref()
            .unwrap()
            .iter()
            .filter(|input| {
                input.task.as_ref().is_some_and(|t| {
                    t["summary"] == podcode_core::turns::glue::CLAIM_PROMPT_SUMMARY
                }) && input.text.contains(needle)
            })
            .map(|i| i.text.as_str())
            .collect()
    }
    fn finish(&mut self, id: &str) {
        let core = self.actor.core.clone();
        let mut store = core.store.try_lock().unwrap();
        let generation = self.actor.rt.scoped[id].child().unwrap();
        self.actor.scoped_call(&mut store, id, |r, h| {
            r.turn_end(
                h,
                generation,
                json!({"ok":true}).as_object().unwrap().clone(),
            );
            r.ready(h, generation);
        });
        drain(&mut self.actor, &mut store);
    }
    fn paused(&self, paused: bool) {
        let mut store = self.actor.core.store.try_lock().unwrap();
        let mut settings = store.settings().clone();
        settings.insert("superPaused".into(), json!(paused));
        store.replace_settings(settings);
    }
    async fn assign(&self, key: &str, status: &str) {
        self.call("sup","update_issue",json!({"issue_id":key,"assignee":"dev","status":status,"why":"Assigned to the builder."})).await;
        assert_eq!(self.issue(key)["claim"]["agentId"], "dev");
    }
}
#[tokio::test]
async fn split_delivers_briefs_once() {
    let _clock = wakeups::TEST_CLOCK.lock().await;
    for pair in [true, false] {
        let mut t = Rig::new();
        let k = t.add("The whole engine");
        t.dev(&k, "claim_issue").await;
        let mut children = vec![
            json!({"ref":"note","title":"Design note","text":"Write the design note. Do not run a real prompt on the user's account."}),
        ];
        if pair {
            children.push(json!({"ref":"adapter","title":"Adapter","text":"Build the adapter against the fake binary only."}));
        }
        let out = t
            .call(
                "lead",
                "create_issues",
                json!({"parent":k,"project":"APP","issues":children}),
            )
            .await;
        t.pass(false);
        let notices = t.prompts("was split into");
        assert_eq!(notices.len(), 1);
        let text = notices[0];
        assert!(text.contains("their briefs may set limits the parent did not"));
        assert!(text.contains("their limits bind you from now on"));
        let keys: Vec<_> = out["created"]
            .as_array()
            .unwrap()
            .iter()
            .map(|x| x["key"].as_str().unwrap())
            .collect();
        assert_eq!(keys.len(), children.len());
        assert!(
            text.contains(&format!("Read the sub-issues ({})", keys.join(", "))),
            "{text}"
        );
        for (key, child) in keys.iter().zip(children) {
            assert!(
                text.contains(&format!(
                    "- {key} {}: {}",
                    child["title"],
                    child["text"].as_str().unwrap()
                )),
                "{text}"
            );
            assert_eq!(t.issue(key)["batch"]["parentId"], t.issue(&k)["id"]);
        }
        t.finish("dev");
        t.edit(
            &k,
            Patch {
                priority: Some(json!("high")),
                ..Default::default()
            },
        );
        t.pass(false);
        assert_eq!(t.prompts("was split into").len(), 1);
    }
}
#[tokio::test]
async fn paused_assignments_are_delivered_once_after_resume() {
    let _clock = wakeups::TEST_CLOCK.lock().await;
    let mut t = Rig::new();
    // A direct user turn can assign work during a pause. Autonomous
    // handouts are blocked before they reach the notice queue.
    {
        let core = t.actor.core.clone();
        let mut store = core.store.try_lock().unwrap();
        t.actor
            .send(&mut store, "sup", &json!({"text":"Watch."}), "local")
            .unwrap();
        drain(&mut t.actor, &mut store);
        assert_eq!(store.agent("sup").unwrap()["currentTask"]["source"], "user");
    }
    t.paused(true);
    let k = t.add("Assigned while paused");
    t.assign(&k, "in_progress").await;
    let needle = format!("the SuperAgent gave you {k}");
    t.pass(false);
    t.pass(false);
    assert!(t.prompts(&needle).is_empty());
    t.paused(false);
    t.pass(false);
    assert_eq!(t.prompts(&needle).len(), 1);
    t.finish("dev");
    t.pass(false);
    assert_eq!(t.prompts(&needle).len(), 1);
}
#[tokio::test]
async fn status_flips_do_not_reoffer_a_review_but_resubmission_does() {
    let _clock = wakeups::TEST_CLOCK.lock().await;
    let mut t = Rig::new();
    let k = t.add("Flip me");
    t.dev(&k, "claim_issue").await;
    t.dev(&k, "submit_issue").await;
    let needle = format!("you are idle, and {k} ");
    t.pass(true);
    assert_eq!(t.prompts(&needle).len(), 1);
    t.finish("r");
    for status in ["in_progress", "in_review", "in_progress", "in_review"] {
        t.edit(
            &k,
            Patch {
                status: Some(json!(status)),
                ..Default::default()
            },
        );
        t.pass(true);
    }
    assert_eq!(t.prompts(&needle).len(), 1);
    t.edit(
        &k,
        Patch {
            status: Some(json!("in_progress")),
            ..Default::default()
        },
    );
    t.call("dev", "submit_issue", json!({"issue_id":k,"note":"v2"}))
        .await;
    t.pass(true);
    assert_eq!(t.prompts(&needle).len(), 2);
}
#[tokio::test]
async fn delegated_reviews_do_not_prompt_another_reviewer() {
    let _clock = wakeups::TEST_CLOCK.lock().await;
    for early in [false, true] {
        let mut t = Rig::new();
        let k = t.add("Rate limits");
        t.dev(&k, "claim_issue").await;
        if !early {
            t.dev(&k, "submit_issue").await;
            assert!(t.ready("r", &k).await);
        }
        t.delegate(&k, "lead", "rex", "review").await;
        if early {
            t.dev(&k, "submit_issue").await;
            t.dev(&k, "release_issue").await;
            assert_eq!(t.issue(&k)["status"], "todo");
            t.assign(&k, "in_review").await;
        }
        t.pass(true);
        let x = t.issue(&k);
        assert_eq!(x["review"]["agentId"], "rex");
        assert_eq!(x["status"], "in_review");
        assert_eq!(x["claim"]["agentId"], x["agentId"]);
        assert!(!t.ready("r", &k).await);
        assert!(!t.ready("rex", &k).await);
        assert!(t.prompts(&format!("you are idle, and {k} ")).is_empty());
        if !early {
            let y = t.add("Cache the session");
            t.dev(&y, "claim_issue").await;
            t.dev(&y, "submit_issue").await;
            t.delegate(&y, "lead", "dev", "implementation").await;
            assert!(t.ready("r", &y).await);
            t.edit(
                &k,
                Patch {
                    status: Some(json!("in_progress")),
                    ..Default::default()
                },
            );
            t.dev(&k, "submit_issue").await;
            assert_eq!(t.issue(&k)["review"]["agentId"], "rex");
            assert!(!t.ready("r", &k).await);
        }
    }
}
#[tokio::test]
async fn assignment_notifies_but_handoff_needs_no_second_prompt() {
    let _clock = wakeups::TEST_CLOCK.lock().await;
    let mut t = Rig::new();
    let x = t.add("Nobody holds this");
    let err = t
        .actor
        .comms
        .as_ref()
        .unwrap()
        .comms_call(
            &t.actor.core,
            t.actor.issues.issues(),
            "sup",
            &json!("update_issue"),
            &json!({"issue_id":x,"status":"in_review","why":"x"}),
        )
        .await
        .unwrap_err();
    assert_eq!(err.status, 409);
    assert!(err.message.contains("no one holding it"));
    assert_eq!(t.issue(&x)["status"], "todo");
    t.assign(&x, "in_review").await;
    assert_eq!(t.issue(&x)["status"], "in_review");
    assert_eq!(t.issue(&x)["agentId"], "dev");
    let y = t.add("Give this to the builder");
    t.assign(&y, "in_progress").await;
    for _ in 0..4 {
        t.pass(false);
        if t.actor.rt.scoped.get("dev").is_some_and(ScopedRunner::busy) {
            t.finish("dev");
        }
    }
    let told = t.prompts(&format!("the SuperAgent gave you {y}"));
    assert_eq!(told.len(), 1);
    assert!(told[0].contains("you hold its claim (in progress)"));
    let z = t.add("Handed to the builder");
    t.delegate(&z, "sup", "dev", "implementation").await;
    t.pass(false);
    assert!(t
        .prompts(&format!("the SuperAgent gave you {z}"))
        .is_empty());
}

#[path = "ach560_leases.rs"]
mod ach560_leases;
