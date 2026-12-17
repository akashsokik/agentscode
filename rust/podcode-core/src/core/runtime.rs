//! The core runtime (ACH-339): what podcode-core runs when rust.json says `"core": "rust"`.
//!
//! - main.rs takes rust-core.lock with `"core"` in its `owns` before anything here runs
//!   (switches.rs; PLAN.md §4.5 rule 1), so a second core on the same data dir stops first.
//! - `boot` opens the Store (state/, R11a) as it is on disk: nothing is written until a command
//!   changes something.
//! - The wiring slices plug in as [`Service`]s ([`services`], append-only, ACH-N220): each
//!   registers its core routes and starts its own tasks (the SuperStore, wake-ups, the turn loop,
//!   dreams), with the Store, the hub and the router in hand.
//! - Requests reach it through the front door (proxy.rs): `/ws` and the core routes (router.rs).

use super::hub::CoreHub;
use super::router::{CoreRequest, CoreRouter, Handler, Lane, MARKER};
use crate::family::{Context, Family};
use crate::proxy::{self, full, Body, BoxError};
use http_body_util::BodyExt;
use crate::state::store::Store;
use hyper::{body::Incoming, header::HeaderValue, Method, Request, Response, StatusCode};
use serde_json::Value;
use hyper_util::rt::TokioIo;
use std::{
    path::{Path, PathBuf},
    sync::{Arc, RwLock},
};

/// What the rest of the core asks of the turn loop (ACH-416): whether an agent's runner is busy, and
/// an engine switch, which disposes of its runner first. Set by the turns service at start.
/// An engine switch's outcome: done, or the status and words the route answers with.
pub type Switching<T = ()> = std::pin::Pin<Box<dyn std::future::Future<Output = Result<T, (u16, String)>> + Send>>;

/// The running session's own commands (runner.commands()), or None when there is none to ask.
pub type LiveCommands = std::pin::Pin<Box<dyn std::future::Future<Output = Option<Vec<Value>>> + Send>>;

pub trait TurnsControl: Send + Sync {
    fn busy(&self, agent: &str) -> bool;
    /// manager.ts switchEngine: `change` is `{to, model, effort, tier}`; Err is the status and words.
    fn switch_engine(&self, agent: &str, change: Value) -> Switching;
    /// Dispose the session before archiving. SuperAgent removals must still be idle at dispatch.
    fn remove_agent(&self, agent: &str, cleanup: &str, idle_only: bool) -> Switching;
    /// Access is committed only once the running provider accepts it.
    fn set_autonomy(&self, agent: &str, value: &str) -> Switching<super::turns::AccessChange>;
    /// Model, effort and service tier are one-way updates to the live session.
    fn set_live(&self, agent: &str, key: &str, value: &str);
    /// runner.commands(): what the running Claude session can run, without its built-ins.
    fn commands(&self, agent: &str) -> LiveCommands;
    /// manager.ts send, for a new agent's first task (ACH-530): `body` is `{text, mentionHints?}`,
    /// `origin` "local" or "device"; Err is the status and words the send was refused with.
    fn send(&self, agent: &str, body: Value, origin: &'static str) -> Switching;
}

/// What the turn loop asks of the dreams service (ACH-361): manager.ts dreamer.turnEnded and dream().
/// Work's noteBranch (ACH-D34, ACH-457), which the core's Work service answers: an agent has this
/// branch checked out in this folder; it is the agent's when the folder is its own.
pub type WorkCheckout = std::pin::Pin<Box<dyn std::future::Future<Output = Result<String, (u16, String)>> + Send>>;

pub trait WorkNotes: Send + Sync {
    fn checkout(&self, project_id: &str, folder: &str) -> WorkCheckout;
    fn note_branch(&self, project_id: &str, folder: &str, branch: Option<&str>, agent_id: &str, agent_name: &str);
}

pub trait DreamsControl: Send + Sync {
    fn invalidate_produced(&self, agent_id: &str);
    /// A turn ended: the agent's .dream.json counts it (turnsSince).
    fn turn_ended(&self, agent: &Value);
    /// A trigger fired ("session-end", "idle"): dream in the background if the gate allows.
    fn maybe(&self, agent: &Value, reason: &str);
    /// The user turned dreaming on or off (dreaming.jsonl); off stops a dream that is thinking now, which
    /// then writes nothing.
    fn toggled(&self, agent: &Value, on: bool);
    /// The agent is being removed: a dream it has running stops, and it is forgotten here.
    fn removed(&self, agent_id: &str);
    /// user.md was read for a prompt, with these entries: a hand edit since the last read is sent to
    /// the app (manager.readProfile).
    fn profile_read(&self, _entries: &[podcode_core::dreams::homes::Entry]) {}
    /// memory.md was read for a prompt, with these entries: a change made outside the app since the
    /// last read or publication is sent to the app (manager.readMemory, ACH-574).
    fn memory_read(&self, _agent_id: &str, _entries: &[podcode_core::dreams::homes::Entry]) {}
    /// soul.md changed by hand and the agent now mirrors it: a waiting soul proposal is sent again,
    /// so the app shows its new diff (dreamer.soulEdited, ACH-574).
    fn soul_edited(&self, _agent: &Value) {}
}

/// The PR list's onRead receives the full fresh result, including its fetch time (ACH-386).
pub type OnPrsRead = Arc<dyn Fn(&Value) -> Result<(), String> + Send + Sync>;
/// Machines.paired (R12): the paired machines' agents and projects, ids namespaced, as `{agents, projects}`.
pub type PairedMentions = Arc<dyn Fn() -> Value + Send + Sync>;

/// A part of the core a wiring slice adds (ACH-276's slices): its routes, and what it starts.
pub trait Service: Send + Sync {
    /// Its name, for the boot log.
    fn name(&self) -> &'static str;
    /// Registers its core routes. Called once, before the core serves anything.
    fn routes(&self, _router: &mut CoreRouter) -> Result<(), String> { Ok(()) }
    /// Starts its tasks once the core is up (timers, the turn loop), with the runtime in hand.
    fn start(&self, _core: Arc<Runtime>) {}
}

/// Every service this build has, in start order. A wiring slice appends its own (ACH-N220).
pub fn services() -> Vec<Arc<dyn Service>> {
    let issues = Arc::new(super::issues::IssuesService::default());
    let comms = Arc::new(super::comms::CommsService::new(issues.clone()));
    let wakeups = Arc::new(super::wakeups::WakeupsService::new(issues.clone(), comms.clone()));
    let wakeups_turns = wakeups.clone();
    // take_action merge's gate and start (ACH-409), which the SuperAgent's take_action calls (ACH-429).
    let issue_merge = Arc::new(super::issue_merge::IssueMergeService::new(issues.clone(), wakeups.clone(), comms.clone()));
    // R11-7e (ACH-430): take_action restart arms the slot through the SuperAgent's commands.
    let restart = Arc::new(super::restart_arming::RestartArmingService::new(issues.clone(), wakeups.clone()));
    let super_commands = Arc::new(super::super_commands::SuperCommandsService::new(issues.clone(), comms.clone()).with_merge(issue_merge.clone()));
    super_commands.set_restart(restart.desk());
    let restart_desk = restart.desk();
    let links = Arc::new(super::issue_links::IssueLinksService::new(issues.clone()));
    // ACH-567: the minute tick starts Work's idle issue-link refresh.
    let work = Arc::new(super::work_view::WorkViewService::new(links.clone()));
    wakeups.set_links_refresh(work.links_refresh());
    vec![
        // R11-5a (ACH-343): the issues backlog, routines and asks, and the SuperAgent's view. First:
        // it reads the project codes from the Store as it starts (try_lock), before a later service's
        // start spawns a task that takes the Store (ACH-380).
        issues.clone(),
        // R11-4 (ACH-342): mail, delegation and channels on the core's Store.
        comms.clone(),
        // R11-5c (ACH-363): the issue tools over /api/comms, on the issues and mail above.
        Arc::new(super::issue_tools::IssueToolsService::new(issues.clone(), comms.clone())),
        // R11-7d (ACH-411): the SuperAgent's commands over /api/comms, and the gate on its handoffs.
        super_commands,
        // ACH-429: ref_get and ref_search over /api/comms, on the refs on disk.
        Arc::new(super::ref_reads::RefReadsService::new(comms.clone())),
        // R9b-5 (ACH-409): run_check's entry point over /api/comms, on run_check.rs's executor; R9b-6
        // (ACH-426): review_sandbox's, on review_sandbox.rs's.
        Arc::new(super::eyes_tools::EyesToolsService::new(issues.clone(), comms.clone())),
        // R13b (ACH-445): the browser tools over /api/comms, asked of main over the core's bridge.
        Arc::new(super::browser_bridge::BrowserToolsService::new(comms.clone())),
        // R11-5b (ACH-344): the minute tick, check-backs and watches, on the issues and mail above.
        wakeups.clone(),
        // R9b-5 (ACH-409): take_action merge's gate and startMerge, for ACH-411's take_action to call.
        issue_merge,
        // R11-7e (ACH-430): the restart slot's desk; an entry a restart left open is followed again.
        restart,
        // R11-5d (ACH-424): the Decisions log's undo route, on the issues, mail and the watcher above.
        Arc::new(super::super_undo::SuperUndoService::new(issues.clone(), comms.clone(), wakeups.clone())),
        // R11-8 (ACH-347): memory, the profile, dreams, walkthroughs and attachments.
        Arc::new(super::dreams::DreamsService::new(comms.clone())),
        // R11g (ACH-309): the notes and decisions; records the projects' folders and seeds at start.
        Arc::new(super::refs::RefsService::default()),
        // R11-6 (ACH-345): /api/state and the greeting, settings, models, commands, the lifecycle.
        Arc::new(super::routes::RoutesService::default()),
        // ACH-454: the browser sign-in (GET /login, the core's sessions) and POST /api/front/check.
        Arc::new(super::user_routes::UserRoutesService::default()),
        // R11-15 (ACH-377): the decisions an issue cites, and the issues that cite a decision.
        links.clone(),
        // ACH-457: GET /api/work built by the core, the only writer of the Work files; its merges close
        // issues through the links above.
        work,
        // R11-7 (ACH-346): the turn loop: sends, stops, new sessions and approvals, through
        // podcode-engines; it sets mail's TurnHost and CommsTokens.
        Arc::new(super::turns::TurnsService::with_wakeups(comms.clone(), issues.clone(), wakeups_turns)),
        // ACH-396: the engine usage tracker, GET /api/usage/:engine and its refresh.
        Arc::new(super::usage_tracker::UsageService::default().with_comms(comms)),
        // ACH-456: the local build's update row; its restart entry is the desk's to follow (ACH-474).
        Arc::new(super::local_update::LocalUpdateService::new(issues, restart_desk)),
    ]
}

/// How often a dirty Store is written: TypeScript's Store writes 150 ms after a save (ACH-342).
pub const FLUSH_EVERY: std::time::Duration = std::time::Duration::from_millis(150);
/// After a failed write, the next try waits this long, so a full disk is not hammered every tick.
pub const FLUSH_RETRY: std::time::Duration = std::time::Duration::from_secs(5);

pub struct Runtime {
    pub data_dir: PathBuf,
    /// state.json and the channel posts; one writer, this process (R11a).
    pub store: super::peer_writes::StoreGate,
    pub hub: Arc<CoreHub>,
    pub router: CoreRouter,
    /// What the snapshot shows beyond the Store: engines, models, the other slices' views (ACH-345).
    pub presentation: super::routes::Presentation,
    /// A window has used the user's key (or a browser session) this run: /api/health's `window`
    /// (UserKey.windowSignedIn; scripts/restart-desktop.sh waits for it).
    window: std::sync::atomic::AtomicBool,
    /// Browser sign-in sessions and the one-time sign-in code (ACH-454): the core's under core=rust,
    /// where it serves /login, as server/userAuth.ts's UserKey keeps them.
    pub sessions: crate::user_sessions::UserSessions,
    /// manager.ts prs onRead's githubMerges: a fresh PR list's merged PRs close their issues (ACH-386
    /// sets it). None until then: a merged PR closes nothing under core=rust.
    github_merges: RwLock<Option<OnPrsRead>>,
    /// manager.ts pairedMentions (ACH-428): what a local send may mention of the paired machines; the
    /// machines family sets it. None until then: no paired machine is named.
    paired_mentions: RwLock<Option<PairedMentions>>,
    /// The turn loop's control (ACH-416); None until the turns service starts.
    turns: std::sync::OnceLock<Arc<dyn TurnsControl>>,
    /// The dreams service's part for the turn loop (ACH-361); None until it starts.
    dreams: std::sync::OnceLock<Arc<dyn DreamsControl>>,
    /// The Work service's noteBranch (ACH-457); None until it starts.
    work: std::sync::OnceLock<Arc<dyn WorkNotes>>,
    /// The front door's port (main.rs sets it once it listens): where agents' tools reach PodCode.
    public_port: std::sync::OnceLock<u16>,
    /// The push guard as the process family described it at start (ACH-381); the turn loop puts it
    /// back before each turn (ACH-346), as TypeScript's ensurePushGuard. None until described.
    push_guard: std::sync::Mutex<Option<crate::pushguard::Guard>>,
    /// Set once PodCode is closing (SIGTERM, the parent gone): what runs now is what the next start
    /// replays and marks cut (ACH-106), so nothing new starts (ACH-346).
    shutting_down: std::sync::atomic::AtomicBool,
    /// What the services do when PodCode closes, in the order they asked (the prompt queues freeze).
    on_shutdown: std::sync::Mutex<Vec<Box<dyn Fn() + Send + Sync>>>,
    /// The /ws socket tickets the core issued (ACH-452): POST /api/auth/socket-ticket, redeemed by
    /// the /ws handshake.
    tickets: Arc<super::socket_auth::SocketTickets>,
    /// Main's browser bridge, served at /browser-bridge (R13b, ACH-445).
    pub browser: super::browser_bridge::BrowserBridge,
    /// Paired devices' live views of the agents' tabs (ACH-451), fed by the browser bridge.
    pub streams: Arc<super::browser_live::LiveStreams>,
}

impl Runtime {
    /// The core on `data_dir`, with `services` registered and started. The caller holds the lock.
    pub fn boot(data_dir: &Path, services: Vec<Arc<dyn Service>>) -> Result<Arc<Runtime>, String> {
        let mut store = Store::open(data_dir).map_err(|e| format!("cannot open the Store in {}: {e}", data_dir.display()))?;
        // manager.ts init's looks and project codes, before anything reads the Store (ACH-380).
        super::lifecycle::at_boot(&mut store, data_dir);
        let mut router = CoreRouter::default();
        // GET /api/health is the core's own from the start: scripts and the contract harness read it
        // to know the server (and the core) is up.
        let core_cell: Arc<std::sync::OnceLock<std::sync::Weak<Runtime>>> = Arc::new(std::sync::OnceLock::new());
        let cell = core_cell.clone();
        let health: Handler = Arc::new(move |_r: CoreRequest| {
            let core = cell.get().and_then(std::sync::Weak::upgrade);
            Box::pin(async move {
                match core {
                    Some(core) => core.health().await,
                    None => super::router::not_ported(),
                }
            })
        });
        router.register(Method::GET, "/api/health", health)?;
        // The socket tickets: the core issues every one (ACH-452's /ws, ACH-455's terminals and tabs),
        // since it checks every page socket's handshake.
        let tickets = Arc::new(super::socket_auth::SocketTickets::default());
        let issuing = tickets.clone();
        let socket_ticket: Handler = Arc::new(move |r: CoreRequest| {
            let tickets = issuing.clone();
            Box::pin(async move { super::socket_auth::ticket_route(&tickets, r).await })
        });
        router.register(Method::POST, super::router::SOCKET_TICKET, socket_ticket)?;
        for service in &services {
            service.routes(&mut router).map_err(|e| format!("{}: {e}", service.name()))?;
        }
        let core = Arc::new(Runtime { data_dir: data_dir.to_path_buf(), store: super::peer_writes::StoreGate::new(store), hub: Arc::new(CoreHub::default()), router, presentation: Default::default(), window: Default::default(), public_port: Default::default(), push_guard: Default::default(), shutting_down: Default::default(), on_shutdown: Default::default(), github_merges: Default::default(), paired_mentions: Default::default(), turns: Default::default(), dreams: Default::default(), tickets, browser: Default::default(), work: Default::default(), sessions: Default::default(), streams: Default::default() });
        let _ = core_cell.set(Arc::downgrade(&core));
        Self::start_flushing(&core);
        for service in &services { service.start(core.clone()); }
        Ok(core)
    }

    /// Writes state.json now if a command changed the Store since the last write (`Store::save`
    /// marks it dirty); true when it wrote. A failed write leaves it dirty for the next try (ACH-342).
    /// The bytes are built under the Store's lock; the write and rename run after it is let go, on a
    /// blocking thread, so GET /api/health and every Store route answer meanwhile (ACH-477), as the
    /// TypeScript Store writes off its event loop (ACH-237). The writer keeps one write at a time and
    /// never lets an older one land over a newer one.
    pub async fn flush(&self) -> std::io::Result<bool> {
        let write = loop {
            let mut store = self.store.lock().await;
            let writer = store.state_writer();
            // Sample this before dirty(): a write could fail between the two checks.
            // Recheck after waiting so shutdown never mistakes a failed save for success.
            let pending = writer.in_flight() != 0;
            if store.dirty() { break store.begin_flush(); }
            if !pending { return Ok(false); }
            drop(store);
            writer.settled().await;
        };
        tokio::task::spawn_blocking(move || write.write()).await
            .map_err(|err| std::io::Error::other(format!("the state.json write stopped: {err}")))??;
        Ok(true)
    }

    /// The Store's write lifecycle (ACH-342): a dirty Store is written on the next FLUSH_EVERY tick,
    /// so a burst of saves is one write, as TypeScript's 150 ms save; main.rs flushes once more on
    /// the way out. Ends with the runtime. Without a tokio runtime (a plain unit test) nothing runs.
    fn start_flushing(core: &Arc<Runtime>) {
        let Ok(handle) = tokio::runtime::Handle::try_current() else { return };
        let weak = Arc::downgrade(core);
        handle.spawn(async move {
            // The first tick one period on, not at once: the services read the Store as they start
            // (try_lock) and must find it free (ACH-380).
            let mut tick = tokio::time::interval_at(tokio::time::Instant::now() + FLUSH_EVERY, FLUSH_EVERY);
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                tick.tick().await;
                let Some(core) = weak.upgrade() else { return };
                if let Err(err) = core.flush().await {
                    eprintln!("podcode-core: could not save {}: {err}; trying again in {} s", core.data_dir.join("state.json").display(), FLUSH_RETRY.as_secs());
                    drop(core);
                    tokio::time::sleep(FLUSH_RETRY).await;
                }
            }
        });
    }

    /// The turn loop's control, once (the turns service).
    pub fn set_turns(&self, turns: Arc<dyn TurnsControl>) { let _ = self.turns.set(turns); }
    pub fn turns(&self) -> Option<Arc<dyn TurnsControl>> { self.turns.get().cloned() }
    pub fn set_dreams(&self, dreams: Arc<dyn DreamsControl>) { let _ = self.dreams.set(dreams); }
    pub fn dreams(&self) -> Option<Arc<dyn DreamsControl>> { self.dreams.get().cloned() }
    pub fn set_work(&self, work: Arc<dyn WorkNotes>) { let _ = self.work.set(work); }
    pub fn work(&self) -> Option<Arc<dyn WorkNotes>> { self.work.get().cloned() }

    /// The PR list's onRead (ACH-386 registers githubMerges).
    pub fn set_github_merges(&self, on_read: OnPrsRead) { *self.github_merges.write().unwrap() = Some(on_read); }
    /// The observer is fallible. Its failure must never fail or invalidate the PR list.
    pub fn github_merges(&self, list: &Value, report: impl FnOnce(String)) {
        let on_read = self.github_merges.read().unwrap().clone();
        if let Some(on_read) = on_read {
            if let Err(error) = on_read(list) { report(error); }
        }
    }

    /// The machines family's Machines.paired (ACH-428).
    pub fn set_paired_mentions(&self, paired: PairedMentions) { *self.paired_mentions.write().unwrap() = Some(paired); }
    /// The paired machines' agents and projects a local send may mention; None without machines.
    pub fn paired_mentions(&self) -> Option<Value> {
        let paired = self.paired_mentions.read().unwrap().clone();
        paired.map(|paired| paired())
    }

    /// PodCode is closing: from now on nothing new starts, and each service's shutdown step runs once.
    pub fn shutdown(&self) {
        if self.shutting_down.swap(true, std::sync::atomic::Ordering::SeqCst) { return; }
        for step in self.on_shutdown.lock().unwrap().iter() { step(); }
    }
    pub fn shutting_down(&self) -> bool { self.shutting_down.load(std::sync::atomic::Ordering::SeqCst) }
    /// A step for [`Runtime::shutdown`].
    pub fn on_shutdown(&self, step: Box<dyn Fn() + Send + Sync>) { self.on_shutdown.lock().unwrap().push(step); }

    /// Records the front door's port, once.
    pub fn set_public_port(&self, port: u16) { let _ = self.public_port.set(port); }
    /// The front door's port, once it listens.
    pub fn public_port(&self) -> Option<u16> { self.public_port.get().copied().filter(|p| *p != 0) }
    /// The push guard as described (families/process.rs under core=rust).
    pub fn set_push_guard(&self, guard: crate::pushguard::Guard) { *self.push_guard.lock().unwrap() = Some(guard); }
    /// The guard's folder, when it is described: the turn spec's environment points git there.
    pub fn push_guard_dir(&self) -> Option<PathBuf> { self.push_guard.lock().unwrap().as_ref().map(|g| g.dir.clone()) }
    /// ensurePushGuard: puts back a guard file an agent changed (and logs it); Err when the guard
    /// was never described or cannot be checked. Called before every turn starts.
    pub fn ensure_push_guard(&self) -> std::io::Result<Vec<String>> {
        match self.push_guard.lock().unwrap().as_ref() {
            Some(guard) => guard.ensure(),
            None => Err(std::io::Error::other("PodCode's push guard is not set up yet.")),
        }
    }

    /// Count live prompts and persisted mail even when runners have not started yet.
    /// A restart can safely leave held mail on disk.
    pub(super) fn queue_counts(&self, store: &Store) -> (usize, usize) {
        let services = self.presentation.comms();
        let turns = services.as_ref().map(|(c, _)| c.turns());
        let prompts = turns.map_or(0, |t| store.agents().filter_map(|a| a["id"].as_str()).map(|id| t.queued_user_tasks(id)).sum::<usize>());
        let mail = store.messages().iter().filter(|m| m["status"] == "queued" && m["toAgentId"].as_str().is_some_and(|id| store.has_agent(id))).count();
        let issues = services.and_then(|(_, i)| i.issues());
        let held = super::comms::held_mail(store, issues.as_deref()).map_or(0, |(count, _)| count.min(mail));
        (prompts + mail - held, held)
    }

    pub(super) fn health_snapshot(&self, store: &Store) -> Value {
        let agents: Vec<Value> = store.agents().cloned().collect();
        let asking = self.presentation.comms().map_or(0, |(comms, _)| {
            let turns = comms.turns();
            agents.iter().filter(|a| a["status"] == "waiting" && a["id"].as_str().is_some_and(|id| turns.only_asking(id))).count()
        });
        let (queued, held) = self.queue_counts(store);
        let window = self.window.load(std::sync::atomic::Ordering::Relaxed);
        let renderer = crate::desktop::renderer_error().unwrap_or(Value::Null);
        podcode_core::core_routes::boot::health(&agents, asking, queued, held, window, renderer)
    }

    async fn health(&self) -> Response<Body> {
        let body = self.health_snapshot(&*self.store.lock().await);
        full(StatusCode::OK, "application/json; charset=utf-8", body.to_string())
    }

    /// Answers a request in the core's lanes; Err hands it back for the front door's usual path
    /// (a switched-on family's, or TypeScript's). `families`: the ones rust.json switches on.
    // Err hands the request back unread, as a family's Reply does (family.rs).
    #[allow(clippy::result_large_err)]
    pub async fn handle(self: &Arc<Self>, req: Request<Incoming>, ctx: &Context, families: &[Arc<dyn Family>]) -> Result<Response<Body>, Request<Incoming>> {
        // ACH-456: public pages obey localOnly, but never need the API user key.
        if crate::family::files::static_path(req.uri().path()) && !proxy::is_upgrade(&req) {
            if let Some(refused) = super::router::refuse(&req, ctx, true) { return Ok(refused); }
            let response = podcode_core::statics_core::serve(ctx.assets.as_ref(), req.uri(), req.method(), req.headers()).await;
            return Ok(response.map(|body| body.map_err(|e| -> BoxError { e.into() }).boxed_unsync()));
        }
        let mut response = match super::router::lane(&req) {
            Lane::Hub => self.socket(req, ctx, ctx.assets.as_ref().map(|a| a.dist.clone())).await,
            Lane::Bridge => super::browser_bridge::upgrade(self, req, ctx).await,
            Lane::PageSocket => self.page_socket(req, ctx, families).await,
            Lane::Core => self.core_route(req, ctx, families).await,
            Lane::Typescript => return Err(req),
        };
        response.headers_mut().insert(MARKER.0, HeaderValue::from_static(MARKER.1));
        Ok(response)
    }

    /// A request in the core's lane. A switched-on family that owns it answers first, behind the
    /// front door's gate (the user's key, or a caller the family proves itself), except on the
    /// core-only paths (router::CORE_ONLY); what it hands back, or anything no switched-on family
    /// owns, goes to the core router. Never to TypeScript.
    async fn core_route(&self, req: Request<Incoming>, ctx: &Context, families: &[Arc<dyn Family>]) -> Response<Body> {
        let mut req = req;
        let user = self.user(&req, ctx).await;
        let family = if super::router::is_core_only(req.uri().path()) { None } else { families.iter().find(|f| f.owns(&req)) };
        if let Some(family) = family {
            let allowed = user || (family.checks_caller(&req) && ctx.caller_gate(&req));
            if allowed {
                // TypeScript's guards come before any route, a family's too (ACH-364).
                if let Some(refused) = super::router::refuse(&req, ctx, allowed) {
                    return refused;
                }
                match family.handle(req, ctx).await {
                    Ok(response) => return response,
                    Err(declined) => req = declined,
                }
            }
        }
        // A project the core removed: what the families keep for it ends (its terminals' shells).
        let removed_project = (req.method() == hyper::Method::DELETE)
            .then(|| req.uri().path().strip_prefix("/api/projects/").map(|id| id.trim_end_matches('/').to_string()))
            .flatten()
            .filter(|id| !id.is_empty() && !id.contains('/'));
        let response = self.router.dispatch_as(req, ctx, user).await;
        if let Some(id) = removed_project.filter(|_| response.status() == StatusCode::NO_CONTENT) {
            for family in families { family.project_removed(&id); }
        }
        response
    }

    /// Whether the request is the user's: the desktop key, or a browser's sign-in session, which the
    /// core holds under core=rust (ACH-454; userAuth.ts allows). The front door has usually put the
    /// key in a live session's place already (Context::take_session); a session is checked here too
    /// for a request that reached the core another way. Either way the window counts as signed in,
    /// as UserKey.allows records it.
    async fn user(&self, req: &Request<Incoming>, ctx: &Context) -> bool {
        let user = ctx.authorized(req) || match req.headers().get("x-podcode-user").and_then(|v| v.to_str().ok()).filter(|t| !t.is_empty() && t.len() <= 256) {
            // Only on this machine's loopback, as the key itself.
            Some(token) if ctx.caller_gate(req) => self.sessions.allows(token),
            _ => false,
        };
        if user { self.window.store(true, std::sync::atomic::Ordering::Relaxed); }
        user
    }

    /// The event stream (ACH-452): the core checks the handshake as server/app.ts's upgrade guard
    /// does, then `ws`'s own checks; on its 101 the core hub serves the socket. A local Host, an
    /// Origin of PodCode's own (or none), then the user's key, a browser session, or a /ws ticket the
    /// core issued; refused, the connection closes with nothing sent, as TypeScript destroys it.
    async fn socket(self: &Arc<Self>, mut req: Request<Incoming>, ctx: &Context, dist: Option<PathBuf>) -> Response<Body> {
        use super::socket_auth::{destroyed, handshake};
        if !self.socket_allowed(&req, ctx, "/ws").await {
            return destroyed();
        }
        let answer = match handshake(req.method(), req.headers()) {
            Ok(answer) => answer,
            Err(refused) => return refused,
        };
        // The client joins before its 101 goes out, as server/app.ts adds it in the same tick: a
        // window whose socket is open gets every event after (ACH-489). Joined after the upgrade, a
        // first window waited out the engines' probes while the events went to no one. Its first
        // frames, as server/app.ts sends them on connect (ACH-345), wait in its channel.
        let (id, rx) = self.join_events(dist).await;
        let client_side = hyper::upgrade::on(&mut req);
        let core = self.clone();
        tokio::spawn(async move {
            match client_side.await {
                Ok(client) => core.hub.clone().serve_joined(TokioIo::new(client), id, rx).await,
                Err(_) => core.hub.leave(&id),
            }
        });
        answer
    }

    /// app.ts's upgrade guard after the path (ACH-452, ACH-455): a local Host; an Origin of `http://<Host>`
    /// or PodCode's own (or none); then the user's key or a browser session, or else a ticket the
    /// core issued for this path from this Origin. The key first: a ticket is used up only when it
    /// is what lets the window in. Either way the window counts as signed in (UserKey's `used`).
    async fn socket_allowed(&self, req: &Request<Incoming>, ctx: &Context, path: &str) -> bool {
        let host = req.headers().get(hyper::header::HOST).and_then(|h| h.to_str().ok()).unwrap_or("");
        let origin = match req.headers().get(hyper::header::ORIGIN).map(|o| o.to_str()) {
            None => None,
            Some(Ok(origin)) => Some(origin),
            Some(Err(_)) => return false,
        };
        if !crate::family::is_local_host(host) || !super::router::local_origin(origin, host, ctx.upstream, ctx.dev_web) {
            return false;
        }
        if self.user(req, ctx).await {
            return true;
        }
        let redeemed = self.tickets.redeem(&super::socket_auth::offered_ticket(req.headers()), path, origin);
        if redeemed { self.window.store(true, std::sync::atomic::Ordering::Relaxed); }
        redeemed
    }

    /// A page's terminal socket, or a paired machine's browser tab (ACH-455): the path as app.ts reads
    /// it (else the connection closes), its guard (socket_allowed), then which family serves it,
    /// before the core answers the handshake: the terminals family this Mac's terminals, the
    /// machines family a paired machine's terminal or tab. A terminal nobody serves opens and closes
    /// with 4404, as TypeScript's terminals.attach; a tab nobody serves is refused, as app.ts refuses
    /// one with no machines.
    async fn page_socket(self: &Arc<Self>, mut req: Request<Incoming>, ctx: &Context, families: &[Arc<dyn Family>]) -> Response<Body> {
        use super::socket_auth::{destroyed, handshake, page_socket, PageSocket};
        let path = req.uri().path().to_string();
        let Some(kind) = page_socket(&path) else { return destroyed() };
        if !self.socket_allowed(&req, ctx, &path).await {
            return destroyed();
        }
        let family = families.iter().find(|f| f.takes_page_socket(&req)).cloned();
        if family.is_none() && matches!(kind, PageSocket::Browser(_)) {
            return destroyed();
        }
        let answer = match handshake(req.method(), req.headers()) {
            Ok(answer) => answer,
            Err(refused) => return refused,
        };
        let upgrading = hyper::upgrade::on(&mut req);
        tokio::spawn(async move {
            let Ok(io) = upgrading.await else { return };
            match family {
                Some(family) => family.serve_page_socket(path, io).await,
                None => super::socket_auth::no_such_terminal(io).await,
            }
        });
        answer
    }
}

#[cfg(test)]
#[path = "runtime_tests.rs"]
mod tests;
