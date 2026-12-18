//! R11-5b (ACH-344): wake-ups live under core=rust, on the R11d libraries (wakeups/, superwatch/).
//!
//! - **The clock.** What claim leases, check-backs and quiet hours read: the wall clock, plus what a
//!   contract test moved it by (server/contract.ts ContractClock). `POST /__contract/clock` moves it and
//!   `POST /__contract/tick` runs the minute's tick now; both are the core's in a contract run only
//!   (router.rs), and need the user key.
//! - **The minute tick.** Every 60 s of real time, server/superTick.ts's order (wakeups::tick): claims
//!   past their lease go back, due wake-ups go out, and the SuperAgent's routines, stuck turns and
//!   waiting approvals become its updates. It runs in three parts so the Store lock is never held
//!   across an await: the async steps first (claims), then the tick on the Store, then the turns it
//!   decided on, started through [`WakeTurns`].
//! - **Wake-ups.** Each agent's due check-backs and watch hits (wakeups::plan_wakes): one turn per
//!   agent, at most one new PodCode turn a tick, none past two in flight, and none the gate holds
//!   (wakeups::gate::podcode_held). The SuperAgent's own become its updates.
//!
//! The turn loop (ACH-346) starts the turns: until it implements [`WakeTurns`], no wake turn starts and
//! due wake-ups wait. Not here, by owner: lease warnings and claim prompts (ACH-388), approvals
//! (ACH-405); the issue links' refresh from Work's merges has no Rust port yet.

use super::comms::{emit, Comms, CommsService};
use super::issues::IssuesService;
use super::router::{CoreRequest, CoreRouter, Handler};
use super::runtime::{Runtime, Service};
use crate::proxy::{full, Body};
use crate::state::store::Store;
use crate::state::{js, jsjson};
use crate::wakeups::gate::{podcode_held, GateSettings, TurnFacts};
use crate::wakeups::tick::{run_tick, DueRoutine, SuperNote, TickAgent, TickApproval, TickHost, TICK_MS};
use crate::wakeups::tool::{wake_tool, ToolError, WakeToolHost};
use crate::wakeups::{apply_watch_hits, is_open_status, plan_wakes, watch_hits, IssueInfo, WakeHost, WakeTurn};
use crate::state::mailbox::MailError;
use super::comms::CommsTool;
use chrono_tz::Tz;
use crate::superwatch::{SuperWatcher, WatcherHost};
use super::issues::Issues;
use hyper::{Method, Response, StatusCode};
use podcode_core::localtime::{self, LocalTime};
use serde_json::{json, Map, Value};
use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, RwLock, Weak};

// ---- the clock ----------------------------------------------------------------------------

/// What contract tests moved the clock by, in milliseconds.
static ADVANCED_MS: AtomicI64 = AtomicI64::new(0);
/// Whether this is an accepted contract run (main.rs): only then are the contract routes the core's.
static CONTRACT_RUN: AtomicBool = AtomicBool::new(false);
/// server/contract.ts MAX_ADVANCE_MS: the longest one step may move the clock, a year.
const MAX_ADVANCE_MS: f64 = 365.0 * 24.0 * 60.0 * 60_000.0;
/// manager.ts CLAIM_PROMPTS_IN_FLIGHT: PodCode's own turns running at once, at most.
const PODCODE_TURNS_IN_FLIGHT: usize = 2;

pub fn set_contract_run(accepted: bool) {
    CONTRACT_RUN.store(accepted, Ordering::SeqCst);
    // server/contract.ts contractClockStart (ACH-441): where a contract run's clock starts, ahead of
    // the wall clock, so a test can pin the time of day quiet hours read.
    if accepted {
        if let Some(ms) = std::env::var("PODCODE_CONTRACT_CLOCK_MS").ok().filter(|v| !v.is_empty()) {
            match ms.parse::<f64>() {
                Ok(ms) if ms.is_finite() && (0.0..=MAX_ADVANCE_MS).contains(&ms) => { ADVANCED_MS.store(ms as i64, Ordering::SeqCst); }
                _ => eprintln!("podcode-core: PODCODE_CONTRACT_CLOCK_MS must be a number of milliseconds from 0 to {}; the clock starts at the wall clock.", MAX_ADVANCE_MS as i64),
            }
        }
    }
}

pub fn contract_run() -> bool {
    CONTRACT_RUN.load(Ordering::SeqCst)
}

fn wall_ms() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0)
}

/// Date.now() as leases, check-backs and quiet hours read it (manager.ts claimClock and clock).
pub fn now_ms() -> f64 {
    wall_ms() + ADVANCED_MS.load(Ordering::SeqCst) as f64
}

/// Held by the tests that read the clock across awaits, and by the one that moves it: moved mid-way,
/// their leases and quiet hours would shift under them (ACH-434). Tests share one process's clock.
#[cfg(test)]
pub(crate) static TEST_CLOCK: std::sync::LazyLock<tokio::sync::Mutex<()>> = std::sync::LazyLock::new(|| tokio::sync::Mutex::new(()));

fn advance(ms: f64) -> f64 {
    ADVANCED_MS.fetch_add(ms as i64, Ordering::SeqCst);
    now_ms()
}

/// `new Date(at)` in `zone`, or in this process's zone (read on each call, as Node reads TZ).
fn local_in(zone: Option<Tz>, at: f64) -> Option<LocalTime> {
    localtime::local(&zone.unwrap_or_else(localtime::process_zone), at)
}

fn local(at: f64) -> Option<LocalTime> {
    local_in(None, at)
}

/// manager.ts clockTime: a time of day, local, as HH:MM.
pub fn clock_time(at: f64) -> String {
    time_in(None, at)
}

fn time_in(zone: Option<Tz>, at: f64) -> String {
    local_in(zone, at).map(|t| format!("{:02}:{:02}", t.hour, t.minute)).unwrap_or_else(|| "NaN:NaN".into())
}

pub(crate) fn minute_of_day(zone: Option<Tz>, at: f64) -> u32 {
    local_in(zone, at).map(|t| t.minute_of_day()).unwrap_or(0)
}

/// What the wake-ups read time and ids from: the core's clock and zone, or a test's.
#[derive(Clone)]
pub struct Env {
    pub now: Arc<dyn Fn() -> f64 + Send + Sync>,
    /// None: this process's zone, read on each call.
    pub zone: Option<Tz>,
    /// A new UUID (randomUUID).
    pub uuid: Arc<dyn Fn() -> String + Send + Sync>,
}

impl Default for Env {
    fn default() -> Self {
        Env { now: Arc::new(now_ms), zone: None, uuid: Arc::new(super::comms::uuid) }
    }
}

/// The SuperAgent's watcher hears a note (manager.ts watcher.note) outside a tick: it waits in the
/// Store's superPending for the next tick's flush (ACH-388: an issue left with nobody on it).
pub(crate) fn note_for_super(store: &mut Store, agent_id: &str, key: &str, text: &str) {
    let pending = store.super_pending().to_vec();
    let env = Env::default();
    let mut watcher = SuperWatcher::new(Watch { store, issues: None, turns: Arc::new(NoTurns), env: &env, delivered: None });
    watcher.restore(pending);
    let mut event = Map::new();
    event.insert("agentId".into(), json!(agent_id));
    event.insert("key".into(), json!(key));
    event.insert("text".into(), json!(text));
    watcher.note(event);
}

// ---- the turn loop's part -----------------------------------------------------------------

/// What wake-ups ask of the turn loop (ACH-346 implements it).
pub trait WakeTurns: Send + Sync {
    /// manager.ts canStartTurn: the agent may take a PodCode turn now (idle after a turn that ended
    /// normally, nothing queued, not stopped).
    fn can_start(&self, agent_id: &str) -> bool;
    /// The agent's runner is busy.
    fn busy(&self, agent_id: &str) -> bool;
    /// The agent's turn is on paired-machine mail (ACH-D145).
    fn on_paired_mail(&self, agent_id: &str) -> bool;
    /// PodCode's own turns in flight now (manager.ts claimTurns).
    fn podcode_in_flight(&self) -> usize;
    /// Starts a wake turn (manager.ts deliverWakes): its `entry` as a system line, then the prompt as a
    /// PodCode task, counted in flight; the user's own wake-up when `for_user`.
    fn start_wake(&self, turn: WakeTurn);
    /// Starts the SuperAgent's update turn (manager.ts wakeSuper): `entry` as its system line.
    fn start_update(&self, super_id: &str, prompt: String, entry: String);
    /// manager.ts warnLapsing, from the tick (ACH-388); nothing before the turn loop runs.
    fn warn_lapsing(&self) {}
    /// manager.ts promptIdleToClaim(max), from the tick (ACH-388).
    fn prompt_idle_to_claim(&self, _max: usize) {}
    /// manager.ts wakeForBatch (ACH-425): an idle lead's one turn on its batch being over, `text` as its
    /// system line. A busy, stopped or switching lead reads the line at its next turn instead.
    fn start_batch_over(&self, _lead_id: &str, _text: String) {}
}

/// Before the turn loop is live: nothing starts, and due wake-ups wait for it.
pub(crate) struct NoTurns;

impl WakeTurns for NoTurns {
    fn can_start(&self, _agent_id: &str) -> bool { false }
    fn busy(&self, _agent_id: &str) -> bool { false }
    fn on_paired_mail(&self, _agent_id: &str) -> bool { false }
    fn podcode_in_flight(&self) -> usize { 0 }
    fn start_wake(&self, _turn: WakeTurn) {}
    fn start_update(&self, _super_id: &str, _prompt: String, _entry: String) {}
}

// ---- the service --------------------------------------------------------------------------

/// The wake-ups: the minute tick's runner, its state, and the contract routes.
pub struct WakeupsService {
    core: Arc<OnceLock<Weak<Runtime>>>,
    issues: Arc<IssuesService>,
    comms: Arc<CommsService>,
    turns: Arc<RwLock<Arc<dyn WakeTurns>>>,
    /// The stuck notes already sent (manager.ts stuckNoted).
    stuck: Arc<Mutex<HashSet<String>>>,
    /// One tick at a time: the runner's and the contract route's never overlap.
    ticking: Arc<tokio::sync::Mutex<()>>,
    /// The tick's issue-link refresh (Work's, ACH-567); nothing until Work sets it.
    links_refresh: LinksRefresh,
    env: Env,
}

/// What the tick calls to refresh the issue links: it starts the refresh and does not wait for it
/// (manager.ts `void this.issueLinks.refresh()`).
pub type LinksRefresh = Arc<RwLock<Option<Arc<dyn Fn(Arc<Runtime>) + Send + Sync>>>>;

/// The wake tools (manager.ts WAKE_TOOLS).
pub const WAKE_TOOLS: [&str; 4] = ["schedule_checkback", "cancel_checkback", "watch_issue", "unwatch_issue"];

impl WakeupsService {
    pub fn new(issues: Arc<IssuesService>, comms: Arc<CommsService>) -> WakeupsService {
        Self::with_env(issues, comms, Env::default())
    }

    pub fn with_env(issues: Arc<IssuesService>, comms: Arc<CommsService>, env: Env) -> WakeupsService {
        WakeupsService {
            core: Arc::new(OnceLock::new()),
            issues,
            comms,
            turns: Arc::new(RwLock::new(Arc::new(NoTurns))),
            stuck: Arc::new(Mutex::new(HashSet::new())),
            ticking: Arc::new(tokio::sync::Mutex::new(())),
            links_refresh: Arc::default(),
            env,
        }
    }

    /// Work's idle issue-link refresh, for the tick to start (ACH-567).
    pub fn set_links_refresh(&self, refresh: Arc<dyn Fn(Arc<Runtime>) + Send + Sync>) {
        *self.links_refresh.write().unwrap() = Some(refresh);
    }

    /// The wake tools on the core's /api/comms dispatch, once mail is up.
    pub fn register_tools(&self, comms: &Comms) {
        let desk = Arc::new(Desk { issues: self.issues.clone(), comms: self.comms.clone(), turns: self.turns.clone(), env: self.env.clone() });
        for name in WAKE_TOOLS {
            comms.register_tool(name, Arc::new(Tool { name, desk: desk.clone() }));
        }
    }

    /// The turn loop takes over starting wake turns (ACH-346).
    /// manager.ts watcher.note from outside the tick (ACH-409: merge_issue's result for the SuperAgent):
    /// kept until it may take a turn, as the tick's own notes are, and let go now if it may.
    pub async fn note(&self, core: &Runtime, agent_id: &str, key: &str, text: &str) {
        let _one = self.ticking.lock().await;
        let turns = self.turns.read().unwrap().clone();
        let comms = self.comms.comms();
        let update = {
            let mut store = core.store.lock().await;
            let mut host = Host { core, store: &mut store, issues: self.issues.clone(), comms: comms.as_deref(), turns: turns.clone(), env: self.env.clone(), started: Vec::new(), changed: Vec::new(), update: None };
            host.note(SuperNote { agent_id: agent_id.into(), key: key.into(), text: text.into(), untrusted: None });
            host.update.take()
        };
        if let Some((super_id, prompt, entry)) = update {
            turns.start_update(&super_id, prompt, entry);
        }
    }

    pub fn set_turns(&self, turns: Arc<dyn WakeTurns>) {
        *self.turns.write().unwrap() = turns;
    }

    #[cfg(test)]
    pub(super) async fn tick_once(&self, core: &Arc<Runtime>) {
        self.ticker().tick(core).await;
    }

    fn ticker(&self) -> Ticker {
        Ticker { issues: self.issues.clone(), comms: self.comms.clone(), turns: self.turns.clone(), stuck: self.stuck.clone(), ticking: self.ticking.clone(), links_refresh: self.links_refresh.clone(), env: self.env.clone() }
    }
}

impl Service for WakeupsService {
    fn name(&self) -> &'static str {
        "wake-ups"
    }

    fn routes(&self, router: &mut CoreRouter) -> Result<(), String> {
        let cell = self.core.clone();
        let clock: Handler = Arc::new(move |request: CoreRequest| {
            let _ = &cell;
            Box::pin(async move { clock_route(request).await })
        });
        router.register(Method::POST, "/__contract/clock", clock)?;
        let (cell, ticker) = (self.core.clone(), self.ticker());
        let tick: Handler = Arc::new(move |_request: CoreRequest| {
            let core = cell.get().and_then(Weak::upgrade);
            let ticker = ticker.clone();
            Box::pin(async move {
                if !contract_run() { return not_found(); }
                let Some(core) = core else { return super::router::not_ported() };
                ticker.tick(&core).await;
                reply(StatusCode::OK, &json!({ "now": now_ms() }))
            })
        });
        router.register(Method::POST, "/__contract/tick", tick)
    }

    fn start(&self, core: Arc<Runtime>) {
        let _ = self.core.set(Arc::downgrade(&core));
        if let Some(comms) = self.comms.comms() {
            self.register_tools(&comms);
        }
        // Each change to the issues: its new events go to the watches they match (manager.ts
        // recordWatchHits, in issueFeed), from what was there at start (feedSeen at init).
        if let Some(issues) = self.issues.issues() {
            let feed = Arc::new(WatchFeed::from(&issues.store.issues().unwrap_or_default()));
            issues.on_change(Arc::new(move |store, issues| feed.record(store, issues)));
            // The rest of issueFeed (ACH-425): the holders', reviewers' and leads' lines, the SuperAgent's
            // feed notes, and the batches now over.
            feed_issues(&issues, self.turns.clone(), self.env.clone());
        }
        // The minute's timer, on real time; a boot outside a runtime (a plain test) runs none.
        let Ok(runtime) = tokio::runtime::Handle::try_current() else { return };
        let (weak, ticker) = (Arc::downgrade(&core), self.ticker());
        runtime.spawn(async move {
            let mut every = tokio::time::interval(std::time::Duration::from_millis(TICK_MS));
            every.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            every.tick().await; // the first fires at once: the first tick is a minute in, as setInterval's
            loop {
                every.tick().await;
                let Some(core) = weak.upgrade() else { return };
                ticker.tick(&core).await;
            }
        });
    }
}

/// POST /__contract/clock {advanceMs}: moves the clock and answers the new now.
async fn clock_route(request: CoreRequest) -> Response<Body> {
    use http_body_util::BodyExt;
    if !contract_run() {
        return not_found();
    }
    let body = request.req.into_body().collect().await.map(|b| b.to_bytes()).unwrap_or_default();
    let advance_ms = serde_json::from_slice::<Value>(&body).ok().and_then(|b| b.get("advanceMs").and_then(Value::as_f64));
    match advance_ms {
        Some(ms) if ms.is_finite() && (0.0..=MAX_ADVANCE_MS).contains(&ms) => reply(StatusCode::OK, &json!({ "now": advance(ms) })),
        _ => reply(StatusCode::BAD_REQUEST, &json!({ "error": format!("advanceMs must be a number of milliseconds from 0 to {}.", MAX_ADVANCE_MS as i64) })),
    }
}

fn reply(status: StatusCode, body: &Value) -> Response<Body> {
    full(status, "application/json; charset=utf-8", jsjson::to_string(body))
}

fn not_found() -> Response<Body> {
    reply(StatusCode::NOT_FOUND, &json!({ "error": "Not found." }))
}

/// One minute's tick, as the runner and the contract route run it.
#[derive(Clone)]
struct Ticker {
    issues: Arc<IssuesService>,
    comms: Arc<CommsService>,
    turns: Arc<RwLock<Arc<dyn WakeTurns>>>,
    stuck: Arc<Mutex<HashSet<String>>>,
    ticking: Arc<tokio::sync::Mutex<()>>,
    links_refresh: LinksRefresh,
    env: Env,
}

impl Ticker {
    async fn tick(&self, core: &Arc<Runtime>) {
        let _one = self.ticking.lock().await;
        // refreshIssueLinks, the tick's first step: started, not waited for (ACH-567).
        let refresh = self.links_refresh.read().unwrap().clone();
        if let Some(refresh) = refresh { refresh(core.clone()); }
        // The tick's async steps first, in its order: claims past their lease go back (ACH-363).
        if let Some(desk) = self.comms.comms().and_then(|c| c.issue_desk()) {
            desk.expire_claims(core, (self.env.now)()).await;
        }
        let turns = self.turns.read().unwrap().clone();
        let comms = self.comms.comms();
        let (started, changed, update) = {
            let mut store = core.store.lock().await;
            let mut host = Host { core, store: &mut store, issues: self.issues.clone(), comms: comms.as_deref(), turns: turns.clone(), env: self.env.clone(), started: Vec::new(), changed: Vec::new(), update: None };
            let mut stuck = self.stuck.lock().unwrap();
            run_tick(&mut host, &mut stuck);
            let (started, changed, update) = (std::mem::take(&mut host.started), std::mem::take(&mut host.changed), host.update.take());
            let agents: Vec<Value> = changed.iter().filter_map(|id| store.agent(id).cloned()).collect();
            (started, agents, update)
        };
        for agent in changed {
            emit(core, json!({ "type": "agent", "agent": agent }));
        }
        for turn in started {
            turns.start_wake(turn);
        }
        if let Some((super_id, prompt, entry)) = update {
            turns.start_update(&super_id, prompt, entry);
        }
        // publishSuper, the tick's last step: the SuperAgent's view out (what the tick took from its
        // routines and updates), once the Store is let go.
        if let Some(issues) = self.issues.issues() {
            let _ = issues.publish(core).await;
        }
    }
}

/// The same gate as SuperWatcher::held, evaluated against the current Store even
/// before a runner exists (in particular, just after a restart).
pub(super) fn mail_hold(store: &Store, issues: Option<&Issues>) -> Option<&'static str> {
    let gate = GateSettings::from_json(&Value::Object(store.settings().clone()));
    mail_hold_at(&gate, issues, None, now_ms())
}

fn spent_today(issues: Option<&Issues>, zone: Option<Tz>, now: f64) -> f64 {
    let at = chrono::DateTime::from_timestamp_millis(now as i64).unwrap_or_default()
        .with_timezone(&zone.unwrap_or_else(localtime::process_zone));
    issues.and_then(|i| i.store.spent_today(&at).ok()).unwrap_or(0.0)
}

pub(super) fn daily_limit_reached(gate: &GateSettings, issues: Option<&Issues>, zone: Option<Tz>, now: f64) -> bool {
    crate::wakeups::gate::daily_held(gate, || spent_today(issues, zone, now)).is_some()
}

fn mail_hold_at(gate: &GateSettings, issues: Option<&Issues>, zone: Option<Tz>, now: f64) -> Option<&'static str> {
    crate::wakeups::gate::watcher_held(gate, minute_of_day(zone, now),
        || issues.and_then(|i| i.store.wakes_since(now - 3_600_000.0).ok()).unwrap_or(0) as f64,
        || spent_today(issues, zone, now))
}

/// The tick's host on the Store, held for the whole tick (the async steps ran before it).
struct Host<'a> {
    core: &'a Runtime,
    store: &'a mut Store,
    issues: Arc<IssuesService>,
    comms: Option<&'a Comms>,
    turns: Arc<dyn WakeTurns>,
    env: Env,
    /// The wake turns this tick decided on, started once the Store is let go.
    started: Vec<WakeTurn>,
    /// Agents whose lists changed, published once the Store is let go.
    changed: Vec<String>,
    /// The SuperAgent's update turn its watcher let go: its id, prompt and system line.
    update: Option<(String, String, String)>,
}

impl Host<'_> {
    /// The SuperAgent's watcher on the Store's waiting updates (superPending), for one step: what it
    /// keeps waiting goes back to the Store, and the update it lets go is kept for after the tick.
    fn watcher(&mut self) -> SuperWatcher<Watch<'_>> {
        let pending = self.store.super_pending().to_vec();
        let mut watcher = SuperWatcher::new(Watch { store: &mut *self.store, issues: self.issues.issues(), turns: self.turns.clone(), env: &self.env, delivered: None });
        watcher.restore(pending);
        watcher
    }

    fn issue(&self, id: &str) -> Option<Value> {
        let issues = self.issues.issues()?;
        issues.store.issues().ok()?.into_iter().find(|i| i.get("id").and_then(Value::as_str) == Some(id)).map(Value::Object)
    }
}

/// The planner's view of the core (manager.ts deliverWakes's host).
struct Planner<'a, 'b> {
    host: &'a Host<'b>,
    settings: GateSettings,
    now: f64,
}

impl WakeHost for Planner<'_, '_> {
    fn issue(&self, id: &str) -> Option<IssueInfo> {
        let issue = self.host.issue(id)?;
        Some(IssueInfo { key: js::string(issue.get("key")), open: is_open_status(issue.get("status").and_then(Value::as_str)) })
    }

    fn may_start(&self, agent_id: &str, for_user: bool, started: usize) -> bool {
        let Some(agent) = self.host.store.agent(agent_id) else { return false };
        let turns = &self.host.turns;
        if !turns.can_start(agent_id) || turns.podcode_in_flight() + started >= PODCODE_TURNS_IN_FLIGHT {
            return false;
        }
        let stopped = self.host.comms.is_some_and(|c| c.stopped(agent_id)) || js::truthy(agent.get("stoppedByUser"));
        let facts = TurnFacts { stopped_by_user: stopped, status: js::string(agent.get("status")), on_paired_mail: turns.on_paired_mail(agent_id) };
        let zone = self.host.env.zone;
        let issues = self.host.issues.issues();
        let queued = || {
            if turns.busy(agent_id) { return true; }
            let pending = self.host.comms.map_or(0, |c| c.pending(self.host.store, agent_id));
            // ACH-245: queued is a cached total including mail. Held reports must
            // neither mask a user check-back nor let it overtake a queued prompt.
            let held = if for_user && pending > 0 && agent["role"] == "super"
                && mail_hold_at(&self.settings, issues.as_deref(), zone, self.now).is_some() {
                super::comms::autonomous_pending(self.host.store, agent_id)
            } else { 0 };
            pending > held || agent["queued"].as_f64().unwrap_or_default() > held as f64
        };
        podcode_held(&facts, queued, for_user, &self.settings, minute_of_day(zone, self.now),
            || daily_limit_reached(&self.settings, issues.as_deref(), zone, self.now)).is_none()
    }

    fn time_of(&self, at: f64) -> String {
        time_in(self.host.env.zone, at)
    }
}

impl TickHost for Host<'_> {
    /// issueLinks.refresh (Work's merges onto their issues): started before the tick took the Store
    /// (Ticker::tick, ACH-567).
    fn refresh_issue_links(&mut self) {}
    /// Ran before the tick took the Store (Ticker::tick).
    fn expire_claims(&mut self) {}
    /// The claim upkeep's (ACH-388), in the turn loop.
    fn warn_lapsing(&mut self) { self.turns.warn_lapsing(); }

    fn deliver_wakes(&mut self, max: usize) -> usize {
        let now = (self.env.now)();
        let agents: Vec<Value> = self.store.agents().cloned().collect();
        let settings = GateSettings::from_json(&Value::Object(self.store.settings().clone()));
        let plan = plan_wakes(&agents, now, max, &Planner { host: self, settings, now });
        for lists in plan.lists {
            let Some(Value::Object(agent)) = self.store.agent_mut(&lists.agent_id) else { continue };
            match lists.checkbacks { Some(c) => { agent.insert("checkbacks".into(), Value::Array(c)); } None => { agent.shift_remove("checkbacks"); } }
            match lists.watches { Some(w) => { agent.insert("watches".into(), Value::Array(w)); } None => { agent.shift_remove("watches"); } }
            self.changed.push(lists.agent_id);
        }
        if plan.changed {
            self.store.save();
        }
        for note in plan.notes {
            self.note(SuperNote { agent_id: note.agent_id.into(), key: note.key, text: note.text, untrusted: note.untrusted });
        }
        let started = plan.turns.len();
        self.started.extend(plan.turns);
        started
    }

    /// The claim prompts (ACH-388), in the turn loop.
    fn prompt_idle_to_claim(&mut self, max: usize) { self.turns.prompt_idle_to_claim(max); }

    fn super_id(&mut self) -> Option<String> {
        self.store.agents().find(|a| js::is(a, "role", "super")).map(|a| js::string(a.get("id")))
    }

    fn morning(&mut self) {
        self.watcher().morning();
    }

    fn due_routines(&mut self) -> Vec<DueRoutine> {
        let Some(issues) = self.issues.issues() else { return vec![] };
        let now = chrono::Utc::now().with_timezone(&localtime::process_zone());
        let Ok(due) = issues.store.take_due_routines(&now) else { return vec![] };
        due.into_iter()
            .map(|(routine, due_at)| {
                let project = routine.get("projectId").and_then(Value::as_str).and_then(|p| self.store.project(p)).map(|p| js::string(p.get("name"))).filter(|n| !n.is_empty());
                DueRoutine { id: js::string(routine.get("id")), name: js::string(routine.get("name")), instruction: js::string(routine.get("instruction")), project, due_at }
            })
            .collect()
    }

    fn agents(&mut self) -> Vec<TickAgent> {
        self.store
            .agents()
            .map(|a| TickAgent {
                id: js::string(a.get("id")),
                name: js::string(a.get("name")),
                role: js::string(a.get("role")),
                status: js::string(a.get("status")),
                turn_started_at: a.get("turnStartedAt").and_then(Value::as_f64),
                activity: js::string(a.get("activity")),
            })
            .collect()
    }

    /// ACH-405's (the turn loop's approvals).
    fn approvals(&mut self) -> Vec<TickApproval> {
        vec![]
    }

    fn note(&mut self, note: SuperNote) {
        let mut event = Map::new();
        event.insert("agentId".into(), json!(note.agent_id));
        event.insert("key".into(), json!(note.key));
        event.insert("text".into(), json!(note.text));
        if let Some(untrusted) = note.untrusted { event.insert("untrusted".into(), json!(untrusted)); }
        self.watcher().note(event);
    }

    fn flush(&mut self) -> bool {
        // The held mail noted since its last update (the mailbox's hold, ACH-576): the watcher is made
        // again each step, so it hears of each here, and once the update went they are told.
        let issues = self.issues.issues();
        let held = issues.as_ref().map(|i| i.held()).unwrap_or_default();
        let mut watcher = self.watcher();
        for (id, why) in &held { watcher.note_held(id, why); }
        let went = watcher.flush();
        let delivered = watcher.host.delivered.take();
        drop(watcher);
        if went { if let Some(issues) = &issues { issues.clear_held(); } }
        if let (Some((prompt, entry)), Some(super_id)) = (delivered, self.super_id()) {
            self.update = Some((super_id, prompt, entry));
        }
        went
    }

    /// The held mail's drain starts the SuperAgent's turn: the turn loop's (ACH-346), with WakeTurns.
    fn drain_mail(&mut self, super_id: &str) {
        if let Some(comms) = self.comms {
            comms.with_mail_in(self.core, self.store, |mail, cx| mail.drain(cx, super_id));
        }
    }

    /// Runs after the tick, once the Store is let go (Ticker::tick).
    fn publish_super(&mut self) {}

    fn now(&mut self) -> f64 {
        wall_ms()
    }
}

// ---- the SuperAgent's watcher --------------------------------------------------------------

/// The watcher's host on the Store (manager.ts's SuperWatcher options and superStore).
struct Watch<'a> {
    store: &'a mut Store,
    issues: Option<Arc<Issues>>,
    turns: Arc<dyn WakeTurns>,
    env: &'a Env,
    /// The update it let go: the prompt and its system line.
    delivered: Option<(String, String)>,
}

impl Watch<'_> {
    fn zoned(&self, at: f64) -> chrono::DateTime<Tz> {
        let zone = self.env.zone.unwrap_or_else(localtime::process_zone);
        chrono::DateTime::from_timestamp_millis(at as i64).unwrap_or_default().with_timezone(&zone)
    }
}

impl WatcherHost for Watch<'_> {
    fn super_id(&self) -> Option<String> {
        self.store.agents().find(|a| js::is(a, "role", "super")).map(|a| js::string(a.get("id")))
    }
    fn idle(&self) -> bool {
        let Some(id) = self.super_id() else { return false };
        let Some(agent) = self.store.agent(&id) else { return false };
        let status = js::string(agent.get("status"));
        self.turns.can_start(&id) && !self.turns.busy(&id) && status != "working" && status != "waiting"
    }
    fn settings(&self) -> Value {
        Value::Object(self.store.settings().clone())
    }
    fn mail_queued(&self, message_id: &str) -> Option<bool> {
        Some(self.store.messages().iter().any(|m| js::is(m, "id", message_id) && js::is(m, "status", "queued")))
    }
    fn pending_changed(&mut self, events: &[Value]) {
        self.store.set_super_pending(events.to_vec());
    }
    fn deliver(&mut self, prompt: String, events: Vec<Value>) {
        let texts: Vec<String> = events.iter().map(|e| js::string(e.get("text"))).collect();
        self.delivered = Some((prompt, format!("Update: {}", texts.join("; "))));
    }
    fn now(&self) -> f64 {
        (self.env.now)()
    }
    fn utc_offset_minutes(&self, at: f64) -> i64 {
        localtime::offset_minutes(&self.env.zone.unwrap_or_else(localtime::process_zone), at).unwrap_or(0) as i64
    }
    fn take_brief(&mut self, now: f64) -> bool {
        let at = self.zoned(now);
        self.issues.as_ref().is_some_and(|i| i.store.take_brief(&at).unwrap_or(false))
    }
    fn wakes_since(&self, since: f64) -> f64 {
        self.issues.as_ref().and_then(|i| i.store.wakes_since(since).ok()).unwrap_or(0) as f64
    }
    fn spent_today(&self, now: f64) -> f64 {
        spent_today(self.issues.as_deref(), self.env.zone, now)
    }
    fn note_wake(&mut self, at: f64) {
        if let Some(issues) = &self.issues {
            let _ = issues.store.note_wake(at);
        }
    }
    fn open_asks(&self) -> Vec<Value> {
        self.issues.as_ref().and_then(|i| i.store.open_asks().ok()).unwrap_or_default()
    }
    fn issues(&self) -> Vec<Value> {
        self.issues.as_ref().and_then(|i| i.store.issues().ok()).unwrap_or_default().into_iter().map(Value::Object).collect()
    }
}

// ---- the issues' updates feed (ACH-425) --------------------------------------------------

/// Runs the issues' updates feed (core/issue_feed.rs) after each change to `issues`, from what is there
/// now: its notes go to the SuperAgent's watcher (superPending), its batch wakes to the turn loop.
pub(crate) fn feed_issues(issues: &Arc<Issues>, turns: Arc<RwLock<Arc<dyn WakeTurns>>>, env: Env) {
    let feed = Arc::new(super::issue_feed::IssueFeed::from(&issues.store.issues().unwrap_or_default()));
    let weak = Arc::downgrade(issues);
    issues.on_change(Arc::new(move |store, list| {
        let issues = weak.upgrade();
        let mut host = FeedOut { issues: issues.clone(), notes: Vec::new(), wakes: Vec::new() };
        feed.record(store, list, &mut host);
        let turns = turns.read().unwrap().clone();
        if !host.notes.is_empty() {
            let pending = store.super_pending().to_vec();
            let mut watcher = SuperWatcher::new(Watch { store: &mut *store, issues, turns: turns.clone(), env: &env, delivered: None });
            watcher.restore(pending);
            for note in host.notes {
                watcher.note(note);
            }
        }
        for (lead, text) in host.wakes {
            turns.start_batch_over(&lead, text);
        }
    }));
}

/// What the feed asks for, kept until it is done with the Store: its notes go to the SuperAgent's
/// watcher, its wakes to the turn loop.
struct FeedOut {
    issues: Option<Arc<Issues>>,
    notes: Vec<Map<String, Value>>,
    wakes: Vec<(String, String)>,
}

impl super::issue_feed::FeedHost for FeedOut {
    fn note(&mut self, agent_id: &str, key: String, text: String) {
        let mut event = Map::new();
        event.insert("agentId".into(), json!(agent_id));
        event.insert("key".into(), json!(key));
        event.insert("text".into(), json!(text));
        self.notes.push(event);
    }
    fn finish_batches(&mut self) -> Vec<Value> {
        self.issues.as_ref().and_then(|i| i.store.finish_batches().ok()).unwrap_or_default()
    }
    fn wake_for_batch(&mut self, lead_id: &str, text: &str) {
        self.wakes.push((lead_id.to_string(), text.to_string()));
    }
}

// ---- the watches' hits --------------------------------------------------------------------

/// The issues' events already looked at (manager.ts feedSeen): each issue's activity count.
struct WatchFeed {
    seen: Mutex<std::collections::HashMap<String, usize>>,
}

impl WatchFeed {
    fn from(issues: &[Map<String, Value>]) -> WatchFeed {
        WatchFeed { seen: Mutex::new(issues.iter().map(|i| (js::string(i.get("id")), activity(i).len())).collect()) }
    }

    /// The new events on the issues, to the watches they match: each matching watch keeps the line
    /// until the minute's tick delivers it. Never to the actor's own watch.
    fn record(&self, store: &mut Store, issues: &[Map<String, Value>]) {
        let values: Vec<Value> = issues.iter().map(|i| Value::Object(i.clone())).collect();
        let super_id = store.agents().find(|a| js::is(a, "role", "super")).map(|a| js::string(a.get("id")));
        let mut seen = self.seen.lock().unwrap();
        let mut hit = false;
        for issue in &values {
            let id = js::string(issue.get("id"));
            let events = activity(issue.as_object().unwrap());
            let from = seen.get(&id).copied().unwrap_or(0);
            if events.len() <= from {
                continue;
            }
            seen.insert(id, events.len());
            for event in &events[from..] {
                let by = event.get("by");
                let kind = by.and_then(|b| b.get("kind")).and_then(Value::as_str).unwrap_or("");
                let by_id = by.and_then(|b| b.get("id")).and_then(Value::as_str).unwrap_or("");
                let who = match kind {
                    "agent" => store.agent(by_id).map(|a| js::string(a.get("name"))).unwrap_or_else(|| "an agent".into()),
                    "super" => "the SuperAgent".into(),
                    "user" => "the user".into(),
                    "git" => "a merge".into(),
                    _ => "PodCode".into(),
                };
                let hits = watch_hits(&values, issue, event, &who);
                let agents: Vec<Value> = store.agents().cloned().collect();
                let (changed, got) = apply_watch_hits(&agents, &hits, |agent| (kind == "agent" && by_id == agent) || (kind == "super" && super_id.as_deref() == Some(agent)));
                for (agent_id, watches) in changed {
                    if let Some(Value::Object(agent)) = store.agent_mut(&agent_id) {
                        agent.insert("watches".into(), Value::Array(watches));
                    }
                }
                hit |= got;
            }
        }
        if hit {
            store.save();
        }
    }
}

fn activity(issue: &Map<String, Value>) -> Vec<Value> {
    issue.get("activity").and_then(Value::as_array).cloned().unwrap_or_default()
}

// ---- the wake tools ----------------------------------------------------------------------

/// The four tools' shared part (manager.ts wakeTool).
struct Desk {
    issues: Arc<IssuesService>,
    comms: Arc<CommsService>,
    turns: Arc<RwLock<Arc<dyn WakeTurns>>>,
    env: Env,
}

struct Tool {
    name: &'static str,
    desk: Arc<Desk>,
}

impl CommsTool for Tool {
    fn call<'a>(&'a self, core: &'a Runtime, caller: &'a Value, args: &'a Value) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Value, MailError>> + Send + 'a>> {
        Box::pin(async move { self.desk.call(core, caller, self.name, args).await })
    }
}

impl Desk {
    /// The tool on the agent as the Store has it: its lists change only when the call succeeds, then
    /// the Store is saved (no agent event, as TypeScript sends none).
    async fn call(&self, core: &Runtime, caller: &Value, tool: &str, args: &Value) -> Result<Value, MailError> {
        let id = js::string(caller.get("id"));
        let comms = self.comms.comms();
        let turns = self.turns.read().unwrap().clone();
        let mut store = core.store.lock().await;
        let Some(mut agent) = store.agent(&id).cloned() else { return Err(MailError { status: 404, message: "Agent not found.".into() }) };
        let reply = {
            let mut host = ToolHost { store: &store, comms: comms.as_deref(), agent: agent.clone(), paired: turns.on_paired_mail(&id), issues: self.issues.clone(), env: &self.env };
            wake_tool(&mut agent, tool, args, &mut host).map_err(|e| MailError { status: e.status, message: e.message })?
        };
        if let Some(slot) = store.agent_mut(&id) {
            *slot = agent;
        }
        store.save();
        Ok(reply)
    }
}

struct ToolHost<'a> {
    store: &'a Store,
    comms: Option<&'a Comms>,
    /// The agent as it was when the call began (servesUser reads its task).
    agent: Value,
    paired: bool,
    issues: Arc<IssuesService>,
    env: &'a Env,
}

impl WakeToolHost for ToolHost<'_> {
    fn paired_turn(&self) -> bool {
        self.paired
    }
    fn now(&self) -> f64 {
        (self.env.now)()
    }
    fn for_user(&mut self) -> bool {
        self.comms.is_some_and(|c| c.serves_user(self.store, &self.agent))
    }
    fn new_id(&mut self) -> String {
        format!("cb-{}", (self.env.uuid)().chars().take(8).collect::<String>())
    }
    fn issue_by_ref(&mut self, reference: &str) -> Result<Value, ToolError> {
        let Some(issues) = self.issues.issues() else { return Err(ToolError { status: 503, message: "The issues are not live yet.".into() }) };
        issues.store.issue_by_ref(reference).map(Value::Object).map_err(|e| ToolError { status: e.status, message: e.message })
    }
    fn issue_by_id(&mut self, id: &str) -> Option<Value> {
        self.issues.issues()?.store.issue(id).ok().map(Value::Object)
    }
    fn clock_time(&mut self, at: f64) -> String {
        time_in(self.env.zone, at)
    }
}

#[cfg(test)]
#[path = "wakeups_tests.rs"]
mod tests;
