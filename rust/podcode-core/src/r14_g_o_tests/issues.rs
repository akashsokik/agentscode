//! ACH-554: issue-tool boundaries that need a controlled interleaving inside the native core.
use crate::core_runtime::{
    comms::{Comms, CommsTokens, TurnHost},
    issue_tools::IssueTools,
    issues::Issues,
    super_commands::SuperDesk,
    Runtime,
};
use podcode_core::superstore::NewIssue;
use serde_json::json;
use std::sync::Arc;

struct Tokens;
impl CommsTokens for Tokens {
    fn agent_for(&self, token: &str) -> Option<(String, bool)> {
        Some((token.into(), false))
    }
}
struct RemovedDuringSend {
    issues: Arc<Issues>,
    id: String,
}
impl TurnHost for RemovedDuringSend {
    fn busy(&self, _: &str) -> bool {
        true
    }
    fn in_user_turn(&self, _: &str) -> bool {
        true
    }
    fn user_turn(&self, _: &str) -> bool {
        true
    }
    fn queued_user_tasks(&self, _: &str) -> usize {
        // publishMessage runs after the receipt exists and before handed_out updates the issue.
        // This makes that real store update return 404, as the original injected updateIssue did.
        let _ = self.issues.store.remove_issue(&self.id);
        0
    }
}

#[tokio::test]
async fn issue_removed_while_handoff_is_sent_does_not_turn_the_receipt_into_a_retry() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("state.json"), json!({
        "projects":[{"id":"p1","name":"web","code":"WEB","path":dir.path().join("web"),"createdAt":1}],
        "agents":[
            {"id":"s","name":"SuperAgent","engine":"claude","role":"super","autonomy":"full","projectIds":null,"status":"working"},
            {"id":"a","name":"Ada","engine":"claude","role":"dev","autonomy":"full","projectIds":["p1"],"status":"working"}
        ], "settings":{"superPaused":false,"superQuietFrom":"00:00","superQuietTo":"00:00"}
    }).to_string()).unwrap();
    let core = Runtime::boot(dir.path(), vec![]).unwrap();
    let issues = Arc::new(Issues::new(&core));
    issues.refresh_codes(&core).await;
    let added = issues
        .store
        .add_issue(
            &NewIssue {
                text: json!("Gone soon"),
                project_id: Some("p1".into()),
                by_user: true,
                title: None,
                status: None,
                priority: None,
                due_date: None,
                labels: None,
                parent_id: None,
            },
            1.0,
        )
        .unwrap();
    let id = added["id"].as_str().unwrap().to_string();
    let comms = Arc::new(Comms::default());
    comms.set_tokens(Arc::new(Tokens));
    comms.set_turn_host(Arc::new(RemovedDuringSend {
        issues: issues.clone(),
        id: id.clone(),
    }));
    let tools = IssueTools::new(issues.clone(), comms.clone());
    tools.register();
    let super_desk = SuperDesk::new(issues.clone(), comms.clone(), Arc::new(|| 1.0));
    super_desk.attach(&core);
    super_desk.register(&comms);
    let receipt = comms.comms_call(&core, Some(issues.clone()), "s", &json!("delegate_task"), &json!({
        "to_agent_id":"a", "kind":"implementation", "task":"Build it", "acceptance_criteria":"Tests pass", "issue":"WEB-1"
    })).await.unwrap();
    assert!(
        receipt["text"]
            .as_str()
            .unwrap()
            .contains("Issue: WEB-1 Gone soon"),
        "{receipt}"
    );
    assert_eq!(
        issues.store.issue(&id).unwrap_err().status,
        404,
        "the interleaving really removed it"
    );
    assert!(
        core.store
            .lock()
            .await
            .messages()
            .iter()
            .any(|m| m["id"] == receipt["id"]),
        "the sent handoff remains durable"
    );
}
