//! The issues part of the core (ACH-343): the patch against shared/superPatch.ts's golden table, the
//! routes through the front door under core=rust (the contract's flow, routines, an ask, the row
//! actions, and the view's events), and two claims racing for one issue.

use super::*;
use crate::events::NoHooks as NoEventHooks;
use crate::proxy::Front;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const KEY: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

fn temp(name: &str) -> PathBuf {
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    let dir = std::env::temp_dir().join(format!("podcode-core-issues-{name}-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn the_patch_is_the_one_diff_super_makes() {
    let file = Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/core-issues/diff.json");
    let table: Value = serde_json::from_str(&std::fs::read_to_string(file).expect("the superPatch golden (tests/superPatchGolden.test.ts writes it)")).unwrap();
    for case in table.as_array().unwrap() {
        let got = diff_super(&case["previous"], &case["next"]).unwrap_or(Value::Null);
        assert_eq!(serde_json::to_string(&got).unwrap(), serde_json::to_string(&case["patch"]).unwrap(), "{}", case["name"]);
    }
}

/// A data dir with one project (code ACH), the SuperAgent and a teammate, and an open ask.
fn seeded() -> PathBuf {
    let dir = temp("door");
    std::fs::write(dir.join("state.json"), json!({
        "version": 1,
        "projects": [{ "id": "web", "name": "Web", "path": "/p/web", "code": "ACH" }],
        "agents": [
            { "id": "sup", "name": "SuperAgent", "role": "super", "engine": "claude", "status": "idle", "projectIds": null },
            { "id": "ada", "name": "Ada", "role": "dev", "engine": "claude", "status": "idle", "projectIds": ["web"] },
        ],
    }).to_string()).unwrap();
    dir
}

struct Door {
    port: u16,
    core: Arc<Runtime>,
    issues: Arc<Issues>,
    dir: PathBuf,
}

async fn door() -> Door {
    let dir = seeded();
    let service = Arc::new(IssuesService::default());
    let core = Runtime::boot(&dir, vec![service.clone()]).unwrap();
    let issues = service.issues().unwrap();
    // An open ask from the SuperAgent, for the answer route.
    let mut ask = Map::new();
    ask.insert("question".into(), json!("Ship it?"));
    ask.insert("options".into(), json!(["Yes", "No"]));
    issues.store.ask(&ask, 1.0).unwrap();
    let context = crate::family::Context::new(dir.clone(), 1, Some(KEY.into()));
    context.set_core(core.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(crate::proxy::serve(listener, Some(Arc::new(Front { upstream: 1, hooks: Arc::new(NoEventHooks), families: Vec::new(), context }))));
    Door { port, core, issues, dir }
}

/// (status, JSON body).
async fn http(port: u16, method: &str, path: &str, body: Option<Value>) -> (u16, Value) {
    let mut socket = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let text = body.map(|b| b.to_string()).unwrap_or_default();
    let head = format!("{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\nx-podcode-user: {KEY}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{text}", text.len());
    socket.write_all(head.as_bytes()).await.unwrap();
    let mut answer = String::new();
    tokio::time::timeout(std::time::Duration::from_secs(10), socket.read_to_string(&mut answer)).await.expect("an answer in time").unwrap();
    let (head, body) = answer.split_once("\r\n\r\n").unwrap();
    let status = head.split_whitespace().nth(1).unwrap().parse().unwrap();
    assert!(head.to_ascii_lowercase().contains("x-podcode-core: rust"), "the core answered: {head}");
    (status, serde_json::from_str(body).unwrap_or(Value::Null))
}

fn texts(view: &Value) -> Vec<String> {
    view["issues"].as_array().unwrap().iter().map(|g| g["text"].as_str().unwrap().to_string()).collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn the_user_manages_issues_over_http_as_the_contract_has_it() {
    let door = door().await;
    let (_, mut events) = door.core.hub.join(None);
    let base = "/api/super/issues";
    assert_eq!(http(door.port, "POST", base, Some(json!({ "text": "First", "projectId": null }))).await.0, 200);
    let (status, two) = http(door.port, "POST", base, Some(json!({ "text": "Second", "projectId": "web" }))).await;
    assert_eq!(status, 200);
    let keys: Vec<&str> = two.as_object().unwrap().keys().map(String::as_str).collect();
    assert_eq!(keys, ["agentId", "asks", "log", "issues", "routines", "held", "issueActions", "version"], "the view in manager.ts's key order");
    assert_eq!(two["agentId"], "sup");
    assert_eq!(two["issueActions"], json!(["retry", "release", "cancel"]));
    let second = two["issues"].as_array().unwrap().iter().find(|g| g["text"] == "Second").unwrap().clone();
    assert_eq!((second["projectId"].clone(), second["by"].clone(), second["key"].clone()), (json!("web"), json!("user"), json!("ACH-1")));
    let id = second["id"].as_str().unwrap().to_string();
    assert_eq!(http(door.port, "POST", base, Some(json!({ "text": "" }))).await.0, 400);
    assert_eq!(http(door.port, "POST", base, Some(json!({ "text": 5 }))).await, (400, json!({ "error": "Say what the issue is." })));
    assert_eq!(http(door.port, "POST", base, Some(json!({ "text": "X", "projectId": "nope" }))).await, (404, json!({ "error": "No project with that id." })));
    let (_, moved) = http(door.port, "POST", &format!("{base}/{id}/move"), Some(json!({ "to": 0 }))).await;
    assert_eq!(texts(&moved), ["Second", "First"]);
    assert_eq!(http(door.port, "POST", &format!("{base}/{id}/move"), Some(json!({ "to": "top" }))).await, (400, json!({ "error": "Give the place to move it to, 0 first." })));
    let (_, edited) = http(door.port, "PATCH", &format!("{base}/{id}"), Some(json!({ "text": "Second, reworded", "status": "blocked" }))).await;
    assert_eq!(edited["issues"][0]["text"], "Second, reworded");
    assert_eq!(edited["issues"][0]["status"], "needs_you", "the old name blocked is read as Needs you");
    let (_, prioritized) = http(door.port, "PATCH", &format!("{base}/{id}"), Some(json!({ "priority": "urgent", "dueDate": "2026-11-20", "labels": ["UI", "ui", "issues"] }))).await;
    assert_eq!((prioritized["issues"][0]["priority"].clone(), prioritized["issues"][0]["labels"].clone()), (json!("urgent"), json!(["ui", "issues"])));
    for bad in [json!({ "priority": "asap" }), json!({ "dueDate": "2026-02-30" }), json!({ "labels": "ui" }), json!({ "status": "someday" }), json!({ "text": 1 }), json!({ "assignee": "nobody" })] {
        assert_eq!(http(door.port, "PATCH", &format!("{base}/{id}"), Some(bad.clone())).await.0, 400, "{bad}");
    }
    let (_, assigned) = http(door.port, "PATCH", &format!("{base}/{id}"), Some(json!({ "assignee": "ada" }))).await;
    assert_eq!(assigned["issues"][0]["agentId"], "ada");
    // The old super/goals name went at R14 (ACH-579): an unknown route now, and nothing is added.
    assert_eq!(http(door.port, "POST", "/api/super/goals", Some(json!({ "text": "Third" }))).await.0, 404);
    assert_eq!(http(door.port, "POST", base, Some(json!({ "text": "Third" }))).await.0, 200);
    let (status, left) = http(door.port, "DELETE", &format!("{base}/{id}"), None).await;
    assert_eq!(status, 200);
    assert_eq!(texts(&left), ["First", "Third"]);
    assert!(left.get("version").is_none(), "removeIssue answers the view without its version, as TypeScript does");
    assert_eq!(left["log"][0]["tool"], "remove_issue", "the removal is in the decision log, for Undo");
    assert_eq!(left["log"][0]["summary"], "You removed the issue \"Second, reworded\"");
    assert_eq!(http(door.port, "DELETE", &format!("{base}/{id}"), None).await.0, 404);
    // The window followed every change: the first send is the whole view, the rest are patches, each from the last.
    let now = http(door.port, "GET", "/api/super", None).await.1;
    let mut version = String::new();
    let mut view = Value::Null;
    while let Ok(frame) = events.try_recv() {
        let event: Value = serde_json::from_str(&frame).unwrap();
        match event["type"].as_str().unwrap() {
            "super" => { view = event["super"].clone(); version = view["version"].as_str().unwrap().to_string(); }
            "superPatch" => {
                assert_eq!(event["from"].as_str().unwrap(), version, "each patch builds on the last");
                let (run, n) = event["from"].as_str().unwrap().split_once(':').unwrap();
                let (to_run, to_n) = event["to"].as_str().unwrap().split_once(':').unwrap();
                assert_eq!(run, to_run, "one run");
                assert_eq!(to_n.parse::<u64>().unwrap(), n.parse::<u64>().unwrap() + 1, "each patch is the next version");
                version = event["to"].as_str().unwrap().to_string();
                for (key, change) in event["patch"].as_object().unwrap() {
                    if let Some(upsert) = change.get("upsert") {
                        let mut items: Vec<Value> = view[key].as_array().unwrap().clone();
                        for item in upsert.as_array().unwrap() {
                            match items.iter().position(|i| i["id"] == item["id"]) { Some(n) => items[n] = item.clone(), None => items.push(item.clone()) }
                        }
                        if let Some(order) = change.get("order") {
                            items = order.as_array().unwrap().iter().map(|id| items.iter().find(|i| &i["id"] == id).unwrap().clone()).collect();
                        }
                        view[key] = Value::Array(items);
                    } else {
                        view[key] = change.clone();
                    }
                }
                view["version"] = json!(version);
            }
            other => panic!("unexpected event {other}"),
        }
    }
    assert_eq!(version, now["version"].as_str().unwrap(), "the window is at the API's version");
    assert_eq!(view, now, "and holds the view the API gives");
    std::fs::remove_dir_all(&door.dir).unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn routines_asks_and_the_row_actions() {
    let door = door().await;
    let (status, added) = http(door.port, "POST", "/api/super/routines", Some(json!({ "name": "Morning brief", "instruction": "Sum up the night", "schedule": { "kind": "daily", "at": "08:30" } }))).await;
    assert_eq!(status, 200, "{added}");
    let routine = added["routines"][0].clone();
    assert_eq!((routine["name"].clone(), routine["enabled"].clone()), (json!("Morning brief"), json!(true)), "the user's routine is on at once");
    let rid = routine["id"].as_str().unwrap().to_string();
    let (_, off) = http(door.port, "PATCH", &format!("/api/super/routines/{rid}"), Some(json!({ "enabled": false }))).await;
    assert_eq!(off["routines"][0]["enabled"], false);
    assert_eq!(http(door.port, "PATCH", &format!("/api/super/routines/{rid}"), Some(json!({ "projectId": "nope" }))).await.0, 404);
    let (_, gone) = http(door.port, "DELETE", &format!("/api/super/routines/{rid}"), None).await;
    assert_eq!(gone["routines"], json!([]));
    assert_eq!(http(door.port, "DELETE", &format!("/api/super/routines/{rid}"), None).await.0, 404);

    let ask = door.issues.store.open_asks().unwrap()[0]["id"].as_str().unwrap().to_string();
    assert_eq!(http(door.port, "POST", &format!("/api/super/asks/{ask}"), Some(json!({ "answer": "   " }))).await, (400, json!({ "error": "Pick an option or write an answer." })));
    assert_eq!(http(door.port, "POST", &format!("/api/super/asks/{ask}"), Some(json!({ "answer": "x".repeat(4001) }))).await, (400, json!({ "error": "That answer is too long." })));
    let (status, answered) = http(door.port, "POST", &format!("/api/super/asks/{ask}"), Some(json!({ "answer": " Yes " }))).await;
    assert_eq!(status, 200, "{answered}");
    assert!(answered["asks"].as_array().unwrap().iter().all(|a| a["id"] != json!(ask) || a.get("answer") == Some(&json!("Yes"))), "{answered}");

    let (_, made) = http(door.port, "POST", "/api/super/issues", Some(json!({ "text": "Row actions", "projectId": "web" }))).await;
    let id = made["issues"][0]["id"].as_str().unwrap().to_string();
    let (status, cancelled) = http(door.port, "POST", &format!("/api/super/issues/{id}/cancel"), None).await;
    assert_eq!(status, 200, "{cancelled}");
    assert_eq!(cancelled["issues"][0]["status"], "canceled", "the store's spelling (shared/issues.ts ISSUE_STATUSES)");
    assert_eq!(http(door.port, "POST", "/api/super/issues/no-such/retry", None).await.0, 404);
    // What another slice owns is still the core's 503.
    assert_eq!(http(door.port, "POST", "/api/super", Some(json!({}))).await, (503, json!({ "error": "core route not ported" })));
    std::fs::remove_dir_all(&door.dir).unwrap();
}

/// Two agents claim one issue at the same moment: the claim is one command inside the store, so
/// exactly one wins (PLAN.md R11b).
#[test]
fn two_claims_racing_for_one_issue_one_wins() {
    let dir = seeded();
    let core = Runtime::boot(&dir, vec![]).unwrap();
    let issues = Arc::new(Issues::new(&core));
    for round in 0..20 {
        let issue = issues.store.add_issue(&NewIssue { text: json!(format!("Race {round}")), project_id: None, by_user: true, title: None, status: None, priority: None, due_date: None, labels: None, parent_id: None }, 1.0).unwrap();
        let id = issue["id"].as_str().unwrap().to_string();
        let barrier = Arc::new(std::sync::Barrier::new(2));
        let racers: Vec<_> = ["ada", "bo"].into_iter().map(|agent| {
            let (issues, barrier, id) = (issues.clone(), barrier.clone(), id.clone());
            std::thread::spawn(move || {
                let any = |_: &podcode_core::superstore::Issue| true;
                let name = |a: &str| a.to_uppercase();
                let check = podcode_core::superstore::ClaimCheck { in_scope: &any, name_of: &name, role: Some("dev"), reviews: false };
                barrier.wait();
                issues.store.claim_issue(&id, agent, &check, 2.0).map(|_| agent)
            })
        }).collect();
        let results: Vec<_> = racers.into_iter().map(|t| t.join().unwrap()).collect();
        let winners: Vec<&str> = results.iter().filter_map(|r| r.as_ref().ok().copied()).collect();
        assert_eq!(winners.len(), 1, "round {round}: exactly one claim wins: {results:?}");
        assert_eq!(issues.store.issue(&id).unwrap()["agentId"], json!(winners[0]), "and the issue names the winner");
    }
    std::fs::remove_dir_all(&dir).unwrap();
}

fn copy_home(src: &Path, dst: &Path) {
    std::fs::create_dir_all(dst).unwrap();
    for entry in std::fs::read_dir(src).unwrap().flatten() {
        let to = dst.join(entry.file_name());
        if entry.path().is_dir() { copy_home(&entry.path(), &to) } else { std::fs::copy(entry.path(), &to).unwrap(); }
    }
}

/// Homes from before issue keys, one also from before project codes (tests/contract/homes): booted,
/// each issue is keyed by its project's code, as TypeScript keys them (homes.test.ts), never ALL- for
/// want of codes the core had not read yet (ACH-380).
#[tokio::test]
async fn issues_from_before_keys_take_their_projects_codes() {
    for era in ["2026-11-09", "2026-11-12"] {
        let dir = temp("keys");
        copy_home(&Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/contract/homes").join(era), &dir);
        let service = Arc::new(IssuesService::default());
        let _core = Runtime::boot(&dir, vec![service.clone()]).unwrap();
        let issues = service.issues().unwrap().store.issues().unwrap();
        let mut keys: Vec<String> = issues.iter().map(|i| format!("{}:{}", i["key"].as_str().unwrap_or_default(), i["status"].as_str().unwrap_or_default())).collect();
        keys.sort();
        assert_eq!(keys, ["ALL-1:done", "API-1:todo", "WEB-1:todo"], "{era}");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
