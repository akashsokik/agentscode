//! The Work writer against TypeScript's (ACH-457). testdata/work-writer/oracle.mjs runs server/work.ts's
//! MergeRecords and server/workOwners.ts's WorkOwners through a script of steps. This replays each
//! step on the Rust stores in a scratch dir and compares three things: what the step returned, whether
//! it threw, and every file after it, byte for byte.

use super::*;
use std::collections::BTreeMap;

struct Stores {
    merges: MergeRecords,
    forwards: MergeRecords,
    owners: WorkOwners,
}

fn open(dir: &Path, limit: usize) -> Stores {
    let mut owners = WorkOwners::new(Some(&dir.join("work")));
    owners.limit = limit;
    Stores { merges: MergeRecords::new(&dir.join("work"), "merges.json"), forwards: MergeRecords::new(&dir.join("issue-links"), "fast-forwards.json"), owners }
}

/// Every file under `dir`, by its path from there ("work/owners.json").
fn files(dir: &Path) -> BTreeMap<String, String> {
    fn walk(root: &Path, rel: &Path, out: &mut BTreeMap<String, String>) {
        for entry in std::fs::read_dir(root.join(rel)).unwrap().flatten() {
            let rel = rel.join(entry.file_name());
            if entry.file_type().unwrap().is_dir() {
                walk(root, &rel, out);
            } else {
                // Keyed with "/" on every platform, as the expected names are (ACH-601).
                out.insert(rel.to_string_lossy().replace('\\', "/"), std::fs::read_to_string(root.join(&rel)).unwrap());
            }
        }
    }
    let mut out = BTreeMap::new();
    walk(dir, Path::new(""), &mut out);
    out
}

fn owner(value: &Value) -> Owner {
    Owner { agent_id: value["agentId"].as_str().unwrap().into(), name: value["name"].as_str().unwrap().into() }
}

fn strings(value: &Value) -> Vec<String> {
    value.as_array().unwrap().iter().map(|v| v.as_str().unwrap().to_string()).collect()
}

fn records<'a>(stores: &'a mut Stores, step: &Value) -> &'a mut MergeRecords {
    if step["which"] == "forwards" { &mut stores.forwards } else { &mut stores.merges }
}

/// One step, as the oracle's `run` takes it: what it returned (None for undefined), or what it threw.
fn run(stores: &mut Stores, dir: &Path, step: &Value) -> Result<Option<Value>, Thrown> {
    let text = |k: &str| step[k].as_str().unwrap_or_default().to_string();
    let project = text("projectId");
    match step["op"].as_str().unwrap() {
        "branchOwner" => stores.owners.branch_owner(&project, &text("branch"), step["asOf"].as_f64()),
        "noteBranch" => stores.owners.note_branch(&project, step["branch"].as_str(), &owner(&step["owner"]), step["at"].as_f64().unwrap()).map(|()| None),
        "noteCommits" => stores.owners.note_commits(&project, &strings(&step["hashes"]), &owner(&step["owner"])).map(|()| None),
        "commitOwner" => stores.owners.commit_owner(&project, &text("hash")),
        "markSeen" => stores.owners.mark_seen(&project, &strings(&step["entries"])).map(|()| None),
        "seenSet" => stores.owners.seen_set(&project).map(|set| {
            let mut list: Vec<String> = set.into_iter().collect();
            list.sort();
            Some(json!(list))
        }),
        "save" => stores.owners.save().map(|()| None).map_err(|e| e.to_string()),
        "taskRefs" => Ok(Some(json!(task_refs(&text("text"))))),
        "limit" => {
            stores.owners.limit = step["n"].as_u64().unwrap() as usize;
            Ok(None)
        }
        "snapshot" if step["which"] == "owners" => Ok(Some(stores.owners.snapshot())),
        "snapshot" => Ok(Some(records(stores, step).snapshot())),
        "list" => records(stores, step).list(&text("repo")).map(|list| Some(Value::Array(list))),
        "merge" => records(stores, step).merge(&text("repo"), step["found"].as_array().unwrap()).map(|()| None),
        "reload" => {
            let limit = stores.owners.limit;
            *stores = open(dir, limit);
            Ok(None)
        }
        "write" => {
            let file = dir.join(text("file"));
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, text("text")).unwrap();
            Ok(None)
        }
        other => panic!("unknown step {other}"),
    }
}

#[test]
fn the_work_files_are_written_as_typescripts_stores_write_them() {
    let cases: Value = serde_json::from_str(include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/testdata/work-writer/cases.json"))).expect("cases.json (testdata/work-writer/oracle.mjs writes it)");
    let dir = tempfile::tempdir().unwrap();
    let mut stores = open(dir.path(), 5_000);
    let steps = cases["steps"].as_array().unwrap();
    assert!(steps.len() > 100, "the oracle's whole script");
    for (i, case) in steps.iter().enumerate() {
        let step = &case["step"];
        let (result, threw) = match run(&mut stores, dir.path(), step) {
            Ok(value) => (value.map(|v| js::stringify(&v)), false),
            Err(_) => (None, true),
        };
        assert_eq!(threw, case["threw"].as_bool().unwrap(), "step {i} {step}: threw");
        if !threw {
            assert_eq!(result.as_deref(), case["result"].as_str(), "step {i} {step}: what it returned");
        }
        let expected: BTreeMap<String, String> = case["files"].as_object().unwrap().iter().map(|(k, v)| (k.clone(), v.as_str().unwrap().to_string())).collect();
        assert_eq!(files(dir.path()), expected, "step {i} {step}: the files after it");
    }
}

/// The trim past the limit happens without marking the file changed: a save then writes nothing,
/// and the next real change writes the trimmed commits with it (TypeScript's order of events).
#[test]
fn a_trim_alone_is_not_saved() {
    let dir = tempfile::tempdir().unwrap();
    let mut owners = WorkOwners::new(Some(dir.path()));
    let ada = Owner { agent_id: "a1".into(), name: "Ada".into() };
    owners.note_commits("p", &["c1".into(), "c2".into(), "c3".into()], &ada).unwrap();
    owners.save().unwrap();
    let saved = std::fs::read_to_string(dir.path().join("owners.json")).unwrap();
    owners.limit = 1;
    owners.note_commits("p", &["c3".into()], &ada).unwrap();
    owners.save().unwrap();
    assert_eq!(std::fs::read_to_string(dir.path().join("owners.json")).unwrap(), saved, "nothing marked it changed");
    owners.mark_seen("p", &["e".into()]).unwrap();
    owners.save().unwrap();
    let now: Value = serde_json::from_str(&std::fs::read_to_string(dir.path().join("owners.json")).unwrap()).unwrap();
    assert_eq!(now["p"]["commits"], json!({ "c3": { "agentId": "a1", "name": "Ada" } }));
}

#[test]
fn reused_branch_names_do_not_reassign_earlier_commits_or_merges() {
    let dir = tempfile::tempdir().unwrap();
    let mut owners = WorkOwners::new(Some(dir.path()));
    let cy = Owner { agent_id: "cy".into(), name: "Cy".into() };
    let fen = Owner { agent_id: "fen".into(), name: "Fen".into() };
    owners.note_branch("p", Some("fix/x"), &cy, 1000.0).unwrap();
    owners.note_commits("p", &["a".into(), "b".into()], &cy).unwrap();
    owners.note_commits("p", &["b".into(), "c".into()], &fen).unwrap();
    for (hash, name) in [("a","Cy"), ("b","Cy"), ("c","Fen")] {
        assert_eq!(owners.commit_owner("p", hash).unwrap().unwrap()["name"], name);
    }
    owners.note_branch("p", Some("fix/x"), &fen, 5000.0).unwrap();
    assert_eq!(owners.branch_owner("p", "fix/x", None).unwrap().unwrap()["name"], "Fen");
    assert_eq!(owners.branch_owner("p", "fix/x", Some(2000.0)).unwrap(), None);
    owners.note_branch("p", Some("main"), &cy, 5000.0).unwrap();
    assert_eq!(owners.branch_owner("p", "main", None).unwrap(), None);
    owners.mark_seen("p", &["e1".into()]).unwrap();
    owners.save().unwrap();
    assert!(dir.path().join("owners.json").exists());
    let mut again = WorkOwners::new(Some(dir.path()));
    assert_eq!(again.commit_owner("p", "a").unwrap().unwrap()["name"], "Cy");
    assert!(again.seen_set("p").unwrap().contains("e1"));
    let mut memory = WorkOwners::new(None);
    memory.note_branch("p", Some("fix/y"), &cy, 1000.0).unwrap();
    memory.save().unwrap();
    assert_eq!(memory.branch_owner("p", "fix/y", None).unwrap().unwrap()["name"], "Cy");
}
