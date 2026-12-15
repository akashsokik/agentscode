//! ACH-396: the engine usage tracker under core=rust, a port of server/usage.ts UsageTracker, and
//! its routes as server/app.ts has them: GET /api/usage/:engine (the last read, or a new one when it
//! is stale) and POST /api/usage/:engine/refresh (a new read). The reads themselves are
//! usage_read.rs's (ACH-304), the same ones GET /api/usage/:engine/read answers for TypeScript.
//!
//! Like TypeScript's, the tracker reads nothing until asked, keeps a read for 15 minutes (5 once a
//! window it reported has reset), runs one read per engine at a time (a second caller waits for the
//! one in flight, forced or not), keeps the last windows when a read fails, and clears them when the
//! engine is signed out. `note_limit` (a limit a turn ran into, ACH-169) and `cached` (what
//! list_agents and the claim prompt show, ACH-203) are here for the slices that call them.
//!
//! Under core=ts none of this runs: TypeScript's tracker answers, asking Rust's read route.

use super::router::{not_ported, CoreRequest, CoreRouter, Handler};
use super::runtime::{Runtime, Service};
use crate::proxy::{full, Body};
use crate::state::jsjson;
use crate::usage::{Read, UsageError, UsageWindow};
use futures_util::future::{BoxFuture, FutureExt, Shared};
use hyper::{Method, Response, StatusCode};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock, Weak};

/// How long a read stands: 15 minutes, or 5 once a window it reported has reset (server/usage.ts).
const FRESH_MS: i64 = 15 * 60_000;
const FRESH_AFTER_RESET_MS: i64 = 5 * 60_000;
/// The engines with a reader (UsageTracker's fetchers).
pub const READERS: [&str; 3] = ["claude", "codex", "antigravity"];

/// One engine's read: its windows, or the error to show.
pub type Reader = Arc<dyn Fn(&str) -> BoxFuture<'static, Read> + Send + Sync>;
/// Milliseconds since the epoch, as Date.now().
pub type Clock = Arc<dyn Fn() -> i64 + Send + Sync>;

#[derive(Default)]
struct Slot {
    windows: Option<Vec<UsageWindow>>,
    updated_at: Option<i64>,
    error: Option<String>,
    unavailable: bool,
    attempted_at: Option<i64>,
    pending: Option<Shared<BoxFuture<'static, ()>>>,
}

impl Slot {
    /// `{windows, updatedAt?, error?, unavailable?}`, in TypeScript's key order.
    fn view(&self) -> Value {
        let mut out = Map::new();
        let windows: Vec<Value> = self.windows.iter().flatten().map(window).collect();
        out.insert("windows".into(), Value::Array(windows));
        if let Some(at) = self.updated_at { out.insert("updatedAt".into(), json!(at)); }
        if let Some(error) = &self.error { out.insert("error".into(), json!(error)); }
        if self.unavailable { out.insert("unavailable".into(), json!(true)); }
        Value::Object(out)
    }
}

fn window(w: &UsageWindow) -> Value {
    serde_json::to_value(w).unwrap_or(Value::Null)
}

/// Reads each engine's usage when asked and keeps it for a while, one read in flight per engine.
pub struct UsageTracker {
    slots: Mutex<HashMap<String, Slot>>,
    reader: Reader,
    clock: Clock,
}

impl UsageTracker {
    pub fn new(reader: Reader, clock: Clock) -> Arc<Self> {
        Arc::new(UsageTracker { slots: Mutex::new(HashMap::new()), reader, clock })
    }

    /// Reading as this run does (usage_read.rs: a contract run's stand-ins, or the real tools), on the
    /// wall clock.
    pub fn reading_here() -> Arc<Self> {
        let reader: Reader = Arc::new(|engine: &str| {
            let engine = engine.to_string();
            async move {
                let options = crate::usage_read::ReadOptions::this_run();
                crate::usage_read::read(&engine, &options).await.unwrap_or_else(|| Err(UsageError::new("Could not read usage.", false)))
            }
            .boxed()
        });
        let clock: Clock = Arc::new(|| std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0));
        Self::new(reader, clock)
    }

    pub(super) fn now(&self) -> i64 { (self.clock)() }

    /// Whether usage can be shown for the engine: installed (the core's engine detection) and with a reader.
    pub fn has(&self, engine: &str, engines: &Value) -> bool {
        READERS.contains(&engine) && crate::state::js::truthy(engines.get(engine).and_then(|info| info.get("available")))
    }

    /// The engine's usage, read again first when stale or when `force` asks.
    pub async fn usage(self: &Arc<Self>, engine: &str, force: bool) -> Value {
        if let Some(read) = self.refresh(engine, force) {
            read.await;
        }
        self.slots.lock().unwrap().entry(engine.to_string()).or_default().view()
    }

    /// What was last read for the engine, without reading; None before any read.
    pub fn cached(&self, engine: &str) -> Option<Value> {
        let slots = self.slots.lock().unwrap();
        let slot = slots.get(engine)?;
        (slot.windows.is_some() || slot.error.is_some() || slot.unavailable).then(|| slot.view())
    }

    /// A limit a turn ran into (ACH-169): shown at once, in place of the window of the same length and
    /// model; the engine's own next read replaces it.
    pub fn note_limit(&self, engine: &str, limit: UsageWindow, now: i64) {
        let mut slots = self.slots.lock().unwrap();
        let slot = slots.entry(engine.to_string()).or_default();
        let mut windows: Vec<UsageWindow> = slot.windows.take().unwrap_or_default().into_iter().filter(|w| w.minutes != limit.minutes || w.model != limit.model).collect();
        windows.push(limit);
        windows.sort_by_key(|w| w.minutes);
        slot.windows = Some(windows);
        slot.updated_at = Some(now);
        slot.error = None;
        slot.unavailable = false;
    }

    /// The read to wait for: the one in flight, or a new one when the last is stale or `force` asks;
    /// None when nothing is to be read.
    fn refresh(self: &Arc<Self>, engine: &str, force: bool) -> Option<Shared<BoxFuture<'static, ()>>> {
        let mut slots = self.slots.lock().unwrap();
        let slot = slots.entry(engine.to_string()).or_default();
        if let Some(pending) = &slot.pending {
            return Some(pending.clone());
        }
        if !READERS.contains(&engine) {
            return None;
        }
        let now = (self.clock)();
        let reset_passed = slot.windows.iter().flatten().any(|w| w.resets_at.is_some_and(|reset| slot.updated_at.is_some_and(|at| reset > at) && reset <= now));
        let fresh = if reset_passed { FRESH_AFTER_RESET_MS } else { FRESH_MS };
        if !force && slot.attempted_at.is_some_and(|at| now - at < fresh) {
            return None;
        }
        slot.attempted_at = Some(now);
        // Its own task: the read finishes and is kept even when the request that asked for it goes.
        let read = (self.reader)(engine);
        let tracker = self.clone();
        let name = engine.to_string();
        let task = tokio::spawn(async move {
            let result = read.await;
            tracker.settle(&name, result);
        });
        let pending = async move {
            let _ = task.await;
        }
        .boxed()
        .shared();
        slot.pending = Some(pending.clone());
        Some(pending)
    }

    fn settle(&self, engine: &str, read: Read) {
        let now = (self.clock)();
        let mut slots = self.slots.lock().unwrap();
        let slot = slots.entry(engine.to_string()).or_default();
        match read {
            Ok(windows) => {
                slot.windows = Some(windows);
                slot.updated_at = Some(now);
                slot.error = None;
                slot.unavailable = false;
            }
            Err(failure) => {
                slot.error = Some(failure.message);
                slot.unavailable = failure.unavailable;
                // Signed out clears what was there; a failed read keeps the last one.
                if failure.unavailable {
                    slot.windows = None;
                    slot.updated_at = None;
                }
            }
        }
        slot.pending = None;
    }
}

/// The tracker's routes in the core.
pub struct UsageService {
    comms: Option<Arc<super::comms::CommsService>>,
    tracker: Arc<UsageTracker>,
    core: Arc<OnceLock<Weak<Runtime>>>,
    /// The engines, when a test gives them; otherwise the core's detection (the snapshot's `engines`).
    engines: Option<Value>,
}

impl Default for UsageService {
    fn default() -> Self {
        UsageService { comms: None, tracker: UsageTracker::reading_here(), core: Arc::new(OnceLock::new()), engines: None }
    }
}

impl UsageService {
    pub fn with_comms(mut self, comms: Arc<super::comms::CommsService>) -> Self {
        self.comms = Some(comms);
        self
    }

    /// With its own tracker and engines (tests).
    pub fn with(tracker: Arc<UsageTracker>, engines: Value) -> Self {
        UsageService { comms: None, tracker, core: Arc::new(OnceLock::new()), engines: Some(engines) }
    }

    /// The tracker, for the slices that note limits or show what was read.
    pub fn tracker(&self) -> Arc<UsageTracker> {
        self.tracker.clone()
    }
}

impl Service for UsageService {
    fn name(&self) -> &'static str {
        "usage tracker"
    }

    fn routes(&self, router: &mut CoreRouter) -> Result<(), String> {
        for (method, path, force) in [(Method::GET, "/api/usage/:engine", false), (Method::POST, "/api/usage/:engine/refresh", true)] {
            let (cell, tracker, engines) = (self.core.clone(), self.tracker.clone(), self.engines.clone());
            let handler: Handler = Arc::new(move |request: CoreRequest| {
                let core = cell.get().and_then(Weak::upgrade);
                let (tracker, engines) = (tracker.clone(), engines.clone());
                Box::pin(async move {
                    let Some(core) = core else { return not_ported() };
                    let engine = request.params.get("engine").cloned().unwrap_or_default();
                    let engines = match engines {
                        Some(engines) => engines,
                        None => core.presentation.engines().await,
                    };
                    if !tracker.has(&engine, &engines) {
                        return reply(StatusCode::NOT_FOUND, &json!({ "error": "No usage for that engine." }));
                    }
                    reply(StatusCode::OK, &tracker.usage(&engine, force).await)
                })
            });
            router.register(method, path, handler)?;
        }
        Ok(())
    }

    fn start(&self, core: Arc<Runtime>) {
        let _ = self.core.set(Arc::downgrade(&core));
        if let Some(comms) = self.comms.as_ref().and_then(|service| service.comms()) {
            let _ = comms.usage.set(super::engine_usage::Board::new(self.tracker()));
        }
    }
}

fn reply(status: StatusCode, body: &Value) -> Response<Body> {
    full(status, "application/json; charset=utf-8", jsjson::to_string(body))
}

#[cfg(test)]
#[path = "usage_tracker_tests.rs"]
mod tests;
