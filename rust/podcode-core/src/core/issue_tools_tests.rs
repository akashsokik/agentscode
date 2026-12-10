//! The issue tools' tests (ACH-363): the TypeScript manager's trace (tests/coreIssueToolsGolden.test.ts)
//! replayed byte for byte through the core's /api/comms dispatch, and two claims racing for one issue.

use super::*;
use crate::core_runtime::comms::{CommsTokens, TurnHost};
use podcode_core::superstore::Env;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};

/// The turn loop's part as the TypeScript trace had it: who was in a turn, and whose was the user's.
struct Turns(HashMap<String, (bool, bool)>);
impl TurnHost for Turns {
    fn busy(&self, agent: &str) -> bool {
        self.0.get(agent).is_some_and(|t| t.0)
    }
    fn in_user_turn(&self, agent: &str) -> bool {
        self.0.get(agent).is_some_and(|t| t.1)
    }
    fn user_turn(&self, agent: &str) -> bool {
        self.in_user_turn(agent)
    }
}

struct Tokens(HashMap<String, String>);
impl CommsTokens for Tokens {
    fn agent_for(&self, token: &str) -> Option<(String, bool)> {
        self.0.get(token).map(|id| (id.clone(), false))
    }
}

/// One counter for every id, as the trace's patched randomUUID: `u1`, `u2`, ...
struct Ids {
    n: Arc<AtomicUsize>,
    now: f64,
}
impl Env for Ids {
    fn now_ms(&self) -> f64 {
        self.now
    }
    fn uuid(&self) -> String {
        format!("u{}", self.n.fetch_add(1, Ordering::SeqCst) + 1)
    }
}

fn json_path(root: &str) -> String {
    let quoted = serde_json::to_string(root).unwrap();
    quoted[1..quoted.len() - 1].to_string()
}

/// JSON text with the run's folder as `<ROOT>`, and on Windows `/` for each separator (ACH-372).
fn unix_paths(text: &str, root: &str) -> String {
    let text = text.replace(&json_path(root), "<ROOT>");
    if cfg!(windows) { text.replace("\\\\", "/") } else { text }
}

/// PRJ's folder: the trace's repository, built by the same git commands with the same fixed identity
/// and date, so its commits have the same SHAs.
fn repository(root: &str, golden: &Value) {
    let app = Path::new(root).join("app");
    std::fs::create_dir_all(&app).unwrap();
    std::fs::create_dir_all(Path::new(root).join("other")).unwrap();
    let config = Path::new(root).join("gitconfig");
    std::fs::write(&config, "").unwrap();
    for args in golden["repo"].as_array().unwrap() {
        let args: Vec<&str> = args.as_array().unwrap().iter().map(|a| a.as_str().unwrap()).collect();
        let mut git = std::process::Command::new("git");
        git.args(&args).current_dir(&app).env("GIT_CONFIG_GLOBAL", &config).env("GIT_CONFIG_NOSYSTEM", "1");
        for (k, v) in golden["gitEnv"].as_object().unwrap() {
            git.env(k, v.as_str().unwrap());
        }
        let status = git.output().unwrap();
        assert!(status.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&status.stderr));
    }
}

/// A home seeded with the trace's start files, its core booted with no services.
fn seeded(golden: &Value) -> (tempfile::TempDir, String, Arc<Runtime>) {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_str().unwrap().to_string();
    repository(&root, golden);
    let data = Path::new(&root).join(".podcode");
    for (rel, text) in golden["start"].as_object().unwrap() {
        let file = data.join(rel);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, text.as_str().unwrap().replace("<ROOT>", &json_path(&root))).unwrap();
    }
    let core = Runtime::boot(&data, vec![]).unwrap();
    (dir, root, core)
}

/// The files the trace records, as written now, with the run's folder as `<ROOT>`.
fn written(root: &str) -> Map<String, Value> {
    let data = Path::new(root).join(".podcode");
    let mut out = Map::new();
    for name in ["state.json", "super.json", "issues.json"] {
        if let Ok(text) = std::fs::read_to_string(data.join(name)) {
            out.insert(name.into(), json!(unix_paths(&text, root)));
        }
    }
    if let Ok(entries) = std::fs::read_dir(data.join("transcripts")) {
        let mut names: Vec<String> = entries.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).filter(|n| n.ends_with(".jsonl")).collect();
        names.sort();
        for name in names {
            let text = std::fs::read_to_string(data.join("transcripts").join(&name)).unwrap();
            out.insert(format!("transcripts/{name}"), json!(unix_paths(&text, root)));
        }
    }
    out
}

/// state.json without what the issues' updates feed writes (manager.ts issueFeed, run by publishSuper:
/// each agent's issueUpdates and ledUpdates, the holder's and reviewer's heldNotes, and its notes for the
/// SuperAgent in superPending, keyed `issue-feed:`). The feed is not one of these tools: in the core it runs
/// from Issues' `changed` hook, which no slice implements yet, so those fields are left out here.
fn without_feed(text: &str) -> String {
    let Ok(mut state) = serde_json::from_str::<Value>(text) else { return text.to_string() };
    // The feed's notes for the SuperAgent (watcher.note, keys `issue-feed:`); a review's pass note stays.
    if let Some(pending) = state.get_mut("superPending").and_then(Value::as_array_mut) {
        pending.retain(|e| !e.get("key").and_then(Value::as_str).is_some_and(|k| k.starts_with("issue-feed:")));
    }
    if let Some(agents) = state.get_mut("agents").and_then(Value::as_array_mut) {
        for agent in agents {
            if let Some(a) = agent.as_object_mut() {
                a.shift_remove("issueUpdates");
                a.shift_remove("ledUpdates");
                a.shift_remove("heldNotes");
            }
        }
    }
    jsjson::to_string(&state)
}

fn golden() -> Value {
    let file = concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fixtures/issues/core-issue-tools-golden.json");
    serde_json::from_str(&std::fs::read_to_string(file).expect("the issue tools golden (tests/coreIssueToolsGolden.test.ts writes it)")).unwrap()
}

/// The trace's home with the issue tools registered on its /api/comms, its clock the trace's and its ids
/// counted on from `ids` (the trace's start from 0, as its patched randomUUID did).
struct Desk {
    _dir: tempfile::TempDir,
    root: String,
    core: Arc<Runtime>,
    issues: Arc<Issues>,
    comms: Arc<Comms>,
}

fn desk(golden: &Value, ids: usize) -> Desk {
    let (dir, root, core) = seeded(golden);
    let now = golden["now"].as_f64().unwrap();
    let ids = Arc::new(AtomicUsize::new(ids));
    let issues = Arc::new(Issues::with_env(&core, Arc::new(Ids { n: ids.clone(), now })));
    let mail_ids = ids.clone();
    let comms = Arc::new(Comms::with_clock(Box::new(move || now), Box::new(move || format!("u{}", mail_ids.fetch_add(1, Ordering::SeqCst) + 1))));
    let tokens = golden["tokens"].as_object().unwrap().iter().map(|(id, t)| (t.as_str().unwrap().to_string(), id.clone())).collect();
    comms.set_tokens(Arc::new(Tokens(tokens)));
    let turns = golden["turns"].as_object().unwrap().iter().map(|(id, t)| (id.clone(), (t["busy"] == true, t["userTurn"] == true))).collect();
    comms.set_turn_host(Arc::new(Turns(turns)));
    IssueTools::with_clock(issues.clone(), comms.clone(), Box::new(move || now)).register();
    Desk { _dir: dir, root, core, issues, comms }
}

#[tokio::test]
async fn the_issue_tools_replay_the_typescript_managers_trace_byte_for_byte() {
    let golden = golden();
    let Desk { root, core, issues, comms, .. } = &desk(&golden, 0);
    let (root, core) = (root.as_str(), core.clone());
    for (i, step) in golden["steps"].as_array().unwrap().iter().enumerate() {
        let out = match comms.comms_call(&core, Some(issues.clone()), step["token"].as_str().unwrap(), &step["tool"], &step["args"]).await {
            Ok(v) => json!({ "ok": serde_json::from_str::<Value>(&unix_paths(&jsjson::to_string(&v), root)).unwrap() }),
            Err(e) => json!({ "status": e.status, "error": e.message }),
        };
        let label = format!("step {i}: {} {}", step["caller"], step["tool"]);
        assert_eq!(jsjson::to_string(&out), jsjson::to_string(&step["out"]), "{label}: the answer");
        core.flush().await.unwrap();
        let want = step["files"].as_object().unwrap();
        let have = written(root);
        for (name, text) in want {
            let (a, b) = (have.get(name).and_then(Value::as_str).unwrap_or(""), text.as_str().unwrap_or(""));
            let (a, b) = if name == "state.json" { (without_feed(a), without_feed(b)) } else { (a.to_string(), b.to_string()) };
            let (a, b) = (a.as_str(), b.as_str());
            if a != b {
                let at = a.chars().zip(b.chars()).take_while(|(x, y)| x == y).count();
                let around = |s: &str| s.chars().skip(at.saturating_sub(150)).take(400).collect::<String>();
                panic!("{label}: {name} differs at {at}\n rust: {}\n   ts: {}", around(a), around(b));
            }
        }
        let mut names: Vec<_> = want.keys().collect();
        names.sort();
        let mut have_names: Vec<_> = have.keys().collect();
        have_names.sort();
        assert_eq!(have_names, names, "{label}: the same files");
    }
}

/// issueClaims.test.ts's race through the core: Bo and Cy claim each of twelve new issues at the same
/// moment, on threads of their own. Exactly one wins each, the other is told who holds it, and the issue
/// carries one claim, the winner's.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn two_agents_racing_for_one_issue_exactly_one_wins_it() {
    let golden = golden();
    // Ids past the seeded issues' (u2 to u12, made before the trace's counter started).
    let d = desk(&golden, 1000);
    let token = |who: &str| golden["tokens"][who].as_str().unwrap().to_string();
    let call = |who: &str, tool: &str, args: Value| {
        let (core, issues, comms, token, tool) = (d.core.clone(), d.issues.clone(), d.comms.clone(), token(who), json!(tool));
        tokio::spawn(async move { comms.comms_call(&core, Some(issues), &token, &tool, &args).await })
    };
    let batch: Vec<Value> = (0..12).map(|n| json!({ "ref": format!("r{n}"), "text": format!("Race issue {n}") })).collect();
    let made = call("a1", "create_issues", json!({ "project": "PRJ", "issues": batch })).await.unwrap().expect("Ada files the race's issues");
    let keys: Vec<String> = made["created"].as_array().unwrap().iter().map(|c| c["key"].as_str().unwrap().to_string()).collect();
    assert_eq!(keys.len(), 12);
    for key in &keys {
        let (bo, cy) = (call("b2", "claim_issue", json!({ "issue_id": key })), call("c3", "claim_issue", json!({ "issue_id": key })));
        let (bo, cy) = (bo.await.unwrap(), cy.await.unwrap());
        let won: Vec<&Value> = [&bo, &cy].into_iter().filter_map(|r| r.as_ref().ok()).collect();
        assert_eq!(won.len(), 1, "{key}: one winner ({bo:?} / {cy:?})");
        let lost = [&bo, &cy].into_iter().find_map(|r| r.as_ref().err()).unwrap();
        assert_eq!(lost.status, 409, "{key}: {}", lost.message);
        assert!(lost.message.starts_with(&format!("{key} is claimed by Bo")) || lost.message.starts_with(&format!("{key} is claimed by Cy")), "{key}: the loser is told who holds it: {}", lost.message);
        let winner = won[0]["claimed"]["claim"]["agentId"].as_str().unwrap().to_string();
        let issue = d.issues.store.issues().unwrap().into_iter().find(|i| issue_field(i, "key") == Some(key.as_str())).unwrap();
        assert_eq!(issue_field(&issue, "status"), Some("in_progress"), "{key}");
        assert_eq!(issue_field(&issue, "agentId"), Some(winner.as_str()), "{key}: its agent is the winner");
        assert_eq!(issue["claim"]["agentId"], json!(winner), "{key}: its claim is the winner's");
        let claims = issue["activity"].as_array().map_or(0, |a| a.iter().filter(|e| e["kind"] == "claim").count());
        assert_eq!(claims, 1, "{key}: one claim in its activity");
    }
}

/// manager.ts reviewBarred (Kai's ACH-363 M1): an agent never reviews an issue it built, even a
/// reviewer the user made, whether it holds the claim, claimed it once, or was its assignee.
#[test]
fn a_reviewer_never_reviews_an_issue_it_built() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("state.json"), json!({ "agents": [
        { "id": "r1", "name": "Rex", "role": "reviewer" },
        { "id": "r2", "name": "Ivy", "role": "reviewer" },
        { "id": "r3", "name": "Sam", "role": "reviewer", "createdBy": "super" },
    ] }).to_string()).unwrap();
    let store = Store::open(dir.path()).unwrap();
    let issue = |v: Value| -> Issue { v.as_object().unwrap().clone() };
    let holder = issue(json!({ "key": "ACH-1", "agentId": "r1", "activity": [] }));
    assert_eq!(IssueTools::review_barred(&store, &holder, "r1").as_deref(), Some("Rex built ACH-1"), "the holder");
    assert_eq!(IssueTools::review_barred(&store, &holder, "r2"), None, "another reviewer the user made");
    let claimed_once = issue(json!({ "key": "ACH-2", "activity": [{ "kind": "claim", "to": "r1", "at": 1 }] }));
    assert_eq!(IssueTools::review_barred(&store, &claimed_once, "r1").as_deref(), Some("Rex built ACH-2"), "a past claim");
    let review_claim = issue(json!({ "key": "ACH-3", "activity": [{ "kind": "claim", "to": "r1", "text": "review", "at": 1 }] }));
    assert_eq!(IssueTools::review_barred(&store, &review_claim, "r1"), None, "a review claim is not building it");
    let assigned = issue(json!({ "key": "ACH-4", "activity": [{ "kind": "assignee", "from": "r1", "to": "x", "at": 1 }] }));
    assert_eq!(IssueTools::review_barred(&store, &assigned, "r1").as_deref(), Some("Rex built ACH-4"), "a past assignee");
    assert_eq!(IssueTools::review_barred(&store, &holder, "r3").as_deref(), Some("Sam is not a reviewer the user made (ALL-D1)"));
}
