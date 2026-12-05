//! The minute tick (ACH-273), ported from server/superTick.ts: every 60 s of real time, in this order,
//! over a host that does each step. Its timer is a real interval (as TypeScript's setInterval): the
//! contract clock moves what each step reads (claim leases, quiet hours), not when the tick runs.

use std::collections::HashSet;

/// New PodCode turns per tick: wake-ups first, then a claim prompt (the burst cap, ACH-131).
pub const CLAIM_PROMPTS_PER_TICK: usize = 1;
/// A turn this long is stuck (shared/superAgent.ts STUCK_WORKING_MS).
pub const STUCK_WORKING_MS: f64 = 45.0 * 60_000.0;
/// An approval waiting this long on the user is news (superAgent.ts STUCK_WAITING_MS).
pub const STUCK_WAITING_MS: f64 = 20.0 * 60_000.0;
/// The tick's period.
pub const TICK_MS: u64 = 60_000;

#[derive(Debug, Clone, PartialEq)]
pub struct TickAgent {
    pub id: String,
    pub name: String,
    pub role: String,
    pub status: String,
    pub turn_started_at: Option<f64>,
    pub activity: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct TickApproval {
    pub id: String,
    pub agent_id: String,
    pub created_at: f64,
    pub title: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct DueRoutine {
    pub id: String,
    pub name: String,
    pub instruction: String,
    pub project: Option<String>,
    pub due_at: f64,
}

/// An update for the SuperAgent (the watcher's note): `{ agentId, key, text, untrusted? }`.
#[derive(Debug, Clone, PartialEq)]
pub struct SuperNote {
    pub agent_id: String,
    pub key: String,
    pub text: String,
    pub untrusted: Option<String>,
}

/// What the tick asks of the core around it (server/superTick.ts TickHost).
pub trait TickHost {
    fn refresh_issue_links(&mut self);
    fn expire_claims(&mut self);
    fn warn_lapsing(&mut self);
    /// Due wake-ups go out (plan_wakes, then applied); how many turns they started.
    fn deliver_wakes(&mut self, max: usize) -> usize;
    fn prompt_idle_to_claim(&mut self, max: usize);
    fn super_id(&mut self) -> Option<String>;
    fn morning(&mut self);
    fn due_routines(&mut self) -> Vec<DueRoutine>;
    fn agents(&mut self) -> Vec<TickAgent>;
    fn approvals(&mut self) -> Vec<TickApproval>;
    fn note(&mut self, note: SuperNote);
    /// Send the waiting updates if they may go now; true when they went.
    fn flush(&mut self) -> bool;
    fn drain_mail(&mut self, super_id: &str);
    fn publish_super(&mut self);
    /// Real time (Date.now): stuck turns and waits are measured on it, not the contract clock.
    fn now(&mut self) -> f64;
}

/// JavaScript's Math.round for the positive minute counts here (half up).
fn js_round(n: f64) -> i64 {
    (n + 0.5).floor() as i64
}

/// The tick's own work, with or without a SuperAgent (superTick.ts runIdleTick).
pub fn run_idle_tick(host: &mut dyn TickHost) {
    host.expire_claims();
    host.warn_lapsing();
    let woke = host.deliver_wakes(CLAIM_PROMPTS_PER_TICK);
    host.prompt_idle_to_claim(CLAIM_PROMPTS_PER_TICK.saturating_sub(woke));
}

/// One minute's tick (superTick.ts runTick). `stuck_noted` keeps the stuck notes already sent.
pub fn run_tick(host: &mut dyn TickHost, stuck_noted: &mut HashSet<String>) {
    host.refresh_issue_links();
    run_idle_tick(host);
    let Some(super_id) = host.super_id() else { return };
    host.morning();
    for routine in host.due_routines() {
        let project = routine.project.filter(|p| !p.is_empty()).map(|p| format!(" for {p}")).unwrap_or_default();
        host.note(SuperNote {
            agent_id: "routine".into(),
            key: format!("routine:{}:{}", routine.id, super::js_number(routine.due_at)),
            text: format!("Routine \"{}\"{project}, as the user set it up: {}", routine.name, routine.instruction),
            untrusted: None,
        });
    }
    let now = host.now();
    let agents = host.agents();
    for agent in &agents {
        if agent.role == "super" {
            continue;
        }
        let Some(started) = agent.turn_started_at.filter(|t| *t != 0.0) else { continue };
        if agent.status == "working" && now - started > STUCK_WORKING_MS {
            let key = format!("stuck:{}:{}", agent.id, super::js_number(started));
            if stuck_noted.insert(key.clone()) {
                let activity = if agent.activity.is_empty() { "no activity" } else { &agent.activity };
                host.note(SuperNote { agent_id: agent.id.clone(), key, text: format!("{} has been working on one turn for {} minutes ({activity})", agent.name, js_round((now - started) / 60_000.0)), untrusted: None });
            }
        }
    }
    for approval in host.approvals() {
        let key = format!("waiting:{}", approval.id);
        if now - approval.created_at > STUCK_WAITING_MS && !stuck_noted.contains(&key) {
            stuck_noted.insert(key.clone());
            if let Some(agent) = agents.iter().find(|a| a.id == approval.agent_id) {
                host.note(SuperNote { agent_id: agent.id.clone(), key, text: format!("{} has waited {} minutes for the user to answer", agent.name, js_round((now - approval.created_at) / 60_000.0)), untrusted: Some(approval.title.clone()) });
            }
        }
    }
    // An update takes the wake slot first; held mail follows once that turn ends, or on a later minute.
    if !host.flush() {
        host.drain_mail(&super_id);
    }
    host.publish_super();
}
