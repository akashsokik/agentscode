//! ACH-560. Exercise the same comms dispatch as the recorded issue tools,
//! with a fresh issue list and independent claims for each scenario.
use super::*;
use podcode_core::superstore::{Actor, Patch, Who};

const LEAD: &str = "a1";
const DEV: &str = "b2";
const REX: &str = "r5";
const OTHER: &str = "r7";
const SUPER: &str = "s9";

struct Team {
    d: Desk,
    seed: Value,
}
impl Team {
    fn new() -> Self {
        let mut seed = golden();
        // No matching git branches, just like the original scratch project.
        // Otherwise submit_issue can infer a SHA even when no note was supplied.
        seed["repo"] = json!([]);
        seed["start"]["issues.json"] = json!("{\"issues\":[]}");
        let d = desk(&seed, 1000);
        let now = seed["now"].as_f64().unwrap();
        let sup = crate::core_runtime::super_commands::SuperDesk::new(
            d.issues.clone(),
            d.comms.clone(),
            Arc::new(move || now),
        );
        sup.attach(&d.core);
        sup.register(&d.comms);
        Self { d, seed }
    }
    async fn dispatch(&self, who: &str, tool: &str, args: Value) -> Result<Value, MailError> {
        self.d
            .comms
            .comms_call(
                &self.d.core,
                Some(self.d.issues.clone()),
                self.seed["tokens"][who].as_str().unwrap(),
                &json!(tool),
                &args,
            )
            .await
    }
    async fn call(&self, who: &str, tool: &str, args: Value) -> Value {
        self.dispatch(who, tool, args)
            .await
            .unwrap_or_else(|e| panic!("{who} {tool}: {} {}", e.status, e.message))
    }
    async fn conflict(&self, who: &str, tool: &str, args: Value, why: &str) {
        let e = self.dispatch(who, tool, args).await.unwrap_err();
        assert_eq!(e.status, 409, "{}", e.message);
        assert!(e.message.contains(why), "{}", e.message);
    }
    async fn add(&self, text: &str) -> String {
        self.call(
            LEAD,
            "create_issues",
            json!({"project":"PRJ","issues":[{"ref":"task","text":text}]}),
        )
        .await["created"][0]["key"]
            .as_str()
            .unwrap()
            .into()
    }
    async fn submitted(&self, text: &str) -> String {
        let key = self.add(text).await;
        self.act(DEV, "claim_issue", &key).await;
        self.act(DEV, "submit_issue", &key).await;
        key
    }
    async fn act(&self, who: &str, tool: &str, key: &str) -> Value {
        self.call(who, tool, json!({"issue_id":key})).await;
        self.issue(key)
    }
    fn issue(&self, key: &str) -> Value {
        let x = Value::Object(self.d.issues.store.issue_by_ref(key).unwrap());
        if x.get("claim").is_some() {
            assert!(
                matches!(x["status"].as_str(), Some("in_progress" | "in_review")),
                "{x}"
            );
            assert_eq!(x["claim"]["agentId"], x["agentId"]);
        }
        if x.get("review").is_some() {
            assert_eq!(x["status"], "in_review");
        }
        if matches!(x["status"].as_str(), Some("done" | "canceled")) {
            assert!(x.get("claim").is_none() && x.get("review").is_none());
        }
        x
    }
    fn patch(&self, key: &str, patch: Patch) {
        let x = self.issue(key);
        self.d
            .issues
            .store
            .update_issue(
                x["id"].as_str().unwrap(),
                &patch,
                self.seed["now"].as_f64().unwrap(),
                &Actor::User,
            )
            .unwrap();
    }
    async fn ready(&self, who: &str, key: &str) -> bool {
        self.call(who, "list_ready_issues", json!({})).await["issues"]
            .as_array()
            .unwrap()
            .iter()
            .any(|x| x["key"] == key)
    }
    async fn hand(&self, key: &str, to: &str, kind: &str) -> Value {
        self.call(LEAD,"delegate_task",json!({"to_agent_id":to,"kind":kind,"task":"Check the change.","acceptance_criteria":"Tests pass.","issue":key})).await
    }
}

#[tokio::test]
async fn reviewer_releases_only_the_review() {
    let t = Team::new();
    let k = t.submitted("Add the export button").await;
    assert_eq!(
        t.act(OTHER, "claim_issue", &k).await["review"]["agentId"],
        OTHER
    );
    assert!(!t.ready(REX, &k).await);
    let out = t
        .call(
            OTHER,
            "release_issue",
            json!({"issue_id":k,"note":"Kai already reviewed it."}),
        )
        .await;
    assert!(out["note"]
        .as_str()
        .unwrap()
        .contains("review is given back: the issue stays in review for another reviewer"));
    let x = t.issue(&k);
    assert_eq!(x["status"], "in_review");
    assert!(x.get("review").is_none());
    assert_eq!(x["claim"]["agentId"], DEV);
    assert_eq!(x["agentId"], DEV);
    let last = x["activity"].as_array().unwrap().last().unwrap();
    assert_eq!(last["kind"], "release");
    assert_eq!(last["from"], OTHER);
    assert_eq!(last["text"], "review Kai already reviewed it.");
    t.conflict(OTHER, "release_issue", json!({"issue_id":k}), "")
        .await;
    assert!(t.ready(REX, &k).await);
    assert_eq!(
        t.act(REX, "claim_issue", &k).await["review"]["agentId"],
        REX
    );
}
#[tokio::test]
async fn verdict_survives_release_but_developer_can_requeue() {
    let t = Team::new();
    let k = t.submitted("Add the import button").await;
    t.act(OTHER, "claim_issue", &k).await;
    t.call(
        OTHER,
        "review_issue",
        json!({"issue_id":k,"verdict":"passed","findings":"Looks right."}),
    )
    .await;
    t.conflict(OTHER, "release_issue", json!({"issue_id":k}), "")
        .await;
    assert_eq!(t.issue(&k)["review"]["verdict"], "passed");
    let y = t.add("Fix the date").await;
    t.act(DEV, "claim_issue", &y).await;
    let out = t.call(DEV, "release_issue", json!({"issue_id":y})).await;
    assert_eq!(t.issue(&y)["status"], "todo");
    assert_eq!(out["note"], "It is back in the queue for another agent.");
}
#[tokio::test]
async fn assigned_review_is_exclusive_and_builder_cannot_review() {
    let t = Team::new();
    let k = t.add("Ship dark mode").await;
    t.hand(&k, DEV, "implementation").await;
    let x = t.issue(&k);
    assert_eq!(x["status"], "in_progress");
    assert_eq!(x["claim"]["agentId"], DEV);
    assert!(x["activity"]
        .as_array()
        .unwrap()
        .iter()
        .any(|a| a["kind"] == "claim" && a["to"] == DEV && a["text"] == "delegated"));
    t.conflict(REX, "claim_issue", json!({"issue_id":k}), "")
        .await;
    t.act(DEV, "submit_issue", &k).await;
    t.hand(&k, REX, "review").await;
    let x = t.issue(&k);
    assert_eq!(x["review"]["agentId"], REX);
    assert_eq!(x["claim"]["agentId"], DEV);
    assert!(!t.ready(OTHER, &k).await);
    t.conflict(
        OTHER,
        "claim_issue",
        json!({"issue_id":k}),
        "review is claimed by Rex",
    )
    .await;
    let y = t.submitted("Cache the session").await;
    t.hand(&y, DEV, "review").await;
    assert!(t.issue(&y).get("review").is_none());
}
#[tokio::test]
async fn failed_report_returns_to_builder_until_resubmission() {
    let t = Team::new();
    let k = t.submitted("Rate limits").await;
    let h = t.hand(&k, REX, "review").await;
    t.call(REX,"report_result",json!({"message_id":h["id"],"outcome":"failed","summary":"The 429 has no Retry-After.","evidence":"curl -i"})).await;
    let x = t.issue(&k);
    assert_eq!(x["status"], "in_progress");
    assert_eq!(x["claim"]["agentId"], DEV);
    assert!(x.get("review").is_none());
    assert!(!t.ready(OTHER, &k).await);
    t.call(
        DEV,
        "submit_issue",
        json!({"issue_id":k,"note":"Added Retry-After."}),
    )
    .await;
    assert!(t.ready(OTHER, &k).await);
    t.act(OTHER, "claim_issue", &k).await;
    t.call(
        OTHER,
        "review_issue",
        json!({"issue_id":k,"verdict":"passed","findings":"Fixed."}),
    )
    .await;
    assert_eq!(t.issue(&k)["review"]["verdict"], "passed");
    assert!(!t.ready(REX, &k).await);
}
#[tokio::test]
async fn review_taken_filter_excludes_only_the_designated_issue() {
    let t = Team::new();
    let x = t.submitted("Taken elsewhere").await;
    let y = t.submitted("Free to review").await;
    let taken = |i: &Issue| i["key"] == x;
    for filter in [false, true] {
        let who = Who {
            agent_id: Some(OTHER),
            role: Some("reviewer"),
            reviews: true,
            review_taken: if filter { Some(&taken) } else { None },
        };
        let out = t.d.issues.store.ready_issues(&|_| true, &[], &who).unwrap();
        let mut keys: Vec<_> = out["ready"]
            .as_array()
            .unwrap()
            .iter()
            .map(|i| i["key"].as_str().unwrap())
            .collect();
        keys.sort();
        let mut expected = vec![y.as_str()];
        if !filter {
            expected.push(&x);
        }
        expected.sort();
        assert_eq!(keys, expected);
    }
}
#[tokio::test]
async fn named_review_survives_an_unchanged_resubmit() {
    let t = Team::new();
    let k = t.add("agy design note").await;
    t.act(DEV, "claim_issue", &k).await;
    t.hand(&k, REX, "review").await;
    assert!(t.issue(&k).get("review").is_none());
    for attempt in 0..2 {
        if attempt == 1 {
            t.patch(
                &k,
                Patch {
                    status: Some(json!("in_progress")),
                    ..Default::default()
                },
            );
        }
        let x = t.act(DEV, "submit_issue", &k).await;
        assert_eq!(x["review"]["agentId"], REX);
        assert!(!t.ready(OTHER, &k).await);
    }
}
#[tokio::test]
async fn ineligible_reviewers_take_no_review_or_verdict() {
    let t = Team::new();
    let k = t.submitted("Ship dark mode").await;
    let mut own = None;
    for (who, why) in [
        (DEV, "Bo built"),
        ("c3", "Cy is not a reviewer the user made"),
        ("r6", "Rae is not a reviewer the user made"),
    ] {
        let receipt = t.hand(&k, who, "review").await;
        let note = receipt["issueNote"].as_str().unwrap();
        assert!(note.contains(why), "{note}");
        assert!(note.contains("takes no review"));
        assert!(t.issue(&k).get("review").is_none());
        assert!(t.ready(OTHER, &k).await);
        if who == DEV {
            own = Some(receipt["id"].clone());
        }
    }
    t.call(DEV,"report_result",json!({"message_id":own.unwrap(),"outcome":"passed","summary":"Looks fine to me.","evidence":"Read it."})).await;
    let x = t.issue(&k);
    assert_eq!(x["status"], "in_review");
    assert!(x.get("review").is_none());
    t.hand(&k, REX, "review").await;
    assert_eq!(t.issue(&k)["review"]["agentId"], REX);
    assert!(!t.ready(OTHER, &k).await);
}
#[tokio::test]
async fn cancel_reopen_release_reassign_and_requeue() {
    let t = Team::new();
    let k = t.add("Design note").await;
    t.act(DEV, "claim_issue", &k).await;
    t.call(
        DEV,
        "cancel_issue",
        json!({"issue_id":k,"reason":"Duplicate."}),
    )
    .await;
    let x = t.issue(&k);
    assert_eq!(x["status"], "canceled");
    assert!(x.get("agentId").is_none());
    t.call(
        DEV,
        "reopen_issue",
        json!({"issue_id":k,"note":"Not a duplicate after all."}),
    )
    .await;
    assert_eq!(t.issue(&k)["status"], "todo");
    assert!(t.ready(DEV, &k).await);
    t.act(DEV, "claim_issue", &k).await;
    assert_eq!(t.act(DEV, "submit_issue", &k).await["status"], "in_review");
    t.call(
        DEV,
        "release_issue",
        json!({"issue_id":k,"note":"Covered elsewhere."}),
    )
    .await;
    let x = t.issue(&k);
    assert_eq!(x["status"], "todo");
    assert!(x.get("agentId").is_none());
    t.conflict(
        SUPER,
        "update_issue",
        json!({"issue_id":k,"status":"in_review","why":"x"}),
        "no one holding it",
    )
    .await;
    assert_eq!(t.issue(&k)["status"], "todo");
    t.call(
        SUPER,
        "update_issue",
        json!({"issue_id":k,"assignee":DEV,"status":"in_review","why":"Bo built it."}),
    )
    .await;
    let x = t.issue(&k);
    assert_eq!(x["claim"]["agentId"], DEV);
    assert!(x.get("review").is_none());
    t.hand(&k, REX, "review").await;
    assert_eq!(t.issue(&k)["review"]["agentId"], REX);
    assert!(!t.ready(OTHER, &k).await);
    t.patch(
        &k,
        Patch {
            status: Some(json!("todo")),
            ..Default::default()
        },
    );
    assert!(t.issue(&k).get("review").is_none());
}
#[tokio::test]
async fn split_parent_waits_until_all_parts_close() {
    let t = Team::new();
    let k = t.add("Antigravity engine").await;
    let x = t.act(DEV, "claim_issue", &k).await;
    assert_eq!(x["claim"]["agentId"], DEV);
    let out=t.call(LEAD,"create_issues",json!({"project":"PRJ","parent":k,"issues":[{"ref":"note","text":"Design note"},{"ref":"adapter","text":"The adapter","needs":["note"]}]})).await;
    let kids = out["created"].as_array().unwrap();
    assert_eq!(kids.len(), 2);
    let keys: Vec<_> = kids
        .iter()
        .map(|kid| kid["key"].as_str().unwrap())
        .collect();
    for child in &keys {
        assert_eq!(t.issue(child)["parentId"], x["id"]);
    }
    let parent = t.issue(&k);
    assert!(parent.get("claim").is_none());
    assert_eq!(parent["status"], "todo");
    let note = parent["activity"].as_array().unwrap().last().unwrap();
    assert_eq!(note["kind"], "release");
    assert!(note["text"].as_str().unwrap().contains(&format!(
        "split into {}, {}; claim one of those instead",
        keys[0], keys[1]
    )));
    assert!(!t.ready(DEV, &k).await);
    assert!(t.ready(DEV, keys[0]).await);
    t.conflict(DEV, "claim_issue", json!({"issue_id":k}), "split into")
        .await;
    let page = t.add("Settings page").await;
    let row = t.add("Settings: the theme row").await;
    let page_id = t.act(DEV, "claim_issue", &page).await["id"].clone();
    t.patch(
        &row,
        Patch {
            parent_id: Some(page_id),
            ..Default::default()
        },
    );
    assert!(t.issue(&page).get("claim").is_none());
    for child in keys {
        t.patch(
            child,
            Patch {
                status: Some(json!("done")),
                ..Default::default()
            },
        );
    }
    assert!(t.ready(DEV, &k).await);
    t.issue(&k);
}
#[tokio::test]
async fn duplicate_transfers_blocks_and_plain_cancel_frees_them() {
    let t = Team::new();
    let original = t.add("The original note").await;
    for duplicate in [true, false] {
        let (note, adapter) = if duplicate {
            ("Another note", "The adapter")
        } else {
            ("Step one", "Step two")
        };
        let out = t.call(LEAD, "create_issues", json!({
            "project":"PRJ", "issues":[{"ref":"note","text":note},{"ref":"adapter","text":adapter,"needs":["note"]}]
        })).await;
        let first = out["created"][0]["key"].as_str().unwrap();
        let second = out["created"][1]["key"].as_str().unwrap();
        assert!(!t.ready(DEV, second).await);
        t.act(DEV, "claim_issue", first).await;
        let mut args = json!({"issue_id":first,"reason":"Not needed."});
        if duplicate {
            args["duplicate_of"] = json!(original);
        }
        t.call(DEV, "cancel_issue", args).await;
        assert_eq!(t.ready(DEV, second).await, !duplicate);
        if duplicate {
            let x = t.issue(first);
            let y = t.issue(second);
            let orig = t.issue(&original);
            assert_eq!(x["status"], "canceled");
            assert!(x["relations"]
                .as_array()
                .unwrap()
                .iter()
                .any(|r| r["type"] == "duplicate_of" && r["issueId"] == orig["id"]));
            assert!(orig["relations"]
                .as_array()
                .unwrap()
                .iter()
                .any(|r| r["type"] == "blocks" && r["issueId"] == y["id"]));
            assert!(y["activity"].as_array().unwrap().last().unwrap()["text"]
                .as_str()
                .unwrap()
                .contains(&format!("canceled as a duplicate of {original}")));
        }
    }
}

impl Team {
    async fn passed(&self, title: &str) -> String {
        let k = self.submitted(title).await;
        self.act(OTHER, "claim_issue", &k).await;
        self.call(
            OTHER,
            "review_issue",
            json!({"issue_id":k,"verdict":"passed","findings":"Good at abc1234."}),
        )
        .await;
        assert_eq!(self.issue(&k)["review"]["verdict"], "passed");
        k
    }
}

#[tokio::test]
async fn only_passing_reviewer_can_reopen_their_verdict() {
    let t = Team::new();
    let x = t.passed("Merge-moved branch").await;
    t.call(OTHER,"review_issue",json!({"issue_id":x,"verdict":"failed","findings":"The merge at def5678 dropped the guard."})).await;
    assert_eq!(t.issue(&x)["status"], "in_progress");
    assert!(t.issue(&x).get("review").is_none());
    let y = t.passed("Conflict resolved later").await;
    let out = t.call(OTHER, "claim_issue", json!({"issue_id":y})).await;
    assert_eq!(out["review"], true);
    let issue = t.issue(&y);
    assert_eq!(issue["review"]["agentId"], OTHER);
    assert!(issue["review"].get("verdict").is_none());
    assert!(
        issue["activity"].as_array().unwrap().last().unwrap()["text"]
            .as_str()
            .unwrap()
            .contains("Reviewing again (delta review)")
    );
    t.call(OTHER,"review_issue",json!({"issue_id":y,"verdict":"passed","findings":"Delta at 9abcdef: the resolution keeps both sides."})).await;
    assert_eq!(t.issue(&y)["review"]["verdict"], "passed");
    assert_eq!(t.issue(&y)["status"], "in_review");
    t.conflict(
        REX,
        "claim_issue",
        json!({"issue_id":y}),
        "waits to be merged. If its branch moved since, its reviewer claims it again",
    )
    .await;
    t.conflict(
        REX,
        "review_issue",
        json!({"issue_id":y,"verdict":"failed","findings":"x"}),
        "",
    )
    .await;
}

#[tokio::test]
async fn delta_handoff_replaces_the_verdict() {
    let t = Team::new();
    let x = t.passed("Delta by handoff").await;
    let h = t
        .call(
            LEAD,
            "delegate_task",
            json!({
                "to_agent_id":OTHER,"kind":"review","task":"Delta review at 4cb1e75.",
                "acceptance_criteria":"Verdict at the new tip.","issue":x
            }),
        )
        .await;
    assert_eq!(t.issue(&x)["review"]["agentId"], OTHER);
    assert!(t.issue(&x)["review"].get("verdict").is_none());
    t.call(OTHER,"report_result",json!({"message_id":h["id"],"outcome":"passed","summary":"Delta passed at 4cb1e75.","evidence":"Suite green."})).await;
    assert_eq!(t.issue(&x)["review"]["verdict"], "passed");
    assert_eq!(t.issue(&x)["review"]["agentId"], OTHER);
}

#[tokio::test]
async fn changed_submission_requires_a_note_and_reopens_review() {
    let t = Team::new();
    let x = t.passed("Resubmitted after merge").await;
    let e = t
        .dispatch(DEV, "submit_issue", json!({"issue_id":x}))
        .await
        .unwrap_err();
    assert_eq!(e.status, 400);
    assert!(e.message.contains("Say what changed"));
    let note = "Merged main 20f2913; tip now ce3f8c3.";
    t.call(DEV, "submit_issue", json!({"issue_id":x,"note":note}))
        .await;
    let issue = t.issue(&x);
    assert_eq!(issue["status"], "in_review");
    assert!(issue.get("review").is_none());
    assert_eq!(issue["claim"]["agentId"], DEV);
    assert!(
        issue["activity"].as_array().unwrap().last().unwrap()["text"]
            .as_str()
            .unwrap()
            .contains(&format!("resubmitted after a passed review: {note}"))
    );
    assert!(t.ready(OTHER, &x).await);
    assert!(t.ready(REX, &x).await);
    t.act(OTHER, "claim_issue", &x).await;
    t.conflict(
        DEV,
        "submit_issue",
        json!({"issue_id":x,"note":"again"}),
        "",
    )
    .await;
}
