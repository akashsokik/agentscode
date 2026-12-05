//! Parity with server/usage.ts's parsers (ACH-304): testdata/usage/cases.json is TypeScript's own answer
//! for each input (oracle.mjs), and every Rust parser must give the same windows, or the same error.

use super::*;
use serde_json::json;

fn cases() -> Value {
    serde_json::from_str(include_str!("../testdata/usage/cases.json")).expect("cases.json")
}

/// Numbers compared as JavaScript holds them (one f64), so `7` and `7.0` are the same.
fn same(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => x.as_f64() == y.as_f64(),
        (Value::Array(x), Value::Array(y)) => x.len() == y.len() && x.iter().zip(y).all(|(p, q)| same(p, q)),
        (Value::Object(x), Value::Object(y)) => x.len() == y.len() && x.iter().all(|(k, v)| y.get(k).is_some_and(|w| same(v, w))),
        _ => a == b,
    }
}

fn check(kind: &str, got: Read, case: &Value) {
    let input = &case["input"];
    match (got, case.get("windows"), case.get("error")) {
        (Ok(windows), Some(want), _) => {
            let got = serde_json::to_value(&windows).unwrap();
            assert!(same(&got, want), "{kind} {input}: got {got}, TypeScript {want}");
        }
        (Err(error), _, Some(want)) => {
            assert_eq!(json!({ "message": error.message, "unavailable": error.unavailable }), *want, "{kind} {input}");
        }
        (got, _, _) => panic!("{kind} {input}: got {got:?}, TypeScript {case}"),
    }
}

#[test]
fn codex_limits_as_typescript_reads_them() {
    for case in cases()["codex"].as_array().unwrap() {
        check("codex", Ok(parse_codex_limits(&case["input"])), case);
    }
}

#[test]
fn claude_usage_as_typescript_reads_it() {
    for case in cases()["claude"].as_array().unwrap() {
        check("claude", parse_claude_usage(&case["input"]), case);
    }
}

#[test]
fn antigravity_usage_as_typescript_reads_it() {
    for case in cases()["agy"].as_array().unwrap() {
        check("agy", parse_antigravity_usage(&case["input"]), case);
    }
}

#[test]
fn antigravity_quota_lines_as_typescript_reads_them() {
    for case in cases()["quota"].as_array().unwrap() {
        let got = parse_antigravity_quota_text(case["input"].as_str().unwrap(), case["now"].as_i64().unwrap());
        let got = got.map(|w| serde_json::to_value(w).unwrap()).unwrap_or(Value::Null);
        assert!(same(&got, &case["window"]), "quota {}: got {got}, TypeScript {}", case["input"], case["window"]);
    }
}

#[test]
fn timestamps_as_typescript_reads_them() {
    for case in cases()["timestamps"].as_array().unwrap() {
        let input = if case["input"] == "NaN" { json!(null) } else { case["input"].clone() };
        let got = timestamp_ms(&input).map(Value::from).unwrap_or(Value::Null);
        assert!(same(&got, &case["ms"]), "timestamp {input}: got {got}, TypeScript {}", case["ms"]);
    }
}
