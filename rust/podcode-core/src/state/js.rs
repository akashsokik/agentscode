//! What the ported TypeScript relies on from JavaScript itself (ACH-270): truthiness, `String(x)`,
//! `trim`, `\s`, and string lengths and slices in UTF-16 code units.

use super::jsjson::{self, get};
use serde_json::Value;

/// JavaScript's WhiteSpace and LineTerminator: what `trim` removes and `\s` matches. Not Rust's
/// `char::is_whitespace`, which takes U+0085 and leaves U+FEFF.
pub fn is_space(c: char) -> bool {
    matches!(c, '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}'
        | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

/// `s.trim()`.
pub fn trim(s: &str) -> &str { s.trim_matches(is_space) }

/// `s.replace(/\s+/g, ' ')`.
pub fn collapse_spaces(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut in_space = false;
    for c in s.chars() {
        if is_space(c) {
            if !in_space { out.push(' '); }
            in_space = true;
        } else {
            out.push(c);
            in_space = false;
        }
    }
    out
}

/// `s.length`: UTF-16 code units.
pub fn len(s: &str) -> usize { s.encode_utf16().count() }

/// `s.slice(0, n)` in UTF-16 code units. A cut through a surrogate pair, which JavaScript leaves as
/// half a pair, keeps the whole character out instead (Rust strings hold no half pairs).
pub fn slice_to(s: &str, n: usize) -> &str {
    let mut units = 0;
    for (i, c) in s.char_indices() {
        units += c.len_utf16();
        if units > n { return &s[..i]; }
    }
    s
}

/// server/agents/describe.ts clip: one line, at most `max` UTF-16 units, "..." when cut.
pub fn clip(text: &str, max: usize) -> String {
    let flat = trim(&collapse_spaces(text)).to_string();
    if len(&flat) > max { format!("{}...", slice_to(&flat, max.saturating_sub(1))) } else { flat }
}

/// JavaScript truthiness of a value read from a record (None is undefined).
pub fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().map(|x| x != 0.0 && !x.is_nan()).unwrap_or(false),
        Some(Value::String(s)) => !s.is_empty() && !jsjson::is_undefined(&Value::String(s.clone())),
        Some(_) => true,
    }
}

/// `String(x)`, as a template literal writes a value.
pub fn string(v: Option<&Value>) -> String {
    match v {
        None => "undefined".into(),
        Some(v) if jsjson::is_undefined(v) => "undefined".into(),
        Some(Value::Null) => "null".into(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::Number(n)) => jsjson::number(n.as_f64().unwrap_or(f64::NAN)),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(items)) => items.iter().map(|i| match i { Value::Null => String::new(), i if jsjson::is_undefined(i) => String::new(), i => string(Some(i)) }).collect::<Vec<_>>().join(","),
        Some(Value::Object(_)) => "[object Object]".into(),
    }
}

/// `o.key` as a string, when it is one.
pub fn str_of<'a>(o: &'a Value, key: &str) -> Option<&'a str> { get(o, key).and_then(Value::as_str) }

/// `o.a === b` for a string field.
pub fn is(o: &Value, key: &str, want: &str) -> bool { str_of(o, key) == Some(want) }

/// `o.key` truthy.
pub fn has(o: &Value, key: &str) -> bool { truthy(get(o, key)) }

/// `o.key = value`: an existing key keeps its place; a new one goes last.
pub fn set(o: &mut Value, key: &str, value: Value) {
    if let Some(map) = o.as_object_mut() { map.insert(key.into(), value); }
}

/// An ISO 8601 time, as `new Date(ms).toISOString()` writes it.
pub fn iso_time(ms: f64) -> String {
    let ms = ms.floor() as i64;
    let (days, rem) = (ms.div_euclid(86_400_000), ms.rem_euclid(86_400_000));
    // Howard Hinnant's civil_from_days.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{:03}Z", rem / 3_600_000, rem / 60_000 % 60, rem / 1000 % 60, rem % 1000)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn javascript_string_rules() {
        assert_eq!(trim("\u{feff}\u{a0} x \u{2028}"), "x");
        assert_eq!(trim("\u{85}x"), "\u{85}x");
        assert_eq!(collapse_spaces("a \n\t b\u{3000}c"), "a b c");
        assert_eq!(len("a😀"), 3);
        assert_eq!(slice_to("ab😀c", 3), "ab");
        assert_eq!(slice_to("ab😀c", 4), "ab😀");
        assert_eq!(string(Some(&json!(1.0))), "1");
        assert_eq!(string(Some(&json!([1, null, "a"]))), "1,,a");
        assert!(!truthy(Some(&json!(0))) && !truthy(Some(&json!(""))) && truthy(Some(&json!([]))));
        assert_eq!(iso_time(0.0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso_time(1_796_493_586_311.0), "2026-12-05T17:59:46.311Z");
        assert_eq!(iso_time(951_782_400_000.0), "2000-02-29T00:00:00.000Z");
    }
}
