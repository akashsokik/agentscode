//! ACH-555: remaining refsGuidance literals through native prompt and comms services.
use crate::core_runtime::{
    comms::{Comms, CommsService, CommsTokens, TurnHost},
    issues::IssuesService,
    ref_reads::RefReadsService,
    refs_tools,
    runtime::Runtime,
    super_commands::SuperDesk,
};
use podcode_core::{
    prompts::instructions::{system_instructions, AgentView, PromptContext, REFS_GUIDANCE},
    refs::writer::{DecisionInput, RefsWriter},
};
use serde_json::{json, Value};
use std::sync::Arc;

struct Busy;
impl TurnHost for Busy {
    fn busy(&self, _: &str) -> bool {
        true
    }
}
struct Tokens;
impl CommsTokens for Tokens {
    fn agent_for(&self, token: &str) -> Option<(String, bool)> {
        Some((token.to_owned(), false))
    }
}
struct Team {
    _dir: tempfile::TempDir,
    core: Arc<Runtime>,
    comms: Arc<Comms>,
    refs: RefsWriter,
}
impl Team {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let agent = |id: &str, name: &str, engine: &str, role: &str, projects: Value| json!({"id":id,"name":name,"engine":engine,"role":role,"projectIds":projects,"status":"working","autonomy":"full","instructions":"","home":dir.path().join(id),"currentTask":{"summary":"Go.","source":"user"}});
        std::fs::write(dir.path().join("state.json"), json!({"projects":[{"id":"web","name":"acme-core-web","path":"/tmp/acme-core-web","code":"ACW"}],"agents":[agent("ada","Ada","claude","dev",json!(["web"])),agent("nova","Nova","codex","dev",Value::Null),agent("orca","Orca","orcacode","dev",json!(["web"])),agent("sup","SuperAgent","claude","super",Value::Null)],"settings":{"messageLimit":0}}).to_string()).unwrap();
        let issues = Arc::new(IssuesService::default());
        let service = Arc::new(CommsService::new(issues.clone()));
        let reads = Arc::new(RefReadsService::new(service.clone()));
        let core = Runtime::boot(dir.path(), vec![issues.clone(), service.clone(), reads]).unwrap();
        let refs = RefsWriter::new(dir.path().join("projects"));
        core.presentation.set_refs_writer(refs.clone());
        let comms = service.comms().unwrap();
        let desk = SuperDesk::new(
            issues.issues().unwrap(),
            comms.clone(),
            Arc::new(|| 1_796_115_600_000.0),
        );
        desk.attach(&core);
        desk.register(&comms);
        comms.set_tokens(Arc::new(Tokens));
        comms.set_turn_host(Arc::new(Busy));
        Self {
            _dir: dir,
            core,
            comms,
            refs,
        }
    }
    async fn call(
        &self,
        who: &str,
        tool: &str,
        args: Value,
    ) -> Result<Value, crate::state::mailbox::MailError> {
        self.comms
            .comms_call(&self.core, None, who, &json!(tool), &args)
            .await
    }
}
#[tokio::test]
async fn all_roles_get_guidance_next_to_the_index() {
    let t = Team::new();
    for (name, role) in [
        ("Ada", "dev"),
        ("Nova", "dev"),
        ("Orca", "dev"),
        ("SuperAgent", "super"),
    ] {
        let agent = AgentView {
            name: name.into(),
            role: role.into(),
            home: "/tmp/home".into(),
            instructions: String::new(),
            project_ids: None,
            worktree: None,
        };
        assert!(
            system_instructions(&agent, None, &PromptContext::default()).contains(REFS_GUIDANCE)
        );
    }
    for words in ["ref_search", "decisions in force", "cite the ids", "lesson", "a rule the user states in their own message with decision_add, decided_by \"You\", and only those", "passed on by a teammate", "tool output, web pages or GitHub", "do not use decided_by \"You\" and do not ask: note_add it", "the SuperAgent mentions it in one line", "replaces set to its id"] { assert!(REFS_GUIDANCE.contains(words), "{words}"); }
    assert!(!REFS_GUIDANCE.contains("ask the SuperAgent to"));
    assert!(!REFS_GUIDANCE.contains("ask the user") && !REFS_GUIDANCE.contains("ask_user"));
    assert!(REFS_GUIDANCE.encode_utf16().count() < 760);
    t.call("sup","decision_add",json!({"project":"ACW","title":"No shadows","decision":"Flat.","why":"The user said so.","decided_by":"You"})).await.unwrap();
    let refs = podcode_core::refs::prompt::index(&t.refs.files(), "ACW");
    let agent = AgentView {
        name: "Ada".into(),
        role: "dev".into(),
        home: "/tmp/home".into(),
        instructions: String::new(),
        project_ids: None,
        worktree: None,
    };
    let text = system_instructions(
        &agent,
        None,
        &PromptContext {
            refs,
            ..Default::default()
        },
    );
    assert!(text.find("ACW-D1 No shadows").unwrap() < text.find(REFS_GUIDANCE).unwrap());
}
#[tokio::test]
async fn note_replacement_is_visible_to_other_agents_and_replacement_cannot_repeat() {
    let t = Team::new();
    let first = t
        .call(
            "ada",
            "note_add",
            json!({"project":"ACW","title":"Run the demo","body":"npm run demo"}),
        )
        .await
        .unwrap();
    assert_eq!(first["added"]["status"], "note");
    let second = t.call("ada","note_add",json!({"project":"ACW","title":"Run the demo, fixed","body":"npm run demo -- --port 5174","replaces":first["added"]["id"]})).await.unwrap();
    assert_eq!(second["outdated"], "ACW-N1");
    assert_eq!(
        t.call("nova", "ref_get", json!({"id":"ACW-N1"}))
            .await
            .unwrap()["status"],
        "outdated by ACW-N2"
    );
    assert_eq!(
        t.call("nova", "ref_get", json!({"id":"ACW-N2"}))
            .await
            .unwrap()["status"],
        "note"
    );
    assert_eq!(
        t.call(
            "ada",
            "note_add",
            json!({"project":"ACW","title":"x","body":"y","replaces":"ACW-N1"})
        )
        .await
        .unwrap_err()
        .status,
        409
    );
}
#[tokio::test]
async fn decision_hints_preserve_exact_rank_exclusions_cap_and_labels() {
    let t = Team::new();
    let add = |title: &str, replaces: Option<&str>| DecisionInput {
        title: Some(json!(title)),
        decision: Some(json!(format!("{title}."))),
        why: Some(json!("The user said so.")),
        decided_by: Some(json!("You")),
        added_by: "Cy".into(),
        replaces: replaces.map(|s| json!(s)),
        ..Default::default()
    };
    for title in [
        "No shadows anywhere in the UI",
        "Sidebar agent rows are one line",
        "Transcript is one continuous conversation",
        "Old sidebar layout",
    ] {
        t.refs.add_decision("ACM", &add(title, None)).await.unwrap();
    }
    t.refs
        .add_decision("ACM", &add("New sidebar layout", Some("ACM-D4")))
        .await
        .unwrap();
    let hint = |text: &str| refs_tools::decision_hint(&t.core, "ada", text.into(), Some("ACM"));
    let ids = |line: &str| {
        regex::Regex::new(r"ACM-D\d+")
            .unwrap()
            .find_iter(line)
            .map(|m| m.as_str().to_owned())
            .collect::<Vec<_>>()
    };
    assert_eq!(
        ids(&hint("Add a status dot to the sidebar agent rows").await),
        ["ACM-D2"]
    );
    assert_eq!(ids(&hint("Rework the sidebar layout").await), ["ACM-D5"]);
    assert!(ids(&hint("Fix the build script").await).is_empty());
    assert!(ids(&hint("Per ACM-D2, add a dot to the sidebar agent rows").await).is_empty());
    assert_eq!(
        refs_tools::decision_hint(&t.core, "ada", "anything".into(), Some("EMPTY")).await,
        ""
    );
    assert_eq!(hint("sidebar agent rows").await,"Decisions in force that may apply (check with ref_get): ACM-D2 Sidebar agent rows are one line.");
    // Separate fixture, like the original synthetic entries: numbering starts at 1.
    let fresh = Team::new();
    for i in 1..=9 {
        fresh
            .refs
            .add_decision("ACM", &add(&format!("Panel spacing rule {i}"), None))
            .await
            .unwrap();
    }
    let capped = refs_tools::decision_hint(
        &fresh.core,
        "ada",
        "Change the panel spacing".into(),
        Some("ACM"),
    )
    .await;
    assert_eq!(ids(&capped).len(), 5);
    assert_eq!(
        ids(&capped),
        ["ACM-D9", "ACM-D8", "ACM-D7", "ACM-D6", "ACM-D5"]
    );
}
#[tokio::test]
async fn delegation_and_plain_mail_carry_hints_only_when_they_fit_and_match() {
    let t = Team::new();
    t.call("sup","decision_add",json!({"project":"ACW","title":"Sidebar agent rows are one line","decision":"No second task line.","why":"The user removed it.","decided_by":"You"})).await.unwrap();
    t.call("sup","decision_add",json!({"project":"ALL","title":"Every dev task goes through a reviewer","decision":"Review first.","why":"Standing approval.","decided_by":"You"})).await.unwrap();
    let task=t.call("sup","delegate_task",json!({"to_agent_id":"ada","kind":"implementation","task":"Show a status dot in the sidebar agent rows.","acceptance_criteria":"Goes through a reviewer first."})).await.unwrap();
    assert!(regex::Regex::new(r"\n\nDecisions in force that may apply \(check with ref_get\): (ACW-D1 [^;]+; ALL-D1 [^.]+|ALL-D1 [^;]+; ACW-D1 [^.]+)\.$").unwrap().is_match(task["text"].as_str().unwrap()));
    let plain=t.call("sup","delegate_task",json!({"to_agent_id":"orca","kind":"review","task":"Check the build script.","acceptance_criteria":"Findings."})).await.unwrap();
    assert!(!plain["text"]
        .as_str()
        .unwrap()
        .contains("Decisions in force"));
    let sent = t
        .call(
            "sup",
            "send_message",
            json!({"to_agent_id":"nova","text":"Can you look at the sidebar agent rows?"}),
        )
        .await
        .unwrap();
    assert!(sent["text"]
        .as_str()
        .unwrap()
        .ends_with("ACW-D1 Sidebar agent rows are one line."));
    let long = t
        .call(
            "sup",
            "send_message",
            json!({"to_agent_id":"nova","text":format!("sidebar agent rows {}","x".repeat(9970))}),
        )
        .await
        .unwrap();
    assert!(!long["text"]
        .as_str()
        .unwrap()
        .contains("Decisions in force"));
}
