//! An agent's own wake-ups as tools (ACH-325, R11d): schedule_checkback, cancel_checkback,
//! watch_issue and unwatch_issue, as server/wakeTool.ts has them, with their zod inputs read as zod 4
//! reads them. Library-first: nothing routes here until the core switches on (ACH-276), which saves
//! the agent after a reply and maps the host onto the manager's own state.
//!
//! Held to TypeScript by tests/fixtures/wakeups/waketool-golden.json (tests/wakeToolGolden.test.ts):
//! each case's reply or error, the agent after the call, and every host call in order.

use super::{checkback_delay, CHECKBACKS_MAX, WATCHES_MAX};
use crate::state::{js, jsjson};
use serde_json::{json, Map, Value};

/// The four tools.
pub const WAKE_TOOLS: [&str; 4] = ["schedule_checkback", "cancel_checkback", "watch_issue", "unwatch_issue"];
/// shared/types.ts `WATCH_ON`.
pub const WATCH_ON: [&str; 4] = ["status", "labels", "reply", "blocker"];

/// An HttpError: its status and message, as the tool call answers it.
#[derive(Debug, Clone, PartialEq)]
pub struct ToolError {
    pub status: u16,
    pub message: String,
}

fn refuse<T>(status: u16, message: impl Into<String>) -> Result<T, ToolError> {
    Err(ToolError { status, message: message.into() })
}

/// What the tools ask the manager. `now` and `paired_turn` are facts of the call; the rest are asked
/// only when a tool gets that far, as the TypeScript asks them.
pub trait WakeToolHost {
    /// The agent is in a turn on paired-machine mail (ACH-D145).
    fn paired_turn(&self) -> bool;
    /// The claim clock, ms.
    fn now(&self) -> f64;
    /// The agent is on the user's own work.
    fn for_user(&mut self) -> bool;
    /// A new check-back id (`cb-` and 8 of a UUID).
    fn new_id(&mut self) -> String;
    /// The issue an id or key names (SuperStore issueByRef), or its HttpError.
    fn issue_by_ref(&mut self, reference: &str) -> Result<Value, ToolError>;
    /// The issue with this id, if any.
    fn issue_by_id(&mut self, id: &str) -> Option<Value>;
    /// A time of day, local, as HH:MM.
    fn clock_time(&mut self, at: f64) -> String;
}

// ---- the inputs, as zod 4 reads them ----------------------------------------------------------

/// zod 4 measures a string in code points (its min and max shortcuts on UTF-16 units come to the same).
fn length_ok(s: &str, min: usize, max: usize) -> bool {
    (min..=max).contains(&s.chars().count())
}

/// `z.string().trim().min(min).max(max)` on `args[key]`: Ok(None) when the key is missing (for an
/// optional field), Err when it is there and is not such a string.
fn text(args: &Map<String, Value>, key: &str, min: usize, max: usize) -> Result<Option<String>, ()> {
    match args.get(key) {
        None => Ok(None),
        Some(Value::String(s)) => {
            let trimmed = js::trim(s);
            if length_ok(trimmed, min, max) { Ok(Some(trimmed.to_string())) } else { Err(()) }
        }
        Some(_) => Err(()),
    }
}

fn required(value: Result<Option<String>, ()>) -> Result<String, ()> {
    value?.ok_or(())
}

/// `z.object(...)`: a plain object (an array or anything else fails); unknown keys are dropped.
fn object(args: &Value) -> Result<&Map<String, Value>, ()> {
    args.as_object().ok_or(())
}

/// scheduleCheckbackInput: `in` a number or a trimmed string of 1 to 20, `note` 1 to 1000.
fn schedule_input(args: &Value) -> Result<(Value, String), ()> {
    let args = object(args)?;
    let when = match args.get("in") {
        Some(Value::Number(n)) => Value::Number(n.clone()),
        Some(Value::String(_)) => Value::String(required(text(args, "in", 1, 20))?),
        _ => return Err(()),
    };
    Ok((when, required(text(args, "note", 1, 1000))?))
}

/// watchIssueInput, read.
struct WatchInput {
    issue_id: String,
    on: Option<Vec<String>>,
    note: Option<String>,
}

/// watchIssueInput: `issue_id` 1 to 40, `on` 1 to 4 of WATCH_ON (repeats allowed), `note` 1 to 300.
fn watch_input(args: &Value) -> Result<WatchInput, ()> {
    let args = object(args)?;
    let issue_id = required(text(args, "issue_id", 1, 40))?;
    let on = match args.get("on") {
        None => None,
        Some(Value::Array(items)) if (1..=4).contains(&items.len()) => Some(
            items
                .iter()
                .map(|i| i.as_str().filter(|s| WATCH_ON.contains(s)).map(str::to_string).ok_or(()))
                .collect::<Result<Vec<_>, ()>>()?,
        ),
        Some(_) => return Err(()),
    };
    Ok(WatchInput { issue_id, on, note: text(args, "note", 1, 300)? })
}

// ---- the tools ---------------------------------------------------------------------------------

/// A list the agent keeps (`agent.checkbacks ?? []`).
fn list(agent: &Value, key: &str) -> Vec<Value> {
    jsjson::get(agent, key).and_then(Value::as_array).cloned().unwrap_or_default()
}

/// `agent.key = items`, or `delete agent.key` when `remove_if_empty` and there are none.
fn put(agent: &mut Value, key: &str, items: Vec<Value>, remove_if_empty: bool) {
    if remove_if_empty && items.is_empty() {
        if let Some(map) = agent.as_object_mut() {
            map.shift_remove(key);
        }
    } else {
        js::set(agent, key, Value::Array(items));
    }
}

/// `new Date(ms).toISOString()`, which throws for a time that is not a number.
fn iso(value: Option<&Value>) -> Result<String, ToolError> {
    match value.and_then(Value::as_f64) {
        Some(ms) if ms.is_finite() => Ok(js::iso_time(ms)),
        _ => refuse(500, "Invalid time value"),
    }
}

/// The pending check-backs as the replies list them: id, due (ISO) and note.
fn pending(agent: &Value) -> Result<Value, ToolError> {
    let mut out = Vec::new();
    for c in list(agent, "checkbacks") {
        let mut row = Map::new();
        if let Some(id) = jsjson::get(&c, "id") {
            row.insert("id".into(), id.clone());
        }
        row.insert("due".into(), json!(iso(jsjson::get(&c, "dueAt"))?));
        if let Some(note) = jsjson::get(&c, "note") {
            row.insert("note".into(), note.clone());
        }
        out.push(Value::Object(row));
    }
    Ok(Value::Array(out))
}

/// One wake tool call: the reply, with the agent's check-backs or watches changed in place (save it
/// then), or the error, before anything changed.
pub fn wake_tool(agent: &mut Value, tool: &str, args: &Value, host: &mut dyn WakeToolHost) -> Result<Value, ToolError> {
    if host.paired_turn() && (tool == "schedule_checkback" || tool == "watch_issue") {
        return refuse(403, "A message from a paired machine cannot set wake-ups on this one (ACH-D145). Set them in a turn of your own.");
    }
    let now = host.now();
    match tool {
        "schedule_checkback" => schedule(agent, args, now, host),
        "cancel_checkback" => cancel(agent, args),
        "watch_issue" => watch(agent, args, now, host),
        _ => unwatch(agent, args, host),
    }
}

fn schedule(agent: &mut Value, args: &Value, now: f64, host: &mut dyn WakeToolHost) -> Result<Value, ToolError> {
    let Ok((when, note)) = schedule_input(args) else {
        return refuse(400, "Give in (from 1 minute to 24 hours: minutes, or like 10m, 2h or 1h30m) and a note to yourself.");
    };
    let delay = checkback_delay(&when).or_else(|message| refuse(400, message))?;
    let mut checkbacks = list(agent, "checkbacks");
    if checkbacks.len() >= CHECKBACKS_MAX {
        return refuse(409, format!("You have {CHECKBACKS_MAX} check-backs pending, the most there can be. cancel_checkback one first."));
    }
    let for_user = host.for_user();
    let id = host.new_id();
    let due = now + delay as f64;
    let mut checkback = json!({ "id": id, "at": super::js_number(now), "dueAt": super::js_number(due), "note": note });
    if for_user {
        js::set(&mut checkback, "forUser", json!(true));
    }
    checkbacks.push(checkback);
    put(agent, "checkbacks", checkbacks, false);
    let scheduled = json!({ "id": id, "due": js::iso_time(due), "note": note });
    let pending = pending(agent)?;
    let at = host.clock_time(due);
    let note = if for_user {
        format!("PodCode wakes you around {at} with your note, once you are idle. It is part of the user's work, so quiet hours, the pause and the daily budget do not hold it.")
    } else {
        format!("PodCode wakes you around {at} with your note, once you are idle and quiet hours, the pause and the daily budget allow.")
    };
    Ok(json!({ "scheduled": scheduled, "pending": pending, "note": note }))
}

fn cancel(agent: &mut Value, args: &Value) -> Result<Value, ToolError> {
    let Ok(id) = object(args).and_then(|a| required(text(a, "id", 1, 60))) else {
        return refuse(400, "Give the id of a pending check-back (schedule_checkback returned it).");
    };
    let checkbacks = list(agent, "checkbacks");
    let id_of = |c: &Value| jsjson::get(c, "id").cloned();
    if !checkbacks.iter().any(|c| id_of(c) == Some(json!(id))) {
        // Array.join writes null and undefined as nothing.
        let ids: Vec<String> = checkbacks.iter().map(|c| match jsjson::get(c, "id") { None | Some(Value::Null) => String::new(), id => js::string(id) }).collect();
        let yours = if ids.is_empty() { "none".to_string() } else { ids.join(", ") };
        return refuse(404, format!("No pending check-back {id}. Yours: {yours}."));
    }
    let left: Vec<Value> = checkbacks.into_iter().filter(|c| id_of(c) != Some(json!(id))).collect();
    put(agent, "checkbacks", left, true);
    Ok(json!({ "canceled": id, "pending": pending(agent)? }))
}

/// agent.projectIds: None for every project (null), else the ones it works on.
fn project_ids(agent: &Value) -> Option<Vec<Value>> {
    match jsjson::get(agent, "projectIds") {
        Some(Value::Null) => None,
        Some(Value::Array(ids)) => Some(ids.clone()),
        _ => Some(Vec::new()),
    }
}

fn watch(agent: &mut Value, args: &Value, now: f64, host: &mut dyn WakeToolHost) -> Result<Value, ToolError> {
    let Ok(WatchInput { issue_id, on, note }) = watch_input(args) else {
        return refuse(400, "Give issue_id, and optionally on (any of status, labels, reply, blocker) and a note.");
    };
    let issue = host.issue_by_ref(&issue_id)?;
    let key = js::string(jsjson::get(&issue, "key"));
    let ids = project_ids(agent);
    let in_scope = js::is(agent, "role", "super")
        || match jsjson::get(&issue, "projectId").filter(|p| js::truthy(Some(p))) {
            Some(project) => ids.as_ref().is_none_or(|ids| ids.contains(project)),
            None => ids.is_none(),
        };
    if !in_scope {
        return refuse(403, format!("{key} is in a project you do not work on, so you cannot watch it."));
    }
    let status = jsjson::get(&issue, "status");
    if !super::is_open_status(status.and_then(Value::as_str)) {
        return refuse(409, format!("{key} is {} already; there is nothing left to watch.", js::string(status).replacen('_', " ", 1)));
    }
    let issue_ref = jsjson::get(&issue, "id").cloned().unwrap_or(Value::Null);
    let watches = list(agent, "watches");
    let is_this = |w: &Value| jsjson::get(w, "issueId") == Some(&issue_ref);
    let old = watches.iter().find(|w| is_this(w)).cloned();
    if old.is_none() && watches.len() >= WATCHES_MAX {
        return refuse(409, format!("You watch {WATCHES_MAX} issues, the most there can be. unwatch_issue one first."));
    }
    // Watching again replaces how it watches; what it caught so far, and its cooldown, carry over.
    let on: Vec<&str> = WATCH_ON.iter().copied().filter(|w| on.as_ref().is_none_or(|chosen| chosen.iter().any(|c| c == w))).collect();
    let mut watch = json!({ "issueId": issue_ref, "on": on, "at": super::js_number(now) });
    if let Some(note) = &note {
        js::set(&mut watch, "note", json!(note));
    }
    if let Some(old) = &old {
        if let Some(hits) = jsjson::get(old, "hits").filter(|h| h.as_array().is_some_and(|a| !a.is_empty())) {
            js::set(&mut watch, "hits", hits.clone());
        }
        if let Some(woke_at) = jsjson::get(old, "wokeAt") {
            js::set(&mut watch, "wokeAt", woke_at.clone());
        }
    }
    if host.for_user() {
        js::set(&mut watch, "forUser", json!(true));
    }
    let mut kept: Vec<Value> = watches.into_iter().filter(|w| !is_this(w)).collect();
    kept.push(watch);
    let count = kept.len();
    put(agent, "watches", kept, false);
    let mut watching = Value::Object(Map::new());
    if let Some(key) = jsjson::get(&issue, "key") {
        js::set(&mut watching, "issue", key.clone());
    }
    js::set(&mut watching, "on", json!(on));
    if let Some(note) = note {
        js::set(&mut watching, "note", json!(note));
    }
    Ok(json!({ "watching": watching, "watches": count, "note": "Events by others wake you once, on the minute, when you are idle (at most once every 5 minutes for this watch)." }))
}

fn unwatch(agent: &mut Value, args: &Value, host: &mut dyn WakeToolHost) -> Result<Value, ToolError> {
    let Ok(issue_id) = object(args).and_then(|a| required(text(a, "issue_id", 1, 40))) else {
        return refuse(400, "Give the issue_id you watch.");
    };
    let watches = list(agent, "watches");
    let id_of = |issue: Option<Value>| issue.and_then(|i| jsjson::get(&i, "id").filter(|v| !v.is_null()).cloned());
    let target = match id_of(host.issue_by_id(&issue_id)) {
        Some(id) => id,
        None => id_of(host.issue_by_ref(&issue_id).ok()).unwrap_or_else(|| json!(issue_id)),
    };
    let is_this = |w: &Value| jsjson::get(w, "issueId") == Some(&target);
    if !watches.iter().any(is_this) {
        return refuse(404, format!("You do not watch {issue_id}."));
    }
    let left: Vec<Value> = watches.into_iter().filter(|w| !is_this(w)).collect();
    let count = left.len();
    put(agent, "watches", left, true);
    Ok(json!({ "unwatched": issue_id, "watches": count }))
}

#[cfg(test)]
#[path = "tool_tests.rs"]
mod tests;
