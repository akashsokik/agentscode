//! The issues' updates feed under core=rust (ACH-425, R11-5e): server/manager.ts issueFeed, run after
//! every change to the issues (Issues::publish, through an on_change listener). Each new event on an
//! issue becomes, for whom it concerns:
//! - the holder's heldNotes (noteHolder) and the reviewer's (noteReviewer, "(reviewing) …"), the last 20;
//! - a feed line (feedLine) for the project's lead, in its issueUpdates and ledUpdates (tellLead, the
//!   last 30), or, with no lead, a note for the SuperAgent keyed `issue-feed:<issue>:<kind>`; a batch's
//!   creator that is not the lead hears it too. Never the actor's own doing.
//! - a report logged on the issue: only the project's lead, and not when the report went to it.
//!
//! Then each batch now over (SuperStore finishBatches) is told once: `batch_finished: …` to the
//! project's lead and the batch's creator, or the SuperAgent (`batch:<id>`) where there is no lead,
//! and one wake turn for whoever leads it (wakeForBatch).
//!
//! The watches' part of issueFeed (recordWatchHits) is wakeups.rs's WatchFeed (ACH-344). What the feed
//! cannot do on the Store itself goes through [`FeedHost`]: the SuperAgent's notes, the batches, the wake.

use crate::state::{js, mailbox::is_remote_id, store::Store};
use serde_json::{json, Map, Value};
use std::{collections::HashMap, sync::Mutex};

/// What the feed asks of the rest of the core.
pub trait FeedHost {
    /// watcher.note: an update for the SuperAgent (its watcher drops the SuperAgent's own).
    fn note(&mut self, agent_id: &str, key: String, text: String);
    /// SuperStore finishBatches: the batches now over, each `{id, leadId, issues}`, marked told.
    fn finish_batches(&mut self) -> Vec<Value>;
    /// wakeForBatch: the lead's one turn on its batch being over.
    fn wake_for_batch(&mut self, lead_id: &str, text: &str);
}

/// The issues' events already fed (manager.ts feedSeen): each issue's activity count.
pub struct IssueFeed {
    seen: Mutex<HashMap<String, usize>>,
}

fn s<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(Value::as_str)
}

fn events(issue: &Value) -> &[Value] {
    issue.get("activity").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[])
}

/// The manager's clip (server/agents/describe.ts): one line, cut with three dots.
fn clip(text: &str, max: usize) -> String {
    crate::wakeups::clip_dots(text, max)
}

/// `${issue.key} "${clip(issue.title, 60)}"`.
fn name_of(issue: &Value) -> String {
    format!("{} \"{}\"", js::string(issue.get("key")), clip(&js::string(issue.get("title")), 60))
}

/// Who did it, as the feed names them.
fn who(store: &Store, by: Option<&Value>) -> String {
    let by = by.unwrap_or(&Value::Null);
    match s(by, "kind") {
        Some("agent") => s(by, "id").and_then(|id| store.agent(id)).map(|a| js::string(a.get("name"))).unwrap_or_else(|| "an agent".into()),
        Some("super") => "the SuperAgent".into(),
        Some("user") => "the user".into(),
        Some("git") => "a merge".into(),
        _ => "PodCode".into(),
    }
}

/// `(status ?? '?').replace('_', ' ')`: the first underscore only.
fn status_words(v: Option<&str>) -> String {
    v.unwrap_or("?").replacen('_', " ", 1)
}

/// manager.ts holderLine: what a holder hears of someone else's change, or None for noise.
fn holder_line(issue: &Value, e: &Value, who: &str) -> Option<String> {
    let name = name_of(issue);
    let text = s(e, "text");
    let reference = s(e, "ref").unwrap_or("");
    match s(e, "kind") {
        Some("release") => Some(format!("{who} took {name} off you{}. Stop work on it unless told otherwise.", text.filter(|t| !t.is_empty()).map(|t| format!(" ({})", clip(t, 120))).unwrap_or_default())),
        Some("status") => Some(format!("{who} moved {name} from {} to {}.", status_words(s(e, "from")), status_words(s(e, "to")))),
        Some("comment") if !reference.starts_with("progress:") && !reference.starts_with("report:") => Some(format!("{who} commented on {name}: {}", clip(text.unwrap_or(""), 300))),
        Some("relation") if s(e, "to").is_some_and(|t| !t.is_empty()) => Some(format!("{who} linked {name}: {}.", s(e, "to").unwrap_or(""))),
        Some("parent") => Some(format!("{who} changed {name}'s parent issue.")),
        _ => None,
    }
}

/// manager.ts feedLine: the kind and the line, or None when the event is no news.
fn feed_line(issue: &Value, e: &Value, who: &str) -> Option<(&'static str, String)> {
    let name = name_of(issue);
    let text = s(e, "text");
    let reference = s(e, "ref").unwrap_or("");
    let to = s(e, "to");
    match s(e, "kind") {
        Some("claim") => Some(("claim", if text == Some("review") { format!("{who} took the review of {name}") } else { format!("{who} claimed {name}") })),
        Some("comment") if reference.starts_with("progress:") => Some(("progress", format!("{who} on {name}: {}", clip(text.unwrap_or(""), 200)))),
        Some("status") if to == Some("in_review") => Some(("submit", format!("{who} submitted {name} for review"))),
        Some("status") if to == Some("needs_you") && text.is_some_and(|t| t.starts_with("failed")) => {
            let reason = regex::Regex::new(r"^failed:\s*").expect("a fixed pattern").replace(text.unwrap_or(""), "").into_owned();
            Some(("fail", format!("{who} failed {name}: {}", clip(&reason, 200))))
        }
        Some("status") if to == Some("done") => Some(("complete", format!("{name} is done ({who})"))),
        Some("comment") if reference.starts_with("report:") => Some(("report", format!("{who} on {name}: {}", clip(text.unwrap_or(""), 200)))),
        _ => None,
    }
}

/// manager.ts holderBefore: who held the claim (not the review) just before the event at `at`.
fn holder_before(events: &[Value], at: usize) -> Option<String> {
    let mut holder: Option<String> = None;
    for x in &events[..at] {
        if s(x, "text").is_some_and(|t| t.starts_with("review")) {
            continue;
        }
        let kind = s(x, "kind");
        if kind == Some("claim") && s(x, "to").is_some_and(|t| !t.is_empty()) {
            holder = s(x, "to").map(String::from);
        } else if kind == Some("release") && s(x, "from").map(String::from) == holder {
            holder = None;
        }
    }
    holder
}

/// manager.ts leadFor: the lead the user picked for the issue's project, unless it is stopped.
fn lead_for(store: &Store, project_id: Option<&str>) -> Option<String> {
    let project = store.project(project_id.filter(|p| !p.is_empty())?)?;
    let lead = store.agent(s(project, "leadId").filter(|l| !l.is_empty())?)?;
    (!js::truthy(lead.get("stoppedByUser"))).then(|| js::string(lead.get("id")))
}

/// manager.ts reportWentTo: whether the report logged with `ref` (`report:<message id>`) went to `agent_id`.
fn report_went_to(store: &Store, reference: Option<&str>, agent_id: &str) -> bool {
    let id = reference.and_then(|r| r.strip_prefix("report:")).unwrap_or("");
    !id.is_empty() && store.messages().iter().any(|m| s(m, "id") == Some(id) && s(m, "toAgentId") == Some(agent_id))
}

/// Appends to an agent's list field, keeping the last `keep` (in place when it is there already).
fn push_last(agent: &mut Value, field: &str, item: Value, keep: usize) {
    let Some(map) = agent.as_object_mut() else { return };
    let mut list = map.get(field).and_then(Value::as_array).cloned().unwrap_or_default();
    list.push(item);
    let cut = list.len().saturating_sub(keep);
    list.drain(..cut);
    map.insert(field.into(), Value::Array(list));
}

/// manager.ts tellLead: a line for a lead's next turn; `led_project`: heard as that project's lead.
fn tell_lead(store: &mut Store, lead_id: &str, text: &str, led_project: Option<&str>) {
    let Some(lead) = store.agent_mut(lead_id) else { return };
    push_last(lead, "issueUpdates", json!(text), 30);
    if let Some(project) = led_project.filter(|p| !p.is_empty()) {
        push_last(lead, "ledUpdates", json!({ "projectId": project, "text": text }), 30);
    }
}

/// A stop keeps the user's pick but transfers responsibility until the next local restart.
pub(super) fn lead_stopped(store: &mut Store, id: &str) {
    let projects: Vec<_> = store.projects().filter(|p| s(p, "leadId") == Some(id))
        .filter_map(|p| s(p, "name")).collect();
    if projects.is_empty() { return; }
    let Some(name) = store.agent(id).and_then(|a| s(a, "name")) else { return };
    let text = format!("{name}, lead of {}, was stopped. You stand in as its lead until the user restarts {name}: its issue updates come to you meanwhile.", projects.join(" and "));
    let key = format!("lead-stopped:{id}:{}", super::wakeups::now_ms() as i64);
    super::wakeups::note_for_super(store, "issues", &key, &text);
}

/// manager.ts handOverUpdates. Remove one occurrence per led line, leaving the
/// agent's own batch updates alone. Still-led projects route back to this agent.
pub(super) fn hand_over_updates(store: &mut Store, id: &str) {
    let Some(agent) = store.agent_mut(id).and_then(Value::as_object_mut) else { return };
    let Some(Value::Array(moving)) = agent.shift_remove("ledUpdates") else { return };
    if let Some(own) = agent.get_mut("issueUpdates").and_then(Value::as_array_mut) {
        for line in &moving {
            if let Some(i) = own.iter().position(|item| item == &line["text"]) { own.remove(i); }
        }
        if own.is_empty() { agent.shift_remove("issueUpdates"); }
    }
    route_lead_updates(store, id, &moving);
    store.save();
}

pub(super) fn route_lead_updates(store: &mut Store, id: &str, moving: &[Value]) {
    let at = super::wakeups::now_ms() as i64;
    for (n, line) in moving.iter().enumerate() {
        let Some(text) = s(line, "text") else { continue };
        let project = s(line, "projectId");
        if let Some(next) = lead_for(store, project) {
            tell_lead(store, &next, text, project);
        } else {
            super::wakeups::note_for_super(store, "issues", &format!("lead-update:{id}:{at}:{n}"), text);
        }
    }
}

/// `localeCompare(…, { numeric: true })` for issue keys: runs of digits by their value.
fn key_order(a: &str, b: &str) -> std::cmp::Ordering {
    fn chunks(s: &str) -> Vec<(bool, String)> {
        let mut out: Vec<(bool, String)> = Vec::new();
        for c in s.chars() {
            let digit = c.is_ascii_digit();
            match out.last_mut() {
                Some((d, chunk)) if *d == digit => chunk.push(c),
                _ => out.push((digit, c.to_string())),
            }
        }
        out
    }
    let (x, y) = (chunks(a), chunks(b));
    for (p, q) in x.iter().zip(&y) {
        let order = match (p.0, q.0) {
            (true, true) => {
                let (m, n) = (p.1.trim_start_matches('0'), q.1.trim_start_matches('0'));
                m.len().cmp(&n.len()).then_with(|| m.cmp(n))
            }
            _ => p.1.to_lowercase().cmp(&q.1.to_lowercase()).then_with(|| p.1.cmp(&q.1)),
        };
        if order.is_ne() {
            return order;
        }
    }
    x.len().cmp(&y.len())
}

impl IssueFeed {
    /// manager.ts init: what is there at start is not news.
    pub fn from(issues: &[Map<String, Value>]) -> IssueFeed {
        IssueFeed { seen: Mutex::new(issues.iter().map(|i| (js::string(i.get("id")), i.get("activity").and_then(Value::as_array).map_or(0, Vec::len))).collect()) }
    }

    /// From a given count per issue (the replay's).
    pub fn with_seen(seen: HashMap<String, usize>) -> IssueFeed {
        IssueFeed { seen: Mutex::new(seen) }
    }

    /// manager.ts issueFeed, but its watches' part: the new events of `issues` to whom they concern,
    /// then the batches now over.
    pub fn record(&self, store: &mut Store, issues: &[Map<String, Value>], host: &mut dyn FeedHost) {
        let super_id = store.agents().find(|a| js::is(a, "role", "super")).map(|a| js::string(a.get("id")));
        let mut leads_told = false;
        let mut seen = self.seen.lock().unwrap_or_else(|p| p.into_inner());
        for issue in issues {
            let issue = Value::Object(issue.clone());
            let id = js::string(issue.get("id"));
            let list = events(&issue);
            let from = seen.get(&id).copied().unwrap_or(0);
            if list.len() <= from {
                continue;
            }
            seen.insert(id.clone(), list.len());
            let project_id = s(&issue, "projectId").filter(|p| !p.is_empty()).map(String::from);
            for (at, e) in list.iter().enumerate().skip(from) {
                let by = e.get("by");
                let by_kind = by.and_then(|b| s(b, "kind"));
                let by_id = by.and_then(|b| s(b, "id")).unwrap_or("");
                let by_agent = |agent: &str| by_kind == Some("agent") && by_id == agent;
                let who = who(store, by);
                self.note_holder(store, &issue, e, at, &who, &by_agent);
                self.note_reviewer(store, &issue, e, &who, &by_agent);
                let Some((kind, text)) = feed_line(&issue, e, &who) else { continue };
                let actor = match by_kind {
                    Some("agent") => by_id.to_string(),
                    Some("super") => super_id.clone().unwrap_or_else(|| "super".into()),
                    _ => "issues".into(),
                };
                let lead = lead_for(store, project_id.as_deref());
                // A report is news only for the project's lead, and not when it was sent to it; never a
                // paired machine's report (ACH-D145).
                if kind == "report" {
                    if let Some(lead) = lead.as_deref() {
                        if lead != actor && !is_remote_id(&actor) && !report_went_to(store, s(e, "ref"), lead) {
                            tell_lead(store, lead, &text, project_id.as_deref());
                            leads_told = true;
                        }
                    }
                    continue;
                }
                match lead.as_deref() {
                    Some(lead) => {
                        if lead != actor {
                            tell_lead(store, lead, &text, project_id.as_deref());
                            leads_told = true;
                        }
                    }
                    None => host.note(&actor, format!("issue-feed:{id}:{kind}"), text.clone()),
                }
                let creator = issue.get("batch").and_then(|b| s(b, "leadId")).filter(|c| !c.is_empty());
                if let Some(creator) = creator {
                    if Some(creator) != lead.as_deref() && creator != actor && store.agent(creator).is_some() {
                        tell_lead(store, creator, &text, None);
                        leads_told = true;
                    }
                }
            }
        }
        drop(seen);
        for batch in host.finish_batches() {
            let mut list: Vec<Value> = batch.get("issues").and_then(Value::as_array).cloned().unwrap_or_default();
            list.sort_by(|x, y| key_order(&js::string(x.get("key")), &js::string(y.get("key"))));
            let (mut done, mut failed, mut canceled) = (0, 0, 0);
            for g in &list {
                if js::truthy(g.get("failed")) {
                    failed += 1;
                } else if s(g, "status") == Some("done") {
                    done += 1;
                } else {
                    canceled += 1;
                }
            }
            let keys: Vec<String> = list.iter().map(|g| js::string(g.get("key"))).collect();
            let text = format!("batch_finished: your batch of {} ({}) is over: {done} done, {failed} failed, {canceled} canceled.", list.len(), keys.join(", "));
            let batch_lead = js::string(batch.get("leadId"));
            let maker = store.agent(&batch_lead).map(|a| js::string(a.get("name"))).unwrap_or_else(|| "a lead".into());
            let theirs = text.replacen("your batch", &format!("{maker}'s batch"), 1);
            // A batch is in one project: its lead hears it, or the SuperAgent where there is none.
            let first_project = list.first().and_then(|g| s(g, "projectId")).filter(|p| !p.is_empty()).map(String::from);
            let lead = if list.is_empty() { None } else { lead_for(store, first_project.as_deref()) };
            if lead.is_none() {
                host.note("issues", format!("batch:{}", js::string(batch.get("id"))), theirs.clone());
            }
            let creator = store.agent(&batch_lead).is_some().then(|| batch_lead.clone());
            let mut told: Vec<String> = Vec::new();
            for id in [lead.clone(), creator.clone()].into_iter().flatten() {
                if told.contains(&id) {
                    continue;
                }
                told.push(id.clone());
                let line = if id == batch_lead { &text } else { &theirs };
                tell_lead(store, &id, line, if Some(&id) == lead.as_ref() { first_project.as_deref() } else { None });
                leads_told = true;
                // One wake per batch: the project's lead; with no lead, the agent that made it.
                if Some(&id) == lead.as_ref().or(creator.as_ref()) {
                    host.wake_for_batch(&id, line);
                }
            }
        }
        if leads_told {
            store.save();
        }
    }

    /// manager.ts noteHolder: someone else's change, for the agent that held the issue's claim.
    fn note_holder(&self, store: &mut Store, issue: &Value, e: &Value, at: usize, who: &str, by_agent: &dyn Fn(&str) -> bool) {
        // A release names who held it; anything else concerns whoever held it just before.
        let holder_id = if s(e, "kind") == Some("release") { s(e, "from").map(String::from) } else { holder_before(events(issue), at) };
        let Some(holder_id) = holder_id else { return };
        let Some(holder) = store.agent(&holder_id) else { return };
        if js::is(holder, "role", "super") || by_agent(&holder_id) {
            return;
        }
        let Some(line) = holder_line(issue, e, who) else { return };
        if let Some(holder) = store.agent_mut(&holder_id) {
            push_last(holder, "heldNotes", json!(line), 20);
        }
        store.save();
    }

    /// manager.ts noteReviewer: the reviewer hears the same news (but claims and releases).
    fn note_reviewer(&self, store: &mut Store, issue: &Value, e: &Value, who: &str, by_agent: &dyn Fn(&str) -> bool) {
        let Some(reviewer_id) = issue.get("review").and_then(|r| s(r, "agentId")).filter(|r| !r.is_empty()).map(String::from) else { return };
        let Some(reviewer) = store.agent(&reviewer_id) else { return };
        if js::is(reviewer, "role", "super") || by_agent(&reviewer_id) {
            return;
        }
        if matches!(s(e, "kind"), Some("release" | "claim")) {
            return;
        }
        let Some(line) = holder_line(issue, e, who) else { return };
        if let Some(reviewer) = store.agent_mut(&reviewer_id) {
            push_last(reviewer, "heldNotes", json!(format!("(reviewing) {line}")), 20);
        }
        store.save();
    }
}

#[cfg(test)]
#[path = "issue_feed_tests.rs"]
mod tests;
