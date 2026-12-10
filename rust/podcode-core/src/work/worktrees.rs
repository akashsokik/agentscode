//! ACH-353: open checkout rows. The live source is a per-request TS snapshot; owner mutations decline.
use super::*;
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Live {
    pub agents: Vec<LiveAgent>,
    pub messages: Vec<Message>,
    pub agents_dir: String,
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
fn ownable(branch: &str) -> bool {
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

pub(super) async fn rows(project: &Project, repo: &Repo, trees: &[text::Worktree], facts: &Facts<'_>, live: &Live, has_record: &(dyn Fn(&str) -> bool + Sync)) -> Result<Vec<Value>, Declined> {
    let cwd = Path::new(&repo.root);
    let root = real_or_self(cwd);
    let mut rows = Vec::new();
    if live.agents.iter().any(|a| !a.name.is_ascii()) {
        return decline("non-ASCII agent name: JS case folding");
    }
    let owned = facts.owners.get(&project.id);
    if owned.is_some_and(|p| !p.is_object() && !p.is_null()) {
        return decline("invalid owner project");
    }
    for wt in trees {
        let main = real_or_self(Path::new(&wt.path)) == root;
        if main && wt.branch.as_deref().is_none_or(|b| b.is_empty() || b == repo.default_branch) {
            continue;
        }
        // Cleanup folders, detached checkouts, and missing/prunable worktrees remain TS's slice.
        if wt.prunable || !Path::new(&wt.path).exists() || wt.branch.as_deref().is_none_or(str::is_empty) {
            return decline("worktree requires cleanup/detached handling");
        }
        let branch = wt.branch.as_deref().unwrap();
        let agent = owner(Path::new(&wt.path), live);
        let known = owned.and_then(|p| p.get("branches")).and_then(|b| b.get(branch));
        if let Some(a) = agent {
            if ownable(branch) && !known.is_some_and(|v| v["agentId"] == a.id && v["name"] == a.name) {
                return decline("noteBranch would write owners.json");
            }
        }
        let status = run(&["status", "--porcelain", "--untracked-files=normal", "--ignored"], Path::new(&wt.path)).await?;
        if !status.ok {
            return decline("status failed");
        }
        let is_new = never_used(&run(&["reflog", "show", "--format=%gs", &format!("refs/heads/{branch}")], cwd).await?);
        // A branch a verified merge holds is a leftover: a cleanup folder, or no row (stage 2).
        if branch != repo.default_branch && !branch.starts_with("backup/") && !is_new && has_record(branch) {
            return decline("a worktree whose branch a merge record holds needs cleanup handling");
        }
        if let Some(head) = wt.head.as_deref().filter(|s| !s.is_empty()) {
            if run(&["merge-base", "--is-ancestor", head, &repo.default_branch], cwd).await?.ok && !is_new {
                return decline("merged worktree needs cleanup handling");
            }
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
        let mut row = json!({"branch":branch,"folder":wt.path,"inPlace":main});
        let row_obj = row.as_object_mut().unwrap();
        if let Some(a) = agent {
            row_obj.insert("agentId".into(), json!(a.id));
            row_obj.insert("agentName".into(), json!(a.name));
        } else if let Some(known) = known.filter(|v| truthy(v)) {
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
    Ok(rows)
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
