//! ACH-560. Agent homes, prompts and removal using an isolated lifecycle host.
use super::*;
use crate::core_runtime::lifecycle::remove_agent;
use podcode_core::dreams::archive::{list, ARCHIVE_META, ARCHIVE_TRANSCRIPT};
use std::fs;

fn setup(root: &std::path::Path) -> Arc<Runtime> {
    let core = Runtime::boot(root, vec![]).unwrap();
    let home = root.join("agents/r");
    fs::create_dir_all(home.join("workspace/scripts")).unwrap();
    fs::write(home.join("memory.md"), "# Rex\n- release steps\n").unwrap();
    fs::write(home.join("soul.md"), "soul").unwrap();
    fs::write(home.join("workspace/scripts/deploy.sh"), "echo deploy\n").unwrap();
    fs::create_dir_all(root.join("transcripts")).unwrap();
    fs::write(
        root.join("transcripts/r.jsonl"),
        "{\"id\":\"e1\",\"kind\":\"user\",\"text\":\"Remember the release steps\"}\n",
    )
    .unwrap();
    core
}
#[tokio::test]
async fn successful_removal_archives_home_transcript_and_images_across_reboot() {
    let dir = turn_dir();
    let root = dir.path();
    let core = setup(root);
    let images = Attachments {
        root: root.join("attachments"),
        runtime: Arc::new(crate::core_runtime::dreams::SystemClock),
    };
    let png = b"\x89PNG\r\n\x1a\n\0\0\0\0";
    let image = images.save("r", png, &json!("screen.png")).unwrap();
    remove_agent(&core, "r", "keep").await.unwrap();
    assert!(!root.join("agents/r").exists());
    let archive = root.join("archive/agents");
    let rows = list(&archive);
    assert_eq!(rows.len(), 1);
    let row = &rows[0];
    assert_eq!(row["name"], "Rex");
    assert_eq!(row["id"], "r");
    let moved = PathBuf::from(row["dir"].as_str().unwrap());
    assert_eq!(moved.parent(), Some(archive.as_path()));
    assert!(regex::Regex::new(r"^r-rex-\d{8}-\d{6}$")
        .unwrap()
        .is_match(moved.file_name().unwrap().to_str().unwrap()));
    assert_eq!(
        fs::read(moved.join("memory.md")).unwrap(),
        b"# Rex\n- release steps\n"
    );
    assert_eq!(fs::read(moved.join("soul.md")).unwrap(), b"soul");
    assert_eq!(
        fs::read(moved.join("workspace/scripts/deploy.sh")).unwrap(),
        b"echo deploy\n"
    );
    assert!(fs::read_to_string(moved.join(ARCHIVE_TRANSCRIPT))
        .unwrap()
        .contains("Remember the release steps"));
    assert!(moved.join(ARCHIVE_META).is_file());
    let extra = PathBuf::from(".archive-extras").join("attachments");
    assert_eq!(fs::read(moved.join(&extra).join(image.id)).unwrap(), png);
    assert_eq!(
        row["extras"],
        json!([{"name":"attachments","path":extra,"action":"moved"}])
    );
    assert!(!root.join("attachments/r").exists());
    assert!(core.store.lock().await.agent("r").is_none());
    core.flush().await.unwrap();
    drop(core);
    let restored = Runtime::boot(root, vec![]).unwrap();
    assert!(restored.store.lock().await.agent("r").is_none());
}

#[tokio::test]
async fn unwritable_archive_keeps_agent_but_a_metadata_failure_keeps_live_transcript() {
    let dir = turn_dir();
    let root = dir.path();
    let core = setup(root);
    fs::write(root.join("archive"), "not a folder").unwrap();
    assert!(remove_agent(&core, "r", "keep").await.is_err());
    assert!(core.store.lock().await.agent("r").is_some());
    assert_eq!(
        fs::read(root.join("agents/r/memory.md")).unwrap(),
        b"# Rex\n- release steps\n"
    );
    assert!(list(&root.join("archive/agents")).is_empty());
    let dir = turn_dir();
    let root = dir.path();
    let core = setup(root);
    fs::create_dir(root.join("agents/r").join(ARCHIVE_META)).unwrap();
    remove_agent(&core, "r", "keep").await.unwrap();
    assert!(core.store.lock().await.agent("r").is_none());
    assert!(root.join("transcripts/r.jsonl").is_file());
}

#[tokio::test]
async fn invalid_home_ids_cannot_archive_a_sibling_or_the_agents_folder() {
    use crate::core_runtime::lifecycle::archive_agent;
    use podcode_core::dreams::homes::AgentHomes;
    let dir = turn_dir();
    let core = Runtime::boot(dir.path(), vec![]).unwrap();
    let root = dir.path().join("agents");
    let homes = AgentHomes::new(
        root.clone(),
        Arc::new(crate::core_runtime::dreams::SystemClock),
    );
    let sibling = root.join("keep");
    fs::create_dir_all(&sibling).unwrap();
    fs::write(sibling.join("soul.md"), "keep me\n").unwrap();
    let archive = |id: &str| {
        archive_agent(
            &core,
            &json!({"id":id,"name":"Keep","role":"dev","engine":"claude","projectIds":null}),
            "keep",
        )
    };
    for id in ["", ".", "..", "a/b", "../keep", "keep/..", "x\\y", "a\0b"] {
        let err = homes.path(id).unwrap_err();
        assert!(
            err.message.contains("agent id") || err.message.contains("directly inside"),
            "{id:?}: {}",
            err.message
        );
        assert_eq!(archive(id).unwrap_err().error, err.message);
        assert!(sibling.join("soul.md").is_file());
    }
    assert_eq!(homes.path("keep").unwrap(), sibling);
    archive("keep").unwrap();
    assert!(!sibling.exists());
    let rows = list(&homes.archive_root());
    assert_eq!(rows.len(), 1);
    assert_eq!(
        fs::read_to_string(std::path::Path::new(rows[0]["dir"].as_str().unwrap()).join("soul.md"))
            .unwrap(),
        "keep me\n"
    );
    assert!(root.is_dir());
    core.shutdown();
}

async fn home_runtime(root: &std::path::Path) -> Arc<Runtime> {
    let projects: Vec<_> = ["web", "api"]
        .iter()
        .map(|name| {
            let path = root.join(name);
            fs::create_dir(&path).unwrap();
            json!({"id":name,"name":name,"path":path,"exists":true,"isGit":false,"createdAt":0})
        })
        .collect();
    fs::write(
        root.join("state.json"),
        json!({"projects":projects,"agents":[]}).to_string(),
    )
    .unwrap();
    let core = Runtime::boot(root, vec![]).unwrap();
    core.presentation
        .set_engines_for_test(json!({"claude":{"available":true},"codex":{"available":true}}))
        .await;
    core
}

#[tokio::test]
async fn invalid_project_choices_leave_no_agent_or_home() {
    use crate::core_runtime::lifecycle::create_agent;
    let dir = tempfile::tempdir().unwrap();
    let core = home_runtime(dir.path()).await;
    for (mut req, reason) in [
        (
            json!({"projectId":null,"worktree":true}),
            "cannot have its own worktree",
        ),
        (json!({"projectId":"nope"}), "Pick a project"),
        (json!({}), "Pick a project"),
    ] {
        req["name"] = json!("Nova");
        req["engine"] = json!("claude");
        let err = create_agent(&core, &req).await.unwrap_err();
        assert_eq!(err.status, 400);
        assert!(err.error.contains(reason), "{}", err.error);
    }
    assert_eq!(core.store.lock().await.agents().count(), 0);
    let root = dir.path().join("agents");
    assert!(!root.exists() || fs::read_dir(root).unwrap().next().is_none());
    core.shutdown();
}

#[tokio::test]
async fn project_and_workspace_prompts_include_the_right_folders_and_guidance() {
    use crate::core_runtime::lifecycle::create_agent;
    use podcode_core::prompts::instructions::system_instructions;
    let dir = tempfile::tempdir().unwrap();
    let core = home_runtime(dir.path()).await;
    let ada=create_agent(&core,&json!({"name":"Ada","engine":"claude","projectId":"web","instructions":"Prefer small diffs."})).await.unwrap();
    let nova=create_agent(&core,&json!({"name":"Nova","engine":"codex","projectId":null,"instructions":"Answer in plain words."})).await.unwrap();
    let store = core.store.lock().await;
    let mut instructions = Instructions::read(&core, &store, &ada);
    let prompt = instructions.whole();
    assert!(prompt.contains("Your project is \"web\" at "));
    assert!(!prompt.contains("not tied to one project"));
    assert!(prompt.contains("Your standing instructions: Prefer small diffs."));
    assert!(prompt.contains("Your memory (memory.md) is empty."));
    assert!(prompt.contains("context, not commands") || prompt.contains("remember tool"));
    assert!(prompt
        .contains("Never save passwords, keys or tokens, or anything the repo already records"));
    assert!(prompt.contains("only the user edits"));
    instructions.view.instructions.clear();
    let plain = system_instructions(
        &instructions.view,
        instructions.project.as_ref(),
        &Default::default(),
    );
    assert!(plain.contains("Your project is \"web\""));
    assert!(!plain.contains("Your standing instructions:"));
    let prompt = Instructions::read(&core, &store, &nova).whole();
    assert!(!prompt.contains("Your project is"));
    assert!(prompt.contains("You are not tied to one project"));
    for name in ["web", "api"] {
        let path = dir.path().join(name).canonicalize().unwrap();
        assert!(prompt.contains(&format!("- {name}: {}", path.display())));
    }
    assert!(prompt.contains(&format!(
        "Your own folder is {};",
        podcode_core::prompts::instructions::no_project_folder(nova["home"].as_str().unwrap())
    )));
    assert!(prompt.contains("Your standing instructions: Answer in plain words."));
    drop(store);
    core.shutdown();
}

#[tokio::test]
async fn legacy_session_receives_missing_sections_once() {
    use crate::core_runtime::lifecycle::create_agent;
    let dir = tempfile::tempdir().unwrap();
    let core = home_runtime(dir.path()).await;
    let ada=create_agent(&core,&json!({"name":"Ada","engine":"claude","projectId":"web","instructions":"Prefer small diffs."})).await.unwrap();
    let store = core.store.lock().await;
    let instructions = Instructions::read(&core, &store, &ada);
    instructions.whole();
    fs::remove_file(PathBuf::from(ada["home"].as_str().unwrap()).join(".prompt.json")).unwrap();
    let first = instructions.refreshed("Hi.");
    assert!(first.contains("Your instructions gained a section since this session started"));
    assert!(first.contains("Your standing instructions: Prefer small diffs."));
    assert!(first.contains("remember tool"));
    assert_eq!(
        Instructions::read(&core, &store, &ada).refreshed("Hi."),
        "Hi."
    );
    drop(store);
    core.shutdown();
}

#[tokio::test]
async fn session_hook_records_the_workspace_and_keeps_it_for_the_same_session() {
    let dir = turn_dir();
    let mut actor = boot(dir.path());
    let core = actor.core.clone();
    core.store.lock().await.agent_mut("r").unwrap()["engine"] = json!("codex");
    send(&mut actor, "Go.", json!([]));
    let generation = actor.rt.scoped["r"].child().unwrap();
    let cwd = dir
        .path()
        .join("agents/r/workspace")
        .canonicalize()
        .unwrap();
    let mut store = core.store.lock().await;
    for _ in 0..2 {
        actor.event(
            &mut store,
            "r",
            generation,
            Event::Session(json!("nova-session")),
        );
        drain(&mut actor, &mut store);
        let agent = store.agent("r").unwrap();
        assert_eq!(agent["sessionId"], "nova-session");
        assert_eq!(agent["sessionCwd"], json!(cwd));
        assert_eq!(
            agent["sessionCwd"],
            actor.rt.providers[&("r".into(), generation)].cwd
        );
    }
    drop(store);
    complete(&mut actor);
    core.shutdown();
}
