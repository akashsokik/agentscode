//! The SuperAgent's commands replaying the TypeScript manager's trace (tests/coreSuperCommandsGolden.test.ts)
//! through the core's /api/comms dispatch, answers and files byte for byte (ACH-411).

use super::*;
use crate::core_runtime::comms::{CommsTokens, TurnHost};
use crate::state::jsjson;
use podcode_core::superstore::Env;
use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};

/// The trace's turns (busy, in a user turn), and a stand-in for the turn loop's Stop and NewSession:
/// a stop ends the agent's collaborations in mail, as manager.ts stop does; the rest is the loop's.
struct Turns(HashMap<String, (bool, bool)>, Arc<std::sync::OnceLock<(Arc<Runtime>, Arc<Comms>)>>);
impl TurnHost for Turns {
    fn busy(&self, agent: &str) -> bool { self.0.get(agent).is_some_and(|t| t.0) }
    fn in_user_turn(&self, agent: &str) -> bool { self.0.get(agent).is_some_and(|t| t.1) }
    fn user_turn(&self, agent: &str) -> bool { self.in_user_turn(agent) }
    fn agent_command(&self, agent: &str, new_session: bool) -> Option<crate::core_runtime::comms::CommandDone> {
        let (core, comms) = self.1.get()?.clone();
        let agent = agent.to_string();
        Some(Box::pin(async move {
            if !new_session { comms.with_mail(&core, |m, cx| m.stop(cx, &agent)).await; }
            Ok(())
        }))
    }
}

struct Tokens(HashMap<String, String>);
impl CommsTokens for Tokens {
    fn agent_for(&self, token: &str) -> Option<(String, bool)> { self.0.get(token).map(|id| (id.clone(), false)) }
}

/// The trace's clock (a test moves it) and one counter for every id, as its patched randomUUID.
#[derive(Clone)]
struct Clock(Arc<AtomicU64>);
impl Clock {
    fn now(&self) -> f64 { f64::from_bits(self.0.load(Ordering::SeqCst)) }
    fn set(&self, at: f64) { self.0.store(at.to_bits(), Ordering::SeqCst) }
}
struct Ids { n: Arc<AtomicUsize>, clock: Clock }
impl Env for Ids {
    fn now_ms(&self) -> f64 { self.clock.now() }
    fn uuid(&self) -> String { format!("u{}", self.n.fetch_add(1, Ordering::SeqCst) + 1) }
}

fn golden() -> Value {
    let file = concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fixtures/super/core-super-commands-golden.json");
    serde_json::from_str(&std::fs::read_to_string(file).expect("the SuperAgent commands golden (tests/coreSuperCommandsGolden.test.ts writes it)")).unwrap()
}

fn json_path(root: &str) -> String {
    let quoted = serde_json::to_string(root).unwrap();
    quoted[1..quoted.len() - 1].to_string()
}

/// What the trace records after each step: super.json and issues.json as written, and from state.json
/// the agents (who they are), the channels and the mail (tests/coreSuperCommandsGolden.test.ts stateView).
fn files(data: &Path, root: &str) -> Value {
    let read = |name: &str| std::fs::read_to_string(data.join(name)).ok().map(|t| Value::String(t.replace(&json_path(root), "<ROOT>"))).unwrap_or(Value::Null);
    let state: Value = serde_json::from_str(&std::fs::read_to_string(data.join("state.json")).unwrap()).unwrap();
    let pick = |o: &Value, keys: &[&str]| Value::Object(keys.iter().filter_map(|k| o.get(*k).filter(|v| !jsjson::is_undefined(v)).map(|v| (k.to_string(), v.clone()))).collect());
    let list = |key: &str| state.get(key).and_then(Value::as_array).cloned().unwrap_or_default();
    json!({
        "super.json": read("super.json"),
        "issues.json": read("issues.json"),
        "state": {
            "agents": list("agents").iter().map(|a| pick(a, &["id", "name", "role", "engine", "projectIds", "autonomy", "model", "effort", "createdBy", "roleSetBy"])).collect::<Vec<_>>(),
            "channels": list("channels"),
            "messages": list("messages").iter().map(|m| pick(m, &["id", "fromAgentId", "toAgentId", "text", "delegation", "status"])).collect::<Vec<_>>(),
        },
    })
}

#[tokio::test(flavor = "multi_thread")]
async fn the_commands_replay_the_typescript_managers_trace() {
    let golden = golden();
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_str().unwrap().to_string();
    std::fs::create_dir_all(Path::new(&root).join("app")).unwrap();
    let data = Path::new(&root).join(".podcode");
    for (name, text) in golden["start"].as_object().unwrap() {
        std::fs::create_dir_all(&data).unwrap();
        std::fs::write(data.join(name), text.as_str().unwrap().replace("<ROOT>", &json_path(&root))).unwrap();
    }
    let core = Runtime::boot(&data, vec![]).unwrap();
    let clock = Clock(Arc::new(AtomicU64::new(golden["now"].as_f64().unwrap().to_bits())));
    let n = Arc::new(AtomicUsize::new(0));
    let issues = Arc::new(Issues::with_env(&core, Arc::new(Ids { n: n.clone(), clock: clock.clone() })));
    let (mail_clock, mail_ids) = (clock.clone(), n.clone());
    let comms = Arc::new(Comms::with_clock(Box::new(move || mail_clock.now()), Box::new(move || format!("u{}", mail_ids.fetch_add(1, Ordering::SeqCst) + 1))));
    comms.set_tokens(Arc::new(Tokens(golden["tokens"].as_object().unwrap().iter().map(|(id, t)| (t.as_str().unwrap().to_string(), id.clone())).collect())));
    let loop_part = Arc::new(std::sync::OnceLock::new());
    let _ = loop_part.set((core.clone(), comms.clone()));
    comms.set_turn_host(Arc::new(Turns(golden["turns"].as_object().unwrap().iter().map(|(id, t)| (id.clone(), (t["busy"] == true, t["userTurn"] == true))).collect(), loop_part)));
    let desk_clock = clock.clone();
    let desk = SuperDesk::new(issues.clone(), comms.clone(), Arc::new(move || desk_clock.now()));
    desk.attach(&core);
    desk.register(&comms);
    // The issue tools' desk: a handoff with an issue goes through it (ACH-363).
    let tools_clock = clock.clone();
    crate::core_runtime::issue_tools::IssueTools::with_clock(issues.clone(), comms.clone(), Box::new(move || tools_clock.now())).register();
    // The trace's engines, every one installed (its stand-in ENGINE).
    let engine = json!({ "available": true, "path": "/usr/bin/false", "version": "0.0.0" });
    core.presentation.set_engines_for_test(json!({ "claude": engine, "codex": engine, "orcacode": engine, "antigravity": engine })).await;
    // The core makes an agent's id at random: each made here is named by the trace's id from then on.
    let mut ids: Vec<(String, String)> = Vec::new();
    let mut parted = false;
    let named = |text: String, ids: &[(String, String)]| ids.iter().fold(text, |t, (ours, theirs)| t.replace(ours, theirs));
    for (i, step) in golden["steps"].as_array().unwrap().iter().enumerate() {
        let (label, out) = if let Some(user) = step["user"].as_str() {
            let out = if user == "answer" {
                // The user's answer (manager.ts answerSuper, ACH-343's route) on the trace's clock. Its own
                // answer is the user's view, whose version names the run: only the files are compared.
                issues.store.answer(step["ask"].as_str().unwrap(), step["answer"].as_str(), clock.now()).unwrap();
                issues.publish(&core).await.unwrap();
                // answerSuper then sends the SuperAgent the answer as a user turn: its entry takes an id, and
                // mail starts it a fresh budget (mailbox.userTask). In the core that is the turn loop's (the
                // answered hook, ACH-405), so both are done here.
                n.fetch_add(1, Ordering::SeqCst);
                comms.mail_user_task("s9");
                step["out"].clone()
            } else if user == "clock" {
                clock.set(clock.now() + step["advanceMs"].as_f64().unwrap());
                json!({ "ok": { "now": clock.now() } })
            } else if user == "stop" {
                // The user's stop (manager.ts stop, the turn loop's in the core): mail ends its
                // collaborations, and the agent waits for the user's yes.
                let agent = step["agent"].as_str().unwrap();
                comms.with_mail(&core, |m, cx| m.stop(cx, agent)).await;
                // Its claims and reviews go back to the queue (manager.ts freeClaimsOf, ACH-131).
                let by = podcode_core::superstore::Actor::Podcode;
                let holds = |g: &podcode_core::superstore::Issue| g.get("claim").and_then(|c| c.get("agentId")).and_then(Value::as_str) == Some(agent);
                issues.store.free_claims(&holds, "stopped", clock.now(), &by).unwrap();
                issues.store.free_reviews(&|r, _| r.get("agentId").and_then(Value::as_str) == Some(agent), "review stopped", clock.now(), &by).unwrap();
                issues.publish(&core).await.unwrap();
                // The interrupted turn's entry takes an id; in the core that is the turn loop's (ACH-405).
                n.fetch_add(1, Ordering::SeqCst);
                let mut store = core.store.lock().await;
                let stopped = store.agent_mut(agent).unwrap();
                js::set(stopped, "stoppedByUser", json!(true));
                // Its interrupted turn ends: the turn loop's status for it.
                js::set(stopped, "status", json!("idle"));
                js::set(stopped, "activity", json!(""));
                store.save();
                json!({ "ok": {} })
            } else if user == "walkthrough" {
                // A demo an agent published (create_walkthrough), in its home.
                let dir = data.join("agents").join(step["agent"].as_str().unwrap()).join("walkthroughs").join(step["id"].as_str().unwrap());
                std::fs::create_dir_all(&dir).unwrap();
                std::fs::write(dir.join("walkthrough.json"), jsjson::to_string(&step["walkthrough"])).unwrap();
                json!({ "ok": {} })
            } else if user == "entry" {
                // A line the turn loop would write (store.appendEntry), for a transcript read to show.
                let entry = &step["entry"];
                std::fs::create_dir_all(data.join("transcripts")).unwrap();
                let path = data.join("transcripts").join(format!("{}.jsonl", entry["agentId"].as_str().unwrap()));
                let mut text = std::fs::read_to_string(&path).unwrap_or_default();
                text.push_str(&format!("{}\n", jsjson::to_string(entry)));
                std::fs::write(&path, text).unwrap();
                json!({ "ok": {} })
            } else if user == "settings" {
                core.update_settings(step["patch"].clone()).await.unwrap();
                json!({ "ok": {} })
            } else {
                // The caller's turn as another source would start it (a wake-up): the trace's stand-in.
                let mut store = core.store.lock().await;
                let agent = store.agent_mut(step["agent"].as_str().unwrap()).unwrap();
                js::set(agent.get_mut("currentTask").unwrap(), "source", step["source"].clone());
                store.save();
                json!({ "ok": {} })
            };
            (format!("step {i}: the user's {user}"), out)
        } else {
            // A transcript read: the transcripts as the trace's turn loop wrote them (ACH-405's part).
            for (name, text) in step["transcripts"].as_object().into_iter().flatten() {
                std::fs::create_dir_all(data.join("transcripts")).unwrap();
                std::fs::write(data.join("transcripts").join(name), text.as_str().unwrap()).unwrap();
            }
            let out = match comms.comms_call(&core, Some(issues.clone()), step["token"].as_str().unwrap(), &step["tool"], &step["args"]).await {
                Ok(v) => {
                    if let (Some(ours), Some(theirs)) = (v["created"]["id"].as_str(), step["out"]["ok"]["created"]["id"].as_str()) {
                        ids.push((ours.to_string(), theirs.to_string()));
                    }
                    json!({ "ok": serde_json::from_str::<Value>(&named(jsjson::to_string(&v), &ids).replace(&json_path(&root), "<ROOT>")).unwrap() })
                }
                Err(e) => json!({ "status": e.status, "error": e.message }),
            };
            (format!("step {i}: {} {}", step["caller"], step["tool"]), out)
        };
        assert_eq!(jsjson::to_string(&out), jsjson::to_string(&step["out"]), "{label}: the answer");
        core.flush().await.unwrap();
        let (have, want) = (serde_json::from_str::<Value>(&named(jsjson::to_string(&files(&data, &root)), &ids)).unwrap(), &step["files"]);
        parted |= step["tool"] == "create_agent";
        if parted {
            // Past the agents' random ids the counters part: the agents and the newest Decisions entry
            // (but for its own id) are compared, not the files' ids.
            assert_eq!(jsjson::to_string(&have["state"]["agents"]), jsjson::to_string(&want["state"]["agents"]), "{label}: the agents");
            let newest = |files: &Value| {
                let log: Value = serde_json::from_str(files["super.json"].as_str().unwrap_or("{}")).unwrap_or(Value::Null);
                let mut entry = log["log"][0].clone();
                if let Some(e) = entry.as_object_mut() { e.remove("id"); }
                jsjson::to_string(&entry)
            };
            assert_eq!(newest(&have), newest(want), "{label}: the newest Decisions entry");
            continue;
        }
        for part in ["super.json", "issues.json", "state"] {
            let (a, b) = (jsjson::to_string(&have[part]), jsjson::to_string(&want[part]));
            if a != b {
                let at = a.chars().zip(b.chars()).take_while(|(x, y)| x == y).count();
                let around = |s: &str| s.chars().skip(at.saturating_sub(200)).take(500).collect::<String>();
                panic!("{label}: {part} differs at {at}\n rust: {}\n   ts: {}", around(&a), around(&b));
            }
        }
    }
}

/// A user task the turn loop was asked to start: agent, text, prompt, task, channel.
type UserTask = (String, String, String, Value, Value);
/// What the answer hook asks of the turn loop.
#[derive(Default)]
struct UserTasks(std::sync::Mutex<Vec<UserTask>>);
impl TurnHost for UserTasks {
    fn start_user_task(&self, agent: &str, text: &str, prompt: &str, task: Value, channel: Value, _images: &[Value], _mentions: Option<&Value>) -> Result<(), String> {
        self.0.lock().unwrap().push((agent.into(), text.into(), prompt.into(), task, channel));
        Ok(())
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_users_answer_comes_back_to_the_super_agent_as_its_task() {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().join(".podcode");
    std::fs::create_dir_all(&data).unwrap();
    let agent = |id: &str, name: &str, role: &str| json!({ "id": id, "name": name, "role": role, "engine": "claude", "status": "idle", "autonomy": "full", "instructions": "" });
    std::fs::write(data.join("state.json"), jsjson::to_string(&json!({ "agents": [agent("a1", "Ada", "dev"), agent("s9", "SuperAgent", "super")], "projects": [], "messages": [], "conversations": [] }))).unwrap();
    let core = Runtime::boot(&data, vec![]).unwrap();
    let comms = Arc::new(Comms::default());
    let tasks = Arc::new(UserTasks::default());
    comms.set_turn_host(tasks.clone());
    let hooks = Answers { core: Arc::downgrade(&core), comms };
    let ask = json!({ "id": "abc12345", "question": "Keep the fixture?" });
    super::super::issues::IssueHooks::answered(&hooks, &ask, &format!("Keep it {}", "until the checks finish ".repeat(20)));
    for _ in 0..100 {
        if !tasks.0.lock().unwrap().is_empty() { break; }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    let calls = tasks.0.lock().unwrap().clone();
    assert_eq!(calls.len(), 1, "one turn for the SuperAgent");
    let (to, text, prompt, task, channel) = &calls[0];
    let answer = format!("Keep it {}", "until the checks finish ".repeat(20));
    assert_eq!(to, "s9");
    assert_eq!(text, &answer, "the transcript keeps only the user's words");
    assert_eq!(prompt, &format!("Answer to your question \"Keep the fixture?\" (question abc12345): {answer}\n\nIf this answer approves something or sets a rule worth keeping, record it with decision_add (decided_by \"You\", links [\"ask:abc12345\"]); otherwise do not."));
    assert_eq!(task, &json!({ "summary": js::clip(&answer, 280), "source": "user" }));
    assert!(js::len(task["summary"].as_str().unwrap()) <= 283 && task["summary"].as_str().unwrap().ends_with("..."), "a long answer's summary is clipped");
    assert_eq!(channel, &Value::Null, "not from a channel");
}

#[tokio::test]
async fn costly_work_checks_daily_spend_only_for_autonomous_tasks() {
    let dir = tempfile::tempdir().unwrap();
    let issues = Arc::new(crate::core_runtime::issues::IssuesService::default());
    let mail = Arc::new(crate::core_runtime::comms::CommsService::new(issues.clone()));
    let core = Runtime::boot(dir.path(), vec![issues.clone(), mail.clone()]).unwrap();
    let at = chrono::Utc::now().with_timezone(&podcode_core::localtime::process_zone());
    let now = at.timestamp_millis() as f64;
    let desk = SuperDesk::new(issues.issues().unwrap(), mail.comms().unwrap(), Arc::new(move || now));
    let mut store = core.store.lock().await;
    let mut settings = store.settings().clone();
    settings.insert("superDailyBudgetUsd".into(), json!(1));
    store.replace_settings(settings);
    drop(store);
    desk.issues.store.add_autonomous_cost(1.0, &at).unwrap();
    // No matching target: operations that clear the budget gate must still check the agent.
    for (kind, source, blocked) in [("costly", "system", true), ("costly", "user", false), ("merge", "system", false)] {
        let args = json!({"kind":kind,"summary":"Run the checks","agent":"Missing","why":"Verify this","task":"Test."});
        let caller = json!({"id":"s","role":"super","currentTask":{"source":source}});
        let err = desk.take_action(&core, &caller, args.as_object().unwrap()).await.unwrap_err();
        if blocked {
            assert_eq!(err.status, 409);
            assert!(err.message.starts_with("Today's budget is used."));
        } else {
            assert_eq!(err.status, 404, "{}",err.message);
        }
    }
}

#[tokio::test]
async fn agent_removal_requires_the_right_approval_and_keeps_the_files() {
    let dir = tempfile::tempdir().unwrap();
    let issues = Arc::new(crate::core_runtime::issues::IssuesService::default());
    let mail = Arc::new(crate::core_runtime::comms::CommsService::new(issues.clone()));
    let turns = Arc::new(crate::core_runtime::turns::TurnsService::new(mail.clone(), issues.clone()));
    let core = Runtime::boot(dir.path(), vec![issues.clone(), mail.clone(), turns]).unwrap();
    let comms = mail.comms().unwrap();
    let desk = SuperDesk::new(issues.issues().unwrap(), comms.clone(), Arc::new(|| 5000.0));
    desk.attach(&core);
    let caller = json!({"id":"s","role":"super","name":"Boss","currentTask":{"source":"system"}});
    {
        let mut store = core.store.lock().await;
        let mut settings = store.settings().clone();
        settings.insert("superAskFirst".into(), json!({"removeUserAgents":true}));
        store.replace_settings(settings);
        store.set_agent(caller.clone());
        for (id, name, creator) in [("a","Ada","user"),("b","Bo","user"),("i","Ivy","super")] {
            store.set_agent(json!({"id":id,"name":name,"role":"tester","engine":"claude","createdBy":creator}));
        }
    }
    let home = dir.path().join("agents/i");
    std::fs::create_dir_all(&home).unwrap();
    std::fs::write(home.join("soul.md"), "kept").unwrap();
    let remove = |name: &str| json!({"kind":"remove_user_agent","agent":name,"summary":format!("Remove {name}"),"why":"Testing done."});
    let mut ada = remove("Ada");
    assert_eq!(desk.take_action(&core, &caller, ada.as_object().unwrap()).await.unwrap_err().status, 409);
    let ivy = remove("Ivy");
    let actual = comms.turns();
    comms.set_turn_host(Arc::new(Turns(HashMap::from([("i".into(), (true, false))]), Arc::default())));
    assert_eq!(desk.take_action(&core, &caller, ivy.as_object().unwrap()).await.unwrap_err().status, 409);
    assert!(home.exists());
    comms.set_turn_host(actual);
    let removed = desk.take_action(&core, &caller, ivy.as_object().unwrap()).await.unwrap();
    assert_eq!(removed["verdict"], "act");
    assert_eq!(removed["receipt"], json!({"removed":{"id":"i","name":"Ivy"}}));
    assert!(core.store.lock().await.agent("i").is_none());
    let archive = std::fs::read_dir(dir.path().join("archive/agents")).unwrap().next().unwrap().unwrap().path();
    assert_eq!(std::fs::read_to_string(archive.join("soul.md")).unwrap(), "kept");
    let view = desk.issues.store.view(Some("s")).unwrap();
    assert_eq!(view["log"][0]["noUndo"], "The agent is removed (its files are kept).");
    let question = json!({"question":"Remove Ada?","options":["Yes","No"],"for_action":{"kind":"remove_user_agent","target":"Ada"}});
    let ask = desk.ask_user(&core,&caller,question.as_object().unwrap()).await.unwrap()["asked"].clone();
    desk.issues.store.answer(ask["id"].as_str().unwrap(), ask["options"][0].as_str(), 5000.0).unwrap();
    ada["approved_ask_id"] = ask["id"].clone();
    let mut wrong = ada.clone();
    wrong["agent"] = json!("Bo");
    wrong["target"] = json!("Ada");
    assert_eq!(desk.take_action(&core,&caller,wrong.as_object().unwrap()).await.unwrap_err().status, 409);
    assert!(core.store.lock().await.agent("b").is_some());
    assert_eq!(desk.take_action(&core,&caller,ada.as_object().unwrap()).await.unwrap()["verdict"], "ask");
    assert!(core.store.lock().await.agent("a").is_none());
    assert!(desk.issues.store.view(Some("s")).unwrap()["asks"][0]["consumedAt"].is_number());
}

#[path = "ach560_asks.rs"]
mod ach560_asks;

/// ACH-576 (manager.ts addIssue): an issue the user added is news for the SuperAgent's next update,
/// under its own key, with the time it came; a second note for the same issue replaces the first.
#[tokio::test(flavor = "multi_thread")]
async fn an_issue_the_user_added_is_noted_for_the_super_agents_next_update() {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().join(".podcode");
    std::fs::create_dir_all(&data).unwrap();
    std::fs::write(data.join("state.json"), jsjson::to_string(&json!({ "agents": [{ "id": "s9", "name": "SuperAgent", "role": "super", "engine": "claude", "status": "idle" }], "projects": [] }))).unwrap();
    let core = Runtime::boot(&data, vec![]).unwrap();
    let hooks = Answers { core: Arc::downgrade(&core), comms: Arc::new(Comms::default()) };
    let before = wall_ms();
    let added = |text: &str| json!({ "agentId": "user", "key": "issue:i1", "text": format!("The user added an issue: \"{text}\"") });
    super::super::issues::IssueHooks::issue_added(&hooks, &added("Write the release notes"));
    let pending = || async { core.store.lock().await.super_pending().to_vec() };
    for _ in 0..100 {
        if !pending().await.is_empty() { break; }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    let notes = pending().await;
    assert_eq!(notes.len(), 1, "{notes:?}");
    assert_eq!((&notes[0]["agentId"], &notes[0]["key"], &notes[0]["text"]), (&json!("user"), &json!("issue:i1"), &json!("The user added an issue: \"Write the release notes\"")));
    assert!(notes[0]["at"].as_f64().is_some_and(|at| at >= before), "{notes:?}");
    super::super::issues::IssueHooks::issue_added(&hooks, &added("Write the release notes, reworded"));
    for _ in 0..100 {
        if pending().await.first().is_some_and(|n| n["text"].as_str().unwrap_or("").contains("reworded")) { break; }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    assert_eq!(pending().await.len(), 1, "the same key replaces its older note");
}

/// ACH-576 (watcher.noteHeld): mail the SuperAgent's limits held is kept by message, its newest reason,
/// until its update tells it.
#[test]
fn held_mail_is_kept_by_message_until_the_update_tells_it() {
    let dir = tempfile::tempdir().unwrap();
    let core = Runtime::boot(dir.path(), vec![]).unwrap();
    let issues = Issues::new(&core);
    assert!(issues.held().is_empty());
    issues.note_held("m1", "wake-ups are off");
    issues.note_held("m2", "quiet hours");
    issues.note_held("m1", "the daily budget is used");
    assert_eq!(issues.held(), vec![("m1".to_string(), "the daily budget is used".to_string()), ("m2".to_string(), "quiet hours".to_string())]);
    issues.clear_held();
    assert!(issues.held().is_empty());
}
