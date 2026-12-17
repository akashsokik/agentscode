//! The Work view's first Rust slice (ACH-264, R5a): one project's row of `GET /api/work`, as
//! server/work.ts `WorkService.build` gives it, for the projects whose whole answer this slice can
//! prove; every other project is `Declined`, and the family hands the request to TypeScript.
//!
//! Proven here, byte for byte:
//! - a folder that is not in a git repository: TypeScript's `empty(project, null)`;
//! - a git project with no merge to account for: no record of its repository in work/merges.json or
//!   issue-links/fast-forwards.json, and no entry in its default branch's reflog that `captureMerges`
//!   would read as a merge; at most one merged branch outside the checked-out worktrees;
//! - open checkouts with live agents/messages from TS, provided noteBranch and noteCommits would
//!   leave owners unchanged. Merged, missing and detached extra worktrees still decline.
//!
//! The graph reserves active branch tips within its 20 rows and retains TS's owner attribution.
//! Git status disables filter drivers; filesystem and owner writes remain solely in TS.
//!
//! Cleanup branches come in code-point order, as TypeScript sorts them since ACH-354 (it used
//! localeCompare, the machine's ICU locale, and this slice forwarded two or more).

pub mod git;
pub mod inspection;
pub mod graph;
pub mod merges;
pub mod text;
pub mod version;
pub mod worktrees;

#[cfg(test)]
mod tests;

use git::{Abort, GitResult};
use serde_json::{json, Map, Value};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use text::{js_object, js_number, js_space, js_trim, names_in_merge_subject, normalize, parse_decorations, parse_worktrees, real_or_self};

/// server/work.ts `GRAPH_ROWS`.
pub const GRAPH_ROWS: usize = 20;

/// A project as state.json holds it.
pub struct Project {
    pub id: String,
    pub name: Value,
    pub code: Option<String>,
    pub path: String,
}

/// An agent, for `byName`: its id as stored and its name.
pub struct Agent {
    pub id: Value,
    pub name: String,
}

/// What the build reads besides git: the agents, and the files TypeScript keeps (as last saved).
pub struct Facts<'a> {
    pub agents: &'a [Agent],
    /// work/merges.json, parsed ({} when missing or unreadable, as MergeRecords reads it).
    pub merges: &'a Value,
    /// issue-links/fast-forwards.json, the same way.
    pub forwards: &'a Value,
    /// work/owners.json.
    pub owners: &'a Value,
}

/// Why this slice hands a project to TypeScript.
#[derive(Debug, Clone, PartialEq)]
pub struct Declined(pub String);

impl From<Abort> for Declined {
    fn from(abort: Abort) -> Self {
        Declined(abort.0)
    }
}

fn decline<T>(why: impl Into<String>) -> Result<T, Declined> {
    Err(Declined(why.into()))
}

/// A read, boxed so the many reads of one build do not each grow its future.
async fn run(args: &[&str], cwd: &Path) -> Result<GitResult, Declined> {
    Ok(Box::pin(git::read(args, cwd)).await?)
}

/// `empty(project, defaultBranch)`: the row with nothing in it.
pub fn empty(project: &Project) -> Value {
    let mut row = head(project);
    for (key, value) in [
        ("defaultBranch", Value::Null),
        ("remote", Value::Null),
        ("notPushed", json!(0)),
        ("inProgress", json!([])),
        ("merged", json!([])),
        ("graph", json!([])),
        ("graphEdges", json!([])),
        ("graphLanes", json!(0)),
        ("laneOwners", json!({})),
        ("cleanup", json!({ "folders": [], "branches": [] })),
    ] {
        row.insert(key.into(), value);
    }
    Value::Object(row)
}

/// `projectId`, `name`, and `code` when the project has one.
fn head(project: &Project) -> Map<String, Value> {
    let mut row = Map::new();
    row.insert("projectId".into(), json!(project.id));
    row.insert("name".into(), project.name.clone());
    if let Some(code) = project.code.as_deref().filter(|c| !c.is_empty()) {
        row.insert("code".into(), json!(code));
    }
    row
}

/// `byName`: the first agent with this name, ignoring case (toLowerCase, as TypeScript compares).
fn by_name<'a>(agents: &'a [Agent], name: &str) -> Option<&'a Agent> {
    let lower = name.to_lowercase();
    agents.iter().find(|a| a.name.to_lowercase() == lower)
}

/// A JavaScript truthy value (an owner record read from owners.json).
pub(crate) fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

/// `neverUsed`: a branch whose reflog has only "branch: Created from ..." entries.
fn never_used(log: &GitResult) -> bool {
    if !log.ok {
        return false;
    }
    let entries: Vec<&str> = log.out.split('\n').filter(|e| !e.is_empty()).collect();
    !entries.is_empty() && entries.iter().all(|e| e.starts_with("branch: Created from"))
}

/// The repository facts `facts()` reads: its top folder, default branch, origin copy and worktrees.
#[derive(Clone)]
struct Repo {
    root: String,
    default_branch: String,
    remote: Option<String>,
}

async fn facts(project: &Project) -> Result<Option<(Repo, Vec<text::Worktree>)>, Declined> {
    let top = run(&["rev-parse", "--show-toplevel"], Path::new(&project.path)).await?;
    if !top.ok {
        return Ok(None);
    }
    let root = js_trim(&top.out).to_string();
    let cwd = PathBuf::from(&root);
    let mut default_branch = String::new();
    let origin_head = run(&["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], &cwd).await?;
    if origin_head.ok && !js_trim(&origin_head.out).is_empty() {
        let name = js_trim(&origin_head.out);
        default_branch = name.strip_prefix("origin/").unwrap_or(name).to_string();
    }
    for name in [default_branch.clone(), "main".into(), "master".into()] {
        if !name.is_empty() && run(&["rev-parse", "--verify", "--quiet", &format!("refs/heads/{name}")], &cwd).await?.ok {
            default_branch = name;
            break;
        }
    }
    if default_branch.is_empty() {
        let current = run(&["symbolic-ref", "--quiet", "--short", "HEAD"], &cwd).await?;
        let name = js_trim(&current.out);
        default_branch = if name.is_empty() { "main".into() } else { name.to_string() };
    }
    let remote = run(&["rev-parse", "--verify", "--quiet", &format!("refs/remotes/origin/{default_branch}")], &cwd).await?.ok.then(|| format!("origin/{default_branch}"));
    let worktrees = parse_worktrees(&run(&["worktree", "list", "--porcelain", "-z"], &cwd).await?.out);
    Ok(Some((Repo { root, default_branch, remote }, worktrees)))
}

/// One project's row of the Work view, or why TypeScript must answer it.
#[cfg(test)]
pub async fn project_view(project: &Project, facts_in: &Facts<'_>) -> Result<Value, Declined> {
    project_view_live(project, facts_in, None, None).await.map(|built| built.row)
}

/// Under core=rust the core is the Work files' writer (ACH-457): the build writes where TypeScript's
/// does, in its order, instead of declining. `known_ref` is `refs.get(id) !== null`.
pub struct Writes<'a> {
    pub writer: &'a mut crate::core_runtime::work_writer::Writer,
    pub known_ref: &'a (dyn Fn(&str) -> bool + Sync),
}

/// A row Rust built, and what TypeScript's build would have handed `onMerges`: the repository and the
/// hashes of its verified records (None for a folder that is no git repository: TS returns early).
pub struct Built {
    pub row: Value,
    pub merges: Option<(String, Vec<String>)>,
}

/// With a current TS bridge snapshot this slice also proves open worktree rows.
pub async fn project_view_live(project: &Project, facts_in: &Facts<'_>, live: Option<&worktrees::Live>, mut writes: Option<&mut Writes<'_>>) -> Result<Built, Declined> {
    let Some((repo, worktrees)) = facts(project).await? else { return Ok(Built { row: empty(project), merges: None }) };
    let Repo { root, default_branch: db, remote } = repo.clone();
    let cwd = PathBuf::from(&root);

    // captureMerges and captureOwners: what is recorded, unless TypeScript would write first.
    let reflog = run(&["reflog", "show", "--date=unix", "--format=%H%x1f%gd%x1f%gs", &format!("refs/heads/{db}")], &cwd).await?;
    let all_records = match (writes.as_deref_mut(), live) {
        (Some(w), Some(live)) => merges::record(&reflog, w, &root, &db, &cwd, live).await?,
        (Some(_), None) => return decline("the core's build needs its live context"),
        (None, _) => {
            let records = merges::capture(&reflog, facts_in, &root, &db, &cwd, live).await?;
            merges::owners_unchanged(&reflog, &facts_in.owners[&project.id], &db)?;
            records
        }
    };

    // The default branch's recent first-parent history; what local main has that origin's does not.
    let log = run(&["log", "--first-parent", "-200", "--format=%H%x1f%T%x1f%P%x1f%s%x1f%ct", &db], &cwd).await?;
    let main_commits: Vec<merges::MainCommit> = log.out.split('\n').filter(|l| !l.is_empty()).map(|l| {
        let mut f = l.split('\x1f');
        merges::MainCommit { hash: f.next().unwrap_or("").to_string(), tree: f.next().unwrap_or("").to_string() }
    }).collect();
    let history: Vec<&str> = main_commits.iter().map(|c| c.hash.as_str()).collect();
    let mut local: HashSet<String> = HashSet::new();
    if let Some(remote) = &remote {
        let ahead = run(&["rev-list", "--first-parent", &format!("{remote}..{db}")], &cwd).await?;
        local = ahead.out.split('\n').filter(|h| !h.is_empty()).map(str::to_string).collect();
    }
    let not_pushed = local.len();

    // Where each record is on main now, its evidence, and the branches each verified merge holds.
    let mapped = merges::mapped(&all_records, &main_commits, &db, &cwd).await?;
    let evidence = merges::evidence(&all_records, &mapped, &db, &cwd).await?;
    let verified: Vec<merges::Record> = all_records.into_iter().filter(|r| evidence.contains_key(&r.hash)).collect();
    let verified_hashes: Vec<String> = verified.iter().map(|r| r.hash.clone()).collect();
    let records: Vec<merges::Record> = verified.into_iter().filter(|r| !r.fast_forward).collect();
    let by_record = merges::merged_branches(&records, &cwd).await?;
    let record_of = |name: &str| by_record.iter().find(|(n, _)| n == name).map(|(_, r)| *r);
    let merged = merges::merged_list(&records, &mapped, &evidence, remote.is_some(), &local, facts_in.agents)?;

    let (in_progress, folders) = if let Some(live) = live {
        worktrees::rows(project, &repo, &worktrees, facts_in, live, &|name| record_of(name).is_some(), writes.as_deref_mut().map(|w| &mut w.writer.owners)).await?
    } else {
        let real_root = real_or_self(Path::new(&root));
        for wt in &worktrees {
            let main = real_or_self(Path::new(&wt.path)) == real_root;
            if !(main && wt.branch.as_deref().is_none_or(|b| b.is_empty() || b == db)) {
                return decline("an open worktree needs live TS context");
            }
        }
        (Vec::new(), Vec::new())
    };


    // Branches whose work is on main, by a record or by git; never main itself or backup/*.
    let heads = run(&["for-each-ref", "--format=%(refname:short)%1f%(objectname)", "refs/heads"], &cwd).await?;
    if writes.is_none() {
        worktrees::unchanged_owners(project, &repo, &in_progress, &heads.out, facts_in).await?;
    }
    let mut branches = Vec::new();
    for line in heads.out.split('\n').filter(|l| !l.is_empty()) {
        let mut parts = line.split('\x1f');
        let (name, tip) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""));
        if name.is_empty() || tip.is_empty() || name == db || name.starts_with("backup/") {
            continue;
        }
        // Checked out somewhere: offered only when that folder is on the cleanup list (removed with it).
        let at = worktrees.iter().find(|w| w.branch.as_deref() == Some(name)).map(|w| w.path.clone());
        if at.as_ref().is_some_and(|at| !folders.iter().any(|f| f["path"].as_str() == Some(at))) {
            continue;
        }
        if never_used(&run(&["reflog", "show", "--format=%gs", &format!("refs/heads/{name}")], &cwd).await?) {
            continue;
        }
        let record = record_of(name);
        if record.is_none() && !run(&["merge-base", "--is-ancestor", tip, &db], &cwd).await?.ok {
            continue;
        }
        // { name, by, evidence?, backup?, inFolder?, agentName? } in TypeScript's key order.
        let mut b = Map::new();
        b.insert("name".into(), json!(name));
        b.insert("by".into(), json!(if record.is_some() { "record" } else { "git" }));
        if let Some(proof) = record.and_then(|r| evidence.get(&r.hash)) {
            b.insert("evidence".into(), json!(proof.kind()));
            if let merges::Evidence::Backup(backup) = proof {
                b.insert("backup".into(), json!(backup));
            }
        }
        if let Some(at) = &at {
            b.insert("inFolder".into(), json!(at));
        }
        if let Some(first) = record.and_then(|r| r.names.first()).filter(|n| !n.is_empty()) {
            b.insert("agentName".into(), json!(first));
        }
        branches.push(Value::Object(b));
    }
    // Code-point order (ACH-354): `str`'s own order, as TypeScript's codePointCompare.
    branches.sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));

    // The core's writes (ACH-457): an owned open branch's commits are its owner's, then main's merges
    // since the last look; then owners.json is saved, before the graph reads it.
    if let Some(w) = writes.as_deref_mut() {
        let owners = &mut w.writer.owners;
        for b in &in_progress {
            let (Some(agent_id), Some(name)) = (b["agentId"].as_str().filter(|s| !s.is_empty()), b["agentName"].as_str().filter(|s| !s.is_empty())) else { continue };
            let branch = b["branch"].as_str().unwrap_or_default();
            let tip = format!("refs/heads/{branch}");
            let mut args = vec!["rev-list".to_string(), "--max-count=200".into(), tip.clone(), "--not".into(), format!("refs/heads/{db}")];
            args.extend(merges::others(&cwd, &heads.out, &db, &tip, branch).await?);
            let ahead = run(&args.iter().map(String::as_str).collect::<Vec<_>>(), &cwd).await?;
            if ahead.ok {
                let hashes: Vec<String> = ahead.out.split('\n').filter(|h| !h.is_empty()).map(str::to_string).collect();
                owners.note_commits(&project.id, &hashes, &crate::core_runtime::work_writer::Owner { agent_id: agent_id.into(), name: name.into() }).map_err(Declined)?;
            }
        }
        merges::capture_owners(&project.id, &reflog, &cwd, &heads.out, &db, owners).await?;
        owners.save().map_err(|e| Declined(e.to_string()))?;
    }

    let tips: Vec<&Value> = in_progress.iter().filter(|r| !worktrees::stale(r, live.map(|l| l.now).unwrap_or(0))).collect();
    let format = "--format=%H%x1f%P%x1f%T%x1f%s%x1f%ct%x1f%D";
    let mut args = vec!["log".into(), "--topo-order".into(), format!("-{GRAPH_ROWS}"), "--decorate=full".into(), format.into(), db.clone()];
    args.extend(tips.iter().map(|b| format!("refs/heads/{}", b["branch"].as_str().unwrap())));
    let glog = run(&args.iter().map(String::as_str).collect::<Vec<_>>(), &cwd).await?;
    let recent: Vec<String> = glog.out.split('\n').filter(|l| !l.is_empty()).map(str::to_string).collect();
    let mut tip_owner = Vec::new();
    for b in tips {
        let tip = run(&["rev-parse", "--verify", "--quiet", &format!("refs/heads/{}", b["branch"].as_str().unwrap())], &cwd).await?;
        if tip.ok {
            let hash = js_trim(&tip.out).to_string();
            let name = b["agentName"].as_str().unwrap_or_else(|| b["branch"].as_str().unwrap()).to_string();
            if let Some((_, existing)) = tip_owner.iter_mut().find(|(h, _)| h == &hash) { *existing = name; }
            else { tip_owner.push((hash, name)); }
        }
    }
    let recent = graph_window(recent, &tip_owner, history.first().copied(), &db, &cwd, format).await?;
    let main_line: HashSet<&str> = history.iter().copied().collect();
    // WorkOwners' `project()`: a project entry that is not an object makes its `??=` throw in TypeScript.
    let owned = facts_in.owners.get(&project.id);
    if writes.is_none() && owned.is_some_and(|p| matches!(p, Value::Bool(_) | Value::Number(_) | Value::String(_))) {
        return decline("work/owners.json has a project entry that is not an object");
    }
    let owners = owned.and_then(|p| p.get("commits"));
    let mut inputs = Vec::new();
    let mut commits = Vec::new();
    for line in &recent {
        let fields: Vec<&str> = line.split('\x1f').collect();
        let field = |i: usize| fields.get(i).copied();
        let hash = field(0).unwrap_or("");
        let subject = field(3).unwrap_or("");
        let tree = field(2).unwrap_or("");
        // The record of this commit, or of the commit with its tree (a rewritten merge).
        let record = records.iter().find(|r| r.hash == hash).or_else(|| records.iter().find(|r| r.tree.as_deref() == Some(tree)));
        let named = match record.filter(|r| !r.names.is_empty()) {
            Some(r) => r.names.clone(),
            None => names_in_merge_subject(subject),
        };
        let reviewer = record.and_then(|r| r.value.get("reviewer")).filter(|v| truthy(v)).cloned();
        let written;
        let recorded = match (named.is_empty(), writes.as_deref_mut()) {
            (false, _) => None,
            // ownerOf: the core's owners as just saved.
            (true, Some(w)) => {
                written = w.writer.owners.commit_owner(&project.id, hash).map_err(Declined)?;
                written.as_ref().filter(|o| truthy(o))
            }
            (true, None) => owners.and_then(|c| c.get(hash)).filter(|o| truthy(o)),
        };
        let (names, agent_ids): (Vec<Value>, Vec<Value>) = match recorded {
            Some(owner) => (vec![owner.get("name").cloned().unwrap_or(Value::Null)], vec![owner.get("agentId").cloned().unwrap_or(Value::Null)]),
            None => (named.iter().map(|n| json!(n)).collect(), named.iter().filter_map(|n| by_name(facts_in.agents, n)).map(|a| a.id.clone()).collect()),
        };
        let parents: Vec<String> = field(1).unwrap_or("").split(' ').filter(|p| !p.is_empty()).map(str::to_string).collect();
        let at = match field(4) {
            Some(t) if !t.is_empty() && t.bytes().all(|b| b.is_ascii_digit()) => t.parse::<u64>().map_err(|e| Declined(e.to_string()))? * 1000,
            _ => return decline("a commit time git did not write as digits"),
        };
        let (refs, is_head) = parse_decorations(field(5).unwrap_or(""));
        let key = if main_line.contains(hash) { Some("main".to_string()) } else { tip_owner.iter().find(|(h, _)| h == hash).map(|(_, n)| n.clone()) };
        let merge_key = match names.first() {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) => Some(s.clone()),
            Some(_) => return decline("an owner record whose name is not a string"),
        };
        inputs.push(graph::Input { hash: hash.to_string(), parents: parents.clone(), key: key.clone(), merge_key });
        commits.push((hash.to_string(), parents, subject.to_string(), at, names, agent_ids, reviewer, refs, is_head));
    }
    let layout = graph::layout(&inputs, Some("main"));
    let mut graph_rows = Vec::new();
    for (i, (hash, parents, subject, at, names, agent_ids, reviewer, refs, is_head)) in commits.into_iter().enumerate() {
        let merge = parents.len() > 1;
        let row = &layout.rows[i];
        // { hash, parents, subject, at, merge, names, agentIds, reviewer?, refs, head, key, lane }: `key`
        // keeps its place and `lane` comes last, as `{ ...c, lane, key }` writes it.
        let mut c = Map::new();
        for (k, v) in [("hash", json!(hash)), ("parents", json!(parents)), ("subject", json!(subject)), ("at", json!(at)), ("merge", json!(merge)), ("names", json!(names)), ("agentIds", json!(agent_ids))] {
            c.insert(k.into(), v);
        }
        if let Some(reviewer) = reviewer {
            c.insert("reviewer".into(), reviewer);
        }
        for (k, v) in [("refs", json!(refs)), ("head", json!(is_head)), ("key", json!(row.key)), ("lane", json!(row.lane))] {
            c.insert(k.into(), v);
        }
        graph_rows.push(Value::Object(c));
    }
    let mut keys: Vec<String> = Vec::new();
    for key in layout.rows.iter().map(|r| &r.key).chain(layout.edges.iter().map(|e| &e.key)).flatten() {
        if !keys.contains(key) {
            keys.push(key.clone());
        }
    }
    let lane_owners = js_object(keys.into_iter().filter(|k| !k.is_empty()).filter_map(|k| by_name(facts_in.agents, &k).map(|a| (k, a.id.clone()))).collect());

    let fetch = run(&["rev-parse", "--git-path", "FETCH_HEAD"], &cwd).await?;
    let fetched_at = if fetch.ok { std::fs::metadata(normalize(&cwd.join(js_trim(&fetch.out)))).ok().and_then(|m| m.modified().ok()).map(mtime_ms).map(js_number).unwrap_or(Value::Null) } else { Value::Null };

    let mut row = head(project);
    row.insert("defaultBranch".into(), json!(db));
    row.insert("remote".into(), json!(remote));
    row.insert("fetchedAt".into(), fetched_at);
    row.insert("notPushed".into(), json!(not_pushed));
    row.insert("inProgress".into(), json!(in_progress));
    row.insert("merged".into(), Value::Array(merged));
    row.insert("graph".into(), Value::Array(graph_rows));
    row.insert("graphEdges".into(), Value::Array(layout.edges.iter().map(graph::Edge::to_json).collect()));
    row.insert("graphLanes".into(), json!(layout.lanes));
    row.insert("laneOwners".into(), Value::Object(lane_owners));
    row.insert("cleanup".into(), json!({ "folders": folders, "branches": branches }));
    Ok(Built { row: Value::Object(row), merges: Some((root, verified_hashes)) })
}

/// Node's `mtimeMs`: seconds times 1e3 plus nanoseconds over 1e6, in doubles, as libuv's stat gives them.
pub fn mtime_ms(time: std::time::SystemTime) -> f64 {
    match time.duration_since(std::time::UNIX_EPOCH) {
        Ok(d) => d.as_secs() as f64 * 1e3 + d.subsec_nanos() as f64 / 1e6,
        Err(e) => {
            // Before 1970: libuv's seconds are negative and its nanoseconds count up from them.
            let d = e.duration();
            let (mut secs, mut nanos) = (-(d.as_secs() as i64), -(d.subsec_nanos() as i64));
            if nanos < 0 {
                secs -= 1;
                nanos += 1_000_000_000;
            }
            secs as f64 * 1e3 + nanos as f64 / 1e6
        }
    }
}

/// TS graphWindow: preserve branch tips within the same 20-row budget and topological order.
async fn graph_window(recent: Vec<String>, tips: &[(String, String)], main: Option<&str>, db: &str, cwd: &Path, format: &str) -> Result<Vec<String>, Declined> {
    let present: HashSet<&str> = recent.iter().map(|l| l.split('\x1f').next().unwrap_or("")).collect();
    let mut required: Vec<&str> = main.into_iter().chain(tips.iter().map(|(h, _)| h.as_str())).collect();
    required.truncate(GRAPH_ROWS);
    let mut context = Vec::new();
    for hash in required.iter().filter(|h| !present.contains(**h)) {
        let is_main = Some(*hash) == main;
        let mut args = vec!["log", "--topo-order", if is_main { "-1" } else { "-2" }, "--decorate=full", format, hash];
        if !is_main { args.extend(["--not", db]); }
        let extra = run(&args, cwd).await?;
        if extra.ok { context.extend(extra.out.split('\n').filter(|l| !l.is_empty()).map(str::to_string)); }
    }
    if context.is_empty() { return Ok(recent); }
    let mut candidates: Vec<(String, String)> = Vec::new();
    for line in context.iter().chain(recent.iter()) {
        let hash = line.split('\x1f').next().unwrap_or("");
        if let Some((_, old)) = candidates.iter_mut().find(|(h, _)| h == hash) { *old = line.clone(); }
        else { candidates.push((hash.into(), line.clone())); }
    }
    let mut selected: Vec<(String, String)> = candidates.iter().filter(|(h, _)| required.contains(&h.as_str())).cloned().collect();
    for c in &candidates { if selected.len() < GRAPH_ROWS && !selected.iter().any(|(h, _)| h == &c.0) { selected.push(c.clone()); } }
    if selected.len() < 2 { return Ok(selected.into_iter().map(|(_, l)| l).collect()); }
    let mut args = vec!["merge-base", "--octopus"];
    args.extend(selected.iter().map(|(h, _)| h.as_str()));
    let base = run(&args, cwd).await?;
    let boundary = if base.ok { js_trim(&base.out) } else { "" };
    let mut args = vec!["rev-list", "--topo-order"];
    args.extend(selected.iter().map(|(h, _)| h.as_str()));
    if !boundary.is_empty() { args.extend(["--not", boundary]); }
    let ordered = run(&args, cwd).await?;
    let rows: Vec<String> = js_trim(&ordered.out).split('\n').chain((!boundary.is_empty()).then_some(boundary)).filter_map(|h| selected.iter().find(|(k, _)| k == h).map(|(_, l)| l.clone())).collect();
    Ok(if ordered.ok && rows.len() == selected.len() { rows } else { recent })
}
