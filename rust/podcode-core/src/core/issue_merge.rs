//! take_action merge's own part under core=rust (ACH-409): manager.ts takeApprovedAction's merge gate
//! and startMerge. take_action itself (its verdicts, approvals, the undo line, the Decisions entry) is
//! ACH-411's; it calls these where takeApprovedAction does:
//!
//! - [`IssueMerge::gate`]`(core, project, branch, commit)` for kind merge, before its other checks:
//!   the branch's tip (what is merged), or the refusal word for word;
//! - [`IssueMerge::start`]`(core, caller, issue, project, branch, tip)` once it acts on a merge named
//!   by its issue: the receipt. The merge runs in the background on merge_issue.rs (ACH-406); its line
//!   goes on the issue and, when the SuperAgent asked, to its watcher.

use super::comms::CommsService;
use super::issues::IssuesService;
use super::runtime::Runtime;
use super::wakeups::WakeupsService;
use crate::state::mailbox::MailError;
use crate::state::{js, jsjson};
use crate::work::git::read as read_git;
use podcode_core::superstore::{Actor, Patch};
use serde_json::{json, Map, Value};
use std::collections::HashSet;
use std::future::Future;
use std::path::Path;
use std::pin::Pin;
use std::sync::{Arc, Mutex};

fn fail<T>(status: u16, message: impl Into<String>) -> Result<T, MailError> {
    Err(MailError { status, message: message.into() })
}

/// What a merge runs on: merge_issue.rs's mergeIssue, given so tests can stand in for it.
pub type Runner = Arc<dyn Fn(crate::merge_issue::Options) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send>> + Send + Sync>;

/// The real runner: mergeIssue with git and npm, from this process's environment.
pub fn real_runner() -> Runner {
    Arc::new(|options| {
        Box::pin(async move {
            let env: Vec<(String, String)> = std::env::vars().collect();
            let git = crate::merge_issue::Git { base_env: env.clone() };
            let npm = crate::merge_issue::check::Npm { base_env: env, timing: crate::merge_issue::check::TIMING, log_dir: std::env::temp_dir() };
            crate::merge_issue::merge_issue(&options, &git, &npm).await
        })
    })
}

/// shared/work.ts mentionsBranch: the branch named whole, not as part of a longer name or a file.
pub fn mentions_branch(text: &str, branch: &str) -> bool {
    if branch.is_empty() {
        return false;
    }
    let pattern = format!(r"(^|[^A-Za-z0-9_/.-]){}(?![A-Za-z0-9_/-]|\.[A-Za-z0-9_])", fancy_regex::escape(branch));
    fancy_regex::Regex::new(&pattern).ok().and_then(|re| re.is_match(text).ok()).unwrap_or(false)
}

async fn git_out(args: &[&str], cwd: &Path) -> Option<String> {
    match read_git(args, cwd).await {
        Ok(result) if result.ok => Some(result.out),
        _ => None,
    }
}

/// manager.ts patchIdOf: the stable patch-id of `sha` against where it left main.
async fn patch_id_of(repo: &Path, sha: &str) -> Option<String> {
    use tokio::io::AsyncWriteExt;
    let base = git_out(&["merge-base", "main", sha], repo).await?;
    let diff = git_out(&["diff", "--no-ext-diff", "--no-textconv", "--patch", js::trim(&base), sha], repo).await?;
    if js::trim(&diff).is_empty() {
        return None;
    }
    let mut child = tokio::process::Command::new("git")
        .args(["patch-id", "--stable"])
        .current_dir(repo)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .ok()?;
    let mut stdin = child.stdin.take()?;
    let writing = async move {
        let _ = stdin.write_all(diff.as_bytes()).await;
    };
    let waiting = tokio::time::timeout(std::time::Duration::from_secs(15), child.wait_with_output());
    let (_, out) = tokio::join!(writing, waiting);
    let out = out.ok()?.ok()?;
    if !out.status.success() {
        return None;
    }
    String::from_utf8_lossy(&out.stdout).split_whitespace().next().map(str::to_string)
}

/// manager.ts samePatch.
async fn same_patch(repo: &Path, a: &str, b: &str) -> bool {
    let (x, y) = tokio::join!(patch_id_of(repo, a), patch_id_of(repo, b));
    x.is_some() && x == y
}

fn text_of(v: &Value, key: &str) -> String {
    js::string(jsjson::get(v, key))
}

/// A reviewer the user made, now: not made by the SuperAgent, its role not set by the SuperAgent.
fn user_made_reviewer(agent: Option<&Value>) -> bool {
    agent.is_some_and(|a| js::is(a, "role", "reviewer") && !js::is(a, "createdBy", "super") && !js::is(a, "roleSetBy", "super"))
}

/// take_action merge's gate and startMerge, on the core's issues and watcher.
pub struct IssueMerge {
    issues: Arc<IssuesService>,
    wakeups: Arc<WakeupsService>,
    runner: Runner,
    clock: Box<dyn Fn() -> f64 + Send + Sync>,
    /// One merge per issue at a time (manager.ts mergesRunning).
    running: Mutex<HashSet<String>>,
}

impl IssueMerge {
    pub fn new(issues: Arc<IssuesService>, wakeups: Arc<WakeupsService>, runner: Runner, clock: Box<dyn Fn() -> f64 + Send + Sync>) -> IssueMerge {
        IssueMerge { issues, wakeups, runner, clock, running: Mutex::new(HashSet::new()) }
    }

    /// takeApprovedAction's merge gate. `project` as take_action resolved it (projectRef), if named.
    /// The tip the branch is at now, which is what is merged.
    pub async fn gate(&self, core: &Runtime, project: Option<&Value>, branch: Option<&str>, commit: Option<&str>) -> Result<String, MailError> {
        let (Some(project), Some(branch), Some(commit)) = (project, branch.filter(|b| !b.is_empty()), commit.filter(|c| !c.is_empty())) else {
            return fail(400, "A merge names its project, branch and the exact commit the reviewer passed.");
        };
        let (path, name, id) = (text_of(project, "path"), text_of(project, "name"), text_of(project, "id"));
        let repo = Path::new(&path);
        let Some(tip) = git_out(&["rev-parse", "--verify", "--quiet", &format!("refs/heads/{branch}^{{commit}}")], repo).await else {
            return fail(409, format!("There is no branch {branch} in {name}."));
        };
        let Some(named) = git_out(&["rev-parse", "--verify", "--quiet", &format!("{commit}^{{commit}}")], repo).await else {
            return fail(409, format!("There is no commit {commit} in {name}."));
        };
        let passed_sha = js::trim(&named).to_lowercase();
        let merge_tip = js::trim(&tip).to_lowercase();
        let short = |s: &str| s.chars().take(7).collect::<String>();
        if merge_tip != passed_sha && !same_patch(repo, &passed_sha, &merge_tip).await {
            return fail(409, format!("{branch} is at {} now, not {}: it changed since the review, and not only by a rebase of the same change onto a newer main. Have the new commits reviewed first.", short(&merge_tip), short(commit)));
        }
        let short_commit = short(commit).to_lowercase();
        let passed = {
            let store = core.store.lock().await;
            let messages: Vec<&Value> = store.messages().iter().collect();
            messages.iter().any(|m| {
                let report = jsjson::get(m, "report");
                if !report.is_some_and(|r| js::is(r, "outcome", "passed")) || !user_made_reviewer(store.agent(&text_of(m, "fromAgentId"))) {
                    return false;
                }
                let reply_to = text_of(m, "replyTo");
                let Some(request) = messages.iter().find(|r| text_of(r, "id") == reply_to) else { return false };
                let Some(delegation) = jsjson::get(request, "delegation").filter(|d| js::is(d, "kind", "review")) else { return false };
                let asked = format!("{}\n{}\n{}", text_of(delegation, "task"), text_of(delegation, "acceptanceCriteria"), jsjson::get(delegation, "context").and_then(Value::as_str).unwrap_or_default());
                let report = report.unwrap();
                let said = format!("{}\n{}\n{}", text_of(m, "text"), text_of(report, "summary"), jsjson::get(report, "evidence").and_then(Value::as_str).unwrap_or_default());
                mentions_branch(&asked, branch) && mentions_branch(&said, branch) && format!("{asked}\n{said}").to_lowercase().contains(&short_commit)
            })
        };
        // Or a review claimed on the issue itself (ACH-131), stricter on the commit: the full SHA.
        let passed_by_claim = !passed && {
            let issues = self.issues.issues().map(|i| i.store.issues().unwrap_or_default()).unwrap_or_default();
            let store = core.store.lock().await;
            issues.iter().any(|issue| {
                let issue = Value::Object(issue.clone());
                if text_of(&issue, "projectId") != id || !js::is(&issue, "status", "in_review") {
                    return false;
                }
                let Some(review) = jsjson::get(&issue, "review").filter(|r| js::is(r, "verdict", "passed")) else { return false };
                let reviewer_id = text_of(review, "agentId");
                if !user_made_reviewer(store.agent(&reviewer_id)) {
                    return false;
                }
                let verdict = issue.get("activity").and_then(Value::as_array).and_then(|a| {
                    a.iter().rev().find(|e| js::is(e, "kind", "comment") && jsjson::get(e, "by").is_some_and(|by| js::is(by, "kind", "agent") && text_of(by, "id") == reviewer_id) && text_of(e, "text").starts_with("Review passed")).map(|e| text_of(e, "text"))
                }).unwrap_or_default();
                mentions_branch(&verdict, branch) && passed_sha.len() == 40 && passed_sha.bytes().all(|b| b.is_ascii_hexdigit()) && verdict.to_lowercase().contains(&passed_sha)
            })
        };
        if !passed && !passed_by_claim {
            return fail(409, format!("No reviewer you made has passed {branch} at {short_commit} yet. Send that commit to a reviewer first, or let one claim the issue's review; merge after a pass that names the branch and the commit (a report), or the branch and the full commit SHA (review_issue's findings)."));
        }
        Ok(merge_tip)
    }

    /// manager.ts startMerge: the receipt; the merge runs in the background.
    pub async fn start(self: &Arc<Self>, core: &Arc<Runtime>, caller: &Value, issue_ref: &str, project: &Value, branch: &str, sha: &str) -> Result<Value, MailError> {
        let Some(issues) = self.issues.issues() else { return fail(503, "The issues are not live in the Rust core yet.") };
        let issue = issues.store.issue_by_ref(issue_ref).map_err(|e| MailError { status: e.status, message: e.message })?;
        let issue = Value::Object(issue);
        let (issue_id, key) = (text_of(&issue, "id"), text_of(&issue, "key"));
        let project_id = text_of(project, "id");
        // An issue of no project (an ALL- key) is merged in the project the merge names (ACH-223).
        if js::truthy(jsjson::get(&issue, "projectId")) && text_of(&issue, "projectId") != project_id {
            return fail(409, format!("{key} is not about {}.", text_of(project, "name")));
        }
        if !self.running.lock().unwrap_or_else(|p| p.into_inner()).insert(issue_id.clone()) {
            return fail(409, format!("{key} is already being merged. Its result comes as an update."));
        }
        let options = crate::merge_issue::Options { repo: text_of(project, "path").into(), branch: branch.into(), sha: sha.into(), issue_key: Some(key.clone()), temp_root: None, lock_dir: None };
        let work = (self.runner)(options);
        let (desk, core, branch_s, sha_s) = (self.clone(), core.clone(), branch.to_string(), sha.to_string());
        let for_super = js::is(caller, "role", "super");
        let short: String = sha.chars().take(7).collect();
        let task_key = key.clone();
        tokio::spawn(async move {
            let line = match work.await {
                // Main had it already (ACH-433): an outcome, not a refusal.
                Ok(result) if result.get("alreadyMerged") == Some(&Value::Bool(true)) => {
                    format!("Already merged: {branch_s} at {sha_s} is in local main (at {}), so merge_issue merged nothing again and ran no checks.", text_of(&result, "mergeSha"))
                }
                Ok(result) => {
                    let checks: Vec<String> = result.get("checks").and_then(Value::as_array).map(|c| c.iter().map(|c| format!("{} {}", text_of(c, "name"), js::string(c.get("exitCode")))).collect()).unwrap_or_default();
                    format!("Merged {branch_s} at {sha_s} into local main as {} (merge_issue, ACH-213): {} in the pinned worktree. Not pushed.", text_of(&result, "mergeSha"), checks.join(", "))
                }
                Err(message) => format!("merge_issue did not merge {branch_s} at {short}: {message} Main was not changed."),
            };
            if let Some(issues) = desk.issues.issues() {
                let mut patch = Map::new();
                patch.insert("activityText".into(), json!(line));
                match issues.store.update_issue(&issue_id, &Patch::from_json(&patch), (desk.clock)(), &Actor::Podcode) {
                    Ok(_) => {
                        let _ = issues.publish(&core).await;
                    }
                    Err(e) if e.status == 404 => {}
                    Err(_) => {}
                }
            }
            // Through the watcher: kept until the SuperAgent may take a turn, and across a restart.
            if for_super {
                desk.wakeups.note(&core, "merge_issue", &format!("merge:{issue_id}"), &format!("{task_key}: {line}")).await;
            }
            desk.running.lock().unwrap_or_else(|p| p.into_inner()).remove(&issue_id);
        });
        Ok(json!({
            "merging": { "issue": key, "branch": branch, "sha": sha },
            "note": format!("PodCode merges {branch} at {} itself (merge_issue): locked, checked in a pinned worktree, then main is fast-forwarded. The result goes on {key} and comes to you as an update. Complete the issue after it merges.", sha.chars().take(7).collect::<String>()),
        }))
    }
}

/// The desk's service: made at boot on the issues and the wake-ups, for take_action (ACH-411) to call.
pub struct IssueMergeService {
    desk: Arc<IssueMerge>,
    _comms: Arc<CommsService>,
}

impl IssueMergeService {
    pub fn new(issues: Arc<IssuesService>, wakeups: Arc<WakeupsService>, comms: Arc<CommsService>) -> IssueMergeService {
        IssueMergeService { desk: Arc::new(IssueMerge::new(issues, wakeups, real_runner(), Box::new(super::wakeups::now_ms))), _comms: comms }
    }
    /// The gate and start take_action merge calls (ACH-411).
    pub fn desk(&self) -> Arc<IssueMerge> {
        self.desk.clone()
    }
}

impl super::runtime::Service for IssueMergeService {
    fn name(&self) -> &'static str {
        "issue_merge"
    }
}

#[cfg(test)]
#[path = "issue_merge_tests.rs"]
mod tests;
