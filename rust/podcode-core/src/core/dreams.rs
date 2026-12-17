//! The dreams service (ACH-347, R11-8): R11e's library (`podcode_core::dreams`, ACH-274) live in the
//! core under `"core": "rust"`. It serves an agent's memory, the user profile, the soul proposal, the
//! dreams list, undo and stats, walkthroughs, attachments and what an agent produced, as
//! server/app.ts and AgentManager do. Home files are written by the library, byte for byte as
//! TypeScript writes them. Changes reach the windows through the core hub as the same events.
//!
//! ACH-361: dreams run here too. POST /api/agents/:id/dream dreams now; the turn loop counts each
//! turn in .dream.json and fires the scheduled dreams (session-end, idle) through [`DreamsControl`];
//! the model is the agent's own engine (core/dream_model.rs).

use super::router::{not_ported, CoreRequest, CoreRouter, Params};
use super::runtime::{Runtime, Service};
use crate::proxy::{full, Body};
use http_body_util::{BodyExt, Limited};
use hyper::{header::CONTENT_TYPE, Method, Response, StatusCode};
use podcode_core::core_routes::events::{Audience, ServerEvent};
use podcode_core::dreams::{
    self,
    dream::Model,
    dreamer::{Dreamer, Host, Snapshot},
    archive::Git,
    attachments::Attachments,
    homes::{AgentHomes, Entry},
    produced::{agent_produced, Input as ProducedInput, ProducedCache},
    profile::{Meta, ProfileStore},
    walkthroughs, Agent, Error,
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
/// express.raw's limit for an attachment in server/app.ts.
const UPLOAD_LIMIT: usize = 4 * 1024 * 1024;
/// express.json's limit in server/app.ts.
const JSON_LIMIT: usize = 2 * 1024 * 1024;

/// Date.now and randomUUID (the comms service resolves channel images with it too, ACH-342).
pub(crate) struct SystemClock;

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

/// A change to core state a library call asked for. The library's host hooks are synchronous and the
/// core Store sits behind an async lock, so the route applies these once the call returns.
enum Effect {
    /// soulChanged: the agent's instructions are its new soul.
    Soul { agent_id: String, soul: String },
    /// manager.addEntry: a system line in the agent's transcript, written by the core Store
    /// (Store::append_entry, ACH-342) with the time it was noted, and the entry event.
    Note { agent_id: String, draft: Value, at: i64 },
    /// manager.promote, after a dream that changed memory: it reads every agent, so it waits for the Store.
    Promote,
}

/// What the dreamer asks of the core: the homes, the profile, events, the agents and their model.
struct DreamHost {
    homes: AgentHomes,
    profile: ProfileStore,
    /// The agent's own engine (core/dream_model.rs); a test's stand-in in tests.
    model: Arc<dyn Model>,
    /// The agents as the Store last showed them (the dreamer's host calls are synchronous; the Store
    /// sits behind an async lock the turn loop may hold): refreshed before each dream and turn count.
    records: super::dream_model::Records,
    core: Weak<Runtime>,
    data_dir: PathBuf,
    effects: Mutex<Vec<Effect>>,
    /// user.md's entries as last read or published (manager.profileVersion): a read that finds them
    /// changed was a hand edit, and tells the app.
    profile_version: Mutex<Option<Vec<Entry>>>,
}

impl DreamHost {
    fn profile_view(&self) -> Value {
        let entries = self.profile.entries();
        let view = self.profile.view_with_entries(&entries);
        *self.profile_version.lock().unwrap() = Some(entries);
        view
    }

    /// Report a hand edit only when a prompt sees different entries from the last read or publication.
    fn profile_read(&self, entries: &[Entry]) {
        let mut known = self.profile_version.lock().unwrap();
        if known.as_deref() == Some(entries) {
            return;
        }
        let changed = known.replace(entries.to_vec()).is_some();
        drop(known);
        if changed {
            self.broadcast_value(json!({ "type": "profile", "profile": self.profile.view_with_entries(entries) }));
        }
    }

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
        &*self.model
    }

    /// The agent as the Store last showed it; its generation is its createdAt, so an agent removed and
    /// made again under the same id is another (manager.ts compares the instance).
    fn agent(&self, id: &str) -> Option<Snapshot> {
        let record = self.records.lock().unwrap().get(id).cloned()?;
        let agent: Agent = serde_json::from_value(record.clone()).ok()?;
        Some(Snapshot { agent, dreaming: record["dreaming"] == true, generation: record["createdAt"].as_f64().unwrap_or(0.0) as u64 })
    }

    /// The agent's transcript, as TypeScript's Store reads it: later lines with the same id merge and
    /// a torn last line is skipped.
    fn entries(&self, id: &str) -> Vec<Value> {
        read_transcript(&self.data_dir.join("transcripts").join(format!("{id}.jsonl")))
    }

    fn busy(&self, id: &str) -> bool {
        self.core.upgrade().and_then(|c| c.turns()).is_some_and(|t| t.busy(id))
    }

    fn broadcast(&self, event: Value) {
        self.broadcast_value(event);
    }

    /// manager.addEntry: a system line in the agent's transcript, and the entry event. The core Store
    /// writes transcripts (one writer per file, PLAN.md §4.5), so it goes as an [`Effect`]: every
    /// route whose call may note applies them (undo and the soul proposal today; a dream run, ACH-361).
    fn note(&self, id: &str, text: &str) {
        let clock = SystemClock;
        let draft = json!({ "id": dreams::Runtime::uuid(&clock), "kind": "system", "text": text });
        self.effects.lock().unwrap().push(Effect::Note { agent_id: id.to_string(), draft, at: dreams::Runtime::now(&clock) });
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
        self.broadcast_value(json!({ "type": "profile", "profile": self.profile_view() }));
    }

    /// New memory may now say what another agent's memory says: offer it for the profile.
    fn dreamed(&self, _agent: &Agent, record: &Value) {
        if record["status"] == "applied" && record["ops"].as_array().is_some_and(|ops| ops.iter().any(|op| op["result"] == "applied")) {
            self.effects.lock().unwrap().push(Effect::Promote);
        }
    }
}

fn read_transcript(file: &std::path::Path) -> Vec<Value> {
    crate::transcripts::Transcript::read_recent(file, 5000)
}


/// work.ts readGit for what an agent produced, from the blocking pool: read-only, filters off.
struct ProducedGit(tokio::runtime::Handle);

impl Git for ProducedGit {
    fn run(&self, args: &[String], cwd: &std::path::Path) -> dreams::Result<String> {
        let args: Vec<&str> = args.iter().map(String::as_str).collect();
        match self.0.block_on(crate::work::git::read(&args, cwd)) {
            Ok(result) if result.ok => Ok(result.out),
            Ok(_) => Err(Error::new(500, format!("git {} failed", args.first().unwrap_or(&"")))),
            Err(abort) => Err(Error::new(500, abort.0)),
        }
    }
}

/// The service's state, made once the core is up.
pub struct Inner {
    host: Arc<DreamHost>,
    dreamer: Dreamer<DreamHost>,
    /// Images pasted in an agent's composer (dataDir/attachments) and in a channel's
    /// (dataDir/channel-attachments).
    attachments: Attachments,
    channel_attachments: Attachments,
    produced: Arc<ProducedCache>,
    /// What each agent's memory was when last read or published (manager.memoryVersions).
    memory_versions: Mutex<HashMap<String, String>>,
}

impl Inner {
    fn new(core: &Arc<Runtime>, model: Option<Arc<dyn Model>>) -> Self {
        let clock: Arc<dyn dreams::Runtime> = Arc::new(SystemClock);
        let records: super::dream_model::Records = Arc::default();
        let host = Arc::new(DreamHost {
            homes: AgentHomes::new(core.data_dir.join("agents"), clock.clone()),
            profile: ProfileStore::new(core.data_dir.clone(), clock),
            model: model.unwrap_or_else(|| Arc::new(super::dream_model::EngineModel { core: Arc::downgrade(core), records: records.clone() })),
            records,
            core: Arc::downgrade(core),
            data_dir: core.data_dir.clone(),
            effects: Mutex::new(Vec::new()),
            profile_version: Mutex::new(None),
        });
        let clock: Arc<dyn dreams::Runtime> = Arc::new(SystemClock);
        Inner {
            dreamer: Dreamer::new(host.clone()),
            attachments: Attachments { root: core.data_dir.join("attachments"), runtime: clock.clone() },
            channel_attachments: Attachments { root: core.data_dir.join("channel-attachments"), runtime: clock },
            produced: Arc::new(ProducedCache::default()),
            host,
            memory_versions: Mutex::new(HashMap::new()),
        }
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

    /// The agent's walkthroughs folder (manager.walkthroughDir).
    fn walkthrough_dir(&self, agent: &Agent) -> Result<PathBuf, Error> {
        Ok(self.host.homes.path(&agent.id)?.join("walkthroughs"))
    }

    /// manager.channels.get: the channel in the core Store, or 404.
    async fn channel(&self, id: &str) -> Result<String, Error> {
        let core = self.host.core.upgrade().ok_or_else(|| Error::new(503, "The core is stopping."))?;
        let store = core.store.lock().await;
        let channel = store.channel(id).ok_or_else(|| Error::new(404, "That channel no longer exists."))?;
        Ok(channel.get("id").and_then(Value::as_str).unwrap_or(id).to_string())
    }

    /// manager.produced: what the agent produced lately, from git and its messages and walkthroughs.
    async fn produced(&self, id: &str, fresh: bool) -> Result<Value, Error> {
        let core = self.host.core.upgrade().ok_or_else(|| Error::new(503, "The core is stopping."))?;
        let (agent_value, messages) = {
            let store = core.store.lock().await;
            let agent = store.agent(id).cloned().ok_or_else(|| Error::new(404, "No agent with that id."))?;
            (agent, store.messages().to_vec())
        };
        let agent: Agent = serde_json::from_value(agent_value.clone())?;
        let home = self.host.homes.path(&agent.id)?;
        let walkthroughs = walkthroughs::list(&self.walkthrough_dir(&agent)?);
        let cache = self.produced.clone();
        let git = ProducedGit(tokio::runtime::Handle::current());
        let now = dreams::Runtime::now(&SystemClock);
        tokio::task::spawn_blocking(move || {
            agent_produced(&ProducedInput { agent: &agent_value, home: Some(&home), messages: &messages, walkthroughs: &walkthroughs, git: &git, now, cache: Some(&cache), fresh })
        })
        .await
        .map_err(|e| Error::new(500, e.to_string()))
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
                Effect::Note { agent_id, draft, at } => {
                    let store = core.store.lock().await;
                    if let Err(err) = super::entries::add_entry(&core, &store, &agent_id, draft, at as f64) {
                        eprintln!("[dreams] cannot write {agent_id}'s transcript: {err}");
                    }
                }
                Effect::Promote => self.promote().await,
            }
        }
    }

    /// manager.promote: what two or more agents both remember is offered as a profile proposal
    /// (profile::find_promotions). Plain code, no model call; only agents with dreaming on take part,
    /// as they agreed to learn.
    async fn promote(&self) {
        let Some(core) = self.host.core.upgrade() else { return };
        let dreaming: Vec<Value> = core.store.lock().await.agents().filter(|a| a["dreaming"] == true).cloned().collect();
        let memories: Vec<dreams::profile::AgentMemory> = dreaming
            .into_iter()
            .filter_map(|record| serde_json::from_value::<Agent>(record).ok())
            .filter_map(|agent| {
                let entries = match self.host.homes.memory(&agent) {
                    Ok(entries) => entries,
                    Err(err) => {
                        eprintln!("[profile] promotion could not read {}'s memory: {}", agent.name, err.message);
                        return None;
                    }
                };
                (!entries.is_empty()).then_some(dreams::profile::AgentMemory { agent_id: agent.id, agent_name: agent.name, entries })
            })
            .collect();
        if memories.len() < 2 {
            return;
        }
        // Full, or a secret: that one is skipped.
        let added = dreams::profile::find_promotions(&memories, &self.host.profile)
            .iter()
            .filter(|draft| self.host.profile.propose(draft).is_ok())
            .count();
        if added > 0 {
            self.publish_profile();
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
        self.memory_seen(&agent.id, &entries)?;
        Ok(entries)
    }

    /// readMemory's other half, for entries already read (a prompt's, ACH-574): the app hears of them
    /// only when they are not what the last read or publication had; an agent's first read is silent.
    fn memory_seen(&self, agent_id: &str, entries: &[Entry]) -> Result<(), Error> {
        let version = serde_json::to_string(entries)?;
        let known = self.memory_versions.lock().unwrap().insert(agent_id.to_string(), version.clone());
        if known.is_some_and(|k| k != version) {
            self.host.broadcast_value(json!({ "type": "memory", "agentId": agent_id, "entries": entries }));
        }
        Ok(())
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

    // ---- for the agents' tools (core/dream_tools.rs, ACH-361) ------------------------------------

    /// The agent's memory entries (memory.md).
    pub fn memory_of(&self, agent: &Agent) -> Result<Vec<Entry>, Error> {
        self.host.homes.memory(agent)
    }

    /// The profile's entries (user.md).
    pub fn profile_entries(&self) -> Vec<Entry> {
        self.host.profile.entries()
    }

    /// The agents' homes.
    pub fn homes(&self) -> &AgentHomes {
        &self.host.homes
    }

    // What `remember` and `forget` do to the files and the windows. The comms slice adds its input
    // checks, the seen keys of the agent's prompt (sawOwnMemory and sawOwnProfile, which need
    // ACH-335's sections) and its replies' wording.

    /// remember with scope "agent": the entry, whether it was new, and the memory event when it was.
    pub fn remember(&self, agent: &Agent, text: &Value, why: &Value) -> Result<dreams::homes::Change, Error> {
        let change = self.host.homes.remember(agent, text, why, None)?;
        if change.added {
            self.publish_memory(agent, &change.entries)?;
        }
        Ok(change)
    }

    /// forget with scope "agent".
    pub fn forget(&self, agent: &Agent, id: &str) -> Result<dreams::homes::Change, Error> {
        let change = self.host.homes.forget(agent, id)?;
        self.publish_memory(agent, &change.entries)?;
        Ok(change)
    }

    /// remember with scope "user": checked as a dream's would be; the profile event when it was new.
    pub fn learn(&self, agent: &Agent, text: &Value, why: &Value) -> Result<dreams::homes::Change, Error> {
        let meta = Meta { agent_id: Some(agent.id.clone()), from: Some(agent.name.clone()), dream_id: None };
        let change = self.host.profile.learn(text, why, meta)?;
        if change.added {
            self.publish_profile();
        }
        Ok(change)
    }

    /// forget with scope "user": an agent removes only what it saved itself.
    pub fn unlearn(&self, agent: &Agent, id: &str) -> Result<dreams::homes::Change, Error> {
        let target = self.host.profile.entries().into_iter().find(|e| e.id == id).ok_or_else(|| Error::new(404, "No profile entry with that id."))?;
        if target.agent_id.as_deref() != Some(agent.id.as_str()) {
            return Err(Error::new(403, "You can only forget profile entries you saved. The user changes this one in PodCode (About you, in the sidebar); mention it in one line if it matters."));
        }
        let change = self.host.profile.forget(&target.id)?;
        self.publish_profile();
        Ok(change)
    }

    /// manager.publishProfile. The SuperWatcher's note of new proposals comes with its own slice.
    fn publish_profile(&self) -> Value {
        let view = self.host.profile_view();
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
    /// Mail, for the memory tools on its /api/comms dispatch (ACH-361); None in tests of the routes.
    comms: Option<Arc<super::comms::CommsService>>,
    /// A model in place of the agents' engines (tests).
    model: Option<Arc<dyn Model>>,
}

impl DreamsService {
    /// The service with mail, whose dispatch gets remember and forget (ACH-361).
    pub fn new(comms: Arc<super::comms::CommsService>) -> Self {
        DreamsService { inner: Arc::default(), comms: Some(comms), model: None }
    }

    /// The service dreaming with `model` instead of the agents' engines (tests).
    #[cfg(test)]
    pub fn with_model(model: Arc<dyn Model>) -> Self {
        DreamsService { inner: Arc::default(), comms: None, model: Some(model) }
    }

    /// The state once started, for the comms slice's tools (ACH-361).
    pub fn inner(&self) -> Option<Arc<Inner>> {
        self.inner.get().cloned()
    }
}

fn json_reply(status: StatusCode, value: &Value) -> Response<Body> {
    full(status, JSON_TYPE, podcode_core::js::answer_json(value))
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

/// express.raw: the bytes as sent, at most 4 MB.
async fn raw_body(req: CoreRequest) -> Result<(Vec<u8>, Value, Params), Error> {
    let name = req.req.headers().get("x-file-name").and_then(|v| v.to_str().ok()).map(|v| Value::String(v.to_string())).unwrap_or(Value::Null);
    let params = req.params;
    let mut body = req.req.into_body();
    match Limited::new(&mut body, UPLOAD_LIMIT).collect().await {
        Ok(bytes) => Ok((bytes.to_bytes().to_vec(), name, params)),
        Err(error) => {
            // ACH-538: dropping an unfinished upload can reset the socket before the client
            // reads the 413. Discard the tail like Express, bounding both bytes and time so
            // an arbitrarily large or stalled upload cannot keep the handler busy.
            if error.downcast_ref::<http_body_util::LengthLimitError>().is_some() {
                let mut tail = Limited::new(body, 16 * 1024 * 1024);
                let _ = tokio::time::timeout(std::time::Duration::from_secs(5), async {
                    while let Some(Ok(_)) = tail.frame().await {}
                }).await;
            }
            Err(Error::new(413, "That upload is too large."))
        }
    }
}

/// server/app.ts sendStoredImage: the file with its type, never sniffed, cached for good.
async fn stored_image(path: PathBuf, media_type: &str) -> Reply {
    let bytes = tokio::task::spawn_blocking(move || std::fs::read(path)).await.map_err(|e| Error::new(500, e.to_string()))?.map_err(|_| Error::new(404, "Not Found"))?;
    let mut response = full(StatusCode::OK, media_type, bytes);
    let headers = response.headers_mut();
    headers.insert("x-content-type-options", hyper::header::HeaderValue::from_static("nosniff"));
    headers.insert("cache-control", hyper::header::HeaderValue::from_static("private, max-age=31536000, immutable"));
    Ok(response)
}

fn query_is(req: &CoreRequest, key: &str, value: &str) -> bool {
    req.req.uri().query().unwrap_or("").split('&').any(|pair| pair.split_once('=').map_or(pair == key && value.is_empty(), |(k, v)| k == key && v == value))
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
        // Dream now (ACH-361): 409 at once when it may not; a dream that starts reports through events.
        add(router, c, Method::POST, "/api/agents/:id/dream", |inner, req| Box::pin(async move {
            let answer = inner.dream_now_route(param(&req.params, "id")).await?;
            Ok(json_reply(StatusCode::ACCEPTED, &answer))
        }))?;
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
        // Walkthroughs an agent published (home/walkthroughs).
        add(router, c, Method::GET, "/api/agents/:id/walkthroughs", |inner, req| Box::pin(async move {
            let agent = inner.agent(param(&req.params, "id")).await?;
            ok(Value::Array(walkthroughs::list(&inner.walkthrough_dir(&agent)?)))
        }))?;
        add(router, c, Method::GET, "/api/agents/:id/walkthroughs/:wid", |inner, req| Box::pin(async move {
            let agent = inner.agent(param(&req.params, "id")).await?;
            ok(walkthroughs::read_walkthrough(&inner.walkthrough_dir(&agent)?, param(&req.params, "wid"))?)
        }))?;
        add(router, c, Method::GET, "/api/agents/:id/walkthroughs/:wid/markdown", |inner, req| Box::pin(async move {
            let agent = inner.agent(param(&req.params, "id")).await?;
            let walkthrough = walkthroughs::read_walkthrough(&inner.walkthrough_dir(&agent)?, param(&req.params, "wid"))?;
            Ok(full(StatusCode::OK, "text/markdown; charset=utf-8", walkthroughs::markdown(&walkthrough)))
        }))?;
        add(router, c, Method::GET, "/api/agents/:id/walkthroughs/:wid/images/:file", |inner, req| Box::pin(async move {
            let agent = inner.agent(param(&req.params, "id")).await?;
            let dir = inner.walkthrough_dir(&agent)?;
            let (wid, file) = (param(&req.params, "wid"), param(&req.params, "file"));
            let walkthrough = walkthroughs::read_walkthrough(&dir, wid)?;
            let media_type = walkthrough["steps"].as_array().into_iter().flatten()
                .find(|step| step["image"]["file"].as_str() == Some(file))
                .and_then(|step| step["image"]["mediaType"].as_str().map(str::to_string))
                .ok_or_else(|| Error::new(404, "No such image."))?;
            stored_image(walkthroughs::image(&dir, wid, file)?, &media_type).await
        }))?;
        add(router, c, Method::DELETE, "/api/agents/:id/walkthroughs/:wid", |inner, req| Box::pin(async move {
            let agent = inner.agent(param(&req.params, "id")).await?;
            walkthroughs::delete(&inner.walkthrough_dir(&agent)?, param(&req.params, "wid"))?;
            no_content()
        }))?;
        // What the agent produced lately (ACH-73); ?fresh=1 reads git again.
        add(router, c, Method::GET, "/api/agents/:id/produced", |inner, req| Box::pin(async move {
            let fresh = query_is(&req, "fresh", "1");
            ok(inner.produced(param(&req.params, "id"), fresh).await?)
        }))?;
        // Images pasted or attached in a composer, for the next message or post.
        add(router, c, Method::POST, "/api/agents/:id/attachments", |inner, req| Box::pin(async move {
            let (bytes, name, p) = raw_body(req).await?;
            let agent = inner.agent(param(&p, "id")).await?;
            let image = inner.attachments.save(&agent.id, &bytes, &name)?;
            Ok(json_reply(StatusCode::CREATED, &serde_json::to_value(image)?))
        }))?;
        add(router, c, Method::GET, "/api/agents/:id/attachments/:file", |inner, req| Box::pin(async move {
            let agent = inner.agent(param(&req.params, "id")).await?;
            let (path, media_type, _) = inner.attachments.file(&agent.id, param(&req.params, "file"))?;
            stored_image(path, media_type).await
        }))?;
        add(router, c, Method::POST, "/api/channels/:id/attachments", |inner, req| Box::pin(async move {
            let (bytes, name, p) = raw_body(req).await?;
            let channel = inner.channel(param(&p, "id")).await?;
            let image = inner.channel_attachments.save(&channel, &bytes, &name)?;
            Ok(json_reply(StatusCode::CREATED, &serde_json::to_value(image)?))
        }))?;
        add(router, c, Method::GET, "/api/channels/:id/attachments/:file", |inner, req| Box::pin(async move {
            let channel = inner.channel(param(&req.params, "id")).await?;
            let (path, media_type, _) = inner.channel_attachments.file(&channel, param(&req.params, "file"))?;
            stored_image(path, media_type).await
        }))?;
        add(router, c, Method::GET, "/api/profile", |inner, _req| Box::pin(async move { ok(inner.host.profile_view()) }))?;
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
        let inner = Arc::new(Inner::new(&core, self.model.clone()));
        let _ = self.inner.set(inner.clone());
        // The app may have seen user.md in /api/state or the websocket greeting before any prompt.
        let host = inner.host.clone();
        core.set_snapshot_part("profile", Arc::new(move || host.profile_view())).expect("profile snapshot part");
        core.set_dreams(Arc::new(Control(inner)));
        if let Some(comms) = self.comms.as_ref().and_then(|c| c.comms()) {
            let cell = self.inner.clone();
            super::dream_tools::register(&comms, Arc::new(move || cell.get().cloned()));
        }
    }
}

// ---- dream runs (ACH-361) -------------------------------------------------------------------

impl Inner {
    /// The agent's record for the dreamer's host, as the Store shows it now (None: gone).
    fn refresh(&self, id: &str, record: Option<&Value>) {
        let mut records = self.host.records.lock().unwrap();
        match record {
            Some(r) => { records.insert(id.to_string(), r.clone()); }
            None => { records.remove(id); }
        }
    }

    /// manager.ts dream(): a gated dream in the background; what it notes and changes is applied after.
    fn spawn_dream(self: &Arc<Self>, id: String, reason: String) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else { return };
        let inner = self.clone();
        runtime.spawn(async move {
            if let Err(err) = inner.dreamer.maybe(&id, &reason).await {
                eprintln!("[dream] {reason} dream failed: {}", err.message);
            }
            inner.apply_effects().await;
        });
    }

    /// POST /api/agents/:id/dream: 404 for no agent, 409 when it may not dream now; otherwise 202 and
    /// the dream runs on, reporting through `dream` events.
    async fn dream_now_route(self: &Arc<Self>, id: &str) -> Result<Value, Error> {
        let core = self.host.core.upgrade().ok_or_else(|| Error::new(503, "The core is stopping."))?;
        let record = core.store.lock().await.agent(id).cloned().ok_or_else(|| Error::new(404, "No agent with that id."))?;
        self.refresh(id, Some(&record));
        // The gate and the lock now, as dreamNow takes them before answering: a second dream now is a 409.
        let begun = self.dreamer.begin_now(id)?;
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            let inner = self.clone();
            runtime.spawn(async move {
                if let Err(err) = inner.dreamer.run_begun(begun).await {
                    eprintln!("[dream] Dream now failed: {}", err.message);
                }
                inner.apply_effects().await;
            });
        }
        Ok(json!({ "ok": true }))
    }
}

/// The turn loop's part (runtime::DreamsControl): manager.ts dreamer.turnEnded and dream().
struct Control(Arc<Inner>);

impl super::runtime::DreamsControl for Control {
    fn invalidate_produced(&self, agent_id: &str) {
        self.0.produced.invalidate(agent_id);
    }

    fn turn_ended(&self, record: &Value) {
        let id = record["id"].as_str().unwrap_or("").to_string();
        self.0.refresh(&id, Some(record));
        let Ok(agent) = serde_json::from_value::<Agent>(record.clone()) else { return };
        if let Err(err) = self.0.dreamer.turn_ended(&agent) {
            eprintln!("[dream] could not count {}'s turn: {}", agent.name, err.message);
        }
    }

    fn profile_read(&self, entries: &[Entry]) {
        self.0.host.profile_read(entries);
    }

    fn memory_read(&self, agent_id: &str, entries: &[Entry]) {
        if let Err(err) = self.0.memory_seen(agent_id, entries) {
            eprintln!("[memory] could not compare {agent_id}'s memory.md with the last read: {}", err.message);
        }
    }

    fn soul_edited(&self, record: &Value) {
        let Ok(agent) = serde_json::from_value::<Agent>(record.clone()) else { return };
        if let Err(err) = self.0.dreamer.soul_edited(&agent) {
            eprintln!("[dream] could not send {}'s soul proposal again: {}", agent.name, err.message);
        }
    }

    fn maybe(&self, record: &Value, reason: &str) {
        let id = record["id"].as_str().unwrap_or("").to_string();
        self.0.refresh(&id, Some(record));
        self.0.spawn_dream(id, reason.to_string());
    }

    /// manager.ts update: dreamer.toggled, and off stops a dream that is thinking now (it writes nothing).
    fn toggled(&self, record: &Value, on: bool) {
        let id = record["id"].as_str().unwrap_or("").to_string();
        self.0.refresh(&id, Some(record));
        if let Ok(agent) = serde_json::from_value::<Agent>(record.clone()) {
            if let Err(err) = self.0.dreamer.toggled(&agent, on) {
                eprintln!("[dream] could not note {}'s dreaming switch: {}", agent.name, err.message);
            }
        }
        if !on {
            self.0.dreamer.abort(Some(&id));
        }
    }

    /// manager.ts removeUnlocked: dreamer.abort(id), and the agent is gone from what the dreamer reads.
    fn removed(&self, agent_id: &str) {
        self.0.dreamer.abort(Some(agent_id));
        self.0.refresh(agent_id, None);
        self.0.memory_versions.lock().unwrap().remove(agent_id);
    }
}

#[cfg(test)]
#[path = "dreams_tests.rs"]
mod tests;
