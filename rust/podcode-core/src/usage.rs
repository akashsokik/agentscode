//! Engine usage readers (ACH-304, R5c in docs/rust-migration/PLAN.md): the parsers of server/usage.ts,
//! ported line for line so the windows Rust reads are the windows TypeScript would read
//! (testdata/usage/cases.json is TypeScript's own answer for each input).
//!
//! TypeScript keeps the tracker (its cache, noted limits and the engine room); Rust only reads, on
//! TypeScript's request, when rust.json gives "usage" to Rust. Credentials are read only, never
//! refreshed or written, never logged, and never sent anywhere but the service that issued them.

use serde::Serialize;
use serde_json::{Map, Value};

/// One usage window, as server/usage.ts's UsageWindow (keys in its order).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageWindow {
    pub used_percent: f64,
    pub minutes: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resets_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

/// A read that gave no windows: TypeScript's UsageError, its message shown as is.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct UsageError {
    pub message: String,
    /// Signed out or no subscription usage, as opposed to a read that failed and may work next time.
    pub unavailable: bool,
}

impl UsageError {
    pub fn new(message: impl Into<String>, unavailable: bool) -> Self {
        UsageError { message: message.into(), unavailable }
    }
}

pub type Read = Result<Vec<UsageWindow>, UsageError>;

fn object(value: &Value) -> Option<&Map<String, Value>> {
    value.as_object()
}

/// A finite number under the first of `keys` that holds one.
fn number_at(value: &Value, keys: &[&str]) -> Option<f64> {
    let map = object(value)?;
    keys.iter().find_map(|key| map.get(*key).and_then(Value::as_f64).filter(|n| n.is_finite()))
}

/// JavaScript's truthiness, for the `value ? … : …` tests the parsers make.
fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn clamp(used: f64) -> f64 {
    100f64.min(0f64.max(used))
}

/// `/^\s*\d+(\.\d+)?\s*$/`: a plain decimal number in a string.
fn plain_number(text: &str) -> bool {
    let t = text.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
    let (int, frac) = t.split_once('.').map_or((t, None), |(a, b)| (a, Some(b)));
    !int.is_empty() && int.bytes().all(|b| b.is_ascii_digit()) && frac.is_none_or(|f| !f.is_empty() && f.bytes().all(|b| b.is_ascii_digit()))
}

/// server/usage.ts timestampMs: an epoch in seconds or milliseconds (above 1e10 it is milliseconds),
/// or an ISO date, as milliseconds; None for anything else or not positive.
pub fn timestamp_ms(value: &Value) -> Option<i64> {
    let numeric = match value {
        Value::Number(n) => n.as_f64(),
        Value::String(s) if plain_number(s) => s.trim().parse::<f64>().ok(),
        _ => None,
    };
    if let Some(n) = numeric {
        return (n.is_finite() && n > 0.0).then(|| (if n > 1e10 { n } else { n * 1000.0 }).round() as i64);
    }
    match value {
        Value::String(s) if !matches!(value, Value::Number(_)) => date_parse(s),
        _ => None,
    }
}

/// `Date.parse` for the ISO 8601 forms the engines send: a date alone (UTC), or a date and time with
/// `Z` or an offset, or without one (then local time, as JavaScript reads it). None for anything else.
pub(crate) fn date_parse(text: &str) -> Option<i64> {
    use chrono::{DateTime, Local, NaiveDate, NaiveDateTime, TimeZone};
    if let Ok(date) = NaiveDate::parse_from_str(text, "%Y-%m-%d") {
        return Some(date.and_hms_opt(0, 0, 0)?.and_utc().timestamp_millis());
    }
    if let Ok(at) = DateTime::parse_from_rfc3339(text) {
        return Some(at.timestamp_millis());
    }
    for format in ["%Y-%m-%dT%H:%M:%S%.f", "%Y-%m-%dT%H:%M"] {
        if let Ok(naive) = NaiveDateTime::parse_from_str(text, format) {
            return Local.from_local_datetime(&naive).earliest().map(|at| at.timestamp_millis());
        }
    }
    None
}

fn usage_window(value: &Value, minutes: i64, percent_keys: &[&str]) -> Option<UsageWindow> {
    let used = number_at(value, percent_keys)?;
    let map = object(value)?;
    let resets_at = map.get("resetsAt").and_then(timestamp_ms).or_else(|| map.get("resets_at").and_then(timestamp_ms));
    Some(UsageWindow { used_percent: clamp(used), minutes, resets_at, model: None })
}

const KNOWN_WINDOWS: [i64; 3] = [300, 10_080, 43_200];

/// Whether a window for this length and model is already listed.
fn listed(windows: &[UsageWindow], minutes: i64, model: Option<&str>) -> bool {
    let model = model.unwrap_or("").to_lowercase();
    windows.iter().any(|w| w.minutes == minutes && w.model.as_deref().unwrap_or("").to_lowercase() == model)
}

fn string_of<'a>(map: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    map.get(key).and_then(Value::as_str)
}

// ---- Codex -------------------------------------------------------------------------------------

/// One Codex rate-limit snapshot's windows. A window that names its length wins over the primary/secondary guess.
fn codex_windows(wrapper: &Value, model: Option<&str>) -> Vec<UsageWindow> {
    let Some(map) = object(wrapper) else { return Vec::new() };
    let mut windows: Vec<UsageWindow> = Vec::new();
    for fallback_pass in [false, true] {
        for (key, fallback) in [("primary", 300), ("secondary", 10_080)] {
            let raw = map.get(key).unwrap_or(&Value::Null);
            let length = number_at(raw, &["windowDurationMins", "window_duration_mins"]);
            let classified = length.and_then(|l| KNOWN_WINDOWS.iter().copied().find(|m| (l - *m as f64).abs() <= 1.0));
            if classified.is_none() != fallback_pass {
                continue;
            }
            let minutes = classified.unwrap_or(fallback);
            if windows.iter().any(|w| w.minutes == minutes) {
                continue;
            }
            if let Some(mut found) = usage_window(raw, minutes, &["usedPercent", "used_percent", "used_percentage"]) {
                found.model = model.map(str::to_string);
                windows.push(found);
            }
        }
    }
    windows.sort_by_key(|w| w.minutes);
    windows
}

/// Codex's `account/rateLimits/read` result (server/usage.ts parseCodexLimits).
pub fn parse_codex_limits(value: &Value) -> Vec<UsageWindow> {
    let main = object(value).and_then(|m| m.get("rateLimits")).filter(|v| v.is_object()).unwrap_or(value);
    let mut windows = codex_windows(main, None);
    let main_id = object(main).and_then(|m| string_of(m, "limitId")).unwrap_or("codex");
    let empty = Map::new();
    let by_id = object(value).and_then(|m| m.get("rateLimitsByLimitId")).and_then(Value::as_object).unwrap_or(&empty);
    for (id, snapshot) in by_id {
        let Some(snap) = snapshot.as_object() else { continue };
        if id == main_id {
            continue;
        }
        let name = string_of(snap, "limitName").map(js_trim).filter(|n| !n.is_empty()).unwrap_or(id);
        for w in codex_windows(snapshot, Some(name)) {
            if !listed(&windows, w.minutes, w.model.as_deref()) {
                windows.push(w);
            }
        }
    }
    windows
}

/// JavaScript's String.prototype.trim: white space and line terminators, the BOM included.
pub(crate) fn js_trim(text: &str) -> &str {
    text.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
}

// ---- Claude ------------------------------------------------------------------------------------

const CLAUDE_WINDOWS: [(&str, i64, Option<&str>); 4] = [("five_hour", 300, None), ("seven_day", 10_080, None), ("seven_day_opus", 10_080, Some("Opus")), ("seven_day_sonnet", 10_080, Some("Sonnet"))];

/// Anthropic's OAuth usage response (server/usage.ts parseClaudeUsage).
pub fn parse_claude_usage(value: &Value) -> Read {
    let Some(map) = object(value) else { return Err(UsageError::new("Claude usage response was unexpected.", false)) };
    let mut windows: Vec<UsageWindow> = Vec::new();
    for (key, minutes, model) in CLAUDE_WINDOWS {
        if let Some(mut found) = usage_window(map.get(key).unwrap_or(&Value::Null), minutes, &["utilization", "used_percentage", "usedPercent"]) {
            found.model = model.map(str::to_string);
            windows.push(found);
        }
    }
    for limit in map.get("limits").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]) {
        let Some(limit) = limit.as_object() else { continue };
        let Some(percent) = limit.get("percent").and_then(Value::as_f64).filter(|p| p.is_finite()) else { continue };
        let scope_model = limit.get("scope").and_then(Value::as_object).and_then(|s| s.get("model")).and_then(Value::as_object);
        let name = scope_model.and_then(|m| {
            string_of(m, "display_name").map(js_trim).filter(|n| !n.is_empty()).or_else(|| string_of(m, "id").filter(|id| !id.is_empty()))
        });
        // A limit scoped some other way (to a surface, say) is not one the footer can place.
        if limit.get("scope").is_some_and(truthy) && name.is_none() {
            continue;
        }
        let group = string_of(limit, "group");
        let minutes = if matches!(group, Some("session") | Some("five_hour")) { 300 } else { 10_080 };
        if listed(&windows, minutes, name) {
            continue;
        }
        let resets_at = limit.get("resets_at").and_then(timestamp_ms).or_else(|| limit.get("resetsAt").and_then(timestamp_ms));
        windows.push(UsageWindow { used_percent: clamp(percent), minutes, resets_at, model: name.map(str::to_string) });
    }
    if !windows.iter().any(|w| w.model.is_none()) {
        return Err(UsageError::new("No Claude subscription usage available for this account.", true));
    }
    Ok(windows)
}

// ---- Antigravity -------------------------------------------------------------------------------

fn antigravity_window(name: &str) -> Option<i64> {
    Some(match name {
        "hourly" | "hour" | "1h" => 60,
        "five_hour" | "5h" | "session" => 300,
        "daily" | "day" | "one_day" | "1d" => 1_440,
        "weekly" | "week" | "seven_day" | "7d" => 10_080,
        "monthly" | "month" | "thirty_day" | "30d" => 43_200,
        _ => return None,
    })
}

/// agy's sign-in failures (server/usage.ts ANTIGRAVITY_AUTH_PATTERN), case-insensitive, ASCII `\b`.
pub fn antigravity_auth(text: &str) -> bool {
    static PATTERN: std::sync::OnceLock<regex_lite::Regex> = std::sync::OnceLock::new();
    PATTERN
        .get_or_init(|| regex_lite::Regex::new(r"(?i)auth(entication)? required|unauthori[sz]ed|unauthenticated|\b401\b|not (signed|logged) in|sign ?in|log ?in required|please log ?in").expect("a valid pattern"))
        .is_match(text)
}

fn re(pattern: &'static str, cell: &'static std::sync::OnceLock<regex_lite::Regex>) -> &'static regex_lite::Regex {
    cell.get_or_init(|| regex_lite::Regex::new(pattern).expect("a valid pattern"))
}

fn antigravity_window_minutes(bucket: &Map<String, Value>) -> Option<i64> {
    let value = Value::Object(bucket.clone());
    if let Some(n) = number_at(&value, &["windowDurationMins", "window_duration_mins", "window_minutes"]).filter(|n| *n > 0.0) {
        return Some(n.round() as i64);
    }
    match bucket.get("window") {
        Some(Value::Number(n)) if n.as_f64().is_some_and(|f| f.is_finite() && f > 0.0) => return Some(n.as_f64()?.round() as i64),
        Some(Value::String(s)) => {
            if let Some(mapped) = antigravity_window(&js_trim(s).to_lowercase()) {
                return Some(mapped);
            }
        }
        _ => {}
    }
    let hint = format!("{} {}", string_of(bucket, "id").unwrap_or(""), string_of(bucket, "name").unwrap_or(""));
    static WEEKLY: std::sync::OnceLock<regex_lite::Regex> = std::sync::OnceLock::new();
    static DAILY: std::sync::OnceLock<regex_lite::Regex> = std::sync::OnceLock::new();
    static FIVE: std::sync::OnceLock<regex_lite::Regex> = std::sync::OnceLock::new();
    static MONTHLY: std::sync::OnceLock<regex_lite::Regex> = std::sync::OnceLock::new();
    if re(r"(?i)weekly", &WEEKLY).is_match(&hint) {
        return Some(10_080);
    }
    if re(r"(?i)daily", &DAILY).is_match(&hint) {
        return Some(1_440);
    }
    if re(r"(?i)5[- ]?h|five[- ]?hour", &FIVE).is_match(&hint) {
        return Some(300);
    }
    if re(r"(?i)monthly", &MONTHLY).is_match(&hint) {
        return Some(43_200);
    }
    None
}

fn antigravity_used_percent(bucket: &Value) -> Option<f64> {
    if let Some(f) = number_at(bucket, &["remaining_fraction", "remainingFraction"]) {
        return Some(clamp((1.0 - f) * 100.0));
    }
    if let Some(f) = number_at(bucket, &["used_fraction", "usedFraction"]) {
        return Some(clamp(f * 100.0));
    }
    if let Some(p) = number_at(bucket, &["remaining_percent", "remainingPercent"]) {
        return Some(clamp(100.0 - p));
    }
    number_at(bucket, &["usedPercent", "used_percent", "used_percentage", "utilization"]).map(clamp)
}

fn antigravity_group_model(group: &Map<String, Value>, group_count: usize) -> Option<String> {
    if group_count <= 1 {
        return None;
    }
    let name = string_of(group, "name")?;
    static MODELS: std::sync::OnceLock<regex_lite::Regex> = std::sync::OnceLock::new();
    let trimmed = js_trim(&re(r"(?i)\s+models?$", &MODELS).replace(js_trim(name), "")).to_string();
    (!trimmed.is_empty()).then_some(trimmed)
}

/// agy's `agy usage --json` response (server/usage.ts parseAntigravityUsage).
pub fn parse_antigravity_usage(value: &Value) -> Read {
    let Some(map) = object(value) else { return Err(UsageError::new("Antigravity usage response was unexpected.", false)) };
    if let Some(status) = string_of(map, "status") {
        if status != "SUCCESS" {
            let detail = ["error", "message", "response"].iter().filter_map(|k| string_of(map, k)).collect::<Vec<_>>().join(" ");
            if antigravity_auth(&detail) {
                return Err(UsageError::new("Antigravity is not signed in. Run `agy` in a terminal once, then refresh usage.", true));
            }
            return Err(UsageError::new("Could not read Antigravity usage.", false));
        }
    }
    let data = map
        .get("command")
        .and_then(Value::as_object)
        .and_then(|c| c.get("data"))
        .and_then(Value::as_object)
        .or_else(|| map.get("data").and_then(Value::as_object))
        .unwrap_or(map);
    let groups: Vec<&Map<String, Value>> = data.get("groups").and_then(Value::as_array).map(|g| g.iter().filter_map(Value::as_object).collect()).unwrap_or_default();
    let mut windows: Vec<UsageWindow> = Vec::new();
    for group in &groups {
        let model = antigravity_group_model(group, groups.len());
        for bucket in group.get("buckets").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]) {
            let Some(b) = bucket.as_object() else { continue };
            let (Some(minutes), Some(used_percent)) = (antigravity_window_minutes(b), antigravity_used_percent(bucket)) else { continue };
            if listed(&windows, minutes, model.as_deref()) {
                continue;
            }
            let resets_at = ["reset_time", "resetTime", "resets_at", "resetsAt"].iter().find_map(|k| b.get(*k).and_then(timestamp_ms));
            windows.push(UsageWindow { used_percent, minutes, resets_at, model: model.clone() });
        }
    }
    if windows.is_empty() {
        return Err(UsageError::new("No Antigravity subscription usage available for this account.", true));
    }
    windows.sort_by_key(|w| w.minutes);
    Ok(windows)
}

/// The line agy prints when a turn runs into the plan's quota (server/usage.ts parseAntigravityQuotaText).
pub fn parse_antigravity_quota_text(text: &str, now: i64) -> Option<UsageWindow> {
    static REACHED: std::sync::OnceLock<regex_lite::Regex> = std::sync::OnceLock::new();
    static AFTER: std::sync::OnceLock<regex_lite::Regex> = std::sync::OnceLock::new();
    static PART: std::sync::OnceLock<regex_lite::Regex> = std::sync::OnceLock::new();
    if !re(r"(?i)\bquota reached\b", &REACHED).is_match(text) {
        return None;
    }
    let after = re(r"(?i)\bresets? in\s+((?:\d+\s*[dhms]\s*)+)", &AFTER).captures(text).and_then(|c| c.get(1)).map(|m| m.as_str());
    let ms: f64 = after.map_or(0.0, |after| {
        re(r"(?i)(\d+)\s*([dhms])", &PART)
            .captures_iter(after)
            .map(|c| {
                let n: f64 = c[1].parse().unwrap_or(0.0);
                let unit = match c[2].to_ascii_lowercase().as_str() {
                    "d" => 86_400_000.0,
                    "h" => 3_600_000.0,
                    "m" => 60_000.0,
                    _ => 1000.0,
                };
                n * unit
            })
            .sum()
    });
    Some(UsageWindow { used_percent: 100.0, minutes: 10_080, resets_at: (ms > 0.0).then_some((now as f64 + ms) as i64), model: None })
}

#[cfg(test)]
#[path = "usage_tests.rs"]
mod tests;
