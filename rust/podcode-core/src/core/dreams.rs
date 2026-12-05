//! The dreams service (ACH-347, R11-8): R11e's library (`podcode_core::dreams`, ACH-274) live in the
//! core under `"core": "rust"`. It serves an agent's memory, the user profile, the soul proposal, the
//! dreams list, undo and stats, walkthroughs, attachments and what an agent produced, as
//! server/app.ts and AgentManager do. Home files are written by the library, byte for byte as
//! TypeScript writes them. Changes reach the windows through the core hub as the same events.
//!
//! Not here: running a dream (POST /api/agents/:id/dream, and the scheduled dreams after a turn),
//! which needs the model host and the turn loop, and the agents' tools through /api/comms. Both are
//! ACH-361.

use super::router::{not_ported, CoreRequest, CoreRouter, Params};
use super::runtime::{Runtime, Service};
use crate::proxy::{full, Body};
use http_body_util::{BodyExt, Limited};
use hyper::{header::CONTENT_TYPE, Method, Response, StatusCode};
use podcode_core::core_routes::events::{Audience, ServerEvent};
use podcode_core::dreams::{
    self,
    dream::{Model, ModelRequest, ModelResult},
    dreamer::{Dreamer, Host, Snapshot},
    homes::{AgentHomes, Entry},
    profile::{Meta, ProfileStore},
    Agent, Error,
};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    future::Future,
    path::PathBuf,
    pin::Pin,
    sync::{Arc, Mutex, OnceLock, Weak},
    time::{SystemTime, UNIX_EPOCH},
};

type Reply = Result<Response<Body>, Error>;

const JSON_TYPE: &str = "application/json; charset=utf-8";
/// express.json's limit in server/app.ts.
const JSON_LIMIT: usize = 2 * 1024 * 1024;

/// Date.now and randomUUID.
struct SystemClock;

impl dreams::Runtime for SystemClock {
    fn now(&self) -> i64 {
        SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
    }

    fn uuid(&self) -> String {
        let mut b = [0u8; 16];
        getrandom::fill(&mut b).expect("the system's random source");
        b[6] = (b[6] & 0x0f) | 0x40;
        b[8] = (b[8] & 0x3f) | 0x80;
        let h: String = b.iter().map(|x| format!("{x:02x}")).collect();
        format!("{}-{}-{}-{}-{}", &h[0..8], &h[8..12], &h[12..16], &h[16..20], &h[20..32])
    }
}

/// No dream runs here yet (ACH-361): a model that refuses.
struct NoModel;

impl Model for NoModel {
    fn run<'a>(&'a self, _request: ModelRequest<'a>) -> Pin<Box<dyn Future<Output = dreams::Result<ModelResult>> + Send + 'a>> {
        Box::pin(async { Err(Error::new(503, "Dreaming is not running in the Rust core yet.")) })
    }
}

/// A change to core state a library call asked for. The library's host hooks are synchronous and the
/// core Store sits behind an async lock, so the route applies these once the call returns.
enum Effect {
    /// soulChanged: the agent's instructions are its new soul.
    Soul { agent_id: String, soul: String },
}

/// What the dreamer asks of the core: the homes, the profile, events. Dreams themselves are ACH-361.
struct DreamHost {
    homes: AgentHomes,
    profile: ProfileStore,
    model: NoModel,
    core: Weak<Runtime>,
    data_dir: PathBuf,
    effects: Mutex<Vec<Effect>>,
}

impl DreamHost {
    fn broadcast_value(&self, event: Value) {
        let Some(core) = self.core.upgrade() else { return };
        match ServerEvent::parse(event) {
            Ok(event) => core.hub.broadcast(&event, None, Audience::All),
            Err(err) => eprintln!("[dreams] an event the hub does not know: {err}"),
        }
    }
}

impl Host for DreamHost {
    fn homes(&self) -> &AgentHomes {
        &self.homes
    }

    fn model(&self) -> &dyn Model {
        &self.model
    }

    /// Only a dream asks for the live agent (ACH-361).
    fn agent(&self, _id: &str) -> Option<Snapshot> {
        None
    }

    /// The agent's transcript, as TypeScript's Store reads it: a later line with the same id wins and
    /// a torn last line is skipped.
    fn entries(&self, id: &str) -> Vec<Value> {
        read_transcript(&self.data_dir.join("transcripts").join(format!("{id}.jsonl")))
    }

    fn busy(&self, _id: &str) -> bool {
        false
    }

    fn broadcast(&self, event: Value) {
        self.broadcast_value(event);
    }

    /// manager.addEntry: a system line in the agent's transcript, and the entry event.
    fn note(&self, id: &str, text: &str) {
        let clock = SystemClock;
        let entry = json!({ "id": dreams::Runtime::uuid(&clock), "kind": "system", "text": text, "agentId": id, "ts": dreams::Runtime::now(&clock) });
        let file = self.data_dir.join("transcripts").join(format!("{id}.jsonl"));
        if let Err(err) = append_line(&file, &entry) {
            eprintln!("[dreams] cannot write {}: {err}", file.display());
            return;
        }
        self.broadcast_value(json!({ "type": "entry", "entry": entry }));
    }

    fn memory_changed(&self, agent: &Agent, entries: Vec<Entry>) {
        self.broadcast_value(json!({ "type": "memory", "agentId": agent.id, "entries": entries }));
    }

    fn soul_changed(&self, agent: &Agent, soul: String) {
        self.effects.lock().unwrap().push(Effect::Soul { agent_id: agent.id.clone(), soul });
    }

    fn profile(&self) -> Option<&ProfileStore> {
        Some(&self.profile)
    }

    fn profile_changed(&self) {
        self.broadcast_value(json!({ "type": "profile", "profile": self.profile.view() }));
    }
}

fn read_transcript(file: &std::path::Path) -> Vec<Value> {
    let Ok(text) = std::fs::read_to_string(file) else { return vec![] };
    let mut order: Vec<String> = vec![];
    let mut by_id: HashMap<String, Value> = HashMap::new();
    for line in text.split('\n').filter(|l| !l.trim().is_empty()) {
        let Ok(entry) = serde_json::from_str::<Value>(line) else { continue };
        let id = entry.get("id").and_then(Value::as_str).unwrap_or_default().to_string();
        if !by_id.contains_key(&id) {
            order.push(id.clone());
        }
        by_id.insert(id, entry);
    }
    order.into_iter().filter_map(|id| by_id.remove(&id)).collect()
}

fn append_line(file: &std::path::Path, value: &Value) -> std::io::Result<()> {
    use std::io::Write;
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let mut f = std::fs::OpenOptions::new().create(true).append(true).open(file)?;
    f.write_all(format!("{value}\n").as_bytes())
}

/// The service's state, made once the core is up.
pub struct Inner {
    host: Arc<DreamHost>,
    dreamer: Dreamer<DreamHost>,
    /// What each agent's memory was when last read or published (manager.memoryVersions).
    memory_versions: Mutex<HashMap<String, String>>,
}

impl Inner {
    fn new(core: &Arc<Runtime>) -> Self {
        let clock: Arc<dyn dreams::Runtime> = Arc::new(SystemClock);
        let host = Arc::new(DreamHost {
            homes: AgentHomes::new(core.data_dir.join("agents"), clock.clone()),
            profile: ProfileStore::new(core.data_dir.clone(), clock),
            model: NoModel,
            core: Arc::downgrade(core),
            data_dir: core.data_dir.clone(),
            effects: Mutex::new(Vec::new()),
        });
        Inner { dreamer: Dreamer::new(host.clone()), host, memory_versions: Mutex::new(HashMap::new()) }
    }

    /// manager.agent: the agent in the core Store, or 404.
    async fn agent(&self, id: &str) -> Result<Agent, Error> {
        let core = self.host.core.upgrade().ok_or_else(|| Error::new(503, "The core is stopping."))?;
        let value = core.store.lock().await.agent(id).cloned().ok_or_else(|| Error::new(404, "No agent with that id."))?;
        Ok(serde_json::from_value(value)?)
    }

    async fn agents(&self) -> Result<Vec<Agent>, Error> {
        let core = self.host.core.upgrade().ok_or_else(|| Error::new(503, "The core is stopping."))?;
        let values: Vec<Value> = core.store.lock().await.agents().cloned().collect();
        values.into_iter().map(|v| serde_json::from_value(v).map_err(Error::from)).collect()
    }

    /// Applies what the last library call asked of the core Store (see [`Effect`]).
    async fn apply_effects(&self) {
        let effects = std::mem::take(&mut *self.host.effects.lock().unwrap());
        let Some(core) = self.host.core.upgrade() else { return };
        for effect in effects {
            match effect {
                // soulChanged: `agent.instructions = soul; emitAgent(agent)`.
                Effect::Soul { agent_id, soul } => {
                    let mut store = core.store.lock().await;
                    let Some(agent) = store.agent_mut(&agent_id) else { continue };
                    agent["instructions"] = Value::String(soul);
                    let agent = agent.clone();
                    store.save();
                    drop(store);
                    self.host.broadcast_value(json!({ "type": "agent", "agent": agent }));
                }
            }
        }
    }

    /// manager.dreams: the list, newest first, its stats and the waiting soul proposal.
    fn dreams(&self, agent: &Agent) -> Result<Value, Error> {
        Ok(json!({ "dreams": self.dreamer.list(agent)?, "stats": self.dreamer.stats(agent)?, "proposal": self.dreamer.proposal(agent)? }))
    }

    /// manager.dreamStats: each agent's, then every agent's sessions with dreaming on and off.
    async fn dream_stats(&self) -> Result<Value, Error> {
        let agents = self.agents().await?;
        let mut each = serde_json::Map::new();
        for agent in &agents {
            each.insert(agent.id.clone(), self.dreamer.stats(agent)?);
        }
        Ok(json!({ "agents": each, "dreamingOn": self.dreamer.group_stats(&agents, true)?, "dreamingOff": self.dreamer.group_stats(&agents, false)? }))
    }

    /// manager.readMemory: an edit made outside the app since the last read is told as an event.
    pub fn read_memory(&self, agent: &Agent) -> Result<Vec<Entry>, Error> {
        let entries = self.host.homes.memory(agent)?;
        let version = serde_json::to_string(&entries)?;
        let known = self.memory_versions.lock().unwrap().insert(agent.id.clone(), version.clone());
        if known.is_some_and(|k| k != version) {
            self.host.memory_changed(agent, entries.clone());
        }
        Ok(entries)
    }

    /// manager.publishMemory.
    fn publish_memory(&self, agent: &Agent, entries: &[Entry]) -> Result<(), Error> {
        self.memory_versions.lock().unwrap().insert(agent.id.clone(), serde_json::to_string(entries)?);
        self.host.memory_changed(agent, entries.to_vec());
        Ok(())
    }

    /// manager.updateMemory: an edit of an entry a dream wrote counts against that dream.
    pub fn update_memory(&self, agent: &Agent, entry_id: &str, patch: &Value) -> Result<Entry, Error> {
        let old = self.host.homes.memory(agent)?.into_iter().find(|e| e.id == entry_id);
        let change = self.host.homes.update(agent, entry_id, patch.get("text").unwrap_or(&Value::Null), patch.get("why"), None)?;
        if let Some(old) = old.filter(|o| o.text != change.entry.text || o.why != change.entry.why) {
            self.dreamer.note_revert(agent, &old, "edited")?;
        }
        self.publish_memory(agent, &change.entries)?;
        Ok(change.entry)
    }

    /// manager.forgetMemory.
    pub fn forget_memory(&self, agent: &Agent, entry_id: &str) -> Result<Entry, Error> {
        let change = self.host.homes.forget(agent, entry_id)?;
        self.dreamer.note_revert(agent, &change.entry, "deleted")?;
        self.publish_memory(agent, &change.entries)?;
        Ok(change.entry)
    }

    /// manager.publishProfile. The SuperWatcher's note of new proposals comes with its own slice.
    fn publish_profile(&self) -> Value {
        let view = self.host.profile.view();
        self.host.broadcast_value(json!({ "type": "profile", "profile": view }));
        view
    }

    /// manager.decideProfile: accepting a promotion also removes the memory entries it replaces, from
    /// each agent that still has them as they were.
    async fn decide_profile(&self, proposal_id: &str, action: &Value) -> Result<Value, Error> {
        let accept = match action.as_str() {
            Some("accept") => true,
            Some("reject") => false,
            _ => return Err(Error::new(400, "Accept or reject the proposal.")),
        };
        let decided = self.host.profile.decide(proposal_id, accept)?;
        if accept {
            for source in decided["proposal"]["sources"].as_array().into_iter().flatten() {
                let Some(agent_id) = source["agentId"].as_str() else { continue };
                let Ok(agent) = self.agent(agent_id).await else { continue };
                let memory = self.host.homes.memory(&agent)?;
                let Some(entry) = memory.iter().find(|e| Some(e.id.as_str()) == source["entryId"].as_str()) else { continue };
                if Some(entry.text.as_str()) != source["text"].as_str() {
                    continue;
                }
                let change = self.host.homes.forget(&agent, &entry.id)?;
                self.publish_memory(&agent, &change.entries)?;
            }
        }
        Ok(self.publish_profile())
    }
}

/// The service; the runtime builds it from [`super::runtime::services`].
#[derive(Default)]
pub struct DreamsService {
    inner: Arc<OnceLock<Arc<Inner>>>,
}

impl DreamsService {
    /// The state once started, for the comms slice's tools (ACH-361).
    pub fn inner(&self) -> Option<Arc<Inner>> {
        self.inner.get().cloned()
    }
}

fn json_reply(status: StatusCode, value: &Value) -> Response<Body> {
    full(status, JSON_TYPE, value.to_string())
}

fn ok(value: Value) -> Reply {
    Ok(json_reply(StatusCode::OK, &value))
}

fn no_content() -> Reply {
    let empty = http_body_util::Empty::new().map_err(|never| match never {}).boxed_unsync();
    Ok(Response::builder().status(StatusCode::NO_CONTENT).body(empty).expect("a 204"))
}

/// server/app.ts's error handler: an HttpError's status and `{ error }`.
fn error_reply(error: Error) -> Response<Body> {
    let status = StatusCode::from_u16(error.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    if status.is_server_error() {
        eprintln!("[server] {}", error.message);
    }
    let message = if error.message.is_empty() { "Server error.".to_string() } else { error.message };
    json_reply(status, &json!({ "error": message }))
}

/// express.json: a JSON body (an object or array) when the request says it is JSON; otherwise
/// nothing, which the routes read as `{}`.
async fn json_body(req: CoreRequest) -> Result<(Value, Params), Error> {
    let params = req.params;
    let is_json = req.req.headers().get(CONTENT_TYPE).and_then(|v| v.to_str().ok()).is_some_and(|t| {
        let t = t.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
        t == "application/json"
    });
    let bytes = Limited::new(req.req.into_body(), JSON_LIMIT).collect().await.map_err(|_| Error::new(413, "That upload is too large."))?.to_bytes();
    if !is_json || bytes.is_empty() {
        return Ok((json!({}), params));
    }
    match serde_json::from_slice::<Value>(&bytes) {
        Ok(v @ (Value::Object(_) | Value::Array(_))) => Ok((v, params)),
        Ok(_) => Err(Error::new(400, "The body must be a JSON object.")),
        Err(e) => Err(Error::new(400, e.to_string())),
    }
}

fn param<'a>(params: &'a Params, name: &str) -> &'a str {
    params.get(name).map(String::as_str).unwrap_or("")
}

type Route = fn(Arc<Inner>, CoreRequest) -> Pin<Box<dyn Future<Output = Reply> + Send>>;

fn add(router: &mut CoreRouter, cell: &Arc<OnceLock<Arc<Inner>>>, method: Method, pattern: &str, route: Route) -> Result<(), String> {
    let cell = cell.clone();
    router.register(method, pattern, Arc::new(move |req: CoreRequest| {
        let inner = cell.get().cloned();
        Box::pin(async move {
            let Some(inner) = inner else { return not_ported() };
            route(inner, req).await.unwrap_or_else(error_reply)
        })
    }))
}

impl Service for DreamsService {
    fn name(&self) -> &'static str {
        "dreams"
    }

    fn routes(&self, router: &mut CoreRouter) -> Result<(), String> {
        let c = &self.inner;
        // What the agent remembered (home/memory.md).
        add(router, c, Method::GET, "/api/agents/:id/memory", |inner, req| Box::pin(async move {
            let agent = inner.agent(param(&req.params, "id")).await?;
            ok(serde_json::to_value(inner.read_memory(&agent)?)?)
        }))?;
        add(router, c, Method::PATCH, "/api/agents/:id/memory/:entryId", |inner, req| Box::pin(async move {
            let (body, p) = json_body(req).await?;
            let agent = inner.agent(param(&p, "id")).await?;
            ok(serde_json::to_value(inner.update_memory(&agent, param(&p, "entryId"), &body)?)?)
        }))?;
        add(router, c, Method::DELETE, "/api/agents/:id/memory/:entryId", |inner, req| Box::pin(async move {
            let agent = inner.agent(param(&req.params, "id")).await?;
            inner.forget_memory(&agent, param(&req.params, "entryId"))?;
            no_content()
        }))?;
        // The user profile (dataDir/user.md): entries and the proposals waiting for approval.
        // Dreaming: the agent's dreams and stats, undo, the soul proposal, every agent's stats.
        add(router, c, Method::GET, "/api/agents/:id/dreams", |inner, req| Box::pin(async move {
            let agent = inner.agent(param(&req.params, "id")).await?;
            ok(inner.dreams(&agent)?)
        }))?;
        add(router, c, Method::POST, "/api/agents/:id/dreams/:dreamId/undo", |inner, req| Box::pin(async move {
            let agent = inner.agent(param(&req.params, "id")).await?;
            let undone = inner.dreamer.undo(&agent, param(&req.params, "dreamId"));
            inner.apply_effects().await;
            ok(undone?)
        }))?;
        add(router, c, Method::POST, "/api/agents/:id/soul-proposal", |inner, req| Box::pin(async move {
            let (body, p) = json_body(req).await?;
            let accept = match body.get("action").and_then(Value::as_str) {
                Some("accept") => true,
                Some("reject") => false,
                _ => return Err(Error::new(400, "Accept or reject the proposal.")),
            };
            let agent = inner.agent(param(&p, "id")).await?;
            let decided = inner.dreamer.decide(&agent, accept);
            inner.apply_effects().await;
            decided?;
            ok(json!({ "ok": true }))
        }))?;
        add(router, c, Method::GET, "/api/dream-stats", |inner, _req| Box::pin(async move { ok(inner.dream_stats().await?) }))?;
        add(router, c, Method::GET, "/api/profile", |inner, _req| Box::pin(async move { ok(inner.host.profile.view()) }))?;
        add(router, c, Method::POST, "/api/profile", |inner, req| Box::pin(async move {
            let (body, _) = json_body(req).await?;
            let change = inner.host.profile.add(body.get("text").unwrap_or(&Value::Null), body.get("why").unwrap_or(&Value::Null), Meta::default())?;
            if !change.added {
                return Err(Error::new(409, "The profile already says that."));
            }
            ok(inner.publish_profile())
        }))?;
        add(router, c, Method::PATCH, "/api/profile/:entryId", |inner, req| Box::pin(async move {
            let (body, p) = json_body(req).await?;
            inner.host.profile.update(param(&p, "entryId"), body.get("text").unwrap_or(&Value::Null), body.get("why"))?;
            ok(inner.publish_profile())
        }))?;
        add(router, c, Method::DELETE, "/api/profile/:entryId", |inner, req| Box::pin(async move {
            inner.host.profile.forget(param(&req.params, "entryId"))?;
            ok(inner.publish_profile())
        }))?;
        add(router, c, Method::POST, "/api/profile/proposals/:proposalId", |inner, req| Box::pin(async move {
            let (body, p) = json_body(req).await?;
            ok(inner.decide_profile(param(&p, "proposalId"), body.get("action").unwrap_or(&Value::Null)).await?)
        }))?;
        Ok(())
    }

    fn start(&self, core: Arc<Runtime>) {
        let _ = self.inner.set(Arc::new(Inner::new(&core)));
    }
}

#[cfg(test)]
#[path = "dreams_tests.rs"]
mod tests;
