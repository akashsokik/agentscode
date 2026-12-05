//! The texts against the TypeScript golden table (tests/mailTexts.test.ts writes it).

use super::*;

fn golden() -> Value {
    let file = concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fixtures/mail/text-golden.json");
    serde_json::from_str(&std::fs::read_to_string(file).expect("the mail texts golden table (tests/mailTexts.test.ts writes it)")).unwrap()
}

fn s(v: &Value) -> &str { v.as_str().unwrap() }
fn strings(v: &Value) -> Vec<String> { v.as_array().unwrap().iter().map(|x| s(x).to_string()).collect() }
fn opt(v: &Value) -> Option<String> { v.as_str().map(String::from) }

#[test]
fn matches_the_typescript_golden_table() {
    let g = golden();
    let codes = strings(&g["codes"]);
    for c in g["keys"].as_array().unwrap() {
        assert_eq!(issue_keys_in(s(&c["text"]), None), strings(&c["all"]), "keys in {}", c["text"]);
        assert_eq!(issue_keys_in(s(&c["text"]), Some(&codes)), strings(&c["known"]), "known keys in {}", c["text"]);
    }
    for c in g["branches"].as_array().unwrap() { assert_eq!(issue_branch_name("ACH-9", s(&c["title"])), s(&c["branch"])); }
    for c in g["commits"].as_array().unwrap() { assert_eq!(commits_in(c["text"].as_str()), strings(&c["commits"]), "commits in {}", c["text"]); }
    let issues = g["issues"].as_array().unwrap();
    for c in g["moved"].as_array().unwrap() {
        let issue = issues.iter().find(|i| i["key"] == c["key"]).unwrap();
        assert_eq!(moved_since(issue, c["ts"].as_f64().unwrap()), opt(&c["clause"]), "{} since {}", c["key"], c["ts"]);
    }
    for c in g["news"].as_array().unwrap() { assert_eq!(issue_news_line(&strings(&c["keys"]), c["ts"].as_f64().unwrap(), issues), opt(&c["line"])); }
    for c in g["delegations"].as_array().unwrap() {
        assert_eq!(delegation_text(&c["delegation"], s(&c["hint"])), s(&c["text"]));
        assert_eq!(c["delegation"].get("issue").map(issue_handoff), opt(&c["handoff"]));
    }
    for c in g["reports"].as_array().unwrap() { assert_eq!(report_text(&c["delegation"], &c["report"]), s(&c["text"])); }
    let messages: Vec<&Value> = g["messages"].as_array().unwrap().iter().map(|c| &c["message"]).collect();
    for c in g["messages"].as_array().unwrap() {
        let m = &c["message"];
        assert_eq!(plain_mail(m), c["plain"].as_bool().unwrap(), "plain {}", m["id"]);
        assert_eq!(mail_issue_keys(m, &codes), strings(&c["keys"]), "keys {}", m["id"]);
        assert_eq!(without_decision_hint(s(&m["text"])), s(&c["withoutHint"]));
        assert_eq!(delivery_prompt(m, None), s(&c["delivery"]));
        assert_eq!(delivery_prompt(m, Some("NEWS LINE")), s(&c["deliveryWithNews"]));
        assert_eq!(side_prompt(m), s(&c["side"]));
    }
    for c in g["batches"].as_array().unwrap() {
        let list: Vec<&Value> = strings(&c["ids"]).iter().map(|id| *messages.iter().find(|m| m["id"] == *id.as_str()).unwrap()).collect();
        let mut news = |m: &Value| (m["id"] == "m2").then(|| "NEWS FOR m2".to_string());
        assert_eq!(batch_prompt(&list, &mut news), s(&c["text"]), "batch {}", c["ids"]);
    }
    for c in g["midTurn"].as_array().unwrap() {
        assert_eq!(mid_turn_prompt(&messages[..3], &strings(&c["notes"]), c["userTurn"].as_bool().unwrap()), s(&c["text"]));
    }
}
