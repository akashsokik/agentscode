//! super.json and issues.json (server/superAgent.ts SuperStore read, readFile, readIssues,
//! readIssuesFile, write): R2's design (ACH-257), with the same bytes on disk.
//!
//! - Reads are kept while neither file's stamp (inode, size, mtime in ns) changes, and only once a file
//!   is older than the racy window, so an older build's write, a hand edit or another process is seen.
//! - super.json is written first, then issues.json, each whole through a temporary file. super.json
//!   keeps the issues in the format older builds read ("issues", and "goals" from before ACH-D38), and
//!   an older build's edits there are reconciled on the next read.

use super::issues_model::{self as model, is_open_issue, Issue};
use super::js::{self, num, set, string, stringify};
use super::{Inner, StoreError, SuperStore};
use serde_json::{Map, Value};
use std::borrow::Cow;
use std::collections::HashSet;
use std::path::Path;
use std::sync::Arc;

const ASKS_KEPT: usize = 50;
const LOG_KEPT: usize = 200;
const WAKES_KEPT: usize = 100;
const DONE_ISSUES_KEPT: usize = 50;
const RACY_MS: f64 = 50.0;
const NO_PROJECT_CODE: &str = "ALL";

/// What the two files hold, as the store works with it.
#[derive(Clone, Debug, Default)]
pub struct Stored {
    pub asks: Vec<Value>,
    pub log: Vec<Value>,
    pub wakes: Vec<Value>,
    pub auto_spend: Option<Value>,
    pub brief_day: Option<String>,
    pub issues: Vec<Issue>,
    pub issue_keys: Map<String, Value>,
    pub routines: Vec<Value>,
}

struct IssuesFile {
    issues: Vec<Issue>,
    issue_keys: Map<String, Value>,
    legacy: String,
    write: Option<String>,
}

/// A file's stamp (inode, size, mtime in ns) and its mtime in ms; None when it does not exist.
fn file_stamp(file: &Path) -> Option<(String, f64)> {
    let meta = std::fs::metadata(file).ok()?;
    #[cfg(unix)]
    let (ino, ns) = {
        use std::os::unix::fs::MetadataExt;
        (meta.ino(), i128::from(meta.mtime()) * 1_000_000_000 + i128::from(meta.mtime_nsec()))
    };
    #[cfg(not(unix))]
    let (ino, ns) = (0u64, meta.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_nanos() as i128).unwrap_or(0));
    Some((format!("{ino}:{}:{ns}", meta.len()), (ns / 1_000_000) as f64))
}

/// A file's text, invalid UTF-8 replaced as Node's readFileSync(file, 'utf8') does; None when unreadable.
fn read_text(file: &Path) -> Option<String> {
    #[cfg(test)]
    super::tests::observe_io(file);
    std::fs::read(file).ok().map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
}

/// Writes a file whole (a temporary file renamed over it) and returns the stamp it has on disk.
fn write_text(file: &Path, text: &str) -> Result<String, StoreError> {
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir).map_err(StoreError::io)?;
    }
    let tmp = file.with_file_name(format!("{}.tmp", file.file_name().and_then(|n| n.to_str()).unwrap_or("file")));
    #[cfg(test)]
    super::tests::observe_io(&tmp);
    std::fs::write(&tmp, text).map_err(StoreError::io)?;
    let stamp = file_stamp(&tmp).map(|(s, _)| s).unwrap_or_default();
    std::fs::rename(&tmp, file).map_err(StoreError::io)?;
    Ok(stamp)
}

/// The first 16 hex digits of the sha256 of the list's JSON text.
fn legacy_stamp(list: &Value) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(stringify(list).as_bytes());
    digest.iter().take(8).map(|b| format!("{b:02x}")).collect()
}

/// `Object.entries(value)` for a JSON object or array, in JavaScript's order.
fn entries(value: &Value) -> Vec<(String, &Value)> {
    match value {
        Value::Object(map) => js::ordered(map).into_iter().map(|(k, v)| (k.clone(), v)).collect(),
        Value::Array(items) => items.iter().enumerate().map(|(i, v)| (i.to_string(), v)).collect(),
        _ => Vec::new(),
    }
}

/// Key counters as stored: whole numbers only, so a hand edit cannot make a key go back.
fn sanitize_counters(raw: &Value) -> Map<String, Value> {
    let mut out = Map::new();
    for (code, n) in entries(raw) {
        if let Some(n) = n.as_f64().filter(|n| n.is_finite() && *n >= 0.0) {
            set(&mut out, &code, js::js_num(n.floor()));
        }
    }
    out
}

/// Counters together, the higher of each.
fn max_counters(all: &[Option<&Map<String, Value>>]) -> Map<String, Value> {
    let mut out = Map::new();
    for counters in all.iter().flatten() {
        for (code, n) in js::ordered(counters) {
            let n = n.as_f64().unwrap_or(f64::NAN);
            let had = num(out.get(code)).unwrap_or(0.0);
            set(&mut out, code, js::js_num(js_max(had, n)));
        }
    }
    out
}

/// Math.max of two numbers: NaN if either is.
fn js_max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else {
        a.max(b)
    }
}

/// `^(CODE_PATTERN)-(\d+)$`: the code and the number's digits.
pub(super) fn key_parts(key: &str) -> Option<(&str, &str)> {
    let (code, digits) = key.split_once('-')?;
    let mut chars = code.chars();
    let code_ok = chars.next().is_some_and(|c| c.is_ascii_uppercase()) && (2..=6).contains(&code.len()) && chars.all(|c| c.is_ascii_uppercase() || c.is_ascii_digit());
    (code_ok && !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit())).then_some((code, digits))
}

/// `Number(digits)`.
fn digits_number(digits: &str) -> f64 {
    digits.parse::<f64>().unwrap_or(f64::NAN)
}

/// The highest number each code has in these keys.
fn counters_of<'a>(keys: impl IntoIterator<Item = &'a str>) -> Map<String, Value> {
    let mut out = Map::new();
    for key in keys {
        if let Some((code, digits)) = key_parts(key) {
            let had = num(out.get(code)).unwrap_or(0.0);
            set(&mut out, code, js::js_num(js_max(had, digits_number(digits))));
        }
    }
    out
}

/// A whole issue key (ACH-25), as written in an old-format copy.
fn valid_key(key: Option<&Value>) -> Option<&str> {
    let key = string(key)?;
    let (_, digits) = key_parts(key)?;
    (digits.len() <= 6 && digits_number(digits) > 0.0 && !key.contains("-0")).then_some(key)
}

/// The next key for a project code, past every number it has given (counters) and any key in use.
pub(super) fn next_issue_key<'a>(code: &str, counters: &Map<String, Value>, in_use: impl IntoIterator<Item = &'a String>) -> (String, Map<String, Value>) {
    let mut top = num(counters.get(code)).unwrap_or(0.0);
    for key in in_use {
        if let Some((c, digits)) = key_parts(key) {
            if c == code {
                top = js_max(top, digits_number(digits));
            }
        }
    }
    let mut next = counters.clone();
    set(&mut next, code, js::js_num(top + 1.0));
    (format!("{code}-{}", js::number_string(top + 1.0)), next)
}

/// An issue as issues.json must hold it (validIssue), for an undo record's check.
pub(super) fn is_valid_issue(raw: &Value) -> bool {
    valid_issue(raw)
}

/// An issue as issues.json must hold it; anything else (a hand edit gone wrong) is left out.
fn valid_issue(raw: &Value) -> bool {
    let Some(g) = raw.as_object() else { return false };
    let optional_string = |k: &str| g.get(k).is_none_or(Value::is_string);
    string(g.get("id")).is_some()
        && string(g.get("key")).is_some()
        && string(g.get("title")).is_some()
        && string(g.get("text")).is_some_and(|t| !js::trim(t).is_empty())
        && matches!(g.get("projectId"), Some(Value::Null) | Some(Value::String(_)))
        && string(g.get("status")).is_some_and(|s| model::ISSUE_STATUSES.contains(&s))
        && string(g.get("priority")).is_some_and(|p| model::ISSUE_PRIORITIES.contains(&p))
        && g.get("labels").is_some_and(Value::is_array)
        && g.get("relations").is_some_and(Value::is_array)
        && g.get("activity").is_some_and(Value::is_array)
        && num(g.get("order")).is_some_and(f64::is_finite)
        && num(g.get("createdAt")).is_some()
        && num(g.get("updatedAt")).is_some()
        && matches!(string(g.get("by")), Some("user" | "super"))
        && optional_string("agentId")
        && optional_string("delegationId")
        && optional_string("notes")
        && g.get("doneAt").is_none_or(Value::is_number)
        && optional_string("branch")
}

/// A claim as issues.json must hold it; a malformed one is dropped, never the issue.
fn with_valid_claim(mut issue: Issue) -> Issue {
    let valid = |c: Option<&Value>| {
        c.and_then(Value::as_object).is_some_and(|c| {
            string(c.get("agentId")).is_some_and(|a| !a.is_empty()) && num(c.get("claimedAt")).is_some() && num(c.get("leaseUntil")).is_some_and(f64::is_finite)
        })
    };
    if issue.contains_key("claim") && !valid(issue.get("claim")) {
        js::remove(&mut issue, "claim");
    }
    if issue.contains_key("review") {
        let review = issue.get("review");
        let verdict_ok = review.and_then(Value::as_object).is_some_and(|r| r.get("verdict").is_none_or(|v| v == "passed"));
        if !(valid(review) && verdict_ok) {
            js::remove(&mut issue, "review");
        }
    }
    if issue.contains_key("failed") {
        let ok = issue.get("failed").and_then(Value::as_object).is_some_and(|f| num(f.get("at")).is_some() && string(f.get("agentId")).is_some() && string(f.get("reason")).is_some());
        if !ok {
            js::remove(&mut issue, "failed");
        }
    }
    if issue.contains_key("batch") {
        let ok = issue.get("batch").and_then(Value::as_object).is_some_and(|b| string(b.get("id")).is_some() && string(b.get("leadId")).is_some());
        if !ok {
            js::remove(&mut issue, "batch");
        }
    }
    issue
}

/// `minutes(text)` of shared/superAgent.ts: "H:MM" or "HH:MM" as minutes past midnight.
pub(super) fn quiet_minutes(text: &str) -> Option<u32> {
    let t = js::trim(text);
    let (h, m) = t.split_once(':')?;
    let digits = |s: &str, lens: &[usize]| lens.contains(&s.len()) && s.bytes().all(|b| b.is_ascii_digit());
    if !digits(h, &[1, 2]) || !digits(m, &[2]) {
        return None;
    }
    let (h, m): (u32, u32) = (h.parse().ok()?, m.parse().ok()?);
    (h < 24 && m < 60).then_some(h * 60 + m)
}

/// A routine's schedule is one routineSchedule accepts.
pub(super) fn valid_schedule(raw: Option<&Value>) -> bool {
    let Some(s) = raw.and_then(Value::as_object) else { return false };
    match string(s.get("kind")) {
        Some("daily") => string(s.get("at")).and_then(quiet_minutes).is_some(),
        Some("every") => num(s.get("hours")).is_some_and(|h| h.fract() == 0.0 && (1.0..=168.0).contains(&h)),
        _ => false,
    }
}

/// A routine as super.json must hold it.
fn valid_routine(raw: &Value) -> bool {
    let Some(r) = raw.as_object() else { return false };
    string(r.get("id")).is_some()
        && string(r.get("name")).is_some()
        && string(r.get("instruction")).is_some()
        && r.get("enabled").is_some_and(Value::is_boolean)
        && num(r.get("createdAt")).is_some()
        && matches!(r.get("projectId"), Some(Value::Null) | Some(Value::String(_)))
        && valid_schedule(r.get("schedule"))
        && matches!(string(r.get("by")), Some("user" | "super"))
}

/// The server's own words in a goal command's log line, as they read now.
fn issue_wording(summary: &str) -> String {
    let mut s = summary.to_string();
    for (from, to) in [("Added the goal \"", "Added the issue \""), ("Completed the goal \"", "Completed the issue \""), ("Goal \"", "Issue \"")] {
        if let Some(rest) = s.strip_prefix(from) {
            s = format!("{to}{rest}");
        }
    }
    s
}

/// A log entry from before ACH-D38 under the new names. Err where TypeScript's would throw, which
/// makes super.json unreadable as a whole there too.
fn migrate_action(action: &Value) -> Result<Value, ()> {
    let Some(map) = action.as_object() else {
        return if action.is_null() { Err(()) } else { Ok(action.clone()) };
    };
    let tool = map.get("tool").map(js::js_string).unwrap_or_else(|| "undefined".into());
    let summary: Option<Value> = if tool.contains("goal") {
        match map.get("summary") {
            Some(Value::String(s)) => Some(Value::String(issue_wording(s))),
            _ => return Err(()),
        }
    } else {
        map.get("summary").cloned()
    };
    let goal_undo = map.get("undo").and_then(Value::as_object).filter(|u| u.get("kind").and_then(Value::as_str) == Some("goal"));
    let Some(undo) = goal_undo else {
        if summary.as_ref() == map.get("summary") {
            return Ok(action.clone());
        }
        let mut out = map.clone();
        if let Some(s) = summary {
            set(&mut out, "summary", s);
        }
        return Ok(Value::Object(out));
    };
    let mut rest = undo.clone();
    let goal_id = js::remove(&mut rest, "goalId");
    set(&mut rest, "kind", Value::from("issue"));
    if let Some(id) = goal_id {
        set(&mut rest, "issueId", id);
    }
    let mut out = map.clone();
    if let Some(s) = summary {
        set(&mut out, "summary", s);
    }
    set(&mut out, "undo", Value::Object(rest));
    Ok(Value::Object(out))
}

/// super.json's old-format copy of the issues: "issues" when it has any, else "goals".
fn stored_issues(raw: &Map<String, Value>) -> Option<&Value> {
    let issues = raw.get("issues").filter(|v| v.is_array());
    let goals = raw.get("goals").filter(|v| v.is_array());
    match issues {
        Some(Value::Array(items)) if items.is_empty() => goals.or(issues),
        _ => issues.or(goals),
    }
}

fn closed_at(g: &Issue) -> f64 {
    let pick = ["doneAt", "canceledAt", "updatedAt"].iter().find_map(|k| g.get(*k).filter(|v| !v.is_null()));
    js::to_number(pick)
}

/// Open issues by their order (renumbered 0, 1, 2, ...), then the latest done or canceled ones, newest first.
pub(super) fn order_issues(issues: &[Issue]) -> Vec<Issue> {
    order_owned_issues(issues.to_vec())
}

fn order_owned_issues(issues: Vec<Issue>) -> Vec<Issue> {
    let (mut open, mut closed): (Vec<_>, Vec<_>) = issues.into_iter().partition(is_open_issue);
    open.sort_by(|a, b| {
        let order = js::to_number(a.get("order")) - js::to_number(b.get("order"));
        let diff = if order != 0.0 && !order.is_nan() { order } else { js::to_number(a.get("createdAt")) - js::to_number(b.get("createdAt")) };
        js::cmp(diff)
    });
    for (i, g) in open.iter_mut().enumerate() {
        set(g, "order", Value::from(i));
    }
    closed.sort_by(|a, b| js::cmp(closed_at(b) - closed_at(a)));
    closed.truncate(DONE_ISSUES_KEPT);
    open.extend(closed);
    open
}

fn as_issue(value: &Value) -> Issue {
    value.as_object().cloned().unwrap_or_default()
}

impl SuperStore {
    pub(super) fn code(&self, project_id: Option<&Value>) -> String {
        match project_id.and_then(Value::as_str).filter(|p| !p.is_empty()) {
            Some(id) => self.codes.code_for(id).filter(|c| !c.is_empty()).unwrap_or_else(|| NO_PROJECT_CODE.into()),
            None => NO_PROJECT_CODE.into(),
        }
    }

    /// Both files' stamps, and whether neither changed within the racy window.
    fn stamps(&self) -> (String, bool) {
        let now = self.env.now_ms();
        let main = file_stamp(&self.main_file);
        let issues = file_stamp(&self.issues_file);
        let settled = |s: &Option<(String, f64)>| s.as_ref().is_none_or(|(_, mtime)| now - mtime >= RACY_MS);
        let stamp = format!("{}|{}", main.as_ref().map_or("-", |(s, _)| s.as_str()), issues.as_ref().map_or("-", |(s, _)| s.as_str()));
        (stamp, settled(&main) && settled(&issues))
    }

    /// The store, from the kept copy while both files are unchanged; a read that migrated or
    /// reconciled issues writes the result back at once, so it happens once.
    /// Readers share an immutable snapshot. Only copy the fields a caller returns or changes.
    pub(super) fn read(&self, inner: &mut Inner) -> Result<Arc<Stored>, StoreError> {
        let (stamp, settled) = self.stamps();
        if let Some((kept, stored)) = &inner.cache {
            if *kept == stamp {
                return Ok(stored.clone());
            }
        }
        inner.cache = None;
        let stored = Arc::new(self.read_file(inner, None));
        if inner.pending_write {
            inner.pending_write = false;
            self.write(inner, &stored)?;
            return Ok(stored);
        }
        if settled {
            inner.cache = Some((stamp, stored.clone()));
        }
        Ok(stored)
    }

    /// The two files as stored: from disk, or from the text this store just wrote.
    fn read_file(&self, inner: &mut Inner, texts: Option<(&str, &str)>) -> Stored {
        let main = match texts {
            Some((main, _)) => Some(Cow::Borrowed(main)),
            None => read_text(&self.main_file).map(Cow::Owned),
        };
        let issues_text = texts.map(|(_, issues)| issues);
        if let Some(stored) = main.as_deref().and_then(js::parse).and_then(|raw| self.stored_from(inner, &raw, issues_text)) {
            return stored;
        }
        // No super.json (or none readable): issues.json still holds the issues.
        let (issues, issue_keys) = self.read_issues(inner, &Map::new(), issues_text);
        Stored { issues, issue_keys, ..Stored::default() }
    }

    /// super.json's value as Stored; None where TypeScript's read throws (null, a null log entry).
    fn stored_from(&self, inner: &mut Inner, raw: &Value, issues_text: Option<&str>) -> Option<Stored> {
        if raw.is_null() {
            return None;
        }
        let empty = Map::new();
        let raw = raw.as_object().unwrap_or(&empty);
        let list = |k: &str| raw.get(k).and_then(Value::as_array);
        let log = match list("log") {
            Some(items) => items.iter().map(migrate_action).collect::<Result<Vec<_>, ()>>().ok()?,
            None => Vec::new(),
        };
        let auto_spend = raw.get("autoSpend").filter(|s| model::truthy(Some(s)) && num(s.get("usd")).is_some() && string(s.get("day")).is_some()).cloned();
        let (issues, issue_keys) = self.read_issues(inner, raw, issues_text);
        Some(Stored {
            asks: list("asks").cloned().unwrap_or_default(),
            log,
            wakes: list("wakes").map(|w| w.iter().filter(|n| n.is_number()).cloned().collect()).unwrap_or_default(),
            auto_spend,
            brief_day: string(raw.get("briefDay")).map(str::to_string),
            issues,
            issue_keys,
            routines: list("routines").map(|r| r.iter().filter(|r| valid_routine(r)).cloned().collect()).unwrap_or_default(),
        })
    }

    /// The issues (ACH-D41): issues.json's list, reconciled with super.json's old-format copy when an
    /// older build changed it, or migrated from it on the first start.
    fn read_issues(&self, inner: &mut Inner, raw: &Map<String, Value>, text: Option<&str>) -> (Vec<Issue>, Map<String, Value>) {
        let file = self.read_issues_file(text);
        let raw_keys = raw.get("issueKeys").filter(|v| v.is_object() || v.is_array()).map(sanitize_counters);
        let mut counters = max_counters(&[file.as_ref().map(|f| &f.issue_keys), raw_keys.as_ref()]);
        let issues2 = raw.get("issues2");
        let legacy_raw = stored_issues(raw);
        let legacy_changed = match (&file, legacy_raw) {
            (Some(f), Some(list)) => f.legacy != legacy_stamp(list),
            _ => false,
        };
        // Most reads see a matching pair. Transfer the validated issues without building
        // a second backlog or migrating either of the two legacy arrays.
        let has_file = file.is_some();
        let cut_short = file.as_ref().is_some_and(|f| string(raw.get("issuesWrite")).is_some_and(|w| Some(w) != f.write.as_deref()));
        let current = match file {
            Some(f) if legacy_raw.is_some() && !legacy_changed && issues2.is_none() => return (f.issues, counters),
            Some(f) => Some(f.issues),
            None => issues2.and_then(Value::as_array).map(|items| items.iter().filter(|i| valid_issue(i)).map(as_issue).collect()),
        };
        let legacy: Option<Vec<Issue>> = legacy_raw.and_then(Value::as_array).map(|list| {
            let mut old: Vec<Issue> = list.iter().filter(|o| model::is_legacy_issue(o)).map(as_issue).collect();
            old.sort_by(|a, b| js::cmp(js::to_number(a.get("createdAt")) - js::to_number(b.get("createdAt"))));
            old
        });
        let in_use: Vec<String> = current.iter().flatten().filter_map(|i| string(i.get("key")).map(str::to_string)).chain(legacy.iter().flatten().filter_map(|o| valid_key(o.get("key")).map(str::to_string))).collect();
        counters = max_counters(&[Some(&counters), Some(&counters_of(in_use.iter().map(String::as_str)))]);
        let mut given: HashSet<String> = current.iter().flatten().filter_map(|i| string(i.get("key")).map(str::to_string)).collect();
        let key_for = |old: &Issue| -> String {
            if let Some(key) = valid_key(old.get("key")) {
                if !given.contains(key) {
                    given.insert(key.to_string());
                    return key.to_string();
                }
            }
            let (key, next) = next_issue_key(&self.code(old.get("projectId")), &counters, &given);
            counters = next;
            given.insert(key.clone());
            key
        };
        // super.json says this build saved it but issues.json is from an earlier save: cut short.
        let why = if cut_short { "Recovered after a save was cut short." } else { "Changed by an older PodCode build." };
        let issues = order_issues(&model::reconcile_issues(current.clone(), legacy, key_for, self.env.now_ms(), why));
        let as_text = |list: &Option<Vec<Issue>>| list.as_ref().map_or_else(|| "null".to_string(), |l| stringify(&Value::Array(l.iter().cloned().map(Value::Object).collect())));
        let changed = !has_file
            || issues2.is_some()
            || as_text(&Some(issues.clone())) != as_text(&current)
            || legacy_changed;
        if changed && (has_file || !issues.is_empty() || legacy_raw.is_some() || issues2.is_some()) {
            inner.pending_write = true;
        }
        (issues, counters)
    }

    /// issues.json (or `text`, as just written), or None when there is none yet. A file that cannot
    /// be read is set aside, never overwritten.
    fn read_issues_file(&self, text: Option<&str>) -> Option<IssuesFile> {
        let text = match text {
            Some(t) => Cow::Borrowed(t),
            None => Cow::Owned(read_text(&self.issues_file)?),
        };
        let parsed = js::parse(&text).and_then(|raw| {
            let Value::Object(mut raw) = raw else { return None };
            let Value::Array(items) = js::remove(&mut raw, "issues")? else { return None };
            let issues = items.into_iter().filter(valid_issue).filter_map(|v| match v {
                Value::Object(issue) => Some(with_valid_claim(issue)),
                _ => None,
            }).collect();
            let issue_keys = raw.get("issueKeys").filter(|v| v.is_object() || v.is_array()).map(sanitize_counters).unwrap_or_default();
            Some(IssuesFile { issues, issue_keys, legacy: string(raw.get("legacy")).unwrap_or("").to_string(), write: string(raw.get("write")).map(str::to_string) })
        });
        if parsed.is_none() {
            let aside = self.issues_file.with_file_name(format!("issues.json.unreadable-{}", js::number_string(self.env.now_ms())));
            if std::fs::rename(&self.issues_file, &aside).is_ok() {
                eprintln!("[super] issues.json could not be read; kept as {}", aside.file_name().and_then(|n| n.to_str()).unwrap_or(""));
            }
        }
        parsed
    }

    /// Both files, from `stored`: super.json first, then issues.json.
    pub(super) fn write(&self, inner: &mut Inner, stored: &Stored) -> Result<(), StoreError> {
        self.write_issues(inner, stored, stored.issues.clone(), &stored.issue_keys)
    }

    /// Issue mutations already own their replacement list. Sort it in place and borrow the rest
    /// of the snapshot instead of cloning the old backlog just to replace it.
    pub(super) fn write_issues(&self, inner: &mut Inner, stored: &Stored, issues: Vec<Issue>, keys: &Map<String, Value>) -> Result<(), StoreError> {
        let answered = |a: &Value| -> Result<bool, StoreError> {
            if a.is_null() {
                return Err(StoreError::new(500, "Cannot read properties of null (reading 'answeredAt')"));
            }
            Ok(a.get("answeredAt").is_some())
        };
        let mut open = Vec::new();
        let mut closed = Vec::new();
        for ask in &stored.asks {
            if answered(ask)? { closed.push(ask.clone()) } else { open.push(ask.clone()) }
        }
        closed.truncate(ASKS_KEPT.saturating_sub(open.len()));
        let mut asks = open;
        asks.extend(closed);
        asks.sort_by(|a, b| js::cmp(js::to_number(b.get("createdAt")) - js::to_number(a.get("createdAt"))));
        let issues = order_owned_issues(issues);
        let legacy = Value::Array(issues.iter().map(model::legacy_issue).collect());
        let digest = legacy_stamp(&legacy);
        let save: String = self.env.uuid().chars().take(8).collect();
        let mut next = Map::new();
        set(&mut next, "asks", Value::Array(asks));
        set(&mut next, "log", Value::Array(stored.log.iter().take(LOG_KEPT).cloned().collect()));
        set(&mut next, "wakes", Value::Array(stored.wakes[stored.wakes.len().saturating_sub(WAKES_KEPT)..].to_vec()));
        if let Some(spend) = stored.auto_spend.as_ref().filter(|s| model::truthy(Some(s))) {
            set(&mut next, "autoSpend", spend.clone());
        }
        if let Some(day) = stored.brief_day.as_ref().filter(|d| !d.is_empty()) {
            set(&mut next, "briefDay", Value::from(day.clone()));
        }
        set(&mut next, "issues", legacy.clone());
        set(&mut next, "goals", legacy);
        set(&mut next, "issueKeys", Value::Object(keys.clone()));
        set(&mut next, "issuesWrite", Value::from(save.clone()));
        set(&mut next, "routines", Value::Array(stored.routines.clone()));
        let mut main = stringify(&Value::Object(next));
        main.push('\n');
        let mut file = Map::new();
        set(&mut file, "issues", Value::Array(issues.into_iter().map(Value::Object).collect()));
        set(&mut file, "issueKeys", Value::Object(keys.clone()));
        set(&mut file, "legacy", Value::from(digest));
        set(&mut file, "write", Value::from(save));
        let mut issues_text = stringify(&Value::Object(file));
        issues_text.push('\n');
        inner.cache = None;
        let main_stamp = write_text(&self.main_file, &main)?;
        let issues_stamp = write_text(&self.issues_file, &issues_text)?;
        // What a read of the two files gives, from the text just written: the next read needs neither
        // the disk nor a wait for the racy window.
        let written = Arc::new(self.read_file(inner, Some((&main, &issues_text))));
        if inner.pending_write {
            inner.pending_write = false;
            return Ok(());
        }
        inner.cache = Some((format!("{main_stamp}|{issues_stamp}"), written));
        Ok(())
    }
}
