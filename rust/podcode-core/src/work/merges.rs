//! ACH-354 (R5e): merges in the Work view, from server/work.ts. The records TypeScript keeps in
//! work/merges.json and issue-links/fast-forwards.json are read as they are; this slice never writes
//! them. Whenever `captureMerges` would add a record or fill one in, or `captureOwners` would credit a
//! merge's commits in work/owners.json, the project is declined and TypeScript builds it (and writes);
//! the next build finds nothing to write and Rust answers it.
//!
//! Ported read-only: the records' place on main now (`mapped`), their evidence (main, content,
//! backup), the branches each record holds (`mergedBranches`), `pushed`, and the merged list.

use super::worktrees::{review, Live};
use crate::core_runtime::work_writer::{Owner, WorkOwners};
use podcode_core::js;
use super::*;
use std::collections::HashMap;

/// One stored record. `value` is the object as stored, so names, refs and `at` keep their bytes.
#[derive(Clone)]
pub struct Record {
    pub value: Value,
    pub hash: String,
    pub tree: Option<String>,
    pub tip: String,
    pub fast_forward: bool,
    pub parent: Option<String>,
    pub branch: String,
    pub at: f64,
    pub names: Vec<String>,
}

impl Record {
    fn parse(value: &Value) -> Result<Record, Declined> {
        let field = |k: &str| value.get(k).and_then(Value::as_str).map(str::to_string);
        let truthy_str = |k: &str| field(k).filter(|s| !s.is_empty());
        let (Some(hash), Some(tip), Some(branch)) = (field("hash"), field("tip"), field("branch")) else {
            return decline("a merge record without hash, tip or branch strings");
        };
        let Some(at) = value.get("at").and_then(Value::as_f64) else { return decline("a merge record whose `at` is not a number") };
        let names = match value.get("names") {
            Some(Value::Array(list)) => list.iter().map(|n| n.as_str().map(str::to_string)).collect::<Option<Vec<_>>>(),
            _ => None,
        };
        let Some(names) = names else { return decline("a merge record whose names are not strings") };
        if !value.get("refs").is_some_and(Value::is_array) {
            return decline("a merge record without a refs list");
        }
        Ok(Record { value: value.clone(), hash, tree: truthy_str("tree"), tip, fast_forward: value.get("fastForward").is_some_and(truthy), parent: truthy_str("parent"), branch, at, names })
    }
    fn reviewer(&self) -> Option<&Value> {
        self.value.get("reviewer").filter(|v| truthy(v))
    }
    fn conversation(&self) -> Option<&Value> {
        self.value.get("conversationId").filter(|v| truthy(v))
    }
}

fn stored(file: &Value, root: &str, which: &str) -> Result<Vec<Record>, Declined> {
    match file.get(root) {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(list)) => list.iter().map(Record::parse).collect(),
        Some(_) => decline(format!("{which} holds no list for this repository")),
    }
}

/// `/^merge ([^:\s]+):/` on a reflog subject: the branch, unless it is the default branch or a remote one.
pub(super) fn merged_branch<'a>(what: &'a str, default_branch: &str) -> Option<&'a str> {
    let rest = what.strip_prefix("merge ")?;
    let len = rest.find(|c: char| c == ':' || js_space(c)).unwrap_or(rest.len());
    if len == 0 || !rest[len..].starts_with(':') {
        return None;
    }
    let branch = &rest[..len];
    (branch != default_branch && !["origin/", "upstream/", "refs/remotes/"].iter().any(|p| branch.starts_with(p))).then_some(branch)
}

/// `/@\{(\d+)\}/` times 1000, as captureMerges and reflogMerges read the entry's time.
fn selector_ms(selector: &str) -> f64 {
    let Some(start) = selector.find("@{") else { return 0.0 };
    let digits: String = selector[start + 2..].chars().take_while(char::is_ascii_digit).collect();
    if digits.is_empty() || !selector[start + 2 + digits.len()..].starts_with('}') {
        return 0.0;
    }
    digits.parse::<f64>().unwrap_or(0.0) * 1000.0
}

/// `captureMerges` without its writes: the records it would return (TypeScript's stored lists, normal
/// then fast-forwards), or Declined when it would write either file first.
pub(super) async fn capture(reflog: &GitResult, facts: &Facts<'_>, root: &str, default_branch: &str, cwd: &Path, live: Option<&Live>) -> Result<Vec<Record>, Declined> {
    let normal = stored(facts.merges, root, "work/merges.json")?;
    let forwards = stored(facts.forwards, root, "issue-links/fast-forwards.json")?;
    let entries: Vec<&str> = reflog.out.split('\n').collect();
    for line in &entries {
        let mut parts = line.split('\x1f');
        let (hash, _selector, what) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""), parts.next().unwrap_or(""));
        let Some(branch) = merged_branch(what, default_branch) else { continue };
        if hash.is_empty() {
            continue;
        }
        let fast_forward = what.to_lowercase().contains("fast-forward");
        let known = if fast_forward { &forwards } else { &normal }.iter().find(|r| r.hash == hash);
        if let Some(known) = known {
            // MergeRecords.merge fills a reviewer, a task or refs found later: a write.
            let Some(live) = live else { return decline("a known merge record needs the live messages") };
            let (reviewer, _reviewing, conversation, refs) = review(branch, live);
            let refs_empty = known.value.get("refs").and_then(Value::as_array).is_some_and(Vec::is_empty);
            if (known.reviewer().is_none() && reviewer.is_some_and(|r| !r.is_empty()))
                || (known.conversation().is_none() && conversation.is_some_and(|c| !c.is_empty()))
                || (refs_empty && !refs.is_empty())
            {
                return decline("captureMerges would fill in a merge record");
            }
            continue;
        }
        // Not known: TypeScript records it unless git cannot read it (then it skips it, every time).
        let saved = if fast_forward { normal.iter().find(|r| r.hash == hash) } else { None };
        let readable = match saved {
            Some(saved) => saved.tree.is_some(),
            None => {
                let parts = run(&["log", "-1", "--format=%T%x1f%P%x1f%s", hash], cwd).await?;
                if !parts.ok {
                    false
                } else {
                    let fields: Vec<&str> = js_trim(&parts.out).split('\x1f').collect();
                    let tree = fields.first().copied().unwrap_or("");
                    let tip = if fast_forward { hash } else { fields.get(1).and_then(|p| p.split(' ').nth(1)).unwrap_or("") };
                    !tree.is_empty() && !tip.is_empty()
                }
            }
        };
        if readable {
            return decline("captureMerges would record a new merge");
        }
    }
    Ok(normal.into_iter().chain(forwards).collect())
}

/// `list.find(r => r.hash === hash)` on a stored list: a null before the match throws in TypeScript.
fn find_hash<'a>(list: &'a [Value], hash: &str) -> Result<Option<&'a Value>, Declined> {
    for r in list {
        if r.is_null() {
            return decline("Cannot read properties of null (reading 'hash')");
        }
        if r.get("hash").and_then(Value::as_str) == Some(hash) {
            return Ok(Some(r));
        }
    }
    Ok(None)
}

/// `captureMerges` with its writes (ACH-457, the core as the Work files' writer): each merge into the
/// default branch that the reflog has, as a record built in TypeScript's key order, merged into
/// work/merges.json (fast-forwards into issue-links/fast-forwards.json). Gives every record of the
/// repository after that, normal then fast-forwards.
pub(super) async fn record(reflog: &GitResult, writes: &mut Writes<'_>, root: &str, default_branch: &str, cwd: &Path, live: &Live) -> Result<Vec<Record>, Declined> {
    let thrown = |e: String| Declined(e);
    let normal = writes.writer.merges.list(root).map_err(thrown)?;
    let forwards = writes.writer.forwards.list(root).map_err(thrown)?;
    let known_ref = writes.known_ref;
    let entries: Vec<&str> = reflog.out.split('\n').collect();
    let mut found: Vec<Value> = Vec::new();
    for (index, line) in entries.iter().enumerate() {
        let mut parts = line.split('\x1f');
        let (hash, selector, what) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""), parts.next().unwrap_or(""));
        let Some(branch) = merged_branch(what, default_branch) else { continue };
        if hash.is_empty() {
            continue;
        }
        // /Fast-forward/i: an ASCII pattern, so only ASCII letters fold.
        let fast_forward = what.to_ascii_lowercase().contains("fast-forward");
        let at = selector_ms(selector);
        let (reviewer, _reviewing, conversation, task_refs) = review(branch, live);
        let reviewer = reviewer.filter(|r| !r.is_empty());
        let conversation = conversation.filter(|c| !c.is_empty());
        if let Some(known) = find_hash(if fast_forward { &forwards } else { &normal }, hash)? {
            // { ...known, ...forwardFlag, refs, reviewer?, conversationId? }: what the messages say now.
            let mut rec = known.as_object().cloned().unwrap_or_default();
            if fast_forward {
                js::set(&mut rec, "fastForward", json!(true));
            }
            js::set(&mut rec, "refs", json!(task_refs.iter().filter(|r| known_ref(r)).collect::<Vec<_>>()));
            if let Some(reviewer) = &reviewer {
                js::set(&mut rec, "reviewer", json!(reviewer));
            }
            if let Some(conversation) = &conversation {
                js::set(&mut rec, "conversationId", json!(conversation));
            }
            found.push(Value::Object(rec));
            continue;
        }
        // Restoring a known merge by a fast-forward reuses its tree and subject, with no Git read.
        let saved = if fast_forward { find_hash(&normal, hash)? } else { None };
        let (tree, parents, subject) = match saved {
            Some(saved) => {
                let subject = match saved.get("subject") {
                    None | Some(Value::Null) => String::new(),
                    Some(Value::String(s)) => s.clone(),
                    Some(_) => return decline("a saved merge record whose subject is not a string"),
                };
                (saved.get("tree").cloned().unwrap_or(Value::Null), String::new(), subject)
            }
            None => {
                let parts = run(&["log", "-1", "--format=%T%x1f%P%x1f%s", hash], cwd).await?;
                if !parts.ok {
                    continue;
                }
                let fields: Vec<&str> = js_trim(&parts.out).split('\x1f').collect();
                (json!(fields.first().copied().unwrap_or("")), fields.get(1).copied().unwrap_or("").to_string(), fields.get(2).copied().unwrap_or("").to_string())
            }
        };
        let tip = if fast_forward { Some(hash.to_string()) } else { parents.split(' ').nth(1).map(str::to_string) };
        let Some(tip) = tip.filter(|t| !t.is_empty() && truthy(&tree)) else { continue };
        let mut refs: Vec<String> = Vec::new();
        for id in task_refs.iter().cloned().chain(podcode_core::ref_mentions::find_ref_ids(&subject).into_iter().filter(|id| known_ref(id))) {
            if !refs.contains(&id) {
                refs.push(id);
            }
        }
        refs.retain(|id| known_ref(id));
        let parent = if fast_forward { entries.get(index + 1).and_then(|l| l.split('\x1f').next()).unwrap_or("").to_string() } else { parents.split(' ').next().unwrap_or("").to_string() };
        let mut rec = Map::new();
        rec.insert("hash".into(), json!(hash));
        rec.insert("tree".into(), tree);
        rec.insert("tip".into(), json!(tip));
        if fast_forward {
            rec.insert("fastForward".into(), json!(true));
        }
        if !parent.is_empty() {
            rec.insert("parent".into(), json!(parent));
        }
        rec.insert("branch".into(), json!(branch));
        rec.insert("at".into(), js::js_num(at));
        rec.insert("subject".into(), json!(subject));
        rec.insert("names".into(), json!(names_in_merge_subject(&subject)));
        rec.insert("refs".into(), json!(refs));
        if let Some(reviewer) = &reviewer {
            rec.insert("reviewer".into(), json!(reviewer));
        }
        if let Some(conversation) = &conversation {
            rec.insert("conversationId".into(), json!(conversation));
        }
        found.push(Value::Object(rec));
    }
    let (fast, plain): (Vec<Value>, Vec<Value>) = found.into_iter().partition(|r| r.get("fastForward").is_some_and(truthy));
    writes.writer.merges.merge(root, &plain).map_err(thrown)?;
    writes.writer.forwards.merge(root, &fast).map_err(thrown)?;
    let mut all = writes.writer.merges.list(root).map_err(thrown)?;
    all.extend(writes.writer.forwards.list(root).map_err(thrown)?);
    all.iter().map(Record::parse).collect()
}

/// The local branches other than `branch` that do not contain `tip`, as refs: what `others` leaves a
/// credit to (a stack: the lower branch owns the commits it also has).
pub(super) async fn others(cwd: &Path, heads: &str, default_branch: &str, tip: &str, branch: &str) -> Result<Vec<String>, Declined> {
    let containing = run(&["for-each-ref", "--contains", tip, "--format=%(refname)", "refs/heads"], cwd).await?;
    let above: HashSet<&str> = if containing.ok { containing.out.split('\n').filter(|s| !s.is_empty()).collect() } else { HashSet::new() };
    let own = format!("refs/heads/{branch}");
    Ok(heads
        .split('\n')
        .filter_map(|l| l.split('\x1f').next())
        .filter(|n| !n.is_empty() && *n != default_branch)
        .map(|n| format!("refs/heads/{n}"))
        .filter(|r| *r != own && !above.contains(r.as_str()))
        .collect())
}

/// `captureOwners` with its writes: main's merges not read before give the commits each brought in to
/// the owner its branch had then (a fast-forward's old..new, a merge's second parent's side), and are
/// marked read. `reflog` is the default branch's, as captureMerges read it.
pub(super) async fn capture_owners(project_id: &str, reflog: &GitResult, cwd: &Path, heads: &str, default_branch: &str, owners: &mut WorkOwners) -> Result<(), Declined> {
    if !reflog.ok {
        return Ok(());
    }
    // reflogMerges: the non-empty lines, each `hash`, `what` and its time.
    let lines: Vec<(&str, &str, f64)> = reflog
        .out
        .split('\n')
        .filter(|l| !l.is_empty())
        .map(|l| {
            let mut f = l.split('\x1f');
            let (hash, selector, what) = (f.next().unwrap_or(""), f.next().unwrap_or(""), f.next().unwrap_or(""));
            (hash, what, selector_ms(selector))
        })
        .collect();
    let mut done: Vec<String> = Vec::new();
    let seen = owners.seen_set(project_id).map_err(Declined)?;
    for (i, &(hash, what, at)) in lines.iter().enumerate() {
        // /^merge ([^:\s]+): (.*)$/: a colon and a space after the name, and no line break after.
        let Some(branch) = merged_branch(what, default_branch) else { continue };
        let Some(rest) = what["merge ".len() + branch.len()..].strip_prefix(": ") else { continue };
        if hash.is_empty() || rest.contains(['\r', '\u{2028}', '\u{2029}']) {
            continue;
        }
        let entry = format!("{hash} {what}");
        if seen.contains(&entry) {
            continue;
        }
        let as_of = (at != 0.0).then_some(at + 60_000.0);
        let Some(owner) = owners.branch_owner(project_id, branch, as_of).map_err(Declined)? else { continue };
        let (Some(agent_id), Some(name)) = (owner.get("agentId").and_then(Value::as_str), owner.get("name").and_then(Value::as_str)) else {
            return decline("a branch owner whose id or name is not a string");
        };
        let owner = Owner { agent_id: agent_id.into(), name: name.into() };
        let fast_forward = rest.starts_with("Fast-forward");
        let before = lines.get(i + 1).map(|l| l.0).filter(|h| !h.is_empty());
        let tip = if fast_forward { hash.to_string() } else { format!("{hash}^2") };
        if !(fast_forward && before.is_none()) {
            let mut args = vec!["rev-list".to_string(), "--max-count=500".into(), tip.clone(), "--not".into(), if fast_forward { before.unwrap_or("").to_string() } else { format!("{hash}^1") }];
            args.extend(others(cwd, heads, default_branch, &tip, branch).await?);
            let list = run(&args.iter().map(String::as_str).collect::<Vec<_>>(), cwd).await?;
            if list.ok {
                let mut hashes: Vec<String> = if fast_forward { Vec::new() } else { vec![hash.to_string()] };
                hashes.extend(list.out.split('\n').filter(|h| !h.is_empty()).map(str::to_string));
                owners.note_commits(project_id, &hashes, &owner).map_err(Declined)?;
            }
        }
        done.push(entry);
    }
    owners.mark_seen(project_id, &done).map_err(Declined)
}

/// `captureOwners` would credit a merge's commits (a reflog merge not seen before whose branch had an
/// owner then): it writes owners.json, so TypeScript answers.
pub(super) fn owners_unchanged(reflog: &GitResult, owners: &Value, default_branch: &str) -> Result<(), Declined> {
    if !reflog.ok {
        return Ok(());
    }
    let seen: HashSet<&str> = owners.get("seen").and_then(Value::as_array).map(|s| s.iter().filter_map(Value::as_str).collect()).unwrap_or_default();
    let branches = owners.get("branches");
    for line in reflog.out.split('\n').filter(|l| !l.is_empty()) {
        let mut parts = line.split('\x1f');
        let (hash, selector, what) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""), parts.next().unwrap_or(""));
        // reflogMerges' /^merge ([^:\s]+): (.*)$/: a colon and a space after the name.
        let Some(branch) = merged_branch(what, default_branch) else { continue };
        if hash.is_empty() || !what["merge ".len() + branch.len()..].starts_with(": ") {
            continue;
        }
        if seen.contains(format!("{hash} {what}").as_str()) {
            continue;
        }
        let at = selector_ms(selector);
        let Some(known) = branches.and_then(|b| b.get(branch)).filter(|k| truthy(k)) else { continue };
        let later = at != 0.0 && known.get("at").and_then(Value::as_f64).is_some_and(|k| k > at + 60_000.0);
        if !later {
            return decline("captureOwners would credit a merge's commits");
        }
    }
    Ok(())
}

async fn ancestor(a: &str, b: &str, cwd: &Path) -> Result<bool, Declined> {
    Ok(run(&["merge-base", "--is-ancestor", a, b], cwd).await?.ok)
}

/// A commit of main's first-parent history: its hash and tree.
pub(super) struct MainCommit {
    pub hash: String,
    pub tree: String,
}

/// Where each record is on main now: itself, a rewritten commit with its tree, or nowhere.
pub(super) async fn mapped(records: &[Record], history: &[MainCommit], default_branch: &str, cwd: &Path) -> Result<HashMap<String, Option<String>>, Declined> {
    let on_main: HashSet<&str> = history.iter().map(|c| c.hash.as_str()).collect();
    let mut out = HashMap::new();
    for r in records {
        let now = if on_main.contains(r.hash.as_str()) || ancestor(&r.hash, default_branch, cwd).await? {
            Some(r.hash.clone())
        } else {
            r.tree.as_deref().and_then(|t| history.iter().find(|c| c.tree == t)).map(|c| c.hash.clone())
        };
        out.insert(r.hash.clone(), now);
    }
    Ok(out)
}

/// A record's evidence that its work is on main now.
#[derive(Clone, Debug, PartialEq)]
pub enum Evidence {
    Main,
    Content,
    Backup(String),
}

impl Evidence {
    pub fn kind(&self) -> &'static str {
        match self {
            Evidence::Main => "main",
            Evidence::Content => "content",
            Evidence::Backup(_) => "backup",
        }
    }
    fn to_json(&self) -> Value {
        match self {
            Evidence::Backup(b) => json!({ "kind": "backup", "backup": b }),
            other => json!({ "kind": other.kind() }),
        }
    }
}

async fn same_files_on_main(tip: &str, default_branch: &str, cwd: &Path) -> Result<bool, Declined> {
    let main_ref = format!("refs/heads/{default_branch}");
    let base = run(&["merge-base", tip, &main_ref], cwd).await?;
    if !base.ok {
        return Ok(false);
    }
    let files = run(&["diff", "--no-ext-diff", "--no-textconv", "--name-only", js_trim(&base.out), tip], cwd).await?;
    let list: Vec<&str> = files.out.split('\n').filter(|f| !f.is_empty()).collect();
    if !files.ok || list.is_empty() {
        return Ok(false);
    }
    let mut args = vec!["diff", "--no-ext-diff", "--no-textconv", "--quiet", tip, &main_ref, "--"];
    args.extend(list);
    Ok(run(&args, cwd).await?.ok)
}

/// `evidence()`: main, content, or a backup/* ref holding the tip from before main was rewritten.
pub(super) async fn evidence(records: &[Record], mapped: &HashMap<String, Option<String>>, default_branch: &str, cwd: &Path) -> Result<HashMap<String, Evidence>, Declined> {
    let mut out = HashMap::new();
    let mut pending = Vec::new();
    for r in records {
        match mapped.get(&r.hash).cloned().flatten() {
            Some(now) if now == r.hash => {
                out.insert(r.hash.clone(), Evidence::Main);
            }
            Some(_) => {
                out.insert(r.hash.clone(), Evidence::Content);
            }
            None if same_files_on_main(&r.tip, default_branch, cwd).await? => {
                out.insert(r.hash.clone(), Evidence::Content);
            }
            None => pending.push(r),
        }
    }
    if pending.is_empty() {
        return Ok(out);
    }
    let refs = run(&["for-each-ref", "--format=%(refname:short)", "refs/heads/backup/"], cwd).await?;
    let proven: Vec<&Record> = records.iter().filter(|r| out.contains_key(&r.hash)).collect();
    let mut backups = Vec::new();
    for b in refs.out.split('\n').filter(|b| !b.is_empty()) {
        for r in &proven {
            if ancestor(&r.hash, &format!("refs/heads/{b}"), cwd).await? {
                backups.push(b.to_string());
                break;
            }
        }
    }
    for r in pending {
        let parent = match &r.parent {
            Some(p) => Some(p.clone()),
            None => Some(js_trim(&run(&["rev-parse", "--verify", "--quiet", &format!("{}^1", r.hash)], cwd).await?.out).to_string()).filter(|p| !p.is_empty()),
        };
        let Some(parent) = parent else { continue };
        if ancestor(&parent, &format!("refs/heads/{default_branch}"), cwd).await? {
            continue;
        }
        for b in &backups {
            if ancestor(&r.tip, &format!("refs/heads/{b}"), cwd).await? {
                out.insert(r.hash.clone(), Evidence::Backup(b.clone()));
                break;
            }
        }
    }
    Ok(out)
}

/// Records newest first, ties in stored order (Array.prototype.sort is stable).
fn latest(records: &[Record]) -> Vec<&Record> {
    let mut list: Vec<&Record> = records.iter().collect();
    list.sort_by(|a, b| b.at.partial_cmp(&a.at).unwrap_or(std::cmp::Ordering::Equal));
    list
}

/// `mergedBranches()`: by branch name, the record that holds its tip (its own latest merge, else the
/// latest merge whose tip contains it). In git's ref order, as the Map is filled.
pub(super) async fn merged_branches<'a>(records: &'a [Record], cwd: &Path) -> Result<Vec<(String, &'a Record)>, Declined> {
    let mut out = Vec::new();
    if records.is_empty() {
        return Ok(out);
    }
    let latest = latest(records);
    let mut merged: Vec<(String, String)> = Vec::new();
    let put = |text: &str, merged: &mut Vec<(String, String)>| {
        for line in text.split('\n').filter(|l| !l.is_empty()) {
            let mut p = line.split('\x1f');
            let (n, o) = (p.next().unwrap_or("").to_string(), p.next().unwrap_or("").to_string());
            match merged.iter_mut().find(|(name, _)| *name == n) {
                Some(entry) => entry.1 = o,
                None => merged.push((n, o)),
            }
        }
    };
    for chunk in latest.chunks(100) {
        let mut args: Vec<String> = vec!["for-each-ref".into()];
        for r in chunk {
            args.extend(["--merged".to_string(), r.tip.clone()]);
        }
        args.extend(["--format=%(refname:short)%1f%(objectname)".to_string(), "refs/heads".into()]);
        let list = run(&args.iter().map(String::as_str).collect::<Vec<_>>(), cwd).await?;
        if !list.ok {
            for r in chunk {
                let one = run(&["for-each-ref", "--merged", &r.tip, "--format=%(refname:short)%1f%(objectname)", "refs/heads"], cwd).await?;
                put(&one.out, &mut merged);
            }
            continue;
        }
        put(&list.out, &mut merged);
    }
    for (name, tip) in merged {
        if let Some(own) = latest.iter().find(|r| r.branch == name && r.tip == tip) {
            out.push((name, *own));
            continue;
        }
        for r in &latest {
            if r.tip == tip || ancestor(&tip, &r.tip, cwd).await? {
                out.push((name, *r));
                break;
            }
        }
    }
    Ok(out)
}

/// The merged list: newest 30 records with where they are now, whether origin has them, and evidence.
pub(super) fn merged_list(records: &[Record], mapped: &HashMap<String, Option<String>>, evidence: &HashMap<String, Evidence>, remote: bool, local: &HashSet<String>, agents: &[Agent]) -> Result<Vec<Value>, Declined> {
    let now_of = |r: &Record| mapped.get(&r.hash).cloned().flatten();
    let pushed = |r: &Record| -> Value {
        if !remote {
            return Value::Null;
        }
        if let Some(now) = now_of(r) {
            return json!(!local.contains(&now));
        }
        if local.is_empty() {
            return json!(true);
        }
        let next = records.iter().filter(|x| x.at > r.at).find_map(now_of);
        match next {
            Some(n) if !local.contains(&n) => json!(true),
            _ => Value::Null,
        }
    };
    let mut out = Vec::new();
    for r in latest(records).into_iter().take(30) {
        let now = now_of(r);
        let mut row = Map::new();
        row.insert("branch".into(), json!(r.branch));
        row.insert("at".into(), r.value["at"].clone());
        row.insert("names".into(), r.value["names"].clone());
        row.insert("agentIds".into(), Value::Array(r.names.iter().filter_map(|n| by_name(agents, n)).map(|a| a.id.clone()).collect()));
        if let Some(reviewer) = r.reviewer() {
            row.insert("reviewer".into(), reviewer.clone());
        }
        row.insert("hash".into(), json!(now));
        row.insert("originalHash".into(), json!(r.hash));
        row.insert("rewritten".into(), json!(now.as_deref() != Some(r.hash.as_str())));
        row.insert("pushed".into(), pushed(r));
        let Some(proof) = evidence.get(&r.hash) else { return decline("a verified record without evidence") };
        row.insert("evidence".into(), proof.to_json());
        if let Some(c) = r.conversation() {
            row.insert("conversationId".into(), c.clone());
        }
        row.insert("refs".into(), r.value["refs"].clone());
        out.push(Value::Object(row));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The TS context's agents (a reviewer, a lead, a developer) and the given messages.
    fn live(messages: Value) -> Live {
        serde_json::from_value(json!({
            "agentsDir": "/nonexistent", "now": 0, "messages": messages,
            "agents": [
                { "id": "r", "name": "Rhea", "role": "reviewer", "status": "done" },
                { "id": "lead", "name": "Lead", "role": "lead", "status": "done" },
                { "id": "dev", "name": "Dev", "role": "dev", "status": "done" },
            ],
        }))
        .unwrap()
    }

    fn message(id: &str, from: (&str, &str), to: (&str, &str), text: &str, extra: Value) -> Value {
        let mut m = json!({ "id": id, "fromAgentId": from.0, "fromName": from.1, "toAgentId": to.0, "toName": to.1, "text": text, "delegation": false, "report": false, "refs": [] });
        m.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        m
    }

    /// ACH-371 (Ivy's ACH-354 M1): MergeRecords.merge fills in a known record's reviewer, conversation
    /// or refs found later, and writes merges.json; Rust must hand that build to TypeScript.
    #[tokio::test]
    async fn a_known_record_the_messages_would_fill_in_is_declined() {
        let hash = "a".repeat(40);
        let reflog = GitResult { ok: true, out: format!("{hash}\x1fmain@{{1700000000}}\x1fmerge feat/fill: Merge made by the 'ort' strategy.\n") };
        let record = |extra: Value| {
            let mut r = json!({ "hash": hash, "tree": "t", "tip": "b".repeat(40), "branch": "feat/fill", "at": 1_700_000_000_000u64, "subject": "Merge branch 'feat/fill'", "names": [], "refs": [] });
            r.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            r
        };
        let passed = message("p", ("r", "Rhea"), ("dev", "Dev"), "feat/fill passed", json!({ "report": true, "outcome": "passed" }));
        let task = |refs: Value| message("t", ("lead", "Lead"), ("dev", "Dev"), "Finish feat/fill", json!({ "delegation": true, "conversationId": "c1", "refs": refs }));
        let empty = json!({});
        for (what, stored, messages, declined) in [
            ("nothing new", record(json!({})), json!([]), false),
            ("a reviewer's pass", record(json!({})), json!([passed.clone()]), true),
            ("the reviewer already recorded", record(json!({ "reviewer": "Rhea" })), json!([passed]), false),
            ("a task's conversation", record(json!({})), json!([task(json!([]))]), true),
            ("a task's refs", record(json!({ "conversationId": "c1" })), json!([task(json!(["PRO-1"]))]), true),
            ("conversation and refs recorded", record(json!({ "conversationId": "c1", "refs": ["PRO-1"] })), json!([task(json!(["PRO-1"]))]), false),
            ("a message about another branch", record(json!({})), json!([message("o", ("r", "Rhea"), ("dev", "Dev"), "feat/other passed", json!({ "report": true, "outcome": "passed" }))]), false),
        ] {
            let merges = json!({ "/repo": [stored] });
            let facts = Facts { agents: &[], merges: &merges, forwards: &empty, owners: &empty };
            let result = capture(&reflog, &facts, "/repo", "main", Path::new("/"), Some(&live(messages))).await;
            match (declined, result) {
                (true, Err(Declined(why))) => assert_eq!(why, "captureMerges would fill in a merge record", "{what}"),
                (false, Ok(records)) => assert_eq!(records.len(), 1, "{what}"),
                (want, got) => panic!("{what}: wanted declined={want}, got {:?}", got.map(|r| r.len())),
            }
        }
    }
}
