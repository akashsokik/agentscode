use super::*;
use podcode_core::refs::writer::RefFiles;
use std::fs;

#[tokio::test]
async fn removing_a_lead_preserves_unread_updates_and_names_the_former_lead_once() {
    let dir = tempfile::tempdir().unwrap();
    let core = Runtime::boot(dir.path(), vec![]).unwrap();
    {
        let mut store = core.store.lock().await;
        store.set_project(json!({"id":"p","name":"App","path":dir.path().join("app"),"leadId":"dee"}));
        store.set_agent(json!({"id":"boss","name":"Boss","role":"super","engine":"codex"}));
        store.set_agent(json!({"id":"dee","name":"Dee","role":"lead","engine":"codex","projectIds":null,
            "issueUpdates":["Personal","App news"], "ledUpdates":[{"projectId":"p","text":"App news"}]}));
    }
    remove_agent(&core, "dee", "keep").await.unwrap();
    core.flush().await.unwrap();
    let reopened = Runtime::boot(dir.path(), vec![]).unwrap();
    let store = reopened.store.lock().await;
    assert!(store.project("p").unwrap().get("leadId").is_none());
    assert!(store.agent("dee").is_none());
    let pending = store.super_pending();
    assert_eq!(pending.len(), 2);
    assert_eq!(pending[0]["key"], "lead-cleared:p");
    assert!(pending[0]["text"].as_str().unwrap().starts_with("Dee led App and was removed."));
    assert!(pending[1]["key"].as_str().unwrap().starts_with("lead-update:dee:"));
    assert_eq!(pending[1]["text"], "App news");
}

/// deriveCode against what TypeScript gives (fixtures/core-lifecycle/derive-code.json, written by
/// tests/deriveCodeGolden.test.ts).
#[test]
fn derive_code_matches_typescript() {
    let file = Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/core-lifecycle/derive-code.json");
    let cases: Value = serde_json::from_str(&fs::read_to_string(file).unwrap()).unwrap();
    for case in cases.as_array().unwrap() {
        let dir = tempfile::tempdir().unwrap();
        for (rel, body) in case["files"].as_object().unwrap() {
            let full = dir.path().join(rel);
            fs::create_dir_all(full.parent().unwrap()).unwrap();
            fs::write(full, body.as_str().unwrap()).unwrap();
        }
        let taken: HashSet<String> = case["taken"].as_array().unwrap().iter().map(|c| c.as_str().unwrap().into()).collect();
        let files = RefFiles::new(dir.path());
        let got = derive_code(case["name"].as_str().unwrap(), case["path"].as_str().unwrap(), &taken, Some(&files)).unwrap_or_else(|e| format!("error: {e}"));
        assert_eq!(got, case["code"].as_str().unwrap(), "{case}");
    }
}

/// What Node's path.resolve gives for a `/`-rooted path: itself, or on Windows the same folders on the
/// current drive (path.win32.resolve('/Users/me') is `D:\Users\me` when the current folder is on D:).
fn resolved(posix: &str) -> PathBuf {
    if cfg!(windows) {
        let mut out: PathBuf = std::env::current_dir().unwrap().components().take_while(|c| matches!(c, std::path::Component::Prefix(_))).collect();
        out.push(std::path::Component::RootDir.as_os_str());
        out.extend(posix.split('/').filter(|part| !part.is_empty()));
        out
    } else {
        PathBuf::from(posix)
    }
}

#[test]
fn folders_resolve_as_path_resolve_does() {
    let home = Path::new("/Users/me");
    assert_eq!(normalize_dir("  ~  ", home), resolved("/Users/me"));
    assert_eq!(normalize_dir("~/a/./b/../c/", home), resolved("/Users/me/a/c"));
    assert_eq!(normalize_dir("/a/../../b", home), resolved("/b"));
    assert_eq!(normalize_dir("~other/x", home), std::env::current_dir().unwrap().join("~other/x"));
}

/// assignProjectCodes at boot (ACH-380): a valid code is kept by the first project that has it; ALL,
/// an invalid code, a second use of a taken one and none at all are derived anew, never colliding.
#[test]
fn boot_gives_each_project_a_code_of_its_own_and_keeps_a_valid_one() {
    let dir = tempfile::tempdir().unwrap();
    let project = |id: &str, name: &str, code: Option<&str>| {
        let mut p = json!({ "id": id, "name": name, "path": format!("/nowhere/{name}"), "createdAt": 1 });
        if let Some(code) = code { p["code"] = json!(code); }
        p
    };
    let state = json!({ "agents": [], "projects": [
        project("p1", "web", Some("WEB")), project("p2", "web two", Some("WEB")), project("p3", "all", Some("ALL")),
        project("p4", "bad", Some("not a code")), project("p5", "api", None),
    ] });
    fs::write(dir.path().join("state.json"), state.to_string()).unwrap();
    let mut store = crate::state::store::Store::open(dir.path()).unwrap();
    assert!(assign_project_codes(&mut store, &RefFiles::new(dir.path().join("projects"))));
    let codes: Vec<String> = store.projects().map(|p| p["code"].as_str().unwrap().to_owned()).collect();
    assert_eq!(codes[0], "WEB", "the first holder keeps it");
    assert!(codes.iter().all(|c| podcode_core::refs::is_code(c) && c != "ALL"), "{codes:?}");
    assert_eq!(codes.iter().collect::<HashSet<_>>().len(), codes.len(), "each its own: {codes:?}");
    assert!(!assign_project_codes(&mut store, &RefFiles::new(dir.path().join("projects"))), "a second pass changes nothing");
}

/// A Store on a state.json with these agents, as boot opens it.
fn store_with(agents: Value) -> (tempfile::TempDir, crate::state::store::Store) {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("state.json"), json!({ "agents": agents, "projects": [] }).to_string()).unwrap();
    let store = crate::state::store::Store::open(dir.path()).unwrap();
    (dir, store)
}

/// manager.ts init (ACH-571): dreaming is on unless it was turned off. An agent with no dreaming, or
/// one that is not a boolean, gets true; an explicit false or true stays.
#[test]
fn boot_turns_dreaming_on_unless_it_was_turned_off() {
    let (_dir, mut store) = store_with(json!([
        { "id": "none", "name": "Ada", "role": "dev", "autonomy": "edits" },
        { "id": "off", "name": "Bo", "role": "dev", "autonomy": "edits", "dreaming": false },
        { "id": "on", "name": "Cy", "role": "dev", "autonomy": "edits", "dreaming": true },
        { "id": "text", "name": "Dee", "role": "dev", "autonomy": "edits", "dreaming": "yes" },
        { "id": "null", "name": "Eli", "role": "dev", "autonomy": "edits", "dreaming": null },
    ]));
    assert!(settle_agents(&mut store));
    let dreaming = |id: &str| store.agent(id).unwrap()["dreaming"].clone();
    assert_eq!([dreaming("none"), dreaming("off"), dreaming("on"), dreaming("text"), dreaming("null")], [json!(true), json!(false), json!(true), json!(true), json!(true)]);
    assert!(!settle_agents(&mut store), "a second pass changes nothing");
}

/// manager.ts init (ACH-571): the SuperAgent never edits, whatever a hand-edited state file says;
/// every other agent keeps the autonomy it has.
#[test]
fn boot_forces_the_superagent_to_readonly_and_leaves_the_others() {
    let (_dir, mut store) = store_with(json!([
        { "id": "s", "name": "SuperAgent", "role": "super", "autonomy": "full", "dreaming": true },
        { "id": "d", "name": "Ada", "role": "dev", "autonomy": "full", "dreaming": true },
        { "id": "l", "name": "Dee", "role": "lead", "autonomy": "edits", "dreaming": false },
    ]));
    assert!(settle_agents(&mut store));
    let autonomy = |id: &str| store.agent(id).unwrap()["autonomy"].clone();
    assert_eq!([autonomy("s"), autonomy("d"), autonomy("l")], [json!("readonly"), json!("full"), json!("edits")]);
    assert_eq!(store.agent("l").unwrap()["dreaming"], false);
    assert!(!settle_agents(&mut store));
    // A SuperAgent that is readonly already is not a change.
    let (_dir, mut store) = store_with(json!([{ "id": "s", "name": "SuperAgent", "role": "super", "autonomy": "readonly", "dreaming": true }]));
    assert!(!settle_agents(&mut store));
}

/// manager.ts init (ACH-571): the legacy promptKey is dropped from the agent the app sees; nothing
/// else of the agent goes, and at_boot writes the change to state.json.
#[test]
fn boot_drops_the_legacy_prompt_key() {
    let (dir, mut store) = store_with(json!([
        { "id": "a", "name": "Ada", "role": "dev", "autonomy": "edits", "dreaming": false, "promptKey": "abc123", "model": "opus" },
        { "id": "b", "name": "Bo", "role": "dev", "autonomy": "edits", "dreaming": true },
    ]));
    at_boot(&mut store, dir.path());
    let ada = store.agent("a").unwrap().clone();
    assert!(ada.get("promptKey").is_none());
    assert_eq!((ada["name"].clone(), ada["model"].clone(), ada["dreaming"].clone(), ada["autonomy"].clone()), (json!("Ada"), json!("opus"), json!(false), json!("edits")));
    store.flush().unwrap();
    let saved: Value = serde_json::from_str(&fs::read_to_string(dir.path().join("state.json")).unwrap()).unwrap();
    let saved_ada = saved["agents"].as_array().unwrap().iter().find(|a| a["id"] == "a").unwrap();
    assert!(saved_ada.get("promptKey").is_none(), "gone from state.json too");
    assert!(!settle_agents(&mut store));
}

/// manager.ts create with a first task (ACH-530): the agent is made, then its task goes to the turn
/// loop as its first message, so its transcript has the user's line; with no turn loop to take it,
/// the agent stays and its transcript says why the task did not start.
#[tokio::test(flavor = "multi_thread")]
async fn a_new_agents_first_task_is_sent_to_it() {
    use super::super::{comms::CommsService, issues::IssuesService, turns::TurnsService};
    let engines = json!({ "claude": { "available": true, "path": "/nowhere/claude", "version": "9.9.9" } });
    let lines = |dir: &std::path::Path, id: &str| -> Vec<Value> {
        fs::read_to_string(dir.join("transcripts").join(format!("{id}.jsonl"))).unwrap_or_default().lines().filter_map(|l| serde_json::from_str(l).ok()).collect()
    };
    let request = json!({ "name": "Bo", "engine": "claude", "projectId": null, "task": "  Write the release notes  " });

    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("state.json"), json!({ "agents": [], "projects": [] }).to_string()).unwrap();
    let issues = Arc::new(IssuesService::default());
    let comms = Arc::new(CommsService::new(issues.clone()));
    let turns = Arc::new(TurnsService::new(comms.clone(), issues.clone()));
    let core = Runtime::boot(dir.path(), vec![issues, comms, turns]).unwrap();
    core.presentation.set_engines_for_test(engines.clone()).await;
    let agent = create_agent(&core, &request).await.expect("an agent with a first task is made");
    let id = agent["id"].as_str().unwrap();
    assert_eq!(agent["name"], "Bo");
    let said = lines(dir.path(), id);
    assert_eq!(said[0]["kind"], "system", "its start line first: {said:?}");
    assert!(said.iter().any(|e| e["kind"] == "user" && e["text"] == "Write the release notes"), "the task, trimmed, is its first message: {said:?}");
    assert!(!said.iter().any(|e| e["text"].as_str().is_some_and(|t| t.starts_with("Could not start the first task"))), "{said:?}");
    core.shutdown();

    // No turn loop: the agent is made all the same, as a refused send leaves it in TypeScript.
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("state.json"), json!({ "agents": [], "projects": [] }).to_string()).unwrap();
    let core = Runtime::boot(dir.path(), Vec::new()).unwrap();
    core.presentation.set_engines_for_test(engines).await;
    let agent = create_agent(&core, &request).await.expect("the agent is made");
    let said = lines(dir.path(), agent["id"].as_str().unwrap());
    assert!(said.iter().any(|e| e["kind"] == "error" && e["text"] == "Could not start the first task: The turn loop stopped."), "{said:?}");
    assert!(core.store.lock().await.agent(agent["id"].as_str().unwrap()).is_some());
}

/// ACH-543: contextUsage.test.ts model change drops only the window through the real update path.
#[tokio::test]
async fn r14_e3d_model_change_drops_only_context_window() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("state.json"),json!({"agents":[{"id":"a1","name":"Ada","engine":"claude","model":"","status":"idle","projectIds":null,"context":{"used":40000,"window":200000}}],"projects":[]}).to_string()).unwrap();
    let core = Runtime::boot(dir.path(), vec![]).unwrap();
    assert_eq!(
        core.snapshot().await["agents"][0]["context"],
        json!({"used":40000,"window":200000})
    );
    update_agent(&core, "a1", &json!({"model":"opus"}))
        .await
        .unwrap();
    assert_eq!(
        core.store.lock().await.agent("a1").unwrap()["context"],
        json!({"used":40000})
    );
    core.shutdown();
}

/// The agent's transcript as written (ACH-566).
fn transcript(dir: &Path, id: &str) -> Vec<Value> {
    fs::read_to_string(dir.join("transcripts").join(format!("{id}.jsonl"))).unwrap_or_default().lines().filter_map(|l| serde_json::from_str(l).ok()).collect()
}

/// ACH-566, agentHome.test.ts "agents from before homes existed get one on load": a project agent
/// stored with no home gets `<data dir>/agents/<id>` and soul.md from its instructions, saved; a
/// hand-edited soul.md is kept on the next boot and is what its instructions read. A project agent
/// gets no workspace and no note.
#[tokio::test]
async fn a_legacy_agent_gets_its_home_and_soul_at_boot_and_keeps_hand_edits() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::create_dir(root.join("web")).unwrap();
    fs::write(root.join("state.json"), json!({
        "version": 1,
        "agents": [{ "id": "a1", "name": "Old", "engine": "claude", "projectId": "p1", "instructions": "Keep the changelog current.", "status": "idle", "role": "dev", "sessionId": null }],
        "projects": [{ "id": "p1", "name": "web", "path": root.join("web") }],
    }).to_string()).unwrap();
    let core = Runtime::boot(root, vec![]).unwrap();
    let home = root.join("agents").join("a1"); // as the product joins it, on Windows too (ACH-601)
    {
        let store = core.store.lock().await;
        let agent = store.agent("a1").unwrap();
        assert_eq!(agent["home"], json!(home), "the uncanonicalised home, as path.resolve gives");
        assert_eq!(agent["instructions"], "Keep the changelog current.");
        assert_eq!(agent["projectIds"], json!(["p1"]));
    }
    assert_eq!(fs::read_to_string(home.join("soul.md")).unwrap(), "Keep the changelog current.\n");
    assert!(!home.join("workspace").exists(), "a project agent works in its project");
    assert!(transcript(root, "a1").is_empty());
    let saved: Value = serde_json::from_str(&fs::read_to_string(root.join("state.json")).unwrap()).unwrap();
    assert_eq!(saved["agents"][0]["home"], json!(home), "saved at boot");
    core.shutdown();

    // A hand edit to soul.md wins over the stored instructions, on disk and in the record.
    fs::write(home.join("soul.md"), "Write release notes.\n").unwrap();
    let core = Runtime::boot(root, vec![]).unwrap();
    assert_eq!(core.store.lock().await.agent("a1").unwrap()["instructions"], "Write release notes.");
    assert_eq!(fs::read_to_string(home.join("soul.md")).unwrap(), "Write release notes.\n");
    core.shutdown();
}

/// ACH-566, agentHome.test.ts "a no-project agent from before the workspace moves into it once": a
/// Claude session from the old folder ends with one note, even though a workspace folder was already
/// there; files in the home stay; a Codex thread and a session that started in the workspace resume;
/// an agent on no projects (`[]`) moves too. All of it holds across restarts.
#[tokio::test]
async fn a_legacy_claude_session_ends_once_when_its_agent_moves_to_the_workspace() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::create_dir_all(root.join("agents/c1/workspace")).unwrap();
    fs::write(root.join("agents/c1/report.md"), "notes").unwrap();
    fs::create_dir_all(root.join("agents/w1/workspace")).unwrap();
    let kept_cwd = root.join("agents/w1/workspace").canonicalize().unwrap();
    let base = |id: &str, name: &str, engine: &str| json!({ "id": id, "name": name, "engine": engine, "projectId": null, "role": "dev", "status": "idle", "instructions": "" });
    let mut fen = base("c1", "Fen", "claude");
    fen["sessionId"] = json!("claude-session");
    fen["context"] = json!({ "used": 40000, "window": 200000 });
    fen["threadUsage"] = json!({ "input": 1 });
    let mut rex = base("x1", "Rex", "codex");
    rex["sessionId"] = json!("codex-thread");
    let mut wes = base("w1", "Wes", "claude");
    wes["sessionId"] = json!("workspace-session");
    wes["sessionCwd"] = json!(kept_cwd);
    let mut ned = base("n1", "Ned", "claude");
    ned["projectIds"] = json!([]);
    ned["sessionId"] = json!("old-session");
    fs::write(root.join("state.json"), json!({ "version": 1, "agents": [fen, rex, wes, ned], "projects": [] }).to_string()).unwrap();

    let core = Runtime::boot(root, vec![]).unwrap();
    let home = root.join("agents").join("c1");
    {
        let store = core.store.lock().await;
        let fen = store.agent("c1").unwrap();
        assert_eq!(fen["sessionId"], Value::Null, "Claude keeps a session per folder, so it cannot resume from the new one");
        for key in ["sessionCwd", "context", "threadUsage"] { assert!(fen.get(key).is_none(), "{key} goes with the session"); }
        assert_eq!(store.agent("x1").unwrap()["sessionId"], "codex-thread", "a Codex thread resumes from any folder");
        assert_eq!(store.agent("w1").unwrap()["sessionId"], "workspace-session", "it started in the workspace");
        assert_eq!(store.agent("w1").unwrap()["sessionCwd"], json!(kept_cwd));
        assert_eq!(store.agent("n1").unwrap()["sessionId"], Value::Null, "no projects: it works from its workspace too");
    }
    assert_eq!(fs::read_to_string(home.join("report.md")).unwrap(), "notes", "files saved before stay where they were");
    assert!(home.join("workspace").is_dir());
    assert!(root.join("agents/x1/workspace").is_dir());
    let said = transcript(root, "c1");
    assert_eq!(said.len(), 1, "{said:?}");
    assert_eq!(said[0]["kind"], "system");
    assert_eq!(said[0]["sessionStart"], true);
    assert_eq!(said[0]["agentId"], "c1");
    assert_eq!(said[0]["text"], format!(
        "Fen now works from {}, so soul.md and memory.md are outside its working folder. The next message starts a fresh session; files saved before are still in {}, and it can still edit them there.",
        home.join("workspace").display(), home.display(),
    ));
    assert!(transcript(root, "x1").is_empty() && transcript(root, "w1").is_empty());
    assert_eq!(transcript(root, "n1").len(), 1);
    core.shutdown();

    // Saved: a restart neither brings the old session back nor notes the move again.
    let core = Runtime::boot(root, vec![]).unwrap();
    assert_eq!(core.store.lock().await.agent("c1").unwrap()["sessionId"], Value::Null);
    assert_eq!(transcript(root, "c1").len(), 1);
    // A session that started in the workspace (the session hook records where) survives a restart.
    {
        let mut store = core.store.lock().await;
        let fen = store.agent_mut("c1").unwrap();
        fen["sessionId"] = json!("next-session");
        fen["sessionCwd"] = json!(home.join("workspace").canonicalize().unwrap());
        store.save();
    }
    core.flush().await.unwrap();
    core.shutdown();
    let core = Runtime::boot(root, vec![]).unwrap();
    assert_eq!(core.store.lock().await.agent("c1").unwrap()["sessionId"], "next-session");
    assert_eq!(transcript(root, "c1").iter().filter(|e| e["text"].as_str().unwrap_or_default().contains("now works from")).count(), 1, "one note");
    core.shutdown();
}
