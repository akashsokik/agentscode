//! ACH-549: the agent tools and instructions case from tests/projectRefs.test.ts at d4296028.
//! The production lifecycle, comms dispatch and Instructions builder keep the original literals.
use super::super::{
    issues::IssuesService, lifecycle, ref_reads::RefReadsService, refs::RefsService,
};
use super::*;
use std::fs;

// The original harness supplies a working fake runner and its comms token. No provider is used here.
struct ActiveTurns;
impl TurnHost for ActiveTurns {
    fn busy(&self, _: &str) -> bool {
        true
    }
}
struct Tokens;
impl CommsTokens for Tokens {
    fn agent_for(&self, token: &str) -> Option<(String, bool)> {
        token
            .strip_prefix("test-")
            .map(|id| (id.to_string(), false))
    }
}

async fn instructions(core: &Runtime, agent: &Value, prompt: Option<&str>) -> String {
    let store = core.store.lock().await;
    let agent = store.agent(agent["id"].as_str().unwrap()).unwrap();
    let built = Instructions::read(core, &store, agent);
    match prompt {
        Some(text) => built.refreshed(text),
        None => built.whole(),
    }
}

async fn call(
    comms: &Comms,
    core: &Runtime,
    agent: &Value,
    tool: &str,
    args: Value,
) -> Result<Value, crate::state::mailbox::MailError> {
    comms
        .comms_call(
            core,
            None,
            &format!("test-{}", agent["id"].as_str().unwrap()),
            &json!(tool),
            &args,
        )
        .await
}

#[tokio::test]
async fn agents_add_read_search_and_receive_reference_instructions_once() {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().join(".podcode");
    fs::create_dir_all(data.join("projects")).unwrap();
    fs::write(
        data.join("projects/codes.json"),
        json!({"acme-web":"ACM","backend":"BKE"}).to_string(),
    )
    .unwrap();
    let comms_service = Arc::new(CommsService::new(Arc::new(IssuesService::default())));
    let core = Runtime::boot(
        &data,
        vec![
            comms_service.clone(),
            Arc::new(RefsService::default()),
            Arc::new(RefReadsService::new(comms_service.clone())),
        ],
    )
    .unwrap();
    let available = json!({"available":true,"path":"/usr/bin/false","version":"99.0.0"});
    core.presentation.set_engines_for_test(
        json!({"claude":available,"codex":available,"orcacode":available,"antigravity":available}),
    ).await;
    let comms = comms_service.comms().unwrap();
    comms.set_tokens(Arc::new(Tokens));
    comms.set_turn_host(Arc::new(ActiveTurns));
    let project = |name: &str| {
        let path = dir.path().join(name);
        fs::create_dir_all(&path).unwrap();
        json!({"path":path})
    };
    let web = lifecycle::add_project(&core, &project("acme-web"))
        .await
        .unwrap();
    let other = lifecycle::add_project(&core, &project("backend"))
        .await
        .unwrap();
    assert_eq!(web["code"], "ACM");
    assert_eq!(other["code"], "BKE");
    lifecycle::rename_project(&core, web["id"].as_str().unwrap(), &json!({"name":"Web"}))
        .await
        .unwrap();
    assert_eq!(
        core.store
            .lock()
            .await
            .project(web["id"].as_str().unwrap())
            .unwrap()["code"],
        "ACM",
        "a rename keeps the code"
    );

    let ada = lifecycle::create_agent(
        &core,
        &json!({"name":"Ada","engine":"claude","projectId":web["id"]}),
    )
    .await
    .unwrap();
    let nova = lifecycle::create_agent(
        &core,
        &json!({"name":"Nova","engine":"codex","projectId":null}),
    )
    .await
    .unwrap();
    let boss = lifecycle::create_agent_as(
        &core,
        &json!({"name":"SuperAgent","engine":"claude","projectId":null}),
        true,
    )
    .await
    .unwrap();
    for agent in [&ada, &nova, &boss] {
        instructions(&core, agent, None).await;
    }

    let added = call(
        &comms,
        &core,
        &ada,
        "decision_add",
        json!({
            "project": "acm",
            "title": "No shadows",
            "decision": "No shadows anywhere in the UI.",
            "why": "The user asked.",
            "decided_by": "You"
        }),
    )
    .await
    .unwrap();
    assert_eq!(added["added"]["id"], "ACM-D1");
    let replaced = call(
        &comms,
        &core,
        &ada,
        "decision_add",
        json!({
            "project": "Web",
            "title": "Soft shadows on menus only",
            "decision": "Menus may cast a faint shadow.",
            "why": "The user changed their mind.",
            "decided_by": "You",
            "replaces": "ACM-D1"
        }),
    )
    .await
    .unwrap();
    assert_eq!(replaced["added"]["id"], "ACM-D2");
    assert_eq!(replaced["replaced"], "ACM-D1");
    let noted = call(
        &comms,
        &core,
        &nova,
        "note_add",
        json!({
            "project": "BKE",
            "title": "Build needs Node 24",
            "body": "Older Node fails on import attributes."
        }),
    )
    .await
    .unwrap();
    assert_eq!(
        json!([noted["added"]["id"], noted["added"]["author"]]),
        json!(["BKE-N1", "Nova"])
    );
    call(
        &comms,
        &core,
        &nova,
        "decision_add",
        json!({
            "project": "ALL",
            "title": "Reviewer before the user",
            "decision": "Every dev task goes through a reviewer.",
            "why": "Standing approval.",
            "decided_by": "You"
        }),
    )
    .await
    .unwrap();

    assert_eq!(
        call(&comms, &core, &nova, "ref_get", json!({"id":"acm-d1"}))
            .await
            .unwrap()["status"],
        "replaced by ACM-D2"
    );
    assert_eq!(
        call(&comms, &core, &nova, "ref_get", json!({"id":"ACM-D9"}))
            .await
            .unwrap_err()
            .status,
        404
    );
    let found = call(
        &comms,
        &core,
        &nova,
        "ref_search",
        json!({"query":"shadow","project":"ACM"}),
    )
    .await
    .unwrap();
    assert_eq!(
        found["results"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| r["id"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["ACM-D2", "ACM-D1"]
    );
    let found = call(&comms, &core, &nova, "ref_search", json!({"query":"node"}))
        .await
        .unwrap();
    assert_eq!(
        found["results"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| r["id"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["BKE-N1"]
    );
    assert_eq!(
        call(
            &comms,
            &core,
            &nova,
            "note_add",
            json!({"project":"nowhere","title":"x","body":"y"})
        )
        .await
        .unwrap_err()
        .status,
        404
    );
    assert_eq!(
        call(
            &comms,
            &core,
            &nova,
            "decision_add",
            json!({"project":"ACM","title":"No why","decision":"x","decided_by":"You"})
        )
        .await
        .unwrap_err()
        .status,
        400
    );

    let ada_text = instructions(&core, &ada, None).await;
    assert!(ada_text.contains("Web (ACM):\n- ACM-D2 Soft shadows on menus only (active; decided by You, added by Ada)\n- ACM-D1 No shadows (replaced by ACM-D2; decided by You, added by Ada)"));
    assert!(ada_text.contains("All projects (ALL):\n- ALL-D1 Reviewer before the user (active; decided by You, added by Nova)"));
    assert!(!ada_text.contains("BKE-N1"));
    let nova_text = instructions(&core, &nova, None).await;
    assert!(nova_text.contains("ALL-D1 Reviewer before the user"));
    assert!(nova_text.contains("- Web (ACM): 1 active decision (2 in all), 0 notes"));
    assert!(nova_text.contains("- backend (BKE): 0 active decisions (0 in all), 1 note"));
    assert!(!nova_text.contains("ACM-D2"));
    let boss_text = instructions(&core, &boss, None).await;
    for id in ["ALL-D1", "ACM-D2", "ACM-D1", "BKE-N1"] {
        assert!(boss_text.contains(id), "{id}");
    }

    call(
        &comms,
        &core,
        &boss,
        "note_add",
        json!({"project":"ACM","title":"Shadow audit done","body":"Checked every panel."}),
    )
    .await
    .unwrap();
    assert!(!instructions(&core, &boss, Some("Next."))
        .await
        .contains("Shadow audit done"));
    assert!(instructions(&core, &ada, Some("Next."))
        .await
        .contains("ACM-N1 Shadow audit done (note; added by SuperAgent)"));
    assert!(!instructions(&core, &ada, Some("Again."))
        .await
        .contains("Shadow audit done"));
    assert!(data.join("projects/ACM/decisions.md").exists());
    assert!(data.join("projects/BKE/notes.md").exists());
}
