use super::*;
use serde_json::json;
use std::fs;

/// The core's start does what the manager's init did with the refs: each project's folder is
/// recorded once (a recorded one is left alone), then seed.json is applied once.
#[tokio::test]
async fn the_start_records_project_folders_and_seeds_once() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("state.json"), json!({
        "version": 1,
        "projects": [
            { "id": "web", "name": "Web", "path": "/p/web", "code": "WEB" },
            { "id": "api", "name": "Api", "path": "/p/api", "code": "API" },
            { "id": "raw", "name": "No code", "path": "/p/raw" },
        ],
        "agents": [],
    }).to_string()).unwrap();
    let projects = dir.path().join("projects");
    fs::create_dir_all(projects.join("API")).unwrap();
    fs::write(projects.join("API/project.json"), "{\"name\":\"kept\"}").unwrap();
    fs::write(projects.join("seed.json"), json!([{ "key": "k", "project": "ALL", "type": "note", "title": "Seeded", "date": "2026-12-05" }]).to_string()).unwrap();

    let service = Arc::new(RefsService::default());
    assert!(service.writer().is_none());
    let core = Runtime::boot(dir.path(), vec![service.clone()]).unwrap();
    assert_eq!(fs::read_to_string(projects.join("WEB/project.json")).unwrap(), "{\n  \"name\": \"Web\",\n  \"path\": \"/p/web\"\n}\n");
    assert_eq!(fs::read_to_string(projects.join("API/project.json")).unwrap(), "{\"name\":\"kept\"}");
    let writer = service.writer().expect("the writer, once started");
    assert_eq!(writer.files().entries("ALL", 'N').iter().map(|e| e.id.as_str()).collect::<Vec<_>>(), ["ALL-N1"]);
    assert_eq!(fs::read_to_string(projects.join(".seeded.json")).unwrap(), "{\n  \"k\": \"ALL-N1\"\n}\n");
    // The core files are the core's: the refs writer wrote none of them.
    assert!(!dir.path().join("super.json").exists());
    drop(core);

    // A second start adds nothing.
    let again = Arc::new(RefsService::default());
    let _core = Runtime::boot(dir.path(), vec![again.clone()]).unwrap();
    assert_eq!(again.writer().unwrap().files().entries("ALL", 'N').len(), 1);
}
