//! ACH-555: the original issue-store lifecycle, malformed-data and Git-ref vectors.
use podcode_core::superstore::{Actor, NewIssue, Patch, SuperStore, SystemEnv};
use serde_json::{json, Value};
use std::sync::Arc;
fn store(dir: &std::path::Path) -> SuperStore {
    SuperStore::new(dir, Arc::new(|_: &str| None), Arc::new(SystemEnv))
}
fn patch(value: Value) -> Patch {
    Patch::from_json(value.as_object().unwrap())
}
fn add(s: &SuperStore, text: &str, project: Option<&str>, user: bool, now: f64) -> Value {
    Value::Object(
        s.add_issue(
            &NewIssue {
                text: json!(text),
                project_id: project.map(String::from),
                by_user: user,
                ..Default::default()
            },
            now,
        )
        .unwrap(),
    )
}
fn id(v: &Value) -> &str {
    v["id"].as_str().unwrap()
}

#[test]
fn issue_store_add_update_reopen_reorder_restore_and_atomic_persistence() {
    let dir = tempfile::tempdir().unwrap();
    let s = store(dir.path());
    let a = add(&s, "  Ship dark mode ", Some("web"), true, 1.0);
    let b = add(&s, "Write release notes", None, false, 2.0);
    let c = add(&s, "Fix the flaky test", None, true, 3.0);
    assert_eq!(a["text"], "Ship dark mode");
    assert_eq!(
        s.issues()
            .unwrap()
            .iter()
            .map(|g| json!([g["text"], g["order"], g["status"]]))
            .collect::<Vec<_>>(),
        vec![
            json!(["Ship dark mode", 0, "todo"]),
            json!(["Write release notes", 1, "todo"]),
            json!(["Fix the flaky test", 2, "todo"])
        ]
    );
    for (text, status) in [("Ship dark mode", 409), ("   ", 400)] {
        assert_eq!(
            s.add_issue(
                &NewIssue {
                    text: json!(text),
                    by_user: true,
                    ..Default::default()
                },
                4.0
            )
            .unwrap_err()
            .status,
            status
        );
    }
    let started=s.update_issue(id(&a),&patch(json!({"status":"in_progress","agentId":"ada","delegationId":"m1","notes":"Ada is on it"})),5.0,&Actor::Super).unwrap();
    assert_eq!(started["agentId"], "ada");
    assert_eq!(started["delegationId"], "m1");
    let finished = s
        .update_issue(id(&a), &patch(json!({"status":"done"})), 6.0, &Actor::Super)
        .unwrap();
    assert!(finished["doneAt"].as_f64().unwrap() > 0.0);
    let reopened = s
        .update_issue(
            id(&a),
            &patch(json!({"status":"queued","agentId":""})),
            7.0,
            &Actor::Super,
        )
        .unwrap();
    assert!(!reopened.contains_key("doneAt"));
    assert_eq!(s.issue(id(&a)).unwrap()["status"], "todo");
    assert!(!s.issue(id(&a)).unwrap().contains_key("agentId"));
    assert_eq!(
        s.update_issue(
            id(&a),
            &patch(json!({"status":"later"})),
            8.0,
            &Actor::Super
        )
        .unwrap_err()
        .status,
        400
    );
    let texts = || {
        s.issues()
            .unwrap()
            .iter()
            .map(|g| g["text"].clone())
            .collect::<Vec<_>>()
    };
    assert_eq!(
        texts(),
        vec![
            json!("Write release notes"),
            json!("Fix the flaky test"),
            json!("Ship dark mode")
        ]
    );
    s.move_issue(id(&c), 0.0).unwrap();
    assert_eq!(
        texts(),
        vec![
            json!("Fix the flaky test"),
            json!("Write release notes"),
            json!("Ship dark mode")
        ]
    );
    let before = Value::Object(s.issue(id(&b)).unwrap());
    s.update_issue(
        id(&b),
        &patch(json!({"text":"Write the release notes"})),
        9.0,
        &Actor::Super,
    )
    .unwrap();
    s.restore_issue(id(&b), Some(&before), false).unwrap();
    assert_eq!(s.issue(id(&b)).unwrap()["text"], "Write release notes");
    s.restore_issue(id(&b), None, false).unwrap();
    assert!(s.issues().unwrap().iter().all(|g| g["id"] != b["id"]));
    assert_eq!(
        s.restore_issue(id(&b), Some(&before), false)
            .unwrap_err()
            .status,
        409
    );
    let saved: Value =
        serde_json::from_slice(&std::fs::read(dir.path().join("super.json")).unwrap()).unwrap();
    assert_eq!(saved["issues"].as_array().unwrap().len(), 2);
    assert!(!dir.path().join("super.json.tmp").exists());
    // issueSections' shared rendering assertion remains in TypeScript against these same open orders.
    assert_eq!(
        s.issues()
            .unwrap()
            .iter()
            .map(|g| g["order"].clone())
            .collect::<Vec<_>>(),
        vec![json!(0), json!(1)]
    );
}

#[test]
fn malformed_legacy_issues_are_discarded_on_read() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("super.json"),json!({"asks":[],"log":[],"wakes":[],"issues":[
        {"id":"ok","text":"Fine","projectId":null,"status":"queued","order":0,"createdAt":1,"updatedAt":1,"by":"user"},
        {"id":"bad1","text":42,"projectId":null,"status":"queued","order":1,"createdAt":1,"updatedAt":1,"by":"user"},
        {"id":"bad2","text":"Odd","projectId":null,"status":"someday","order":2,"createdAt":1,"updatedAt":1,"by":"user"},null
    ]}).to_string()).unwrap();
    assert_eq!(
        store(dir.path())
            .issues()
            .unwrap()
            .iter()
            .map(|g| g["id"].clone())
            .collect::<Vec<_>>(),
        vec![json!("ok")]
    );
}

#[test]
fn git_merge_ref_applies_once_and_a_new_merge_closes_again() {
    let dir = tempfile::tempdir().unwrap();
    let s = store(dir.path());
    let issue = add(&s, "Ship the page", None, true, 1.0);
    let closed=s.update_issue(id(&issue),&patch(json!({"status":"done","activityText":"Merged abc123 from feat/ACH-1-ship.","activityRef":"abc123"})),2.0,&Actor::Git).unwrap();
    let entry = closed["activity"].as_array().unwrap().last().unwrap();
    assert_eq!(
        json!([
            entry["kind"],
            entry["to"],
            entry["ref"],
            entry["text"],
            entry["by"]
        ]),
        json!(["status","done","abc123","Merged abc123 from feat/ACH-1-ship.",{"kind":"git"}])
    );
    s.update_issue(
        id(&issue),
        &patch(json!({"status":"todo"})),
        3.0,
        &Actor::User,
    )
    .unwrap();
    let again = s
        .update_issue(
            id(&issue),
            &patch(json!({"status":"done","activityRef":"abc123"})),
            4.0,
            &Actor::Git,
        )
        .unwrap();
    assert_eq!(again["status"], "todo");
    assert_eq!(
        again["activity"].as_array().unwrap().len(),
        closed["activity"].as_array().unwrap().len() + 1
    );
    assert_eq!(
        s.update_issue(
            id(&issue),
            &patch(json!({"status":"done","activityRef":"def456"})),
            5.0,
            &Actor::Git
        )
        .unwrap()["status"],
        "done"
    );
}

#[test]
fn bare_git_ref_and_invalid_comment_do_not_write_a_revision() {
    let dir = tempfile::tempdir().unwrap();
    let s = store(dir.path());
    let issue = add(&s, "X", None, true, 1.0);
    let before = s.issue(id(&issue)).unwrap();
    assert_eq!(
        s.update_issue(
            id(&issue),
            &patch(json!({"activityRef":"abc"})),
            6.0,
            &Actor::Git
        )
        .unwrap(),
        before
    );
    assert_eq!(
        s.issue(id(&issue)).unwrap()["updatedAt"],
        before["updatedAt"]
    );
    assert_eq!(
        s.update_issue(
            id(&issue),
            &patch(json!({"comment":{"text":"x"}})),
            7.0,
            &Actor::User
        )
        .unwrap_err()
        .status,
        400
    );
}
