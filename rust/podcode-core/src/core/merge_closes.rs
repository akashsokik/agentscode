//! issueLinks.ts's write half (ACH-386, R11-16): a merged branch or pull request closes its issue under
//! core=rust, as localMerges and githubMerges close it under core=ts. Each merge is logged once on each
//! issue it names ("Merged <hash> from <branch>."), by its hash or `<repo>#<n>:<commit>`, and closes
//! the issue only when it is open and the merge is at or after the issue was opened (a reopen in the
//! same second never closes). A revert, or a hash that is not 40 lower-case hex digits, never acts. An
//! issue an earlier write pruned from the store's history (404) is passed over.
//!
//! The records are Work's verified merge records, which TypeScript still writes (work/merges.json):
//! its onMerges sends them to the core (POST /api/core/issue-merges, issue_links.rs). Checked against
//! TypeScript by testdata/merge-closes (merge_closes_tests.rs).

use crate::state::texts::{find_issue_keys_at, issue_keys_in};
use crate::usage::date_parse;
use podcode_core::js::js_string;
use podcode_core::superstore::{Actor, Patch, StoreError, SuperStore};
use serde_json::Value;
use std::sync::LazyLock;

/// How many issues a call wrote to, and how many of those it closed.
#[derive(Debug, Default, PartialEq)]
pub struct Merged {
    pub observed: usize,
    pub changed: usize,
}

const CLOSED: [&str; 2] = ["done", "canceled"];

fn s<'a>(v: &'a Value, key: &str) -> Option<&'a str> { v.get(key).and_then(Value::as_str) }
fn num(v: &Value, key: &str) -> f64 { v.get(key).and_then(Value::as_f64).unwrap_or(f64::NAN) }
fn hex40(t: &str) -> bool { t.len() == 40 && t.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) }

/// /^revert\b/i: "Revert", "revert:"; never "reverted" (ASCII case and word boundary, as JavaScript's).
fn is_revert(text: &str) -> bool {
    let b = text.as_bytes();
    b.len() >= 6 && b[..6].eq_ignore_ascii_case(b"revert") && b.get(6).is_none_or(|c| !(c.is_ascii_alphanumeric() || *c == b'_'))
}

/// isOpenIssue: neither done nor canceled.
fn is_open(issue: &Value) -> bool { !CLOSED.contains(&s(issue, "status").unwrap_or("")) }

/// openSince: when a merge may close the issue: after its last reopen (the next whole second, so a
/// merge in the same second never closes reopened work), else its creation, to the second.
fn open_since(issue: &Value) -> f64 {
    let truthy = |v: Option<&Value>| v.is_some_and(|v| !v.is_null() && v != "" && v != &Value::Bool(false));
    let reopened: Vec<f64> = issue
        .get("activity")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter(|e| {
                    s(e, "kind") == Some("status")
                        && truthy(e.get("from"))
                        && CLOSED.contains(&s(e, "from").unwrap_or(""))
                        && truthy(e.get("to"))
                        && !CLOSED.contains(&s(e, "to").unwrap_or(""))
                })
                .map(|e| num(e, "at"))
                .collect()
        })
        .unwrap_or_default();
    if !reopened.is_empty() {
        let latest = reopened.iter().copied().fold(f64::NEG_INFINITY, f64::max);
        return ((latest / 1000.0).floor() + 1.0) * 1000.0;
    }
    (num(issue, "createdAt") / 1000.0).floor() * 1000.0
}

/// alreadyLogged: this merge is in the issue's activity already.
fn already_logged(issue: &Value, identity: &str) -> bool {
    issue.get("activity").and_then(Value::as_array).is_some_and(|a| a.iter().any(|e| s(e, "ref") == Some(identity)))
}

/// codes(): ALL, the projects' codes and the codes of the issues' keys.
fn codes(project_codes: &[String], issues: &[Value]) -> Vec<String> {
    let mut out = vec!["ALL".to_string()];
    out.extend(project_codes.iter().filter(|c| !c.is_empty()).cloned());
    for issue in issues {
        if let Some(key) = s(issue, "key") { out.push(key[..key.rfind('-').unwrap_or(0)].to_string()); }
    }
    out
}

static CLOSING: LazyLock<regex::Regex> = LazyLock::new(|| podcode_core::js::js_regex(r"\b(?:FIX(?:ES|ED)?|CLOS(?:E|ES|ED)|RESOLV(?:E|ES|ED))(?:\s*:\s*|\s+)"));

/// closingKeys: the keys right after a closing phrase (fix, close, resolve), in the upper-cased text.
fn closing_keys(text: &str, codes: &[String]) -> Vec<String> {
    let upper = text.to_uppercase();
    let mut keys: Vec<String> = Vec::new();
    for phrase in CLOSING.find_iter(&upper) {
        // Match the phrase first: the first key after it counts only if it starts right there
        // (findIssueKeys(rest)[0].index === 0).
        if let Some((key, 0)) = find_issue_keys_at(&upper[phrase.end()..], Some(codes)).into_iter().next() {
            if !keys.contains(&key) { keys.push(key); }
        }
    }
    keys
}

/// recordMerge: the merge on the issue's activity, and done when it closes; false for an issue pruned
/// from the store meanwhile.
fn record_merge(store: &SuperStore, issues: &mut [Value], at: usize, text: String, reference: &str, closes: bool, now: f64) -> Result<bool, StoreError> {
    let id = s(&issues[at], "id").unwrap_or("").to_string();
    let patch = Patch { status: closes.then(|| Value::from("done")), activity_text: Some(Value::from(text)), activity_ref: Some(Value::from(reference)), ..Patch::default() };
    match store.update_issue(&id, &patch, now, &Actor::Git) {
        Ok(updated) => { issues[at] = Value::Object(updated); Ok(true) }
        Err(e) if e.status == 404 => { issues[at] = Value::Null; Ok(false) }
        Err(e) => Err(e),
    }
}

/// localMerges(project, records): Work's verified merge records for one project.
pub fn local_merges(store: &SuperStore, project_id: &str, records: &[Value], project_codes: &[String], now: f64) -> Result<Merged, StoreError> {
    let mut issues: Vec<Value> = store.issues()?.into_iter().map(Value::Object).collect();
    let codes = codes(project_codes, &issues);
    let mut sorted: Vec<&Value> = records.iter().collect();
    sorted.sort_by(|a, b| num(a, "at").partial_cmp(&num(b, "at")).unwrap_or(std::cmp::Ordering::Equal));
    let mut out = Merged::default();
    for record in sorted {
        let (hash, branch, subject, at) = (s(record, "hash").unwrap_or(""), s(record, "branch").unwrap_or(""), s(record, "subject").unwrap_or(""), num(record, "at"));
        // A revert must never act like a merge, even if someone names a merge branch that way.
        if is_revert(subject) || !hex40(hash) { continue; }
        let keys = issue_keys_in(branch, Some(&codes));
        for i in 0..issues.len() {
            let issue = &issues[i];
            if issue.is_null() || s(issue, "projectId") != Some(project_id) { continue; }
            if !s(issue, "key").is_some_and(|k| keys.iter().any(|x| x == k)) && s(issue, "branch") != Some(branch) { continue; }
            if at < (num(issue, "createdAt") / 1000.0).floor() * 1000.0 || already_logged(issue, hash) { continue; }
            // Consume even while closed: replaying an observed second merge after a reopen is inert.
            let closes = is_open(issue) && at >= open_since(issue);
            if !record_merge(store, &mut issues, i, format!("Merged {hash} from {branch}."), hash, closes, now)? { continue; }
            out.observed += 1;
            if closes { out.changed += 1; }
        }
    }
    Ok(out)
}

/// githubMerges(prs): merged pull requests, by their branch's keys and the keys their title and body
/// close (fix, close, resolve).
pub fn github_merges(store: &SuperStore, prs: &[Value], project_codes: &[String], now: f64) -> Result<Merged, StoreError> {
    let mut issues: Vec<Value> = store.issues()?.into_iter().map(Value::Object).collect();
    let codes = codes(project_codes, &issues);
    let mut out = Merged::default();
    for pr in prs {
        let at = s(pr, "mergedAt").filter(|t| !t.is_empty()).and_then(date_parse).map(|ms| ms as f64);
        let commit = s(pr, "mergeCommit").unwrap_or("");
        let (Some(at), true) = (at, js_string(pr.get("state").unwrap_or(&Value::Null)).to_lowercase() == "merged" && hex40(commit)) else { continue };
        let (title, branch) = (s(pr, "title").unwrap_or(""), s(pr, "branch").unwrap_or(""));
        if is_revert(title) { continue; }
        let mut keys: Vec<String> = Vec::new();
        for k in issue_keys_in(&branch.to_uppercase(), Some(&codes)).into_iter().chain(closing_keys(title, &codes)).chain(closing_keys(s(pr, "body").unwrap_or(""), &codes)) {
            if !keys.contains(&k) { keys.push(k); }
        }
        let projects: Vec<&str> = pr.get("projects").and_then(Value::as_array).map(|p| p.iter().filter_map(|p| s(p, "id")).collect()).unwrap_or_default();
        let number = js_string(pr.get("number").unwrap_or(&Value::Null));
        let repo = s(pr, "repo").unwrap_or("");
        let identity = format!("{repo}#{number}:{commit}");
        for i in 0..issues.len() {
            let issue = &issues[i];
            if issue.is_null() || !s(issue, "projectId").is_some_and(|p| projects.contains(&p)) { continue; }
            if !s(issue, "key").is_some_and(|k| keys.iter().any(|x| x == k)) && s(issue, "branch") != Some(branch) { continue; }
            if at < (num(issue, "createdAt") / 1000.0).floor() * 1000.0 || already_logged(issue, &identity) { continue; }
            let closes = is_open(issue) && at >= open_since(issue);
            if !record_merge(store, &mut issues, i, format!("Merged {repo}#{number} ({commit}) from {branch}."), &identity, closes, now)? { continue; }
            out.observed += 1;
            if closes { out.changed += 1; }
        }
    }
    Ok(out)
}

#[cfg(test)]
#[path = "merge_closes_tests.rs"]
mod tests;
