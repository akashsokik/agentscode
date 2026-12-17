//! ACH-560. Removal via the isolated lifecycle host, including restart and partial errors.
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
