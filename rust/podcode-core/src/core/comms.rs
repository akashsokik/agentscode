//! Mail, delegation and channels live under core=rust (ACH-342, R11-4): the R11a Mailbox and Channels
//! (state/) run on the core's Store, with the core as their host, as server/manager.ts hosts the
//! TypeScript ones.
//!
//! - **The host** ([`CoreHost`]) is manager.ts's Mailbox and Channels host: publishMessage (the
//!   message on its channel post, a `peer` entry for each party, their queued count and unread mark,
//!   the `agent`, `entry` and `message` events), conversations, channel membership and prompts, and
//!   issue news. Events go out through the core hub inside the Store lock (agreed with ACH-345).
//! - **Turns and tokens are the turn loop's** (ACH-346/357): what starts a turn, answers beside one,
//!   and which agent a comms token belongs to come in through [`TurnHost`] and [`CommsTokens`]. Until
//!   that slice sets them, no agent is ready (mail waits, queued) and no token is known (/api/comms
//!   answers 401): fail closed, never a second writer.
//! - **At boot** the Mailbox and Channels recover as manager.ts init() has them (mail that was being
//!   handled is redelivered once, stops from older builds lifted), then queued mail drains. Since
//!   ACH-355 TypeScript runs none of that under core=rust.
//!
//! Locking: the Store's lock first, then the Mailbox's, then Channels'; a command and the events it
//! produces happen under the Store lock.

use super::issues::IssuesService;
use super::runtime::{Runtime, Service};
use crate::state::channels::{ChannelHost, Channels, ChannelsCtx, Host};
use crate::state::{js, jsjson};
use crate::state::mailbox::{Ctx, Delivery, Mailbox};
use crate::state::store::Store;
use podcode_core::core_routes::events::{Audience, ServerEvent};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex, OnceLock, RwLock};

/// What the turn loop gives mail (ACH-346/357 sets it): whether an agent can take a peer turn now,
/// starting one, and the rest of manager.ts's Delivery hooks that need a running session.
pub trait TurnHost: Send + Sync {
    /// manager.ts `ready`: the agent exists, may start a turn, and its runner is not busy.
    fn ready(&self, _agent: &str) -> bool { false }
    /// manager.ts `send`: start a turn with this prompt and task (clearing the idle timer, noting the
    /// SuperAgent's wake). An error ends the delivery as failed.
    fn send(&self, _agent: &str, _text: &str, _task: Value) -> Result<(), String> { Err("no turn loop under core=rust yet (ACH-346)".into()) }
    /// manager.ts `userTurn`: the agent is in a turn serving the user.
    fn user_turn(&self, _agent: &str) -> bool { false }
    /// manager.ts `urgentFrom(agent, from)`: mail from this sender reaches the agent inside its turn.
    fn urgent(&self, _agent: &str, _from: &str) -> bool { false }
    /// Whether side answers are offered at all (the TypeScript `side` hook being given).
    fn answers_beside(&self) -> bool { false }
    /// manager.ts `sideAnswer`: start an answer beside the running turn; false when it cannot now.
    fn side(&self, _agent: &str, _message: &Value, _prompt: &str) -> bool { false }
    /// manager.ts `sideSettled`.
    fn side_settled(&self, _agent: &str, _message: &Value, _reply: Option<&Value>, _reason: Option<&str>) {}
    /// The prompts waiting behind the agent's turn (runner.queuedUserTasks), for its queued count.
    fn queued_user_tasks(&self, _agent: &str) -> usize { 0 }
    /// manager.ts `startUserTask`, for a channel post that names an agent.
    #[allow(clippy::too_many_arguments)]
    fn start_user_task(&self, _agent: &str, _text: &str, _prompt: &str, _task: Value, _channel: Value, _images: &[Value], _mentions: Option<&Value>) -> Result<(), String> {
        Err("no turn loop under core=rust yet (ACH-346)".into())
    }
}

/// Which agent a comms bearer token belongs to (the turn loop mints them at a turn's start).
pub trait CommsTokens: Send + Sync {
    /// The agent's id, and whether the token is a side answer's (which may only read).
    fn agent_for(&self, _token: &str) -> Option<(String, bool)> { None }
}

struct NoTurns;
impl TurnHost for NoTurns {}
struct NoTokens;
impl CommsTokens for NoTokens {}

/// The Mailbox and Channels, beside the core's Store.
pub struct Comms {
    mailbox: Mutex<Mailbox>,
    channels: Mutex<Channels>,
    turns: RwLock<Arc<dyn TurnHost>>,
    tokens: RwLock<Arc<dyn CommsTokens>>,
}

impl Default for Comms {
    fn default() -> Self {
        let now = Box::new(|| std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0));
        let new_id = Box::new(uuid);
        Comms { mailbox: Mutex::new(Mailbox::new(now, new_id)), channels: Mutex::new(Channels::new()), turns: RwLock::new(Arc::new(NoTurns)), tokens: RwLock::new(Arc::new(NoTokens)) }
    }
}

/// A random UUID (crypto.randomUUID's form), from the OS's random bytes.
fn uuid() -> String {
    let mut b = [0u8; 16];
    getrandom::fill(&mut b).expect("OS random bytes");
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h: String = b.iter().map(|x| format!("{x:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &h[0..8], &h[8..12], &h[12..16], &h[16..20], &h[20..32])
}

impl Comms {
    /// The turn loop's part (ACH-346/357).
    pub fn set_turn_host(&self, turns: Arc<dyn TurnHost>) { *self.turns.write().unwrap() = turns; }
    pub fn set_tokens(&self, tokens: Arc<dyn CommsTokens>) { *self.tokens.write().unwrap() = tokens; }
    pub fn tokens(&self) -> Arc<dyn CommsTokens> { self.tokens.read().unwrap().clone() }

    /// Runs `f` on the Mailbox with the core as its host, under the Store lock, then the drains it
    /// scheduled (the TypeScript's setImmediate drains), still under it.
    pub async fn with_mail<T>(&self, core: &Runtime, f: impl FnOnce(&mut Mailbox, &mut Ctx) -> T) -> T {
        let mut store = core.store.lock().await;
        let turns = self.turns.read().unwrap().clone();
        let mut host = CoreHost { core, turns };
        let mut mailbox = self.mailbox.lock().unwrap();
        let mut cx = Ctx { store: &mut store, host: &mut host };
        let out = f(&mut mailbox, &mut cx);
        mailbox.run_scheduled(&mut cx);
        out
    }

    /// Runs `f` on Channels (and the Mailbox they post through), under the Store lock.
    pub async fn with_channels<T>(&self, core: &Runtime, f: impl FnOnce(&mut Channels, &mut ChannelsCtx) -> T) -> T {
        let mut store = core.store.lock().await;
        let turns = self.turns.read().unwrap().clone();
        let mut host = CoreHost { core, turns };
        let mut mailbox = self.mailbox.lock().unwrap();
        let mut channels = self.channels.lock().unwrap();
        let out = {
            let mut cx = ChannelsCtx { store: &mut store, mailbox: &mut mailbox, host: &mut host };
            f(&mut channels, &mut cx)
        };
        let mut cx = Ctx { store: &mut store, host: &mut host };
        mailbox.run_scheduled(&mut cx);
        out
    }

    /// manager.ts init(): the Mailbox recovers, then Channels, then queued mail goes (drainAll).
    pub async fn recover(&self, core: &Runtime) {
        self.with_mail(core, |mailbox, cx| mailbox.recover(cx)).await;
        self.with_channels(core, |channels, cx| channels.recover(cx)).await;
        self.with_mail(core, |mailbox, cx| mailbox.drain_all(cx)).await;
    }
}

/// manager.ts as the Mailbox's and Channels' host, under core=rust.
pub struct CoreHost<'a> {
    core: &'a Runtime,
    turns: Arc<dyn TurnHost>,
}

impl CoreHost<'_> {
    fn emit(&self, value: Value) {
        match ServerEvent::parse(value) {
            Ok(event) => self.core.hub.broadcast(&event, None, Audience::All),
            Err(why) => eprintln!("podcode-core: comms event not sent: {why}"),
        }
    }

    /// manager.ts publishMessage: the message on its channel post, a `peer` entry for each party (only
    /// the recipient for channel mail), their queued counts and the recipient's unread mark, then the
    /// `message` event.
    fn publish_message(&mut self, store: &mut Store, message: &Value) {
        Channels::message_changed(store, self, message);
        let to = js::string(jsjson::get(message, "toAgentId"));
        let parties: Vec<String> = if js::has(message, "channelId") { vec![to.clone()] } else { vec![js::string(jsjson::get(message, "fromAgentId")), to.clone()] };
        for id in parties {
            if store.agent(&id).is_none() { continue; }
            let entry = json!({ "id": format!("peer:{}", js::string(jsjson::get(message, "id"))), "kind": "peer", "text": message.get("text").cloned().unwrap_or(Value::Null), "peer": message, "ts": message.get("ts").cloned().unwrap_or(Value::Null), "agentId": id });
            if let Err(err) = store.append_entry(&entry) { eprintln!("podcode-core: could not write {id}'s transcript: {err}"); }
            self.emit(json!({ "type": "entry", "entry": entry }));
            let queued = self.turns.queued_user_tasks(&id) + store.messages().iter().filter(|m| js::is(m, "toAgentId", &id) && js::is(m, "status", "queued")).count();
            let unread = id == to && js::is(message, "status", "queued");
            if let Some(agent) = store.agent_mut(&id) {
                js::set(agent, "queued", json!(queued));
                if unread { js::set(agent, "unread", json!(true)); }
            }
            store.save();
            if let Some(agent) = store.agent(&id) { self.emit(json!({ "type": "agent", "agent": agent })); }
        }
        self.emit(json!({ "type": "message", "message": message }));
    }
}

impl Delivery for CoreHost<'_> {
    fn ready(&mut self, agent: &str) -> bool { self.turns.ready(agent) }
    fn send(&mut self, agent: &str, text: &str, task: Value) -> Result<(), String> { self.turns.send(agent, text, task) }
    fn changed(&mut self, store: &mut Store, message: &Value) { self.publish_message(store, message); }
    fn conversation_changed(&mut self, conversation: &Value) { self.emit(json!({ "type": "conversation", "conversation": conversation })); }
    fn in_channel(&mut self, store: &Store, channel: &str, agent: &str) -> bool { Channels::is_member(store, channel, agent) }
    fn channel_prompt(&mut self, store: &Store, message: &Value) -> Option<String> { Some(Channels::mention_prompt(store, message)) }
    fn user_turn(&mut self, agent: &str) -> bool { self.turns.user_turn(agent) }
    fn answers_beside(&self) -> bool { self.turns.answers_beside() }
    fn side(&mut self, agent: &str, message: &Value, prompt: &str) -> bool { self.turns.side(agent, message, prompt) }
    fn side_settled(&mut self, agent: &str, message: &Value, reply: Option<&Value>, reason: Option<&str>) { self.turns.side_settled(agent, message, reply, reason) }
    fn urgent(&mut self, agent: &str, message: &Value) -> bool { self.turns.urgent(agent, &js::string(jsjson::get(message, "fromAgentId"))) }
}

impl ChannelHost for CoreHost<'_> {
    fn broadcast(&mut self, event: Value) { self.emit(event); }
    fn start_user_task(&mut self, agent: &str, text: &str, prompt: &str, task: Value, channel: Value, images: &[Value], mentions: Option<&Value>) -> Result<(), String> {
        self.turns.start_user_task(agent, text, prompt, task, channel, images, mentions)
    }
}

impl Host for CoreHost<'_> {
    fn as_delivery(&mut self) -> &mut dyn Delivery { self }
}

/// The comms service: its routes, and recovering mail at boot.
pub struct CommsService {
    comms: Arc<OnceLock<(Arc<Runtime>, Arc<Comms>)>>,
    #[allow(dead_code)] // issue news and the SuperAgent's view (the issues service's)
    issues: Arc<IssuesService>,
}

impl CommsService {
    pub fn new(issues: Arc<IssuesService>) -> CommsService { CommsService { comms: Arc::new(OnceLock::new()), issues } }
    /// The live Mailbox and Channels, once the core is up (the turn loop sets its seams here).
    pub fn comms(&self) -> Option<Arc<Comms>> { self.comms.get().map(|(_, c)| c.clone()) }
}

impl Service for CommsService {
    fn name(&self) -> &'static str { "comms" }

    fn start(&self, core: Arc<Runtime>) {
        let comms = Arc::new(Comms::default());
        let _ = self.comms.set((core.clone(), comms.clone()));
        let Ok(handle) = tokio::runtime::Handle::try_current() else { return };
        handle.spawn(async move { comms.recover(&core).await });
    }
}

#[cfg(test)]
#[path = "comms_tests.rs"]
mod tests;
