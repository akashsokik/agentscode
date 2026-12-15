//! JSON as JavaScript's `JSON.stringify` writes it (ACH-270), so what the Rust core writes to
//! state.json and the channel JSONL is byte-identical to what the TypeScript Store writes.
//!
//! Where serde_json differs from JavaScript, this follows JavaScript:
//! - **Numbers** are f64 in JavaScript, whatever the file held: `1.0` is written `1`, `1e21` is
//!   `1e+21`, `0.000001` stays fixed-point, `-0` is `0`, and an integer past 2^53 comes back as
//!   JavaScript rounds it. The digits are the shortest that read back the same (both languages use
//!   the shortest round-trip form); only the layout rules differ (ECMA-262 Number::toString).
//! - **Strings** escape `"`, `\` and the C0 controls (`\b \f \n \r \t`, else `\u00XX` lowercase),
//!   nothing else. Rust strings hold no lone surrogates, so JavaScript's well-formed escape of them
//!   never arises: a file with an escaped lone surrogate is a known limit (it fails to parse).
//! - **Objects** keep their keys in insertion order (serde_json's preserve_order).
//! - **undefined**: JavaScript's `o.k = undefined` keeps `k`'s place in the object while
//!   `JSON.stringify` leaves it out, so a later `o.k = x` lands in that place, not at the end. The
//!   Rust core writes [`undefined()`] there: it is skipped in objects (and `null` in arrays), as
//!   JavaScript does, and [`get`] reads it as absent.

use serde_json::Value;

/// The marker itself is the library's (js.rs), so what leaves the core can be checked for it there.
const UNDEFINED: &str = podcode_core::js::UNDEFINED;

/// JavaScript's `undefined`, for a key that keeps its place but is not written.
pub fn undefined() -> Value { Value::String(UNDEFINED.into()) }

pub fn is_undefined(v: &Value) -> bool { matches!(v, Value::String(s) if s == UNDEFINED) }

/// `o[key]` as JavaScript reads it: None for a missing key and for one set to undefined.
pub fn get<'a>(o: &'a Value, key: &str) -> Option<&'a Value> { o.get(key).filter(|v| !is_undefined(v)) }

/// `JSON.stringify(value)`, compact.
pub fn to_string(value: &Value) -> String {
    let mut out = String::new();
    write(value, &mut out);
    out
}

/// `JSON.stringify(value)` appended to `out`, so a caller can write a document from borrowed parts
/// into one buffer it keeps (the Store's flush, ACH-437).
pub fn write_into(value: &Value, out: &mut String) { write(value, out); }

/// `JSON.stringify(items)` for borrowed items, appended to `out`: an array as [`write_into`] writes one.
pub fn write_list<'a>(items: impl IntoIterator<Item = &'a Value>, out: &mut String) {
    out.push('[');
    for (i, item) in items.into_iter().enumerate() {
        if i > 0 { out.push(','); }
        write(item, out);
    }
    out.push(']');
}

/// A JSON string for `s`, appended to `out`, as `JSON.stringify(s)`.
pub fn write_str(s: &str, out: &mut String) { string(s, out); }

fn write(value: &Value, out: &mut String) {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => number_into(n.as_f64().unwrap_or(f64::NAN), out),
        Value::String(s) if s == UNDEFINED => out.push_str("null"),
        Value::String(s) => string(s, out),
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 { out.push(','); }
                write(item, out);
            }
            out.push(']');
        }
        Value::Object(map) => {
            out.push('{');
            let mut first = true;
            for (key, item) in map {
                if is_undefined(item) { continue; }
                if !first { out.push(','); }
                first = false;
                string(key, out);
                out.push(':');
                write(item, out);
            }
            out.push('}');
        }
    }
}

/// The bytes JSON.stringify escapes: the control characters, '"' and '\\'.
const NEEDS_ESCAPE: [bool; 256] = {
    let mut table = [false; 256];
    let mut b = 0;
    while b < 0x20 { table[b] = true; b += 1; }
    table[b'"' as usize] = true;
    table[b'\\' as usize] = true;
    table
};

fn string(s: &str, out: &mut String) {
    // Runs that need no escape go in as one slice: per-character pushes made a 5.7 MB state.json
    // take 18 ms to build, under the Store's lock (ACH-477). Every byte escaped is ASCII, so each
    // run ends on a character boundary.
    out.push('"');
    let bytes = s.as_bytes();
    let mut start = 0;
    for (i, &b) in bytes.iter().enumerate() {
        if !NEEDS_ESCAPE[b as usize] { continue; }
        let escaped = match b {
            b'"' => "\\\"",
            b'\\' => "\\\\",
            0x08 => "\\b",
            0x0c => "\\f",
            b'\n' => "\\n",
            b'\r' => "\\r",
            b'\t' => "\\t",
            0x00..=0x1f => "",
            _ => continue,
        };
        out.push_str(&s[start..i]);
        if escaped.is_empty() {
            use std::fmt::Write as _;
            let _ = write!(out, "\\u{:04x}", b);
        } else {
            out.push_str(escaped);
        }
        start = i + 1;
    }
    out.push_str(&s[start..]);
    out.push('"');
}

/// [`number`] appended to `out`. A whole number below 2^53 in size, the timestamps and counts
/// state.json is full of, goes straight in as an integer, as Number::toString writes it (ACH-477).
fn number_into(x: f64, out: &mut String) {
    if x.fract() == 0.0 && x.abs() < 9_007_199_254_740_992.0 {
        use std::fmt::Write as _;
        // -0 is "0", as JavaScript writes it.
        let _ = write!(out, "{}", if x == 0.0 { 0 } else { x as i64 });
    } else {
        out.push_str(&number(x));
    }
}

/// ECMA-262 Number::toString for a finite number; `null` for NaN and the infinities, as JSON has it.
pub fn number(x: f64) -> String {
    if !x.is_finite() { return "null".into(); }
    if x == 0.0 { return "0".into(); }
    let sign = if x < 0.0 { "-" } else { "" };
    // Rust's `{:e}` is the shortest round-trip form: "d.ddde±N" (digits, then the exponent).
    let formatted = format!("{:e}", x.abs());
    let (mantissa, exp) = formatted.split_once('e').unwrap_or((&formatted, "0"));
    let digits: String = mantissa.chars().filter(|c| c.is_ascii_digit()).collect();
    let digits = digits.trim_end_matches('0');
    let digits = if digits.is_empty() { "0" } else { digits };
    let k = digits.len() as i64;
    // n: where the decimal point goes, as the spec has it (value = 0.d1d2... × 10^n).
    let n = exp.parse::<i64>().unwrap_or(0) + 1;
    let body = if k <= n && n <= 21 {
        format!("{digits}{}", "0".repeat((n - k) as usize))
    } else if 0 < n && n <= 21 {
        format!("{}.{}", &digits[..n as usize], &digits[n as usize..])
    } else if -6 < n && n <= 0 {
        format!("0.{}{digits}", "0".repeat((-n) as usize))
    } else {
        let e = n - 1;
        let sign_e = if e >= 0 { "+" } else { "-" };
        if k == 1 { format!("{digits}e{sign_e}{}", e.abs()) } else { format!("{}.{}e{sign_e}{}", &digits[..1], &digits[1..], e.abs()) }
    };
    format!("{sign}{body}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn numbers_as_javascript_writes_them() {
        let cases: &[(f64, &str)] = &[
            (1.0, "1"), (-1.5, "-1.5"), (0.1, "0.1"), (1e21, "1e+21"), (1e20, "100000000000000000000"),
            (123456789012345680000.0, "123456789012345680000"), (0.000001, "0.000001"), (1e-7, "1e-7"),
            (1.5e-7, "1.5e-7"), (-0.0, "0"), (1796493586311.0, "1796493586311"), (2.5e300, "2.5e+300"),
            (12345678901234567890.0, "12345678901234567000"), (0.1 + 0.2, "0.30000000000000004"),
        ];
        for (x, want) in cases { assert_eq!(number(*x), *want, "{x}"); }
        assert_eq!(number(f64::NAN), "null");
    }

    #[test]
    fn strings_objects_and_arrays() {
        let v = json!({ "b": 1, "a": ["x\"y\\z", "\u{1}\u{8}\n\t\r\u{c}\u{1f}", "é ✓ 😀 \u{2028}"], "c": null, "d": true });
        assert_eq!(to_string(&v), "{\"b\":1,\"a\":[\"x\\\"y\\\\z\",\"\\u0001\\b\\n\\t\\r\\f\\u001f\",\"é ✓ 😀 \u{2028}\"],\"c\":null,\"d\":true}");
    }

    #[test]
    fn undefined_keeps_its_place_but_is_not_written() {
        let mut v = json!({ "a": 1, "error": "x", "b": 2 });
        v["error"] = undefined();
        assert_eq!(to_string(&v), "{\"a\":1,\"b\":2}");
        assert!(get(&v, "error").is_none());
        v["c"] = json!(3);
        v["error"] = json!("y");
        assert_eq!(to_string(&v), "{\"a\":1,\"error\":\"y\",\"b\":2,\"c\":3}");
        assert_eq!(to_string(&json!([1, undefined()])), "[1,null]");
        assert_eq!(to_string(&json!({ "only": undefined() })), "{}");
    }

    /// ACH-477's fast paths write what the general ones did: integers below 2^53 in size, and
    /// strings copied as runs between escapes.
    #[test]
    fn the_fast_paths_write_what_the_general_ones_do() {
        let edges = [0.0, -0.0, 1.0, -1.0, 9.0, 10.0, 1796959532553.0, -1796959532553.0, 9_007_199_254_740_991.0, -9_007_199_254_740_991.0,
            9_007_199_254_740_992.0, 1e20, 1e21, 0.5, -2.5, 1e-7];
        for x in edges {
            let mut out = String::new();
            number_into(x, &mut out);
            assert_eq!(out, number(x), "{x}");
        }
        let cases: &[(&str, &str)] = &[
            ("", "\"\""), ("plain", "\"plain\""), ("\"start", "\"\\\"start\""), ("end\\", "\"end\\\\\""),
            ("a\n\nb", "\"a\\n\\nb\""), ("\u{7f}é\u{0}", "\"\u{7f}é\\u0000\""), ("✓\t😀", "\"✓\\t😀\""),
        ];
        for (s, want) in cases { assert_eq!(to_string(&json!(s)), *want, "{s:?}"); }
    }
}
