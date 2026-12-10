//! ref_get and ref_search on the core's /api/comms (ACH-429): the reader's answers, TypeScript's refusals.

use super::*;
use serde_json::json;

async fn home() -> (tempfile::TempDir, Arc<Runtime>, Arc<Comms>) {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().join(".podcode");
    std::fs::create_dir_all(data.join("projects/TST")).unwrap();
    std::fs::create_dir_all(data.join("projects/ALL")).unwrap();
    std::fs::write(data.join("projects/ALL/notes.md"), "## ALL-N1 Shared reader\n- author: Bo\n\nFor every project.\n").unwrap();
    std::fs::write(data.join("projects/TST/notes.md"), "## TST-N1 Rust reader\n- author: Vic\n\nBody from Markdown.\n\n## TST-N2 Mail delivery\n- author: Ada\n\nDeliver pending mail once.\n").unwrap();
    let state = json!({ "agents": [], "projects": [{ "id": "p1", "name": "Test", "path": dir.path().join("app").to_string_lossy(), "code": "TST" }], "messages": [], "conversations": [] });
    std::fs::write(data.join("state.json"), state.to_string()).unwrap();
    let core = Runtime::boot(&data, vec![]).unwrap();
    (dir, core, Arc::new(Comms::default()))
}

fn refusal(result: Result<Value, MailError>) -> (u16, String) {
    let e = result.expect_err("a refusal");
    (e.status, e.message)
}

#[tokio::test]
async fn ref_get_reads_an_entry_and_refuses_as_typescript_does() {
    let (_dir, core, _comms) = home().await;
    let entry = ref_get(&core, &json!({ "id": "  tst-n1 " })).await.unwrap();
    assert_eq!((entry["id"].as_str(), entry["title"].as_str(), entry["author"].as_str()), (Some("TST-N1"), Some("Rust reader"), Some("Vic")));
    assert_eq!(refusal(ref_get(&core, &json!({ "id": "TST-N9" })).await), (404, "There is no note or decision TST-N9.".into()));
    // TypeScript checks only the length: a malformed id is simply not there.
    assert_eq!(refusal(ref_get(&core, &json!({ "id": "not-an-id" })).await), (404, "There is no note or decision NOT-AN-ID.".into()));
    for args in [json!({}), json!({ "id": "xx" }), json!({ "id": "x".repeat(21) }), json!({ "id": 7 })] {
        assert_eq!(refusal(ref_get(&core, &args).await), (400, "Give an id such as ACH-D7.".into()), "{args}");
    }
}

#[tokio::test]
async fn ref_search_finds_in_one_project_or_all_and_names_a_missing_project() {
    let (_dir, core, comms) = home().await;
    let ids = |v: Value| v["results"].as_array().unwrap().iter().map(|e| e["id"].as_str().unwrap().to_string()).collect::<Vec<_>>();
    assert_eq!(ids(ref_search(&core, &comms, &json!({ "query": "pending mail" })).await.unwrap()), ["TST-N2"]);
    for project in ["TST", "tst", "Test", "p1"] {
        assert_eq!(ids(ref_search(&core, &comms, &json!({ "query": "reader", "project": project })).await.unwrap()), ["TST-N1"], "{project}");
    }
    // ALL is the notes every project shares, not every project's.
    assert_eq!(ids(ref_search(&core, &comms, &json!({ "query": "reader", "project": "all" })).await.unwrap()), ["ALL-N1"]);
    let (status, message) = refusal(ref_search(&core, &comms, &json!({ "query": "reader", "project": "Nope" })).await);
    assert_eq!(status, 404);
    assert!(message.starts_with("No project \"Nope\"."), "{message}");
    for args in [json!({}), json!({ "query": "  " }), json!({ "query": "x".repeat(201) }), json!({ "query": "a", "project": "" })] {
        assert_eq!(refusal(ref_search(&core, &comms, &args).await), (400, "Give a query of up to 200 characters, and optionally a project code, name or ALL.".into()), "{args}");
    }
}
