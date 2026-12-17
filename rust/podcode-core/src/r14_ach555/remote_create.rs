//! ACH-555: custom folder rules and sensitive remote views from remoteCreate.test.ts.
use podcode_core::core_routes::events::{Audience, Hub, ServerEvent};
// The folder-rule tests below are Unix-only (they make symlinks and modes).
#[cfg_attr(not(unix), allow(unused_imports))]
use podcode_core::remote_routes::{self, check_remote_folder, list_remote_folders, FolderRules};
use serde_json::{json, Value};
#[cfg_attr(not(unix), allow(unused_imports))]
use std::{collections::HashSet, fs};
#[cfg(unix)]
#[test]
fn custom_folder_cap_in_home_data_and_links_preserve_all_refusals() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().join("home");
    let outside = dir.path().join("outside");
    for p in [
        home.join("Code/app"),
        home.join("Documents"),
        home.join("PodData/agents"),
        outside.clone(),
    ] {
        fs::create_dir_all(p).unwrap();
    }
    let home = fs::canonicalize(home).unwrap();
    let outside = fs::canonicalize(outside).unwrap();
    let rules = FolderRules {
        home: home.clone(),
        data_dir: home.join("PodData"),
    };
    for p in [
        home.join("PodData/agents"),
        home.join("poddata/agents"),
        home.join("PodData/no-such-ach192"),
    ] {
        let input = json!(p);
        let e = check_remote_folder(Some(&input), &rules, false)
            .unwrap()
            .unwrap_err();
        assert_eq!(e.status, 400);
        assert_eq!(e.code, "folder-data-dir");
        assert!(!e.error.contains("this Mac") && !e.error.contains("this machine"));
    }
    let err = list_remote_folders(Some(&json!(home.join("PodData"))), &rules, 500)
        .unwrap()
        .unwrap_err();
    assert_eq!(err.status, 400);
    assert_eq!(err.code, "folder-data-dir");
    for i in 0..5 {
        fs::create_dir(home.join(format!("Documents/d{i}"))).unwrap();
    }
    let capped = list_remote_folders(Some(&json!(home.join("Documents"))), &rules, 3)
        .unwrap()
        .unwrap();
    assert_eq!(capped.dirs.len(), 3);
    assert!(capped.truncated);
    assert_eq!(
        check_remote_folder(Some(&json!(home.join("Code"))), &rules, false)
            .unwrap()
            .unwrap(),
        home.join("Code")
    );
    assert!(check_remote_folder(Some(&json!(home)), &rules, false)
        .unwrap()
        .is_err());
    assert!(check_remote_folder(Some(&json!(home)), &rules, true)
        .unwrap()
        .is_ok());
    std::os::unix::fs::symlink(home.join("Code"), outside.join("InLink")).unwrap();
    assert_eq!(
        check_remote_folder(Some(&json!(outside.join("InLink"))), &rules, false)
            .unwrap()
            .unwrap(),
        home.join("Code")
    );
    assert_eq!(
        check_remote_folder(Some(&json!(outside.join("InLink/Nope"))), &rules, false)
            .unwrap()
            .unwrap_err()
            .to_json(),
        json!({"ok":false,"status":404,"code":"folder-not-found","error":"That folder does not exist."})
    );
}
#[test]
fn dream_list_and_undo_keep_the_record_but_never_the_profile() {
    let record = json!({"id":"dream-1","agentId":"dee","at":1,"reason":"manual","status":"applied","ops":[],"diary":"x","metrics":{},"profile":[{"text":"The user lives in London.","why":"said so","evidence":["d1"],"result":"applied"}]});
    let listed = remote_routes::remote_dreams(
        &json!({"dreams":[record.clone()],"stats":{},"proposal":null}),
    );
    assert_eq!(listed["dreams"][0]["id"], "dream-1");
    assert!(listed["dreams"][0].get("profile").is_none());
    let mut undo = record;
    undo["undoneAt"] = json!(2);
    let undone = remote_routes::remote_dream(&undo);
    assert_eq!(undone["undoneAt"], 2);
    assert!(undone.get("profile").is_none());
    assert!(!json!([listed, undone]).to_string().contains("London"));
}
#[test]
fn super_memory_and_soul_events_never_reach_the_paired_socket() {
    let view =
        crate::families::remote_device::device_view("laptop".into(), HashSet::from(["ivy".into()]));
    let mut hub = Hub::default();
    hub.add("laptop".into(), true, Some(view));
    let mut seen: Vec<Value> = vec![];
    for id in ["sup", "ivy"] {
        for event in [
            json!({"type":"memory","agentId":id,"entries":[]}),
            json!({"type":"soulProposal","agentId":id,"proposal":null}),
        ] {
            for (_, bytes) in
                hub.broadcast(&ServerEvent::parse(event).unwrap(), None, Audience::All)
            {
                seen.push(serde_json::from_str(&bytes).unwrap());
            }
        }
    }
    assert_eq!(
        seen.iter()
            .map(|v| json!([v["type"], v["agentId"]]))
            .collect::<Vec<_>>(),
        [json!(["memory", "ivy"]), json!(["soulProposal", "ivy"])]
    );
}
