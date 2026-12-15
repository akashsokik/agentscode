//! ACH-353: open checkout rows. The live source is a per-request TS snapshot; owner mutations decline.
use super::*;
use crate::core_runtime::work_writer::{Owner, WorkOwners};
use serde::Deserialize;

/// `Date.now()`.
fn now_ms() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Live {
    pub agents: Vec<LiveAgent>,
    pub messages: Vec<Message>,
    pub agents_dir: String,
    /// PodCode's data folder: cleanup lists only folders under it, or an agent's recorded worktree.
    #[serde(default)]
    pub data_dir: Option<String>,
    pub now: u64,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveAgent {
    pub id: String,
    pub name: String,
    pub role: String,
    pub status: String,
    pub worktree: Option<Checkout>,
    pub working_in: Option<WorkingIn>,
}
#[derive(Deserialize)]
pub struct Checkout {
    pub path: String,
}
#[derive(Deserialize)]
pub struct WorkingIn {
    pub root: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub id: String,
    pub from_agent_id: String,
    pub to_agent_id: String,
    pub from_name: String,
    pub to_name: String,
    pub text: String,
    pub delegation: bool,
    pub report: bool,
    pub outcome: Option<String>,
    pub reply_to: Option<String>,
    pub conversation_id: Option<String>,
    pub refs: Vec<String>,
}

/// The same ASCII word boundaries as shared/work.ts mentionsBranch (JS regex without /u).
pub fn mentions(text: &str, branch: &str) -> bool {
    if branch.is_empty() {
        return false;
    }
    let word = |b: u8| b.is_ascii_alphanumeric() || b == b'_';
    let bytes = text.as_bytes();
    text.match_indices(branch).any(|(at, _)| {
        let end = at + branch.len();
        let before = at == 0 || !(word(bytes[at - 1]) || b"/.-".contains(&bytes[at - 1]));
        let after =
            end == bytes.len() || !(word(bytes[end]) || b"/-".contains(&bytes[end]) || (bytes[end] == b'.' && bytes.get(end + 1).is_some_and(|b| word(*b))));
        before && after
    })
}

fn inside(child: &Path, parent: &Path) -> bool {
    child.starts_with(parent)
}
fn owner<'a>(folder: &Path, live: &'a Live) -> Option<&'a LiveAgent> {
    let folder = real_or_self(folder);
    if let Some(agent) = live
        .agents
        .iter()
        .find(|a| a.worktree.as_ref().is_some_and(|w| real_or_self(Path::new(&w.path)) == folder))
    {
        return Some(agent);
    }
    let home = real_or_self(Path::new(&live.agents_dir));
    let id = folder.strip_prefix(home).ok()?.components().next()?.as_os_str().to_str()?;
    live.agents.iter().find(|a| a.id == id)
}
pub(crate) fn ownable(branch: &str) -> bool {
    !branch.is_empty()
        && !["main", "master", "HEAD"].contains(&branch)
        && !branch.starts_with("backup/")
        && !((7..=40).contains(&branch.len()) && branch.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))
}

pub fn changes(status: &str, folder: &Path) -> (usize, usize) {
    let (mut changed, mut untracked, mut ignored) = (0, 0, 0);
    for line in status.split('\n').filter(|s| !js_trim(s).is_empty()) {
        // A non-ASCII path starts after the two ASCII porcelain flags and one space.
        let rel = line.get(3..).unwrap_or("").strip_suffix('/').unwrap_or_else(|| line.get(3..).unwrap_or(""));
        if line.starts_with("!!") {
            if ![
                "dist",
                "out",
                "build",
                "release",
                "coverage",
                "node_modules",
                ".vite",
                ".turbo",
                ".next",
                ".cache",
                ".DS_Store",
            ]
            .contains(&rel.split('/').next().unwrap_or(""))
            {
                ignored += 1;
            }
        } else if line.starts_with("??") {
            if !std::fs::symlink_metadata(folder.join(rel)).is_ok_and(|s| s.file_type().is_symlink()) {
                untracked += 1;
            }
        } else {
            changed += 1;
        }
    }
    (changed, untracked + ignored.min(20))
}

pub fn review(branch: &str, live: &Live) -> (Option<String>, Option<String>, Option<String>, Vec<String>) {
    let reviewers: HashSet<&str> = live.agents.iter().filter(|a| a.role == "reviewer").map(|a| a.id.as_str()).collect();
    let about: Vec<&Message> = live.messages.iter().filter(|m| mentions(&m.text, branch)).collect();
    let reviewer = about
        .iter()
        .filter(|m| m.report && reviewers.contains(m.from_agent_id.as_str()) && matches!(m.outcome.as_deref(), Some("passed" | "done")))
        .map(|m| m.from_name.clone())
        .next_back();
    let reviewing = if reviewer.as_deref().is_some_and(|s| !s.is_empty()) {
        None
    } else {
        about
            .iter()
            .find(|m| {
                m.delegation && reviewers.contains(m.to_agent_id.as_str()) && !live.messages.iter().any(|r| r.report && r.reply_to.as_deref() == Some(&m.id))
            })
            .map(|m| m.to_name.clone())
    };
    let task = about
        .iter()
        .find(|m| m.delegation && !reviewers.contains(m.to_agent_id.as_str()))
        .or_else(|| about.iter().find(|m| m.delegation));
    (
        reviewer,
        reviewing,
        task.and_then(|m| m.conversation_id.clone()),
        task.map(|m| m.refs.clone()).unwrap_or_default(),
    )
}

pub fn stale(row: &Value, now: u64) -> bool {
    let state = row["state"].as_str().unwrap_or("");
    if ["working", "reviewing"].contains(&state) || row["changed"].as_u64().unwrap_or(0) > 0 || row["untracked"].as_u64().unwrap_or(0) > 0 {
        return false;
    }
    row["behind"].as_u64().unwrap_or(0) >= 40 || (state != "approved" && row["last"]["at"].as_u64().is_some_and(|at| now.saturating_sub(at) > 86_400_000))
}

/// countChanges: changed tracked files, untracked entries (and which are symlinks), ignored build
/// output, and other ignored files by name (at most 20), from `git status --porcelain --ignored`.
pub fn folder_changes(status: &str, folder: &Path) -> Value {
    let (mut changed, mut untracked, mut links, mut built) = (0u64, 0u64, 0u64, 0u64);
    let mut ignored: Vec<String> = Vec::new();
    for line in status.split('\n').filter(|s| !js_trim(s).is_empty()) {
        let rel = line.get(3..).unwrap_or("");
        let rel = rel.strip_suffix('/').unwrap_or(rel);
        if line.starts_with("!!") {
            if BUILD_OUTPUT.contains(&rel.split('/').next().unwrap_or("")) { built += 1 } else { ignored.push(rel.to_string()) }
        } else if line.starts_with("??") {
            untracked += 1;
            if std::fs::symlink_metadata(folder.join(rel)).is_ok_and(|m| m.file_type().is_symlink()) {
                links += 1;
            }
        } else {
            changed += 1;
        }
    }
    ignored.truncate(20);
    json!({ "changed": changed, "untracked": untracked, "links": links, "built": built, "ignored": ignored })
}

/// hasLosses: edits, untracked files beyond symlinks, or ignored files that are not build output.
pub fn has_losses(c: &Value) -> bool {
    c["changed"].as_u64().unwrap_or(0) > 0 || c["untracked"].as_u64().unwrap_or(0) > c["links"].as_u64().unwrap_or(0) || c["ignored"].as_array().is_some_and(|i| !i.is_empty())
}

const BUILD_OUTPUT: [&str; 11] = ["dist", "out", "build", "release", "coverage", "node_modules", ".vite", ".turbo", ".next", ".cache", ".DS_Store"];

/// canCleanWorktree: never a worktree with submodules (a .gitmodules, a gitlink, or a modules folder).
pub(super) async fn can_clean(root: &Path) -> Result<bool, Declined> {
    if root.join(".gitmodules").exists() {
        return Ok(false);
    }
    let index = run(&["ls-files", "--stage", "-z"], root).await?;
    if !index.ok || index.out.split('\0').any(|e| e.starts_with("160000 ")) {
        return Ok(false);
    }
    for flag in ["--git-dir", "--git-common-dir"] {
        let dir = run(&["rev-parse", "--path-format=absolute", flag], root).await?;
        let dir = js_trim(&dir.out).to_string();
        if dir.is_empty() || Path::new(&dir).join("modules").exists() {
            return Ok(false);
        }
    }
    Ok(true)
}

/// A cleanup folder, `{ path, branch, agentId?, agentName?, reason, changes, dirty }`.
fn folder(wt: &text::Worktree, agent: Option<&LiveAgent>, reason: &str, changes: Value, dirty: bool) -> Value {
    let mut f = Map::new();
    f.insert("path".into(), json!(wt.path));
    f.insert("branch".into(), json!(wt.branch));
    if let Some(a) = agent {
        f.insert("agentId".into(), json!(a.id));
        f.insert("agentName".into(), json!(a.name));
    }
    f.insert("reason".into(), json!(reason));
    f.insert("changes".into(), changes);
    f.insert("dirty".into(), json!(dirty));
    Value::Object(f)
}

/// The open checkouts as in-progress rows, and the leftovers as cleanup folders, in worktree order.
/// With `writer` (the core's owners, ACH-457) noteBranch writes and a row's recorded owner is read
/// from it as TypeScript reads it, after the worktrees before this one were noted.
pub(super) async fn rows(project: &Project, repo: &Repo, trees: &[text::Worktree], facts: &Facts<'_>, live: &Live, has_record: &(dyn Fn(&str) -> bool + Sync), mut writer: Option<&mut WorkOwners>) -> Result<(Vec<Value>, Vec<Value>), Declined> {
    let cwd = Path::new(&repo.root);
    let root = real_or_self(cwd);
    let (mut rows, mut folders) = (Vec::new(), Vec::new());
    if writer.is_none() && live.agents.iter().any(|a| !a.name.is_ascii()) {
        return decline("non-ASCII agent name: JS case folding");
    }
    let owned = facts.owners.get(&project.id);
    if writer.is_none() && owned.is_some_and(|p| !p.is_object() && !p.is_null()) {
        return decline("invalid owner project");
    }
    let Some(data_dir) = live.data_dir.as_deref() else { return decline("no data folder in the TS context") };
    let data_dir = real_or_self(Path::new(data_dir));
    // Where agents are working: recorded worktrees and where their tools last ran.
    let busy: Vec<PathBuf> = live.agents.iter().flat_map(|a| a.worktree.iter().map(|w| real_or_self(Path::new(&w.path))).chain(a.working_in.iter().map(|w| real_or_self(Path::new(&w.root))))).collect();
    let all_trees: Vec<PathBuf> = trees.iter().map(|w| real_or_self(Path::new(&w.path))).collect();
    for wt in trees {
        let real = real_or_self(Path::new(&wt.path));
        let main = real == root;
        if main && wt.branch.as_deref().is_none_or(|b| b.is_empty() || b == repo.default_branch) {
            continue;
        }
        let branch = wt.branch.as_deref().filter(|b| !b.is_empty());
        let agent = owner(Path::new(&wt.path), live);
        let mut known = branch.and_then(|b| owned.and_then(|p| p.get("branches")).and_then(|bs| bs.get(b))).cloned();
        if let (Some(a), Some(b)) = (agent, branch) {
            if let Some(owners) = writer.as_deref_mut() {
                if !wt.prunable {
                    owners.note_branch(&project.id, Some(b), &Owner { agent_id: a.id.clone(), name: a.name.clone() }, now_ms()).map_err(Declined)?;
                }
            } else if !wt.prunable && ownable(b) && !known.as_ref().is_some_and(|v| v["agentId"] == a.id && v["name"] == a.name) {
                return decline("noteBranch would write owners.json");
            }
        }
        if wt.prunable || !Path::new(&wt.path).exists() {
            if !main && !wt.locked && inside(&real, &data_dir) {
                folders.push(folder(wt, agent, "missing", json!({ "changed": 0, "untracked": 0, "links": 0, "built": 0, "ignored": [] }), false));
            }
            continue;
        }
        let status = run(&["status", "--porcelain", "--untracked-files=normal", "--ignored"], Path::new(&wt.path)).await?;
        let changes_full = folder_changes(&status.out, Path::new(&wt.path));
        let dirty = has_losses(&changes_full);
        let is_new = match branch {
            Some(b) => never_used(&run(&["reflog", "show", "--format=%gs", &format!("refs/heads/{b}")], cwd).await?),
            None => false,
        };
        let record = branch.is_some_and(|b| b != repo.default_branch && !b.starts_with("backup/") && !is_new && has_record(b));
        let git_merged = match wt.head.as_deref().filter(|h| !h.is_empty()) {
            Some(head) => run(&["merge-base", "--is-ancestor", head, &repo.default_branch], cwd).await?.ok && !(branch.is_some() && is_new),
            None => false,
        };
        let is_live = busy.iter().any(|p| inside(p, &real)) || all_trees.iter().any(|p| *p != real && inside(p, &real));
        let ours = inside(&real, &data_dir) || live.agents.iter().any(|a| a.worktree.as_ref().is_some_and(|w| real_or_self(Path::new(&w.path)) == real));
        let leftover = if branch.is_some() { record || git_merged } else { git_merged && !dirty };
        if !main && !wt.locked && !is_live && ours && leftover && status.ok && can_clean(Path::new(&wt.path)).await? {
            folders.push(folder(wt, agent, if branch.is_some() { "merged" } else { "detached" }, changes_full, dirty));
            continue;
        }
        let Some(branch) = branch else { continue };
        if record || git_merged {
            continue;
        }
        if !status.ok {
            return decline("status failed");
        }
        let (changed, untracked) = changes(&status.out, Path::new(&wt.path));
        let counts = run(
            &[
                "rev-list",
                "--left-right",
                "--count",
                &format!("refs/heads/{}...refs/heads/{branch}", repo.default_branch),
            ],
            cwd,
        )
        .await?;
        let numbers: Vec<u64> = counts
            .out
            .split_whitespace()
            .map(str::parse)
            .collect::<Result<_, _>>()
            .map_err(|_| Declined("invalid ahead/behind".into()))?;
        if !counts.ok || numbers.len() != 2 {
            return decline("ahead/behind failed");
        }
        let last = run(&["log", "-1", "--format=%h%x1f%s%x1f%ct", &format!("refs/heads/{branch}")], cwd).await?;
        if !last.ok {
            return decline("last commit failed");
        }
        let (reviewer, reviewing, conversation, refs) = review(branch, live);
        let here = agent.is_some_and(|a| {
            a.worktree
                .as_ref()
                .is_some_and(|w| real_or_self(Path::new(&w.path)) == real_or_self(Path::new(&wt.path)))
                || a.working_in
                    .as_ref()
                    .is_some_and(|w| inside(&real_or_self(Path::new(&w.root)), &real_or_self(Path::new(&wt.path))))
        });
        let state = if reviewer.as_deref().is_some_and(|s| !s.is_empty()) {
            "approved"
        } else if reviewing.as_deref().is_some_and(|s| !s.is_empty()) {
            "reviewing"
        } else if here && agent.is_some_and(|a| a.status == "working") {
            "working"
        } else {
            "open"
        };
        // branchOwner, read now: the worktrees before this one may have noted it.
        if let (None, Some(owners)) = (agent, writer.as_deref_mut()) {
            known = owners.branch_owner(&project.id, branch, None).map_err(Declined)?;
        }
        let mut row = json!({"branch":branch,"folder":wt.path,"inPlace":main});
        let row_obj = row.as_object_mut().unwrap();
        if let Some(a) = agent {
            row_obj.insert("agentId".into(), json!(a.id));
            row_obj.insert("agentName".into(), json!(a.name));
        } else if let Some(known) = known.as_ref().filter(|v| truthy(v)) {
            let (Some(id), Some(name)) = (known.get("agentId").and_then(Value::as_str), known.get("name").and_then(Value::as_str)) else {
                return decline("invalid branch owner");
            };
            row_obj.insert("agentId".into(), json!(id));
            row_obj.insert("agentName".into(), json!(name));
        }
        row_obj.insert("state".into(), json!(state));
        if reviewer.as_deref().is_some_and(|s| !s.is_empty()) || reviewing.as_deref().is_some_and(|s| !s.is_empty()) {
            row_obj.insert("reviewer".into(), json!(reviewer.or(reviewing)));
        }
        for (key, value) in [
            ("ahead", numbers[1]),
            ("behind", numbers[0]),
            ("changed", changed as u64),
            ("untracked", untracked as u64),
        ] {
            row_obj.insert(key.into(), json!(value));
        }
        let fields: Vec<&str> = js_trim(&last.out).split('\x1f').collect();
        if !fields[0].is_empty() {
            let Some(at) = fields.get(2).and_then(|s| s.parse::<u64>().ok()).and_then(|n| n.checked_mul(1000)) else {
                return decline("invalid last time");
            };
            row_obj.insert("last".into(), json!({"hash":fields[0],"subject":fields.get(1).unwrap_or(&""),"at":at}));
        }
        if let Some(c) = conversation.filter(|s| !s.is_empty()) {
            row_obj.insert("conversationId".into(), json!(c));
        }
        row_obj.insert("refs".into(), json!(refs));
        rows.push(row);
    }
    Ok((rows, folders))
}

/// noteCommits only adds unknown hashes; detecting an addition forwards the whole request to TS.
pub(super) async fn unchanged_owners(project: &Project, repo: &Repo, rows: &[Value], heads: &str, facts: &Facts<'_>) -> Result<(), Declined> {
    let owners = &facts.owners[&project.id]["commits"];
    if owners.as_object().is_some_and(|o| o.len() > 5000) {
        return decline("noteCommits would trim owners");
    }
    for row in rows {
        if !row["agentId"].as_str().is_some_and(|s| !s.is_empty()) || !row["agentName"].as_str().is_some_and(|s| !s.is_empty()) {
            continue;
        }
        let branch = row["branch"].as_str().unwrap();
        let tip = format!("refs/heads/{branch}");
        let containing = run(
            &["for-each-ref", "--contains", &tip, "--format=%(refname)", "refs/heads"],
            Path::new(&repo.root),
        )
        .await?;
        if !containing.ok {
            return decline("cannot establish stacked owners");
        }
        let above: HashSet<&str> = containing.out.split('\n').filter(|s| !s.is_empty()).collect();
        let mut args = vec![
            "rev-list".to_string(),
            "--max-count=200".into(),
            tip.clone(),
            "--not".into(),
            format!("refs/heads/{}", repo.default_branch),
        ];
        for name in heads
            .split('\n')
            .filter_map(|l| l.split('\x1f').next())
            .filter(|n| !n.is_empty() && *n != repo.default_branch)
        {
            let name = format!("refs/heads/{name}");
            if name != tip && !above.contains(name.as_str()) {
                args.push(name);
            }
        }
        let list = run(&args.iter().map(String::as_str).collect::<Vec<_>>(), Path::new(&repo.root)).await?;
        if !list.ok {
            return decline("cannot establish commit owners");
        }
        if list.out.split('\n').filter(|h| !h.is_empty()).any(|h| !owners.get(h).is_some_and(truthy)) {
            return decline("noteCommits would write owners.json");
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_work_branches_are_ownable() {
        assert!(!ownable("main"));
        assert!(!ownable("backup/pre-0.2.6"));
        assert!(!ownable("e8cbc40"));
        assert!(ownable("fix/x"));
    }

    #[test]
    fn branch_boundaries_review_precedence_and_stale_rules() {
        for text in ["feat/a", "Review `feat/a`.", "feat/a.", "x feat/a!"] {
            assert!(mentions(text, "feat/a"), "{text}");
        }
        for text in ["feat/a-2", "feat/ab", "xfeat/a", "feat/a.txt", "feat/a/b", "x.feat/a"] {
            assert!(!mentions(text, "feat/a"), "{text}");
        }
        let mut live: Live = serde_json::from_value(json!({"agentsDir":"/tmp", "now":100000000,
            "agents":[{"id":"r","name":"Rhea","role":"reviewer","status":"done"}],
            "messages":[
                {"id":"task","fromAgentId":"lead","toAgentId":"dev","fromName":"Lead","toName":"Dev","text":"feat/a","delegation":true,"report":false,"conversationId":"c","refs":["ACH-N1"]},
                {"id":"review","fromAgentId":"dev","toAgentId":"r","fromName":"Dev","toName":"Rhea","text":"feat/a","delegation":true,"report":false,"refs":[]}
            ]})).unwrap();
        assert_eq!(review("feat/a", &live), (None, Some("Rhea".into()), Some("c".into()), vec!["ACH-N1".into()]));
        live.messages.push(serde_json::from_value(json!({"id":"result","fromAgentId":"r","toAgentId":"dev","fromName":"Rhea","toName":"Dev","text":"feat/a","delegation":false,"report":true,"outcome":"passed","replyTo":"review","refs":[]})).unwrap());
        assert_eq!(review("feat/a", &live).0, Some("Rhea".into()));
        // JS treats an empty historic display name as no approval when finding an open review.
        live.messages.last_mut().unwrap().from_name.clear();
        live.messages.last_mut().unwrap().reply_to = None;
        assert_eq!(review("feat/a", &live).1, Some("Rhea".into()));
        let row = json!({"state":"open","behind":1,"changed":0,"untracked":0,"last":{"at":1}});
        assert!(stale(&row, live.now));
        for state in ["working", "reviewing", "approved"] {
            let mut row = row.clone();
            row["state"] = json!(state);
            assert!(!stale(&row, live.now));
        }
        let mut row = row.clone();
        row["changed"] = json!(1);
        assert!(!stale(&row, live.now));
    }
    #[test]
    fn dirty_counts_ignore_build_output_and_symlinks_but_keep_ignored_secrets() {
        let dir = tempfile::tempdir().unwrap();
        let mut status = " M tracked\n?? extra\n!! dist/\n!! nested/.env\n".to_string();
        for n in 0..25 {
            status.push_str(&format!("!! secret{n}\n"));
        }
        assert_eq!(changes(&status, dir.path()), (1, 21));
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink("gone", dir.path().join("node_modules")).unwrap();
            assert_eq!(changes("?? node_modules\n", dir.path()), (0, 0));
        }
    }
}
