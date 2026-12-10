use super::*;
use std::path::Path;

fn golden() -> Value {
    let file = Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/core-lifecycle/agent-rules.json");
    serde_json::from_str(&std::fs::read_to_string(file).expect("tests/agentRulesGolden.test.ts writes it")).unwrap()
}

fn look_json(look: Option<Look>) -> Value { look.map(Look::to_json).unwrap_or(Value::Null) }

fn look_of(v: &Value) -> Look { clean_look(Some(v)).expect("a look") }

/// `'<undefined>'` in the golden is JavaScript's undefined.
fn arg(v: &Value) -> Option<&Value> { (v != "<undefined>").then_some(v) }

#[test]
fn agent_rules_match_typescript() {
    let g = golden();
    for c in g["fromId"].as_array().unwrap() {
        assert_eq!(look_from_id(c["id"].as_str().unwrap()).to_json(), c["look"], "{c}");
    }
    for c in g["clean"].as_array().unwrap() {
        assert_eq!(look_json(clean_look(Some(&c["value"]))), c["look"], "{c}");
    }
    for c in g["superPair"].as_array().unwrap() {
        assert_eq!(is_super_pair(c["shape"].as_str().unwrap(), c["color"].as_str().unwrap()), c["is"] == true, "{c}");
    }
    for c in g["agentLooks"].as_array().unwrap() {
        assert_eq!(agent_look(&c["agent"]).to_json(), c["look"], "{c}");
    }
    let taken_sets: Vec<Vec<Look>> = g["takenSets"].as_array().unwrap().iter().map(|set| set.as_array().unwrap().iter().map(look_of).collect()).collect();
    for c in g["fresh"].as_array().unwrap() {
        let values: Vec<f64> = g["randoms"][c["random"].as_u64().unwrap() as usize].as_array().unwrap().iter().map(|v| v.as_f64().unwrap()).collect();
        let mut i = 0;
        let mut random = || { let v = values[i % values.len()]; i += 1; v };
        assert_eq!(fresh_look(&taken_sets[c["taken"].as_u64().unwrap() as usize], &mut random).to_json(), c["look"], "{c}");
    }
    for c in g["projectIds"].as_array().unwrap() {
        let got = match normalize_project_ids(arg(&c["raw"]), arg(&c["legacy"])) {
            None => json!("<undefined>"),
            Some(None) => Value::Null,
            Some(Some(ids)) => json!(ids),
        };
        assert_eq!(got, c["ids"], "{c}");
    }
    for c in g["engines"].as_array().unwrap() {
        let info = (!c["info"].is_null()).then_some(&c["info"]);
        assert_eq!(json!(engine_problem(c["engine"].as_str().unwrap(), info, c["beyond"] == true)), c["problem"], "{c}");
    }
    for c in g["versions"].as_array().unwrap() {
        assert_eq!(version_below(c["a"].as_str().unwrap(), c["b"].as_str().unwrap()), c["below"] == true, "{c}");
    }
    for c in g["tiers"].as_array().unwrap() {
        assert_eq!(json!(service_tiers(c["model"].as_str().unwrap(), &g["catalog"])), c["tiers"], "{c}");
    }
    // manager.ts init's looks (ACH-380): [id, look] pairs in the agents' order, as the Maps iterate.
    let pairs = |list: Vec<(String, Look)>| json!(list.into_iter().map(|(id, look)| json!([id, look.to_json()])).collect::<Vec<_>>());
    for c in g["looks"].as_array().unwrap() {
        let team: Vec<&Value> = g["teams"][c["team"].as_u64().unwrap() as usize].as_array().unwrap().iter().collect();
        let is: Vec<Value> = team.iter().map(|a| json!(a.get("avatar").is_some_and(is_look))).collect();
        assert_eq!(json!(is), c["isLook"], "isLook, team {}", c["team"]);
        assert_eq!(pairs(migrate_looks(&team)), c["migrated"], "migrateLooks, team {}", c["team"]);
        for a in c["assigned"].as_array().unwrap() {
            let values: Vec<f64> = g["randoms"][a["random"].as_u64().unwrap() as usize].as_array().unwrap().iter().map(|v| v.as_f64().unwrap()).collect();
            let mut i = 0;
            let mut random = || { let v = values[i % values.len()]; i += 1; v };
            assert_eq!(pairs(assign_looks(&team, &mut random)), a["looks"], "assignLooks, team {}, random {}", c["team"], a["random"]);
        }
    }
}

#[test]
fn effort_is_a_short_lower_case_word() {
    assert_eq!(valid_effort(None).unwrap(), "");
    assert_eq!(valid_effort(Some(&json!("  HIGH "))).unwrap(), "high");
    assert_eq!(valid_effort(Some(&json!("x"))).unwrap_err(), "Unknown effort level.");
    assert_eq!(valid_effort(Some(&json!("extra-high"))).unwrap_err(), "Unknown effort level.");
    assert_eq!(role_preset("nope").name, "Custom");
    assert_eq!(role_preset("lead").autonomy, "ask");
}
