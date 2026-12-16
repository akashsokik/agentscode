//! The claim upkeep under core=rust (ACH-388): manager.ts settleClaims and its notices, warnLapsing,
//! promptToClaim and promptIdleToClaim, and the claim hooks the glue calls during a turn
//! (touchClaimsIn, touchClaimsByBranch, renewClaims, freeClaimsOf, claimTouched, claimWorking).
//!
//! It lives in the turn loop's actor because it starts turns and reads their state (busy, queued,
//! the turns PodCode has in flight), as the manager's does. The claims themselves are ACH-363's
//! IssueTools': its touches and renewal times, its ready list and the SuperStore's commands. A change
//! to the issues it makes here is published after the actor lets go of the Store
//! ([`Upkeep::publish`]), which comes back as [`Cmd::IssuesChanged`] (manager.ts publishSuper:
//! settleClaims, then one prompt pass).
//!
//! Its memory starts with the actor: notices only for events after that (noticesFrom), and the
//! holders whose leases the start refreshed asked once to resume or release (resumePending).
//! review_sandbox's results (sandboxDone's hand-off, ACH-426) wait here too, until their reviewer may
//! take a turn (deliverSandbox, sandboxPending).

use super::*;
use crate::core_runtime::issue_tools::{names_key, IssueTools};
use crate::wakeups::gate::{podcode_held, GateSettings, TurnFacts};
use podcode_core::superstore::{Actor, Issue};

/// manager.ts CLAIM_PROMPTS_IN_FLIGHT: PodCode's own claim turns at once.
pub(super) const CLAIM_PROMPTS_IN_FLIGHT: usize = 2;
/// superAgent.ts CLAIM_WARN_MS: how long before a lease ends its holder is warned.
const CLAIM_WARN_MS: f64 = 5.0 * 60_000.0;
/// manager.ts CLAIM_SUGGEST_MS: an issue offered to one agent is not offered to another this long.
const CLAIM_SUGGEST_MS: f64 = 5.0 * 60_000.0;
/// superAgent.ts CLAIM_RENEW_EVERY_MS.
const CLAIM_RENEW_EVERY_MS: f64 = 60_000.0;
/// shared/superAgent.ts STUCK_QUIET_MS and STUCK_WORKING_MS.
pub(super) const STUCK_QUIET_MS: f64 = 15.0 * 60_000.0;
pub(super) const STUCK_WORKING_MS: f64 = 45.0 * 60_000.0;

/// manager.ts claimWorking's last rule: a turn never heard from counts as alive (`last === undefined`);
/// else it is alive while its last sign of life is within the quiet limit, or the age rule's while a
/// tool call runs. The turn loop's claimWorking and the issue tools' (through TurnHost) both ask it.
pub(super) fn turn_alive(last: Option<i64>, tools_running: bool, now: f64) -> bool {
    last.is_none_or(|last| now - last as f64 <= if tools_running { STUCK_WORKING_MS } else { STUCK_QUIET_MS })
}

/// The manager's claim memory that the upkeep keeps.
#[derive(Default)]
pub(super) struct Upkeep {
    /// noticesFrom: events before the start are not told again.
    pub notices_from: f64,
    /// splitNoticed: activity events already told (issue id and index).
    split_noticed: HashSet<String>,
    /// lapseWarned: leases warned of (issue, claim or review, lease end).
    lapse_warned: HashSet<String>,
    /// lapseWarnedProgress: a warned claim's progress when warned.
    lapse_warned_progress: HashMap<String, f64>,
    /// claimToolWork: tool calls naming a held issue's key, per issue and holder.
    claim_tool_work: HashMap<String, f64>,
    /// claimSuggested: issue id to the agent it was offered to, and when.
    pub claim_suggested: HashMap<String, (String, f64)>,
    /// claimPromptedFor: the ready issues an agent was last prompted about.
    pub claim_prompted_for: HashMap<String, String>,
    /// resumePending: holders whose claims outlived a restart, not yet asked.
    resume_pending: HashSet<String>,
    /// sandboxPending (ACH-223): review_sandbox results (line, prompt) waiting for their reviewer to be
    /// free, by agent, in the order they first waited.
    pub sandbox_pending: Vec<(String, Vec<(String, String)>)>,
    /// lapseWarnTurns: agents whose turn PodCode started to warn of a lapse.
    pub lapse_warn_turns: HashSet<String>,
    /// settlingClaims.
    settling: bool,
    /// The SuperStore changed here: publish once the Store is free.
    pub publish: bool,
}

/// deliverSandbox's prompt: the waiting results' prompts, one turn.
pub(super) fn sandbox_turn_text(waiting: &[(String, String)]) -> String {
    waiting.iter().map(|(_, prompt)| prompt.as_str()).collect::<Vec<_>>().join("\n\n---\n\n")
}

fn s<'a>(v: &'a Value, key: &str) -> &'a str { v.get(key).and_then(Value::as_str).unwrap_or("") }
fn is<'a>(v: &'a Issue, key: &str) -> &'a str { v.get(key).and_then(Value::as_str).unwrap_or("") }
fn clip(text: &str, max: usize) -> String { podcode_core::turns::glue::clip(text, max) }
fn activity(issue: &Issue) -> Vec<Value> { issue.get("activity").and_then(Value::as_array).cloned().unwrap_or_default() }
fn num(v: Option<&Value>) -> f64 { v.and_then(Value::as_f64).unwrap_or(0.0) }

impl Loop {
    fn desk(&self) -> Option<Arc<IssueTools>> { self.comms.as_ref().and_then(|c| c.issue_desk()) }
    /// manager.ts claimClock: the wall clock, moved by contract tests.
    fn claim_clock() -> f64 { super::super::wakeups::now_ms() }

    /// manager.ts init's part (ACH-150, L3): claims outlived the restart; each holder gets a fresh lease and
    /// is asked once to resume or release. Claims and reviews of agents that are gone go back.
    pub(super) fn seed_upkeep(&mut self, store: &Store) {
        let now = Self::claim_clock();
        self.st.upkeep.notices_from = now;
        let Some(desk) = self.desk() else { return };
        let issues = desk.issues().clone();
        let exists = |id: &str| store.has_agent(id);
        let gone = issues.store.free_claims(&|g| g.get("claim").and_then(|c| c.get("agentId")).and_then(Value::as_str).is_some_and(|a| !store.has_agent(a)), "the agent no longer exists", now, &Actor::Podcode).unwrap_or_default();
        let reviews = issues.store.free_reviews(&|r, _| r.get("agentId").and_then(Value::as_str).is_some_and(|a| !store.has_agent(a)), "review: the agent no longer exists", now, &Actor::Podcode).unwrap_or_default();
        if !gone.is_empty() || !reviews.is_empty() { self.st.upkeep.publish = true; }
        for holder in issues.store.refresh_leases(&exists, now).unwrap_or_default() { self.st.upkeep.resume_pending.insert(holder); }
    }

    // ---- what a turn counts as (claimWorking, claimTouched) ---------------------------------------

    /// manager.ts claimWorking: mid-turn and not stuck (quiet for STUCK_QUIET_MS, or STUCK_WORKING_MS
    /// with a tool call running); a handoff waiting in its queue counts too.
    pub(super) fn claim_working(&self, store: &Store, id: &str) -> bool {
        let Some(agent) = store.agent(id) else { return false };
        let status = s(agent, "status");
        let busy = self.rt.scoped.get(id).is_some_and(ScopedRunner::busy);
        if !(status == "working" || status == "waiting" || busy) {
            let pending = store.messages().iter().filter(|m| js::is(m, "toAgentId", id) && js::is(m, "status", "queued")).count();
            return pending > 0 && agent.get("stoppedByUser") != Some(&json!(true));
        }
        let now = Self::claim_clock();
        if status == "waiting" {
            let started = num(agent.get("turnStartedAt"));
            return started == 0.0 || now - started <= STUCK_WORKING_MS;
        }
        let running = self.glue.tools_in_flight(id).is_some_and(|t| !t.is_empty());
        turn_alive(self.st.turn_activity_at.get(id).copied(), running, now)
    }

    /// manager.ts claimTouched: its only claim always counts; with several, one its turns touched or
    /// whose key its branch carries. A turn PodCode started to warn of a lapse keeps only what it then works on.
    /// `held` is the agent's held issues, read before: SuperStore's renew_claims calls this under its
    /// own lock, so it must not read the issues again.
    fn claim_touched(&self, store: &Store, desk: &IssueTools, id: &str, issue_id: &str, held: &[Issue]) -> bool {
        if desk.touched(id, issue_id) { return true; }
        if self.st.upkeep.lapse_warn_turns.contains(id) { return false; }
        let issue = held.iter().find(|g| is(g, "id") == issue_id);
        let agent = store.agent(id);
        let branch = agent.and_then(|a| a.get("workingIn")).and_then(|w| w.get("branch")).and_then(Value::as_str)
            .or_else(|| agent.and_then(|a| a.get("worktree")).and_then(|w| w.get("branch")).and_then(Value::as_str));
        if let (Some(issue), Some(branch)) = (issue, branch) {
            if names_key(branch, is(issue, "key")) { return true; }
        }
        held.len() <= 1
    }

    /// manager.ts claimWorkingOnIssue.
    fn working_on(&self, store: &Store, desk: &IssueTools, id: &str, issue_id: &str, held: &[Issue]) -> bool {
        self.claim_working(store, id) && self.claim_touched(store, desk, id, issue_id, held)
    }

    // ---- the glue's claim hooks ---------------------------------------------------------------------

    /// manager.ts touchClaimsIn: a held issue's key in what the turn said or did is work on it; a tool
    /// call on it is progress (ACH-159), words alone are not.
    pub(super) fn touch_claims_in(&mut self, id: &str, text: &str, tool_call: bool) {
        let Some(desk) = self.desk() else { return };
        if text.is_empty() { return; }
        for issue in desk.held(id) {
            if !names_key(text, is(&issue, "key")) { continue; }
            desk.touch_claim(id, is(&issue, "id"));
            if tool_call { *self.st.upkeep.claim_tool_work.entry(format!("{}:{id}", is(&issue, "id"))).or_default() += 1.0; }
        }
    }

    /// manager.ts renewClaims: the agent's leases renewed while it works on them, at most once a minute.
    pub(super) fn renew_claims(&mut self, store: &Store, id: &str, force: bool) {
        let Some(desk) = self.desk() else { return };
        let now = Self::claim_clock();
        if !force && now - desk.renewed_at(id) < CLAIM_RENEW_EVERY_MS { return; }
        let held = desk.held(id);
        if !self.claim_working(store, id) && !held.iter().any(|g| self.working_on(store, &desk, id, is(g, "id"), &held)) { return; }
        desk.set_renewed_at(id, now);
        let touched = |issue_id: &str| self.claim_touched(store, &desk, id, issue_id, &held);
        let working = |issue: &Issue| self.working_on(store, &desk, id, is(issue, "id"), &held);
        match desk.issues().store.renew_claims(id, now, &touched, &working) {
            Ok(true) => self.st.upkeep.publish = true,
            Ok(false) => {}
            Err(err) => eprintln!("[issues] could not renew claims: {}", err.message),
        }
    }

    /// manager.ts freeClaimsOf: a stopped (or removed) agent's claims and reviews go back.
    pub(super) fn free_claims_of(&mut self, store: &mut Store, id: &str, why: &str) {
        let Some(desk) = self.desk() else { return };
        let now = Self::claim_clock();
        let name = store.agent(id).map(|a| s(a, "name").to_string());
        let freed = desk.issues().store.free_claims(&|g| g.get("claim").and_then(|c| c.get("agentId")).and_then(Value::as_str) == Some(id), why, now, &Actor::Podcode).unwrap_or_default();
        if !freed.is_empty() {
            self.st.upkeep.publish = true;
            // noteUnowned: an issue in review left with nobody on it is the SuperAgent's to reassign.
            for issue in freed.iter().filter(|g| is(g, "status") == "in_review") {
                let text = format!("{} \"{}\" is in review with nobody on it ({}: {why}); reassign it with update_issue or delegate_task", is(issue, "key"), clip(is(issue, "title"), 80), name.as_deref().unwrap_or("its agent"));
                super::super::wakeups::note_for_super(store, "issues", &format!("unowned:{}:{}", is(issue, "id"), num(issue.get("updatedAt"))), &text);
            }
        }
        let reviews = desk.issues().store.free_reviews(&|r, _| r.get("agentId").and_then(Value::as_str) == Some(id), &format!("review {why}"), now, &Actor::Podcode).unwrap_or_default();
        if !reviews.is_empty() { self.st.upkeep.publish = true; }
    }

    // ---- whether PodCode may start a claim turn ----------------------------------------------------

    /// manager.ts podcodeTurnHeld (userWork false): why PodCode would not start a turn of its own now.
    pub(super) fn podcode_turn_held(&self, store: &Store, agent: &Value) -> Option<&'static str> {
        let id = s(agent, "id");
        let stopped = self.comms.as_ref().is_some_and(|c| c.mail_stopped(id)) || agent.get("stoppedByUser") == Some(&json!(true));
        let facts = TurnFacts { stopped_by_user: stopped, status: s(agent, "status").to_string(), on_paired_mail: self.st.paired_turns.contains(id) };
        let queued = || {
            self.rt.scoped.get(id).is_some_and(ScopedRunner::busy) || num(agent.get("queued")) > 0.0
                || store.messages().iter().any(|m| js::is(m, "toAgentId", id) && js::is(m, "status", "queued"))
        };
        let settings = GateSettings::from_json(&Value::Object(store.settings().clone()));
        let now = Self::claim_clock();
        podcode_held(&facts, queued, false, &settings, super::super::wakeups::minute_of_day(None, now),
            || super::super::wakeups::daily_limit_reached(&settings, self.issues.issues().as_deref(), None, now))
    }

    /// manager.ts canStartTurn.
    fn can_start_turn(&self, id: &str) -> bool {
        !self.core.shutting_down() && !self.st.switching.contains(id) && self.rt.scoped.get(id).is_none_or(ScopedRunner::accepting)
    }

    /// manager.ts noticeHeld: the same holds as a claim prompt.
    fn notice_held(&mut self, store: &Store, dev: &Value) -> bool {
        self.core.shutting_down() || !self.can_start_turn(s(dev, "id")) || self.claim_turns_in_flight() >= CLAIM_PROMPTS_IN_FLIGHT || self.podcode_turn_held(store, dev).is_some()
    }

    /// A claim turn: the system line, then the prompt as a PodCode task (CLAIM_PROMPT_SUMMARY).
    fn claim_turn(&mut self, store: &mut Store, id: &str, line: String, prompt: String) {
        self.st.claim_turns.insert(id.to_string());
        self.add_entry(store, id, json!({ "id": uuid(), "kind": "system", "text": line }));
        self.runner_for(id);
        let input = Input { text: prompt, task: Some(json!({ "summary": podcode_core::turns::glue::CLAIM_PROMPT_SUMMARY, "source": "system" })), images: None };
        self.scoped_call(store, id, |r, h| { let _ = r.send(h, input); });
        store.save();
        if let Some(a) = store.agent(id) { emit(&self.core, json!({ "type": "agent", "agent": a })); }
    }

    // ---- settleClaims and its notices --------------------------------------------------------------

    /// manager.ts settleClaims: notices for what changed (an assignment, a lapse, a split, a restart),
    /// each told once, as a turn of its own when PodCode may start one; and a review handed to a named
    /// reviewer taken by them.
    pub(super) fn settle_claims(&mut self, store: &mut Store) {
        if self.st.upkeep.settling { return; }
        let Some(desk) = self.desk() else { return };
        self.st.upkeep.settling = true;
        let now = Self::claim_clock();
        for agent in self.st.upkeep.resume_pending.clone() {
            if self.notice_resume(store, &desk, &agent) { self.st.upkeep.resume_pending.remove(&agent); }
        }
        // review_sandbox results held back (ACH-223) go once their reviewer may be prompted.
        let waiting: Vec<String> = self.st.upkeep.sandbox_pending.iter().map(|(agent, _)| agent.clone()).collect();
        for agent in waiting { self.deliver_sandbox(store, &agent); }
        let from = self.st.upkeep.notices_from;
        for issue in desk.issues().store.issue_snapshot().unwrap_or_default().iter() {
            let id = is(issue, "id").to_string();
            let events = activity(issue);
            // The SuperAgent's assignment made a claim (ACH-147, M1): the agent is told once.
            for (n, e) in events.iter().enumerate() {
                if s(e, "kind") != "claim" || s(e, "text") != "assigned" || s(e, "to").is_empty() { continue; }
                let key = format!("{id}:{n}");
                if self.st.upkeep.split_noticed.contains(&key) || num(e.get("at")) < from { continue; }
                let handed = events.iter().any(|x| x.get("at") == e.get("at") && s(x, "ref").starts_with("delegation:"));
                let holder = issue.get("claim").and_then(|c| c.get("agentId")).and_then(Value::as_str);
                if handed || holder != Some(s(e, "to")) { self.st.upkeep.split_noticed.insert(key); continue; }
                if self.notice_assigned(store, issue, s(e, "to")) { self.st.upkeep.split_noticed.insert(key); }
            }
            if is(issue, "status") == "in_review" && issue.get("review").is_none_or(Value::is_null) {
                if let Some(reviewer) = IssueTools::review_handoff(store, issue).filter(|r| store.has_agent(r)) {
                    if let Ok(Some(_)) = desk.issues().store.take_delegated_claim(&id, &reviewer, true, &Actor::Podcode, now) { self.st.upkeep.publish = true; }
                }
            }
            for (n, e) in events.iter().enumerate() {
                let text = s(e, "text");
                if s(e, "kind") != "release" || s(e, "from").is_empty() || e.get("by").and_then(|b| b.get("kind")).and_then(Value::as_str) != Some("podcode") || (text != "lease expired" && text != "review lease expired") { continue; }
                let key = format!("{id}:{n}");
                if self.st.upkeep.split_noticed.contains(&key) || num(e.get("at")) < from { continue; }
                if self.notice_lapsed(store, issue, s(e, "from"), text == "review lease expired") { self.st.upkeep.split_noticed.insert(key); }
            }
            for (n, e) in events.iter().enumerate() {
                if s(e, "kind") != "release" || s(e, "from").is_empty() || !s(e, "text").starts_with("split into ") { continue; }
                let key = format!("{id}:{n}");
                if self.st.upkeep.split_noticed.contains(&key) || num(e.get("at")) < from { continue; }
                if self.notice_split(store, &desk, issue, s(e, "from"), s(e, "text")) { self.st.upkeep.split_noticed.insert(key); }
            }
        }
        self.st.upkeep.settling = false;
    }

    // ---- review_sandbox's results (sandboxDone, deliverSandbox) -----------------------------------

    /// manager.ts sandboxDone's turn part (ACH-213): the result waits with the reviewer's others, then
    /// goes if it may. Nothing is kept while PodCode shuts down.
    pub(super) fn sandbox_result(&mut self, store: &mut Store, id: &str, result: Option<(String, String)>) {
        if let Some(result) = result {
            if self.core.shutting_down() { return; }
            match self.st.upkeep.sandbox_pending.iter_mut().find(|(agent, _)| agent == id) {
                Some((_, waiting)) => waiting.push(result),
                None => self.st.upkeep.sandbox_pending.push((id.to_string(), vec![result])),
            }
        }
        self.deliver_sandbox(store, id);
    }

    /// manager.ts deliverSandbox (ACH-223, ACH-N145): the reviewer's turn with its review_sandbox
    /// results, under the rules every PodCode turn starter keeps: not during an engine switch (asked
    /// again once it ends), and not while noticeHeld says so, when settleClaims tries again on a later
    /// pass. Each result's line goes in the transcript first; the prompts are one turn. It is not a claim
    /// turn: it does not count against CLAIM_PROMPTS_IN_FLIGHT. True when nothing waits.
    pub(super) fn deliver_sandbox(&mut self, store: &mut Store, id: &str) -> bool {
        let at = self.st.upkeep.sandbox_pending.iter().position(|(agent, waiting)| agent == id && !waiting.is_empty());
        let (Some(at), Some(reviewer)) = (at, store.agent(id).cloned()) else {
            self.st.upkeep.sandbox_pending.retain(|(agent, _)| agent != id);
            return true;
        };
        if self.st.switching.contains(id) {
            self.st.sandbox_waits.insert(id.to_string());
            return false;
        }
        if self.notice_held(store, &reviewer) { return false; }
        let (_, waiting) = self.st.upkeep.sandbox_pending.remove(at);
        for (line, _) in &waiting {
            self.add_entry(store, id, json!({ "id": uuid(), "kind": "system", "text": clip(line, 300) }));
        }
        if let Some(agent) = store.agent_mut(id) { js::set(agent, "lastActiveAt", json!(now_ms())); }
        self.runner_for(id);
        let input = Input { text: sandbox_turn_text(&waiting), task: Some(json!({ "summary": "review_sandbox result", "source": "system" })), images: None };
        self.scoped_call(store, id, |r, h| { let _ = r.send(h, input); });
        store.save();
        if let Some(a) = store.agent(id) { emit(&self.core, json!({ "type": "agent", "agent": a })); }
        true
    }

    /// manager.ts noticeResume (ACH-150, L3). False when held: a later pass tries again.
    fn notice_resume(&mut self, store: &mut Store, desk: &IssueTools, id: &str) -> bool {
        let Some(dev) = store.agent(id).cloned() else { return true };
        let held = desk.held(id);
        if held.is_empty() { return true; }
        if self.notice_held(store, &dev) { return false; }
        for issue in &held { desk.touch_claim(id, is(issue, "id")); }
        let list = held.iter().map(|g| {
            let what = if is(g, "status") == "in_review" && g.get("review").and_then(|r| r.get("agentId")).and_then(Value::as_str) == Some(id) { "its review".to_string() } else { is(g, "status").replacen('_', " ", 1) };
            format!("- {} \"{}\": {what}", is(g, "key"), clip(is(g, "title"), 100))
        }).collect::<Vec<_>>().join("\n");
        let keys = held.iter().map(|g| is(g, "key").to_string()).collect::<Vec<_>>().join(", ");
        self.claim_turn(store, id, format!("PodCode restarted; {} still holds {keys}.", s(&dev, "name")),
            format!("PodCode (ACH-150): PodCode restarted, and you still hold:\n{list}\nYour work so far is on each one's branch. Pick each up where you left off (pull first, check your branch), or release_issue the ones you are not going on with, so they go to someone else."));
        true
    }

    /// manager.ts noticeLapsed (ACH-150, M2). False when held.
    fn notice_lapsed(&mut self, store: &mut Store, issue: &Issue, id: &str, review: bool) -> bool {
        let Some(dev) = store.agent(id).cloned() else { return true };
        if self.notice_held(store, &dev) { return false; }
        let key = is(issue, "key");
        let now_issue = self.desk().and_then(|d| d.issues().store.issue(is(issue, "id")).ok());
        let taken = now_issue.as_ref().and_then(|g| g.get(if review { "review" } else { "claim" })).filter(|t| t.is_object());
        let holder = taken.and_then(|t| t.get("agentId")).and_then(Value::as_str).filter(|a| *a != id)
            .map(|a| store.agent(a).map(|x| s(x, "name").to_string()).unwrap_or_else(|| "another agent".into()));
        let what = if review { format!("your review of {key}") } else { format!("your claim on {key}") };
        let after = if review { "the review is open to other reviewers again" } else { "it went back to todo" };
        let next = match &holder {
            Some(h) => format!("{h} holds it now, so leave it; message {h} if you have work on it to hand over."),
            None => format!("If you still have work on it, claim_issue {key} again; otherwise leave it."),
        };
        self.claim_turn(store, id, format!("{}'s {} {key} lapsed.", s(&dev, "name"), if review { "review of" } else { "claim on" }),
            format!("PodCode (ACH-150): {what} \"{}\" lapsed: no turn of yours worked on it for a whole lease, so {after}. {next}", clip(is(issue, "title"), 100)));
        true
    }

    /// manager.ts noticeAssigned (ACH-147, M1). False when held.
    fn notice_assigned(&mut self, store: &mut Store, issue: &Issue, id: &str) -> bool {
        let Some(dev) = store.agent(id).cloned() else { return true };
        if !self.can_start_turn(id) || self.notice_held(store, &dev) { return false; }
        if let Some(desk) = self.desk() { desk.touch_claim(id, is(issue, "id")); }
        let key = is(issue, "key");
        self.claim_turn(store, id, format!("{key} was assigned to {}; it holds the claim now.", s(&dev, "name")),
            format!("PodCode (ACH-147): the SuperAgent gave you {key} \"{}\", and it is yours now: you hold its claim ({}). Work it on a branch named after {key}, citing the key in every commit, and submit_issue when it is ready; release_issue if you cannot take it.", clip(is(issue, "title"), 100), is(issue, "status").replacen('_', " ", 1)));
        true
    }

    /// manager.ts noticeSplit (ACH-147, H2): the sub-issues' briefs, whose limits bind from now on.
    fn notice_split(&mut self, store: &mut Store, desk: &IssueTools, issue: &Issue, id: &str, why: &str) -> bool {
        let Some(dev) = store.agent(id).cloned() else { return true };
        if !self.can_start_turn(id) || self.notice_held(store, &dev) { return false; }
        let parent = is(issue, "id");
        let issues = desk.issues().store.issue_snapshot().unwrap_or_default();
        let children: Vec<&Issue> = issues.iter()
            .filter(|g| is(g, "parentId") == parent && !matches!(is(g, "status"), "done" | "canceled")).collect();
        let parts: Vec<&str> = children.iter().map(|g| is(g, "key")).collect();
        let briefs: Vec<String> = children.iter().take(10).map(|g| format!("- {} \"{}\": {}", is(g, "key"), clip(is(g, "title"), 100), clip(&is(g, "text").split_whitespace().collect::<Vec<_>>().join(" "), 600))).collect();
        let key = is(issue, "key");
        let why = why.strip_suffix("; claim one of those instead").unwrap_or(why);
        let mut prompt = format!("PodCode (ACH-147): {key} \"{}\" was {why}, so your claim on the whole of it is released. Stop working on {key} as a whole. Read the sub-issues{} before you go on: their briefs may set limits the parent did not. Then claim one that fits you with claim_issue, or release what you have.", clip(is(issue, "title"), 100), if parts.is_empty() { String::new() } else { format!(" ({})", parts.join(", ")) });
        if !briefs.is_empty() {
            prompt.push_str(&format!("\n\nThe sub-issues' briefs; their limits bind you from now on, whatever the parent said:\n{}", briefs.join("\n")));
            if children.len() > 10 { prompt.push_str(&format!("\n- and {} more: list_issues shows them.", children.len() - 10)); }
        }
        self.claim_turn(store, id, format!("{key} was split; PodCode released {}'s claim on it.", s(&dev, "name")), prompt);
        true
    }

    // ---- warnLapsing --------------------------------------------------------------------------------

    /// manager.ts pruneLapseMaps: what the warnings keep about leases that ended goes.
    fn prune_lapse_maps(&mut self, issues: &[Issue]) {
        let (mut leases, mut held, mut holders) = (HashSet::new(), HashSet::new(), HashSet::new());
        for issue in issues {
            for kind in ["claim", "review"] {
                let Some(lease) = issue.get(kind).filter(|l| l.is_object()) else { continue };
                let agent = s(lease, "agentId");
                leases.insert(format!("{}:{kind}:{}", is(issue, "id"), podcode_core::js::js_string(lease.get("leaseUntil").unwrap_or(&Value::Null))));
                held.insert(format!("{}:{kind}:{agent}:{}", is(issue, "id"), podcode_core::js::js_string(lease.get("claimedAt").unwrap_or(&Value::Null))));
                holders.insert(format!("{}:{agent}", is(issue, "id")));
            }
        }
        let u = &mut self.st.upkeep;
        u.lapse_warned.retain(|k| leases.contains(k));
        u.lapse_warned_progress.retain(|k, _| held.contains(k));
        u.claim_tool_work.retain(|k, _| holders.contains(k));
    }

    /// manager.ts claimProgress: tool calls naming its key, plus the holder's own events on it.
    fn claim_progress(&self, issue: &Issue, agent: &str) -> f64 {
        let events = activity(issue).iter().filter(|e| e.get("by").and_then(|b| b.get("kind")).and_then(Value::as_str) == Some("agent") && e.get("by").and_then(|b| b.get("id")).and_then(Value::as_str) == Some(agent)).count();
        self.st.upkeep.claim_tool_work.get(&format!("{}:{agent}", is(issue, "id"))).copied().unwrap_or(0.0) + events as f64
    }

    /// manager.ts warnLapsing (ACH-150, M2): a lease ending within CLAIM_WARN_MS while its holder is
    /// not on it is told once per lease, as a turn; a claim warned before with no progress since is not
    /// warned again (ACH-159).
    pub(super) fn warn_lapsing(&mut self, store: &mut Store) {
        let Some(desk) = self.desk() else { return };
        let now = Self::claim_clock();
        let issues = desk.issues().store.issue_snapshot().unwrap_or_default();
        self.prune_lapse_maps(&issues);
        for issue in issues.iter() {
            let claim = (is(issue, "status") == "in_progress").then(|| issue.get("claim")).flatten();
            let review = (is(issue, "status") == "in_review").then(|| issue.get("review")).flatten().filter(|r| !js::truthy(r.get("verdict")));
            for (lease, review) in [(claim, false), (review, true)] {
                let Some(lease) = lease.filter(|l| l.is_object()) else { continue };
                let until = num(lease.get("leaseUntil"));
                if until <= now || until - now > CLAIM_WARN_MS { continue; }
                let kind = if review { "review" } else { "claim" };
                let key = format!("{}:{kind}:{}", is(issue, "id"), podcode_core::js::js_string(lease.get("leaseUntil").unwrap_or(&Value::Null)));
                if self.st.upkeep.lapse_warned.contains(&key) { continue; }
                let agent = s(lease, "agentId").to_string();
                if self.working_on(store, &desk, &agent, is(issue, "id"), &desk.held(&agent)) { continue; }
                let Some(dev) = store.agent(&agent).cloned() else { self.st.upkeep.lapse_warned.insert(key); continue };
                let claim_key = format!("{}:{kind}:{agent}:{}", is(issue, "id"), podcode_core::js::js_string(lease.get("claimedAt").unwrap_or(&Value::Null)));
                let progress = self.claim_progress(issue, &agent);
                if self.st.upkeep.lapse_warned_progress.get(&claim_key).is_some_and(|before| progress <= *before) { self.st.upkeep.lapse_warned.insert(key); continue; }
                if self.notice_held(store, &dev) { continue; }
                self.st.upkeep.lapse_warned.insert(key);
                self.st.upkeep.lapse_warned_progress.insert(claim_key, progress);
                self.st.upkeep.lapse_warn_turns.insert(agent.clone());
                let minutes = ((until - now) / 60_000.0).round().max(1.0) as i64;
                let ikey = is(issue, "key");
                let what = if review { format!("your review of {ikey}") } else { format!("your claim on {ikey}") };
                let give = if review { " to give the review back" } else { " so someone else can take it" };
                self.claim_turn(store, &agent, format!("{}'s {} {ikey} lapses in about {minutes} min.", s(&dev, "name"), if review { "review of" } else { "claim on" }),
                    format!("PodCode (ACH-150): {what} \"{}\" lapses in about {minutes} minute{}: none of your recent turns worked on it. If you are still on it, call claim_issue {ikey} to keep it (that renews it) and go on; if not, release_issue {ikey}{give}.", clip(is(issue, "title"), 100), if minutes == 1 { "" } else { "s" }));
            }
        }
    }

    /// manager.ts promptSentBack: a failed review's issue goes back to its developer as a turn, even at
    /// the in-flight cap (it answers the developer's own submit), but not while paused, in quiet hours,
    /// or to a developer the user stopped. Mid-switch it waits for the switch.
    pub(super) fn sent_back(&mut self, store: &mut Store, issue: &Value, reviewer: &str, findings: &str) {
        let Some(dev_id) = issue.get("claim").and_then(|c| c.get("agentId")).and_then(Value::as_str).map(str::to_string) else { return };
        let Some(dev) = store.agent(&dev_id).cloned() else { return };
        let stopped = self.comms.as_ref().is_some_and(|c| c.mail_stopped(&dev_id)) || dev.get("stoppedByUser") == Some(&json!(true));
        if self.core.shutting_down() || stopped || self.st.paired_turns.contains(&dev_id) { return; }
        if !self.can_start_turn(&dev_id) {
            // afterSwitch: the switch's end retries it.
            if self.st.switching.contains(&dev_id) {
                let tx = self.back.clone();
                let (issue, reviewer, findings) = (issue.clone(), reviewer.to_string(), findings.to_string());
                if let Ok(rt) = tokio::runtime::Handle::try_current() {
                    rt.spawn(async move {
                        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
                        let _ = tx.send(Cmd::SentBack { issue, reviewer, findings });
                    });
                }
            }
            return;
        }
        let settings = GateSettings::from_json(&Value::Object(store.settings().clone()));
        let now = Self::claim_clock();
        let minute = super::super::wakeups::minute_of_day(None, now);
        if settings.paused || crate::wakeups::in_quiet_hours(&settings.quiet_from, &settings.quiet_to, minute)
            || super::super::wakeups::daily_limit_reached(&settings, self.issues.issues().as_deref(), None, now) { return; }
        let key = s(issue, "key");
        if let Some(a) = store.agent_mut(&dev_id) { js::set(a, "lastActiveAt", json!(now_ms())); }
        if self.core.push_guard_dir().is_some() {
            if let Err(err) = self.core.ensure_push_guard() { eprintln!("[push-guard] could not put the guard back: {err}"); }
        }
        self.claim_turn(store, &dev_id, format!("{key} failed review by {reviewer}; PodCode sent it back to {}.", s(&dev, "name")),
            format!("PodCode (ACH-131): {reviewer} reviewed {key} \"{}\" and it failed. Their findings:\n{}\n\nIt is in progress with you again. Fix what they found on its branch, then submit_issue {key} for another review.", clip(s(issue, "title"), 100), clip(findings, 4000)));
    }

    // ---- promptToClaim and promptIdleToClaim --------------------------------------------------------

    /// manager.ts claimsForItself: a developer, a tester, or a reviewer the user made.
    pub(super) fn claims_for_itself(agent: &Value) -> bool {
        match s(agent, "role") {
            "dev" | "tester" => true,
            "reviewer" => s(agent, "createdBy") != "super" && s(agent, "roleSetBy") != "super",
            _ => false,
        }
    }

    /// manager.ts claimPromptHeld.
    fn claim_prompt_held(&self, store: &Store, desk: &IssueTools, agent: &Value) -> Option<&'static str> {
        if !Self::claims_for_itself(agent) { return Some("not an agent that claims"); }
        if let Some(held) = self.podcode_turn_held(store, agent) { return Some(held); }
        if !desk.held(s(agent, "id")).is_empty() { return Some("it holds work already"); }
        None
    }

    /// manager.ts promptToClaim (ACH-131): one prompt to an idle agent to claim the ready issue that
    /// fits it best; never for the same ready issues twice; agents prompted together get different ones.
    pub(super) fn prompt_to_claim(&mut self, store: &mut Store, id: &str) -> bool {
        let Some(desk) = self.desk() else { return false };
        let Some(agent) = store.agent(id).cloned() else { return false };
        if self.core.shutting_down() || !self.can_start_turn(id) || self.claim_turns_in_flight() >= CLAIM_PROMPTS_IN_FLIGHT || self.claim_prompt_held(store, &desk, &agent).is_some() { return false; }
        // ACH-204: don't reserve a suggestion for an engine that cannot take the turn.
        if let (Some(board), Some(engines)) = (self.comms.as_ref().and_then(|c| c.usage.get()), self.engines.as_ref()) {
            if board.at_limit(engines, s(&agent, "engine"), agent["machine"]["id"].as_str()) { return false; }
        }
        let now = Self::claim_clock();
        let projects: HashMap<String, Option<String>> = store.projects().map(|p| (s(p, "id").to_string(), p.get("leadId").and_then(Value::as_str).map(str::to_string))).collect();
        let works_on = |project: &str| match agent.get("projectIds") {
            Some(Value::Null) => true,
            Some(Value::Array(ids)) => ids.iter().any(|i| i == project),
            _ => false,
        };
        let in_scope = |issue: &Issue| match issue.get("projectId").and_then(Value::as_str) {
            Some(project) => works_on(project) && projects.get(project).and_then(|l| l.as_deref()) != Some(id),
            None => matches!(agent.get("projectIds"), Some(Value::Null)),
        };
        let ready = desk.ready_for(store, &agent, &in_scope);
        if ready.is_empty() { return false; }
        // A review counts as new only with a new submission, so one let pass is not offered again (ACH-147, M3).
        let submissions = |i: &Issue| activity(i).iter().filter(|e| s(e, "kind") == "status" && s(e, "to") == "in_review" && e.get("by").and_then(|b| b.get("kind")).and_then(Value::as_str) == Some("agent")).count();
        let mut seen: Vec<String> = ready.iter().map(|i| if is(i, "status") == "in_review" { format!("{}:r{}", is(i, "id"), submissions(i)) } else { is(i, "id").to_string() }).collect();
        seen.sort();
        let seen = seen.join(",");
        if self.st.upkeep.claim_prompted_for.get(id) == Some(&seen) { return false; }
        let pick = ready.iter().find(|i| self.st.upkeep.claim_suggested.get(is(i, "id")).is_none_or(|(a, at)| a == id || now - at > CLAIM_SUGGEST_MS)).cloned();
        let Some(pick) = pick else { return false };
        self.st.upkeep.claim_prompted_for.insert(id.to_string(), seen);
        self.st.upkeep.claim_suggested.insert(is(&pick, "id").to_string(), (id.to_string(), now));
        let review = is(&pick, "status") == "in_review";
        let key = is(&pick, "key");
        let title = clip(is(&pick, "title"), 100);
        let prompt = if review {
            format!("PodCode (ACH-131): you are idle, and {key} \"{title}\" waits for review. claim_issue {key} to take its review (its developer keeps their claim), review the work on its branch, then review_issue with passed or failed and your findings, naming the branch and the full commit SHA you reviewed (the merge needs both). If someone else took it first, call list_ready_issues and take the next one; if none fits you, stop.")
        } else {
            format!("PodCode (ACH-131): you are idle, and {key} \"{title}\" is ready for you. claim_issue {key}, work it on a branch named after its key, citing the key in every commit, and when it is ready, submit_issue: a reviewer picks it up from there. If someone else took it first, call list_ready_issues and take the next one; if none fits you, stop.")
        };
        let line = if review { format!("{key} waits for review; PodCode asked {} to take it.", s(&agent, "name")) } else { format!("{key} is ready; PodCode asked {} to take it.", s(&agent, "name")) };
        if let Some(a) = store.agent_mut(id) { js::set(a, "lastActiveAt", json!(now_ms())); }
        if self.core.push_guard_dir().is_some() {
            if let Err(err) = self.core.ensure_push_guard() { eprintln!("[push-guard] could not put the guard back: {err}"); }
        }
        self.claim_turn(store, id, line, prompt);
        true
    }

    fn refresh_claim_usage(&self, store: &Store) {
        let (Some(comms), Some(engines), Some(desk)) = (&self.comms, &self.engines, self.desk()) else { return };
        let Some(board) = comms.usage.get() else { return };
        let hooks = comms.hooks();
        if !hooks.usage_machines().is_empty() {
            let board = board.clone();
            tokio::spawn(async move { board.refresh_peers(hooks.as_ref()).await; });
        }
        for agent in store.agents() {
            let engine = s(agent, "engine");
            if !agent["machine"].is_null() || self.claim_prompt_held(store, &desk, agent).is_some() || !board.reserve_reread(engines, engine) { continue; }
            let (board, engine, back) = (board.clone(), engine.to_owned(), self.back.clone());
            tokio::spawn(async move {
                if board.limit_lifted(&engine).await {
                    let _ = back.send(Cmd::ClaimTick { warn: false, max: Some(usize::MAX) });
                }
            });
        }
    }

    /// manager.ts promptIdleToClaim: notices held back go first, then every idle agent that may claim
    /// is prompted once, if something fits it; at most `max` this pass.
    pub(super) fn prompt_idle_to_claim(&mut self, store: &mut Store, max: usize) {
        if self.core.shutting_down() { return; }
        self.settle_claims(store);
        self.refresh_claim_usage(store);
        let ids: Vec<String> = store.agents().map(|a| s(a, "id").to_string()).collect();
        let mut started = 0;
        for id in ids {
            if started >= max || self.claim_turns_in_flight() >= CLAIM_PROMPTS_IN_FLIGHT { return; }
            if self.prompt_to_claim(store, &id) { started += 1; }
        }
    }
}

#[cfg(test)]
#[path = "claim_upkeep_tests.rs"]
mod tests;
