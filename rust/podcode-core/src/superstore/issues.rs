//! The issues and their claims (server/superAgent.ts, ACH-131, ACH-133, ACH-147, ACH-150, ACH-164):
//! ready lists, claims and reviews with leases, release, submit, progress, fail, cancel, reopen,
//! retry, a lead's batches, handoffs, adding, changing, moving, removing and restoring issues.
//!
//! Each operation reads, checks and writes under the store's lock, so of two claims on one issue
//! exactly one wins. Objects are built in TypeScript's key order, and fields set or removed as its
//! spreads and deletes do (js.rs), so the files stay byte for byte the same.

use super::issues_model::{self as model, is_open_issue, status_of, truthy, Issue};
use super::js::{self, js_num, remove, set, string};
use super::persist::{self, Stored};
use super::{find_issue, Inner, StoreError, SuperStore};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};

/// How long a claim in progress lasts without its agent working (ACH-131).
pub const CLAIM_LEASE_MS: f64 = 30.0 * 60_000.0;
/// A working agent's lease is rewritten at most this often.
pub const CLAIM_RENEW_EVERY_MS: f64 = 60_000.0;
pub const MAX_OPEN_ISSUES: usize = 50;
const RELATION_TYPES: [&str; 3] = ["blocks", "related", "duplicate_of"];

/// Who acts on an issue: an agent, the user, the SuperAgent, or PodCode itself.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Actor {
    Agent(String),
    User,
    Super,
    Podcode,
    /// A merge Git or GitHub reports (issueLinks.ts recordMerge, ACH-386).
    Git,
}

impl Actor {
    pub fn json(&self) -> Value {
        match self {
            Actor::Agent(id) => json!({ "kind": "agent", "id": id }),
            Actor::User => json!({ "kind": "user" }),
            Actor::Super => json!({ "kind": "super" }),
            Actor::Podcode => json!({ "kind": "podcode" }),
            Actor::Git => json!({ "kind": "git" }),
        }
    }
    fn name(&self) -> &'static str {
        if *self == Actor::User { "the user" } else { "the SuperAgent" }
    }
}

/// What claim_issue checks beyond the issue itself.
pub struct ClaimCheck<'a> {
    pub in_scope: &'a dyn Fn(&Issue) -> bool,
    pub name_of: &'a dyn Fn(&str) -> String,
    pub role: Option<&'a str>,
    pub reviews: bool,
}

/// Who asks for ready issues.
#[derive(Default)]
pub struct Who<'a> {
    pub agent_id: Option<&'a str>,
    pub role: Option<&'a str>,
    pub reviews: bool,
    pub review_taken: Option<&'a dyn Fn(&Issue) -> bool>,
}

/// One issue of a lead's batch.
#[derive(Clone, Debug, Default)]
pub struct BatchItem {
    pub reference: String,
    pub text: Value,
    pub title: Option<Value>,
    pub labels: Option<Value>,
    pub priority: Option<Value>,
    pub agent_id: Option<String>,
    pub needs: Vec<String>,
}

/// A new issue, as add_issue and the app give it.
#[derive(Clone, Debug, Default)]
pub struct NewIssue {
    pub text: Value,
    pub project_id: Option<String>,
    pub by_user: bool,
    pub title: Option<Value>,
    pub status: Option<Value>,
    pub priority: Option<Value>,
    pub due_date: Option<Value>,
    pub labels: Option<Value>,
    pub parent_id: Option<String>,
}

// ---- small readers ------------------------------------------------------------------------------

fn s<'a>(g: &'a Issue, k: &str) -> Option<&'a str> {
    string(g.get(k))
}

fn key(g: &Issue) -> String {
    g.get("key").map(js::js_string).unwrap_or_else(|| "undefined".into())
}

fn id(g: &Issue) -> Option<&str> {
    s(g, "id")
}

fn obj<'a>(g: &'a Issue, k: &str) -> Option<&'a Map<String, Value>> {
    g.get(k).and_then(Value::as_object)
}

/// `issue.claim?.agentId` (or the review's).
fn holder<'a>(g: &'a Issue, k: &str) -> Option<&'a str> {
    obj(g, k).and_then(|c| string(c.get("agentId")))
}

fn verdict(g: &Issue) -> bool {
    obj(g, "review").is_some_and(|r| truthy(r.get("verdict")))
}

fn commit_char(c: Option<char>) -> bool {
    c.is_some_and(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

/// staleMail.ts commitsIn (the core's state/texts.rs, here for the store): the commits a text names,
/// 7 to 40 hex characters with a digit and a letter, not part of a longer word, lower case, in order.
fn commits_in(text: &str) -> Vec<String> {
    let chars: Vec<char> = text.chars().collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        if (i > 0 && commit_char(Some(chars[i - 1]))) || !chars[i].is_ascii_hexdigit() {
            i += 1;
            continue;
        }
        let end = (i..chars.len()).find(|&j| !chars[j].is_ascii_hexdigit()).unwrap_or(chars.len());
        let run = &chars[i..end];
        if (7..=40).contains(&run.len()) && !commit_char(chars.get(end).copied()) && run.iter().any(char::is_ascii_digit) && run.iter().any(|c| c.is_ascii_alphabetic()) {
            out.push(run.iter().collect::<String>().to_lowercase());
            i = end;
        } else {
            i += 1;
        }
    }
    out
}

fn same_commit(a: &str, b: &str) -> bool {
    a.starts_with(b) || b.starts_with(a)
}

/// staleReview.ts submittedShas: every SHA the issue was submitted at (submit_issue's record), oldest first.
fn submitted_shas(g: &Issue) -> Vec<String> {
    let pattern = regex::Regex::new(r"Submitted \S+ at ([0-9a-f]{40})\.").expect("a fixed pattern");
    activity(g)
        .iter()
        .filter(|e| e.get("kind").and_then(Value::as_str) == Some("status") && e.get("to").and_then(Value::as_str) == Some("in_review") && e.get("by").and_then(|b| b.get("kind")).and_then(Value::as_str) == Some("agent"))
        .filter_map(|e| pattern.captures(e.get("text").and_then(Value::as_str).unwrap_or("")).map(|c| c[1].to_string()))
        .collect()
}

/// staleReview.ts staleFail (ACH-436): why a failed verdict is about an earlier submission than the
/// latest (its findings name an earlier submitted commit, not the latest), or None.
pub fn stale_fail(g: &Issue, findings: &str) -> Option<String> {
    let shas = submitted_shas(g);
    let latest = shas.last()?;
    let named = commits_in(findings);
    if named.iter().any(|c| same_commit(c, latest)) {
        return None;
    }
    let earlier = named.iter().find(|c| shas[..shas.len() - 1].iter().any(|s| same_commit(c, s)))?;
    Some(format!("{} was resubmitted at {latest} after the commit this review names ({earlier}). Review the new submission; this fail was not applied.", key(g)))
}

/// staleReview.ts sentBackNotice: a sent-back prompt's issue key and the findings it quoted
/// (claim_upkeep.rs sent_back writes it); None for any other text.
pub fn sent_back_notice(text: &str) -> Option<(String, String)> {
    let pattern = regex::Regex::new(r#"^PodCode \(ACH-131\): .+? reviewed ([A-Z][A-Z0-9]{1,5}-[0-9]{1,6}) ".*?" and it failed\. Their findings:\n((?s:.*))\n\nIt is in progress with you again\."#).expect("a fixed pattern");
    pattern.captures(text).map(|c| (c[1].to_string(), c[2].to_string()))
}

/// staleReview.ts words: whitespace runs as one space, trimmed, the first 200 UTF-16 units.
fn review_words(text: &str) -> String {
    let flat = text.split(js::is_space).filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" ");
    String::from_utf16_lossy(&flat.encode_utf16().take(200).collect::<Vec<_>>())
}

/// staleReview.ts sentBackStale (ACH-436): why a sent-back prompt for `agent_id` is out of date, or
/// None while it still holds: the issue is in progress with that developer, its latest review is the
/// failed one the prompt quotes, and it was not submitted again since.
pub fn sent_back_stale(g: &Issue, agent_id: &str, findings: &str) -> Option<String> {
    let status = g.get("status").and_then(Value::as_str).unwrap_or("");
    if status != "in_progress" {
        return Some(format!("{} is {} now", key(g), status.replacen('_', " ", 1)));
    }
    if g.get("claim").and_then(|c| c.get("agentId")).and_then(Value::as_str) != Some(agent_id) {
        return Some(format!("{} is not yours now", key(g)));
    }
    let verdict_pattern = regex::Regex::new(r"^Review (passed|failed)\b").expect("a fixed pattern");
    let (mut failed_at, mut submitted_at, mut verdict): (Option<usize>, Option<usize>, Option<String>) = (None, None, None);
    for (n, e) in activity(g).iter().enumerate() {
        let (kind, to, text) = (e.get("kind").and_then(Value::as_str), e.get("to").and_then(Value::as_str), e.get("text").and_then(Value::as_str));
        if kind == Some("comment") && verdict_pattern.is_match(text.unwrap_or("")) { verdict = Some(text.unwrap_or("").to_string()); }
        if kind == Some("status") && to == Some("in_progress") && text == Some("review failed") { failed_at = Some(n); }
        if kind == Some("status") && to == Some("in_review") { submitted_at = Some(n); }
    }
    if failed_at.is_none() || submitted_at > failed_at {
        return Some(format!("{} was submitted again since that review", key(g)));
    }
    let verdict = verdict.unwrap_or_default();
    let latest = regex::Regex::new(r"^Review failed(: |\.)?").expect("a fixed pattern").replace(&verdict, "").into_owned();
    if !verdict.starts_with("Review failed") || review_words(&latest) != review_words(findings) {
        return Some(format!("a later review of {} replaced it", key(g)));
    }
    None
}

/// manager.ts currentSentBack (ACH-436): a sent-back prompt about to run, checked against the issue
/// as it is now (`find` gives it by key; None when it is gone). Out of date, it is not sent: one line
/// says so and nothing else. Any other prompt, and one that still holds, goes as it is.
pub fn current_sent_back(text: &str, agent_id: &str, find: impl FnOnce(&str) -> Option<Issue>) -> String {
    let Some((issue_key, findings)) = sent_back_notice(text) else { return text.to_string() };
    let stale = match find(&issue_key) {
        Some(issue) => sent_back_stale(&issue, agent_id, &findings),
        None => Some(format!("{issue_key} is gone")),
    };
    match stale {
        Some(stale) => format!("PodCode (ACH-436): an earlier notice that {issue_key} failed review is out of date, so it was not delivered: {stale}. Nothing to do for it."),
        None => text.to_string(),
    }
}

fn activity(g: &Issue) -> Vec<Value> {
    g.get("activity").and_then(Value::as_array).cloned().unwrap_or_default()
}

fn relations(g: &Issue) -> Vec<Value> {
    g.get("relations").and_then(Value::as_array).cloned().unwrap_or_default()
}

fn labels(g: &Issue) -> Vec<Value> {
    g.get("labels").and_then(Value::as_array).cloned().unwrap_or_default()
}

fn rel_is(r: &Value, kind: &str, issue_id: Option<&str>) -> bool {
    r.get("type").and_then(Value::as_str) == Some(kind) && r.get("issueId").and_then(Value::as_str) == issue_id
}

/// An activity entry: `{ at, by, kind, ... }` in that order.
fn event(now: f64, by: &Value, kind: &str, rest: &[(&str, Value)]) -> Value {
    let mut e = Map::new();
    set(&mut e, "at", js_num(now));
    set(&mut e, "by", by.clone());
    set(&mut e, "kind", Value::from(kind));
    for (k, v) in rest {
        set(&mut e, k, v.clone());
    }
    Value::Object(e)
}

fn lease(agent_id: &str, now: f64) -> Value {
    json!({ "agentId": agent_id, "claimedAt": js_num(now), "leaseUntil": js_num(now + CLAIM_LEASE_MS) })
}

/// `{ ...claim, leaseUntil }`.
fn renewed_lease(claim: &Map<String, Value>, now: f64) -> Value {
    let mut c = claim.clone();
    set(&mut c, "leaseUntil", js_num(now + CLAIM_LEASE_MS));
    Value::Object(c)
}

fn with_events(g: &mut Issue, old: &Issue, events: Vec<Value>) {
    let mut list = activity(old);
    list.extend(events);
    set(g, "activity", Value::Array(list));
}

/// `String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 1000)`.
fn clip1000(text: Option<&str>) -> String {
    let flat = model::collapse_space(text.unwrap_or(""));
    model::slice_units(js::trim(&flat), 1000).to_string()
}

/// `status.replace('_', ' ')`.
fn spaced(status: &str) -> String {
    status.replacen('_', " ", 1)
}

fn priority_rank(g: &Issue) -> f64 {
    match s(g, "priority") {
        Some("urgent") => 0.0,
        Some("high") => 1.0,
        Some("normal") => 2.0,
        Some("low") => 3.0,
        Some("none") => 4.0,
        _ => f64::NAN,
    }
}

fn by_priority(a: &Issue, b: &Issue) -> std::cmp::Ordering {
    let d = priority_rank(a) - priority_rank(b);
    let d = if d != 0.0 && !d.is_nan() { d } else { js::to_number(a.get("order")) - js::to_number(b.get("order")) };
    js::cmp(d)
}

/// Which kind of agent an issue is for, by its labels: review, test, else dev.
pub fn issue_role(g: &Issue) -> &'static str {
    let l = labels(g);
    if l.iter().any(|x| x == "role:review") {
        "review"
    } else if l.iter().any(|x| x == "role:test") {
        "test"
    } else {
        "dev"
    }
}

/// Whether an agent in `role` may take a todo issue.
pub fn issue_role_fits(role: Option<&str>, g: &Issue) -> bool {
    match role {
        Some("dev") => issue_role(g) == "dev",
        Some("tester") => issue_role(g) == "test",
        Some("reviewer") => issue_role(g) == "review",
        _ => true,
    }
}

fn role_takers(role: &str) -> &'static str {
    match role {
        "review" => "reviewers",
        "test" => "testers",
        _ => "developers",
    }
}

/// The open issues that block `issue`.
pub fn open_blockers<'a>(issues: &'a [Issue], issue: &Issue) -> Vec<&'a Issue> {
    issues.iter().filter(|b| id(b) != id(issue) && is_open_issue(b) && relations(b).iter().any(|r| rel_is(r, "blocks", id(issue)))).collect()
}

/// Its sub-issues still open.
pub fn open_children<'a>(issues: &'a [Issue], issue: &Issue) -> Vec<&'a Issue> {
    issues.iter().filter(|g| g.get("parentId").is_some() && g.get("parentId") == issue.get("id") && is_open_issue(g)).collect()
}

fn awaits_review(g: &Issue) -> bool {
    status_of(g) == "in_review" && !truthy(g.get("review"))
}

/// Whether an agent ever held this issue as its implementer: no one reviews its own work.
pub fn built_by(g: &Issue, agent_id: &str) -> bool {
    if s(g, "agentId") == Some(agent_id) {
        return true;
    }
    activity(g).iter().any(|e| {
        let kind = e.get("kind").and_then(Value::as_str);
        let to = e.get("to").and_then(Value::as_str);
        let from = e.get("from").and_then(Value::as_str);
        (kind == Some("claim") && to == Some(agent_id) && e.get("text").and_then(Value::as_str) != Some("review")) || (kind == Some("assignee") && (to == Some(agent_id) || from == Some(agent_id)))
    })
}

fn held_before(g: &Issue, agent_id: &str, review: bool) -> bool {
    activity(g).iter().any(|e| e.get("kind").and_then(Value::as_str) == Some("claim") && e.get("to").and_then(Value::as_str) == Some(agent_id) && (e.get("text").and_then(Value::as_str) == Some("review")) == review)
}

fn claim_lost(g: &Issue, agent_id: &str, review: bool) -> StoreError {
    let release = activity(g).into_iter().rev().find(|e| e.get("kind").and_then(Value::as_str) == Some("release") && e.get("from").and_then(Value::as_str) == Some(agent_id));
    let why = release.and_then(|e| e.get("text").filter(|t| !t.is_null()).map(js::js_string)).unwrap_or_else(|| {
        if s(g, "agentId").is_some_and(|a| !a.is_empty() && a != agent_id) {
            "reassigned".into()
        } else if !is_open_issue(g) {
            status_of(g).to_string()
        } else {
            "released".into()
        }
    });
    StoreError::new(409, format!("claim_lost: {}{} is no longer yours ({why}). Stop work on it; list_ready_issues shows what you can take.", if review { "the review of " } else { "" }, key(g)))
}

fn require_claim(g: &Issue, agent_id: &str) -> Result<(), StoreError> {
    if holder(g, "claim") == Some(agent_id) {
        return Ok(());
    }
    if held_before(g, agent_id, false) {
        return Err(claim_lost(g, agent_id, false));
    }
    Err(StoreError::new(409, format!("You do not hold a claim on {}.", key(g))))
}

/// `issue` with its claim let go: in progress goes back to todo (or always, when `requeue`).
fn released(g: &Issue, why: &str, by: &Value, now: f64, requeue: bool) -> Issue {
    let owner = holder(g, "claim").unwrap_or("").to_string();
    let mut next = g.clone();
    set(&mut next, "updatedAt", js_num(now));
    remove(&mut next, "claim");
    if s(&next, "agentId") == Some(owner.as_str()) {
        remove(&mut next, "agentId");
        remove(&mut next, "delegationId");
    }
    let mut events = Vec::new();
    let status = status_of(g).to_string();
    if status == "in_progress" || (requeue && status != "todo") {
        set(&mut next, "status", Value::from("todo"));
        events.push(event(now, by, "status", &[("from", Value::from(status)), ("to", Value::from("todo"))]));
    }
    events.push(event(now, by, "release", &[("from", Value::from(owner)), ("text", Value::from(why))]));
    with_events(&mut next, g, events);
    next
}

/// `stored.issues.map(g => g.id === old.id ? next : g)`.
fn replaced(issues: &[Issue], issue_id: Option<&str>, next: &Issue) -> Vec<Issue> {
    issues.iter().map(|g| if id(g) == issue_id { next.clone() } else { g.clone() }).collect()
}

// ---- field parsers ------------------------------------------------------------------------------

fn issue_text(raw: Option<&Value>) -> Result<String, StoreError> {
    let text = model::issue_description(raw);
    if text.is_empty() {
        return Err(StoreError::new(400, "Say what the issue is."));
    }
    if js::length(&text) > model::ISSUE_TEXT_MAX {
        return Err(StoreError::new(400, format!("Keep an issue's description under {} characters.", model::ISSUE_TEXT_MAX)));
    }
    Ok(text)
}

fn string_of(raw: Option<&Value>) -> String {
    match raw {
        None | Some(Value::Null) => String::new(),
        Some(v) => js::js_string(v),
    }
}

fn title_text(raw: Option<&Value>) -> Result<String, StoreError> {
    let title = js::trim(&model::collapse_space(&string_of(raw))).to_string();
    if title.is_empty() {
        return Err(StoreError::new(400, "Give the issue a title."));
    }
    if js::length(&title) > model::ISSUE_TITLE_MAX {
        return Err(StoreError::new(400, format!("Keep a title under {} characters.", model::ISSUE_TITLE_MAX)));
    }
    Ok(title)
}

fn priority_from(raw: Option<&Value>) -> Result<String, StoreError> {
    match raw.and_then(Value::as_str) {
        Some(p) if model::ISSUE_PRIORITIES.contains(&p) => Ok(p.to_string()),
        _ => Err(StoreError::new(400, format!("An issue's priority is one of: {}.", model::ISSUE_PRIORITIES.join(", ")))),
    }
}

/// A calendar day, "2026-11-20", that exists (as Date.UTC and toISOString read it).
fn due_date_from(raw: Option<&Value>) -> Result<String, StoreError> {
    let day = js::trim(&string_of(raw)).to_string();
    let bad = || StoreError::new(400, "A due date is a day like 2026-11-20.");
    let parts: Vec<&str> = day.split('-').collect();
    if parts.len() != 3 || parts[0].len() != 4 || parts[1].len() != 2 || parts[2].len() != 2 || !parts.iter().all(|p| p.bytes().all(|b| b.is_ascii_digit())) {
        return Err(bad());
    }
    let (y, m, d): (u32, u32, u32) = (parts[0].parse().map_err(|_| bad())?, parts[1].parse().map_err(|_| bad())?, parts[2].parse().map_err(|_| bad())?);
    // Date.UTC reads years 0 to 99 as 1900 to 1999, so those never print back the same.
    let leap = (y % 4 == 0 && y % 100 != 0) || y % 400 == 0;
    let days = [31, if leap { 29 } else { 28 }, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    if y < 100 || !(1..=12).contains(&m) || d < 1 || d > days[(m - 1) as usize] {
        return Err(bad());
    }
    Ok(day)
}

fn labels_from(raw: Option<&Value>) -> Result<Vec<String>, StoreError> {
    let Some(list) = raw.and_then(Value::as_array) else { return Err(StoreError::new(400, "Labels are a list of words.")) };
    let mut out: Vec<String> = Vec::new();
    for l in list {
        let label = js::trim(&string_of(Some(l))).to_lowercase();
        if !label.is_empty() && !out.contains(&label) {
            out.push(label);
        }
    }
    if out.len() > 10 || out.iter().any(|l| js::length(l) > 30) {
        return Err(StoreError::new(400, "Up to 10 labels, each under 30 characters."));
    }
    Ok(out)
}

fn parent_from(issues: &[Issue], issue_id: &str, raw: &Value) -> Result<String, StoreError> {
    let parent = js::js_string(raw);
    let mut by_id: HashMap<&str, &Issue> = HashMap::new();
    for g in issues {
        if let Some(i) = id(g) {
            by_id.insert(i, g);
        }
    }
    if !by_id.contains_key(parent.as_str()) {
        return Err(StoreError::new(400, "No issue with that parent id."));
    }
    let mut at: Option<String> = Some(parent.clone());
    let mut steps = 0;
    while let Some(here) = at.filter(|a| !a.is_empty()) {
        if steps > issues.len() {
            break;
        }
        if here == issue_id {
            return Err(StoreError::new(400, "An issue cannot be under itself or one of its own sub-issues."));
        }
        at = by_id.get(here.as_str()).and_then(|g| g.get("parentId")).map(js::js_string);
        steps += 1;
    }
    Ok(parent)
}

fn relations_from(issues: &[Issue], issue_id: &str, raw: Option<&Value>, kept: &[Value]) -> Result<Vec<Value>, StoreError> {
    let Some(list) = raw.and_then(Value::as_array) else { return Err(StoreError::new(400, "Relations are a list of { type, issueId }.")) };
    let ids: HashSet<&str> = issues.iter().filter_map(id).collect();
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for r in list {
        let kind = r.get("type").and_then(Value::as_str).filter(|t| RELATION_TYPES.contains(t));
        let target = string_of(r.get("issueId"));
        let Some(kind) = kind else { return Err(StoreError::new(400, format!("A relation's type is one of: {}.", RELATION_TYPES.join(", ")))) };
        if target == issue_id {
            return Err(StoreError::new(400, "An issue cannot relate to itself."));
        }
        let had = kept.iter().any(|k| rel_is(k, kind, Some(target.as_str())));
        if !ids.contains(target.as_str()) && !had {
            return Err(StoreError::new(400, "No issue with that id to relate to."));
        }
        if seen.insert(format!("{kind}:{target}")) {
            out.push(json!({ "type": kind, "issueId": target }));
        }
    }
    if out.len() > 50 {
        return Err(StoreError::new(400, "Up to 50 relations."));
    }
    Ok(out)
}

/// `/^(mach_[0-9a-f]{8})--(.+)$/s`: an agent on a paired machine.
fn is_remote_id(agent_id: &str) -> bool {
    agent_id.strip_prefix("mach_").and_then(|rest| rest.get(..8).filter(|h| h.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))).map(|_| &rest[8..])).and_then(|rest| rest.strip_prefix("--")).is_some_and(|rest| !rest.is_empty())
}

/// `Math.round(x)`: halves toward +Infinity.
fn js_round(x: f64) -> f64 {
    (x + 0.5).floor()
}

/// A changed issue, as update_issue and the app send it (absent fields are left as they are).
#[derive(Clone, Debug, Default)]
pub struct Patch {
    pub text: Option<Value>,
    pub title: Option<Value>,
    pub project_id: Option<Value>,
    pub agent_id: Option<Value>,
    pub delegation_id: Option<Value>,
    pub notes: Option<Value>,
    pub status: Option<Value>,
    pub priority: Option<Value>,
    pub due_date: Option<Value>,
    pub labels: Option<Value>,
    pub branch: Option<Value>,
    pub activity_text: Option<Value>,
    pub activity_ref: Option<Value>,
    pub for_user: Option<bool>,
    pub parent_id: Option<Value>,
    pub relations: Option<Value>,
    pub comment: Option<Value>,
}

impl Patch {
    /// A patch from its JSON fields, as TypeScript reads them (absent is undefined; null is null).
    pub fn from_json(raw: &Map<String, Value>) -> Patch {
        let f = |k: &str| raw.get(k).cloned();
        Patch {
            text: f("text"),
            title: f("title"),
            project_id: f("projectId"),
            agent_id: f("agentId"),
            delegation_id: f("delegationId"),
            notes: f("notes"),
            status: f("status"),
            priority: f("priority"),
            due_date: f("dueDate"),
            labels: f("labels"),
            branch: f("branch"),
            activity_text: f("activityText"),
            activity_ref: f("activityRef"),
            for_user: raw.get("forUser").and_then(Value::as_bool),
            parent_id: f("parentId"),
            relations: f("relations"),
            comment: f("comment"),
        }
    }
}

fn status_error() -> StoreError {
    StoreError::new(400, format!("An issue's status is one of: {}.", model::ISSUE_STATUSES.join(", ")))
}

impl SuperStore {
    fn put(&self, inner: &mut Inner, stored: &Stored, issues: Vec<Issue>) -> Result<(), StoreError> {
        self.write_issues(inner, stored, issues, &stored.issue_keys)
    }

    /// What `who` may take now, in scope and with all of `labels`: reviews waiting for a reviewer
    /// (when `who.reviews`), then the ready todo issues its role fits, each group by priority.
    pub fn ready_issues(&self, in_scope: &dyn Fn(&Issue) -> bool, labels_wanted: &[String], who: &Who) -> Result<Value, StoreError> {
        let stored = self.stored()?;
        let issues = &stored.issues;
        let want: Vec<String> = labels_wanted.iter().map(|l| l.to_lowercase()).collect();
        let wanted = |i: &Issue| in_scope(i) && want.iter().all(|l| labels(i).iter().any(|x| x == l.as_str()));
        let mut reviews: Vec<&Issue> = if who.reviews {
            issues
                .iter()
                .filter(|i| awaits_review(i) && holder(i, "claim") != who.agent_id && !who.agent_id.is_some_and(|a| !a.is_empty() && built_by(i, a)) && !who.review_taken.is_some_and(|f| f(i)) && wanted(i))
                .collect()
        } else {
            Vec::new()
        };
        reviews.sort_by(|a, b| by_priority(a, b));
        let free: Vec<&Issue> = issues
            .iter()
            .filter(|i| status_of(i) == "todo" && !truthy(i.get("claim")) && !truthy(i.get("agentId")) && !truthy(i.get("forUser")) && issue_role_fits(who.role, i) && wanted(i) && open_children(issues, i).is_empty())
            .collect();
        let mut ready: Vec<&Issue> = free.iter().copied().filter(|i| open_blockers(issues, i).is_empty()).collect();
        ready.sort_by(|a, b| by_priority(a, b));
        let blocked = free.len() - ready.len();
        let list: Vec<Value> = reviews.into_iter().chain(ready).map(|g| Value::Object(g.clone())).collect();
        Ok(json!({ "ready": list, "blocked": blocked }))
    }

    /// An agent claims an issue, or the review of one in review. Returns `{ issue, renewed, review? }`.
    pub fn claim_issue(&self, reference: &str, agent_id: &str, check: &ClaimCheck, now: f64) -> Result<Value, StoreError> {
        let mut inner = self.lock();
        let stored = self.read(&mut inner)?;
        let old = find_issue(&stored.issues, reference)?.clone();
        let old_key = key(&old);
        let by = Actor::Agent(agent_id.into()).json();
        if !(check.in_scope)(&old) {
            let project = truthy(old.get("projectId"));
            return Err(StoreError::new(403, if project { format!("{old_key} is about a project you do not work on.") } else { format!("{old_key} is in no project, so only an all-projects agent can claim it.") }));
        }
        let done = |inner: &mut Inner, next: Issue, renewed: bool, review: bool| -> Result<Value, StoreError> {
            self.put(inner, &stored, replaced(&stored.issues, id(&old), &next))?;
            let mut out = Map::new();
            set(&mut out, "issue", Value::Object(next));
            set(&mut out, "renewed", Value::Bool(renewed));
            if review {
                set(&mut out, "review", Value::Bool(true));
            }
            Ok(Value::Object(out))
        };
        if status_of(&old) == "in_review" && holder(&old, "claim") != Some(agent_id) {
            if !check.reviews {
                return Err(StoreError::new(409, format!("{old_key} is in review: a reviewer the user made claims its review.")));
            }
            let review = obj(&old, "review").cloned();
            let reviewer = review.as_ref().and_then(|r| string(r.get("agentId")).map(str::to_string));
            if reviewer.as_deref() == Some(agent_id) && !verdict(&old) {
                let mut next = old.clone();
                set(&mut next, "review", renewed_lease(review.as_ref().unwrap(), now));
                return done(&mut inner, next, true, true);
            }
            if verdict(&old) && reviewer.as_deref() == Some(agent_id) {
                let mut next = old.clone();
                set(&mut next, "review", lease(agent_id, now));
                set(&mut next, "updatedAt", js_num(now));
                with_events(&mut next, &old, vec![
                    event(now, &by, "claim", &[("to", Value::from(agent_id)), ("text", Value::from("review"))]),
                    event(now, &by, "comment", &[("text", Value::from("Reviewing again (delta review): the earlier pass waits for a new verdict."))]),
                ]);
                return done(&mut inner, next, false, true);
            }
            let reviewer_name = || (check.name_of)(reviewer.as_deref().unwrap_or("undefined"));
            if verdict(&old) {
                return Err(StoreError::new(409, format!("{old_key} passed review by {}; it waits to be merged. If its branch moved since, its reviewer claims it again for a delta review.", reviewer_name())));
            }
            if truthy(old.get("review")) {
                return Err(StoreError::new(409, format!("{old_key}'s review is claimed by {}.", reviewer_name())));
            }
            if built_by(&old, agent_id) {
                return Err(StoreError::new(409, format!("{old_key} was yours to build; another reviewer reviews it.")));
            }
            let mut next = old.clone();
            set(&mut next, "review", lease(agent_id, now));
            set(&mut next, "updatedAt", js_num(now));
            with_events(&mut next, &old, vec![event(now, &by, "claim", &[("to", Value::from(agent_id)), ("text", Value::from("review"))])]);
            return done(&mut inner, next, false, true);
        }
        if holder(&old, "claim") == Some(agent_id) {
            let mut next = old.clone();
            set(&mut next, "claim", renewed_lease(obj(&old, "claim").unwrap(), now));
            return done(&mut inner, next, true, false);
        }
        if truthy(old.get("claim")) {
            return Err(StoreError::new(409, format!("{old_key} is claimed by {}.", (check.name_of)(holder(&old, "claim").unwrap_or("undefined")))));
        }
        let status = status_of(&old).to_string();
        if !is_open_issue(&old) {
            return Err(StoreError::new(409, format!("{old_key} is {status}.")));
        }
        if truthy(old.get("forUser")) {
            return Err(StoreError::new(409, format!("{old_key} is assigned to the user.")));
        }
        let mine = s(&old, "agentId") == Some(agent_id);
        if truthy(old.get("agentId")) && !mine {
            return Err(StoreError::new(409, format!("{old_key} is assigned to {}.", (check.name_of)(&js::js_string(old.get("agentId").unwrap())))));
        }
        if !(status == "todo" || (mine && status == "in_progress")) {
            return Err(StoreError::new(409, format!("{old_key} is {}; only a todo issue can be claimed.", spaced(&status))));
        }
        if !mine && !issue_role_fits(check.role, &old) {
            let role = issue_role(&old);
            return Err(StoreError::new(409, format!("{old_key} is a {role} issue (its role:{role} label); it is for {}.", role_takers(role))));
        }
        let blockers = open_blockers(&stored.issues, &old);
        if !blockers.is_empty() {
            return Err(StoreError::new(409, format!("{old_key} is blocked by {}.", blockers.iter().map(|b| key(b)).collect::<Vec<_>>().join(", "))));
        }
        let parts = open_children(&stored.issues, &old);
        if !parts.is_empty() {
            return Err(StoreError::new(409, format!("{old_key} is split into {}: claim one of those instead.", parts.iter().map(|p| key(p)).collect::<Vec<_>>().join(", "))));
        }
        let mut events = Vec::new();
        if status != "in_progress" {
            events.push(event(now, &by, "status", &[("from", Value::from(status.clone())), ("to", Value::from("in_progress"))]));
        }
        events.push(event(now, &by, "claim", &[("to", Value::from(agent_id))]));
        let mut next = old.clone();
        set(&mut next, "status", Value::from("in_progress"));
        set(&mut next, "agentId", Value::from(agent_id));
        set(&mut next, "claim", lease(agent_id, now));
        set(&mut next, "updatedAt", js_num(now));
        with_events(&mut next, &old, events);
        done(&mut inner, next, false, false)
    }

    /// Lets a claim go (release_issue and the Board's Release), or a review under way.
    pub fn release_issue(&self, reference: &str, by: &Actor, note: Option<&str>, now: f64) -> Result<Issue, StoreError> {
        let mut inner = self.lock();
        let stored = self.read(&mut inner)?;
        let old = find_issue(&stored.issues, reference)?.clone();
        let by_json = by.json();
        let next = if let Actor::Agent(agent) = by {
            let my_review = status_of(&old) == "in_review" && holder(&old, "review") == Some(agent.as_str()) && !verdict(&old);
            if my_review {
                let mut next = old.clone();
                set(&mut next, "updatedAt", js_num(now));
                let clipped = clip1000(note);
                with_events(&mut next, &old, vec![event(now, &by_json, "release", &[("from", Value::from(agent.as_str())), ("text", Value::from(format!("review {}", if clipped.is_empty() { "released".to_string() } else { clipped })))])]);
                remove(&mut next, "review");
                next
            } else {
                require_claim(&old, agent)?;
                let clipped = clip1000(note);
                released(&old, if clipped.is_empty() { "released" } else { &clipped }, &by_json, now, true)
            }
        } else {
            let reviewing = (status_of(&old) == "in_review" && truthy(old.get("review")) && !verdict(&old)).then(|| holder(&old, "review").unwrap_or("").to_string());
            if !truthy(old.get("claim")) && reviewing.is_none() {
                return Err(StoreError::new(409, format!("{} has no claim or review under way to release.", key(&old))));
            }
            let clipped = clip1000(note);
            let why = if clipped.is_empty() { format!("released by {}", by.name()) } else { clipped };
            let mut next = if truthy(old.get("claim")) {
                released(&old, &why, &by_json, now, false)
            } else {
                let mut n = old.clone();
                set(&mut n, "updatedAt", js_num(now));
                n
            };
            if let Some(reviewer) = reviewing {
                let mut list = activity(&next);
                list.push(event(now, &by_json, "release", &[("from", Value::from(reviewer)), ("text", Value::from(format!("review {why}")))]));
                set(&mut next, "activity", Value::Array(list));
                remove(&mut next, "review");
            }
            next
        };
        self.put(&mut inner, &stored, replaced(&stored.issues, id(&old), &next))?;
        Ok(next)
    }

    /// Retries a failed issue: the user's or the SuperAgent's alone.
    pub fn retry_issue(&self, reference: &str, by: &Actor, now: f64) -> Result<Issue, StoreError> {
        if matches!(by, Actor::Agent(_)) {
            return Err(StoreError::new(403, "Only the user or the SuperAgent retries an issue."));
        }
        let mut inner = self.lock();
        let old = find_issue(&self.read(&mut inner)?.issues, reference)?.clone();
        if !truthy(old.get("failed")) {
            return Err(StoreError::new(409, format!("{} has not failed, so there is nothing to retry. A stalled claim is freed with release.", key(&old))));
        }
        let patch = Patch { status: Some(Value::from("todo")), ..Patch::default() };
        self.update_issue_in(&mut inner, id(&old).unwrap_or(""), &patch, now, by)
    }

    /// The owner hands its work to review: in_review, the claim kept.
    pub fn submit_issue(&self, reference: &str, agent_id: &str, note: Option<&str>, now: f64) -> Result<Issue, StoreError> {
        let mut inner = self.lock();
        let stored = self.read(&mut inner)?;
        let old = find_issue(&stored.issues, reference)?.clone();
        require_claim(&old, agent_id)?;
        let by = Actor::Agent(agent_id.into()).json();
        let text = clip1000(note);
        let status = status_of(&old).to_string();
        if status == "in_review" && verdict(&old) {
            if text.is_empty() {
                return Err(StoreError::new(400, format!("Say what changed since {} passed review (the new commit), so the reviewer knows what to check.", key(&old))));
            }
            let mut next = old.clone();
            set(&mut next, "updatedAt", js_num(now));
            with_events(&mut next, &old, vec![event(now, &by, "status", &[("from", Value::from("in_review")), ("to", Value::from("in_review")), ("text", Value::from(format!("resubmitted after a passed review: {text}")))])]);
            remove(&mut next, "review");
            self.put(&mut inner, &stored, replaced(&stored.issues, id(&old), &next))?;
            return Ok(next);
        }
        if status != "in_progress" {
            return Err(StoreError::new(409, format!("{} is {}; only an issue in progress can be submitted.", key(&old), spaced(&status))));
        }
        let mut rest = vec![("from", Value::from(status)), ("to", Value::from("in_review"))];
        if !text.is_empty() {
            rest.push(("text", Value::from(text)));
        }
        let mut next = old.clone();
        set(&mut next, "status", Value::from("in_review"));
        set(&mut next, "updatedAt", js_num(now));
        with_events(&mut next, &old, vec![event(now, &by, "status", &rest)]);
        self.put(&mut inner, &stored, replaced(&stored.issues, id(&old), &next))?;
        Ok(next)
    }

    /// The owner's progress note: kept in the activity, and it renews the lease.
    pub fn post_progress(&self, reference: &str, agent_id: &str, note: &str, now: f64) -> Result<Issue, StoreError> {
        let mut inner = self.lock();
        let stored = self.read(&mut inner)?;
        let old = find_issue(&stored.issues, reference)?.clone();
        let reviewing = status_of(&old) == "in_review" && holder(&old, "review") == Some(agent_id) && !verdict(&old);
        if !reviewing {
            require_claim(&old, agent_id)?;
        }
        let text = model::slice_units(&model::issue_description(Some(&Value::from(note))), model::ISSUE_TEXT_MAX).to_string();
        if text.is_empty() {
            return Err(StoreError::new(400, "A progress note needs some text."));
        }
        let by = Actor::Agent(agent_id.into()).json();
        let mut next = old.clone();
        set(&mut next, "updatedAt", js_num(now));
        let reference = format!("progress:{}:{}", js::number_string(now), activity(&old).len());
        with_events(&mut next, &old, vec![event(now, &by, "comment", &[("text", Value::from(text)), ("ref", Value::from(reference))])]);
        if reviewing {
            set(&mut next, "review", renewed_lease(obj(&old, "review").unwrap(), now));
        } else {
            set(&mut next, "claim", renewed_lease(obj(&old, "claim").unwrap(), now));
        }
        self.put(&mut inner, &stored, replaced(&stored.issues, id(&old), &next))?;
        Ok(next)
    }

    /// The owner fails it: needs_you with `failed` set, the claim and assignee freed.
    pub fn fail_issue(&self, reference: &str, agent_id: &str, reason: &str, now: f64) -> Result<Issue, StoreError> {
        let mut inner = self.lock();
        let stored = self.read(&mut inner)?;
        let old = find_issue(&stored.issues, reference)?.clone();
        require_claim(&old, agent_id)?;
        let why = clip1000(Some(reason));
        if why.is_empty() {
            return Err(StoreError::new(400, "Say why it failed."));
        }
        let by = Actor::Agent(agent_id.into()).json();
        let mut next = old.clone();
        set(&mut next, "status", Value::from("needs_you"));
        set(&mut next, "failed", json!({ "at": js_num(now), "agentId": agent_id, "reason": why }));
        set(&mut next, "updatedAt", js_num(now));
        for k in ["claim", "review", "agentId", "delegationId"] {
            remove(&mut next, k);
        }
        with_events(&mut next, &old, vec![
            event(now, &by, "status", &[("from", Value::from(status_of(&old))), ("to", Value::from("needs_you")), ("text", Value::from(format!("failed: {why}")))]),
            event(now, &by, "release", &[("from", Value::from(agent_id)), ("text", Value::from("failed"))]),
        ]);
        self.put(&mut inner, &stored, replaced(&stored.issues, id(&old), &next))?;
        Ok(next)
    }

    /// Cancels it: canceled, any claim freed, why in its activity.
    pub fn cancel_issue(&self, reference: &str, by: &Actor, reason: Option<&str>, now: f64, duplicate_of: Option<&str>) -> Result<Issue, StoreError> {
        let mut inner = self.lock();
        let stored = self.read(&mut inner)?;
        let old = find_issue(&stored.issues, reference)?.clone();
        let original = match duplicate_of.filter(|d| !d.is_empty()) {
            Some(d) => Some(find_issue(&stored.issues, d)?.clone()),
            None => None,
        };
        if original.as_ref().is_some_and(|o| id(o) == id(&old)) {
            return Err(StoreError::new(400, format!("{} cannot be a duplicate of itself.", key(&old))));
        }
        match by {
            Actor::Agent(agent) => require_claim(&old, agent)?,
            _ if !is_open_issue(&old) => return Err(StoreError::new(409, format!("{} is {} already.", key(&old), status_of(&old)))),
            _ => {}
        }
        let clipped = clip1000(reason);
        let why = if !clipped.is_empty() { clipped } else if matches!(by, Actor::Agent(_)) { String::new() } else { format!("canceled by {}", by.name()) };
        if why.is_empty() {
            return Err(StoreError::new(400, "Say why it is canceled."));
        }
        let by_json = by.json();
        if let Some(owner) = obj(&old, "claim").map(|c| c.get("agentId").cloned().unwrap_or(Value::Null)) {
            let mut freed = old.clone();
            set(&mut freed, "updatedAt", js_num(now));
            with_events(&mut freed, &old, vec![event(now, &by_json, "release", &[("from", owner.clone()), ("text", Value::from("canceled"))])]);
            remove(&mut freed, "claim");
            remove(&mut freed, "review");
            if freed.get("agentId") == Some(&owner) {
                remove(&mut freed, "agentId");
                remove(&mut freed, "delegationId");
            }
            self.put(&mut inner, &stored, replaced(&stored.issues, id(&old), &freed))?;
        }
        let relations = original.as_ref().filter(|o| !relations(&old).iter().any(|r| rel_is(r, "duplicate_of", id(o)))).map(|o| {
            let mut list = relations(&old);
            list.push(json!({ "type": "duplicate_of", "issueId": id(o) }));
            Value::Array(list)
        });
        let patch = Patch { status: Some(Value::from("canceled")), activity_text: Some(Value::from(why)), relations, ..Patch::default() };
        self.update_issue_in(&mut inner, id(&old).unwrap_or(""), &patch, now, by)
    }

    /// The agent that canceled it puts it back to todo.
    pub fn reopen_issue(&self, reference: &str, agent_id: &str, note: Option<&str>, now: f64) -> Result<Issue, StoreError> {
        let mut inner = self.lock();
        let old = find_issue(&self.read(&mut inner)?.issues, reference)?.clone();
        if truthy(old.get("failed")) {
            return Err(StoreError::new(409, format!("{} failed; the user or the SuperAgent retries it (back to todo). An agent does not reopen its own failure.", key(&old))));
        }
        let closed_by = activity(&old).into_iter().rev().find(|e| e.get("kind").and_then(Value::as_str) == Some("status") && e.get("to").and_then(Value::as_str) == Some("canceled"));
        let mine = status_of(&old) == "canceled" && closed_by.is_some_and(|e| e.get("by").and_then(|b| b.get("kind")).and_then(Value::as_str) == Some("agent") && e.get("by").and_then(|b| b.get("id")).and_then(Value::as_str) == Some(agent_id));
        if !mine {
            return Err(StoreError::new(409, format!("Only the agent that canceled {} reopens it.", key(&old))));
        }
        let clipped = clip1000(note);
        let patch = Patch { status: Some(Value::from("todo")), activity_text: Some(Value::from(if clipped.is_empty() { "reopened".to_string() } else { clipped })), ..Patch::default() };
        self.update_issue_in(&mut inner, id(&old).unwrap_or(""), &patch, now, &Actor::Agent(agent_id.into()))
    }

    /// A lead's batch: 1 to 25 issues made at once, with `needs` between them. All or nothing.
    pub fn add_issue_batch(&self, project_id: Option<&str>, lead_id: &str, in_scope: &dyn Fn(&Issue) -> bool, items: &[BatchItem], parent_id: Option<&str>, now: f64) -> Result<Vec<Issue>, StoreError> {
        let mut inner = self.lock();
        let stored = self.read(&mut inner)?;
        if items.is_empty() || items.len() > 25 {
            return Err(StoreError::new(400, "A batch has 1 to 25 issues."));
        }
        let open: Vec<&Issue> = stored.issues.iter().filter(|g| is_open_issue(g)).collect();
        if open.len() + items.len() > MAX_OPEN_ISSUES {
            return Err(StoreError::new(409, format!("{MAX_OPEN_ISSUES} issues may be open; this batch would make {}.", open.len() + items.len())));
        }
        let mut refs: HashMap<String, usize> = HashMap::new();
        for (n, item) in items.iter().enumerate() {
            let r = js::trim(&item.reference).to_lowercase();
            if refs.contains_key(&r) {
                return Err(StoreError::new(400, format!("Two issues in the batch are both \"{}\".", item.reference)));
            }
            refs.insert(r, n);
        }
        let mut texts: HashSet<String> = open.iter().filter_map(|g| s(g, "text").map(str::to_string)).collect();
        let mut made: Vec<Issue> = Vec::new();
        let mut counters = stored.issue_keys.clone();
        let keys: Vec<String> = stored.issues.iter().map(key).collect();
        let parent_id = parent_id.filter(|p| !p.is_empty());
        let mut batch = Map::new();
        set(&mut batch, "id", Value::from(self.env.uuid().chars().take(8).collect::<String>()));
        set(&mut batch, "leadId", Value::from(lead_id));
        if let Some(p) = parent_id {
            set(&mut batch, "parentId", Value::from(p));
        }
        let lead = Actor::Agent(lead_id.into()).json();
        for item in items {
            let text = issue_text(Some(&item.text))?;
            if texts.contains(&text) {
                let clipped = clip1000(Some(&text));
                return Err(StoreError::new(409, format!("\"{}\" is already in the backlog.", model::slice_units(&clipped, 80))));
            }
            texts.insert(text.clone());
            let in_use: Vec<String> = keys.iter().cloned().chain(made.iter().map(key)).collect();
            let (k, next) = persist::next_issue_key(&self.code(project_id.map(Value::from).as_ref()), &counters, &in_use);
            counters = next;
            let new_id: String = self.env.uuid().chars().take(8).collect();
            let title = match &item.title {
                Some(t) => title_text(Some(t))?,
                None => model::issue_title(&text),
            };
            let priority = match &item.priority {
                Some(p) => priority_from(Some(p))?,
                None => "none".into(),
            };
            let label_list = match &item.labels {
                Some(l) => labels_from(Some(l))?,
                None => Vec::new(),
            };
            let mut g = Map::new();
            set(&mut g, "id", Value::from(new_id));
            set(&mut g, "key", Value::from(k));
            set(&mut g, "title", Value::from(title));
            set(&mut g, "text", Value::from(text));
            set(&mut g, "projectId", project_id.map_or(Value::Null, Value::from));
            set(&mut g, "status", Value::from("todo"));
            set(&mut g, "priority", Value::from(priority));
            set(&mut g, "labels", json!(label_list));
            set(&mut g, "relations", json!([]));
            if let Some(a) = item.agent_id.as_deref().filter(|a| !a.is_empty()) {
                set(&mut g, "agentId", Value::from(a));
            }
            if let Some(p) = parent_id {
                set(&mut g, "parentId", Value::from(p));
            }
            set(&mut g, "order", Value::from(open.len() + made.len()));
            set(&mut g, "createdAt", js_num(now));
            set(&mut g, "updatedAt", js_num(now));
            set(&mut g, "by", Value::from("super"));
            set(&mut g, "batch", Value::Object(batch.clone()));
            let mut acts = vec![event(now, &lead, "created", &[])];
            if let Some(a) = item.agent_id.as_deref().filter(|a| !a.is_empty()) {
                acts.push(event(now, &lead, "assignee", &[("to", Value::from(a))]));
            }
            set(&mut g, "activity", Value::Array(acts));
            made.push(g);
        }
        // needs: the needed issue blocks this one.
        let mut existing: HashMap<String, Issue> = HashMap::new();
        for g in &stored.issues {
            if let Some(i) = id(g) {
                existing.insert(i.to_string(), g.clone());
            }
        }
        let in_batch = |r: &str| refs.get(&js::trim(r).to_lowercase()).copied();
        let mut edges: Vec<(String, Vec<String>)> = Vec::new();
        for (n, item) in items.iter().enumerate() {
            for need in &item.needs {
                let made_id = id(&made[n]).unwrap_or("").to_string();
                let batch_index = in_batch(need);
                let blocker: Issue = match batch_index {
                    Some(b) => made[b].clone(),
                    None => find_issue(&stored.issues, need).map_err(|_| StoreError::new(400, format!("\"{need}\" is neither in this batch nor an issue (give a ref from the batch, or an issue key).")))?.clone(),
                };
                if batch_index.is_none() && !in_scope(&blocker) {
                    return Err(StoreError::new(403, format!("{} is in a project you do not work on, so the batch cannot need it.", key(&blocker))));
                }
                let blocker_id = id(&blocker).unwrap_or("").to_string();
                if blocker_id == made_id {
                    return Err(StoreError::new(400, format!("\"{}\" cannot need itself.", item.reference)));
                }
                let add_blocks = |target: &mut Issue| {
                    let mut list = relations(target);
                    if !list.iter().any(|r| rel_is(r, "blocks", Some(made_id.as_str()))) {
                        list.push(json!({ "type": "blocks", "issueId": made_id }));
                        set(target, "relations", Value::Array(list));
                    }
                };
                if let Some(target) = existing.get_mut(&blocker_id) {
                    add_blocks(target);
                    let mut changed = target.clone();
                    set(&mut changed, "updatedAt", js_num(now));
                    let mut acts = activity(target);
                    acts.push(event(now, &lead, "relation", &[("to", Value::from(format!("blocks:{made_id}")))]));
                    set(&mut changed, "activity", Value::Array(acts));
                    *target = changed;
                } else if let Some(b) = batch_index {
                    add_blocks(&mut made[b]);
                }
                match edges.iter_mut().find(|(k, _)| *k == blocker_id) {
                    Some((_, list)) => list.push(made_id.clone()),
                    None => edges.push((blocker_id, vec![made_id.clone()])),
                }
            }
        }
        // No loops among the batch's own needs.
        fn visit(at: &str, edges: &[(String, Vec<String>)], seen: &mut HashSet<String>, on_path: &mut HashSet<String>) -> Result<(), StoreError> {
            if on_path.contains(at) {
                return Err(StoreError::new(400, "The batch's needs go round in a circle."));
            }
            if seen.contains(at) {
                return Ok(());
            }
            seen.insert(at.to_string());
            on_path.insert(at.to_string());
            if let Some((_, next)) = edges.iter().find(|(k, _)| k == at) {
                for n in next {
                    visit(n, edges, seen, on_path)?;
                }
            }
            on_path.remove(at);
            Ok(())
        }
        let (mut seen, mut on_path) = (HashSet::new(), HashSet::new());
        for g in &made {
            visit(id(g).unwrap_or(""), &edges, &mut seen, &mut on_path)?;
        }
        if made.iter().any(|g| relations(g).len() > 50) {
            return Err(StoreError::new(400, "Up to 50 relations."));
        }
        if let Some(p) = parent_id {
            if !stored.issues.iter().any(|g| id(g) == Some(p)) {
                return Err(StoreError::new(404, "No parent issue with that id."));
            }
        }
        let ids: HashSet<String> = made.iter().filter_map(|g| id(g).map(str::to_string)).collect();
        let mut issues: Vec<Issue> = stored.issues.iter().map(|g| id(g).and_then(|i| existing.get(i)).cloned().unwrap_or_else(|| g.clone())).collect();
        issues.extend(made);
        self.write_issues(&mut inner, &stored, issues, &counters)?;
        self.release_split_parents_in(&mut inner, &Actor::Agent(lead_id.into()), now)?;
        Ok(self.read(&mut inner)?.issues.iter().filter(|g| id(g).is_some_and(|i| ids.contains(i))).cloned().collect())
    }

    /// Batches whose every issue is done, failed or canceled, not told yet: marked finished, returned.
    pub fn finish_batches(&self) -> Result<Vec<Value>, StoreError> {
        let mut inner = self.lock();
        let stored = self.read(&mut inner)?;
        let mut groups: Vec<(String, Vec<Issue>)> = Vec::new();
        for g in &stored.issues {
            let Some(b) = obj(g, "batch") else { continue };
            if truthy(b.get("finished")) {
                continue;
            }
            let bid = b.get("id").map(js::js_string).unwrap_or_default();
            match groups.iter_mut().find(|(k, _)| *k == bid) {
                Some((_, list)) => list.push(g.clone()),
                None => groups.push((bid, vec![g.clone()])),
            }
        }
        let done: Vec<&(String, Vec<Issue>)> = groups.iter().filter(|(_, list)| list.iter().all(|g| matches!(status_of(g), "done" | "canceled") || truthy(g.get("failed")))).collect();
        if done.is_empty() {
            return Ok(Vec::new());
        }
        let ids: HashSet<&str> = done.iter().map(|(k, _)| k.as_str()).collect();
        let issues = stored
            .issues
            .iter()
            .map(|g| match obj(g, "batch") {
                Some(b) if ids.contains(js::js_string(b.get("id").unwrap_or(&Value::Null)).as_str()) => {
                    let mut nb = b.clone();
                    set(&mut nb, "finished", Value::Bool(true));
                    let mut ng = g.clone();
                    set(&mut ng, "batch", Value::Object(nb));
                    ng
                }
                _ => g.clone(),
            })
            .collect();
        self.put(&mut inner, &stored, issues)?;
        Ok(done
            .into_iter()
            .map(|(bid, list)| {
                let lead = obj(&list[0], "batch").and_then(|b| b.get("leadId")).cloned().unwrap_or(Value::Null);
                json!({ "id": bid, "leadId": lead, "issues": list.iter().cloned().map(Value::Object).collect::<Vec<_>>() })
            })
            .collect())
    }

    /// A handoff with delegate_task on an issue takes the claim (or the review) for its recipient.
    pub fn take_delegated_claim(&self, reference: &str, agent_id: &str, review: bool, by: &Actor, now: f64) -> Result<Option<Issue>, StoreError> {
        let mut inner = self.lock();
        let stored = self.read(&mut inner)?;
        let old = find_issue(&stored.issues, reference)?.clone();
        let by_json = by.json();
        let status = status_of(&old).to_string();
        let mut next = old.clone();
        if review {
            if status != "in_review" || (truthy(old.get("review")) && !verdict(&old)) || built_by(&old, agent_id) {
                return Ok(None);
            }
            let mut events = vec![event(now, &by_json, "claim", &[("to", Value::from(agent_id)), ("text", Value::from("review"))])];
            if verdict(&old) {
                events.push(event(now, &by_json, "comment", &[("text", Value::from("Review handed out again (delta review): the earlier pass waits for a new verdict."))]));
            }
            set(&mut next, "review", lease(agent_id, now));
            set(&mut next, "updatedAt", js_num(now));
            with_events(&mut next, &old, events);
        } else {
            if !(status == "todo" || status == "in_progress") || truthy(old.get("forUser")) || !open_children(&stored.issues, &old).is_empty() {
                return Ok(None);
            }
            if truthy(old.get("claim")) && holder(&old, "claim") != Some(agent_id) {
                return Ok(None);
            }
            let mut events = Vec::new();
            if status != "in_progress" {
                events.push(event(now, &by_json, "status", &[("from", Value::from(status.clone())), ("to", Value::from("in_progress"))]));
            }
            if !truthy(old.get("claim")) {
                events.push(event(now, &by_json, "claim", &[("to", Value::from(agent_id)), ("text", Value::from("delegated"))]));
            }
            let claimed_at = obj(&old, "claim").and_then(|c| c.get("claimedAt")).filter(|v| !v.is_null()).cloned().unwrap_or_else(|| js_num(now));
            set(&mut next, "status", Value::from("in_progress"));
            set(&mut next, "agentId", Value::from(agent_id));
            set(&mut next, "claim", json!({ "agentId": agent_id, "claimedAt": claimed_at, "leaseUntil": js_num(now + CLAIM_LEASE_MS) }));
            set(&mut next, "updatedAt", js_num(now));
            with_events(&mut next, &old, events);
        }
        self.put(&mut inner, &stored, replaced(&stored.issues, id(&old), &next))?;
        Ok(Some(next))
    }

    /// A parent split into open sub-issues: a claim on it is released. Every issue, as it is now.
    pub fn release_split_parents(&self, by: &Actor, now: f64) -> Result<Vec<Issue>, StoreError> {
        let mut inner = self.lock();
        self.release_split_parents_in(&mut inner, by, now)
    }

    fn release_split_parents_in(&self, inner: &mut Inner, by: &Actor, now: f64) -> Result<Vec<Issue>, StoreError> {
        let stored = self.read(inner)?;
        let by_json = by.json();
        let mut changed = false;
        let issues: Vec<Issue> = stored
            .issues
            .iter()
            .map(|g| {
                let parts = if truthy(g.get("claim")) { open_children(&stored.issues, g) } else { Vec::new() };
                if parts.is_empty() {
                    return g.clone();
                }
                changed = true;
                let keys = parts.iter().map(|p| key(p)).collect::<Vec<_>>().join(", ");
                released(g, &format!("split into {keys}; claim one of those instead"), &by_json, now, true)
            })
            .collect();
        if changed {
            self.put(inner, &stored, issues.clone())?;
        }
        Ok(issues)
    }

    /// Frees every claim `which` picks, saying why.
    pub fn free_claims(&self, which: &dyn Fn(&Issue) -> bool, why: &str, now: f64, by: &Actor) -> Result<Vec<Issue>, StoreError> {
        let mut inner = self.lock();
        self.free_claims_in(&mut inner, which, why, now, by)
    }

    fn free_claims_in(&self, inner: &mut Inner, which: &dyn Fn(&Issue) -> bool, why: &str, now: f64, by: &Actor) -> Result<Vec<Issue>, StoreError> {
        let stored = self.read(inner)?;
        let by_json = by.json();
        let mut freed = Vec::new();
        let issues: Vec<Issue> = stored
            .issues
            .iter()
            .map(|g| {
                if !truthy(g.get("claim")) || !which(g) {
                    return g.clone();
                }
                let next = released(g, why, &by_json, now, false);
                freed.push(next.clone());
                next
            })
            .collect();
        if !freed.is_empty() {
            self.put(inner, &stored, issues)?;
        }
        Ok(freed)
    }

    /// After a restart: claims and reviews under way held by agents that exist get a fresh lease.
    pub fn refresh_leases(&self, exists: &dyn Fn(&str) -> bool, now: f64) -> Result<Vec<String>, StoreError> {
        let mut inner = self.lock();
        let stored = self.read(&mut inner)?;
        let mut holders: Vec<String> = Vec::new();
        let mut changed = false;
        let add = |h: &str, holders: &mut Vec<String>| {
            if !holders.iter().any(|x| x == h) {
                holders.push(h.to_string());
            }
        };
        let issues: Vec<Issue> = stored
            .issues
            .iter()
            .map(|g| {
                let mut next = g.clone();
                let mut touched = false;
                if let (Some(c), "in_progress") = (obj(g, "claim"), status_of(g)) {
                    let agent = c.get("agentId").map(js::js_string).unwrap_or_default();
                    if exists(&agent) {
                        set(&mut next, "claim", renewed_lease(c, now));
                        add(&agent, &mut holders);
                        touched = true;
                    }
                }
                if let Some(r) = obj(g, "review") {
                    let agent = r.get("agentId").map(js::js_string).unwrap_or_default();
                    if !truthy(r.get("verdict")) && status_of(g) == "in_review" && exists(&agent) {
                        set(&mut next, "review", renewed_lease(r, now));
                        add(&agent, &mut holders);
                        touched = true;
                    }
                }
                changed |= touched;
                next
            })
            .collect();
        if changed {
            self.put(&mut inner, &stored, issues)?;
        }
        Ok(holders)
    }

    /// Claims in progress, and reviews under way, whose lease ran out while their agent was not working on them: freed.
    ///
    /// `working(agent, issue, issues)` runs under this store's lock, so it must not read the issues
    /// itself: a second lock on the same thread never returns, and the core's one thread stops
    /// (ACH-465). It is given the issues as each pass reads them, as TypeScript's heldIssues finds
    /// them inside freeClaims and freeReviews: before the claims pass, then after it wrote.
    pub fn expire_claims(&self, working: &dyn Fn(&str, &str, &[Issue]) -> bool, now: f64) -> Result<Vec<Issue>, StoreError> {
        let mut inner = self.lock();
        let lease_ended = |c: &Map<String, Value>| now > js::to_number(c.get("leaseUntil"));
        let before = self.read(&mut inner)?;
        let mut out = self.free_claims_in(
            &mut inner,
            &|g: &Issue| status_of(g) == "in_progress" && obj(g, "claim").is_some_and(|c| lease_ended(c) && !working(&c.get("agentId").map(js::js_string).unwrap_or_default(), id(g).unwrap_or(""), &before.issues)),
            "lease expired",
            now,
            &Actor::Podcode,
        )?;
        let after = self.read(&mut inner)?;
        out.extend(self.free_reviews_in(&mut inner, &|r: &Map<String, Value>, g: &Issue| lease_ended(r) && !working(&r.get("agentId").map(js::js_string).unwrap_or_default(), id(g).unwrap_or(""), &after.issues), "review lease expired", now, &Actor::Podcode)?);
        Ok(out)
    }

    /// Reviews under way that `which` picks: let go, so another reviewer can take them.
    pub fn free_reviews(&self, which: &dyn Fn(&Map<String, Value>, &Issue) -> bool, why: &str, now: f64, by: &Actor) -> Result<Vec<Issue>, StoreError> {
        let mut inner = self.lock();
        self.free_reviews_in(&mut inner, which, why, now, by)
    }

    fn free_reviews_in(&self, inner: &mut Inner, which: &dyn Fn(&Map<String, Value>, &Issue) -> bool, why: &str, now: f64, by: &Actor) -> Result<Vec<Issue>, StoreError> {
        let stored = self.read(inner)?;
        let by_json = by.json();
        let mut freed = Vec::new();
        let issues: Vec<Issue> = stored
            .issues
            .iter()
            .map(|g| {
                let Some(r) = obj(g, "review").filter(|r| !truthy(r.get("verdict"))) else { return g.clone() };
                if status_of(g) != "in_review" || !which(r, g) {
                    return g.clone();
                }
                let mut next = g.clone();
                set(&mut next, "updatedAt", js_num(now));
                with_events(&mut next, g, vec![event(now, &by_json, "release", &[("from", r.get("agentId").cloned().unwrap_or(Value::Null)), ("text", Value::from(why))])]);
                remove(&mut next, "review");
                freed.push(next.clone());
                next
            })
            .collect();
        if !freed.is_empty() {
            self.put(inner, &stored, issues)?;
        }
        Ok(freed)
    }

    /// The reviewer gives its verdict: passed stays in review for the merge; failed goes back to work.
    pub fn review_issue(&self, reference: &str, agent_id: &str, passed: bool, findings: &str, now: f64) -> Result<Issue, StoreError> {
        let mut inner = self.lock();
        let stored = self.read(&mut inner)?;
        let old = find_issue(&stored.issues, reference)?.clone();
        if status_of(&old) != "in_review" || holder(&old, "review") != Some(agent_id) {
            if held_before(&old, agent_id, true) {
                return Err(claim_lost(&old, agent_id, true));
            }
            return Err(StoreError::new(409, format!("You do not hold the review of {}. claim_issue it first, while it is in review.", key(&old))));
        }
        // A fail of an earlier submission's commit, run after the developer resubmitted (ACH-436), is not applied.
        if !passed {
            if let Some(stale) = stale_fail(&old, findings) {
                return Err(StoreError::new(409, stale));
            }
        }
        let by = Actor::Agent(agent_id.into()).json();
        let text = model::slice_units(&model::issue_description(Some(&Value::from(findings))), model::ISSUE_TEXT_MAX).to_string();
        let word = if passed { "passed" } else { "failed" };
        let mut next = old.clone();
        set(&mut next, "updatedAt", js_num(now));
        let mut events = vec![event(now, &by, "comment", &[("text", Value::from(if text.is_empty() { format!("Review {word}.") } else { format!("Review {word}: {text}") }))])];
        if passed {
            let mut r = obj(&old, "review").cloned().unwrap_or_default();
            set(&mut r, "verdict", Value::from("passed"));
            set(&mut next, "review", Value::Object(r));
        } else {
            remove(&mut next, "review");
            set(&mut next, "status", Value::from("in_progress"));
            events.push(event(now, &by, "status", &[("from", Value::from("in_review")), ("to", Value::from("in_progress")), ("text", Value::from("review failed"))]));
            if let Some(c) = obj(&next, "claim").cloned() {
                set(&mut next, "claim", renewed_lease(&c, now));
            }
        }
        with_events(&mut next, &old, events);
        self.put(&mut inner, &stored, replaced(&stored.issues, id(&old), &next))?;
        Ok(next)
    }

    /// The agent is working: its claims (and reviews under way) that `touched` picks last another lease, written at most once a minute.
    pub fn renew_claims(&self, agent_id: &str, now: f64, touched: &dyn Fn(&str) -> bool, working: &dyn Fn(&Issue) -> bool) -> Result<bool, StoreError> {
        let mut inner = self.lock();
        let stored = self.read(&mut inner)?;
        let due = |c: &Map<String, Value>| js::to_number(c.get("leaseUntil")) <= now + CLAIM_LEASE_MS - CLAIM_RENEW_EVERY_MS;
        let mut renewed = false;
        let issues: Vec<Issue> = stored
            .issues
            .iter()
            .map(|g| {
                if !touched(id(g).unwrap_or("")) || !working(g) {
                    return g.clone();
                }
                let mut next = g.clone();
                let mut changed = false;
                if let Some(c) = obj(g, "claim").filter(|c| string(c.get("agentId")) == Some(agent_id)) {
                    if status_of(g) == "in_progress" && due(c) {
                        set(&mut next, "claim", renewed_lease(c, now));
                        changed = true;
                    }
                }
                if let Some(r) = obj(g, "review").filter(|r| string(r.get("agentId")) == Some(agent_id)) {
                    if !truthy(r.get("verdict")) && status_of(g) == "in_review" && due(r) {
                        set(&mut next, "review", renewed_lease(r, now));
                        changed = true;
                    }
                }
                renewed |= changed;
                next
            })
            .collect();
        if renewed {
            self.put(&mut inner, &stored, issues)?;
        }
        Ok(renewed)
    }

    /// A new issue at the end of the backlog, Todo unless said, with its key and a "created" event.
    pub fn add_issue(&self, input: &NewIssue, now: f64) -> Result<Issue, StoreError> {
        let mut inner = self.lock();
        let stored = self.read(&mut inner)?;
        let text = issue_text(Some(&input.text))?;
        let open: Vec<&Issue> = stored.issues.iter().filter(|g| is_open_issue(g)).collect();
        if open.len() >= MAX_OPEN_ISSUES {
            return Err(StoreError::new(409, format!("{MAX_OPEN_ISSUES} issues are open already. Finish or remove some first.")));
        }
        if open.iter().any(|g| s(g, "text") == Some(text.as_str())) {
            return Err(StoreError::new(409, "That issue is already in the backlog."));
        }
        let status = match &input.status {
            None => "todo",
            Some(v) => model::issue_status_from(Some(v)).ok_or_else(status_error)?,
        };
        let parent_id = input.parent_id.as_deref();
        if let Some(p) = parent_id {
            if !stored.issues.iter().any(|g| id(g) == Some(p)) {
                return Err(StoreError::new(404, "No parent issue with that id."));
            }
        }
        let keys: Vec<String> = stored.issues.iter().map(key).collect();
        let project = input.project_id.as_deref().map(Value::from);
        let (k, counters) = persist::next_issue_key(&self.code(project.as_ref()), &stored.issue_keys, &keys);
        let new_id: String = self.env.uuid().chars().take(8).collect();
        let title = match &input.title {
            Some(t) => title_text(Some(t))?,
            None => model::issue_title(&text),
        };
        let priority = match &input.priority {
            Some(p) => priority_from(Some(p))?,
            None => "none".into(),
        };
        let label_list = match &input.labels {
            Some(l) => labels_from(Some(l))?,
            None => Vec::new(),
        };
        let due = match input.due_date.as_ref().filter(|d| !d.is_null()) {
            Some(d) => Some(due_date_from(Some(d))?),
            None => None,
        };
        let by = if input.by_user { "user" } else { "super" };
        let creator = if input.by_user { Actor::User } else { Actor::Super };
        let mut g = Map::new();
        set(&mut g, "id", Value::from(new_id));
        set(&mut g, "key", Value::from(k));
        set(&mut g, "title", Value::from(title));
        set(&mut g, "text", Value::from(text));
        set(&mut g, "projectId", project.unwrap_or(Value::Null));
        set(&mut g, "status", Value::from(status));
        set(&mut g, "priority", Value::from(priority));
        set(&mut g, "labels", json!(label_list));
        set(&mut g, "relations", json!([]));
        if let Some(d) = due {
            set(&mut g, "dueDate", Value::from(d));
        }
        if let Some(p) = parent_id.filter(|p| !p.is_empty()) {
            set(&mut g, "parentId", Value::from(p));
        }
        set(&mut g, "order", Value::from(open.len()));
        set(&mut g, "createdAt", js_num(now));
        set(&mut g, "updatedAt", js_num(now));
        set(&mut g, "by", Value::from(by));
        if status == "done" {
            set(&mut g, "doneAt", js_num(now));
        } else if status == "canceled" {
            set(&mut g, "canceledAt", js_num(now));
        }
        set(&mut g, "activity", json!([event(now, &creator.json(), "created", &[])]));
        let mut issues = stored.issues.clone();
        issues.push(g.clone());
        self.write_issues(&mut inner, &stored, issues, &counters)?;
        if parent_id.is_some_and(|p| !p.is_empty()) {
            self.release_split_parents_in(&mut inner, &creator, now)?;
        }
        Ok(g)
    }

    /// Changes an issue (update_issue and the app's edits).
    pub fn update_issue(&self, issue_id: &str, patch: &Patch, now: f64, by: &Actor) -> Result<Issue, StoreError> {
        let mut inner = self.lock();
        self.update_issue_in(&mut inner, issue_id, patch, now, by)
    }

    pub(super) fn update_issue_in(&self, inner: &mut Inner, issue_id: &str, patch: &Patch, now: f64, by: &Actor) -> Result<Issue, StoreError> {
        let stored = self.read(inner)?;
        let Some(old) = stored.issues.iter().find(|g| id(g) == Some(issue_id)).cloned() else {
            return Err(StoreError::new(404, "No issue with that id."));
        };
        let by_json = by.json();
        let reference = patch.activity_ref.as_ref().map(|r| model::slice_units(js::trim(&js::js_string(r)), 200).to_string()).unwrap_or_default();
        if !reference.is_empty() && activity(&old).iter().any(|e| e.get("ref").and_then(Value::as_str) == Some(reference.as_str())) {
            return Ok(old);
        }
        let status = match &patch.status {
            None => None,
            Some(v) => Some(model::issue_status_from(Some(v)).ok_or_else(status_error)?),
        };
        let mut next = old.clone();
        set(&mut next, "updatedAt", js_num(now));
        let mut events: Vec<Value> = Vec::new();
        if let Some(t) = &patch.text {
            set(&mut next, "text", Value::from(issue_text(Some(t))?));
        }
        if let Some(t) = &patch.title {
            set(&mut next, "title", Value::from(title_text(Some(t))?));
        }
        if let Some(p) = &patch.project_id {
            set(&mut next, "projectId", p.clone());
        }
        if let Some(p) = &patch.priority {
            let priority = priority_from(Some(p))?;
            let before = s(&old, "priority").unwrap_or("").to_string();
            set(&mut next, "priority", Value::from(priority.clone()));
            if priority != before {
                events.push(event(now, &by_json, "priority", &[("from", Value::from(before)), ("to", Value::from(priority))]));
            }
        }
        if let Some(d) = &patch.due_date {
            if d.is_null() || d == "" {
                remove(&mut next, "dueDate");
            } else {
                set(&mut next, "dueDate", Value::from(due_date_from(Some(d))?));
            }
        }
        if let Some(l) = &patch.labels {
            let list = labels_from(Some(l))?;
            // Array.join writes null as nothing.
            let before: Vec<String> = labels(&old).iter().map(|l| if l.is_null() { String::new() } else { js::js_string(l) }).collect();
            set(&mut next, "labels", json!(list));
            if list.join(",") != before.join(",") {
                events.push(event(now, &by_json, "labels", &[("from", Value::from(before.join(", "))), ("to", Value::from(list.join(", ")))]));
            }
        }
        if let Some(n) = &patch.notes {
            let notes = clip1000(Some(&js::js_string(n)));
            if notes.is_empty() {
                remove(&mut next, "notes");
            } else {
                set(&mut next, "notes", Value::from(notes.clone()));
            }
            if !notes.is_empty() && Some(notes.as_str()) != s(&old, "notes") {
                events.push(event(now, &by_json, "comment", &[("text", Value::from(notes))]));
            }
        }
        for (field, value) in [("agentId", &patch.agent_id), ("delegationId", &patch.delegation_id)] {
            let Some(v) = value else { continue };
            if truthy(Some(v)) {
                set(&mut next, field, v.clone());
            } else {
                remove(&mut next, field);
            }
        }
        if next.get("agentId") != old.get("agentId") && patch.delegation_id.is_none() {
            remove(&mut next, "delegationId");
        }
        if truthy(next.get("agentId")) {
            remove(&mut next, "forUser");
        }
        if patch.for_user == Some(true) {
            set(&mut next, "forUser", Value::Bool(true));
            remove(&mut next, "agentId");
            remove(&mut next, "delegationId");
        }
        if patch.for_user == Some(false) {
            remove(&mut next, "forUser");
        }
        let assignee = |g: &Issue| -> Option<Value> { g.get("agentId").filter(|v| !v.is_null()).cloned().or_else(|| truthy(g.get("forUser")).then(|| Value::from("user"))) };
        let (was, now_assigned) = (assignee(&old), assignee(&next));
        if was != now_assigned {
            let mut rest = Vec::new();
            if let Some(f) = was.filter(|v| truthy(Some(v))) {
                rest.push(("from", f));
            }
            if let Some(t) = now_assigned.filter(|v| truthy(Some(v))) {
                rest.push(("to", t));
            }
            events.push(event(now, &by_json, "assignee", &rest));
        }
        if let Some(p) = &patch.parent_id {
            if p.is_null() || p == "" {
                remove(&mut next, "parentId");
            } else {
                set(&mut next, "parentId", Value::from(parent_from(&stored.issues, issue_id, p)?));
            }
            if next.get("parentId") != old.get("parentId") {
                let mut rest = Vec::new();
                if let Some(f) = old.get("parentId").filter(|v| truthy(Some(v))) {
                    rest.push(("from", f.clone()));
                }
                if let Some(t) = next.get("parentId").filter(|v| truthy(Some(v))) {
                    rest.push(("to", t.clone()));
                }
                events.push(event(now, &by_json, "parent", &rest));
            }
        }
        if let Some(r) = &patch.relations {
            let list = relations_from(&stored.issues, issue_id, Some(r), &relations(&old))?;
            let key_of = |r: &Value| format!("{}:{}", r.get("type").map(js::js_string).unwrap_or_default(), r.get("issueId").map(js::js_string).unwrap_or_default());
            let mut before: Vec<String> = Vec::new();
            for k in relations(&old).iter().map(key_of) {
                if !before.contains(&k) {
                    before.push(k);
                }
            }
            let mut after: Vec<String> = Vec::new();
            for k in list.iter().map(key_of) {
                if !after.contains(&k) {
                    after.push(k);
                }
            }
            set(&mut next, "relations", Value::Array(list));
            for k in after.iter().filter(|k| !before.contains(k)) {
                events.push(event(now, &by_json, "relation", &[("to", Value::from(k.clone()))]));
            }
            for k in before.iter().filter(|k| !after.contains(k)) {
                events.push(event(now, &by_json, "relation", &[("from", Value::from(k.clone()))]));
            }
        }
        if let Some(c) = &patch.comment {
            let Some(text) = c.as_str() else { return Err(StoreError::new(400, "A comment is text.")) };
            let comment = model::issue_description(Some(&Value::from(text)));
            if comment.is_empty() {
                return Err(StoreError::new(400, "A comment needs some text."));
            }
            if js::length(&comment) > model::ISSUE_TEXT_MAX {
                return Err(StoreError::new(400, format!("Keep a comment under {} characters.", model::ISSUE_TEXT_MAX)));
            }
            events.push(event(now, &by_json, "comment", &[("text", Value::from(comment))]));
        }
        let old_status = status_of(&old).to_string();
        if let Some(st) = status.filter(|st| *st != old_status) {
            set(&mut next, "status", Value::from(st));
            events.push(event(now, &by_json, "status", &[("from", Value::from(old_status.clone())), ("to", Value::from(st))]));
            remove(&mut next, "doneAt");
            remove(&mut next, "canceledAt");
            if st == "done" {
                set(&mut next, "doneAt", js_num(now));
            }
            if st == "canceled" {
                set(&mut next, "canceledAt", js_num(now));
            }
            if !is_open_issue(&old) && is_open_issue(&next) {
                set(&mut next, "order", Value::from(stored.issues.iter().filter(|g| is_open_issue(g)).count()));
            }
        }
        if let Some(claim) = obj(&old, "claim").cloned() {
            let owner = claim.get("agentId").cloned().unwrap_or(Value::Null);
            let closed = !is_open_issue(&next);
            let reassigned = next.get("agentId") != Some(&owner);
            let next_status = status_of(&next).to_string();
            let requeued = next_status == "todo" || next_status == "backlog";
            if closed || reassigned || requeued {
                remove(&mut next, "claim");
                if !closed {
                    events.push(event(now, &by_json, "release", &[("from", owner), ("text", Value::from(if reassigned { "reassigned".to_string() } else { format!("moved to {next_status}") }))]));
                }
            } else if next_status == "in_progress" && old_status != "in_progress" {
                set(&mut next, "claim", renewed_lease(&claim, now));
            }
        }
        let new_agent = s(&next, "agentId").filter(|a| !a.is_empty()).map(str::to_string);
        let assigned = patch.agent_id.is_some() && new_agent.is_some() && next.get("agentId") != old.get("agentId");
        let next_status = status_of(&next).to_string();
        if assigned && !truthy(next.get("claim")) && !truthy(next.get("forUser")) && !is_remote_id(new_agent.as_deref().unwrap_or("")) && *by == Actor::Super && matches!(next_status.as_str(), "todo" | "in_progress" | "in_review") {
            let agent = new_agent.clone().unwrap_or_default();
            if next_status == "todo" {
                set(&mut next, "status", Value::from("in_progress"));
                events.push(event(now, &by_json, "status", &[("from", Value::from(old_status.clone())), ("to", Value::from("in_progress"))]));
            }
            set(&mut next, "claim", lease(&agent, now));
            events.push(event(now, &by_json, "claim", &[("to", Value::from(agent)), ("text", Value::from("assigned"))]));
        }
        if truthy(old.get("failed")) && status_of(&next) != "needs_you" {
            if matches!(by, Actor::Agent(_)) {
                return Err(StoreError::new(403, format!("{} failed; only the user or the SuperAgent retries it.", key(&old))));
            }
            remove(&mut next, "failed");
            if status_of(&next) == "todo" {
                if let Some(Value::Object(change)) = events.iter_mut().find(|e| e.get("kind").and_then(Value::as_str) == Some("status")) {
                    if !truthy(change.get("text")) {
                        set(change, "text", Value::from("retried"));
                    }
                }
            }
        }
        if let Some(review) = obj(&old, "review").cloned() {
            if status_of(&next) != "in_review" {
                remove(&mut next, "review");
                if !truthy(review.get("verdict")) && is_open_issue(&next) {
                    events.push(event(now, &by_json, "release", &[("from", review.get("agentId").cloned().unwrap_or(Value::Null)), ("text", Value::from(format!("review ended: moved to {}", status_of(&next))))]));
                }
            }
        }
        if let Some(b) = &patch.branch {
            let branch = model::slice_units(js::trim(&string_of(Some(b))), 200).to_string();
            if branch.is_empty() {
                remove(&mut next, "branch");
            } else {
                set(&mut next, "branch", Value::from(branch));
            }
        }
        let why = patch.activity_text.as_ref().map(|w| clip1000(Some(&js::js_string(w)))).unwrap_or_default();
        if !why.is_empty() {
            match events.iter_mut().find(|e| e.get("kind").and_then(Value::as_str) == Some("status")) {
                Some(Value::Object(change)) => set(change, "text", Value::from(why)),
                _ => events.push(event(now, &by_json, "comment", &[("text", Value::from(why))])),
            }
        }
        if !reference.is_empty() && events.is_empty() {
            return Ok(old);
        }
        if !reference.is_empty() {
            let at = events.iter().position(|e| e.get("kind").and_then(Value::as_str) == Some("status")).unwrap_or(events.len() - 1);
            if let Value::Object(entry) = &mut events[at] {
                set(entry, "ref", Value::from(reference));
            }
        }
        with_events(&mut next, &old, events);
        // A canceled blocker clears what it blocked; canceled as a duplicate, its dependents wait on the original instead.
        let dependents: Vec<String> = if status_of(&next) == "canceled" && old_status != "canceled" {
            let mut d = Vec::new();
            for r in relations(&next).iter().filter(|r| r.get("type").and_then(Value::as_str) == Some("blocks")) {
                let i = r.get("issueId").map(js::js_string).unwrap_or_default();
                if !d.contains(&i) {
                    d.push(i);
                }
            }
            d
        } else {
            Vec::new()
        };
        let survivor_id = if dependents.is_empty() { None } else { relations(&next).iter().find(|r| r.get("type").and_then(Value::as_str) == Some("duplicate_of")).and_then(|r| r.get("issueId").cloned()) };
        let survivor = survivor_id.and_then(|sid| stored.issues.iter().find(|g| g.get("id") == Some(&sid) && is_open_issue(g)).cloned());
        let old_key = key(&old);
        let moved = survivor.as_ref().map(|sv| {
            let add: Vec<&String> = dependents.iter().filter(|dep| Some(dep.as_str()) != id(sv) && !relations(sv).iter().any(|r| rel_is(r, "blocks", Some(dep.as_str())))).collect();
            let mut m = sv.clone();
            set(&mut m, "updatedAt", js_num(now));
            let mut rels = relations(sv);
            rels.extend(add.iter().map(|dep| json!({ "type": "blocks", "issueId": dep })));
            set(&mut m, "relations", Value::Array(rels));
            let mut acts = activity(sv);
            acts.extend(add.iter().map(|dep| event(now, &by_json, "relation", &[("to", Value::from(format!("blocks:{dep}"))), ("text", Value::from(format!("from {old_key}, canceled as its duplicate")))])));
            set(&mut m, "activity", Value::Array(acts));
            m
        });
        let noted = |g: &Issue| -> Issue {
            let mut n = g.clone();
            set(&mut n, "updatedAt", js_num(now));
            let text = match &survivor {
                Some(sv) => format!("Blocker {old_key} was canceled as a duplicate of {}, which blocks this now.", key(sv)),
                None => format!("Blocker {old_key} was canceled; check scope."),
            };
            let mut acts = activity(g);
            acts.push(event(now, &by_json, "comment", &[("text", Value::from(text))]));
            set(&mut n, "activity", Value::Array(acts));
            n
        };
        let issues: Vec<Issue> = stored
            .issues
            .iter()
            .map(|g| {
                if id(g) == Some(issue_id) {
                    next.clone()
                } else if let Some(m) = moved.as_ref().filter(|m| id(m) == id(g)) {
                    m.clone()
                } else if id(g).is_some_and(|i| dependents.iter().any(|d| d == i)) && is_open_issue(g) {
                    noted(g)
                } else {
                    g.clone()
                }
            })
            .collect();
        self.put(inner, &stored, issues)?;
        if truthy(next.get("parentId")) && next.get("parentId") != old.get("parentId") && is_open_issue(&next) {
            let all = self.release_split_parents_in(inner, by, now)?;
            return Ok(all.into_iter().find(|g| id(g) == Some(issue_id)).unwrap_or(next));
        }
        Ok(next)
    }

    pub fn remove_issue(&self, issue_id: &str) -> Result<Issue, StoreError> {
        let mut inner = self.lock();
        let stored = self.read(&mut inner)?;
        let Some(issue) = stored.issues.iter().find(|g| id(g) == Some(issue_id)).cloned() else {
            return Err(StoreError::new(404, "No issue with that id."));
        };
        let issues = stored.issues.iter().filter(|g| id(g) != Some(issue_id)).cloned().collect();
        self.put(&mut inner, &stored, issues)?;
        Ok(issue)
    }

    /// Moves an open issue to a place in the open backlog (0 first).
    pub fn move_issue(&self, issue_id: &str, to: f64) -> Result<Vec<Issue>, StoreError> {
        let mut inner = self.lock();
        let stored = self.read(&mut inner)?;
        let mut open: Vec<Issue> = persist::order_issues(&stored.issues).into_iter().filter(is_open_issue).collect();
        let Some(from) = open.iter().position(|g| id(g) == Some(issue_id)) else {
            return Err(StoreError::new(404, "No open issue with that id."));
        };
        let issue = open.remove(from);
        let at = js_round(to).min(open.len() as f64).max(0.0);
        let at = if at.is_nan() { 0 } else { at as usize };
        open.insert(at, issue);
        let order: HashMap<String, usize> = open.iter().enumerate().filter_map(|(i, g)| id(g).map(|x| (x.to_string(), i))).collect();
        let issues = stored
            .issues
            .iter()
            .map(|g| match id(g).and_then(|i| order.get(i)) {
                Some(n) => {
                    let mut m = g.clone();
                    set(&mut m, "order", Value::from(*n));
                    m
                }
                None => g.clone(),
            })
            .collect();
        self.put(&mut inner, &stored, issues)?;
        Ok(self.read(&mut inner)?.issues.clone())
    }

    /// Puts an issue back as it was (undo); None removes it.
    pub fn restore_issue(&self, issue_id: &str, recorded: Option<&Value>, removed: bool) -> Result<(), StoreError> {
        let mut inner = self.lock();
        let stored = self.read(&mut inner)?;
        let current = stored.issues.iter().find(|g| id(g) == Some(issue_id)).cloned();
        let before: Option<Issue> = match recorded.filter(|r| truthy(Some(r))) {
            Some(r) if !persist::is_valid_issue(r) && model::is_legacy_issue(r) => {
                let old = r.as_object().cloned().unwrap_or_default();
                let k = match &current {
                    Some(c) => key(c),
                    None => {
                        let keys: Vec<String> = stored.issues.iter().map(key).collect();
                        persist::next_issue_key(&self.code(old.get("projectId")), &stored.issue_keys, &keys).0
                    }
                };
                Some(model::migrate_issue(&old, &k, self.env.now_ms()))
            }
            Some(r) => Some(r.as_object().cloned().unwrap_or_default()),
            None => None,
        };
        let open_count = |list: &[Issue]| list.iter().filter(|g| is_open_issue(g)).count();
        if removed {
            if let Some(b) = &before {
                if current.is_some() {
                    return Err(StoreError::new(409, "That issue is back already."));
                }
                if is_open_issue(b) {
                    if open_count(&stored.issues) >= MAX_OPEN_ISSUES {
                        return Err(StoreError::new(409, format!("{MAX_OPEN_ISSUES} issues are open already.")));
                    }
                    if stored.issues.iter().any(|g| is_open_issue(g) && g.get("text") == b.get("text")) {
                        return Err(StoreError::new(409, "Another open issue says the same thing now."));
                    }
                }
                let mut back = b.clone();
                let order = if is_open_issue(b) { js_num(js::to_number(b.get("order")).min(open_count(&stored.issues) as f64)) } else { b.get("order").cloned().unwrap_or(Value::Null) };
                set(&mut back, "order", order);
                let mut issues = stored.issues.clone();
                issues.push(back);
                return self.put(&mut inner, &stored, issues);
            }
        }
        let Some(current) = current else {
            return Err(StoreError::new(409, "That issue was removed since, so there is nothing to undo."));
        };
        let rest: Vec<Issue> = stored.issues.iter().filter(|g| id(g) != Some(issue_id)).cloned().collect();
        if let Some(b) = before.as_ref().filter(|b| is_open_issue(b)) {
            if !is_open_issue(&current) && open_count(&rest) >= MAX_OPEN_ISSUES {
                return Err(StoreError::new(409, format!("{MAX_OPEN_ISSUES} issues are open already.")));
            }
            if rest.iter().any(|g| is_open_issue(g) && g.get("text") == b.get("text")) {
                return Err(StoreError::new(409, "Another open issue says the same thing now."));
            }
        }
        let mut issues = rest;
        if let Some(b) = before {
            issues.push(b);
        }
        self.put(&mut inner, &stored, issues)
    }
}
