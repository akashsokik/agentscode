//! Replays tests/fixtures/issues/issue-feed.json (ACH-425): each run of manager.ts issueFeed as the
//! TypeScript oracle recorded it (tests/issueFeedTrace.test.ts). From the same agents, projects,
//! messages, issues and counts already seen, the Rust feed must leave the same issueUpdates, ledUpdates
//! and heldNotes, ask the SuperAgent's watcher for the same notes and wake the same leads, in order.

use super::*;

fn golden() -> Value {
    let file = concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fixtures/issues/issue-feed.json");
    serde_json::from_str(&std::fs::read_to_string(file).expect("the issue feed fixture (tests/issueFeedTrace.test.ts writes it)")).unwrap()
}

#[derive(Default)]
struct Recorded {
    batches: Vec<Value>,
    notes: Vec<Value>,
    wakes: Vec<Value>,
}

impl FeedHost for Recorded {
    fn note(&mut self, agent_id: &str, key: String, text: String) {
        self.notes.push(json!({ "agentId": agent_id, "key": key, "text": text }));
    }
    fn finish_batches(&mut self) -> Vec<Value> {
        std::mem::take(&mut self.batches)
    }
    fn wake_for_batch(&mut self, lead_id: &str, text: &str) {
        self.wakes.push(json!({ "leadId": lead_id, "text": text }));
    }
}

const FIELDS: [&str; 3] = ["issueUpdates", "ledUpdates", "heldNotes"];

fn feed_fields(store: &Store) -> Vec<Value> {
    store
        .agents()
        .map(|a| {
            let mut out = Map::new();
            out.insert("id".into(), a["id"].clone());
            for f in FIELDS {
                if let Some(v) = a.get(f) {
                    out.insert(f.into(), v.clone());
                }
            }
            Value::Object(out)
        })
        .collect()
}

/// One recorded run, here: what the Rust feed did.
fn replay(run: &Value) -> Value {
    let dir = tempfile::tempdir().unwrap();
    let input = &run["input"];
    let state = json!({ "projects": input["projects"], "agents": input["agents"], "messages": input["messages"] });
    std::fs::write(dir.path().join("state.json"), state.to_string()).unwrap();
    let mut store = Store::open(dir.path()).unwrap();
    let seen: HashMap<String, usize> = input["seen"].as_array().unwrap().iter().map(|p| (p[0].as_str().unwrap().to_string(), p[1].as_u64().unwrap() as usize)).collect();
    let issues: Vec<Map<String, Value>> = input["issues"].as_array().unwrap().iter().map(|i| i.as_object().unwrap().clone()).collect();
    let mut host = Recorded { batches: run["batches"].as_array().cloned().unwrap_or_default(), ..Default::default() };
    IssueFeed::with_seen(seen).record(&mut store, &issues, &mut host);
    json!({ "agents": feed_fields(&store), "notes": host.notes, "wakes": host.wakes })
}

#[test]
fn every_feed_run_typescript_recorded_does_the_same_here() {
    let golden = golden();
    let runs = golden["runs"].as_array().unwrap();
    assert!(runs.len() >= 40, "{} runs", runs.len());
    let (mut notes, mut wakes, mut lines) = (0, 0, 0);
    for (n, run) in runs.iter().enumerate() {
        let here = replay(run);
        assert_eq!(here, run["out"], "run {n}: {}", serde_json::to_string(&run["input"]["issues"].as_array().unwrap().iter().map(|i| &i["key"]).collect::<Vec<_>>()).unwrap());
        notes += run["out"]["notes"].as_array().unwrap().len();
        wakes += run["out"]["wakes"].as_array().unwrap().len();
        lines += run["out"]["agents"].as_array().unwrap().iter().map(|a| FIELDS.iter().map(|f| a.get(*f).and_then(Value::as_array).map_or(0, Vec::len)).sum::<usize>()).sum::<usize>();
    }
    // What the fixture covers, so a thinner recording is noticed.
    assert!(notes >= 10 && wakes >= 3 && lines >= 100, "notes {notes}, wakes {wakes}, lines {lines}");
}

#[test]
fn issue_keys_sort_as_locale_compare_numeric_does() {
    let mut keys = vec!["WEB-10", "WEB-9", "WEB-100", "API-2"];
    keys.sort_by(|a, b| key_order(a, b));
    assert_eq!(keys, ["API-2", "WEB-9", "WEB-10", "WEB-100"]);
}

#[test]
fn the_seen_counts_start_from_what_is_there() {
    let issue = |id: &str, n: usize| json!({ "id": id, "activity": vec![json!({ "kind": "created" }); n] }).as_object().unwrap().clone();
    let feed = IssueFeed::from(&[issue("a", 2), issue("b", 0)]);
    let seen = feed.seen.lock().unwrap();
    assert_eq!((seen.get("a"), seen.get("b")), (Some(&2), Some(&0)));
}

#[test]
fn a_lead_keeps_its_last_30_lines_and_a_holder_its_last_20_notes() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("state.json"), json!({ "agents": [{ "id": "d", "name": "Dee", "role": "lead" }] }).to_string()).unwrap();
    let mut store = Store::open(dir.path()).unwrap();
    for n in 0..35 {
        tell_lead(&mut store, "d", &format!("line {n}"), Some("p"));
        push_last(store.agent_mut("d").unwrap(), "heldNotes", json!(format!("note {n}")), 20);
    }
    let agent = store.agent("d").unwrap();
    let list = |f: &str| agent[f].as_array().unwrap().clone();
    assert_eq!((list("issueUpdates").len(), list("ledUpdates").len(), list("heldNotes").len()), (30, 30, 20));
    assert_eq!((list("issueUpdates")[0].clone(), list("heldNotes")[0].clone()), (json!("line 5"), json!("note 15")));
    assert_eq!(list("ledUpdates")[29], json!({ "projectId": "p", "text": "line 34" }));
}
