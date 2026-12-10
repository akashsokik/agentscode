//! The SuperAgent gate against TypeScript's table (tests/coreSuperGateGolden.test.ts).

use super::*;

fn golden() -> Value {
    let file = concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fixtures/super/gate-golden.json");
    serde_json::from_str(&std::fs::read_to_string(file).expect("the gate golden (tests/coreSuperGateGolden.test.ts writes it)")).unwrap()
}

#[test]
fn the_verdict_is_typescript_s_for_every_kind_level_and_switch() {
    let golden = golden();
    let rows = golden["verdicts"].as_array().unwrap();
    assert_eq!(rows.len(), ACTION_KINDS.len() * 3 * 16);
    for row in rows {
        let ask_first = AskFirst::from_json(Some(&row["askFirst"]));
        let got = action_verdict(row["kind"].as_str().unwrap(), row["level"].as_str().unwrap(), &ask_first);
        assert_eq!(got, row["verdict"].as_str().unwrap(), "{row}");
    }
}

#[test]
fn the_git_guard_reads_each_hand_off_as_typescript_does() {
    for row in golden()["texts"].as_array().unwrap() {
        let text = row["text"].as_str().unwrap();
        assert_eq!(forbidden_git(text), row["forbidden"].as_str(), "forbiddenGit {text:?}");
        let gated: Vec<&str> = row["gated"].as_array().unwrap().iter().map(|v| v.as_str().unwrap()).collect();
        assert_eq!(gated_verbs(text), gated, "gatedVerbs {text:?}");
    }
}
