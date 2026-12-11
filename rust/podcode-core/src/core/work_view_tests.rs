//! The core's Work view (ACH-457): what it reads from the Store as TypeScript's coreContext gave it,
//! the query as Express reads it, and the error row of a build that throws.

use super::*;

#[test]
fn the_query_is_read_as_expresss_query_helper_reads_it() {
    assert_eq!(query(Some("project=abc&fresh=1"), "project"), "abc");
    assert_eq!(query(Some("project=abc&fresh=1"), "fresh"), "1");
    assert_eq!(query(Some("project=a%20b+c"), "project"), "a b c");
    assert_eq!(query(None, "project"), "");
    assert_eq!(query(Some("fresh"), "fresh"), "", "a bare key is ''");
    assert_eq!(query(Some("project=a&project=b"), "project"), "", "repeated: an array, so ''");
    assert_eq!(query(Some("projects=a"), "project"), "");
}

#[test]
fn the_live_context_is_core_contexts_from_the_store() {
    let agents = vec![
        json!({ "id": "a1", "name": "Ada", "role": "dev", "status": "working", "worktree": { "path": "/w/ada" }, "workingIn": { "root": "/w/ada", "projectId": "p" } }),
        json!({ "id": "r1", "name": "Rhea", "role": "reviewer", "status": "idle", "worktree": null }),
        json!({ "id": "x", "name": "NoRole" }),
    ];
    let messages = vec![
        json!({ "id": "m1", "fromAgentId": "s", "toAgentId": "a1", "fromName": "Super", "toName": "Ada", "text": "Do it", "conversationId": "c1",
                "delegation": { "task": "Fix feat/x (ACH-D7, ACH-N9)\n\nDecisions in force that may apply: ACH-D8", "context": "", "acceptanceCriteria": "tests pass" } }),
        json!({ "id": "m2", "fromAgentId": "r1", "toAgentId": "s", "fromName": "Rhea", "toName": "Super", "text": "", "replyTo": "m1", "report": { "outcome": "passed", "summary": "ok" } }),
    ];
    let known = |id: &str| id != "ACH-N9";
    let live = live_from(&agents, &messages, Path::new("/data"), &known);
    assert_eq!(live.agents.len(), 3);
    assert_eq!(live.agents[0].worktree.as_ref().map(|w| w.path.as_str()), Some("/w/ada"));
    assert_eq!(live.agents[0].working_in.as_ref().map(|w| w.root.as_str()), Some("/w/ada"));
    assert!(live.agents[1].worktree.is_none(), "a null worktree is none");
    assert_eq!((live.agents[2].role.as_str(), live.agents[2].status.as_str()), ("", ""));
    let m1 = &live.messages[0];
    assert_eq!(m1.text, "Do it\nFix feat/x (ACH-D7, ACH-N9)\n\nDecisions in force that may apply: ACH-D8\ntests pass", "the empty context is left out");
    assert!(m1.delegation && !m1.report);
    assert_eq!(m1.refs, vec!["ACH-D7".to_string()], "the task's own ids that are known; not the appended decisions");
    let m2 = &live.messages[1];
    assert_eq!((m2.text.as_str(), m2.report, m2.outcome.as_deref(), m2.reply_to.as_deref()), ("ok", true, Some("passed"), Some("m1")));
    assert_eq!(live.agents_dir, "/data/agents");
    assert_eq!(live.data_dir.as_deref(), Some("/data"));
}

#[test]
fn a_folder_is_its_agents_by_worktree_or_home() {
    let dir = tempfile::tempdir().unwrap();
    let agents_dir = dir.path().join("agents");
    std::fs::create_dir_all(agents_dir.join("a2/workspace")).unwrap();
    std::fs::create_dir_all(dir.path().join("wt")).unwrap();
    let agents = vec![
        json!({ "id": "a1", "name": "Ada", "worktree": { "path": dir.path().join("wt").to_string_lossy() } }),
        json!({ "id": "a2", "name": "Bo" }),
    ];
    assert_eq!(owner_of(&dir.path().join("wt"), &agents, &agents_dir).as_deref(), Some("a1"));
    assert_eq!(owner_of(&agents_dir.join("a2/workspace"), &agents, &agents_dir).as_deref(), Some("a2"));
    assert_eq!(owner_of(&agents_dir.join("gone"), &agents, &agents_dir), None, "a home of no agent");
    assert_eq!(owner_of(dir.path(), &agents, &agents_dir), None);
}

#[test]
fn a_build_that_throws_is_the_empty_row_with_its_message() {
    let project = Project { id: "p".into(), name: json!("App"), code: Some("APP".into()), path: "/x".into() };
    let row = error_row(&project, &"é".repeat(400));
    assert_eq!(row["error"].as_str().unwrap().chars().count(), 300, "cut at 300 UTF-16 units");
    assert_eq!(row["defaultBranch"], Value::Null);
    assert_eq!(row["code"], json!("APP"));
    let keys: Vec<&String> = row.as_object().unwrap().keys().collect();
    assert_eq!(keys.last().map(|k| k.as_str()), Some("error"), "`{{ ...empty, error }}`: last");
}
