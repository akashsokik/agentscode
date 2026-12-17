//! ACH-555: Store save generations, compact bytes and failed-write recovery.
use crate::core_runtime::Runtime;
use crate::state::store::Store;
use serde_json::json;
use std::{fs, path::Path};

#[test]
fn legacy_settings_gain_full_autonomy_without_changing_other_settings() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(
        dir.path().join("state.json"),
        json!({"agents":[],"projects":[],"settings":{"superWake":true,"superDailyBudgetUsd":5}})
            .to_string(),
    )
    .unwrap();
    let store = Store::open(dir.path()).unwrap();
    let settings = store.settings();
    assert_eq!(settings["superAutonomy"], "full");
    assert_eq!(
        settings["superAskFirst"],
        json!({"deleteData":true,"outsideAccounts":true,"removeUserAgents":true,"forcePush":true})
    );
    assert_eq!(settings["superPaused"], false);
    assert_eq!(settings["superDailyBudgetUsd"], 5);
}

fn project(id: &str) -> serde_json::Value {
    json!({"id":id,"name":id,"path":format!("/p/{id}"),"createdAt":1})
}
fn projects(dir: &Path) -> Vec<String> {
    Store::open(dir)
        .unwrap()
        .projects()
        .map(|p| p["id"].as_str().unwrap().to_string())
        .collect()
}
fn leftovers(dir: &Path) -> Vec<String> {
    fs::read_dir(dir)
        .unwrap()
        .map(|p| p.unwrap().file_name().to_string_lossy().into_owned())
        .filter(|s| s.contains(".tmp"))
        .collect()
}
#[tokio::test]
async fn changes_save_off_the_turn_compactly_with_the_latest_projects() {
    let dir = tempfile::tempdir().unwrap();
    let core = Runtime::boot(dir.path(), vec![]).unwrap();
    {
        let mut s = core.store.lock().await;
        s.set_project(project("p1"));
        s.save();
        s.set_project(project("p2"));
        s.save();
    }
    assert!(!dir.path().join("state.json").exists());
    core.flush().await.unwrap();
    assert!(!fs::read_to_string(dir.path().join("state.json"))
        .unwrap()
        .contains('\n'));
    assert_eq!(projects(dir.path()), ["p1", "p2"]);
    assert!(leftovers(dir.path()).is_empty());
}
#[test]
fn a_change_during_a_save_is_written_after_it_without_losing_the_first_project() {
    let dir = tempfile::tempdir().unwrap();
    let mut s = Store::open(dir.path()).unwrap();
    s.set_project(project("p1"));
    s.save();
    let first = s.begin_flush();
    assert_eq!(s.state_writer().in_flight(), 1);
    s.set_project(project("p2"));
    s.save();
    first.write().unwrap();
    s.flush().unwrap();
    assert_eq!(s.flushes(), 2);
    assert_eq!(projects(dir.path()), ["p1", "p2"]);
    assert!(leftovers(dir.path()).is_empty());
}
#[test]
fn a_newer_flush_wins_over_an_older_pending_snapshot() {
    let dir = tempfile::tempdir().unwrap();
    let mut s = Store::open(dir.path()).unwrap();
    s.set_project(project("p1"));
    let older = s.begin_flush();
    s.set_project(project("p2"));
    s.flush().unwrap();
    assert_eq!(projects(dir.path()), ["p1", "p2"]);
    assert!(older.write().is_ok());
    assert_eq!(projects(dir.path()), ["p1", "p2"]);
    assert!(leftovers(dir.path()).is_empty());
}
#[test]
fn loading_discards_a_cut_off_temporary_file_and_preserves_the_projects() {
    let dir = tempfile::tempdir().unwrap();
    let mut s = Store::open(dir.path()).unwrap();
    s.set_project(project("p1"));
    s.flush().unwrap();
    fs::write(dir.path().join("state.json.tmp-async"), "{\"half").unwrap();
    assert_eq!(projects(dir.path()), ["p1"]);
    assert!(leftovers(dir.path()).is_empty());
}
#[tokio::test]
async fn failed_background_saves_back_off_and_the_next_change_can_save_everything() {
    if std::env::var_os("ACH555_STORE_CHILD").is_none() {
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "r14_ach555::store_save::failed_background_saves_back_off_and_the_next_change_can_save_everything", "--nocapture"])
            .env("ACH555_STORE_CHILD", "1").output().unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert_eq!(
            String::from_utf8_lossy(&output.stderr)
                .matches("podcode-core: could not save ")
                .count(),
            1
        );
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let core = Runtime::boot(dir.path(), vec![]).unwrap();
    // A directory in the destination forces rename failure even as root or on Windows.
    fs::create_dir(dir.path().join("state.json")).unwrap();
    {
        let mut s = core.store.lock().await;
        s.set_project(project("p1"));
        s.save();
    }
    tokio::time::sleep(std::time::Duration::from_millis(600)).await;
    assert_eq!(
        core.store.lock().await.flushes(),
        1,
        "no retry loop during the original 400ms observation window"
    );
    assert!(core.store.lock().await.dirty());
    fs::remove_dir(dir.path().join("state.json")).unwrap();
    {
        let mut s = core.store.lock().await;
        s.set_project(project("p2"));
        s.save();
    }
    core.flush().await.unwrap();
    assert_eq!(projects(dir.path()), ["p1", "p2"]);
}
