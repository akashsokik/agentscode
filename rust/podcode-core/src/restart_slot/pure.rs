//! restartSlot.ts's pure parts (ACH-408): the screen-lock and readiness reads, the mail snapshot and
//! its comparison, the grants verdict, and the small checks the slot makes on what it is given.

use podcode_core::js;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

/// JavaScript truthiness, for JSON data.
pub fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|x| x != 0.0 && !x.is_nan()),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

/// `Number.isInteger(value)`.
pub fn is_integer(value: Option<&Value>) -> bool {
    value.and_then(Value::as_f64).is_some_and(|x| x.is_finite() && x.fract() == 0.0)
}

/// `/^[a-f0-9]{40}$/.test(text)`.
pub fn is_sha(text: &str) -> bool {
    text.len() == 40 && text.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// `matches(commit, full)`: a 7 to 40 digit hex prefix of `full`.
pub fn matches(commit: &str, full: &str) -> bool {
    (7..=40).contains(&commit.len()) && commit.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) && full.starts_with(commit)
}

/// `sameSignature(a, b)`: a requirement, and the same authority and requirement.
pub fn same_signature(a: &Value, b: &Value) -> bool {
    truthy(a.get("requirement")) && a.get("authority") == b.get("authority") && a.get("requirement") == b.get("requirement")
}

/// `text.slice(-n)`, counted in UTF-16 code units as JavaScript counts them.
pub fn last_units(text: &str, n: usize) -> String {
    let units: Vec<u16> = text.encode_utf16().collect();
    if units.len() <= n {
        return text.to_string();
    }
    String::from_utf16_lossy(&units[units.len() - n..])
}

/// `a < b` for strings, as JavaScript compares them (by UTF-16 code unit).
pub fn utf16_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

/// `screenUnlocked(ioreg, ok)` (ACH-243).
pub fn screen_unlocked(ioreg: &str, ok: bool) -> Option<bool> {
    if !ok {
        return None;
    }
    let flags = |key: &str| -> Vec<bool> {
        let pattern = regex::Regex::new(&format!(r"<key>{}</key>\s*<(true|false)\s*/>", regex::escape(key))).expect("a fixed pattern");
        pattern.captures_iter(ioreg).map(|c| &c[1] == "true").collect()
    };
    let screen = flags("CGSSessionScreenIsLocked");
    if flags("IOConsoleLocked").iter().any(|b| *b) || screen.iter().any(|b| *b) {
        return Some(false);
    }
    if !screen.is_empty() || flags("kCGSSessionOnConsoleKey").iter().any(|b| *b) {
        Some(true)
    } else {
        None
    }
}

/// `readinessProblem(ready)`.
pub fn readiness_problem(ready: &Value) -> Option<String> {
    let h = ready.get("health").filter(|h| truthy(Some(h)));
    let count_ok = |h: &Value, key: &str| is_integer(h.get(key)) && h[key].as_f64().unwrap_or(-1.0) >= 0.0;
    let Some(h) = h.filter(|h| h.get("ok") == Some(&Value::Bool(true)) && count_ok(h, "busyAgents") && count_ok(h, "queued")) else {
        return Some("Health or queue state is unknown.".into());
    };
    let (busy, queued) = (h["busyAgents"].as_f64().unwrap_or(0.0), h["queued"].as_f64().unwrap_or(0.0));
    if busy != 0.0 || queued != 0.0 {
        return Some(format!("{} agent(s) mid-turn, {} queued message(s).", js::number_string(busy), js::number_string(queued)));
    }
    if h.get("window") != Some(&Value::Bool(true)) {
        return Some("Waiting for the current window to sign in.".into());
    }
    if ready.get("unlocked") != Some(&Value::Bool(true)) {
        return Some("Screen is locked or lock state is unknown.".into());
    }
    if truthy(ready.get("building")) {
        return Some("Another desktop build is running.".into());
    }
    None
}

/// `digestValue`: arrays in place, objects with their keys sorted (JavaScript then puts integer-like
/// keys first, as `js::stringify` writes them).
fn digest_value(value: &Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(digest_value).collect()),
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort_by(|a, b| utf16_cmp(a, b));
            Value::Object(keys.into_iter().map(|k| (k.clone(), digest_value(&map[k]))).collect())
        }
        other => other.clone(),
    }
}

/// `digest(value)`: sha256 of JSON.stringify(digestValue(value)), in hex.
pub fn digest(value: &Value) -> String {
    Sha256::digest(js::stringify(&digest_value(value)).as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

/// A message without its delivery fields: `{ status, error, redelivered, ...content }`.
fn content(message: &Map<String, Value>) -> Value {
    Value::Object(message.iter().filter(|(k, _)| !matches!(k.as_str(), "status" | "error" | "redelivered")).map(|(k, v)| (k.clone(), v.clone())).collect())
}

fn mail_lists(raw: &Value) -> Option<(&Vec<Value>, &Vec<Value>)> {
    let raw = raw.as_object()?;
    Some((raw.get("messages")?.as_array()?, raw.get("conversations")?.as_array()?))
}

/// `snapshotRestartMail(raw, at)`: ids and hashes, never bodies.
pub fn snapshot_mail(raw: &Value, at: &Value) -> Result<Value, String> {
    let Some((messages, conversations)) = mail_lists(raw) else { return Err("Mail state is missing or malformed.".into()) };
    let mut open: Vec<String> = Vec::new();
    for c in conversations {
        let (Some(id), Some(stopped)) = (c.get("id").and_then(Value::as_str).filter(|_| c.is_object()), c.get("stopped").and_then(Value::as_bool)) else {
            return Err("Malformed conversation in mail state.".into());
        };
        if !stopped {
            open.push(id.to_string());
        }
    }
    let mut live = Map::new();
    for m in messages {
        let (Some(object), Some(id), Some(status)) = (m.as_object(), m.get("id").and_then(Value::as_str), m.get("status").and_then(Value::as_str)) else {
            return Err("Malformed message in mail state.".into());
        };
        if status != "queued" && status != "delivering" {
            continue;
        }
        js::set(&mut live, id, json!({ "status": status, "contentHash": digest(&content(object)) }));
    }
    open.sort_by(|a, b| utf16_cmp(a, b));
    Ok(json!({ "at": at, "open": open, "live": Value::Object(live) }))
}

/// `compareRestartMail(before, raw)`.
pub fn compare_mail(before: &Value, raw: &Value) -> Value {
    let Some((messages, conversations)) = mail_lists(raw) else {
        return json!({ "ok": false, "detail": "Post-start mail state is missing or malformed." });
    };
    if snapshot_mail(raw, &before["at"]).is_err() {
        return json!({ "ok": false, "detail": "Post-start mail state is malformed." });
    }
    // new Map(...): a later entry with the same id replaces an earlier one.
    let mut by_conversation: std::collections::HashMap<&str, &Value> = std::collections::HashMap::new();
    for c in conversations.iter().filter(|c| c.is_object()) {
        if let Some(id) = c.get("id").and_then(Value::as_str) {
            by_conversation.insert(id, c);
        }
    }
    let mut by_message: std::collections::HashMap<&str, &Map<String, Value>> = std::collections::HashMap::new();
    for m in messages.iter().filter_map(Value::as_object) {
        if let Some(id) = m.get("id").and_then(Value::as_str) {
            by_message.insert(id, m);
        }
    }
    let open: Vec<&str> = before["open"].as_array().map(|a| a.iter().filter_map(Value::as_str).collect()).unwrap_or_default();
    let live = before["live"].as_object().cloned().unwrap_or_default();
    let stopped = open.iter().filter(|id| by_conversation.get(*id).is_none_or(|c| c.get("stopped") == Some(&Value::Bool(true)))).count();
    let lost = live
        .iter()
        .filter(|(id, saved)| match by_message.get(id.as_str()) {
            None => true,
            Some(m) => {
                let status = m.get("status").map(js::js_string).unwrap_or_else(|| "undefined".into());
                !matches!(status.as_str(), "queued" | "delivering" | "delivered" | "failed") || saved.get("contentHash").and_then(Value::as_str) != Some(digest(&content(m)).as_str())
            }
        })
        .count();
    json!({
        "ok": stopped == 0 && lost == 0,
        "detail": format!("{} open conversations / {} live messages checked; {stopped} missing/stopped conversations, {lost} missing/cancelled/changed messages.", open.len(), live.len()),
    })
}

/// The tccd predicate the grants check reads `log show` with.
pub const TCC_FAILURE_PREDICATE: &str = r#"process == "tccd" AND eventMessage CONTAINS "com.agentscode.app" AND eventMessage CONTAINS "Failed to match existing code requirement""#;
/// How far before the restart the grants check looks for failures that were already there.
pub const GRANTS_BASELINE_MS: f64 = 7.0 * 24.0 * 60.0 * 60_000.0;

/// `tccFailures(logText)`: each "subject service" tccd could not match, in order of first appearance.
pub fn tcc_failures(log: &str) -> Vec<String> {
    let pattern = regex::Regex::new(r"Failed to match existing code requirement for subject (\S+) and service (\w+)").expect("a fixed pattern");
    let mut found: Vec<String> = Vec::new();
    for c in pattern.captures_iter(log) {
        let key = format!("{} {}", &c[1], &c[2]);
        if !found.contains(&key) {
            found.push(key);
        }
    }
    found
}

fn service_name(service: &str) -> &str {
    match service {
        "kTCCServiceScreenCapture" => "Screen Recording",
        "kTCCServiceSystemPolicyAllFiles" => "Full Disk Access",
        "kTCCServiceAccessibility" => "Accessibility",
        "kTCCServiceListenEvent" => "Input Monitoring",
        "kTCCServiceAppleEvents" => "Automation",
        "kTCCServiceMicrophone" => "Microphone",
        "kTCCServiceCamera" => "Camera",
        other => other,
    }
}

/// `grantsVerdict(beforeLog, afterLog)` (ACH-250).
pub fn grants_verdict(before_log: &str, after_log: &str) -> Value {
    let (before, after) = (tcc_failures(before_log), tcc_failures(after_log));
    let fresh: Vec<&String> = after.iter().filter(|k| !before.contains(k)).collect();
    let stale: Vec<&String> = after.iter().filter(|k| before.contains(k)).collect();
    let name = |key: &String| {
        let service = key.split(' ').nth(1).unwrap_or_default();
        format!("{} ({key})", service_name(service))
    };
    let notice = if stale.is_empty() {
        String::new()
    } else {
        format!(
            " Notice: already refused before the restart, not a regression: {}. Re-add PodCode in System Settings > Privacy & Security to restore {}.",
            stale.iter().map(|k| name(k)).collect::<Vec<_>>().join(", "),
            if stale.len() == 1 { "it" } else { "them" }
        )
    };
    if !fresh.is_empty() {
        return json!({ "ok": false, "detail": format!("tccd requirement-match failures new since restart: {}: {}.{notice}", fresh.len(), fresh.iter().map(|k| name(k)).collect::<Vec<_>>().join(", ")) });
    }
    json!({ "ok": true, "detail": format!("tccd requirement-match failures new since restart: 0.{notice} Absence of failures is not a grant inventory.") })
}
