//! review_sandbox under core=rust (ACH-426): manager.ts reviewSandboxTool, the entry point, and
//! sandboxDone, what a run's end does. The comms dispatch has already let in only the SuperAgent,
//! reviewers and testers (comms_tools.rs). The entry parses the input as reviewSandboxInput does, refuses
//! the SuperAgent and anyone below Full access, and needs the review of the issue held by the caller,
//! the issue's project and its last submission (the branch and full SHA submit_issue recorded). One run
//! per issue and SHA at a time; it runs in the background on review_sandbox.rs (ACH-407), given to the
//! tool so tests can stand in for it. Its end puts sandboxLine on the issue and hands the reviewer's
//! prompt to the turn loop (`TurnHost::sandbox_result`), which starts it as a turn once the reviewer
//! is free (deliverSandbox).

use super::comms::{CommsService, CommsTool};
use super::issues::IssuesService;
use super::runtime::Runtime;
use crate::state::js;
use crate::state::mailbox::MailError;
use podcode_core::superstore::{Actor, Patch};
use serde_json::{json, Map, Value};
use std::collections::HashSet;
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::{Arc, Mutex, OnceLock, Weak};

fn fail<T>(status: u16, message: impl Into<String>) -> Result<T, MailError> {
    Err(MailError { status, message: message.into() })
}

/// What a run is: reviewSandbox on the repository at the submitted SHA, with the default checks onto
/// local main. Its SandboxResult, or why it could not run.
pub type Runner = Arc<dyn Fn(PathBuf, String) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send>> + Send + Sync>;

/// The runner podcode-core runs sandboxes with: review_sandbox.rs, from this process's environment.
pub fn real_runner() -> Runner {
    Arc::new(|repo, sha| {
        Box::pin(async move {
            let env: Vec<(String, String)> = std::env::vars().collect();
            let options = crate::review_sandbox::Options { repo, sha, ..Default::default() };
            crate::review_sandbox::review_sandbox(&options, &env).await
        })
    })
}

/// The first `n` characters (the SHAs and tree ids here are ASCII hex).
fn head(text: &str, n: usize) -> String {
    text.chars().take(n).collect()
}

/// manager.ts lastSubmission: the branch and full SHA of the issue's latest move into review by an
/// agent, when its text holds the record; None when that move has none.
pub fn last_submission(issue: &Value) -> Option<(String, String)> {
    let activity = issue.get("activity").and_then(Value::as_array)?;
    let pattern = regex::Regex::new(r"Submitted (\S+) at ([0-9a-f]{40})\.").unwrap();
    for e in activity.iter().rev() {
        if !js::is(e, "kind", "status") || !js::is(e, "to", "in_review") || !e.get("by").is_some_and(|by| js::is(by, "kind", "agent")) {
            continue;
        }
        let text = e.get("text").and_then(Value::as_str).unwrap_or("");
        return pattern.captures(text).map(|c| (c[1].to_string(), c[2].to_string()));
    }
    None
}

/// manager.ts sandboxLine: the result's one line for the issue.
pub fn sandbox_line(key: &str, branch: &str, sha: &str, result: &Value) -> String {
    let at = format!("review_sandbox for {key}, {branch} at {}", head(sha, 10));
    let conflicts: Vec<String> = result.get("conflicts").and_then(Value::as_array).map(|c| c.iter().map(|x| js::string(Some(x))).collect()).unwrap_or_default();
    if !conflicts.is_empty() {
        return format!("{at}: conflicts with main in {}. Nothing was run.", conflicts.join(", "));
    }
    if !js::truthy(result.get("merged")) {
        let why = match result.get("error") {
            None | Some(Value::Null) => "the trial merge failed".to_string(),
            some => js::string(some),
        };
        return format!("{at}: could not run: {why}.");
    }
    let checks: Vec<String> = result.get("checks").and_then(Value::as_array).cloned().unwrap_or_default().iter().map(|c| {
        let ran = if js::truthy(c.get("timedOut")) {
            "timed out".to_string()
        } else if c.get("exitCode") == Some(&Value::Null) {
            "did not run".to_string()
        } else {
            format!("exit {}", js::string(c.get("exitCode")))
        };
        let counts = match c.get("counts").filter(|v| js::truthy(Some(v))) {
            Some(n) => {
                let failed = if js::truthy(n.get("fail")) { format!(", {} failed", js::string(n.get("fail"))) } else { String::new() };
                format!(" ({}/{} passed{failed})", js::string(n.get("pass")), js::string(n.get("tests")))
            }
            None => String::new(),
        };
        format!("{} {ran}{counts}", js::string(c.get("name")))
    }).collect();
    let tree = match result.get("tree").and_then(Value::as_str) {
        Some(t) => head(t, 7),
        None => "undefined".into(),
    };
    let base = head(&js::string(result.get("baseSha")), 7);
    let verdict = if js::truthy(result.get("ok")) { "All checks passed." } else { "Not all checks passed." };
    format!("{at}: merged onto main {base} (tree {tree}); {}. {verdict} Logs: {}", checks.join(", "), js::string(result.get("logs")))
}

/// `o.key` copied when it is there (JSON.stringify leaves out what is undefined, keeps null).
fn keep(out: &mut Map<String, Value>, from: &Value, key: &str, to: &str) {
    if let Some(v) = from.get(key) {
        out.insert(to.into(), v.clone());
    }
}

/// manager.ts sandboxDone's prompt: the line, then the result in full (its checks' names, exit codes,
/// timeouts, counts, logs and errors), and what to do with it.
pub fn sandbox_prompt(key: &str, line: &str, result: &Value) -> String {
    let mut detail = Map::new();
    keep(&mut detail, result, "merged", "merged");
    keep(&mut detail, result, "conflicts", "conflicts");
    keep(&mut detail, result, "tree", "tree");
    keep(&mut detail, result, "baseSha", "base");
    let checks: Vec<Value> = result.get("checks").and_then(Value::as_array).cloned().unwrap_or_default().iter().map(|c| {
        let mut out = Map::new();
        keep(&mut out, c, "name", "name");
        keep(&mut out, c, "exitCode", "exitCode");
        // `c.timedOut || undefined`: there only when it timed out.
        if js::truthy(c.get("timedOut")) {
            keep(&mut out, c, "timedOut", "timedOut");
        }
        keep(&mut out, c, "counts", "counts");
        keep(&mut out, c, "log", "log");
        keep(&mut out, c, "error", "error");
        Value::Object(out)
    }).collect();
    detail.insert("checks".into(), Value::Array(checks));
    keep(&mut detail, result, "logs", "logs");
    if js::truthy(result.get("error")) {
        keep(&mut detail, result, "error", "error");
    }
    format!(
        "PodCode (ACH-213): the review_sandbox you started for {key} finished.\n{line}\n\nIn full (logs are files you can read):\n{}\n\nUse it in your review: review_issue with passed or failed, naming the branch and the full SHA.",
        podcode_core::js::stringify_pretty(&Value::Object(detail))
    )
}

/// What a run that could not finish says (manager.ts's catch): nothing merged, the reason as its error.
fn lost(sha: &str, message: &str) -> Value {
    json!({ "sha": sha, "base": "main", "baseSha": "", "merged": false, "conflicts": [], "tree": null, "checks": [], "mutations": [], "ok": false, "logs": "", "error": message })
}

/// review_sandbox's desk: the entry point and what a run's end does.
pub struct SandboxDesk {
    issues: Arc<IssuesService>,
    comms: Arc<CommsService>,
    runner: Runner,
    clock: Box<dyn Fn() -> f64 + Send + Sync>,
    /// One run per issue and SHA at a time (manager.ts sandboxesRunning).
    running: Mutex<HashSet<String>>,
    /// The runtime, for what a run's end does after the call has answered.
    core: OnceLock<Weak<Runtime>>,
}

impl SandboxDesk {
    pub fn new(issues: Arc<IssuesService>, comms: Arc<CommsService>, runner: Runner, clock: Box<dyn Fn() -> f64 + Send + Sync>) -> Arc<SandboxDesk> {
        Arc::new(SandboxDesk { issues, comms, runner, clock, running: Mutex::new(HashSet::new()), core: OnceLock::new() })
    }

    pub fn set_core(&self, core: &Arc<Runtime>) {
        let _ = self.core.set(Arc::downgrade(core));
    }

    /// manager.ts reviewSandboxTool: the receipt; the run goes on in the background.
    pub async fn start(self: &Arc<Self>, core: &Runtime, caller: &Value, args: &Value) -> Result<Value, MailError> {
        // reviewSandboxInput: issue_id, a string of 1 to 40 characters once trimmed.
        let issue_ref = match args.get("issue_id").and_then(Value::as_str).map(js::trim) {
            Some(r) if (1..=40).contains(&r.encode_utf16().count()) => r.to_string(),
            _ => return fail(400, "Give the issue (id or key) whose review you hold."),
        };
        if js::is(caller, "role", "super") {
            return fail(403, "The SuperAgent does not run project code: the reviewer holding the review runs review_sandbox.");
        }
        if !js::is(caller, "autonomy", "full") {
            return fail(403, "review_sandbox runs the project's own scripts (its tests and build), so only an agent at Full access may run it.");
        }
        let Some(issues) = self.issues.issues() else { return fail(503, "The issues are not live in the Rust core yet.") };
        let issue = Value::Object(issues.store.issue_by_ref(&issue_ref).map_err(|e| MailError { status: e.status, message: e.message })?);
        let key = js::string(issue.get("key"));
        let caller_id = js::string(caller.get("id"));
        let review = issue.get("review");
        let holds = js::is(&issue, "status", "in_review") && review.is_some_and(|r| js::is(r, "agentId", &caller_id)) && !js::truthy(review.and_then(|r| r.get("verdict")));
        if !holds {
            return fail(409, format!("You do not hold the review of {key}. claim_issue it while it is in review, then run review_sandbox."));
        }
        let project = match issue.get("projectId").and_then(Value::as_str).filter(|p| !p.is_empty()) {
            Some(id) => core.store.lock().await.project(id).cloned(),
            None => None,
        };
        let Some(project) = project else { return fail(409, format!("{key} is about no project, so there is no repository to merge it in.")) };
        let Some((branch, sha)) = last_submission(&issue) else {
            return fail(409, format!("{key} has no submitted branch and commit on record. Ask its developer to submit_issue again: it records them now."));
        };
        let issue_id = js::string(issue.get("id"));
        let running_key = format!("{issue_id}:{sha}");
        if !self.running.lock().unwrap_or_else(|p| p.into_inner()).insert(running_key.clone()) {
            return fail(409, format!("review_sandbox is already running for {key} at {}. Its result comes as a new turn.", head(&sha, 7)));
        }
        let work = (self.runner)(PathBuf::from(js::string(project.get("path"))), sha.clone());
        let (desk, branch_s, sha_s, key_s) = (self.clone(), branch.clone(), sha.clone(), key.clone());
        tokio::spawn(async move {
            let result = work.await.unwrap_or_else(|message| lost(&sha_s, &message));
            desk.done(&caller_id, &issue_id, &key_s, &branch_s, &sha_s, &result).await;
            desk.running.lock().unwrap_or_else(|p| p.into_inner()).remove(&running_key);
        });
        Ok(json!({
            "started": true, "issue": key, "branch": branch, "sha": sha,
            "note": format!("review_sandbox merges {branch} at {} onto main and runs its typecheck, suite and bundle guard. It takes a few minutes: the result goes on {key} and comes to you as a new turn. Do not wait for it.", head(&sha, 7)),
        }))
    }

    /// manager.ts sandboxDone: one line on the issue, and the full result to the reviewer as a turn.
    async fn done(&self, agent_id: &str, issue_id: &str, key: &str, branch: &str, sha: &str, result: &Value) {
        // A run that ends while PodCode shuts down is left: nothing on the issue, no turn.
        if self.core.get().and_then(Weak::upgrade).is_some_and(|core| core.shutting_down()) { return; }
        let line = sandbox_line(key, branch, sha, result);
        if let (Some(issues), Some(core)) = (self.issues.issues(), self.core.get().and_then(Weak::upgrade)) {
            let mut patch = Map::new();
            patch.insert("activityText".into(), json!(line));
            // An issue deleted meanwhile: nothing to write on (TypeScript's 404 is passed over too).
            if issues.store.update_issue(issue_id, &Patch::from_json(&patch), (self.clock)(), &Actor::Podcode).is_ok() {
                let _ = issues.publish(&core).await;
            }
        }
        let prompt = sandbox_prompt(key, &line, result);
        if let Some(comms) = self.comms.comms() {
            comms.turns().sandbox_result(agent_id, &line, &prompt);
        }
    }
}

/// review_sandbox, as the comms dispatch calls it.
pub struct ReviewSandboxTool(pub Arc<SandboxDesk>);

impl CommsTool for ReviewSandboxTool {
    fn call<'a>(&'a self, core: &'a Runtime, caller: &'a Value, args: &'a Value) -> Pin<Box<dyn Future<Output = Result<Value, MailError>> + Send + 'a>> {
        Box::pin(self.0.start(core, caller, args))
    }
}

#[cfg(test)]
#[path = "sandbox_tool_tests.rs"]
mod tests;
