//! ACH-553. Observe the prompt at the engine boundary, and the transcript and image on disk.
use super::*;

const PNG: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\0";

fn fixture() -> (tempfile::TempDir, Loop) {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("state.json"), json!({
        "agents": [
            {"id":"r","name":"Ada","engine":"claude","role":"dev","projectIds":["p"],"status":"idle"},
            {"id":"b","name":"Bo","engine":"codex","role":"dev","projectIds":["p"],"status":"idle"}
        ],
        "projects":[{"id":"p","name":"app","path":dir.path(),"code":"APP"}]
    }).to_string()).unwrap();
    let actor = boot(dir.path());
    (dir, actor)
}

fn images(actor: &Loop, folder: &str) -> Attachments {
    Attachments {
        root: actor.core.data_dir.join(folder),
        runtime: Arc::new(crate::core_runtime::dreams::SystemClock),
    }
}

fn check_input(input: &Input, summary: &str) -> PathBuf {
    assert_eq!(input.task.as_ref().unwrap()["summary"], summary);
    let files = input.images.as_ref().unwrap();
    assert_eq!(files.len(), 1);
    assert_eq!(files[0]["mediaType"], "image/png");
    PathBuf::from(files[0]["path"].as_str().unwrap())
}

#[tokio::test]
async fn direct_image_preserves_empty_transcript_and_is_removed_with_agent() {
    let (_dir, mut actor) = fixture();
    let core = actor.core.clone();
    let err = actor
        .send(
            &mut core.store.try_lock().unwrap(),
            "r",
            &json!({"text":"  "}),
            "local",
        )
        .unwrap_err();
    assert_eq!(err.status, 400);
    let files = images(&actor, "attachments");
    let image = files.save("r", PNG, &json!("screen.png")).unwrap();
    send(&mut actor, "", json!([{"id":image.id,"name":image.name}]));
    let input = &actor.st.capture_inputs.as_ref().unwrap()[0];
    assert!(input.text.contains("sent an image"));
    let path = files.file("r", &image.id).unwrap().0;
    assert_eq!(check_input(input, "Sent an image"), path);
    let user = entries(&actor)
        .into_iter()
        .find(|e| e["kind"] == "user")
        .unwrap();
    assert_eq!(user["text"], "");
    assert_eq!(user["images"], json!([image]));
    assert!(path.exists());
    let (tx, mut rx) = mpsc::unbounded_channel();
    actor.back = tx;
    let mut store = core.store.try_lock().unwrap();
    let (reply, removed) = oneshot::channel();
    actor.command(
        &mut store,
        Cmd::Remove {
            agent: "r".into(),
            cleanup: "keep".into(),
            idle_only: false,
            reply,
        },
    );
    drain(&mut actor, &mut store);
    drop(store);
    let archived = tokio::time::timeout(std::time::Duration::from_secs(5), rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert!(matches!(archived, Cmd::Archived { .. }));
    actor.command(&mut core.store.try_lock().unwrap(), archived);
    removed.await.unwrap().unwrap();
    assert!(!path.exists());
}
