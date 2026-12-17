//! ACH-555: literal vectors from refsGuidance and routines at d9c3aac4.
//! Local dates use a named zone; these tests never change the process timezone.
use chrono::{TimeZone, Utc};
use podcode_core::refs::{
    parse_lossy, prompt,
    writer::{DecisionInput, NoteInput, RefsWriter},
    Reader,
};
use podcode_core::superstore::{routine_due, SuperStore, SystemEnv};
use serde_json::{json, Value};
use std::{fs, sync::Arc};

fn fresh_super_prompt() -> String {
    use podcode_core::prompts::{
        instructions::{system_instructions, AgentView, ProjectRef, PromptContext},
        leads::autonomy_instructions,
    };
    let agent = AgentView {
        name: "SuperAgent".into(),
        role: "super".into(),
        instructions: podcode_core::agent_rules::SUPER_INSTRUCTIONS.into(),
        home: "/tmp/home".into(),
        project_ids: None,
        worktree: None,
    };
    let context = PromptContext {
        projects: vec![ProjectRef {
            name: "app".into(),
            path: "/tmp/app".into(),
        }],
        autonomy: autonomy_instructions("full", [true; 4], false),
        ..Default::default()
    };
    system_instructions(&agent, None, &context)
}

#[test]
fn fresh_super_prompt_names_every_feature() {
    let text = fresh_super_prompt();
    for feature in [
        "list_issues",
        "delegate_task",
        "take_action",
        "ask_user",
        "create_channel",
        "post_to_channel",
        "decision_add",
        "note_add",
        "ref_search",
        "create_walkthrough",
        "browser_open",
        "app_screenshot",
        "propose_routine",
        "list_routines",
        "run_check",
        "gh_runs",
        "gh_pr",
        "gh_issues",
        "read_transcript",
        "openui-lang",
        "mermaid",
        "remember",
        "scope \"user\"",
        "new session",
        "stop a runaway turn",
    ] {
        assert!(text.contains(feature), "{feature}");
    }
}

#[test]
fn fresh_super_prompt_is_generic_and_within_budget() {
    let whole = fresh_super_prompt()
        .replace("such as ACH-D7", "")
        .replace("ACH-D7, ALL-N2", "");
    for pattern in [
        r"\b(Ada|Bo|Cy|Dee|Eli|Fen|Gus|Hal|Ivy|Rhea)\b",
        r"agent-comms-harness|orca|brain-dump|\b[A-Z]{2,5}-[DN]\d+",
        r"This replaces|rule in your role instructions",
    ] {
        assert!(
            !regex::Regex::new(pattern).unwrap().is_match(&whole),
            "{pattern}"
        );
    }
    assert!(fresh_super_prompt().encode_utf16().count() <= 13_710);
}

#[test]
fn reference_guidance_tells_agents_to_record_teammate_rules_as_notes() {
    assert!(podcode_core::prompts::instructions::REFS_GUIDANCE.contains("do not use decided_by \"You\" and do not ask: note_add it, and the SuperAgent mentions it in one line"));
}

fn note(title: &str, replaces: Option<&str>) -> NoteInput {
    NoteInput {
        title: Some(json!(title)),
        body: Some(json!(format!("{title}, in full."))),
        author: Some(json!("Cy")),
        added_by: "Cy".into(),
        replaces: replaces.map(|s| json!(s)),
        ..Default::default()
    }
}
fn decision(title: &str, replaces: Option<&str>) -> DecisionInput {
    DecisionInput {
        title: Some(json!(title)),
        decision: Some(json!(format!("{title}."))),
        why: Some(json!("The user said so.")),
        decided_by: Some(json!("You")),
        added_by: "Cy".into(),
        replaces: replaces.map(|s| json!(s)),
        ..Default::default()
    }
}

#[tokio::test]
async fn replacing_a_note_preserves_bytes_and_does_not_spend_refused_ids() {
    let dir = tempfile::tempdir().unwrap();
    let refs = RefsWriter::new(dir.path());
    refs.add_note("ACM", &note("Build steps", None))
        .await
        .unwrap();
    refs.add_note("ACM", &note("Where screenshots live", None))
        .await
        .unwrap();
    refs.add_decision("ACM", &decision("No shadows", None))
        .await
        .unwrap();
    let file = dir.path().join("ACM/notes.md");
    let before = fs::read_to_string(&file).unwrap();
    let next = refs
        .add_note("ACM", &note("Build steps, corrected", Some("acm-n1")))
        .await
        .unwrap();
    assert_eq!(next.id, "ACM-N3");
    let reader = Reader::load(dir.path(), &[]).unwrap();
    let old = reader.get("ACM-N1").unwrap();
    assert_eq!(old.status, "outdated by ACM-N3");
    assert_eq!(old.replaced_by.as_deref(), Some("ACM-N3"));
    assert_eq!(old.body, "Build steps, in full.");
    let after = fs::read_to_string(file).unwrap();
    assert!(after
        .replace("- status: outdated by ACM-N3\n", "")
        .starts_with(&before));
    assert_eq!(parse_lossy(&after, "ACM", 'N').len(), 3);
    for (title, replaces, status) in [
        ("Again", "ACM-N1", 409),
        ("X", "ACM-D1", 400),
        ("X", "BKE-N1", 400),
        ("X", "ACM-N99", 404),
    ] {
        assert_eq!(
            refs.add_note("ACM", &note(title, Some(replaces)))
                .await
                .unwrap_err()
                .status,
            status,
            "{replaces}"
        );
    }
    assert_eq!(
        refs.add_decision("ACM", &decision("X", Some("ACM-N2")))
            .await
            .unwrap_err()
            .status,
        400
    );
    assert_eq!(
        refs.add_note("ACM", &note("Next", None)).await.unwrap().id,
        "ACM-N4"
    );
    assert_eq!(prompt::counts(refs.files(), "ACM").2, 3);
}

#[tokio::test]
async fn index_orders_current_then_replaced_refs_with_original_labels() {
    let dir = tempfile::tempdir().unwrap();
    let refs = RefsWriter::new(dir.path());
    refs.add_decision("ACM", &decision("Old rule", None))
        .await
        .unwrap();
    refs.add_note("ACM", &note("Old how-to", None))
        .await
        .unwrap();
    refs.add_decision("ACM", &decision("New rule", Some("ACM-D1")))
        .await
        .unwrap();
    refs.add_note("ACM", &note("New how-to", Some("ACM-N1")))
        .await
        .unwrap();
    refs.add_note("ACM", &note("Another note", None))
        .await
        .unwrap();
    assert_eq!(
        prompt::index(refs.files(), "ACM"),
        [
            "- ACM-D2 New rule (active; decided by You, added by Cy)",
            "- ACM-N3 Another note (note; added by Cy)",
            "- ACM-N2 New how-to (note; added by Cy)",
            "- ACM-D1 Old rule (replaced by ACM-D2; decided by You, added by Cy)",
            "- ACM-N1 Old how-to (outdated by ACM-N2; added by Cy)",
        ]
        .join("\n")
    );
}

#[tokio::test]
async fn notes_tab_counts_and_groups_outdated_notes_as_replaced() {
    let dir = tempfile::tempdir().unwrap();
    let refs = RefsWriter::new(dir.path());
    refs.add_note("ACM", &note("Old how-to", None))
        .await
        .unwrap();
    refs.add_note("ACM", &note("New how-to", Some("ACM-N1")))
        .await
        .unwrap();
    refs.add_decision("ACM", &decision("A rule", None))
        .await
        .unwrap();
    let reader = Reader::load(
        dir.path(),
        &[json!({"id":"p1","name":"acme","path":"/x/acme","code":"ACM"})],
    )
    .unwrap();
    let index = reader.index(&json!({})).unwrap();
    let project = index["projects"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["code"] == "ACM")
        .unwrap();
    assert_eq!(
        project,
        &json!({"code":"ACM","name":"acme","projectId":"p1","decisions":1,"notes":1,"replaced":1})
    );
    let entry = |id| {
        index["entries"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["id"] == id)
            .unwrap()
    };
    assert_eq!(entry("ACM-N1")["state"], "replaced");
    assert_eq!(entry("ACM-N1")["replacedBy"], "ACM-N2");
    assert_eq!(entry("ACM-N2")["state"], "note");
    assert_eq!(entry("ACM-N2")["replaces"], "ACM-N1");
}

#[test]
fn routine_slots_are_once_per_day_or_interval_and_never_run_proposals() {
    let at = |day, hour, min| Utc.with_ymd_and_hms(2026, 11, day, hour, min, 0).unwrap();
    let stamp = |day, hour, min| at(day, hour, min).timestamp_millis() as f64;
    let daily = json!({"id":"r1","name":"CI","projectId":null,"instruction":"Check CI.","schedule":{"kind":"daily","at":"09:00"},"enabled":true,"by":"user","createdAt":stamp(9,8,0)});
    assert_eq!(routine_due(&daily, &at(9, 8, 59)), None);
    assert_eq!(routine_due(&daily, &at(9, 9, 30)), Some(stamp(9, 9, 0)));
    let mut ran = daily.clone();
    ran["lastRunAt"] = json!(stamp(9, 9, 30));
    assert_eq!(routine_due(&ran, &at(9, 23, 0)), None);
    assert_eq!(routine_due(&ran, &at(10, 9, 5)), Some(stamp(10, 9, 0)));
    let mut late = daily.clone();
    late["createdAt"] = json!(stamp(9, 10, 0));
    assert_eq!(routine_due(&late, &at(9, 11, 0)), None);
    let mut every = daily.clone();
    every["schedule"] = json!({"kind":"every","hours":6});
    assert_eq!(routine_due(&every, &at(9, 13, 59)), None);
    assert_eq!(routine_due(&every, &at(9, 14, 0)), Some(stamp(9, 14, 0)));
    assert_eq!(routine_due(&every, &at(12, 3, 0)), Some(stamp(9, 14, 0)));
    let mut paused = every.clone();
    paused["enabled"] = json!(false);
    assert_eq!(routine_due(&paused, &at(12, 3, 0)), None);
    every["proposed"] = json!(true);
    assert_eq!(routine_due(&every, &at(12, 3, 0)), None);
}

#[test]
fn routine_store_checks_names_schedules_and_confirmation() {
    let dir = tempfile::tempdir().unwrap();
    let store = SuperStore::new(dir.path(), Arc::new(|_: &str| None), Arc::new(SystemEnv));
    let mine = store.add_routine(json!({"name":"Morning CI","instruction":"Check  CI.","projectId":null,"schedule":{"kind":"daily","at":"09:00"}}).as_object().unwrap(), true, 1.0).unwrap();
    assert_eq!(mine["enabled"], true);
    assert_eq!(mine["instruction"], "Check CI.");
    let its = store.add_routine(json!({"name":"Weekly tidy","instruction":"Look for stale branches.","projectId":"web","schedule":{"kind":"every","hours":168},"why":"Branches pile up."}).as_object().unwrap(), false, 1.0).unwrap();
    assert_eq!(
        json!([its["enabled"], its["proposed"], its["why"]]),
        json!([false, true, "Branches pile up."])
    );
    let add = |name: Value, schedule: Value| {
        store.add_routine(
            json!({"name":name,"instruction":"x","projectId":null,"schedule":schedule})
                .as_object()
                .unwrap(),
            true,
            1.0,
        )
    };
    assert_eq!(
        add(json!("morning ci"), json!({"kind":"every","hours":1}))
            .unwrap_err()
            .status,
        409
    );
    for schedule in [
        json!({"kind":"daily","at":"25:00"}),
        json!({"kind":"every","hours":0}),
        json!({"kind":"every","hours":1.5}),
        json!({"kind":"weekly"}),
        Value::Null,
    ] {
        assert_eq!(
            add(json!(format!("X{schedule}")), schedule)
                .unwrap_err()
                .status,
            400
        );
    }
    assert_eq!(
        add(json!(42), json!({"kind":"every","hours":1}))
            .unwrap_err()
            .status,
        400
    );
    let id = its["id"].as_str().unwrap();
    assert_eq!(
        store
            .update_routine(id, json!({"enabled":true}).as_object().unwrap())
            .unwrap_err()
            .status,
        409
    );
    assert_eq!(
        store
            .update_routine(id, json!({"confirm":true}).as_object().unwrap())
            .unwrap()["enabled"],
        true
    );
    assert_eq!(
        store
            .update_routine(
                mine["id"].as_str().unwrap(),
                json!({"enabled":false}).as_object().unwrap()
            )
            .unwrap()["enabled"],
        false
    );
    store.remove_routine(mine["id"].as_str().unwrap()).unwrap();
    assert_eq!(
        store
            .routines()
            .unwrap()
            .iter()
            .map(|r| r["name"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["Weekly tidy"]
    );
}
