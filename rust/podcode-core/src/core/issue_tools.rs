//! The issue tools under core=rust (ACH-363, R11-5c): manager.ts claimTool, submitWithCommit and
//! createIssues over ACH-342's /api/comms dispatch, on ACH-343's SuperStore:
//! list_ready_issues, claim_issue, release_issue, submit_issue, review_issue, post_progress,
//! fail_issue, cancel_issue, reopen_issue and create_issues, with the ClaimCheck the store is handed
//! (scope by project, role fit, the reviewers the user made, reviews held by a handoff or reserved).
//! And the delegated takeover comms_tools.rs calls: a handoff with an issue takes its claim or review,
//! and a delegated review's report gives its verdict ([`IssueTools::handed_out`], [`IssueTools::reviewed`]).
//!
//! Each change is one store command (a read, check and write under its lock), then the view out
//! (Issues::publish, manager.ts publishSuper). What starts turns stays with the claim upkeep (ACH-388:
//! settleClaims' notices, warnLapsing, promptIdleToClaim) and the turn loop: a failed review's prompt to
//! its developer and the SuperAgent's note of a pass go through [`ClaimHooks`], no-ops until then.
//!
//! This slice keeps manager.ts's claim memory that these tools read and write: which issues each
//! agent's turns touched (claimTouches), when its claims were last renewed (claimRenewedAt) and the
//! reviews a lead or the SuperAgent named a reviewer for (reviewReservations). Touches are not cleared
//! at a turn's end until the turn loop runs here.

use super::comms::{Comms, CommsTool};
use super::issues::Issues;
use super::lifecycle::start_project_id;
use super::runtime::Runtime;
use crate::state::mailbox::MailError;
use crate::state::store::Store;
use crate::state::{js, jsjson, texts};
use podcode_core::superstore::{built_by, Actor, BatchItem, ClaimCheck, Issue, Patch, StoreError, Who};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex, RwLock};

/// The ten tools, as the dispatch names them.
pub const ISSUE_TOOLS: [&str; 10] = ["list_ready_issues", "claim_issue", "release_issue", "submit_issue", "review_issue", "post_progress", "fail_issue", "cancel_issue", "reopen_issue", "create_issues"];

/// shared/issues.ts ISSUE_TEXT_MAX and ISSUE_TITLE_MAX.
const ISSUE_TEXT_MAX: usize = 4000;
const ISSUE_TITLE_MAX: usize = 120;
const PRIORITIES: [&str; 5] = ["urgent", "high", "normal", "low", "none"];

/// What starts turns or reaches the SuperAgent, outside this slice (the turn loop, ACH-346; the claim
/// upkeep, ACH-388). No-ops until set: TypeScript too sends neither while no turn may start.
pub trait ClaimHooks: Send + Sync {
    /// A pass was noted for the SuperAgent (superPending, written here): its wake, the watcher's debounce.
    fn review_passed(&self, _note: &Value) {}
    /// manager.ts promptSentBack: the developer is told a review failed, as a turn of its own.
    fn sent_back(&self, _issue: &Value, _reviewer: &str, _findings: &str) {}
}

struct NoHooks;
impl ClaimHooks for NoHooks {}

/// manager.ts's claim memory these tools keep.
#[derive(Default)]
struct ClaimState {
    /// claimTouches: issues each agent's turns worked on since its last turn ended.
    touches: HashMap<String, HashSet<String>>,
    /// claimRenewedAt: when each agent's claims were last renewed.
    renewed_at: HashMap<String, f64>,
    /// reviewReservations: issue id to the reviewer a lead or the SuperAgent named, until when.
    reservations: HashMap<String, (String, f64)>,
}

pub struct IssueTools {
    issues: Arc<Issues>,
    comms: Arc<Comms>,
    state: Mutex<ClaimState>,
    /// manager.ts claimClock.
    clock: Box<dyn Fn() -> f64 + Send + Sync>,
    hooks: RwLock<Arc<dyn ClaimHooks>>,
}

fn fail<T>(status: u16, message: impl Into<String>) -> Result<T, MailError> {
    Err(MailError { status, message: message.into() })
}

fn store_error(e: StoreError) -> MailError {
    MailError { status: e.status, message: e.message }
}

fn field(v: &Value, key: &str) -> String {
    js::string(jsjson::get(v, key))
}

fn issue_field<'a>(issue: &'a Issue, key: &str) -> Option<&'a str> {
    issue.get(key).and_then(Value::as_str)
}

/// shared/agentProjects.ts worksOn: one of its chosen projects, or any for an agent on every project.
fn works_on(agent: &Value, project_id: &str) -> bool {
    match agent.get("projectIds") {
        Some(Value::Null) => true,
        Some(Value::Array(ids)) => ids.iter().any(|p| p == project_id),
        _ => false,
    }
}

/// shared/agentProjects.ts isAllProjects: `projectIds === null`.
fn is_all_projects(agent: &Value) -> bool {
    matches!(agent.get("projectIds"), Some(Value::Null))
}

/// The issue's project scope for this agent (manager.ts claimTool's inScope).
fn in_scope(agent: &Value, issue: &Issue) -> bool {
    match issue_field(issue, "projectId") {
        Some(project) => works_on(agent, project),
        None => is_all_projects(agent),
    }
}

/// manager.ts userReviewer: a reviewer the user made (ALL-D1).
fn user_reviewer(agent: &Value) -> bool {
    js::is(agent, "role", "reviewer") && !js::is(agent, "createdBy", "super") && !js::is(agent, "roleSetBy", "super")
}

/// The answers' brief: the issue without its activity, with how many events it has.
fn brief(issue: &Issue) -> Value {
    let mut out = issue.clone();
    let count = out.shift_remove("activity").and_then(|a| a.as_array().map(Vec::len)).unwrap_or(0);
    out.insert("activityCount".into(), json!(count));
    Value::Object(out)
}

/// manager.ts namesKey: the text names the key as a whole key, any case.
pub fn names_key(text: &str, key: &str) -> bool {
    let (lower_text, lower_key) = (text.to_lowercase(), key.to_lowercase());
    let bytes = lower_text.as_bytes();
    lower_text.match_indices(&lower_key).any(|(at, _)| {
        let before = at == 0 || !bytes[at - 1].is_ascii_alphanumeric();
        let after = bytes.get(at + lower_key.len()).is_none_or(|b| !b.is_ascii_digit());
        before && after
    })
}

/// manager.ts submissionRecord (ACH-213).
pub fn submission_record(branch: &str, sha: &str) -> String {
    format!("Submitted {branch} at {sha}.")
}

// ---- the inputs, as zod reads them (server/comms/tools.ts) ---------------------------------------

type Args = Map<String, Value>;

/// `z.string().trim().min(min).max(max)`: Ok(None) missing, Err for anything else not such a string.
fn text(args: &Args, key: &str, min: usize, max: usize) -> Result<Option<String>, ()> {
    match args.get(key) {
        None => Ok(None),
        Some(Value::String(s)) => {
            let s = js::trim(s);
            (min..=max).contains(&s.chars().count()).then(|| Some(s.to_string())).ok_or(())
        }
        Some(_) => Err(()),
    }
}

fn need(v: Result<Option<String>, ()>) -> Result<String, ()> {
    v?.ok_or(())
}

/// issueLabels: up to 10 strings, each trimmed to 1 to 30.
fn labels(args: &Args, key: &str) -> Result<Option<Vec<String>>, ()> {
    match args.get(key) {
        None => Ok(None),
        Some(Value::Array(list)) if list.len() <= 10 => list
            .iter()
            .map(|v| v.as_str().map(js::trim).filter(|s| (1..=30).contains(&s.chars().count())).map(str::to_owned).ok_or(()))
            .collect::<Result<Vec<_>, ()>>()
            .map(Some),
        Some(_) => Err(()),
    }
}

/// issueRef: a trimmed string of 1 to 40.
fn issue_ref(args: &Args) -> Result<String, ()> {
    need(text(args, "issue_id", 1, 40))
}

fn args_of(args: &Value) -> Args {
    args.as_object().cloned().unwrap_or_default()
}

impl IssueTools {
    pub fn new(issues: Arc<Issues>, comms: Arc<Comms>) -> Arc<IssueTools> {
        // manager.ts claimClock: the contract clock in a contract run (ACH-344), the wall clock otherwise.
        let clock = Box::new(super::wakeups::now_ms);
        Self::with_clock(issues, comms, clock)
    }

    /// With its claim clock set: tests replay TypeScript's traces with it.
    pub fn with_clock(issues: Arc<Issues>, comms: Arc<Comms>, clock: Box<dyn Fn() -> f64 + Send + Sync>) -> Arc<IssueTools> {
        Arc::new(IssueTools { issues, comms, state: Mutex::new(ClaimState::default()), clock, hooks: RwLock::new(Arc::new(NoHooks)) })
    }

    pub fn set_hooks(&self, hooks: Arc<dyn ClaimHooks>) {
        *self.hooks.write().unwrap() = hooks;
    }

    fn hooks(&self) -> Arc<dyn ClaimHooks> {
        self.hooks.read().unwrap().clone()
    }

    /// Registers the ten tools on the dispatch, and this desk for the handoffs comms_tools.rs makes.
    pub fn register(self: &Arc<Self>) {
        for tool in ISSUE_TOOLS {
            self.comms.register_tool(tool, Arc::new(Tool { desk: self.clone(), name: tool }));
        }
        self.comms.set_issue_desk(self.clone());
    }

    fn now(&self) -> f64 {
        (self.clock)()
    }

    /// manager.ts touchClaim: the agent's turn worked on the issue (ACH-150, M2).
    pub fn touch_claim(&self, agent_id: &str, issue_id: &str) {
        self.state.lock().unwrap().touches.entry(agent_id.to_string()).or_default().insert(issue_id.to_string());
    }

    /// manager.ts publishSuper after a change: settleClaims' part that changes the issues first (H3,
    /// ACH-147: an issue in review with no review under way, whose review a named reviewer was handed
    /// and has not reported, takes that reviewer's review, so it is never offered to someone else too),
    /// then the other slices' part (the updates feed sees the change and the review together, ACH-425)
    /// and the view out, once. settleClaims' notices are the claim upkeep's (ACH-388).
    pub(crate) async fn publish(&self, core: &Runtime) {
        let now = self.now();
        {
            let store = core.store.lock().await;
            for issue in self.issues.store.issue_snapshot().unwrap_or_default().iter() {
                if issue_field(issue, "status") != Some("in_review") || js::truthy(issue.get("review")) {
                    continue;
                }
                let Some((_, reviewer)) = Self::open_review_handoff(&store, issue) else { continue };
                if store.agent(&reviewer).is_none() {
                    continue;
                }
                let _ = self.issues.store.take_delegated_claim(issue_field(issue, "id").unwrap_or(""), &reviewer, true, &Actor::Podcode, now);
            }
        }
        let _ = self.issues.publish(core).await;
    }

    fn issue_now(&self, id: &str) -> Option<Issue> {
        self.issues.store.issue(id).ok()
    }

    /// The issue an argument names, by id or key, if any (no error).
    fn named(&self, reference: &str) -> Option<Issue> {
        self.issue_now(reference).or_else(|| self.issues.store.issue_by_ref(reference).ok())
    }

    // ---- what the claim upkeep reads and keeps (ACH-388, core/claim_upkeep.rs) ------------------

    /// The issues, for the claim upkeep's store commands.
    pub(crate) fn issues(&self) -> &Arc<Issues> { &self.issues }
    /// heldIssues, for the claim upkeep.
    pub(crate) fn held(&self, agent_id: &str) -> Vec<Issue> { self.held_issues(agent_id) }
    /// claimTouches: whether the agent's turns touched this issue since its last turn ended.
    pub(crate) fn touched(&self, agent_id: &str, issue_id: &str) -> bool {
        self.state.lock().unwrap().touches.get(agent_id).is_some_and(|t| t.contains(issue_id))
    }
    /// claimTouches.delete(id): a turn ended.
    pub(crate) fn clear_touches(&self, agent_id: &str) { self.state.lock().unwrap().touches.remove(agent_id); }
    /// claimRenewedAt.get(id).
    pub(crate) fn renewed_at(&self, agent_id: &str) -> f64 { self.state.lock().unwrap().renewed_at.get(agent_id).copied().unwrap_or(0.0) }
    pub(crate) fn set_renewed_at(&self, agent_id: &str, at: f64) { self.state.lock().unwrap().renewed_at.insert(agent_id.to_string(), at); }
    /// The ready issues claimTool's list_ready_issues offers this agent, `in_scope` deciding projects.
    pub(crate) fn ready_for(&self, store: &Store, agent: &Value, in_scope: &dyn Fn(&Issue) -> bool) -> Vec<Issue> {
        let id = field(agent, "id");
        let role = field(agent, "role");
        let taken = |issue: &Issue| Self::open_review_handoff(store, issue).is_some() || self.review_reserved_elsewhere(issue, &id);
        let who = Who { agent_id: Some(&id), role: Some(&role), reviews: user_reviewer(agent), review_taken: Some(&taken) };
        let found = self.issues.store.ready_issues(in_scope, &[], &who).unwrap_or(Value::Null);
        found.get("ready").and_then(Value::as_array).map(|r| r.iter().filter_map(|i| i.as_object().cloned()).collect()).unwrap_or_default()
    }
    /// manager.ts openReviewHandoff's reviewer, for settleClaims' takeover.
    pub(crate) fn review_handoff(store: &Store, issue: &Issue) -> Option<String> { Self::open_review_handoff(store, issue).map(|(_, to)| to) }

    // ---- the claim check's parts (manager.ts) ---------------------------------------------------

    /// manager.ts heldIssues: claims in progress and reviews under way.
    fn held_issues(&self, agent_id: &str) -> Vec<Issue> {
        Self::held_in(&self.issues.store.issue_snapshot().unwrap_or_default(), agent_id)
    }

    /// heldIssues over issues already read: what runs under the issue store's own lock reads none
    /// itself (ACH-465).
    fn held_in(issues: &[Issue], agent_id: &str) -> Vec<Issue> {
        issues.iter().filter(|g| {
            let status = issue_field(g, "status");
            let claim = g.get("claim").and_then(|c| c.get("agentId")).and_then(Value::as_str);
            let review = g.get("review");
            (claim == Some(agent_id) && status == Some("in_progress"))
                || (review.and_then(|r| r.get("agentId")).and_then(Value::as_str) == Some(agent_id) && !js::truthy(review.and_then(|r| r.get("verdict"))) && status == Some("in_review"))
        }).cloned().collect()
    }

    /// manager.ts claimWorking: mid-turn and not stuck, by the turn loop's own signs of life. A runner
    /// still closing after its turn (Antigravity's, until agy's process is gone) is busy, and its
    /// holder works on only while that turn was heard from lately (ACH-465).
    fn claim_working(&self, store: &Store, agent_id: &str) -> bool {
        let Some(agent) = store.agent(agent_id) else { return false };
        let status = field(agent, "status");
        let busy = self.comms.turns().busy(agent_id);
        if !(status == "working" || status == "waiting" || busy) {
            return self.comms.pending(store, agent_id) > 0 && !js::truthy(jsjson::get(agent, "stoppedByUser"));
        }
        if status == "waiting" {
            let started = jsjson::get(agent, "turnStartedAt").and_then(Value::as_f64);
            return started.is_none_or(|at| at == 0.0 || self.now() - at <= STUCK_WORKING_MS);
        }
        self.comms.turns().turn_alive(agent_id, self.now())
    }

    /// manager.ts claimTouched: its only claim always counts; with several, one its turns touched or whose key its branch carries.
    /// `issues` are the issues as the caller read them: the issue store's expire_claims calls this
    /// under its own lock, so it must not read them again (ACH-465).
    fn claim_touched(&self, store: &Store, agent_id: &str, issue_id: &str, issues: &[Issue]) -> bool {
        if self.state.lock().unwrap().touches.get(agent_id).is_some_and(|t| t.contains(issue_id)) {
            return true;
        }
        let held = Self::held_in(issues, agent_id);
        let issue = held.iter().find(|g| issue_field(g, "id") == Some(issue_id));
        let agent = store.agent(agent_id);
        let branch = agent.and_then(|a| a.get("workingIn")).and_then(|w| w.get("branch")).and_then(Value::as_str)
            .or_else(|| agent.and_then(|a| a.get("worktree")).and_then(|w| w.get("branch")).and_then(Value::as_str));
        if let (Some(issue), Some(branch)) = (issue, branch) {
            if names_key(branch, issue_field(issue, "key").unwrap_or("")) {
                return true;
            }
        }
        held.len() <= 1
    }

    /// manager.ts expireClaims: claims past their lease whose agent is not working on them go back.
    pub(crate) async fn expire_claims(&self, core: &Runtime, now: f64) {
        let expired = {
            let store = core.store.lock().await;
            let working = |agent: &str, issue: &str, issues: &[Issue]| self.claim_working(&store, agent) && self.claim_touched(&store, agent, issue, issues);
            self.issues.store.expire_claims(&working, now).unwrap_or_default()
        };
        if !expired.is_empty() {
            self.publish(core).await;
        }
    }

    /// manager.ts reviewBarred: why an agent may not hold an issue's review from a handoff, or None.
    pub fn review_barred(store: &Store, issue: &Issue, agent_id: &str) -> Option<String> {
        let Some(to) = store.agent(agent_id) else { return Some("it is not an agent on this Mac".into()) };
        let name = field(to, "name");
        if built_by(issue, agent_id) {
            return Some(format!("{name} built {}", issue_field(issue, "key").unwrap_or("")));
        }
        if !user_reviewer(to) {
            return Some(format!("{name} is not a reviewer the user made (ALL-D1)"));
        }
        None
    }

    /// manager.ts openReviewHandoff: the latest review handed to a named reviewer that has not reported.
    fn open_review_handoff(store: &Store, issue: &Issue) -> Option<(String, String)> {
        let activity = issue.get("activity").and_then(Value::as_array).cloned().unwrap_or_default();
        for e in activity.iter().rev() {
            let Some(message_id) = e.get("ref").and_then(Value::as_str).and_then(|r| r.strip_prefix("delegation:")) else { continue };
            let messages = store.messages();
            let Some(handoff) = messages.iter().find(|m| field(m, "id") == message_id) else { continue };
            if !jsjson::get(handoff, "delegation").is_some_and(|d| js::is(d, "kind", "review")) {
                continue;
            }
            let to = field(handoff, "toAgentId");
            if store.agent(&to).is_some() && Self::review_barred(store, issue, &to).is_some() {
                continue;
            }
            let reported = messages.iter().any(|m| field(m, "replyTo") == message_id && js::truthy(jsjson::get(m, "report")));
            return (!reported).then(|| (message_id.to_string(), to));
        }
        None
    }

    /// manager.ts reserveNamedReview (ACH-175): the SuperAgent or the issue's project lead names a
    /// reviewer in a message ("Rex, please review ACH-12"): that review is kept from other reviewers
    /// for REVIEW_RESERVE_MS. Narrow on purpose: the key and the word review in one line, an issue in
    /// review with no review under way, and a recipient that may review it.
    pub fn reserve_named_review(&self, store: &Store, message: &Value) {
        if js::truthy(jsjson::get(message, "delegation")) || js::truthy(jsjson::get(message, "report")) || js::truthy(jsjson::get(message, "side")) {
            return;
        }
        let (Some(to), Some(from)) = (store.agent(&field(message, "toAgentId")), store.agent(&field(message, "fromAgentId"))) else { return };
        let mut codes = vec![texts::NO_PROJECT_CODE.to_string()];
        codes.extend(store.projects().filter_map(|p| jsjson::get(p, "code").and_then(Value::as_str).filter(|c| !c.is_empty()).map(str::to_owned)));
        let text = field(message, "text");
        let mut keys: HashSet<String> = HashSet::new();
        for line in texts::without_decision_hint(&text).split('\n') {
            if names_review(line) {
                keys.extend(texts::issue_keys_in(line, Some(&codes)));
            }
        }
        if keys.is_empty() {
            return;
        }
        let super_id = store.agents().find(|a| js::is(a, "role", "super")).map(|a| field(a, "id"));
        let (to_id, from_id) = (field(to, "id"), field(from, "id"));
        for issue in self.issues.store.issue_snapshot().unwrap_or_default().iter() {
            if !keys.contains(issue_field(issue, "key").unwrap_or("")) || issue_field(issue, "status") != Some("in_review") || js::truthy(issue.get("review")) {
                continue;
            }
            let lead = issue_field(issue, "projectId").and_then(|p| store.project(p)).map(|p| field(p, "leadId"));
            if Some(&from_id) != super_id.as_ref() && Some(&from_id) != lead.as_ref() {
                continue;
            }
            if Self::review_barred(store, issue, &to_id).is_some() {
                continue;
            }
            self.state.lock().unwrap().reservations.insert(issue_field(issue, "id").unwrap_or("").to_string(), (to_id.clone(), self.now() + REVIEW_RESERVE_MS));
        }
    }

    /// manager.ts reviewReservedElsewhere.
    fn review_reserved_elsewhere(&self, issue: &Issue, agent_id: &str) -> bool {
        let id = issue_field(issue, "id").unwrap_or("").to_string();
        let mut state = self.state.lock().unwrap();
        let Some((holder, until)) = state.reservations.get(&id).cloned() else { return false };
        if until <= self.now() || issue_field(issue, "status") != Some("in_review") || js::truthy(issue.get("review")) {
            state.reservations.remove(&id);
            return false;
        }
        holder != agent_id
    }

    // ---- the tools (manager.ts claimTool) -------------------------------------------------------

    async fn call(&self, core: &Runtime, agent: &Value, tool: &str, args: &Args) -> Result<Value, MailError> {
        if tool == "submit_issue" && !js::is(agent, "role", "super") {
            return self.submit_with_commit(core, agent, args).await;
        }
        self.claim_tool(core, agent, tool, args).await
    }

    async fn claim_tool(&self, core: &Runtime, agent: &Value, tool: &str, args: &Args) -> Result<Value, MailError> {
        if js::is(agent, "role", "super") {
            return fail(403, "The SuperAgent hands out issues (update_issue, delegate_task); it does not claim them.");
        }
        let now = self.now();
        let id = field(agent, "id");
        let role = field(agent, "role");
        let scope = |issue: &Issue| in_scope(agent, issue);
        // A claim tool on an issue is work on it (ACH-150, M2).
        if let Some(Value::String(reference)) = args.get("issue_id") {
            if let Some(named) = self.named(reference) {
                self.touch_claim(&id, issue_field(&named, "id").unwrap_or(""));
            }
        }
        match tool {
            "list_ready_issues" => {
                let (Ok(wanted), Ok(limit)) = (labels(args, "labels"), limit(args)) else {
                    return fail(400, "Optionally give labels (up to 10) and a limit from 1 to 50.");
                };
                self.expire_claims(core, now).await;
                let store = core.store.lock().await;
                let taken = |issue: &Issue| Self::open_review_handoff(&store, issue).is_some() || self.review_reserved_elsewhere(issue, &id);
                let who = Who { agent_id: Some(&id), role: Some(&role), reviews: user_reviewer(agent), review_taken: Some(&taken) };
                let found = self.issues.store.ready_issues(&scope, &wanted.unwrap_or_default(), &who).map_err(store_error)?;
                drop(store);
                let ready: Vec<Value> = found.get("ready").and_then(Value::as_array).cloned().unwrap_or_default();
                let shown: Vec<Value> = ready.iter().take(limit).map(|i| brief(i.as_object().unwrap_or(&Map::new()))).collect();
                let note = if ready.is_empty() { "Nothing is ready for you now." } else { "Most urgent first. Take one with claim_issue." };
                Ok(json!({ "issues": shown, "more": ready.len().saturating_sub(limit), "blocked": found.get("blocked").cloned().unwrap_or(json!(0)), "note": note }))
            }
            "create_issues" => self.create_issues(core, agent, args, now).await,
            "post_progress" => {
                let (Ok(reference), Ok(note)) = (issue_ref(args), need(text(args, "note", 1, ISSUE_TEXT_MAX))) else {
                    return fail(400, "Give the issue's id or key and the progress note.");
                };
                let issue = self.issues.store.post_progress(&reference, &id, &note, now).map_err(store_error)?;
                self.state.lock().unwrap().renewed_at.insert(id.clone(), now);
                self.publish(core).await;
                Ok(json!({ "posted": brief(&issue), "note": "Posted to its activity; your lease runs 30 minutes from now." }))
            }
            "fail_issue" | "cancel_issue" => {
                let parsed = (|| {
                    let reference = issue_ref(args)?;
                    let reason = need(text(args, "reason", 1, 1000))?;
                    let duplicate = if tool == "cancel_issue" { text(args, "duplicate_of", 1, 40)? } else { None };
                    Ok::<_, ()>((reference, reason, duplicate))
                })();
                let Ok((reference, reason, duplicate)) = parsed else {
                    return fail(400, "Give the issue's id or key and the reason (up to 1,000 characters), and for a cancel optionally duplicate_of.");
                };
                let issue = if tool == "fail_issue" {
                    self.issues.store.fail_issue(&reference, &id, &reason, now)
                } else {
                    self.issues.store.cancel_issue(&reference, &Actor::Agent(id.clone()), Some(&reason), now, duplicate.as_deref())
                }
                .map_err(store_error)?;
                self.publish(core).await;
                Ok(if tool == "fail_issue" {
                    json!({ "failed": brief(&issue), "note": "Failed and freed. It still blocks what it blocks; the user or the SuperAgent retries it." })
                } else {
                    json!({ "canceled": brief(&issue), "note": "Canceled and freed. You can reopen_issue it." })
                })
            }
            "reopen_issue" => {
                let (Ok(reference), Ok(note)) = (issue_ref(args), text(args, "note", 0, 1000)) else {
                    return fail(400, "Give the issue's id or key, and optionally a note.");
                };
                let issue = self.issues.store.reopen_issue(&reference, &id, note.as_deref(), now).map_err(store_error)?;
                self.publish(core).await;
                Ok(json!({ "reopened": brief(&issue), "note": "Back to todo, ready to claim." }))
            }
            "review_issue" => {
                let verdict = args.get("verdict").and_then(Value::as_str).filter(|v| *v == "passed" || *v == "failed");
                let (Ok(reference), Some(verdict), Ok(findings)) = (issue_ref(args), verdict, need(text(args, "findings", 1, ISSUE_TEXT_MAX))) else {
                    return fail(400, "Give the issue's id or key, the verdict (passed or failed) and your findings.");
                };
                let issue = self.reviewed(core, &reference, agent, verdict == "passed", &findings, now).await?;
                Ok(if verdict == "passed" {
                    json!({ "reviewed": brief(&issue), "note": "Passed. The SuperAgent merges it and completes it; nothing more for you here." })
                } else {
                    json!({ "reviewed": brief(&issue), "note": "Failed. It is back in progress with its developer, who is told your findings." })
                })
            }
            "claim_issue" => {
                let Ok(reference) = issue_ref(args) else {
                    return fail(400, "Give the issue's id or key (ACH-25), and optionally a note of up to 1,000 characters.");
                };
                if js::is(agent, "autonomy", "readonly") {
                    return fail(403, "Plan-only agents can list ready issues, but need the user's approval to take one.");
                }
                self.expire_claims(core, now).await;
                let claimed = {
                    let store = core.store.lock().await;
                    let name_of = |agent_id: &str| store.agent(agent_id).map(|a| field(a, "name")).unwrap_or_else(|| "an agent that is gone".into());
                    let check = ClaimCheck { in_scope: &scope, name_of: &name_of, role: Some(&role), reviews: user_reviewer(agent) };
                    self.issues.store.claim_issue(&reference, &id, &check, now).map_err(store_error)?
                };
                self.state.lock().unwrap().renewed_at.insert(id.clone(), now);
                self.publish(core).await;
                let issue = claimed.get("issue").and_then(Value::as_object).cloned().unwrap_or_default();
                let renewed = js::truthy(claimed.get("renewed"));
                let key = issue_field(&issue, "key").unwrap_or("").to_string();
                if js::truthy(claimed.get("review")) {
                    let note = if renewed { "Renewed: the review is yours for another 30 minutes.".to_string() } else { format!("The review of {key} is yours; its developer keeps their claim. Review the work on its branch, then review_issue with passed or failed and your findings.") };
                    return Ok(json!({ "claimed": brief(&issue), "review": true, "renewed": renewed, "leaseUntil": issue.get("review").and_then(|r| r.get("leaseUntil")).cloned(), "note": note }));
                }
                let note = if renewed { "Renewed: you hold it for another 30 minutes.".to_string() } else { format!("It is yours. Work it on a branch named after {key} and cite {key} in every commit. When it is ready, submit_issue: a reviewer picks it up from there. release_issue if you stop.") };
                Ok(json!({ "claimed": brief(&issue), "renewed": renewed, "leaseUntil": issue.get("claim").and_then(|c| c.get("leaseUntil")).cloned(), "note": note }))
            }
            "release_issue" | "submit_issue" => {
                let (Ok(reference), Ok(note)) = (issue_ref(args), text(args, "note", 0, 1000)) else {
                    return fail(400, "Give the issue's id or key (ACH-25), and optionally a note of up to 1,000 characters.");
                };
                let issue = if tool == "release_issue" {
                    self.issues.store.release_issue(&reference, &Actor::Agent(id.clone()), note.as_deref(), now)
                } else {
                    self.issues.store.submit_issue(&reference, &id, note.as_deref(), now)
                }
                .map_err(store_error)?;
                self.publish(core).await;
                if tool == "release_issue" {
                    let review_given_back = issue_field(&issue, "status") == Some("in_review") && issue.get("claim").and_then(|c| c.get("agentId")).and_then(Value::as_str) != Some(id.as_str());
                    let note = if review_given_back { "The review is given back: the issue stays in review for another reviewer." } else { "It is back in the queue for another agent." };
                    return Ok(json!({ "released": brief(&issue), "note": note }));
                }
                Ok(json!({ "submitted": brief(&issue), "note": "It is in review and still yours. A free reviewer claims the review (ALL-D1); it is done only after the review passes and it is merged. If the review fails, it comes back to you with the findings." }))
            }
            other => fail(400, format!("Unknown tool {other}.")),
        }
    }

    /// manager.ts submitWithCommit (ACH-213): the branch and full SHA handed in, recorded on the issue.
    async fn submit_with_commit(&self, core: &Runtime, agent: &Value, args: &Args) -> Result<Value, MailError> {
        let parsed = (|| {
            let reference = issue_ref(args)?;
            let note = text(args, "note", 0, 1000)?;
            let branch = text(args, "branch", 1, 200)?;
            let sha = text(args, "sha", 0, 40)?;
            if let Some(sha) = &sha {
                if !(7..=40).contains(&sha.len()) || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
                    return Err(());
                }
            }
            Ok::<_, ()>((reference, note, branch, sha))
        })();
        let Ok((reference, note, given, sha)) = parsed else {
            return fail(400, "Give the issue, and optionally a note, the branch and the commit (7 to 40 hex characters) you hand in.");
        };
        let issue = self.issues.store.issue_by_ref(&reference).ok();
        let project = match &issue {
            Some(issue) => match issue_field(issue, "projectId") {
                Some(p) => core.store.lock().await.project(p).cloned(),
                None => None,
            },
            None => None,
        };
        let mut record = String::new();
        if let (Some(issue), Some(project)) = (&issue, &project) {
            let key = issue_field(issue, "key").unwrap_or("").to_string();
            let folder = std::path::PathBuf::from(field(project, "path"));
            let name = field(project, "name");
            let mut branch = given.as_ref().map(|b| b.strip_prefix("refs/heads/").unwrap_or(b).to_string()).or_else(|| issue_field(issue, "branch").map(str::to_owned));
            if branch.is_none() {
                let refs = crate::work::git::read(&["for-each-ref", "--format=%(refname:short)", "refs/heads/"], &folder).await;
                let named: Vec<String> = match refs {
                    Ok(r) if r.ok => r.out.split('\n').map(str::trim).filter(|r| !r.is_empty() && names_key(r, &key)).map(str::to_owned).collect(),
                    _ => vec![],
                };
                if named.len() == 1 {
                    branch = named.into_iter().next();
                } else if named.len() > 1 {
                    if let Some(sha) = &sha {
                        for candidate in &named {
                            let at = crate::work::git::read(&["rev-parse", "--verify", "--quiet", &format!("refs/heads/{candidate}^{{commit}}")], &folder).await;
                            if let Ok(at) = at {
                                if at.ok && at.out.trim().to_lowercase().starts_with(&sha.to_lowercase()) {
                                    branch = Some(candidate.clone());
                                }
                            }
                        }
                    }
                }
                if branch.is_none() {
                    if let Some(sha) = &sha {
                        return fail(409, format!("No single branch named after {key} is at {} in {name}: give the branch too.", &sha[..7.min(sha.len())]));
                    }
                }
            }
            if let Some(branch) = branch {
                let tip = crate::work::git::read(&["rev-parse", "--verify", "--quiet", &format!("refs/heads/{branch}^{{commit}}")], &folder).await;
                match tip {
                    Ok(tip) if tip.ok => {
                        let full = tip.out.trim().to_lowercase();
                        if let Some(sha) = &sha {
                            if !full.starts_with(&sha.to_lowercase()) {
                                return fail(409, format!("{branch} is at {}, not {}: submit the commit the branch is at.", &full[..7.min(full.len())], &sha[..7.min(sha.len())]));
                            }
                        }
                        record = submission_record(&branch, &full);
                    }
                    _ => {
                        if given.is_some() {
                            return fail(409, format!("There is no branch {branch} in {name}."));
                        }
                    }
                }
            }
        }
        let note = if record.is_empty() { note } else { Some(match &note { Some(n) => format!("{record} {n}"), None => record }) };
        let mut rest = Map::new();
        rest.insert("issue_id".into(), json!(reference));
        if let Some(note) = note {
            rest.insert("note".into(), json!(note));
        }
        self.claim_tool(core, agent, "submit_issue", &rest).await
    }

    /// manager.ts reviewed: the verdict on the review the agent holds, then the pass noted for the
    /// SuperAgent or the developer told (through the hooks).
    pub async fn reviewed(&self, core: &Runtime, reference: &str, agent: &Value, passed: bool, findings: &str, now: f64) -> Result<Issue, MailError> {
        let issue = self.issues.store.review_issue(reference, &field(agent, "id"), passed, findings, now).map_err(store_error)?;
        self.publish(core).await;
        let key = issue_field(&issue, "key").unwrap_or("").to_string();
        if passed {
            // The merge is the SuperAgent's (ALL-D17): it hears of the pass in its next update
            // (watcher.note: never news of its own doing, and only with a SuperAgent).
            let title = js::clip(issue_field(&issue, "title").unwrap_or(""), 80);
            let reviewer = field(agent, "id");
            let note = json!({ "agentId": reviewer, "key": format!("review-passed:{}:{}", issue_field(&issue, "id").unwrap_or(""), podcode_core::js::number_string(now)), "text": format!("{key} \"{title}\" passed review by {}; merge it with take_action, then complete it", field(agent, "name")), "at": podcode_core::js::js_num(self.now()) });
            let mut store = core.store.lock().await;
            let super_id = store.agents().find(|a| js::is(a, "role", "super")).map(|a| field(a, "id"));
            if super_id.is_some_and(|s| s != reviewer) {
                store.note_super(note.clone());
                drop(store);
                self.hooks().review_passed(&note);
            }
        } else {
            self.hooks().sent_back(&Value::Object(issue.clone()), &field(agent, "name"), findings);
        }
        Ok(issue)
    }

    /// manager.ts createIssues (ACH-133): a lead's batch in one of its projects.
    async fn create_issues(&self, core: &Runtime, agent: &Value, args: &Args, now: f64) -> Result<Value, MailError> {
        let id = field(agent, "id");
        // The new issues' keys are their project's code now.
        self.issues.refresh_codes(core).await;
        let store = core.store.lock().await;
        let leads = store.projects().any(|p| field(p, "leadId") == id);
        if !js::is(agent, "role", "lead") && !leads {
            return fail(403, "Only a lead creates issues in a batch.");
        }
        if js::is(agent, "autonomy", "readonly") {
            return fail(403, "Plan-only agents need the user's approval before creating issues.");
        }
        let Ok(input) = batch_input(args) else {
            return fail(400, "Give 1 to 25 issues, each with a ref and text, and optionally a title, labels, priority, assignee and needs (refs in the batch or issue keys).");
        };
        let project_id: Option<String> = match &input.project {
            Some(p) if p.to_uppercase() == texts::NO_PROJECT_CODE => None,
            Some(p) => {
                let upper = p.to_uppercase();
                match store.projects().find(|x| field(x, "code") == upper) {
                    Some(found) => Some(field(found, "id")),
                    None => Some(field(&project_ref(&store, p)?, "id")),
                }
            }
            None => start_project_id(agent).map(str::to_owned),
        };
        let allowed = match &project_id { Some(p) => works_on(agent, p), None => is_all_projects(agent) };
        if !allowed {
            return fail(403, "Create issues only in a project you work on.");
        }
        let project = project_id.as_deref().and_then(|p| store.project(p)).cloned();
        let picked = project.as_ref().and_then(|p| jsjson::get(p, "leadId")).and_then(Value::as_str).filter(|l| !l.is_empty()).and_then(|l| store.agent(l)).cloned();
        let refused = match &picked { Some(lead) => field(lead, "id") != id, None => !js::is(agent, "role", "lead") };
        if refused {
            return fail(403, match &picked {
                Some(lead) => format!("{} leads {}: only a project's lead creates a batch there.", field(lead, "name"), field(project.as_ref().unwrap(), "name")),
                None => "Only a lead creates issues in a batch.".into(),
            });
        }
        let mut items = vec![];
        for item in &input.issues {
            let agent_id = match &item.assignee {
                Some(a) => Some(field(&teammate(&store, a)?, "id")),
                None => None,
            };
            items.push(BatchItem { agent_id, ..item.batch.clone() });
        }
        // A need writes a blocks relation into the needed issue; in a led project only its lead does that.
        let scope_error: Mutex<Option<MailError>> = Mutex::new(None);
        let need_scope = |issue: &Issue| {
            if !in_scope(agent, issue) {
                return false;
            }
            let its = issue_field(issue, "projectId").and_then(|p| store.project(p));
            let its_lead = its.and_then(|p| jsjson::get(p, "leadId")).and_then(Value::as_str).filter(|l| !l.is_empty()).and_then(|l| store.agent(l));
            if let (Some(its), Some(lead)) = (its, its_lead) {
                if field(lead, "id") != id {
                    *scope_error.lock().unwrap() = Some(MailError { status: 403, message: format!("{} leads {}: only a project's lead adds a dependency to its issues, so the batch cannot need {}.", field(lead, "name"), field(its, "name"), issue_field(issue, "key").unwrap_or("")) });
                    return false;
                }
            }
            true
        };
        let parent = match &input.parent {
            Some(p) => Some(self.issues.store.issue_by_ref(p).map_err(store_error)?),
            None => None,
        };
        if let Some(parent) = &parent {
            if !need_scope(parent) {
                if let Some(e) = scope_error.lock().unwrap().take() {
                    return Err(e);
                }
                return fail(403, format!("{} is in a project you do not work on, so the batch cannot split it.", issue_field(parent, "key").unwrap_or("")));
            }
        }
        let made = self.issues.store.add_issue_batch(project_id.as_deref(), &id, &need_scope, &items, parent.as_ref().and_then(|p| issue_field(p, "id")), now);
        if let Some(e) = scope_error.lock().unwrap().take() {
            return Err(e);
        }
        let made = made.map_err(store_error)?;
        drop(store);
        self.publish(core).await;
        let created: Vec<Value> = made.iter().enumerate().map(|(i, g)| {
            let gid = issue_field(g, "id").unwrap_or("");
            let blocked_by: Vec<Value> = made.iter().filter(|b| b.get("relations").and_then(Value::as_array).is_some_and(|rs| rs.iter().any(|r| js::is(r, "type", "blocks") && field(r, "issueId") == gid))).map(|b| json!(issue_field(b, "key").unwrap_or(""))).collect();
            json!({ "ref": input.issues.get(i).map(|item| json!(item.batch.reference)).unwrap_or_else(jsjson::undefined), "key": issue_field(g, "key"), "id": gid, "blockedBy": blocked_by })
        }).collect();
        let batch = made.first().and_then(|g| g.get("batch")).and_then(|b| b.get("id")).cloned().unwrap_or_else(jsjson::undefined);
        Ok(json!({ "created": created, "batch": batch, "note": "Created. Idle agents they fit claim them; you get their updates at your next turn, and batch_finished once all are done, failed or canceled." }))
    }

    // ---- the delegated takeover (manager.ts commsTool, delegate_task with an issue) -------------

    /// Before a handoff with an issue is sent: the issue it names, checked as TypeScript checks it
    /// (scope; a claimed issue only its claimant's, ACH-131; one review thread, ACH-175).
    pub fn check_hand_out(&self, store: &Store, agent: &Value, reference: &str, kind: &str, to: &str, text: &str) -> Result<Issue, MailError> {
        let issue = self.issues.store.issue_by_ref(reference).map_err(store_error)?;
        let key = issue_field(&issue, "key").unwrap_or("").to_string();
        // The backlog is the SuperAgent's: its scope is every project, and it may hand a claimed issue on (ACH-411).
        let is_super = js::is(agent, "role", "super");
        if let Some(project) = issue_field(&issue, "projectId").filter(|_| !is_super) {
            if !works_on(agent, project) {
                return fail(403, format!("{key} is about a project you do not work on."));
            }
        }
        if kind == "implementation" && !is_super {
            if let Some(holder) = issue.get("claim").and_then(|c| c.get("agentId")).and_then(Value::as_str).filter(|h| *h != to) {
                let name = store.agent(holder).map(|a| field(a, "name")).unwrap_or_else(|| "another agent".into());
                return fail(409, format!("{key} is claimed by {name}. Only the SuperAgent hands a claimed issue to someone else; message {name}, or delegate a review instead."));
            }
        }
        if kind == "review" && issue_field(&issue, "status") == Some("in_review") {
            if let Some(review) = issue.get("review") {
                let reviewer = field(review, "agentId");
                let holder = store.agent(&reviewer).map(|a| field(a, "name")).unwrap_or_else(|| "another reviewer".into());
                if !js::truthy(review.get("verdict")) {
                    return fail(409, if reviewer == to {
                        format!("{holder} already holds the review of {key}, so this was not sent (ACH-175). Message {holder} with anything to add.")
                    } else {
                        format!("The review of {key} is under way with {holder}, so a second one was not sent (ACH-175). Message {holder}, or wait for its verdict; if it stalls, its lease lapses and the review is offered again.")
                    });
                }
                let activity = issue.get("activity").and_then(Value::as_array).cloned().unwrap_or_default();
                let seen: Vec<String> = activity.iter().flat_map(|e| texts::commits_in(Some(&format!("{} {}", field(e, "text"), field(e, "ref"))))).collect();
                if !texts::commits_in(Some(text)).iter().any(|sha| !seen.iter().any(|known| texts::same_commit(sha, known))) {
                    let passed_at = activity.iter().rev().find(|e| js::is(e, "kind", "comment") && field(e, "text").starts_with("Review passed"));
                    let at = passed_at.map(|e| texts::commits_in(Some(&field(e, "text")))).and_then(|c| c.last().cloned());
                    return fail(409, format!("{key} already passed review{} ({holder}) and waits to be merged, so a second review was not sent (ACH-175). For a delta review after its branch moved, name the new commit in the task.", at.map(|a| format!(" at {a}")).unwrap_or_default()));
                }
            }
        }
        Ok(issue)
    }

    /// After a handoff with an issue went out: the issue records it, and the recipient holds it as a
    /// claim would (ACH-147). The answer's issueNote, when there is one.
    /// The SuperAgent's handoff (`is_super`) is the backlog owner's: it is logged as the SuperAgent's,
    /// and it reassigns an issue claimed meanwhile (the store ends that claim, "reassigned").
    pub async fn handed_out(&self, core: &Runtime, from: &str, is_super: bool, issue: &Issue, kind: &str, receipt: &Value) -> Option<String> {
        let issue_id = issue_field(issue, "id").unwrap_or("").to_string();
        let key = issue_field(issue, "key").unwrap_or("").to_string();
        let to = field(receipt, "toAgentId");
        let to_name = jsjson::get(receipt, "toName").and_then(Value::as_str).map(str::to_owned);
        let assigns = kind == "implementation";
        let mut claim_note = None;
        let now_issue = self.issue_now(&issue_id);
        let by = if is_super { Actor::Super } else { Actor::Agent(from.to_string()) };
        let claimed_meanwhile = if assigns && !is_super { now_issue.as_ref().and_then(|g| g.get("claim")).filter(|c| field(c, "agentId") != to).cloned() } else { None };
        if let Some(claim) = &claimed_meanwhile {
            let holder = core.store.lock().await.agent(&field(claim, "agentId")).map(|a| field(a, "name")).unwrap_or_else(|| "another agent".into());
            claim_note = Some(format!("{key} was claimed by {holder} while this was being sent, so it stays theirs; the handoff is logged on it, unassigned."));
        }
        let name = to_name.unwrap_or_else(|| "an agent".into());
        let mut patch = Map::new();
        if assigns && claimed_meanwhile.is_none() {
            patch.insert("agentId".into(), json!(to));
            patch.insert("forUser".into(), json!(false));
            patch.insert("delegationId".into(), json!(field(receipt, "id")));
        }
        patch.insert("activityText".into(), json!(if claimed_meanwhile.is_some() { format!("Handed to {name} as {kind}, not assigned: it was claimed meanwhile.") } else { format!("Handed to {name} as {kind}.") }));
        patch.insert("activityRef".into(), json!(format!("delegation:{}", field(receipt, "id"))));
        match self.issues.store.update_issue(&issue_id, &Patch::from_json(&patch), (self.clock)(), &by) {
            Ok(_) => self.publish(core).await,
            Err(e) if e.status == 404 => {}
            Err(_) => {}
        }
        let take = if assigns { Some("work") } else if kind == "review" { Some("review") } else { None };
        let (barred, known) = {
            let store = core.store.lock().await;
            let known = store.agent(&to).is_some();
            let barred = if take == Some("review") && known { Self::review_barred(&store, issue, &to) } else { None };
            (barred, known)
        };
        if let Some(barred) = &barred {
            claim_note = Some(format!("Sent, but {barred}, so this takes no review of {key}: its report gives no verdict, and a reviewer the user made is still offered the review (ACH-150)."));
        }
        if let (Some(take), None, None, true) = (take, &barred, &claimed_meanwhile, known) {
            if let Ok(Some(_)) = self.issues.store.take_delegated_claim(&issue_id, &to, take == "review", &by, (self.clock)()) {
                self.touch_claim(&to, &issue_id);
                self.publish(core).await;
            }
        }
        claim_note
    }
}

/// staleMail.ts REVIEW_RESERVE_MS.
const REVIEW_RESERVE_MS: f64 = 15.0 * 60_000.0;

/// `/\breview/i`: the word review starts somewhere in the line (review, reviewer, Reviewing).
fn names_review(line: &str) -> bool {
    let lower = line.to_lowercase();
    let bytes = lower.as_bytes();
    lower.match_indices("review").any(|(at, _)| at == 0 || !(bytes[at - 1].is_ascii_alphanumeric() || bytes[at - 1] == b'_'))
}

/// manager.ts STUCK_WORKING_MS: a turn waiting on the user keeps its claims this long.
const STUCK_WORKING_MS: f64 = 45.0 * 60.0 * 1000.0;

/// `limit` for list_ready_issues: an integer 1 to 50, 20 by default.
fn limit(args: &Args) -> Result<usize, ()> {
    match args.get("limit") {
        None => Ok(20),
        Some(Value::Number(n)) => n.as_f64().filter(|x| x.fract() == 0.0 && (1.0..=50.0).contains(x)).map(|x| x as usize).ok_or(()),
        Some(_) => Err(()),
    }
}

struct BatchEntry {
    batch: BatchItem,
    assignee: Option<String>,
}

struct BatchInput {
    project: Option<String>,
    parent: Option<String>,
    issues: Vec<BatchEntry>,
}

/// createIssuesInput.
fn batch_input(args: &Args) -> Result<BatchInput, ()> {
    let project = text(args, "project", 1, 200)?;
    let parent = text(args, "parent", 1, 40)?;
    let Some(Value::Array(list)) = args.get("issues") else { return Err(()) };
    if list.is_empty() || list.len() > 25 {
        return Err(());
    }
    let mut issues = vec![];
    for raw in list {
        let item = raw.as_object().ok_or(())?;
        let reference = need(text(item, "ref", 1, 40))?;
        let body = need(text(item, "text", 1, ISSUE_TEXT_MAX))?;
        let title = text(item, "title", 1, ISSUE_TITLE_MAX)?;
        let labels = labels(item, "labels")?;
        let priority = match item.get("priority") {
            None => None,
            Some(Value::String(p)) if PRIORITIES.contains(&p.as_str()) => Some(p.clone()),
            Some(_) => return Err(()),
        };
        let assignee = text(item, "assignee", 1, 100)?;
        let needs = match item.get("needs") {
            None => vec![],
            Some(Value::Array(n)) if n.len() <= 25 => n.iter().map(|v| v.as_str().map(js::trim).filter(|s| (1..=40).contains(&s.chars().count())).map(str::to_owned).ok_or(())).collect::<Result<Vec<_>, ()>>()?,
            Some(_) => return Err(()),
        };
        issues.push(BatchEntry {
            batch: BatchItem { reference, text: json!(body), title: title.map(Value::String), labels: labels.map(|l| json!(l)), priority: priority.map(Value::String), agent_id: None, needs },
            assignee,
        });
    }
    Ok(BatchInput { project, parent, issues })
}

/// manager.ts teammate: an agent by id or name, never the SuperAgent.
fn teammate(store: &Store, reference: &str) -> Result<Value, MailError> {
    let key = js::trim(reference);
    let agent = store.agent(key).cloned().or_else(|| store.agents().find(|a| field(a, "name").to_lowercase() == key.to_lowercase()).cloned());
    let Some(agent) = agent else { return fail(404, format!("No agent called {key}.")) };
    if js::is(&agent, "role", "super") {
        return fail(400, "The SuperAgent cannot run that command on itself.");
    }
    Ok(agent)
}

/// manager.ts projectRef: a project by id or name, else 404 with how to add one at the autonomy level.
pub(super) fn project_ref(store: &Store, reference: &str) -> Result<Value, MailError> {
    let trimmed = js::trim(reference);
    let key = trimmed.to_lowercase();
    if let Some(found) = store.projects().find(|p| field(p, "id") == trimmed || field(p, "name").to_lowercase() == key) {
        return Ok(found.clone());
    }
    let level = store.settings().get("superAutonomy").and_then(Value::as_str).filter(|l| ["ask", "standard", "full"].contains(l)).unwrap_or("full");
    let add = if level == "full" {
        "add a new one yourself with take_action (kind project) if the work needs it, and say so in one line"
    } else {
        "adding a new one is an ask-first step at your Autonomy level (ask_user with for_action, kind project)"
    };
    fail(404, format!("No project called {reference}. Use one of the user's projects; {add}."))
}

/// One of the ten tools on the dispatch.
struct Tool {
    desk: Arc<IssueTools>,
    name: &'static str,
}

impl CommsTool for Tool {
    fn call<'a>(&'a self, core: &'a Runtime, caller: &'a Value, args: &'a Value) -> Pin<Box<dyn Future<Output = Result<Value, MailError>> + Send + 'a>> {
        Box::pin(async move { self.desk.call(core, caller, self.name, &args_of(args)).await })
    }
}

/// The service: once the issues and mail are up, the ten tools are registered on the dispatch.
pub struct IssueToolsService {
    issues: Arc<super::issues::IssuesService>,
    comms: Arc<super::comms::CommsService>,
}

impl IssueToolsService {
    pub fn new(issues: Arc<super::issues::IssuesService>, comms: Arc<super::comms::CommsService>) -> IssueToolsService {
        IssueToolsService { issues, comms }
    }
}

impl super::runtime::Service for IssueToolsService {
    fn name(&self) -> &'static str {
        "issue_tools"
    }
    fn start(&self, _core: Arc<Runtime>) {
        if let (Some(issues), Some(comms)) = (self.issues.issues(), self.comms.comms()) {
            IssueTools::new(issues, comms).register();
        }
    }
}

#[cfg(test)]
#[path = "issue_tools_tests.rs"]
mod tests;
