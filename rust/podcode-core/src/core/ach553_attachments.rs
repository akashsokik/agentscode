//! ACH-553. Observe the prompt at the engine boundary, and the transcript and image on disk.
use super::*;
use crate::state::channels::Channels;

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

#[tokio::test]
#[ignore = "ACH-558: adopt channel images into each recipient attachment store"]
async fn channel_images_are_scoped_copied_and_remembered_in_backlog() {
    let (_dir, mut actor) = fixture();
    let core = actor.core.clone();
    let comms = actor.comms.clone().unwrap();
    let (tx, mut rx) = mpsc::unbounded_channel();
    comms.set_turn_host(Arc::new(Seams(Handle {
        tx,
        view: actor.view.clone(),
    })));
    let create = async |name: &str, members: Value| {
        comms
            .with_channels(&core, |c, cx| {
                c.create(cx, &json!({"name":name,"memberIds":members}))
            })
            .await
            .unwrap()["id"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    let id = create("design", json!(["r", "b"])).await;
    let post = async |channel: &str, body: Value| comms.post_as_user(&core, channel, &body).await;
    assert_eq!(
        post(&id, json!({"text":"  ","mentions":["r"]}))
            .await
            .unwrap_err()
            .status,
        400
    );
    let uploads = images(&actor, "channel-attachments");
    let files = images(&actor, "attachments");
    let image = uploads.save(&id, PNG, &json!("mock.png")).unwrap();
    let other = create("other", json!(["r"])).await;
    assert_eq!(
        post(
            &other,
            json!({"text":"look","mentions":[],"images":[{"id":image.id}]})
        )
        .await
        .unwrap_err()
        .status,
        400
    );
    assert_eq!(files.file("r", &image.id).unwrap_err().status, 404);
    let first = post(
        &id,
        json!({"text":"","mentions":["r","b"],"images":[{"id":image.id,"name":image.name}]}),
    )
    .await
    .unwrap();
    assert_eq!(first["images"], json!([image]));
    let posts = Channels::posts(&*core.store.lock().await, &id, 300).unwrap();
    assert_eq!(
        posts.iter().find(|p| p["id"] == first["id"]).unwrap()["images"],
        json!([image])
    );
    let deliver = |actor: &mut Loop, cmd: Cmd| {
        let Cmd::UserTask { ref agent, .. } = cmd else {
            panic!("expected a user task")
        };
        let id = agent.clone();
        let mut store = core.store.try_lock().unwrap();
        actor.command(&mut store, cmd);
        drain(actor, &mut store);
        id
    };
    let mut recipients = Vec::new();
    for _ in 0..2 {
        let agent = deliver(&mut actor, rx.try_recv().unwrap());
        let input = actor.st.capture_inputs.as_ref().unwrap().last().unwrap();
        assert!(input.text.contains("posted an image with no text"));
        assert!(input.text.contains("image is attached to this message"));
        let own = files.file(&agent, &image.id).unwrap().0;
        assert_eq!(check_input(input, "Posted an image"), own);
        assert_eq!(std::fs::read(own).unwrap(), PNG);
        let transcript = crate::transcripts::Transcript::read_recent(
            &core.data_dir.join(format!("transcripts/{agent}.jsonl")),
            500,
        );
        assert_eq!(
            transcript.iter().find(|e| e["kind"] == "user").unwrap()["images"],
            json!([image])
        );
        recipients.push(agent);
    }
    recipients.sort();
    assert_eq!(recipients, ["b", "r"]);
    complete(&mut actor);
    {
        let mut store = core.store.try_lock().unwrap();
        let generation = actor.rt.scoped["b"].child().unwrap();
        actor.scoped_call(&mut store, "b", |r, h| {
            r.turn_end(h, generation, json!({"ok":true}).as_object().unwrap().clone());
            r.ready(h, generation);
        });
        drain(&mut actor, &mut store);
    }
    post(&id, json!({"text":"@Ada next step","mentions":["r"]}))
        .await
        .unwrap();
    assert_eq!(deliver(&mut actor, rx.try_recv().unwrap()), "r");
    assert!(
        actor.st.capture_inputs.as_ref().unwrap()[2]
            .text
            .contains("You: [an image, no text]")
    );
    let path = uploads.file(&id, &image.id).unwrap().0;
    complete(&mut actor);
    comms.remove_channel(&core, &id).await.unwrap();
    assert!(!path.exists());
    for agent in recipients {
        assert!(files.file(&agent, &image.id).unwrap().0.exists());
    }
}
