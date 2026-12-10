//! testdata/leads/cases.json, TypeScript's own answers, replayed byte for byte.
use super::*;
use serde_json::Value;

fn cases() -> Value { serde_json::from_str(include_str!("../../testdata/leads/cases.json")).unwrap() }
fn strs(v: &Value) -> Vec<&str> { v.as_array().unwrap().iter().map(|s| s.as_str().unwrap()).collect() }

#[test]
fn the_leads_lines_are_typescripts() {
    let cases = cases();
    for case in cases["agent"].as_array().unwrap() {
        let others: Vec<OtherLead> = case["others"].as_array().unwrap().iter().map(|o| OtherLead { project: o["project"].as_str().unwrap(), lead: o["lead"].as_str().unwrap() }).collect();
        assert_eq!(agent_leads_text(&strs(&case["leading"]), &others), case["text"].as_str().unwrap());
    }
    for case in cases["super"].as_array().unwrap() {
        let led: Vec<Led> = case["led"].as_array().unwrap().iter().map(|l| Led { project: l["project"].as_str().unwrap(), lead: l["lead"].as_str().unwrap(), stopped: l["stopped"] == true }).collect();
        assert_eq!(super_leads_text(&led), case["text"].as_str().unwrap());
    }
}

#[test]
fn the_autonomy_texts_are_typescripts() {
    let cases = cases();
    for case in cases["autonomy"].as_array().unwrap() {
        let ask = ASK_FIRST_KEYS.map(|k| case["askFirst"][k] == true);
        assert_eq!(autonomy_instructions(case["level"].as_str().unwrap(), ask, case["paused"] == true), case["text"].as_str().unwrap(), "{case}");
    }
    for case in cases["cleaned"].as_array().unwrap() {
        let (level, ask) = clean_autonomy(case["raw"].as_object().unwrap());
        assert_eq!(level, case["clean"]["superAutonomy"].as_str().unwrap());
        assert_eq!(ask, ASK_FIRST_KEYS.map(|k| case["clean"]["superAskFirst"][k] == true), "{case}");
    }
}
