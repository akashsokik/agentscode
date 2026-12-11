//! The Work files' writer (ACH-457, R13 gate g2b): server/work.ts `MergeRecords` (work/merges.json and
//! issue-links/fast-forwards.json) and server/workOwners.ts `WorkOwners` (work/owners.json), as
//! TypeScript keeps them. Under `"core": "rust"` the core is these files' only writer. Under
//! `"core": "ts"` TypeScript is, and nothing here runs.
//!
//! Each store reads its file once and then keeps it in memory, the way TypeScript does. It writes the
//! whole file as `JSON.stringify(data, null, 2)` to `<file>.tmp` and renames it into place. Its
//! quirks are TypeScript's and are kept on purpose, because the files must stay byte-identical:
//! - Reading a project's owners adds an empty entry for it. That entry is written with the next save
//!   that has something to write.
//! - Trimming commits past the limit does not mark the file changed.
//! - Records are sorted by `at` with a stable sort, and an `at` that is not a number counts as equal.
//!
//! Where TypeScript would throw (a TypeError on a malformed file), these return `Err` with the message,
//! and the build turns it into the project's error row as TypeScript's catch does. They are checked
//! against TypeScript by testdata/work-writer (work_writer_tests.rs).

use crate::work::{truthy, worktrees::ownable};
use podcode_core::js;
use serde_json::{json, Map, Value};
use std::collections::HashSet;
use std::path::{Path, PathBuf};

/// What TypeScript would have thrown, as its message.
pub type Thrown = String;

/// `JSON.parse(fs.readFileSync(file, 'utf8'))` when it gives an object (not an array), else `{}`.
fn read_object(file: &Path) -> Map<String, Value> {
    let Ok(bytes) = std::fs::read(file) else { return Map::new() };
    match js::parse(&String::from_utf8_lossy(&bytes)) {
        Some(Value::Object(map)) => map,
        _ => Map::new(),
    }
}

/// `fs.mkdirSync(dirname, { recursive: true })`, then the text to `<file>.tmp`, renamed into place.
fn write_atomic(file: &Path, data: &Map<String, Value>) -> std::io::Result<()> {
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let mut tmp = file.as_os_str().to_owned();
    tmp.push(".tmp");
    let tmp = PathBuf::from(tmp);
    std::fs::write(&tmp, js::stringify_pretty(&Value::Object(data.clone())))?;
    std::fs::rename(&tmp, file)
}

/// `array.sort((a, b) => a.at - b.at)` as V8 sorts. With two or more records, a null one throws
/// (`null.at`) and leaves the array as it was, since V8 sorts a copy and writes it back.
/// - Every `at` a finite number: the comparator is consistent, so any stable sort gives V8's order.
/// - Otherwise NaN reads as equal and the order depends on the algorithm. Here that is V8's TimSort
///   for an array under 64 (one run found, then binary insertion), which is the whole of TimSort at
///   that size. Longer lists use the same steps, an approximation that TypeScript's own files (whose
///   `at` is always a number) never reach.
fn sort_by_at(list: &mut [Value]) -> Result<(), Thrown> {
    if list.len() < 2 {
        return Ok(());
    }
    if list.iter().any(Value::is_null) {
        return Err("Cannot read properties of null (reading 'at')".into());
    }
    let mut items: Vec<(f64, Value)> = list.iter_mut().map(|v| (js::to_number(v.get("at")), std::mem::take(v))).collect();
    if items.iter().all(|(at, _)| at.is_finite()) {
        items.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));
    } else {
        v8_short_sort(&mut items);
    }
    for (slot, (_, value)) in list.iter_mut().zip(items) {
        *slot = value;
    }
    Ok(())
}

/// V8's TimSort below 64 elements: CountAndMakeRun (a strictly descending run is reversed), then
/// BinaryInsertionSort; the comparator's NaN counts as 0.
fn v8_short_sort(items: &mut [(f64, Value)]) {
    let compare = |a: f64, b: f64| {
        let d = a - b;
        if d.is_nan() { 0.0 } else { d }
    };
    let n = items.len();
    let descending = compare(items[1].0, items[0].0) < 0.0;
    let mut run = 2;
    while run < n {
        let order = compare(items[run].0, items[run - 1].0);
        if (descending && order >= 0.0) || (!descending && order < 0.0) {
            break;
        }
        run += 1;
    }
    if descending {
        items[..run].reverse();
    }
    for start in run..n {
        let (mut left, mut right) = (0, start);
        while left < right {
            let mid = left + ((right - left) >> 1);
            if compare(items[start].0, items[mid].0) < 0.0 { right = mid } else { left = mid + 1 }
        }
        items[left..=start].rotate_right(1);
    }
}

/// merge's loop over one list: new records go last, known ones are filled in, in place (so what
/// happened before a throw stays done, as in TypeScript). Whether anything changed.
fn merge_into(list: &mut Vec<Value>, found: &[Value]) -> Result<bool, Thrown> {
    let mut changed = false;
    for record in found {
        let hash = record.get("hash");
        let mut at = None;
        for (i, r) in list.iter().enumerate() {
            if r.is_null() {
                return Err("Cannot read properties of null (reading 'hash')".into());
            }
            if r.get("hash").is_some() && r.get("hash") == hash {
                at = Some(i);
                break;
            }
        }
        let Some(i) = at else {
            list.push(record.clone());
            changed = true;
            continue;
        };
        let Value::Object(known) = &mut list[i] else { continue };
        for key in ["reviewer", "conversationId"] {
            let theirs = record.get(key).filter(|v| truthy(v));
            if let (false, Some(value)) = (known.get(key).is_some_and(truthy), theirs) {
                js::set(known, key, value.clone());
                changed = true;
            }
        }
        if length_is_zero(known.get("refs"))? && !length_is_zero(record.get("refs"))? {
            js::set(known, "refs", record.get("refs").cloned().unwrap_or(Value::Null));
            changed = true;
        }
    }
    Ok(changed)
}

/// `value.length` read for a truthiness check (`!known.refs.length`): an array's or a string's,
/// undefined (so falsy) for anything else, and a TypeError for undefined or null.
fn length_is_zero(value: Option<&Value>) -> Result<bool, Thrown> {
    match value {
        None | Some(Value::Null) => Err("Cannot read properties of undefined (reading 'length')".into()),
        Some(Value::Array(items)) => Ok(items.is_empty()),
        Some(Value::String(s)) => Ok(s.is_empty()),
        Some(_) => Ok(true),
    }
}

/// server/work.ts `MergeRecords`: one file of records by repository root.
pub struct MergeRecords {
    file: PathBuf,
    data: Option<Map<String, Value>>,
}

impl MergeRecords {
    /// `new MergeRecords(dir, filename)`: work/merges.json, or issue-links/fast-forwards.json.
    pub fn new(dir: &Path, filename: &str) -> Self {
        MergeRecords { file: dir.join(filename), data: None }
    }

    fn load(&mut self) -> &mut Map<String, Value> {
        let file = &self.file;
        self.data.get_or_insert_with(|| read_object(file))
    }

    /// `list(repo)`: a copy of the repository's records (none when it has no entry).
    pub fn list(&mut self, repo: &str) -> Result<Vec<Value>, Thrown> {
        match self.load().get(repo) {
            None | Some(Value::Null) => Ok(Vec::new()),
            Some(Value::Array(items)) => Ok(items.clone()),
            // A spread of a string: its code points.
            Some(Value::String(s)) => Ok(s.chars().map(|c| Value::String(c.to_string())).collect()),
            Some(_) => Err("this.load()[repo] is not iterable".into()),
        }
    }

    /// `coreSnapshot()`: every record, as held now.
    pub fn snapshot(&mut self) -> Value {
        Value::Object(self.load().clone())
    }

    /// `merge(repo, found)`: add records not seen before (by merge hash), and fill in a reviewer, a task
    /// or refs found later. Writes the file only when something changed.
    pub fn merge(&mut self, repo: &str, found: &[Value]) -> Result<(), Thrown> {
        let file = self.file.clone();
        let data = self.load();
        match data.get_mut(repo) {
            // The stored list itself: pushes and fills stay even when the sort throws.
            Some(Value::Array(list)) => {
                if !merge_into(list, found)? {
                    return Ok(());
                }
                sort_by_at(list)?;
            }
            // `data[repo] ?? []`: a new list, kept only once sorted.
            None | Some(Value::Null) => {
                let mut list = Vec::new();
                if !merge_into(&mut list, found)? {
                    return Ok(());
                }
                sort_by_at(&mut list)?;
                js::set(data, repo, Value::Array(list));
            }
            // `list.find` throws only when there is a record to look for.
            Some(_) if found.is_empty() => return Ok(()),
            Some(_) => return Err("list.find is not a function".into()),
        }
        write_atomic(&file, data).map_err(|e| e.to_string())
    }
}

/// An agent as an owner: `{ agentId, name }`.
#[derive(Clone, Debug, PartialEq)]
pub struct Owner {
    pub agent_id: String,
    pub name: String,
}

/// server/workOwners.ts `WorkOwners`: who owns each branch and commit (ACH-D34), by project.
pub struct WorkOwners {
    file: Option<PathBuf>,
    data: Option<Map<String, Value>>,
    dirty: bool,
    /// At most this many commits and reflog entries are kept per project.
    pub limit: usize,
}

impl WorkOwners {
    /// `new WorkOwners(dir)`: work/owners.json under `dir`, or in memory only with None.
    pub fn new(dir: Option<&Path>) -> Self {
        WorkOwners { file: dir.map(|d| d.join("owners.json")), data: None, dirty: false, limit: 5_000 }
    }

    fn load(&mut self) -> &mut Map<String, Value> {
        let file = &self.file;
        self.data.get_or_insert_with(|| file.as_deref().map(read_object).unwrap_or_default())
    }

    /// `project(id)`: the project's entry, made (`??=`) with its three parts when missing or null.
    fn project(&mut self, project_id: &str) -> Result<&mut Map<String, Value>, Thrown> {
        let data = self.load();
        if data.get(project_id).is_none_or(Value::is_null) {
            js::set(data, project_id, json!({ "branches": {}, "commits": {}, "seen": [] }));
        }
        let Some(Value::Object(p)) = data.get_mut(project_id) else {
            return Err("Cannot create property 'branches' on a project entry that is not an object".into());
        };
        for (key, empty) in [("branches", json!({})), ("commits", json!({})), ("seen", json!([]))] {
            if p.get(key).is_none_or(Value::is_null) {
                js::set(p, key, empty);
            }
        }
        Ok(p)
    }

    fn part<'a>(p: &'a mut Map<String, Value>, key: &str) -> Result<&'a mut Map<String, Value>, Thrown> {
        match p.get_mut(key) {
            Some(Value::Object(map)) => Ok(map),
            _ => Err(format!("Cannot create property on {key}: it is not an object")),
        }
    }

    fn seen_list(p: &mut Map<String, Value>) -> Result<&mut Vec<Value>, Thrown> {
        match p.get_mut("seen") {
            Some(Value::Array(items)) => Ok(items),
            _ => Err("p.seen is not an array".into()),
        }
    }

    /// `coreSnapshot()`: null while something is unsaved.
    pub fn snapshot(&mut self) -> Value {
        if self.dirty {
            return Value::Null;
        }
        Value::Object(self.load().clone())
    }

    /// `noteBranch(projectId, branch, owner, at)`: an agent has this branch checked out in its own folder.
    pub fn note_branch(&mut self, project_id: &str, branch: Option<&str>, owner: &Owner, at: f64) -> Result<(), Thrown> {
        let Some(branch) = branch.filter(|b| ownable(b)) else { return Ok(()) };
        let p = self.project(project_id)?;
        let branches = Self::part(p, "branches")?;
        if let Some(known) = branches.get(branch).filter(|k| truthy(k)) {
            if known.get("agentId").and_then(Value::as_str) == Some(owner.agent_id.as_str()) && known.get("name").and_then(Value::as_str) == Some(owner.name.as_str()) {
                return Ok(());
            }
        }
        js::set(branches, branch, json!({ "agentId": owner.agent_id, "name": owner.name, "at": js::js_num(at) }));
        self.dirty = true;
        Ok(())
    }

    /// `branchOwner(projectId, branch, asOf)`: the recorded owner; with `as_of`, only one recorded by then.
    pub fn branch_owner(&mut self, project_id: &str, branch: &str, as_of: Option<f64>) -> Result<Option<Value>, Thrown> {
        let p = self.project(project_id)?;
        let known = match p.get("branches") {
            Some(Value::Object(map)) => map.get(branch).cloned(),
            _ => None,
        };
        let Some(known) = known.filter(truthy) else { return Ok(None) };
        if as_of.is_some_and(|as_of| js::to_number(known.get("at")) > as_of) {
            return Ok(None);
        }
        // `{ agentId: known.agentId, name: known.name }`: a field the record lacks is left out.
        let mut owner = Map::new();
        for key in ["agentId", "name"] {
            if let Some(value) = known.get(key) {
                owner.insert(key.to_string(), value.clone());
            }
        }
        Ok(Some(Value::Object(owner)))
    }

    /// `noteCommits(projectId, hashes, owner)`: these commits are the owner's unless already someone's.
    /// Past the limit the oldest go, without marking the file changed (as TypeScript does).
    pub fn note_commits(&mut self, project_id: &str, hashes: &[String], owner: &Owner) -> Result<(), Thrown> {
        let limit = self.limit;
        let p = self.project(project_id)?;
        let commits = Self::part(p, "commits")?;
        let mut dirty = false;
        for hash in hashes {
            if hash.is_empty() || commits.get(hash).is_some_and(truthy) {
                continue;
            }
            js::set(commits, hash, json!({ "agentId": owner.agent_id, "name": owner.name }));
            dirty = true;
        }
        let keys: Vec<String> = js::ordered(commits).into_iter().map(|(k, _)| k.clone()).collect();
        if keys.len() > limit {
            for old in &keys[..keys.len() - limit] {
                js::remove(commits, old);
            }
        }
        self.dirty |= dirty;
        Ok(())
    }

    /// `commitOwner(projectId, hash)`: the commit's owner record as stored, if any.
    pub fn commit_owner(&mut self, project_id: &str, hash: &str) -> Result<Option<Value>, Thrown> {
        let p = self.project(project_id)?;
        Ok(match p.get("commits") {
            Some(Value::Object(map)) => map.get(hash).cloned(),
            _ => None,
        })
    }

    /// `seenSet(projectId)`: the reflog entries already read.
    pub fn seen_set(&mut self, project_id: &str) -> Result<HashSet<String>, Thrown> {
        let p = self.project(project_id)?;
        let seen = Self::seen_list(p)?;
        Ok(seen.iter().filter_map(|v| v.as_str().map(str::to_string)).collect())
    }

    /// `markSeen(projectId, entries)`: entries not seen before go last; the oldest past the limit go.
    pub fn mark_seen(&mut self, project_id: &str, entries: &[String]) -> Result<(), Thrown> {
        let limit = self.limit;
        let p = self.project(project_id)?;
        let seen = Self::seen_list(p)?;
        let fresh: Vec<Value> = entries.iter().filter(|e| !seen.iter().any(|s| s.as_str() == Some(e.as_str()))).map(|e| Value::String(e.clone())).collect();
        if fresh.is_empty() {
            return Ok(());
        }
        seen.extend(fresh);
        if seen.len() > limit {
            let extra = seen.len() - limit;
            seen.drain(..extra);
        }
        self.dirty = true;
        Ok(())
    }

    /// `save()`: write what changed (atomically), if anything did.
    pub fn save(&mut self) -> std::io::Result<()> {
        let (true, Some(data), Some(file)) = (self.dirty, self.data.as_ref(), self.file.as_ref()) else { return Ok(()) };
        write_atomic(file, data)?;
        self.dirty = false;
        Ok(())
    }
}

/// The three Work files of one data dir, as WorkService holds them (`records`, `issueRecords`, `owners`).
pub struct Writer {
    pub merges: MergeRecords,
    pub forwards: MergeRecords,
    pub owners: WorkOwners,
}

impl Writer {
    pub fn new(data_dir: &Path) -> Writer {
        Writer {
            merges: MergeRecords::new(&data_dir.join("work"), "merges.json"),
            forwards: MergeRecords::new(&data_dir.join("issue-links"), "fast-forwards.json"),
            owners: WorkOwners::new(Some(&data_dir.join("work"))),
        }
    }
}

/// server/work.ts `taskRefs(task)`: the ids a task's own words name, not the "Decisions in force"
/// list a lead appends; at most three, each once. The task splits at `/\n\s*\n|\n(?=Decisions in force)/`.
pub fn task_refs(task: &str) -> Vec<String> {
    let chars: Vec<(usize, char)> = task.char_indices().collect();
    let mut parts = Vec::new();
    let (mut start, mut i) = (0, 0);
    while i < chars.len() {
        let (at, c) = chars[i];
        if c != '\n' {
            i += 1;
            continue;
        }
        // `\n\s*\n`, greedy: the last newline in the whitespace run after this one.
        let mut j = i + 1;
        let mut last_newline = None;
        while j < chars.len() && js::is_space(chars[j].1) {
            if chars[j].1 == '\n' {
                last_newline = Some(j);
            }
            j += 1;
        }
        if let Some(end) = last_newline {
            parts.push(&task[start..at]);
            let next = chars.get(end + 1).map_or(task.len(), |(p, _)| *p);
            start = next;
            i = end + 1;
        } else if task[at + 1..].starts_with("Decisions in force") {
            parts.push(&task[start..at]);
            start = at + 1;
            i += 1;
        } else {
            i += 1;
        }
    }
    parts.push(&task[start..]);
    // `/^\s*Decisions in force/i`: without the u flag only ASCII letters fold, so this is ASCII's.
    let lead = "decisions in force";
    let own: Vec<&str> = parts
        .into_iter()
        .filter(|part| {
            let rest = part.trim_start_matches(js::is_space);
            !(rest.len() >= lead.len() && rest.is_char_boundary(lead.len()) && rest[..lead.len()].eq_ignore_ascii_case(lead))
        })
        .collect();
    let mut out: Vec<String> = Vec::new();
    for id in podcode_core::ref_mentions::find_ref_ids(&own.join("\n")) {
        if !out.contains(&id) {
            out.push(id);
        }
    }
    out.truncate(3);
    out
}

#[cfg(test)]
#[path = "work_writer_tests.rs"]
mod tests;
