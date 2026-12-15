//! ACH-383's refs tools: zod's issues for the two inputs (the comms golden replays the rest).

use super::*;

fn issues(f: impl FnOnce(&mut Vec<String>)) -> Vec<String> { let mut out = Vec::new(); f(&mut out); out }

#[test]
fn the_inputs_are_refused_with_zods_own_issues() {
    let t = |v: Value, min, max| issues(|o| { text("title", Some(&v), false, min, max, o); });
    assert_eq!(t(json!("   "), 1, 120), ["title: Too small: expected string to have >=1 characters"]);
    assert_eq!(t(json!("x".repeat(121)), 1, 120), ["title: Too big: expected string to have <=120 characters"]);
    assert!(t(json!("😀".repeat(61)), 1, 120).is_empty(), "code points, not UTF-16 units");
    assert_eq!(t(json!([]), 1, 120), ["title: Invalid input: expected string, received array", "title: Too small: expected array to have >=1 items"]);
    assert_eq!(t(json!(null), 1, 120), ["title: Invalid input: expected string, received null"]);
    assert_eq!(issues(|o| { text("body", None, false, 1, 4000, o); }), ["body: Invalid input: expected string, received undefined"]);
    let l = |v: Value| issues(|o| { links(Some(&v), o); });
    assert_eq!(l(json!(["", "y".repeat(301), 3])), ["links.0: Too small: expected string to have >=1 characters", "links.1: Too big: expected string to have <=300 characters", "links.2: Invalid input: expected string, received number"]);
    assert_eq!(l(json!([5, "a", "a", "a", "a", "a", "a", "a", "a", "a", "a"])), ["links: Too big: expected array to have <=10 items"], "an array too long: its items unchecked");
    assert_eq!(l(json!("x".repeat(11))), ["links: Invalid input: expected array, received string", "links: Too big: expected string to have <=10 characters"]);
    assert_eq!(l(json!({})), ["links: Invalid input: expected array, received object"]);
    let mut out = Vec::new();
    assert_eq!(links(Some(&json!([" a ", "b"])), &mut out), Some(vec!["a".to_string(), "b".to_string()]));
}

// ---- many agents at once, through the dispatch (ACH-309's stress test, at the tool level) ----------

use super::super::comms::{Comms, CommsTokens, TurnHost};
use podcode_core::refs::writer::RefsWriter;
use std::collections::HashSet;

struct AllBusy;
impl TurnHost for AllBusy { fn busy(&self, _agent: &str) -> bool { true } }
struct ByToken;
impl CommsTokens for ByToken { fn agent_for(&self, token: &str) -> Option<(String, bool)> { token.strip_prefix("t-").map(|id| (id.to_string(), false)) } }

/// Eight agents on one project at once: notes, decisions that replace their own last one, and
/// lessons with replies and reports, whose notes hold their id while the message takes the Store.
/// Every id is given once, every lesson is written under the id its message named, and nothing
/// deadlocks.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_tools_never_give_an_id_twice() {
    const AGENTS: usize = 8;
    const ROUNDS: usize = 8;
    let dir = tempfile::tempdir().unwrap();
    let agent = |id: String| json!({ "id": id, "name": format!("Agent {id}"), "role": "dev", "engine": "claude", "projectIds": ["p1"], "status": "working", "autonomy": "full", "instructions": "" });
    let mut agents: Vec<Value> = (0..AGENTS).map(|i| agent(format!("d{i}"))).collect();
    agents.push(json!({ "id": "ld", "name": "Lead", "role": "lead", "engine": "claude", "projectIds": null, "status": "working", "autonomy": "full", "instructions": "" }));
    let state = json!({ "agents": agents, "projects": [{ "id": "p1", "name": "App", "path": "/nowhere/app", "code": "PRJ", "leadId": "ld" }], "settings": { "messageLimit": 0 }, "messages": [], "conversations": [] });
    std::fs::write(dir.path().join("state.json"), state.to_string()).unwrap();
    let core = Runtime::boot(dir.path(), vec![]).unwrap();
    core.presentation.set_refs_writer(RefsWriter::new(dir.path().join("projects")));
    let comms = Arc::new(Comms::default());
    comms.set_tokens(Arc::new(ByToken));
    comms.set_turn_host(Arc::new(AllBusy));
    let call = |comms: Arc<Comms>, core: Arc<Runtime>, who: String, tool: &'static str, args: Value| async move {
        comms.comms_call(&core, None, &format!("t-{who}"), &json!(tool), &args).await
    };
    // Each agent gets a message to answer and a delegation per round that reports.
    let mut asks = Vec::new();
    for i in 0..AGENTS {
        let to = format!("d{i}");
        let message = call(comms.clone(), core.clone(), "ld".into(), "send_message", json!({ "to_agent_id": to, "text": format!("Question for {to}"), "expects_reply": true })).await.unwrap();
        let mut tasks = Vec::new();
        for round in 0..ROUNDS / 4 {
            let d = call(comms.clone(), core.clone(), "ld".into(), "delegate_task", json!({ "to_agent_id": to, "kind": "implementation", "task": format!("Task {round} for {to}"), "acceptance_criteria": "Done" })).await.unwrap();
            tasks.push(d["id"].as_str().unwrap().to_string());
        }
        asks.push((message["id"].as_str().unwrap().to_string(), tasks));
    }
    let run = async {
        let tasks: Vec<_> = asks.into_iter().enumerate().map(|(i, (message, delegations))| {
            let (comms, core) = (comms.clone(), core.clone());
            tokio::spawn(async move {
                let who = format!("d{i}");
                let mut ids: Vec<(String, String)> = Vec::new();
                let mut last_decision: Option<String> = None;
                let mut delegations = delegations.into_iter();
                for round in 0..ROUNDS {
                    let title = format!("{who} round {round}");
                    match round % 4 {
                        0 => {
                            let out = call(comms.clone(), core.clone(), who.clone(), "note_add", json!({ "title": title, "body": "b" })).await.unwrap();
                            ids.push((out["added"]["id"].as_str().unwrap().into(), title));
                        }
                        1 => {
                            let mut args = json!({ "title": title, "decision": "d", "why": "w", "decided_by": "You" });
                            if let Some(last) = &last_decision { args["replaces"] = json!(last); }
                            let out = call(comms.clone(), core.clone(), who.clone(), "decision_add", args).await.unwrap();
                            let id = out["added"]["id"].as_str().unwrap().to_string();
                            last_decision = Some(id.clone());
                            ids.push((id, title));
                        }
                        2 => {
                            let out = call(comms.clone(), core.clone(), who.clone(), "reply", json!({ "message_id": message, "text": format!("Answer {round}"), "lesson": title })).await.unwrap();
                            let id = out["lesson"].as_str().unwrap().to_string();
                            assert!(out["text"].as_str().unwrap().contains(&format!("Lesson saved as {id} ")), "the reply names the lesson's id");
                            ids.push((id, format!("Lesson: {title}")));
                        }
                        _ => {
                            let request = delegations.next().unwrap();
                            let out = call(comms.clone(), core.clone(), who.clone(), "report_result", json!({ "message_id": request, "outcome": "done", "summary": "s", "evidence": "e", "lesson": title })).await.unwrap();
                            assert!(out.get("lessonError").is_none(), "{out}");
                            ids.push((out["report"]["lesson"]["id"].as_str().unwrap().into(), format!("Lesson: {title}")));
                        }
                    }
                }
                ids
            })
        }).collect();
        let mut all = Vec::new();
        for t in tasks { all.extend(t.await.unwrap()); }
        all
    };
    let all = tokio::time::timeout(std::time::Duration::from_secs(60), run).await.expect("no deadlock");
    let unique: HashSet<&String> = all.iter().map(|(id, _)| id).collect();
    assert_eq!(unique.len(), all.len(), "every id given once");
    let writer = core.presentation.refs_writer().unwrap();
    let written: Vec<_> = writer.files().entries("PRJ", 'N').into_iter().chain(writer.files().entries("PRJ", 'D')).collect();
    assert_eq!(written.len(), AGENTS * ROUNDS, "every entry written");
    for (id, title) in &all {
        assert!(written.iter().any(|e| &e.id == id && &e.title == title), "{id} is written as {title}");
    }
}

// Former refsGuidance.test.ts coverage through the real native comms and refs services (ACH-N370).
#[tokio::test]
async fn local_mail_suggests_only_relevant_decisions_in_force() {
    let dir = tempfile::tempdir().unwrap();
    let state = json!({
        "projects": [{"id":"p1","code":"ACW","name":"App","path":"/nowhere/app","leadId":"ld"}],
        "agents": [
            {"id":"ld","name":"Lead","role":"lead","engine":"claude","projectIds":null,"status":"working"},
            {"id":"ada","name":"Ada","role":"dev","engine":"claude","projectIds":["p1"],"status":"working"},
            {"id":"nova","name":"Nova","role":"dev","engine":"claude","projectIds":null,"status":"working"}
        ],
        "settings": {"messageLimit":0}, "messages":[], "conversations":[]
    });
    std::fs::write(dir.path().join("state.json"), state.to_string()).unwrap();
    let core = Runtime::boot(dir.path(), vec![]).unwrap();
    let writer = RefsWriter::new(dir.path().join("projects"));
    core.presentation.set_refs_writer(writer.clone());
    let comms = Comms::default();
    comms.set_tokens(Arc::new(ByToken));
    comms.set_turn_host(Arc::new(AllBusy));
    for (code, title) in [("ACW", "Sidebar agent rows are one line"), ("ALL", "Every dev task goes through a reviewer"), ("OTHER", "Sidebar rows on another project")] {
        writer.add_decision(code, &DecisionInput {
            title: Some(json!(title)), decision: Some(json!("Follow this decision.")), why: Some(json!("Consistency.")),
            decided_by: Some(json!("You")), added_by: "Lead".into(), ..Default::default()
        }).await.unwrap();
    }
    let call = |tool: &'static str, args: Value| {
        let (comms, core) = (&comms, &core);
        async move {
            let result = comms.comms_call(core, None, "t-ld", &json!(tool), &args).await.unwrap();
            result["text"].as_str().unwrap().to_owned()
        }
    };
    let task = call("delegate_task", json!({"to_agent_id":"ada","kind":"implementation","task":"Show a status dot in the sidebar agent rows.","acceptance_criteria":"Goes through a reviewer first."})).await;
    assert!(task.ends_with("\n\nDecisions in force that may apply (check with ref_get): ALL-D1 Every dev task goes through a reviewer; ACW-D1 Sidebar agent rows are one line."), "{task}");
    let plain = call("delegate_task", json!({"to_agent_id":"ada","kind":"review","task":"Check the build script.","acceptance_criteria":"Findings."})).await;
    assert!(!plain.contains("Decisions in force"));
    let sent = call("send_message", json!({"to_agent_id":"nova","text":"Can you look at the sidebar agent rows?"})).await;
    assert!(sent.contains("ACW-D1 Sidebar agent rows are one line; OTHER-D1 Sidebar rows on another project."), "{sent}");
    let long = call("send_message", json!({"to_agent_id":"nova","text":format!("sidebar agent rows {}", "x".repeat(9970))})).await;
    assert!(!long.contains("Decisions in force"));
}
