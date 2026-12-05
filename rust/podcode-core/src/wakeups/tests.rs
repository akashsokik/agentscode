//! The Rust wake-ups core against the TypeScript functions' golden table (tests/wakeupsGolden.test.ts
//! writes it from tests/fixtures/wakeups/cases.ts): the same inputs, the same answers, JSON included.

use super::*;
use serde_json::Value;

fn golden() -> Value {
    let file = concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fixtures/wakeups/wakeups-golden.json");
    serde_json::from_str(&std::fs::read_to_string(file).expect("the wake-ups golden table (tests/wakeupsGolden.test.ts writes it)")).unwrap()
}

fn cases<'a>(table: &'a Value, name: &str) -> &'a Vec<Value> {
    table[name].as_array().unwrap_or_else(|| panic!("the golden has no {name} cases"))
}

fn list(value: &Value) -> Vec<Value> {
    value.as_array().cloned().unwrap_or_default()
}

fn json(values: &[Value]) -> String {
    serde_json::to_string(&Value::Array(values.to_vec())).unwrap()
}

/// JavaScript's String(number) for the whole numbers the cases use.
fn js_number(n: f64) -> String {
    if n.fract() == 0.0 && n.abs() < 1e15 { format!("{}", n as i64) } else { n.to_string() }
}

#[test]
fn checkback_delay_reads_in_as_typescript_does() {
    let table = golden();
    for case in cases(&table, "checkbackDelay") {
        let got = checkback_delay(&case["in"]);
        match case.get("ok") {
            Some(ms) => assert_eq!(got, Ok(ms.as_i64().unwrap()), "in = {}", case["in"]),
            None => assert_eq!(got, Err(case["error"].as_str().unwrap()), "in = {}", case["in"]),
        }
    }
    assert!(cases(&table, "checkbackDelay").len() > 40);
}

#[test]
fn due_wakes_matches() {
    let table = golden();
    for case in cases(&table, "dueWakes") {
        let (checkbacks, watches) = due_wakes(&list(&case["checkbacks"]), &list(&case["watches"]), case["now"].as_f64().unwrap());
        assert_eq!(json(&checkbacks), case["out"]["checkbacks"].as_str().unwrap(), "{}", case["name"]);
        assert_eq!(json(&watches), case["out"]["watches"].as_str().unwrap(), "{}", case["name"]);
    }
}

#[test]
fn with_hit_keeps_key_order_and_the_latest_ten() {
    let table = golden();
    for case in cases(&table, "withHit") {
        let out = with_hit(&case["watch"], case["line"].as_str().unwrap());
        assert_eq!(serde_json::to_string(&out).unwrap(), case["out"].as_str().unwrap());
    }
}

#[test]
fn watch_hits_match_with_utf16_clipping() {
    let table = golden();
    for case in cases(&table, "watchHits") {
        let issues = list(&case["issues"]);
        let issue = issues.iter().find(|i| i["id"] == case["issueId"]).unwrap();
        let got: Vec<Value> = watch_hits(&issues, issue, &case["event"], case["who"].as_str().unwrap())
            .into_iter()
            .map(|h| serde_json::json!({ "watchedId": h.watched_id, "on": h.on, "line": h.line }))
            .collect();
        assert_eq!(Value::Array(got), case["out"], "{}", case["name"]);
    }
}

#[test]
fn wake_prompt_matches() {
    let table = golden();
    for case in cases(&table, "wakePrompt") {
        let keys = case["keys"].as_object().unwrap();
        let times = case["times"].as_object().unwrap();
        let out = wake_prompt(
            &list(&case["checkbacks"]),
            &list(&case["watches"]),
            |id| keys.get(id).and_then(Value::as_str).unwrap_or("a removed issue").to_string(),
            |at| times.get(&js_number(at)).and_then(Value::as_str).map(str::to_string).unwrap_or_else(|| format!("t{}", js_number(at))),
        );
        assert_eq!(out, case["out"].as_str().unwrap(), "{}", case["name"]);
    }
}

#[test]
fn consume_matches_and_deletes_empty_lists() {
    let table = golden();
    for case in cases(&table, "consume") {
        let open = case["open"].as_object().unwrap();
        let (checkbacks, watches) = consume(
            &list(&case["checkbacks"]),
            &list(&case["watches"]),
            &list(&case["dueCheckbacks"]),
            &list(&case["dueWatches"]),
            case["now"].as_f64().unwrap(),
            |id| open.get(id).and_then(Value::as_bool),
        );
        let shown = |v: Option<Vec<Value>>| v.map(|v| Value::String(json(&v))).unwrap_or(Value::Null);
        assert_eq!(shown(checkbacks), case["out"]["checkbacks"], "{}", case["name"]);
        assert_eq!(shown(watches), case["out"]["watches"], "{}", case["name"]);
    }
}

#[test]
fn quiet_hours_match_including_the_off_switch() {
    let table = golden();
    for case in cases(&table, "quietHours") {
        let text = |v: &Value| v.as_str().unwrap_or("").to_string();
        let minute = case["hour"].as_u64().unwrap() as u32 * 60 + case["minute"].as_u64().unwrap() as u32;
        assert_eq!(in_quiet_hours(&text(&case["from"]), &text(&case["to"]), minute), case["out"].as_bool().unwrap(), "{case}");
    }
}

#[test]
fn clip_counts_utf16_units_and_never_splits_a_character() {
    assert_eq!(clip("  a \n\t b  ", 10), "a b");
    assert_eq!(clip("abcdef", 6), "abcdef");
    assert_eq!(clip("abcdefg", 6), "abcde…");
    // An emoji is two units: wholly inside the cut it stays, across it it goes whole.
    assert_eq!(clip("abc\u{1F600}defgh", 7), "abc\u{1F600}d…");
    assert_eq!(clip("abcd\u{1F600}efgh", 6), "abcd…");
    assert_eq!(js_len("a\u{1F600}"), 3);
}
