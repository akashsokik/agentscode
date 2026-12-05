//! shared/issues.ts, the issue model (ACH-D41): statuses and their names before ACH-D41, the old-format
//! record older builds read and write, migrating it, and reconciling an older build's edits.
//! Issues are JSON objects, kept in the key order TypeScript gives them (js.rs).

use super::js::{self, is_space, length, num, set, string};
use serde_json::{json, Map, Value};

pub type Issue = Map<String, Value>;

/// Every status, in the order the Issues views group them.
pub const ISSUE_STATUSES: [&str; 8] = ["needs_you", "in_review", "in_progress", "waiting", "todo", "backlog", "done", "canceled"];
pub const ISSUE_PRIORITIES: [&str; 5] = ["urgent", "high", "normal", "low", "none"];
const CLOSED_STATUSES: [&str; 2] = ["done", "canceled"];
pub const ISSUE_TITLE_MAX: usize = 120;
pub const ISSUE_TEXT_MAX: usize = 4000;

/// An old status (queued, in_progress, blocked, done) as its current name.
pub fn from_legacy(status: &str) -> Option<&'static str> {
    Some(match status {
        "queued" => "todo",
        "in_progress" => "in_progress",
        "blocked" => "needs_you",
        "done" => "done",
        _ => return None,
    })
}

/// The old status for a current one, for builds from before ACH-D41.
pub fn to_legacy(status: &str) -> &'static str {
    match status {
        "needs_you" | "waiting" => "blocked",
        "in_review" | "in_progress" => "in_progress",
        "done" | "canceled" => "done",
        _ => "queued",
    }
}

/// A status from anyone: a current one as it is, an old one as its new name; None when neither.
pub fn issue_status_from(value: Option<&Value>) -> Option<&'static str> {
    let text = value.map(js::js_string).unwrap_or_else(|| "undefined".into());
    if let Some(Value::String(s)) = value {
        if let Some(found) = ISSUE_STATUSES.iter().find(|st| **st == s.as_str()) {
            return Some(found);
        }
    }
    from_legacy(&text)
}

pub fn status_of(issue: &Issue) -> &str {
    string(issue.get("status")).unwrap_or("")
}

/// Open: not done or canceled.
pub fn is_open_issue(issue: &Issue) -> bool {
    !CLOSED_STATUSES.contains(&status_of(issue))
}

/// A description as stored: line endings made \n, trailing spaces dropped, runs of blank lines one, trimmed.
pub fn issue_description(raw: Option<&Value>) -> String {
    let text = match raw {
        None | Some(Value::Null) => String::new(),
        Some(v) => js::js_string(v),
    };
    let text = text.replace("\r\n", "\n").replace('\r', "\n");
    let lines: Vec<&str> = text.split('\n').map(|line| line.trim_end_matches([' ', '\t'])).collect();
    let mut joined = lines.join("\n");
    while joined.contains("\n\n\n") {
        joined = joined.replace("\n\n\n", "\n\n");
    }
    js::trim(&joined).to_string()
}

/// `text.replace(/\s+/g, ' ')`.
pub fn collapse_space(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut in_space = false;
    for c in text.chars() {
        if is_space(c) {
            if !in_space {
                out.push(' ');
            }
            in_space = true;
        } else {
            out.push(c);
            in_space = false;
        }
    }
    out
}

/// `text.slice(0, n)` in UTF-16 units. A cut inside a surrogate pair keeps the pair out (JavaScript
/// would keep a lone half, which no Rust string holds).
pub fn slice_units(text: &str, n: usize) -> &str {
    let mut units = 0;
    for (i, c) in text.char_indices() {
        units += c.len_utf16();
        if units > n {
            return &text[..i];
        }
    }
    text
}

/// An issue's title: its first sentence or line, at most 120 characters.
pub fn issue_title(text: &str) -> String {
    let line = text.split('\n').map(|l| js::trim(l.strip_suffix('\r').unwrap_or(l))).find(|l| !l.is_empty()).unwrap_or("");
    let flat = collapse_space(line);
    // flat.split(/(?<=[.!?])\s/)[0]: up to the first whitespace after . ! or ?
    let mut first = flat.as_str();
    let mut prev: Option<char> = None;
    for (i, c) in flat.char_indices() {
        if is_space(c) && matches!(prev, Some('.' | '!' | '?')) {
            first = &flat[..i];
            break;
        }
        prev = Some(c);
    }
    if length(first) > ISSUE_TITLE_MAX {
        let cut = slice_units(first, ISSUE_TITLE_MAX - 3);
        format!("{}…", cut.trim_end_matches(is_space))
    } else {
        first.to_string()
    }
}

/// A record as builds before ACH-D41 stored it.
pub fn is_legacy_issue(raw: &Value) -> bool {
    let Some(g) = raw.as_object() else { return false };
    string(g.get("id")).is_some()
        && string(g.get("text")).is_some_and(|t| !js::trim(t).is_empty())
        && matches!(g.get("projectId"), Some(Value::Null) | Some(Value::String(_)))
        && g.get("status").and_then(Value::as_str).and_then(from_legacy).is_some()
        && num(g.get("order")).is_some_and(f64::is_finite)
        && num(g.get("createdAt")).is_some()
        && num(g.get("updatedAt")).is_some()
        && matches!(string(g.get("by")), Some("user" | "super"))
}

fn creator(by: &str) -> Value {
    if by == "user" {
        json!({ "kind": "user" })
    } else {
        json!({ "kind": "super" })
    }
}

/// Truthy, as JavaScript reads a JSON value.
pub fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

/// An old record as a current issue, nothing lost.
pub fn migrate_issue(old: &Issue, key: &str, now: f64) -> Issue {
    let old_status = string(old.get("status")).unwrap_or("");
    let status = from_legacy(old_status).unwrap_or("todo");
    let by = string(old.get("by")).unwrap_or("user");
    let at = |k: &str| old.get(k).cloned().unwrap_or(Value::Null);
    let mut activity = vec![json!({ "at": at("createdAt"), "by": creator(by), "kind": "created" })];
    if truthy(old.get("notes")) {
        activity.push(json!({ "at": at("updatedAt"), "by": creator(by), "kind": "comment", "text": at("notes") }));
    }
    if status == "done" && truthy(old.get("doneAt")) {
        activity.push(json!({ "at": at("doneAt"), "by": creator(by), "kind": "status", "to": "done" }));
    }
    activity.push(json!({ "at": js::js_num(now), "by": { "kind": "podcode" }, "kind": "migrated", "text": format!("Status {old_status} became {status}; key {key}.") }));
    let text = string(old.get("text")).unwrap_or("");
    let mut out = Map::new();
    set(&mut out, "id", at("id"));
    set(&mut out, "key", Value::from(key));
    set(&mut out, "title", Value::from(issue_title(text)));
    set(&mut out, "text", at("text"));
    set(&mut out, "projectId", at("projectId"));
    set(&mut out, "status", Value::from(status));
    set(&mut out, "priority", Value::from("none"));
    set(&mut out, "labels", json!([]));
    set(&mut out, "relations", json!([]));
    set(&mut out, "order", at("order"));
    set(&mut out, "createdAt", at("createdAt"));
    set(&mut out, "updatedAt", at("updatedAt"));
    set(&mut out, "by", at("by"));
    for k in ["agentId", "delegationId", "notes"] {
        if truthy(old.get(k)) {
            set(&mut out, k, at(k));
        }
    }
    if let Some(done) = old.get("doneAt") {
        set(&mut out, "doneAt", done.clone());
    }
    set(&mut out, "activity", Value::Array(activity));
    out
}

/// A current issue as an older build can read it: the old fields only, the status by its old name.
pub fn legacy_issue(issue: &Issue) -> Value {
    // A field the issue lacks is undefined in TypeScript, which JSON leaves out.
    let mut out = Map::new();
    let copy = |out: &mut Map<String, Value>, k: &str| {
        if let Some(v) = issue.get(k) {
            set(out, k, v.clone());
        }
    };
    for k in ["id", "key", "text", "projectId"] {
        copy(&mut out, k);
    }
    set(&mut out, "status", Value::from(to_legacy(status_of(issue))));
    for k in ["order", "createdAt", "updatedAt", "by"] {
        copy(&mut out, k);
    }
    for k in ["agentId", "delegationId", "notes"] {
        if truthy(issue.get(k)) {
            copy(&mut out, k);
        }
    }
    if let Some(done) = issue.get("doneAt") {
        set(&mut out, "doneAt", done.clone());
    } else if let Some(canceled) = issue.get("canceledAt") {
        set(&mut out, "doneAt", canceled.clone());
    }
    Value::Object(out)
}

/// The issues to use, from issues.json's current list and super.json's old-format copy
/// (shared/issues.ts reconcileIssues): where they differ, an older build's change wins.
pub fn reconcile_issues(current: Option<Vec<Issue>>, legacy: Option<Vec<Issue>>, mut key_for: impl FnMut(&Issue) -> String, now: f64, why: &str) -> Vec<Issue> {
    let Some(current) = current else {
        return legacy.unwrap_or_default().iter().map(|old| { let key = key_for(old); migrate_issue(old, &key, now) }).collect();
    };
    let Some(legacy) = legacy else { return current };
    let mut out = Vec::new();
    for old in &legacy {
        let old_id = old.get("id");
        let Some(mine) = current.iter().rfind(|i| i.get("id") == old_id) else {
            let key = key_for(old);
            out.push(migrate_issue(old, &key, now));
            continue;
        };
        let old_updated = num(old.get("updatedAt")).unwrap_or(f64::NAN);
        let mine_updated = num(mine.get("updatedAt")).unwrap_or(f64::NAN);
        if old_updated <= mine_updated {
            out.push(mine.clone());
            continue;
        }
        let old_status = string(old.get("status")).unwrap_or("");
        let mine_status = status_of(mine).to_string();
        let status = if to_legacy(&mine_status) == old_status { mine_status.clone() } else { from_legacy(old_status).unwrap_or("todo").to_string() };
        let mut next = mine.clone();
        set(&mut next, "text", old.get("text").cloned().unwrap_or(Value::Null));
        set(&mut next, "projectId", old.get("projectId").cloned().unwrap_or(Value::Null));
        set(&mut next, "status", Value::from(status.clone()));
        set(&mut next, "order", old.get("order").cloned().unwrap_or(Value::Null));
        set(&mut next, "updatedAt", old.get("updatedAt").cloned().unwrap_or(Value::Null));
        set(&mut next, "title", mine.get("title").cloned().unwrap_or(Value::Null));
        for k in ["agentId", "delegationId", "notes"] {
            match old.get(k) {
                Some(v) => set(&mut next, k, v.clone()),
                None => {
                    js::remove(&mut next, k);
                }
            }
        }
        js::remove(&mut next, "doneAt");
        js::remove(&mut next, "canceledAt");
        if status == "done" {
            if let Some(done) = old.get("doneAt") {
                set(&mut next, "doneAt", done.clone());
            }
        }
        if status == "canceled" {
            let at = mine.get("canceledAt").filter(|v| !v.is_null()).or_else(|| old.get("doneAt").filter(|v| !v.is_null())).or_else(|| old.get("updatedAt")).cloned().unwrap_or(Value::Null);
            set(&mut next, "canceledAt", at);
        }
        if status != mine_status {
            let mut activity = mine.get("activity").and_then(Value::as_array).cloned().unwrap_or_default();
            activity.push(json!({ "at": old.get("updatedAt").cloned().unwrap_or(Value::Null), "by": { "kind": "podcode" }, "kind": "status", "from": mine_status, "to": status, "text": why }));
            set(&mut next, "activity", Value::Array(activity));
        }
        out.push(next);
    }
    out
}
