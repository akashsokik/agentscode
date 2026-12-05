use super::*;
use super::{homes::*, profile::*, words::*};
use serde_json::json;
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc,
};
struct Fixed(AtomicUsize);
impl Runtime for Fixed {
    fn now(&self) -> i64 {
        1762346533123
    }
    fn uuid(&self) -> String {
        format!(
            "{:08x}-0000-4000-8000-000000000000",
            self.0.fetch_add(1, Ordering::SeqCst) + 1
        )
    }
}
fn cases() -> Value {
    serde_json::from_str(include_str!("../../testdata/dreams/cases.json")).unwrap()
}
#[test]
fn ts_memory_profile_and_validation_oracle() {
    let f = cases();
    let entries: Vec<Entry> = serde_json::from_value(f["entries"].clone()).unwrap();
    assert_eq!(render_memory("Ada", &entries), f["memoryRendered"]);
    assert_eq!(
        serde_json::to_value(parse_memory(f["memoryRendered"].as_str().unwrap())).unwrap(),
        f["memoryParsed"]
    );
    let parsed = parse_profile(f["profileRendered"].as_str().unwrap());
    assert_eq!(serde_json::to_value(&parsed).unwrap(), f["profileParsed"]);
    assert_eq!(render_profile(&parsed), f["profileRendered"]);
    for c in f["corpus"].as_array().unwrap() {
        assert_eq!(
            looks_secret(c["text"].as_str().unwrap()),
            c["secret"].as_bool().unwrap(),
            "{}",
            c["text"]
        );
    }
    for c in f["reserved"].as_array().unwrap() {
        assert_eq!(
            reserved_home_file(c["path"].as_str().unwrap()),
            c["value"].as_bool().unwrap(),
            "{c}"
        );
    }
    for c in f["checked"].as_array().unwrap() {
        let actual = match check_entry(&c["text"], &c["why"]) {
            Ok((text, why)) => json!({"ok":{"text":text,"why":why}}),
            Err(e) => json!({"error":e}),
        };
        let expected = if c.get("ok").is_some() {
            json!({"ok":c["ok"]})
        } else {
            json!({"error":c["error"]})
        };
        assert_eq!(actual, expected, "{c}");
    }
    for c in f["pairs"].as_array().unwrap() {
        assert_eq!(
            same_fact(c["a"].as_str().unwrap(), c["b"].as_str().unwrap()),
            c["same"].as_bool().unwrap(),
            "{c}"
        );
    }
    for c in f["words"].as_array().unwrap() {
        let words = distinctive(c["text"].as_str().unwrap())
            .into_iter()
            .map(|w| json!({"key":w.key,"forms":w.forms}))
            .collect::<Vec<_>>();
        assert_eq!(json!(words), c["words"], "{c}");
    }
}
#[test]
fn ts_mutation_bytes_and_proposal_rejection() {
    let f = cases();
    let root = tempfile::tempdir().unwrap();
    let runtime = Arc::new(Fixed(AtomicUsize::new(0)));
    let homes = AgentHomes::new(root.path().join("agents"), runtime.clone());
    let agent: Agent = serde_json::from_value(f["agent"].clone()).unwrap();
    homes.ensure(&agent).unwrap();
    let mut operations = vec![];
    let a = homes
        .remember(&agent, &json!("Use tabs."), &json!("User asked."), None)
        .unwrap();
    operations.push(json!(a));
    operations.push(json!(homes
        .remember(&agent, &json!("Use tabs."), &json!("Ignored."), None)
        .unwrap()));
    let b = homes
        .remember(&agent, &json!("Keep replies brief."), &Value::Null, None)
        .unwrap();
    operations.push(json!(b));
    operations.push(json!(homes
        .update(
            &agent,
            &a.entry.id,
            &json!("Use tabs for indentation."),
            None,
            Some("dream-2")
        )
        .unwrap()));
    operations.push(json!(homes
        .merge(
            &agent,
            &[a.entry.id, b.entry.id],
            &json!("Use tabs and brief replies."),
            &json!("Keep both."),
            Some("dream-3")
        )
        .unwrap()));
    for (actual, expected) in operations
        .iter_mut()
        .zip(f["operations"].as_array().unwrap())
    {
        if expected.get("added").is_none() {
            actual.as_object_mut().unwrap().remove("added");
        }
        assert_eq!(actual, expected);
    }
    assert_eq!(homes.memory_text(&agent).unwrap(), f["memory"]);
    assert!(!homes
        .path(&agent.id)
        .unwrap()
        .join("memory.md.tmp")
        .exists());
    let profile = ProfileStore::new(root.path().into(), runtime);
    assert_eq!(
        json!(profile
            .add(
                &json!("Use tabs."),
                &json!("User said."),
                Meta {
                    agent_id: Some("agent-a".into()),
                    from: Some("Ada".into()),
                    dream_id: Some("dream-3".into())
                }
            )
            .unwrap()),
        f["profileOps"][0]
    );
    let p=profile.propose(&json!({"kind":"inference","text":"Use concise answers.","why":"Repeated preference.","agentId":"agent-a","from":" Ada\n ","dreamId":"dream-4"})).unwrap();
    assert_eq!(p, f["profileOps"][1]);
    assert_eq!(
        profile.decide(p["id"].as_str().unwrap(), false).unwrap(),
        f["profileOps"][2]
    );
    assert_eq!(read(&root.path().join("user.md")), f["user"]);
    assert_eq!(
        read(&root.path().join("user.proposals.json")),
        f["proposals"]
    );
    assert_eq!(
        profile
            .learn(
                &json!("Prefer concise answers."),
                &Value::Null,
                Meta::default()
            )
            .unwrap_err()
            .status,
        409
    );
    assert_eq!(profile.entries().len(), 1);
}
#[test]
fn memory_path_and_shrinking_full_memory() {
    let root = tempfile::tempdir().unwrap();
    let homes = AgentHomes::new(root.path().into(), Arc::new(Fixed(AtomicUsize::new(0))));
    let agent = Agent {
        id: "a".into(),
        name: "Ada".into(),
        instructions: "soul".into(),
    };
    for bad in ["", ".", "..", "../other", "a/b", "a\\b", "a\0b"] {
        assert!(homes.path(bad).is_err());
    }
    homes.ensure(&agent).unwrap();
    let entries = (0..12)
        .map(|i| {
            Entry::new(
                format!("{i:08x}"),
                format!("Entry {i}: {}", "long ".repeat(160)),
                String::new(),
                0,
                None,
            )
        })
        .collect::<Vec<_>>();
    homes
        .restore_memory(&agent, &render_memory("Ada", &entries))
        .unwrap();
    assert!(homes
        .remember(&agent, &json!("Add one more."), &Value::Null, None)
        .is_err());
    homes
        .update(&agent, "00000000", &json!("Shorter."), None, None)
        .unwrap();
    assert_eq!(homes.memory(&agent).unwrap()[0].text, "Shorter.");
    homes.restore_memory(&agent, "").unwrap();
    assert!(homes.memory(&agent).unwrap().is_empty());
}
