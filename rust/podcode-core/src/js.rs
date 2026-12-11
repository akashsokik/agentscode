//! JavaScript's view of JSON data, for files that must match what TypeScript writes byte for byte.
//! superstore/js.rs is the same code (ACH-271); folding the two into this one is a backlog issue.
//!
//! - `stringify` is `JSON.stringify(value)`: compact; numbers as JavaScript prints them (`3`, not
//!   `3.0`; `1e+21`); strings escaped as JavaScript escapes them; object keys in JavaScript's order.
//! - JavaScript keeps an object's keys in insertion order, except that integer-like keys ("0", "17")
//!   come first, ascending. `normalize` puts parsed objects in that order and `set` keeps it, so a
//!   spread (`{ ...a, k: v }`) is `set` on a clone: an existing key keeps its place, a new one goes last.
//! - `num`, `string`, `is_*` are `typeof` checks; `to_number` is `Number(value)` for what JSON holds.

use serde_json::{Map, Number, Value};
use std::fmt::Write as _;

/// JavaScript's `undefined` as the core's Store holds it (state/jsjson.rs): a key set to it keeps its
/// place in its object, and `JSON.stringify` leaves it out (`null` in an array). It is a marker for
/// values in memory only: whatever leaves the core as JSON goes through [`strip_undefined`] or a
/// writer that skips it (ACH-550).
pub const UNDEFINED: &str = "\u{10FFFF}\u{0}undefined";

/// Whether `value` is the [`UNDEFINED`] marker.
pub fn is_undefined(value: &Value) -> bool { matches!(value, Value::String(s) if s == UNDEFINED) }

/// `JSON.parse(JSON.stringify(value))` for the marker: every key set to undefined is gone, and
/// undefined in an array is null, at any depth. Keys keep their order.
pub fn strip_undefined(value: &mut Value) {
    match value {
        Value::Object(map) => {
            map.retain(|_, item| !is_undefined(item));
            map.values_mut().for_each(strip_undefined);
        }
        Value::Array(items) => {
            for item in items {
                if is_undefined(item) { *item = Value::Null; } else { strip_undefined(item); }
            }
        }
        _ => {}
    }
}

fn holds_undefined(value: &Value) -> bool {
    match value {
        Value::Object(map) => map.values().any(holds_undefined),
        Value::Array(items) => items.iter().any(holds_undefined),
        other => is_undefined(other),
    }
}

/// `value` as the JSON an answer carries: serde's bytes, with the [`UNDEFINED`] marker left out as
/// [`strip_undefined`] leaves it. A value that holds none (nearly every one) is written as it is.
pub fn answer_json(value: &Value) -> String {
    if !holds_undefined(value) { return serde_json::to_string(value).unwrap_or_default(); }
    let mut clean = value.clone();
    strip_undefined(&mut clean);
    serde_json::to_string(&clean).unwrap_or_default()
}

/// `JSON.stringify(value)` for JSON data; the [`UNDEFINED`] marker is written as undefined is.
pub fn stringify(value: &Value) -> String {
    let mut out = String::new();
    write_value(&mut out, value);
    out
}

/// `JSON.stringify(value, null, 2)` for JSON data: two spaces a level, `": "` after a key, and an
/// empty array or object as `[]` or `{}` (ACH-457, the Work files).
pub fn stringify_pretty(value: &Value) -> String {
    let mut out = String::new();
    write_pretty(&mut out, value, 0);
    out
}

fn write_pretty(out: &mut String, value: &Value, depth: usize) {
    let pad = |out: &mut String, depth: usize| {
        out.push('\n');
        out.push_str(&"  ".repeat(depth));
    };
    match value {
        Value::Array(items) if !items.is_empty() => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                pad(out, depth + 1);
                write_pretty(out, item, depth + 1);
            }
            pad(out, depth);
            out.push(']');
        }
        Value::Object(map) if map.values().any(|item| !is_undefined(item)) => {
            out.push('{');
            for (i, (key, item)) in ordered(map).into_iter().filter(|(_, item)| !is_undefined(item)).enumerate() {
                if i > 0 {
                    out.push(',');
                }
                pad(out, depth + 1);
                write_string(out, key);
                out.push_str(": ");
                write_pretty(out, item, depth + 1);
            }
            pad(out, depth);
            out.push('}');
        }
        other => write_value(out, other),
    }
}

fn write_value(out: &mut String, value: &Value) {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => out.push_str(&number_text(n)),
        // JavaScript's undefined (the marker): null here and in an array, left out of an object.
        Value::String(s) if s == UNDEFINED => out.push_str("null"),
        Value::String(s) => write_string(out, s),
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_value(out, item);
            }
            out.push(']');
        }
        Value::Object(map) => {
            out.push('{');
            for (i, (key, item)) in ordered(map).into_iter().filter(|(_, item)| !is_undefined(item)).enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_string(out, key);
                out.push(':');
                write_value(out, item);
            }
            out.push('}');
        }
    }
}

/// The bytes JSON.stringify escapes: the control characters, '"' and '\\'.
const NEEDS_ESCAPE: [bool; 256] = {
    let mut table = [false; 256];
    let mut b = 0;
    while b < 0x20 {
        table[b] = true;
        b += 1;
    }
    table[b'"' as usize] = true;
    table[b'\\' as usize] = true;
    table
};

/// A string as JSON.stringify writes it: `"` and `\` escaped, the short escapes, other controls as `\u00xx`.
/// Runs that need no escape go in as one slice, as state/jsjson.rs writes state.json (ACH-477): one
/// character at a time made every answer the core builds (GET /api/state's 1.7 MB, each event) the
/// core's busiest function (ACH-499). Every byte escaped is ASCII, so each run ends on a character boundary.
pub(crate) fn write_string(out: &mut String, text: &str) {
    out.push('"');
    let mut start = 0;
    for (i, &b) in text.as_bytes().iter().enumerate() {
        if !NEEDS_ESCAPE[b as usize] {
            continue;
        }
        out.push_str(&text[start..i]);
        match b {
            b'"' => out.push_str("\\\""),
            b'\\' => out.push_str("\\\\"),
            0x08 => out.push_str("\\b"),
            0x0c => out.push_str("\\f"),
            b'\n' => out.push_str("\\n"),
            b'\r' => out.push_str("\\r"),
            b'\t' => out.push_str("\\t"),
            _ => {
                let _ = write!(out, "\\u{:04x}", b);
            }
        }
        start = i + 1;
    }
    out.push_str(&text[start..]);
    out.push('"');
}

/// The largest integer a JavaScript number holds exactly.
const SAFE: f64 = 9_007_199_254_740_992.0;

/// A JSON number as JavaScript prints it after JSON.parse.
pub fn number_text(n: &Number) -> String {
    if let Some(i) = n.as_i64() {
        if (i as f64).abs() <= SAFE {
            return i.to_string();
        }
    }
    number_string(n.as_f64().unwrap_or(f64::NAN))
}

/// `String(x)` for a number, and its JSON text (`NaN` and the infinities write `null` in JSON; use `stringify`).
pub fn number_string(x: f64) -> String {
    if x.is_nan() {
        return "NaN".into();
    }
    if x.is_infinite() {
        return if x > 0.0 { "Infinity".into() } else { "-Infinity".into() };
    }
    if x == 0.0 {
        return "0".into();
    }
    // The shortest digits that round-trip, as both Rust and ECMAScript choose them.
    let sci = format!("{:e}", x.abs());
    let (mantissa, exp) = sci.split_once('e').unwrap_or((&sci, "0"));
    let digits: String = mantissa.chars().filter(|c| c.is_ascii_digit()).collect();
    let digits = digits.trim_end_matches('0');
    let digits = if digits.is_empty() { "0" } else { digits };
    let k = digits.len() as i64;
    let n = exp.parse::<i64>().unwrap_or(0) + 1;
    let body = if k <= n && n <= 21 {
        format!("{digits}{}", "0".repeat((n - k) as usize))
    } else if 0 < n && n <= 21 {
        format!("{}.{}", &digits[..n as usize], &digits[n as usize..])
    } else if -6 < n && n <= 0 {
        format!("0.{}{digits}", "0".repeat((-n) as usize))
    } else {
        let e = n - 1;
        let sign = if e < 0 { '-' } else { '+' };
        if k == 1 {
            format!("{digits}e{sign}{}", e.abs())
        } else {
            format!("{}.{}e{sign}{}", &digits[..1], &digits[1..], e.abs())
        }
    };
    if x < 0.0 {
        format!("-{body}")
    } else {
        body
    }
}

/// A JavaScript number as a JSON value: whole numbers as integers, so they compare and print alike.
pub fn js_num(x: f64) -> Value {
    if x.fract() == 0.0 && x.abs() <= SAFE {
        Value::from(x as i64)
    } else {
        Number::from_f64(x).map(Value::Number).unwrap_or(Value::Null)
    }
}

/// `typeof value === 'number'`, as its value.
pub fn num(value: Option<&Value>) -> Option<f64> {
    value.and_then(Value::as_f64)
}

/// `typeof value === 'string'`, as its value.
pub fn string(value: Option<&Value>) -> Option<&str> {
    value.and_then(Value::as_str)
}

/// `Number(value)` for JSON data (missing is `undefined`, so NaN).
pub fn to_number(value: Option<&Value>) -> f64 {
    match value {
        None => f64::NAN,
        Some(Value::Null) => 0.0,
        Some(Value::Bool(b)) => f64::from(u8::from(*b)),
        Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(s)) => string_to_number(s),
        Some(Value::Array(items)) => match items.as_slice() {
            [] => 0.0,
            [only] if !only.is_array() && !only.is_object() => to_number(Some(&Value::String(js_string(only)))),
            _ => f64::NAN,
        },
        Some(Value::Object(_)) => f64::NAN,
    }
}

/// `Number(text)`: trimmed, empty is 0, decimal or 0x/0o/0b, else NaN.
fn string_to_number(text: &str) -> f64 {
    let t = trim(text);
    if t.is_empty() {
        return 0.0;
    }
    let radix = |prefix: [&str; 2], base: u32| prefix.iter().find_map(|p| t.strip_prefix(p)).map(|rest| if rest.is_empty() { f64::NAN } else { u128::from_str_radix(rest, base).map(|v| v as f64).unwrap_or(f64::NAN) });
    if let Some(v) = radix(["0x", "0X"], 16).or_else(|| radix(["0o", "0O"], 8)).or_else(|| radix(["0b", "0B"], 2)) {
        return v;
    }
    match t {
        "Infinity" | "+Infinity" => f64::INFINITY,
        "-Infinity" => f64::NEG_INFINITY,
        _ if t.bytes().all(|b| b.is_ascii_digit() || matches!(b, b'.' | b'e' | b'E' | b'+' | b'-')) && !t.contains("inf") => t.parse::<f64>().unwrap_or(f64::NAN),
        _ => f64::NAN,
    }
}

/// `String(value)` for JSON data.
pub fn js_string(value: &Value) -> String {
    match value {
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => number_text(n),
        Value::String(s) => s.clone(),
        Value::Array(items) => items.iter().map(|v| if v.is_null() { String::new() } else { js_string(v) }).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

/// JavaScript's whitespace, for `trim` and `\s`.
pub fn is_space(c: char) -> bool {
    matches!(c, '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

/// `text.trim()`.
pub fn trim(text: &str) -> &str {
    text.trim_matches(is_space)
}

/// `text.length`: UTF-16 code units.
pub fn length(text: &str) -> usize {
    text.encode_utf16().count()
}

/// Whether a key is an array index, which JavaScript lists first, ascending.
fn index_key(key: &str) -> Option<u32> {
    if key == "0" {
        return Some(0);
    }
    if key.is_empty() || key.starts_with('0') || !key.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    key.parse::<u32>().ok().filter(|n| *n < u32::MAX)
}

/// The map's entries in JavaScript's key order.
pub fn ordered(map: &Map<String, Value>) -> Vec<(&String, &Value)> {
    let mut indexed: Vec<(u32, &String, &Value)> = map.iter().filter_map(|(k, v)| index_key(k).map(|n| (n, k, v))).collect();
    if indexed.is_empty() {
        return map.iter().collect();
    }
    indexed.sort_by_key(|(n, _, _)| *n);
    indexed.into_iter().map(|(_, k, v)| (k, v)).chain(map.iter().filter(|(k, _)| index_key(k).is_none())).collect()
}

/// A parsed value with every object's keys in JavaScript's order.
pub fn normalize(value: Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.into_iter().map(normalize).collect()),
        Value::Object(map) => {
            let needs = map.keys().any(|k| index_key(k).is_some());
            let map: Map<String, Value> = map.into_iter().map(|(k, v)| (k, normalize(v))).collect();
            if !needs {
                return Value::Object(map);
            }
            let mut out = Map::new();
            for (k, v) in ordered(&map) {
                out.insert(k.clone(), v.clone());
            }
            Value::Object(out)
        }
        other => other,
    }
}

/// `JSON.parse(text)`, with JavaScript's key order.
pub fn parse(text: &str) -> Option<Value> {
    serde_json::from_str::<Value>(text).ok().map(normalize)
}

/// `object[key] = value`: an existing key keeps its place, a new one goes last.
pub fn set(map: &mut Map<String, Value>, key: &str, value: Value) {
    map.insert(key.to_string(), value);
}

/// `delete object[key]`: the others keep their order.
pub fn remove(map: &mut Map<String, Value>, key: &str) -> Option<Value> {
    map.shift_remove(key)
}

/// A JavaScript comparator's result as an ordering: NaN reads as equal, as Array.prototype.sort reads it.
pub fn cmp(diff: f64) -> std::cmp::Ordering {
    if diff < 0.0 {
        std::cmp::Ordering::Less
    } else if diff > 0.0 {
        std::cmp::Ordering::Greater
    } else {
        std::cmp::Ordering::Equal
    }
}

/// JavaScript's `\s` as a class (is_space's set).
const JS_SPACE: &str = r"[\t\n\x0B\x0C\r \x{A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}]";

/// A JavaScript regular expression (no u flag) in Rust's syntax: `\s` is JavaScript's set, and `\b`
/// and `\w` are ASCII, as they are there.
pub fn js_regex(pattern: &str) -> regex::Regex {
    regex::Regex::new(&pattern.replace(r"\s", JS_SPACE).replace(r"\b", r"(?-u:\b)").replace(r"\w", "[A-Za-z0-9_]")).expect("a valid pattern")
}

#[cfg(test)]
mod write_string_tests {
    use super::*;

    /// The writer before ACH-499, one character at a time: what JSON.stringify writes.
    fn reference(text: &str) -> String {
        let mut out = String::from('"');
        for c in text.chars() {
            match c {
                '"' => out.push_str("\\\""),
                '\\' => out.push_str("\\\\"),
                '\u{8}' => out.push_str("\\b"),
                '\u{c}' => out.push_str("\\f"),
                '\n' => out.push_str("\\n"),
                '\r' => out.push_str("\\r"),
                '\t' => out.push_str("\\t"),
                c if (c as u32) < 0x20 => {
                    let _ = write!(out, "\\u{:04x}", c as u32);
                }
                c => out.push(c),
            }
        }
        out.push('"');
        out
    }

    /// ACH-499: copying runs whole writes byte for byte what one character at a time wrote, for every
    /// control character, quotes and backslashes next to each other and to multi-byte characters.
    #[test]
    fn runs_copied_whole_write_what_json_stringify_writes() {
        let mut cases: Vec<String> = ["", "plain", "quote \" and \\ back", "ünïcödé 日本 😀", "\u{2028}\u{2029}\u{7f}", "end\\", "\"start"].map(String::from).to_vec();
        for b in 0u8..0x20 {
            cases.push((b as char).to_string());
            cases.push(format!("é{}😀{}x", b as char, b as char));
        }
        cases.push((0u8..0x80).map(char::from).collect());
        cases.push("\"\\é\n".repeat(64));
        for case in &cases {
            let mut out = String::new();
            write_string(&mut out, case);
            assert_eq!(out, reference(case), "{case:?}");
            assert_eq!(serde_json::from_str::<String>(&out).unwrap(), *case, "it reads back as {case:?}");
        }
        assert_eq!(stringify(&serde_json::json!({ "a\"b": ["\u{1}\\", "日本"] })), r#"{"a\"b":["\u0001\\","日本"]}"#);
    }
}

#[cfg(test)]
mod round_trip_tests {
    use super::*;

    /// ACH-499: what JSON.stringify writes of a value is the same whether it was first written by
    /// serde_json and read back or not: numbers (whole floats, -0, exponents, big integers), key
    /// order (integer-like keys first) and strings. So the machines family may merge the core's
    /// snapshot as a value, where it used to read the core's written answer back first.
    #[test]
    fn stringify_is_the_same_with_or_without_a_serde_json_round_trip() {
        let mut object = Map::new();
        for (key, value) in [("b", serde_json::json!(1.0)), ("2", serde_json::json!(-0.0)), ("a", serde_json::json!(1e21)), ("1", serde_json::json!(0.1)), ("10", serde_json::json!(u64::MAX)), ("x", serde_json::json!(-9007199254740993i64))] {
            object.insert(key.into(), value);
        }
        let value = serde_json::json!({ "map": Value::Object(object), "list": [1.5, "é\n\"", null, true, { "z": [], "0": {} }], "n": 2.5e-8 });
        let read_back: Value = serde_json::from_str(&serde_json::to_string(&value).unwrap()).unwrap();
        assert_eq!(stringify(&read_back), stringify(&value));
    }
}
