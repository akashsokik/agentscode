//! The /api/comms dispatch's tests (ACH-342): the TypeScript manager's trace replayed byte for byte,
//! and what this slice refuses before anything is sent.

use super::*;
use crate::core_runtime::comms::{CommsHooks, CommsTokens, TurnHost};
use std::collections::HashMap;

/// The turn loop's part as the TypeScript trace had it: who was in a turn, and whose was the user's.
struct Turns(HashMap<String, (bool, bool)>);
impl TurnHost for Turns {
    fn stop_for_redirect(&self, target: &str) -> bool { self.busy(target) && !self.in_user_turn(target) }
    fn busy(&self, agent: &str) -> bool { self.0.get(agent).is_some_and(|t| t.0) }
    fn in_user_turn(&self, agent: &str) -> bool { self.0.get(agent).is_some_and(|t| t.1) }
    /// manager.ts servesUser: a turn the user gave it (no conversation started by the user here).
    fn user_turn(&self, agent: &str) -> bool { self.in_user_turn(agent) }
}

/// The comms tokens the turn loop minted, by token.
struct Tokens(HashMap<String, String>);
impl CommsTokens for Tokens {
    fn agent_for(&self, token: &str) -> Option<(String, bool)> { self.0.get(token).map(|id| (id.clone(), false)) }
}

/// Mini, the paired Mac of the golden (ACH-375): its agents, and each send the TypeScript made with
/// what Mini answered, served in order, each body checked byte for byte against the trace.
struct Recorded { pairing: crate::core_runtime::comms::Pairing, sends: std::sync::Mutex<std::collections::VecDeque<Value>> }
impl CommsHooks for Recorded {
    fn pairing(&self) -> crate::core_runtime::comms::HookFuture<'_, crate::core_runtime::comms::Pairing> { Box::pin(async { self.pairing.clone() }) }
    fn send_paired<'a>(&'a self, machine: &'a str, body: &'a Value) -> crate::core_runtime::comms::HookFuture<'a, Result<Value, MailError>> {
        let next = self.sends.lock().unwrap().pop_front().expect("a send the TypeScript made");
        assert_eq!(machine, next["machine"].as_str().unwrap(), "the machine");
        assert_eq!(jsjson::to_string(body), jsjson::to_string(&next["body"]), "what went to the machine");
        let answer = match next.get("error") {
            Some(e) => Err(MailError { status: e["status"].as_u64().unwrap() as u16, message: e["message"].as_str().unwrap().into() }),
            None => Ok(next["answer"].clone()),
        };
        Box::pin(async move { answer })
    }
}

/// The folder as it appears inside a JSON string: a Windows path's backslashes are escaped there.
fn json_path(root: &str) -> String {
    let quoted = serde_json::to_string(root).unwrap();
    quoted[1..quoted.len() - 1].to_string()
}

/// JSON text with paths under the run's folder as the Unix oracle wrote them: `<ROOT>`, and on Windows
/// `/` for each separator (an escaped backslash in the JSON text), as ACH-372 does for dreams. On Unix
/// only the folder is replaced.
fn unix_paths(text: &str, root: &str) -> String {
    // A note's date is the real day's: <TODAY>, as the oracle writes it (ACH-383).
    let text = text.replace(&json_path(root), "<ROOT>").replace(&podcode_core::refs::writer::today(), "<TODAY>");
    if cfg!(windows) { text.replace("\\\\", "/") } else { text }
}

/// A home seeded with `files` (relative path to content, `<ROOT>` for the run's folder), its core
/// booted with no services (the test drives the Mailbox itself), and the folder it stands for. The
/// folder is used as given: the core never resolves it, and on Windows a resolved one is `\\?\` form.
fn seeded(files: &Map<String, Value>) -> (tempfile::TempDir, String, Arc<Runtime>) {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_str().unwrap().to_string();
    let data = std::path::Path::new(&root).join(".podcode");
    std::fs::create_dir_all(Path::new(&root).join("app")).unwrap();
    for (rel, text) in files {
        let file = data.join(rel);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, text.as_str().unwrap().replace("<ROOT>", &json_path(&root))).unwrap();
    }
    let core = Runtime::boot(&data, vec![]).unwrap();
    (dir, root, core)
}

use std::path::Path;

/// The files the golden records, as written now, with the run's folder as `<ROOT>`.
fn written(root: &str, like: &Map<String, Value>, also: &[&str]) -> Map<String, Value> {
    let data = Path::new(root).join(".podcode");
    let mut out = Map::new();
    let mut names: Vec<String> = like.keys().cloned().collect();
    for dir in also {
        if let Ok(entries) = std::fs::read_dir(data.join(dir)) {
            for e in entries.flatten() {
                let name = format!("{dir}/{}", e.file_name().to_string_lossy());
                if name.ends_with(".jsonl") && !names.contains(&name) { names.push(name); }
            }
        }
    }
    // ACH-383: the notes and decisions, and each agent's seen keys.
    for (dir, file) in [("projects", None), ("agents", Some(".prompt.json"))] {
        let Ok(entries) = std::fs::read_dir(data.join(dir)) else { continue };
        for e in entries.flatten().filter(|e| e.path().is_dir()) {
            let sub = e.file_name().to_string_lossy().into_owned();
            let files: Vec<String> = match file {
                Some(f) => vec![f.to_string()],
                None => std::fs::read_dir(e.path()).into_iter().flatten().flatten().map(|f| f.file_name().to_string_lossy().into_owned()).filter(|n| n.ends_with(".md")).collect(),
            };
            for f in files {
                let name = format!("{dir}/{sub}/{f}");
                if data.join(&name).is_file() && !names.contains(&name) { names.push(name); }
            }
        }
    }
    names.sort();
    for name in names {
        if let Ok(text) = std::fs::read_to_string(data.join(&name)) { out.insert(name, json!(unix_paths(&text, root))); }
    }
    out
}

#[tokio::test]
async fn the_comms_tools_replay_the_typescript_managers_trace_byte_for_byte() {
    let file = concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fixtures/mail/core-comms-golden.json");
    let golden: Value = serde_json::from_str(&std::fs::read_to_string(file).expect("the core-comms golden (tests/coreCommsGolden.test.ts writes it)")).unwrap();
    let (_dir, root, core) = seeded(golden["start"].as_object().unwrap());
    let now = golden["now"].as_f64().unwrap();
    let mut n = 0;
    let comms = Comms::with_clock(Box::new(move || now), Box::new(move || { n += 1; format!("u{n}") }));
    let tokens = golden["tokens"].as_object().unwrap().iter().map(|(id, t)| (t.as_str().unwrap().to_string(), id.clone())).collect();
    comms.set_tokens(Arc::new(Tokens(tokens)));
    let turns = golden["turns"].as_object().unwrap().iter().map(|(id, t)| (id.clone(), (t["busy"] == true, t["userTurn"] == true))).collect();
    comms.set_turn_host(Arc::new(Turns(turns)));
    // Mini: the one machine that takes mail, as the TypeScript's canMessage had it.
    let paired = &golden["paired"];
    let pairing = crate::core_runtime::comms::Pairing { agents: paired["agents"].as_array().unwrap().clone(), projects: paired["projects"].as_array().unwrap().clone(), can_message: vec!["mach_0a1b2c3d".into()] };
    let recorded = Arc::new(Recorded { pairing, sends: std::sync::Mutex::new(golden["pairedSends"].as_array().unwrap().iter().cloned().collect()) });
    comms.set_hooks(recorded.clone());
    // The refs service's writer, as the core's start hands it over (ACH-383).
    core.presentation.set_refs_writer(podcode_core::refs::writer::RefsWriter::new(Path::new(&root).join(".podcode").join("projects")));
    for (i, step) in golden["steps"].as_array().unwrap().iter().enumerate() {
        let answer = if step["tool"] == "@receive" {
            comms.paired_receive(&core, None, &step["args"]["machine"], &step["args"]["message"]).await.map(|r| json!(r))
        } else {
            comms.comms_call(&core, None, step["token"].as_str().unwrap(), &step["tool"], &step["args"]).await
        };
        let out = match answer {
            Ok(v) => json!({ "ok": serde_json::from_str::<Value>(&unix_paths(&jsjson::to_string(&v), &root)).unwrap() }),
            Err(e) => json!({ "status": e.status, "error": e.message }),
        };
        let label = format!("step {i}: {} {}", step["caller"], step["tool"]);
        assert_eq!(jsjson::to_string(&out), jsjson::to_string(&step["out"]), "{label}: the answer");
        core.flush().await.unwrap();
        let want = step["files"].as_object().unwrap();
        let have = written(&root, want, &["transcripts", "channels"]);
        for (name, text) in want {
            let (a, b) = (have.get(name).and_then(Value::as_str).unwrap_or(""), text.as_str().unwrap_or(""));
            if a != b {
                let at = a.chars().zip(b.chars()).take_while(|(x, y)| x == y).count();
                let around = |s: &str| s.chars().skip(at.saturating_sub(150)).take(400).collect::<String>();
                panic!("{label}: {name} differs at {at}\n rust: {}\n   ts: {}", around(a), around(b));
            }
        }
        let mut names: Vec<_> = want.keys().collect();
        names.sort();
        assert_eq!(have.keys().collect::<Vec<_>>(), names, "{label}: the same files");
    }
    assert!(recorded.sends.lock().unwrap().is_empty(), "every send the TypeScript made was made");
}

// ---- ACH-D145's six limits, and what this slice refuses before sending --------------------------

const T: f64 = 1_800_000_000_000.0;

/// The paired machines as the TypeScript lane reads them, and which take mail.
struct Paired { agents: Vec<Value>, projects: Vec<Value>, connected: bool }
impl CommsHooks for Paired {
    fn pairing(&self) -> crate::core_runtime::comms::HookFuture<'_, crate::core_runtime::comms::Pairing> {
        let machines = if self.connected { self.agents.iter().filter_map(|a| split_remote_id(a["id"].as_str().unwrap_or("")).map(|(m, _)| m)).collect() } else { vec![] };
        let pairing = crate::core_runtime::comms::Pairing { agents: self.agents.clone(), projects: self.projects.clone(), can_message: machines };
        Box::pin(async move { pairing })
    }
}

/// A home with Ada (lead, every project), Bo (dev on p1), Rex (reviewer) and the SuperAgent, each
/// with a token `t-<id>` and in a turn; mail waits queued (no turn may start).
fn home(settings: Value, messages: Value, conversations: Value) -> (tempfile::TempDir, Arc<Runtime>, Comms) {
    let mut n = 0;
    home_with_ids(settings, messages, conversations, Box::new(move || { n += 1; format!("n{n}") }))
}

fn home_with_ids(settings: Value, messages: Value, conversations: Value, ids: Box<dyn FnMut() -> String + Send>) -> (tempfile::TempDir, Arc<Runtime>, Comms) {
    let dir = tempfile::tempdir().unwrap();
    let agent = |id: &str, name: &str, role: &str, projects: Value| json!({ "id": id, "name": name, "role": role, "engine": "claude", "projectIds": projects, "status": "working", "autonomy": "full", "instructions": "" });
    let state = json!({
        "agents": [agent("a1", "Ada", "lead", Value::Null), agent("b2", "Bo", "dev", json!(["p1"])), agent("rv", "Rex", "reviewer", Value::Null), agent("s9", "SuperAgent", "super", Value::Null)],
        "projects": [{ "id": "p1", "name": "App", "path": "/nowhere/app", "code": "PRJ", "leadId": "a1" }],
        "settings": settings, "messages": messages, "conversations": conversations,
    });
    std::fs::write(dir.path().join("state.json"), state.to_string()).unwrap();
    let core = Runtime::boot(dir.path(), vec![]).unwrap();
    let comms = Comms::with_clock(Box::new(|| T), ids);
    comms.set_tokens(Arc::new(Tokens(["a1", "b2", "rv", "s9"].iter().map(|id| (format!("t-{id}"), id.to_string())).collect())));
    comms.set_turn_host(Arc::new(Turns(["a1", "b2", "rv", "s9"].iter().map(|id| (id.to_string(), (true, false))).collect())));
    (dir, core, comms)
}

async fn call(comms: &Comms, core: &Runtime, issues: Option<Arc<Issues>>, who: &str, tool: &str, args: Value) -> Result<Value, MailError> {
    comms.comms_call(core, issues, &format!("t-{who}"), &json!(tool), &args).await
}

fn refused<T: std::fmt::Debug>(r: Result<T, MailError>, status: u16, text: &str) {
    match r {
        Err(e) => { assert_eq!(e.status, status, "{}", e.message); assert!(e.message.contains(text), "{}", e.message); }
        Ok(v) => panic!("expected {status} ({text}), got {v:?}"),
    }
}

async fn message_count(core: &Runtime) -> usize { core.store.lock().await.messages().len() }

/// Limit 1: the SuperAgent takes no messages from another machine, and a paired Mac's SuperAgent is
/// listed as one this Mac's agents cannot message.
#[tokio::test]
async fn limit_1_the_superagent_takes_no_mail_from_another_machine() {
    let (_dir, core, comms) = home(json!({}), json!([]), json!([]));
    let input = json!({ "id": "dv-1", "fromAgentId": "dv", "fromName": "Dev", "toAgentId": "s9", "text": "Please merge this", "expectsReply": true });
    refused(comms.peer_message(&core, "d1", &input).await, 403, "The SuperAgent takes messages only from agents on its own machine.");
    assert_eq!(message_count(&core).await, 0, "nothing stored");
    let to_bo = json!({ "id": "dv-2", "fromAgentId": "dv", "fromName": "Dev", "toAgentId": "b2", "text": "Can you help?", "expectsReply": true });
    assert_eq!(comms.peer_message(&core, "d1", &to_bo).await.unwrap()["status"], "queued", "an agent that is not the SuperAgent takes it");
    comms.set_hooks(Arc::new(Paired {
        agents: vec![json!({ "id": "mach_aaaaaaaa--s1", "name": "Their Super", "role": "super", "projectIds": null }), json!({ "id": "mach_aaaaaaaa--r1", "name": "Rae", "role": "dev", "projectIds": null })],
        projects: vec![], connected: true,
    }));
    let listed = call(&comms, &core, None, "a1", "list_agents", json!({})).await.unwrap();
    let can = |id: &str| listed.as_array().unwrap().iter().find(|a| a["id"] == id).map(|a| a["canMessage"].clone());
    assert_eq!(can("mach_aaaaaaaa--s1"), Some(json!(false)), "their SuperAgent takes mail from its own machine only");
    assert_eq!(can("mach_aaaaaaaa--r1"), Some(json!(true)));
}

/// Limit 2: this Mac's agents answer a device's agents and never message them first.
#[tokio::test]
async fn limit_2_a_devices_agents_are_answered_never_messaged_first() {
    let (_dir, core, comms) = home(json!({}), json!([]), json!([]));
    refused(call(&comms, &core, None, "b2", "send_message", json!({ "to_agent_id": "remote:d1:dv", "text": "Hello there" })).await, 403, "can be answered from here, not messaged first");
    assert_eq!(message_count(&core).await, 0, "nothing sent");
    let asked = comms.peer_message(&core, "d1", &json!({ "id": "dv-1", "fromAgentId": "dv", "fromName": "Dev", "toAgentId": "b2", "text": "Can you help?", "expectsReply": true })).await.unwrap();
    let answer = call(&comms, &core, None, "b2", "reply", json!({ "message_id": asked["id"], "text": "Yes." })).await.unwrap();
    assert_eq!(answer["toAgentId"], "remote:d1:dv");
    let pending = comms.peer_pending(&core, "d1").await;
    assert_eq!(pending.iter().map(|m| m["id"].clone()).collect::<Vec<_>>(), vec![answer["id"].clone()], "the answer waits for the device to collect it");
}

/// Limit 3: a paired Mac's reviewer report goes on the issue's activity, and never gives the issue
/// a verdict (the merge gate counts only this Mac's reviewers).
#[tokio::test]
async fn limit_3_a_paired_reviewers_report_never_counts_toward_the_merge_gate() {
    let (_dir, core, comms) = home(json!({}), json!([]), json!([]));
    let issues = Arc::new(Issues::new(&core));
    let issue = issues.store.add_issue(&podcode_core::superstore::NewIssue { text: json!("Add login"), project_id: None, by_user: true, title: None, status: None, priority: None, due_date: None, labels: None, parent_id: None }, 1.0).unwrap();
    let id = issue["id"].as_str().unwrap().to_string();
    let any = |_: &podcode_core::superstore::Issue| true;
    let name = |a: &str| a.to_uppercase();
    let check = podcode_core::superstore::ClaimCheck { in_scope: &any, name_of: &name, role: Some("dev"), reviews: false };
    issues.store.claim_issue(&id, "b2", &check, 2.0).unwrap();
    issues.store.submit_issue(&id, "b2", None, 3.0).unwrap();
    assert_eq!(issues.store.issue(&id).unwrap()["status"], "in_review");
    // Ada asked a paired Mac's agent to review it (sent from here: a copy, not delivered here).
    let key = issues.store.issue(&id).unwrap()["key"].clone();
    let request = json!({ "id": "mach_aaaaaaaa--q1", "conversationId": "c-pair", "fromAgentId": "a1", "fromName": "Ada", "toAgentId": "mach_aaaaaaaa--r1", "toName": "Rae", "text": "Review it", "expectsReply": true, "ts": T, "status": "delivered", "delegation": { "kind": "review", "task": "Review it", "acceptanceCriteria": "Tests pass", "issue": { "id": id, "key": key, "title": "Add login" } } });
    let conversation = json!({ "id": "c-pair", "startedBy": "a1", "messageLimit": 0, "stopped": false, "createdAt": T });
    comms.with_mail(&core, |m, cx| m.copy(cx, request, conversation, false)).await.unwrap();
    // That Mac answers with a passing report.
    let answer = json!({ "id": "m-r", "fromAgentId": "r1", "fromName": "Rae", "toAgentId": "remote:dev1:a1", "replyTo": "q1", "text": "Looks good", "report": { "outcome": "passed", "summary": "All checks pass", "evidence": "npm test: 0 fail" } });
    assert_eq!(comms.paired_receive(&core, Some(issues.clone()), &json!({ "id": "mach_aaaaaaaa", "name": "Studio" }), &answer).await.unwrap(), "delivered");
    let now = issues.store.issue(&id).unwrap();
    assert_eq!(now["status"], "in_review", "no verdict from another Mac: it waits for this Mac's review");
    assert!(now.get("review").and_then(|r| r.get("verdict")).is_none(), "{now:?}");
    let activity = serde_json::to_string(&issues.store.view(None).unwrap()).unwrap();
    assert!(activity.contains("Reported passed: All checks pass") && activity.contains("report:mach_aaaaaaaa--m-r"), "the report is on the issue's activity");
}

/// Limit 4: both machines count the work: a device's mail past the conversation's message budget is
/// refused here (mailbox.rs receive_from_peer's budget check), and nothing is stored.
#[tokio::test]
async fn limit_4_a_devices_mail_past_the_message_budget_is_refused() {
    let peer = |id: &str, from: &str, to: &str, reply: Option<&str>| {
        let mut m = json!({ "id": id, "conversationId": "c-dev", "fromAgentId": from, "fromName": "x", "toAgentId": to, "toName": "y", "text": id, "expectsReply": true, "ts": T, "status": "delivered" });
        if let Some(r) = reply { js::set(&mut m, "replyTo", json!(r)); }
        m
    };
    let messages = json!([peer("p1", "remote:d1:dv", "b2", None), peer("p2", "b2", "remote:d1:dv", Some("p1"))]);
    let (_dir, core, comms) = home(json!({}), messages, json!([{ "id": "c-dev", "startedBy": "remote:d1:dv", "messageLimit": 2, "stopped": false, "createdAt": T }]));
    let again = json!({ "id": "dv-3", "fromAgentId": "dv", "fromName": "Dev", "toAgentId": "b2", "replyTo": "p2", "text": "And one more thing", "expectsReply": true });
    refused(comms.peer_message(&core, "d1", &again).await, 409, "The message budget for this collaboration is used up.");
    assert_eq!(message_count(&core).await, 2, "nothing stored past the budget");
    // One under the budget, the same reply goes through.
    let (_dir2, core2, comms2) = home(json!({}), json!([peer("p1", "remote:d1:dv", "b2", None), peer("p2", "b2", "remote:d1:dv", Some("p1"))]), json!([{ "id": "c-dev", "startedBy": "remote:d1:dv", "messageLimit": 3, "stopped": false, "createdAt": T }]));
    assert_eq!(comms2.peer_message(&core2, "d1", &again).await.unwrap()["status"], "queued");
}

/// Limit 5: paired machines' agents are listed unless awareness is off (an agent on every project,
/// and the SuperAgent, still see them).
#[tokio::test]
async fn limit_5_paired_agents_are_listed_unless_awareness_is_off() {
    let paired = || Arc::new(Paired { agents: vec![json!({ "id": "mach_aaaaaaaa--r1", "name": "Rae", "role": "dev", "projectIds": ["px"], "status": "idle" })], projects: vec![], connected: true });
    let names = |v: Value| v.as_array().unwrap().iter().map(|a| a["id"].as_str().unwrap().to_string()).collect::<Vec<_>>();
    let (_dir, core, comms) = home(json!({ "awareness": "all" }), json!([]), json!([]));
    comms.set_hooks(paired());
    assert!(names(call(&comms, &core, None, "b2", "list_agents", json!({})).await.unwrap()).contains(&"mach_aaaaaaaa--r1".to_string()));
    let (_dir, core, comms) = home(json!({ "awareness": "off" }), json!([]), json!([]));
    comms.set_hooks(paired());
    assert!(!names(call(&comms, &core, None, "b2", "list_agents", json!({})).await.unwrap()).contains(&"mach_aaaaaaaa--r1".to_string()), "awareness off: not listed");
    assert!(names(call(&comms, &core, None, "a1", "list_agents", json!({})).await.unwrap()).contains(&"mach_aaaaaaaa--r1".to_string()), "an agent on every project still sees them");
}

/// The machines' bridge as a test sees it: what went out, to which machine, and that machine's answer.
struct Bridge { pairing: crate::core_runtime::comms::Pairing, sent: std::sync::Mutex<Vec<(String, Value)>>, answer: Result<Value, (u16, String)> }
impl CommsHooks for Bridge {
    fn pairing(&self) -> crate::core_runtime::comms::HookFuture<'_, crate::core_runtime::comms::Pairing> { Box::pin(async { self.pairing.clone() }) }
    fn send_paired<'a>(&'a self, machine: &'a str, body: &'a Value) -> crate::core_runtime::comms::HookFuture<'a, Result<Value, MailError>> {
        self.sent.lock().unwrap().push((machine.to_string(), body.clone()));
        Box::pin(async { self.answer.clone().map_err(|(status, message)| MailError { status, message }) })
    }
}

fn bridge(answer: Result<Value, (u16, String)>) -> Arc<Bridge> {
    let agents = vec![
        json!({ "id": "mach_aaaaaaaa--r1", "name": "Rae", "role": "dev", "projectIds": null, "machine": { "id": "mach_aaaaaaaa", "name": "Mini" } }),
        json!({ "id": "mach_aaaaaaaa--s1", "name": "Their Super", "role": "super", "projectIds": null, "machine": { "id": "mach_aaaaaaaa", "name": "Mini" } }),
    ];
    Arc::new(Bridge { pairing: crate::core_runtime::comms::Pairing { agents, projects: vec![], can_message: vec!["mach_aaaaaaaa".into()] }, sent: Default::default(), answer })
}

/// Limit 6: a delegation's project code and issue stay tracked on the sending machine. A delegation
/// to a paired Mac's agent goes out with its project, and this Mac keeps its own copy with it (the
/// receipt, its id namespaced). One that hands out an issue is refused before anything is sent until
/// the claim upkeep runs in the core (ACH-363); so is one to that Mac's SuperAgent, and a refusal
/// from there keeps nothing here.
#[tokio::test]
async fn limit_6_a_delegation_to_a_paired_mac_keeps_its_project_here() {
    let (_dir, core, comms) = home(json!({}), json!([]), json!([]));
    let ok = bridge(Ok(json!({ "id": "their-1", "status": "delivered" })));
    comms.set_hooks(ok.clone());
    let before = core.store.lock().await.snapshot();
    refused(call(&comms, &core, None, "a1", "delegate_task", json!({ "to_agent_id": "mach_aaaaaaaa--r1", "kind": "review", "task": "Review it", "acceptance_criteria": "Tests pass", "project": "PRJ", "issue": "PRJ-1" })).await, 503, "ACH-363");
    refused(call(&comms, &core, None, "a1", "delegate_task", json!({ "to_agent_id": "mach_aaaaaaaa--s1", "kind": "review", "task": "Review it", "acceptance_criteria": "Tests pass" })).await, 403, "Mini's SuperAgent");
    refused(call(&comms, &core, None, "a1", "delegate_task", json!({ "to_agent_id": "mach_aaaaaaaa--gone", "kind": "review", "task": "Review it", "acceptance_criteria": "Tests pass" })).await, 404, "No agent with that id.");
    assert!(ok.sent.lock().unwrap().is_empty(), "nothing went out");
    assert_eq!(core.store.lock().await.snapshot(), before, "nothing written");
    let receipt = call(&comms, &core, None, "a1", "delegate_task", json!({ "to_agent_id": "mach_aaaaaaaa--r1", "kind": "review", "task": "Review it", "acceptance_criteria": "Tests pass", "project": "prj" })).await.unwrap();
    let sent = ok.sent.lock().unwrap().clone();
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0].0, "mach_aaaaaaaa");
    assert_eq!(sent[0].1["toAgentId"], "r1", "that machine's own id");
    assert_eq!(sent[0].1["delegation"]["project"], "PRJ");
    assert_eq!(receipt["id"], "mach_aaaaaaaa--their-1", "this Mac's copy, namespaced");
    assert_eq!(receipt["toAgentId"], "mach_aaaaaaaa--r1");
    assert_eq!(receipt["status"], "delivered");
    assert_eq!(receipt["delegation"]["project"], "PRJ", "the project stays tracked here");
    let kept = core.store.lock().await.messages().iter().find(|m| m["id"] == "mach_aaaaaaaa--their-1").cloned().expect("kept here");
    assert_eq!(kept["delegation"]["project"], "PRJ");
    // A refusal from the other machine comes back as it is, and nothing is kept.
    let (_dir2, core2, comms2) = home(json!({}), json!([]), json!([]));
    comms2.set_hooks(bridge(Err((409, "Mini is not connected.".into()))));
    let before = core2.store.lock().await.snapshot();
    refused(call(&comms2, &core2, None, "a1", "send_message", json!({ "to_agent_id": "mach_aaaaaaaa--r1", "text": "Hi" })).await, 409, "Mini is not connected.");
    assert_eq!(core2.store.lock().await.snapshot(), before, "nothing kept");
}

/// What other slices own is refused before anything is sent, and a tool another slice registers
/// gets the caller and the arguments.
#[tokio::test]
async fn what_this_slice_does_not_own_fails_closed_and_registered_tools_are_called() {
    let (_dir, core, comms) = home(json!({}), json!([]), json!([]));
    let before = core.store.lock().await.snapshot();
    refused(call(&comms, &core, None, "s9", "send_message", json!({ "to_agent_id": "b2", "text": "Please merge" })).await, 503, "SuperAgent's messages");
    refused(call(&comms, &core, None, "s9", "delegate_task", json!({ "to_agent_id": "b2", "kind": "implementation", "task": "x", "acceptance_criteria": "y" })).await, 503, "SuperAgent's handoffs");
    refused(call(&comms, &core, None, "a1", "delegate_task", json!({ "to_agent_id": "b2", "kind": "implementation", "task": "x", "acceptance_criteria": "y", "issue": "PRJ-1" })).await, 503, "ACH-363");
    refused(call(&comms, &core, None, "a1", "send_message", json!({ "to_agent_id": "mach_aaaaaaaa--r1", "text": "Hi" })).await, 404, "No agent with that id.");
    refused(call(&comms, &core, None, "a1", "remember", json!({ "text": "x" })).await, 503, "remember is not live");
    assert_eq!(core.store.lock().await.snapshot(), before, "nothing written");
    // A report with a lesson while the notes have not started: checked, then refused before the report goes out.
    let sent = call(&comms, &core, None, "a1", "delegate_task", json!({ "to_agent_id": "b2", "kind": "implementation", "task": "Add login", "acceptance_criteria": "Tests pass" })).await.unwrap();
    let count = message_count(&core).await;
    refused(call(&comms, &core, None, "b2", "report_result", json!({ "message_id": sent["id"], "outcome": "passed", "summary": "Done", "evidence": "tests", "lesson": "Run the suite first." })).await, 503, "Project notes are not live");
    assert_eq!(message_count(&core).await, count, "the report did not go out");
    // Without the turn loop's tokens, every call is 401.
    let bare = Comms::default();
    refused(bare.comms_call(&core, None, "t-a1", &json!("list_agents"), &json!({})).await, 401, "Agent credentials expired.");
    // A registered tool.
    struct Echo;
    impl crate::core_runtime::comms::CommsTool for Echo {
        fn call<'a>(&'a self, _core: &'a Runtime, caller: &'a Value, args: &'a Value) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Value, MailError>> + Send + 'a>> {
            Box::pin(async move { Ok(json!({ "caller": caller["id"], "args": args })) })
        }
    }
    comms.register_tool("claim_issue", Arc::new(Echo));
    assert_eq!(call(&comms, &core, None, "b2", "claim_issue", json!({ "issue_id": "PRJ-1" })).await.unwrap(), json!({ "caller": "b2", "args": { "issue_id": "PRJ-1" } }));
    refused(call(&comms, &core, None, "b2", "list_issues", json!({})).await, 403, "Only the SuperAgent", );
}

/// ACH-529: openui_guide answers in the core, as manager.ts commsTool does (`{ guide: openuiGuide() }`),
/// with the generated guide (core_routes::OPENUI_GUIDE, the same bytes as the TypeScript library's);
/// it was a 503 "not live in the Rust core yet".
#[tokio::test]
async fn openui_guide_answers_with_the_guide_as_typescript_does() {
    let (_dir, core, comms) = home(json!({}), json!([]), json!([]));
    let answer = call(&comms, &core, None, "a1", "openui_guide", json!({})).await.expect("answered in the core");
    assert_eq!(answer, json!({ "guide": podcode_core::core_routes::OPENUI_GUIDE }));
    assert!(answer["guide"].as_str().unwrap().contains("```openui-lang"));
    assert_eq!(call(&comms, &core, None, "s9", "openui_guide", json!({ "ignored": 1 })).await.unwrap(), answer, "the SuperAgent too, whatever the arguments");
}

/// A provider that records deliveries and lets each test end a turn explicitly.
#[derive(Default)]
struct MailTurns(std::sync::Mutex<HashMap<String, Value>>);
impl TurnHost for MailTurns {
    fn busy(&self, id: &str) -> bool {
        self.0.lock().unwrap().contains_key(id)
    }
    fn ready(&self, id: &str) -> bool {
        !self.busy(id)
    }
    fn send(&self, id: &str, _: &str, task: Value) -> Result<(), String> {
        assert!(self.0.lock().unwrap().insert(id.to_owned(), task).is_none());
        Ok(())
    }
}
struct LateMail {
    _dir: tempfile::TempDir,
    core: Arc<Runtime>,
    comms: Arc<Comms>,
    turns: Arc<MailTurns>,
}
impl LateMail {
    fn new() -> Self {
        Self::seed(json!([]), json!([]))
    }
    fn seed(messages: Value, conversations: Value) -> Self {
        // Reloaded conversations may already contain ids generated in a previous session.
        let (dir, core, comms) = home_with_ids(
            json!({"superQuietFrom":"00:00","superQuietTo":"00:00"}),
            messages,
            conversations,
            Box::new(crate::core_runtime::comms::uuid),
        );
        let comms = Arc::new(comms);
        let desk = crate::core_runtime::super_commands::SuperDesk::new(
            Arc::new(Issues::new(&core)),
            comms.clone(),
            Arc::new(|| T),
        );
        desk.attach(&core);
        desk.register(&comms);
        let turns = Arc::new(MailTurns::default());
        comms.set_turn_host(turns.clone());
        Self { _dir: dir, core, comms, turns }
    }
    fn begin(&self, id: &str) {
        self.turns.send(id, "", json!({"source":"user"})).unwrap();
    }
    async fn end(&self, id: &str) {
        assert!(self.turns.0.lock().unwrap().remove(id).is_some());
        self.comms.with_mail(&self.core, |m, cx| m.finish(cx, id, true, None)).await;
    }
    async fn call(&self, id: &str, tool: &str, args: Value) -> Result<Value, MailError> {
        call(&self.comms, &self.core, None, id, tool, args).await
    }
    async fn delegate(&self, to: &str) -> Value {
        self.begin("s9");
        let task = self
            .call(
                "s9",
                "delegate_task",
                json!({"to_agent_id":to,"kind":"implementation",
            "task":"Build it.","acceptance_criteria":"Done."}),
            )
            .await
            .unwrap();
        self.end("s9").await;
        self.end(to).await;
        task
    }
    async fn ask(&self) -> Value {
        self.begin("b2");
        let question = self.call("b2", "send_message", json!({"to_agent_id":"a1","text":"Which file?"})).await.unwrap();
        self.end("b2").await;
        question
    }
    async fn report(&self, task: &Value, outcome: &str) -> Result<Value, MailError> {
        self.call(
            task["toAgentId"].as_str().unwrap(),
            "report_result",
            json!({
                "message_id":task["id"],"outcome":outcome,"summary":"Built it.","evidence":"10 tests passed."
            }),
        )
        .await
    }
    async fn state(&self, task: &Value) -> Value {
        let list = self.call("s9", "list_delegations", json!({})).await.unwrap();
        list.as_array().unwrap().iter().find(|v| v["messageId"] == task["id"]).unwrap()["state"].clone()
    }
}

#[tokio::test]
async fn late_report_goes_to_the_original_conversation_even_during_other_mail() {
    for busy in [false, true] {
        let t = LateMail::new();
        let task = t.delegate("a1").await;
        assert_eq!(t.state(&task).await, "awaiting_report");
        let other = if busy {
            let q = t.ask().await;
            assert_eq!(t.turns.0.lock().unwrap()["a1"]["messageId"], q["id"]);
            Some(q)
        } else {
            None
        };
        let sent = t.report(&task, "done").await.unwrap();
        assert_eq!(sent["replyTo"], task["id"]);
        assert_eq!(sent["conversationId"], task["conversationId"]);
        assert_eq!(t.state(&task).await, "done");
        assert_eq!(t.turns.0.lock().unwrap()["s9"]["messageId"], sent["id"]);
        if let Some(q) = other {
            assert_ne!(sent["conversationId"], q["conversationId"]);
            let answer = t.call("a1", "reply", json!({"message_id":q["id"],"text":"theme.css"})).await.unwrap();
            assert_eq!(answer["conversationId"], q["conversationId"]);
        }
    }
}

#[tokio::test]
async fn late_reply_is_only_for_an_open_question_and_never_starts_other_work() {
    let t = LateMail::new();
    let q = t.ask().await;
    t.end("a1").await;
    let answer = t.call("a1", "reply", json!({"message_id":q["id"],"text":"theme.css"})).await.unwrap();
    assert_eq!(answer["conversationId"], q["conversationId"]);
    assert_eq!(t.turns.0.lock().unwrap()["b2"]["messageId"], answer["id"]);
    for (tool, args) in [
        ("reply", json!({"message_id":q["id"],"text":"Again."})),
        ("send_message", json!({"to_agent_id":"b2","text":"Hello."})),
        ("delegate_task", json!({"to_agent_id":"b2","kind":"review","task":"x","acceptance_criteria":"y"})),
        ("post_to_channel", json!({"channel":"none","text":"x"})),
    ] {
        refused(t.call("a1", tool, args).await, 409, "active turn");
    }
}

#[tokio::test]
async fn late_report_after_recovery_closes_the_delegation_without_permitting_new_mail() {
    let t = LateMail::new();
    let task = t.delegate("a1").await;
    t.comms.recover(&t.core).await;
    assert_eq!(t.core.store.lock().await.conversations()[0]["stopped"], false);
    assert_eq!(t.state(&task).await, "awaiting_report");
    let sent = t.report(&task, "blocked").await.unwrap();
    assert_eq!(t.state(&task).await, "blocked");
    let store = t.core.store.lock().await;
    assert_ne!(store.messages()[store.message_index(sent["id"].as_str().unwrap()).unwrap()]["status"], "cancelled");
    drop(store);
    refused(t.call("a1", "send_message", json!({"to_agent_id":"s9","text":"More."})).await, 409, "active turn");
}

#[tokio::test]
async fn late_reports_respect_a_stop_or_exhausted_budget() {
    for gate in ["conversation", "agent", "budget"] {
        let t = LateMail::new();
        if gate == "budget" {
            t.core.update_settings(json!({"messageLimit":1})).await.unwrap();
        }
        let task = t.delegate("a1").await;
        t.comms
            .with_mail(&t.core, |m, cx| match gate {
                "conversation" => {
                    m.stop_conversation(cx, task["conversationId"].as_str().unwrap()).unwrap();
                }
                "agent" => m.stop(cx, "a1"),
                _ => {}
            })
            .await;
        assert_eq!(t.report(&task, "done").await.unwrap_err().status, 409);
        if gate == "conversation" {
            assert_eq!(t.core.store.lock().await.conversations()[0]["stopped"], true);
        }
        if gate == "budget" {
            assert_eq!(t.state(&task).await, "awaiting_report");
        }
    }
}

#[tokio::test]
async fn late_reports_reopen_only_legacy_restart_stops_without_cancelled_mail() {
    let t = LateMail::new();
    let a = t.delegate("a1").await;
    let b = t.delegate("b2").await;
    let store = t.core.store.lock().await;
    let mut conversations = store.conversations().to_vec();
    for c in &mut conversations {
        c["stopped"] = json!(true);
        c.as_object_mut().unwrap().shift_remove("stoppedBy");
    }
    let mut messages = store.messages().to_vec();
    messages.push(json!({"id":"cancelled-1","conversationId":b["conversationId"],"fromAgentId":"s9","toAgentId":"b2","text":"queued when stopped","status":"cancelled"}));
    drop(store);
    let t = LateMail::seed(json!(messages), json!(conversations));
    t.comms.recover(&t.core).await;
    t.report(&a, "done").await.unwrap();
    assert_eq!(t.state(&a).await, "done");
    assert_eq!(t.report(&b, "done").await.unwrap_err().status, 409);
    let store = t.core.store.lock().await;
    assert_eq!(store.conversations().iter().find(|c| c["id"] == b["conversationId"]).unwrap()["stopped"], true);
}

struct TranscriptMac;
impl CommsHooks for TranscriptMac {
    fn pairing(&self) -> crate::core_runtime::comms::HookFuture<'_, crate::core_runtime::comms::Pairing> {
        let agents = [("x","Fen"), ("y","Ada"), ("z","Sam"), ("w","Sam"), ("gone","Gone"), ("down","Offline")]
            .into_iter().map(|(id, name)| json!({
                "id":format!("mach_deadbeef--{id}"),"name":name,"machine":{"name":"Mini"},"status":"done"
            })).collect();
        Box::pin(async move { crate::core_runtime::comms::Pairing { agents, ..Default::default() } })
    }
    fn paired_entries<'a>(&'a self, machine: &'a str, agent: &'a str) -> crate::core_runtime::comms::HookFuture<'a, Result<Value, MailError>> {
        Box::pin(async move {
            assert_eq!(machine, "mach_deadbeef");
            match agent {
                "gone" => Err(MailError { status:404, message:"No longer here.".into() }),
                "down" => Err(MailError { status:502, message:"Mini is offline.".into() }),
                "x" => {
                    let mut entries = vec![
                        json!({"kind":"user","ts":1,"text":"Earlier"}),
                        json!({"kind":"agent","ts":2,"text":"Ready."}),
                        json!({"kind":"tool","ts":3,"tool":{"name":"build","summary":"Tests passed","status":"done","secret":"private"}}),
                    ];
                    entries.extend((0..401).map(|_| json!({"kind":"turn","ts":4})));
                    Ok(Value::Array(entries))
                }
                _ => panic!("unexpected remote transcript read for {agent}"),
            }
        })
    }
}

#[tokio::test]
async fn paired_transcripts_use_known_ids_or_unique_names_and_keep_local_precedence() {
    let t = LateMail::new();
    t.comms.set_hooks(Arc::new(TranscriptMac));
    let read = |agent: &str| t.call("s9","read_transcript",json!({"agent_id":agent,"limit":2}));
    let answer = read("mach_deadbeef--x").await.unwrap();
    assert_eq!(answer["agent"],json!({"id":"mach_deadbeef--x","name":"Fen","machine":"Mini","status":"done"}));
    assert_eq!(answer["entries"],json!([
        {"at":"1970-01-01T00:00:00.002Z","kind":"agent","text":"Ready."},
        {"at":"1970-01-01T00:00:00.003Z","kind":"tool","tool":"build","summary":"Tests passed","status":"done"}
    ]));
    assert_eq!(read("  fEn ").await.unwrap(), answer);
    assert_eq!(read("ada").await.unwrap()["agent"]["id"], "a1");
    for reference in ["Sam", "mach_deadbeef--unlisted"] {
        refused(read(reference).await,404,"No agent called");
    }
    refused(read("Gone").await,404,"No longer here.");
    refused(read("Offline").await,409,"Mini is offline.");
    refused(t.call("a1","read_transcript",json!({"agent_id":"Fen"})).await,403,"Only the SuperAgent");
}

#[tokio::test]
async fn concurrent_busy_mail_preserves_both_transcripts_and_local_events() {
    let (dir, core, comms) = home(json!({"messageLimit":2000}), json!([]), json!([]));
    let (_, mut frames) = core.hub.join_with_events(None, Vec::new());
    let comms = Arc::new(comms);
    let mut tasks = Vec::new();
    for n in 0..128 {
        let (core, comms) = (core.clone(), comms.clone());
        tasks.push(tokio::spawn(async move {
            call(&comms, &core, None, "a1", "send_message",
                json!({"to_agent_id":"b2", "text":format!("update {n}")})).await.unwrap()
        }));
    }
    let mut receipts = std::collections::HashSet::new();
    for task in tasks {
        assert!(receipts.insert(task.await.unwrap()["id"].as_str().unwrap().to_owned()));
    }
    let messages = core.store.lock().await.messages().to_vec();
    assert_eq!(messages.len(), 128);
    let mut events = Vec::new();
    while let Ok(line) = frames.try_recv() {
        let frame: Value = serde_json::from_str(&line).unwrap();
        if frame["type"] == "message" { events.push(frame["message"].clone()); }
    }
    assert_eq!(events.len(), messages.len());
    for (event, message) in events.iter().zip(&messages) {
        assert_eq!(event["id"], message["id"]);
        assert!(receipts.remove(message["id"].as_str().unwrap()));
    }
    for agent in ["a1", "b2"] {
        let log = std::fs::read_to_string(dir.path().join(format!("transcripts/{agent}.jsonl"))).unwrap();
        assert_eq!(log.lines().count(), messages.len());
        for (line, message) in log.lines().zip(&messages) {
            let entry: Value = serde_json::from_str(line).unwrap();
            assert_eq!(entry["peer"]["id"], message["id"]);
            assert_eq!(entry["agentId"], agent);
        }
    }
}

#[tokio::test]
async fn failed_peer_append_suppresses_only_that_entry_and_releases_the_store() {
    let (dir, core, comms) = home(json!({}), json!([]), json!([]));
    let (_, mut frames) = core.hub.join_with_events(None, Vec::new());
    std::fs::create_dir_all(dir.path().join("transcripts/b2.jsonl")).unwrap();
    let receipt = call(&comms, &core, None, "a1", "send_message",
        json!({"to_agent_id":"b2","text":"hello"})).await.unwrap();
    let mut entries = Vec::new();
    while let Ok(line) = frames.try_recv() {
        let frame: Value = serde_json::from_str(&line).unwrap();
        if frame["type"] == "entry" { entries.push(frame["entry"]["agentId"].clone()); }
    }
    assert_eq!(entries, [json!("a1")]);
    core.flush().await.unwrap();
    assert_eq!(core.store.lock().await.messages()[0]["id"], receipt["id"]);
}

#[tokio::test]
async fn each_concurrent_repeat_gets_its_own_note() {
    let (_dir, core, comms) = home(json!({}), json!([]), json!([]));
    let send = || call(&comms, &core, None, "a1", "send_message",
        json!({"to_agent_id":"b2","text":"same message"}));
    let (first, second, third) = tokio::join!(biased; send(), send(), send());
    let first = first.unwrap();
    assert!(first.get("mailNote").is_none());
    for repeat in [second.unwrap(), third.unwrap()] {
        assert_eq!(repeat["id"], first["id"]);
        assert!(repeat["mailNote"].as_str().unwrap().contains("Identical"));
    }
    assert_eq!(message_count(&core).await, 1);
}

/// ACH-568: a report on a delegated issue is published, not only recorded: the issue feed's
/// listeners run with the report on the issue's activity (manager.ts logReportOnIssue calls
/// publishSuper), so the project's lead and the SuperAgent hear of it at once and not at the next
/// unrelated change.
#[tokio::test]
async fn a_report_on_a_delegated_issue_runs_the_issue_listeners_at_once() {
    let (_dir, core, comms) = home(json!({}), json!([]), json!([]));
    let issues = Arc::new(Issues::new(&core));
    let issue = issues.store.add_issue(&podcode_core::superstore::NewIssue { text: json!("Ship dark mode"), project_id: None, by_user: true, title: None, status: None, priority: None, due_date: None, labels: None, parent_id: None }, 1.0).unwrap();
    let id = issue["id"].as_str().unwrap().to_string();
    let request = json!({ "id": "q-delegated", "conversationId": "c-del", "fromAgentId": "a1", "fromName": "Ada", "toAgentId": "b2", "toName": "Bo", "text": "Build it", "expectsReply": true, "ts": T, "status": "delivered", "delegation": { "kind": "implementation", "issue": { "id": id, "key": issue["key"] } } });
    let conversation = json!({ "id": "c-del", "startedBy": "a1", "messageLimit": 0, "stopped": false, "createdAt": T });
    comms.with_mail(&core, |m, cx| m.copy(cx, request, conversation, false)).await.unwrap();
    // What a feed listener is given when it runs: the last line of the issue's activity.
    let heard: Arc<std::sync::Mutex<Vec<String>>> = Arc::default();
    let seen = heard.clone();
    let watched = id.clone();
    issues.on_change(Arc::new(move |_store, all| {
        let last = all.iter().find(|i| i.get("id").and_then(Value::as_str) == Some(watched.as_str())).and_then(|i| i.get("activity")).and_then(Value::as_array).and_then(|a| a.last()).and_then(|e| e.get("text")).and_then(Value::as_str).unwrap_or("").to_string();
        seen.lock().unwrap().push(last);
    }));
    comms.log_report(&core, Some(issues.clone()), "b2", "q-delegated", &json!({ "outcome": "done", "summary": "Built on feat/dark-mode." }), &json!({ "id": "m-report" }), 5.0).await.unwrap();
    assert_eq!(*heard.lock().unwrap(), vec!["Reported done: Built on feat/dark-mode.".to_string()], "the listeners ran once, with the report on the issue");
}
