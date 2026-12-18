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

use super::issues::{Issues, IssuesService};
use super::router::{CoreRequest, CoreRouter, Handler};
use super::runtime::{Runtime, Service};
use crate::proxy::{full, Body};
use crate::state::mailbox::{split_peer_id, MailError};
use http_body_util::BodyExt;
use hyper::{Method, Response, StatusCode};
use podcode_core::superstore::{Actor, Patch};
use serde_json::Map;
use crate::state::channels::{ChannelHost, Channels, ChannelsCtx, Host};
use crate::state::{js, jsjson};
use crate::state::mailbox::{Ctx, Delivery, Mailbox};
use crate::state::store::Store;
use podcode_core::core_routes::events::{Audience, ServerEvent};
use podcode_core::dreams::attachments::Attachments;
use podcode_core::prompts::mentions::{align_hints, find_mentions, parse_hints, FindOptions, MentionAgent, MentionProject};
use podcode_core::turns::sends::send_id;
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
    fn only_asking(&self, _agent: &str) -> bool { false }
    /// manager.ts `startUserTask`, for a channel post that names an agent.
    #[allow(clippy::too_many_arguments)]
    fn start_user_task(&self, _agent: &str, _text: &str, _prompt: &str, _task: Value, _channel: Value, _images: &[Value], _mentions: Option<&Value>) -> Result<(), String> {
        Err("no turn loop under core=rust yet (ACH-346)".into())
    }
    /// `runners.get(id)?.busy`: the agent is in a turn. Outside one, /api/comms only takes answers to
    /// open requests (manager.ts commsTool's gate), and a stop has no turn to end.
    fn busy(&self, _agent: &str) -> bool { false }
    /// manager.ts claimWorking's last rule: the turn has shown a sign of life within the quiet limit
    /// (STUCK_QUIET_MS; STUCK_WORKING_MS while a tool call runs), or none was ever seen. Without a turn
    /// loop, alive, as TypeScript's `last === undefined` (ACH-465).
    fn turn_alive(&self, _agent: &str, _now: f64) -> bool { true }
    /// manager.ts `inUserTurn`: the running turn is the user's own task, which a teammate's stop never cuts.
    fn in_user_turn(&self, _agent: &str) -> bool { false }
    /// manager.ts `stopForRedirect(target, sender)`: a stop from the SuperAgent or a lead ends the
    /// target's running turn (nothing to do when it is not busy).
    /// Return true only if the current turn can be superseded.
    fn stop_for_redirect(&self, _target: &str) -> bool { false }
    /// manager.ts `midTurnMail(id)`: urgent mail for the caller's running turn, given with a tool's
    /// answer. Only ever asked for a busy agent; none without a turn loop.
    fn mid_turn_mail(&self, _agent: &str) -> Option<String> { None }
    /// [`TurnHost::mid_turn_mail`] where the answer comes from the turn loop's own task (ACH-346): a
    /// future for it, or None to ask synchronously.
    fn mid_turn_mail_later(&self, _agent: &str) -> Option<std::pin::Pin<Box<dyn std::future::Future<Output = Option<String>> + Send>>> { None }
    /// manager.ts `stop(id)` or `newSession(id)`, for the SuperAgent's stop_agent and new_session
    /// (ACH-411): the turn loop's own Stop and NewSession, answered when done. None without one.
    fn agent_command(&self, _agent: &str, _new_session: bool) -> Option<CommandDone> { None }
    /// manager.ts sandboxDone's hand-off (ACH-426): a review_sandbox run ended, with its line and the
    /// reviewer's prompt. The reviewer gets it as a turn of its own once free (deliverSandbox, retried
    /// by the claim upkeep's settleClaims); nothing without a turn loop.
    fn sandbox_result(&self, _agent: &str, _line: &str, _prompt: &str) {}
}

/// The turn loop's answer to [`TurnHost::agent_command`], when it is done.
pub type CommandDone = std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), MailError>> + Send>>;

/// What the comms tools need from outside mail itself. Each default is what the TypeScript does
/// without that part, or fails closed: nothing is sent that the TypeScript would have checked or
/// recorded differently.
pub trait CommsHooks: Send + Sync {
    /// pairedMail.paired() and canMessage(): the paired machines' agents and projects, and which
    /// machines take mail now (the machines stay TypeScript's until R13; ACH-375 reads them over its
    /// run-key bridge). None paired by default.
    fn pairing(&self) -> HookFuture<'_, Pairing> { Box::pin(async { Pairing::default() }) }
    /// pairedMail.send(machineId, body): that machine's record of the message (its ids), or its
    /// refusal as manager.ts pairedError gives it. Everything around it (the checks, the conversation,
    /// this Mac's copy) is [`Comms::send_paired`]'s. Refused without a bridge: nothing goes out.
    fn send_paired<'a>(&'a self, _machine: &'a str, _body: &'a Value) -> HookFuture<'a, Result<Value, MailError>> {
        Box::pin(async { Err(MailError { status: 503, message: "Messages to a paired Mac's agents are not live in the Rust core yet: send it once PodCode is back on the TypeScript core.".into() }) })
    }
    /// pairedMail.entries(machineId, agentId): the remote machine owns its transcript.
    fn paired_entries<'a>(&'a self, _machine: &'a str, _agent: &'a str) -> HookFuture<'a, Result<Value, MailError>> {
        Box::pin(async { Err(MailError { status: 409, message: "The paired machines are not running.".into() }) })
    }
    /// Connected machines with a usage reader, in display order.
    fn usage_machines(&self) -> Vec<Value> { Vec::new() }
    fn read_usage<'a>(&'a self, _machine: &'a str, _engine: &'a str) -> HookFuture<'a, Result<Value, MailError>> {
        Box::pin(async { Err(MailError { status: 503, message: "The paired machines are not running.".into() }) })
    }
    /// projectRefs codes(): project codes with a notes folder (one may outlive its project).
    fn ref_codes(&self) -> Vec<String> { Vec::new() }
}

/// A hook's answer, which may take a request to TypeScript.
pub type HookFuture<'a, T> = std::pin::Pin<Box<dyn std::future::Future<Output = T> + Send + 'a>>;

/// The paired machines as mail sees them: their agents and projects (namespaced ids, tagged with
/// their machine), and the machines that take mail now.
#[derive(Clone, Debug, Default)]
pub struct Pairing {
    pub agents: Vec<Value>,
    pub projects: Vec<Value>,
    pub can_message: Vec<String>,
}

impl Pairing {
    pub fn can_message(&self, machine: &str) -> bool { self.can_message.iter().any(|m| m == machine) }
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
struct NoHooks;
impl CommsHooks for NoHooks {}

/// A tool another slice answers over /api/comms (ACH-363's issue tools, say): the caller's agent
/// record (after the token, side-answer, role and turn checks) and the tool's arguments.
pub trait CommsTool: Send + Sync {
    fn call<'a>(&'a self, core: &'a Runtime, caller: &'a Value, args: &'a Value) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Value, MailError>> + Send + 'a>>;
}

/// The Mailbox and Channels, beside the core's Store.
pub struct Comms {
    pub(super) usage: OnceLock<super::engine_usage::Board>,
    mailbox: Mutex<Mailbox>,
    channels: Mutex<Channels>,
    turns: RwLock<Arc<dyn TurnHost>>,
    tokens: RwLock<Arc<dyn CommsTokens>>,
    hooks: RwLock<Arc<dyn CommsHooks>>,
    tools: RwLock<std::collections::HashMap<String, Arc<dyn CommsTool>>>,
    /// The issues service, for the issue keys a channel post's mention note explains (ACH-346).
    issues: RwLock<Option<Arc<IssuesService>>>,
    /// The issue tools' desk (ACH-363): a handoff with an issue and a delegated review's verdict go through it.
    issue_desk: OnceLock<Arc<super::issue_tools::IssueTools>>,
    /// The SuperAgent's command desk (ACH-411): its handoffs go through its gate and into Decisions.
    super_desk: OnceLock<Arc<super::super_commands::SuperDesk>>,
}

impl Default for Comms {
    fn default() -> Self {
        let now = Box::new(|| std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0));
        Comms::with_clock(now, Box::new(uuid))
    }
}

/// A random UUID (crypto.randomUUID's form), from the OS's random bytes.
pub(crate) fn uuid() -> String {
    let mut b = [0u8; 16];
    getrandom::fill(&mut b).expect("OS random bytes");
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h: String = b.iter().map(|x| format!("{x:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &h[0..8], &h[8..12], &h[12..16], &h[16..20], &h[20..32])
}

impl Comms {
    /// With its clock (Date.now) and ids (randomUUID), set: tests replay TypeScript's traces with them.
    pub fn with_clock(now: Box<dyn Fn() -> f64 + Send>, new_id: Box<dyn FnMut() -> String + Send>) -> Comms {
        Comms {
            mailbox: Mutex::new(Mailbox::new(now, new_id)),
            channels: Mutex::new(Channels::new()),
            turns: RwLock::new(Arc::new(NoTurns)),
            tokens: RwLock::new(Arc::new(NoTokens)),
            hooks: RwLock::new(Arc::new(NoHooks)),
            tools: RwLock::new(Default::default()),
            issues: RwLock::new(None),
            usage: OnceLock::new(),
            issue_desk: OnceLock::new(), super_desk: OnceLock::new(),
        }
    }

    pub(super) fn now(&self) -> f64 { self.mailbox.lock().unwrap().now() }
    pub(super) fn new_id(&self) -> String { self.mailbox.lock().unwrap().new_id() }

    /// The issues a mention note can explain (the SuperStore's), once the issues service is up.
    pub fn set_issues(&self, issues: Arc<IssuesService>) { *self.issues.write().unwrap() = Some(issues); }
    fn issues_now(&self) -> Option<Arc<Issues>> { self.issues.read().unwrap().as_ref().and_then(|s| s.issues()) }
    /// The issues a mention can name (mentionLookup's issues), for the turn loop's sends (ACH-346).
    pub fn mention_issues(&self) -> Vec<podcode_core::prompts::mentions::MentionIssue> {
        let Some(issues) = self.issues_now() else { return Vec::new() };
        mention_records(&issues.store)
    }
    /// A receipt consumes a private note only. It need not wait for unrelated
    /// messages admitted after its own publication.
    pub(super) fn receipt_note(&self, id: &str) -> Option<String> {
        self.mailbox.lock().unwrap().receipt_note(id)
    }

    /// mailbox.stopped(id), for the turn loop's glue.
    pub fn mail_stopped(&self, id: &str) -> bool { self.mailbox.lock().unwrap().stopped(id) }
    /// mailbox.userTask(id): the user (or their yes) gave this agent work; lift a stop.
    pub fn mail_user_task(&self, id: &str) { self.mailbox.lock().unwrap().user_task(id) }

    /// The turn loop's part (ACH-346/357).
    pub fn set_turn_host(&self, turns: Arc<dyn TurnHost>) { *self.turns.write().unwrap() = turns; }
    pub fn set_tokens(&self, tokens: Arc<dyn CommsTokens>) { *self.tokens.write().unwrap() = tokens; }
    pub fn tokens(&self) -> Arc<dyn CommsTokens> { self.tokens.read().unwrap().clone() }
    pub fn turns(&self) -> Arc<dyn TurnHost> { self.turns.read().unwrap().clone() }
    pub fn set_hooks(&self, hooks: Arc<dyn CommsHooks>) { *self.hooks.write().unwrap() = hooks; }
    pub fn hooks(&self) -> Arc<dyn CommsHooks> { self.hooks.read().unwrap().clone() }
    /// Another slice's tool over /api/comms; until one is set, the tool answers 503.
    pub fn register_tool(&self, name: &str, tool: Arc<dyn CommsTool>) { self.tools.write().unwrap().insert(name.to_string(), tool); }
    pub(super) fn tool(&self, name: &str) -> Option<Arc<dyn CommsTool>> { self.tools.read().unwrap().get(name).cloned() }
    /// The issue tools' desk, once they are registered (ACH-363).
    pub fn set_issue_desk(&self, desk: Arc<super::issue_tools::IssueTools>) { let _ = self.issue_desk.set(desk); }
    pub(super) fn issue_desk(&self) -> Option<Arc<super::issue_tools::IssueTools>> { self.issue_desk.get().cloned() }
    /// The SuperAgent's command desk, once registered (ACH-411).
    pub fn set_super_desk(&self, desk: Arc<super::super_commands::SuperDesk>) { let _ = self.super_desk.set(desk); }
    pub(super) fn super_desk(&self) -> Option<Arc<super::super_commands::SuperDesk>> { self.super_desk.get().cloned() }
    /// manager.ts servesUser (ACH-344): the agent's turn is the user's task, or it handles mail in a
    /// conversation the user started (inUserWorkMail).
    pub(super) fn serves_user(&self, store: &Store, agent: &Value) -> bool {
        if agent.get("currentTask").and_then(|t| t.get("source")).and_then(Value::as_str) == Some("user") { return true; }
        let Some(active) = self.mailbox.lock().unwrap().active_id(&js::string(agent.get("id"))) else { return false };
        let Some(conversation) = store.message_index(&active).and_then(|i| store.messages()[i].get("conversationId").and_then(Value::as_str).map(str::to_owned)) else { return false };
        store.conversations().iter().any(|c| js::is(c, "id", &conversation) && js::truthy(c.get("userStarted")))
    }
    /// mailbox.stopped(id): the user stopped the agent (manager.ts podcodeTurnHeld reads it, ACH-344).
    pub(super) fn stopped(&self, id: &str) -> bool { self.mailbox.lock().unwrap().stopped(id) }
    /// mailbox.pending(id): mail queued for the agent (manager.ts claimWorking reads it).
    pub(super) fn pending(&self, store: &Store, id: &str) -> usize {
        store.pending_mail(id)
    }

    /// Runs `f` on the Mailbox with the core as its host, under the Store lock, then the drains it
    /// scheduled (the TypeScript's setImmediate drains), still under it.
    pub async fn with_mail<T>(&self, core: &Runtime, f: impl FnOnce(&mut Mailbox, &mut Ctx) -> T) -> T {
        let mut store = core.store.lock().await;
        let turns = self.turns.read().unwrap().clone();
        let mut host = CoreHost { core, batch: None, turns, issues: self.issues_now(), queued: Vec::new(), lookup: None };
        let mut mailbox = self.mailbox.lock().unwrap();
        let mut cx = Ctx { store: &mut store, host: &mut host };
        let out = f(&mut mailbox, &mut cx);
        mailbox.run_scheduled(&mut cx);
        self.reserve_reviews(&store, &mut host);
        out
    }

    /// Only ordinary local mail for a busy recipient can pipeline. A new turn,
    /// stop, side answer or channel must still observe every preceding event.
    pub(super) async fn direct_mail<T>(&self, core: &Runtime, recipient: Option<&str>, f: impl FnOnce(&mut Mailbox, &mut Ctx) -> T) -> T {
        let Some(id) = recipient else { return self.with_mail(core, f).await };
        let (out, done) = {
            let turns = self.turns();
            let (mut store, batch) = core.store.admit(&core.hub, |store| {
                !turns.ready(id) && turns.busy(id) && store.agent(id).is_some_and(|a| !js::is(a, "role", "super"))
            }).await;
            if batch.is_none() { return self.with_mail_in(core, &mut store, f); }
            let mut host = CoreHost { core, turns, batch, issues: self.issues_now(), queued: Vec::new(), lookup: None };
            let mut mailbox = self.mailbox.lock().unwrap();
            let mut cx = Ctx { store: &mut store, host: &mut host };
            let out = f(&mut mailbox, &mut cx);
            mailbox.run_scheduled(&mut cx);
            self.reserve_reviews(&store, &mut host);
            (out, host.batch.take().map(|b| b.submit()))
        };
        // Cancellation drops only the caller's receipt, never the ordered commit.
        if let Some(done) = done { done.await.expect("peer publication stopped"); }
        out
    }

    /// [`Comms::with_mail`] for a caller that already holds the Store (the turn loop, ACH-346).
    pub fn with_mail_in<T>(&self, core: &Runtime, store: &mut Store, f: impl FnOnce(&mut Mailbox, &mut Ctx) -> T) -> T {
        let turns = self.turns.read().unwrap().clone();
        let mut host = CoreHost { core, batch: None, turns, issues: self.issues_now(), queued: Vec::new(), lookup: None };
        let mut mailbox = self.mailbox.lock().unwrap();
        let mut cx = Ctx { store, host: &mut host };
        let out = f(&mut mailbox, &mut cx);
        mailbox.run_scheduled(&mut cx);
        self.reserve_reviews(store, &mut host);
        out
    }

    /// [`Comms::with_channels`] for a caller that already holds the Store (the turn loop, ACH-346).
    pub fn with_channels_in<T>(&self, core: &Runtime, store: &mut Store, f: impl FnOnce(&mut Channels, &mut ChannelsCtx) -> T) -> T {
        let turns = self.turns.read().unwrap().clone();
        let lookup = Some(Lookup::of(store));
        let mut host = CoreHost { core, batch: None, turns, issues: self.issues_now(), queued: Vec::new(), lookup };
        let mut mailbox = self.mailbox.lock().unwrap();
        let mut channels = self.channels.lock().unwrap();
        let out = {
            let mut cx = ChannelsCtx { store, mailbox: &mut mailbox, host: &mut host };
            f(&mut channels, &mut cx)
        };
        let mut cx = Ctx { store, host: &mut host };
        mailbox.run_scheduled(&mut cx);
        self.reserve_reviews(store, &mut host);
        out
    }

    /// manager.ts's Mailbox `queued` hook: each queued message may name a reviewer for a review (ACH-175).
    fn reserve_reviews(&self, store: &Store, host: &mut CoreHost) {
        let queued = std::mem::take(&mut host.queued);
        if let Some(desk) = self.issue_desk() {
            for message in &queued {
                desk.reserve_named_review(store, message);
            }
        }
    }

    /// Runs `f` on Channels (and the Mailbox they post through), under the Store lock.
    pub async fn with_channels<T>(&self, core: &Runtime, f: impl FnOnce(&mut Channels, &mut ChannelsCtx) -> T) -> T {
        let mut store = core.store.lock().await;
        let turns = self.turns.read().unwrap().clone();
        let lookup = Some(Lookup::of(&store));
        let mut host = CoreHost { core, batch: None, turns, issues: self.issues_now(), queued: Vec::new(), lookup };
        let mut mailbox = self.mailbox.lock().unwrap();
        let mut channels = self.channels.lock().unwrap();
        let out = {
            let mut cx = ChannelsCtx { store: &mut store, mailbox: &mut mailbox, host: &mut host };
            f(&mut channels, &mut cx)
        };
        let mut cx = Ctx { store: &mut store, host: &mut host };
        mailbox.run_scheduled(&mut cx);
        self.reserve_reviews(&store, &mut host);
        out
    }

    /// The channels' images (manager.ts channelAttachments): the store ACH-347's attachment routes
    /// save into, read here for a post and removed with its channel.
    fn channel_images(core: &Runtime) -> Attachments {
        Attachments { root: core.data_dir.join("channel-attachments"), runtime: Arc::new(super::dreams::SystemClock) }
    }

    /// manager.ts removeChannel: the channel (refused while members still work on its posts), then
    /// its images.
    pub async fn remove_channel(&self, core: &Runtime, id: &str) -> Result<(), MailError> {
        let id = self.with_channels(core, |channels, cx| {
            let id = js::string(Channels::get(cx.store, id)?.get("id"));
            channels.remove(cx, &id).map(|()| id)
        }).await?;
        if let Err(err) = Self::channel_images(core).remove(&id) { eprintln!("podcode-core: could not remove channel {id}'s images: {err}"); }
        Ok(())
    }

    /// manager.ts postToChannel: a send already made with this id (`sendId`, ACH-228) is answered
    /// with its post, before the images are looked at (the first send used them); else the images
    /// are resolved and the user posts, mentions found as TypeScript finds them.
    pub async fn post_as_user(&self, core: &Runtime, id: &str, body: &Value) -> Result<Value, MailError> {
        let given = send_id(body.get("sendId").unwrap_or(&Value::Null)).map(str::to_owned);
        let channel = {
            let store = core.store.lock().await;
            let channel = js::string(Channels::get(&store, id)?.get("id"));
            if let Some(taken) = given.as_deref().and_then(|g| Channels::user_post(&store, &channel, g)) { return Ok(taken); }
            channel
        };
        let images = Self::channel_images(core)
            .resolve(&channel, body.get("images").unwrap_or(&Value::Null))
            .map_err(|e| MailError { status: e.status, message: e.message })?;
        let images: Vec<Value> = images.into_iter().map(|i| json!({ "attachment": i.attachment, "path": i.path })).collect();
        let hints = body.get("mentionHints").and_then(Value::as_array).cloned().unwrap_or_default();
        self.with_channels(core, |channels, cx| {
            channels.post_as_user(cx, &channel, body.get("text"), body.get("mentions"), body.get("threadId"), &images, &hints, given.as_deref())
        }).await
    }

    /// manager.ts init(): the Mailbox recovers, then Channels, then queued mail goes (drainAll).
    pub async fn recover(&self, core: &Runtime) {
        self.with_mail(core, |mailbox, cx| mailbox.recover(cx)).await;
        self.with_channels(core, |channels, cx| channels.recover(cx)).await;
        self.with_mail(core, |mailbox, cx| mailbox.drain_all(cx)).await;
    }
}

// ---- paired mail (ACH-342; the routes ACH-355's server/coreClient.ts calls) -----------------------

/// What receivePaired decided under the Store lock, and the report to log after it.
enum Received {
    Done(&'static str),
    Delivered { reporter: String, request: String, report: Value, sent: Value },
}

impl Comms {
    /// manager.ts receivePaired: an answer from a paired Mac's agent to a message one of this Mac's
    /// agents sent it there, delivered as its own copy; `cancelled` for anything else, and the same
    /// message again changes nothing. A report on a delegation with an issue goes on its activity.
    pub async fn paired_receive(&self, core: &Runtime, issues: Option<Arc<Issues>>, machine: &Value, message: &Value) -> Result<&'static str, MailError> {
        let machine_id = js::string(jsjson::get(machine, "id"));
        let ns = |id: &str| format!("{machine_id}--{id}");
        let (Some(id), Some(from)) = (message.get("id").and_then(Value::as_str), message.get("fromAgentId").and_then(Value::as_str)) else { return Ok("cancelled") };
        let now = self.now();
        let received = self.with_mail(core, |mailbox, cx| -> Result<Received, MailError> {
            if cx.store.message_index(&ns(id)).is_some() { return Ok(Received::Done("delivered")); }
            let to = message.get("toAgentId").and_then(Value::as_str).and_then(split_peer_id).map(|(_, agent)| agent).unwrap_or("");
            let Some(agent) = cx.store.agent(to).cloned() else { return Ok(Received::Done("cancelled")) };
            let original = message.get("replyTo").and_then(Value::as_str).and_then(|r| cx.store.message_index(&ns(r))).map(|i| cx.store.messages()[i].clone());
            let Some(original) = original else { return Ok(Received::Done("cancelled")) };
            let agent_id = js::string(jsjson::get(&agent, "id"));
            if js::string(jsjson::get(&original, "fromAgentId")) != agent_id || js::string(jsjson::get(&original, "toAgentId")) != ns(from) { return Ok(Received::Done("cancelled")); }
            let text = message.get("text").and_then(Value::as_str).map(|t| js::slice_to(js::trim(t), 10_000).to_string()).unwrap_or_default();
            if text.is_empty() { return Ok(Received::Done("cancelled")); }
            let raw = message.get("report").filter(|r| js::truthy(Some(r)));
            let report = match raw {
                Some(r) if js::has(&original, "delegation")
                    && r.get("summary").is_some_and(Value::is_string)
                    && r.get("evidence").is_some_and(Value::is_string)
                    && r.get("outcome").and_then(Value::as_str).is_some_and(|o| ["passed", "failed", "blocked", "done"].contains(&o)) =>
                {
                    Some(json!({ "outcome": r["outcome"], "summary": js::clip(r["summary"].as_str().unwrap_or(""), 2000), "evidence": js::clip(r["evidence"].as_str().unwrap_or(""), 5000) }))
                }
                _ => None,
            };
            let from_name = js::clip(message.get("fromName").and_then(Value::as_str).unwrap_or("An agent"), 120);
            let mut copy = json!({ "id": ns(id), "conversationId": original["conversationId"], "replyTo": original["id"], "fromAgentId": ns(from), "fromName": from_name, "toAgentId": agent_id, "toName": agent["name"] });
            if let Some(report) = &report { js::set(&mut copy, "report", report.clone()); }
            for (k, v) in [("text", json!(text)), ("expectsReply", json!(message.get("expectsReply") == Some(&json!(true)))), ("ts", crate::wakeups::js_number(now)), ("status", json!("queued"))] { js::set(&mut copy, k, v); }
            let conversation_id = js::string(jsjson::get(&original, "conversationId"));
            let conversation = cx.store.conversation_index(&conversation_id).map(|i| cx.store.conversations()[i].clone())
                .unwrap_or_else(|| json!({ "id": original["conversationId"], "startedBy": agent_id, "messageLimit": 0, "stopped": false, "createdAt": crate::wakeups::js_number(now) }));
            let sent = mailbox.copy(cx, copy, conversation, true)?;
            Ok(match report {
                Some(report) => Received::Delivered { reporter: ns(from), request: js::string(jsjson::get(&original, "id")), report, sent },
                None => Received::Done("delivered"),
            })
        }).await?;
        match received {
            Received::Done(answer) => Ok(answer),
            Received::Delivered { reporter, request, report, sent } => {
                self.log_report(core, issues, &reporter, &request, &report, &sent, now).await?;
                Ok("delivered")
            }
        }
    }

    /// manager.ts logReportOnIssue for a paired report: the issue its delegation names gets the report
    /// on its activity, and the SuperAgent's view goes out. The verdict part never applies: the
    /// reporter is a paired Mac's agent, never this Mac's reviewer (ACH-D145, limit 3).
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn log_report(&self, core: &Runtime, issues: Option<Arc<Issues>>, reporter: &str, request: &str, report: &Value, sent: &Value, now: f64) -> Result<(), MailError> {
        let issue = {
            let store = core.store.lock().await;
            store.message_index(request).and_then(|i| store.messages()[i].get("delegation").and_then(|d| d.get("issue")).and_then(|i| i.get("id")).cloned())
        };
        let Some(issue) = issue.and_then(|i| i.as_str().map(str::to_string)) else { return Ok(()) };
        // Without the SuperStore live this cannot be recorded: refused, so the mail waits there.
        let Some(issues) = issues else { return Err(MailError { status: 503, message: "The issues are not live in the core yet.".into() }) };
        let mut fields = Map::new();
        fields.insert("activityText".into(), json!(format!("Reported {}: {}", js::string(jsjson::get(report, "outcome")), js::clip(&js::string(jsjson::get(report, "summary")), 300))));
        fields.insert("activityRef".into(), json!(format!("report:{}", js::string(jsjson::get(sent, "id")))));
        match issues.store.update_issue(&issue, &Patch::from_json(&fields), now, &Actor::Agent(reporter.to_string())) {
            Ok(_) => {
                // publishSuper, not only the view: the feed listeners run, so the project's lead and the
                // SuperAgent hear of the report at once (ACH-568).
                let _ = issues.publish(core).await;
                Ok(())
            }
            Err(e) if e.status == 404 => Ok(()),
            Err(e) => Err(MailError { status: e.status, message: e.message }),
        }
    }

    /// manager.ts pairedStatus: how a message this Mac's agent sent a paired Mac's agent is doing there.
    pub async fn paired_status(&self, core: &Runtime, machine: &Value, message: &Value) {
        let Some(id) = message.get("id").and_then(Value::as_str) else { return };
        let id = format!("{}--{id}", js::string(jsjson::get(machine, "id")));
        let status = js::string(jsjson::get(message, "status"));
        let error = message.get("error").cloned();
        self.with_mail(core, |mailbox, cx| mailbox.mirror(cx, &id, &status, error.as_ref())).await;
    }

    /// manager.ts peerMessage: a message from an agent on a paired device.
    /// ACH-D145 limit 1: the SuperAgent takes no messages from another machine. The TypeScript lane
    /// refuses them before it calls this (remoteServer.ts frameRemoteMessage); the core holds to it too.
    pub async fn peer_message(&self, core: &Runtime, device: &str, input: &Value) -> Result<Value, MailError> {
        self.with_mail(core, |mailbox, cx| {
            let to = js::string(jsjson::get(input, "toAgentId"));
            if cx.store.agent(&to).is_some_and(|a| js::is(a, "role", "super")) {
                return Err(MailError { status: 403, message: "The SuperAgent takes messages only from agents on its own machine.".into() });
            }
            mailbox.receive_from_peer(cx, device, input)
        }).await
    }

    /// manager.ts peerPending: what this Mac's agents answered and the device has not collected.
    pub async fn peer_pending(&self, core: &Runtime, device: &str) -> Vec<Value> {
        self.with_mail(core, |mailbox, cx| mailbox.pending_for(cx, device)).await
    }

    /// manager.ts peerCollected.
    pub async fn peer_collected(&self, core: &Runtime, device: &str, id: &str, status: &str) -> Result<Value, MailError> {
        self.with_mail(core, |mailbox, cx| mailbox.collected(cx, device, id, status == "delivered")).await
    }

    /// manager.ts peerDeviceRevoked: the device was removed, so what still waits for its agents, and
    /// what they sent that has not started, is cancelled.
    pub async fn peer_revoked(&self, core: &Runtime, device: &str) {
        self.with_mail(core, |mailbox, cx| mailbox.cancel_for_device(cx, device)).await
    }
}

/// manager.ts as the Mailbox's and Channels' host, under core=rust.
pub struct CoreHost<'a> {
    batch: Option<super::peer_writes::Batch<'a>>,
    core: &'a Runtime,
    turns: Arc<dyn TurnHost>,
    issues: Option<Arc<Issues>>,
    /// Messages queued under this command, for the issue tools' named-review reservations (ACH-363):
    /// handed to them once the Mailbox lets go of the Store.
    queued: Vec<Value>,
    /// What a user's channel post can mention; set for Channels' commands only.
    lookup: Option<Lookup>,
}

/// attachments.adopt for each of a channel post's images (`{attachment, path}`): a copy in the
/// agent's own attachments folder under the same id, and the image again with that copy's path. A
/// copy already there is this same image, delivered before.
fn adopt_images(data_dir: &std::path::Path, agent: &str, images: &[Value]) -> Result<Vec<Value>, String> {
    if images.is_empty() { return Ok(Vec::new()); }
    let own = Attachments { root: data_dir.join("attachments"), runtime: Arc::new(super::dreams::SystemClock) };
    images.iter().map(|image| {
        let resolved = serde_json::from_value(image.clone()).map_err(|e| e.to_string())?;
        let adopted = own.adopt(agent, &resolved).map_err(|e| e.message)?;
        serde_json::to_value(adopted).map_err(|e| e.to_string())
    }).collect()
}

/// A mention needs four fields, even when the issue has a long activity history.
fn mention_records(store: &podcode_core::superstore::SuperStore) -> Vec<podcode_core::prompts::mentions::MentionIssue> {
    let Ok(issues) = store.issue_snapshot() else { return Vec::new() };
    issues.iter().map(|issue| {
        let text = |key: &str| issue.get(key).and_then(Value::as_str).unwrap_or_default().to_owned();
        podcode_core::prompts::mentions::MentionIssue {
            key: text("key"), title: text("title"), status: text("status"),
            project_id: issue.get("projectId").and_then(Value::as_str).map(str::to_owned),
        }
    }).collect()
}

/// manager.ts mentionLookup's agents and projects, as the Store has them when the command runs.
struct Lookup {
    agents: Vec<MentionAgent>,
    projects: Vec<MentionProject>,
}

impl Lookup {
    fn of(store: &Store) -> Lookup {
        Lookup { agents: store.agents().map(MentionAgent::from_record).collect(), projects: store.projects().map(MentionProject::from_record).collect() }
    }
}

/// manager.ts urgentFrom (ACH-149): mail from the SuperAgent, from a lead of one of the agent's
/// projects, or from the lead of an issue it holds or reviews (the project's live lead, or the
/// batch's) reaches it inside its turn. Never the SuperAgent's own, never from itself, never from a
/// sender the user stopped.
pub fn urgent_from(store: &Store, issues: &[Map<String, Value>], agent: &str, from: &str) -> bool {
    let Some(record) = store.agent(agent) else { return false };
    if js::is(record, "role", "super") || from == agent { return false; }
    let super_id = store.agents().find(|a| js::is(a, "role", "super")).map(|a| js::string(jsjson::get(a, "id")));
    if super_id.as_deref() == Some(from) { return true; }
    let Some(sender) = store.agent(from) else { return false };
    if js::has(sender, "stoppedByUser") { return false; }
    let ids: Vec<String> = record.get("projectIds").and_then(Value::as_array).map(|ids| ids.iter().filter_map(|v| v.as_str().map(str::to_string)).collect()).unwrap_or_default();
    if ids.iter().filter_map(|p| store.project(p)).any(|p| js::is(p, "leadId", from)) { return true; }
    let lead_for = |issue: &Map<String, Value>| -> Option<String> {
        let project = issue.get("projectId").and_then(Value::as_str).and_then(|p| store.project(p))?;
        let lead = project.get("leadId").and_then(Value::as_str).and_then(|l| store.agent(l))?;
        (!js::has(lead, "stoppedByUser")).then(|| js::string(jsjson::get(lead, "id")))
    };
    issues.iter().any(|i| {
        let holds = i.get("claim").and_then(|c| c.get("agentId")).and_then(Value::as_str) == Some(agent) || i.get("review").and_then(|r| r.get("agentId")).and_then(Value::as_str) == Some(agent);
        holds && (lead_for(i).as_deref() == Some(from) || i.get("batch").and_then(|b| b.get("leadId")).and_then(Value::as_str) == Some(from))
    })
}

/// An event to every window, through the core hub.
pub fn emit(core: &Runtime, value: Value) {
    match ServerEvent::parse(value) {
        Ok(event) => core.hub.broadcast(&event, None, Audience::All),
        Err(why) => eprintln!("podcode-core: comms event not sent: {why}"),
    }
}

impl CoreHost<'_> {
    fn emit(&mut self, value: Value) {
        if let Some(batch) = &mut self.batch { batch.event(value); } else { emit(self.core, value); }
    }

    /// manager.ts publishMessage: the message on its channel post, a `peer` entry for each party (only
    /// the recipient for channel mail), their queued counts and the recipient's unread mark, then the
    /// `message` event.
    fn publish_message(&mut self, store: &mut Store, message: &Value) {
        Channels::message_changed(store, self, message);
        Channels::message_delivering(store, self, message);
        let to = js::string(jsjson::get(message, "toAgentId"));
        let parties: Vec<String> = if js::has(message, "channelId") { vec![to.clone()] } else { vec![js::string(jsjson::get(message, "fromAgentId")), to.clone()] };
        for id in parties {
            if store.agent(&id).is_none() { continue; }
            let draft = json!({ "id": format!("peer:{}", js::string(jsjson::get(message, "id"))), "kind": "peer", "text": message.get("text").cloned().unwrap_or(Value::Null), "peer": message, "ts": message.get("ts").cloned().unwrap_or(Value::Null) });
            if let Some(batch) = &mut self.batch {
                batch.append(&id, super::entries::prepare(&id, draft, super::entries::now()));
            } else if let Err(err) = super::entries::add_entry(self.core, store, &id, draft, super::entries::now()) { eprintln!("podcode-core: could not write {id}'s transcript: {err}"); }
            let queued = self.turns.queued_user_tasks(&id) + store.pending_mail(&id);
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

/// Only autonomous SuperAgent conversations can be held. User work always goes through.
pub(super) fn held_mail(store: &Store, issues: Option<&Issues>) -> Option<(usize, &'static str)> {
    let id = store.agents().find(|a| a["role"] == "super")?["id"].as_str()?;
    if !store.messages().iter().any(|m| m["status"] == "queued" && m["toAgentId"] == id) { return None; }
    let reason = super::wakeups::mail_hold(store, issues)?;
    let count = autonomous_pending(store, id);
    (count > 0).then_some((count, reason))
}

pub(super) fn autonomous_pending(store: &Store, id: &str) -> usize {
    let user_started: std::collections::HashSet<_> = store.conversations().iter()
        .filter(|c| c["userStarted"] == true).filter_map(|c| c["id"].as_str()).collect();
    store.messages().iter().filter(|m| m["status"] == "queued" && m["toAgentId"] == id)
        .filter(|m| !m["conversationId"].as_str().is_some_and(|c| user_started.contains(c))).count()
}

impl Delivery for CoreHost<'_> {
    fn hold(&mut self, store: &Store, agent: &str, message: &Value, conversation: &Value) -> Option<String> {
        if conversation["userStarted"] == true || store.agent(agent)?["role"] != "super" { return None; }
        let reason = super::wakeups::mail_hold(store, self.issues.as_deref()).map(String::from);
        // manager.ts's hold: the watcher hears of it (noteHeld), to tell it in the next update (ACH-576).
        if let (Some(why), Some(issues)) = (&reason, &self.issues) { issues.note_held(&js::string(message.get("id")), why); }
        reason
    }
    fn ready(&mut self, agent: &str) -> bool { self.turns.ready(agent) }
    fn send(&mut self, agent: &str, text: &str, task: Value) -> Result<(), String> { self.turns.send(agent, text, task) }
    fn changed(&mut self, store: &mut Store, message: &Value) { self.publish_message(store, message); }
    fn conversation_changed(&mut self, conversation: &Value) { self.emit(json!({ "type": "conversation", "conversation": conversation })); }
    fn in_channel(&mut self, store: &Store, channel: &str, agent: &str) -> bool { Channels::is_member(store, channel, agent) }
    fn channel_prompt(&mut self, store: &Store, message: &Value) -> Option<String> { Some(Channels::mention_prompt(store, message)) }
    /// manager.ts issueNews (ACH-175): mail about issues that moved after it was written says so.
    fn issue_news(&mut self, message: &Value, keys: &[String]) -> Option<String> {
        let issues: Vec<Value> = self.issues.as_ref()?.store.issues().ok()?.into_iter().map(Value::Object).collect();
        crate::state::texts::issue_news_line(keys, message.get("ts").and_then(Value::as_f64).unwrap_or(0.0), &issues)
    }
    fn user_turn(&mut self, agent: &str) -> bool { self.turns.user_turn(agent) }
    fn answers_beside(&self) -> bool { self.turns.answers_beside() }
    fn side(&mut self, agent: &str, message: &Value, prompt: &str) -> bool { self.turns.side(agent, message, prompt) }
    fn side_settled(&mut self, agent: &str, message: &Value, reply: Option<&Value>, reason: Option<&str>) { self.turns.side_settled(agent, message, reply, reason) }
    fn urgent(&mut self, agent: &str, message: &Value) -> bool { self.turns.urgent(agent, &js::string(jsjson::get(message, "fromAgentId"))) }
    /// manager.ts urgentFrom (ACH-149): mail from the SuperAgent, from a lead of one of the agent's
    /// projects, or from the lead of an issue it holds or reviews, reaches it inside its turn.
    fn urgent_in(&mut self, store: &Store, agent: &str, message: &Value) -> bool {
        let issues = self.issues.as_ref().and_then(|i| i.store.issue_snapshot().ok()).unwrap_or_default();
        urgent_from(store, &issues, agent, &js::string(jsjson::get(message, "fromAgentId")))
    }
    fn queued(&mut self, message: &Value) { self.queued.push(message.clone()); }
}

impl ChannelHost for CoreHost<'_> {
    fn broadcast(&mut self, event: Value) { self.emit(event); }
    /// manager.ts's Channels host: each recipient gets its own copy of the post's images, so its
    /// transcript shows them and they outlive the channel (ACH-558).
    fn start_user_task(&mut self, agent: &str, text: &str, prompt: &str, task: Value, channel: Value, images: &[Value], mentions: Option<&Value>) -> Result<(), String> {
        let own = adopt_images(&self.core.data_dir, agent, images)?;
        self.turns.start_user_task(agent, text, prompt, task, channel, &own, mentions)
    }
    fn user_task_runs_at_once(&mut self, agent: &str) -> bool { !self.turns.busy(agent) }
    /// channels.ts postAsUser: findMentions in a channel over the mention lookup, with the
    /// composer's hints (parseHints, as manager.ts takes them) aligned to the text.
    /// channels.ts mentionPrompt's note (ACH-346): mentionContext over the post's mentions, with the
    /// mention lookup (agents, projects, issues) and role names, as a channel's.
    fn mention_context(&mut self, mentions: &[Value], text: &str) -> Option<String> {
        use podcode_core::prompts::mentions::{mention_context, role_name, ContextLookup, MentionRef};
        let lookup = self.lookup.as_ref()?;
        let refs: Vec<MentionRef> = mentions.iter().filter_map(MentionRef::from_json).collect();
        let issues = self.mention_issues();
        Some(mention_context(&refs, ContextLookup { agents: &lookup.agents, projects: &lookup.projects, issues: &issues, role_name: Some(role_name), channel: true }, text))
    }
    fn find_mentions(&mut self, text: &str, hints: &[Value]) -> Vec<Value> {
        let Some(lookup) = &self.lookup else { return Vec::new() };
        let hints = align_hints(text, &parse_hints(&Value::Array(hints.to_vec())));
        find_mentions(text, FindOptions { agents: &lookup.agents, projects: &lookup.projects, channel: true, hints: &hints }).iter().map(|m| m.to_json()).collect()
    }
}

impl CoreHost<'_> {
    /// The issues a mention can name (mentionLookup's issues): the SuperStore's, when it is up.
    fn mention_issues(&self) -> Vec<podcode_core::prompts::mentions::MentionIssue> {
        let Some(issues) = self.issues.as_ref() else { return Vec::new() };
        mention_records(&issues.store)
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

/// The paired-mail routes (server/coreClient.ts CORE_MAIL_ROUTES), outside the TypeScript lane.
pub const PAIRED_RECEIVE: &str = "/api/core/paired-mail/receive";
pub const PAIRED_STATUS: &str = "/api/core/paired-mail/status";
pub const PEER_MESSAGE: &str = "/api/core/peer-message";
pub const PEER_PENDING: &str = "/api/core/peer-pending";
pub const PEER_COLLECTED: &str = "/api/core/peer-collected";
/// A paired device was revoked (ACH-420): what waits for its agents is cancelled.
pub const PEER_REVOKED: &str = "/api/core/peer-revoked";
/// Every message the Store holds, for TypeScript's reads under core=rust (server/coreReads.ts, ACH-410):
/// the snapshot carries only the last 500, and the Work rows look through all of them.
pub const MESSAGES: &str = "/api/core/messages";
/// The agents' tool calls (comms_tools.rs); an open route: the bearer token says who calls.
pub const COMMS: &str = "/api/comms";

/// An answer as Express's res.json sends it: JSON.stringify's bytes (a whole-number f64 is `1`, not `1.0`).
fn json_answer(status: StatusCode, body: &Value) -> Response<Body> {
    full(status, "application/json; charset=utf-8", jsjson::to_string(body))
}

fn mail_answer(result: Result<Value, MailError>) -> Response<Body> {
    match result {
        Ok(value) => json_answer(StatusCode::OK, &value),
        Err(e) => json_answer(StatusCode::from_u16(e.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR), &json!({ "error": e.message })),
    }
}

/// A 201 with the value, or the refusal.
fn created(result: Result<Value, MailError>) -> Response<Body> {
    match result {
        Ok(value) => json_answer(StatusCode::CREATED, &value),
        Err(e) => mail_answer(Err(e)),
    }
}

/// Express's `res.status(204).end()`: no body and no content type.
fn no_content() -> Response<Body> {
    let empty = http_body_util::Empty::new().map_err(|never| match never {}).boxed_unsync();
    Response::builder().status(StatusCode::NO_CONTENT).body(empty).expect("a 204")
}

/// The route's `:id`.
fn id_param(req: &CoreRequest) -> String { req.params.get("id").cloned().unwrap_or_default() }

/// channels.ts posts(id): the newest 300 posts, with the roots of their threads.
const POSTS_SHOWN: usize = 300;

/// A JSON body (2 MB at most, as Express's json limit), or {} when there is none.
async fn body(req: hyper::Request<hyper::body::Incoming>) -> Result<Value, Response<Body>> {
    let bytes = match http_body_util::Limited::new(req.into_body(), 2 * 1024 * 1024).collect().await {
        Ok(c) => c.to_bytes(),
        Err(_) => return Err(json_answer(StatusCode::PAYLOAD_TOO_LARGE, &json!({ "error": "That upload is too large." }))),
    };
    if bytes.is_empty() { return Ok(json!({})); }
    serde_json::from_slice(&bytes).map_err(|e| json_answer(StatusCode::BAD_REQUEST, &json!({ "error": e.to_string() })))
}

/// The query's `deviceId`, decoded.
fn device_of(req: &hyper::Request<hyper::body::Incoming>) -> String {
    req.uri().query().unwrap_or("").split('&').find_map(|p| p.strip_prefix("deviceId=")).map(percent_decode).unwrap_or_default()
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let hex = (bytes[i] == b'%' && i + 2 < bytes.len()).then(|| std::str::from_utf8(&bytes[i + 1..i + 3]).ok().and_then(|h| u8::from_str_radix(h, 16).ok())).flatten();
        match hex {
            Some(b) => { out.push(b); i += 3; }
            None => { out.push(if bytes[i] == b'+' { b' ' } else { bytes[i] }); i += 1; }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

type MailOp = fn(Arc<Runtime>, Arc<Comms>, Option<Arc<Issues>>, CoreRequest) -> std::pin::Pin<Box<dyn std::future::Future<Output = Response<Body>> + Send>>;

impl CommsService {
    fn route(&self, router: &mut CoreRouter, method: Method, pattern: &str, op: MailOp) -> Result<(), String> {
        let cell = self.comms.clone();
        let issues = self.issues.clone();
        let handler: Handler = Arc::new(move |r: CoreRequest| {
            let (cell, issues) = (cell.clone(), issues.clone());
            Box::pin(async move {
                let Some((core, comms)) = cell.get().cloned() else { return super::router::not_ported() };
                op(core, comms, issues.issues(), r).await
            })
        });
        router.register(method, pattern, handler)
    }
}

impl Service for CommsService {
    fn name(&self) -> &'static str { "comms" }

    fn routes(&self, router: &mut CoreRouter) -> Result<(), String> {
        self.route(router, Method::POST, COMMS, |core, comms, issues, req| Box::pin(async move {
            let token = req.req.headers().get(hyper::header::AUTHORIZATION).and_then(|v| v.to_str().ok()).and_then(|a| a.strip_prefix("Bearer ")).unwrap_or("").to_string();
            let b = match body(req.req).await { Ok(b) => b, Err(r) => return r };
            mail_answer(comms.comms_call(&core, issues, &token, &b["tool"], &b["args"]).await)
        }))?;
        self.route(router, Method::POST, PAIRED_RECEIVE, |core, comms, issues, req| Box::pin(async move {
            let b = match body(req.req).await { Ok(b) => b, Err(r) => return r };
            match comms.paired_receive(&core, issues, &b["machine"], &b["message"]).await {
                Ok(result) => json_answer(StatusCode::OK, &json!({ "result": result })),
                Err(e) => mail_answer(Err(e)),
            }
        }))?;
        self.route(router, Method::POST, PAIRED_STATUS, |core, comms, _, req| Box::pin(async move {
            let b = match body(req.req).await { Ok(b) => b, Err(r) => return r };
            comms.paired_status(&core, &b["machine"], &b["message"]).await;
            full(StatusCode::NO_CONTENT, "text/plain; charset=utf-8", "")
        }))?;
        self.route(router, Method::POST, PEER_MESSAGE, |core, comms, _, req| Box::pin(async move {
            let b = match body(req.req).await { Ok(b) => b, Err(r) => return r };
            mail_answer(comms.peer_message(&core, &js::string(jsjson::get(&b, "deviceId")), &b["message"]).await)
        }))?;
        self.route(router, Method::GET, MESSAGES, |core, _, _, _req| Box::pin(async move {
            let messages = core.store.lock().await.messages().to_vec();
            json_answer(StatusCode::OK, &Value::Array(messages))
        }))?;
        self.route(router, Method::GET, PEER_PENDING, |core, comms, _, req| Box::pin(async move {
            let device = device_of(&req.req);
            json_answer(StatusCode::OK, &Value::Array(comms.peer_pending(&core, &device).await))
        }))?;
        self.route(router, Method::POST, PEER_COLLECTED, |core, comms, _, req| Box::pin(async move {
            let b = match body(req.req).await { Ok(b) => b, Err(r) => return r };
            mail_answer(comms.peer_collected(&core, &js::string(jsjson::get(&b, "deviceId")), &js::string(jsjson::get(&b, "id")), &js::string(jsjson::get(&b, "status"))).await)
        }))?;
        self.route(router, Method::POST, PEER_REVOKED, |core, comms, _, req| Box::pin(async move {
            let b = match body(req.req).await { Ok(b) => b, Err(r) => return r };
            comms.peer_revoked(&core, &js::string(jsjson::get(&b, "deviceId"))).await;
            full(StatusCode::NO_CONTENT, "text/plain; charset=utf-8", "")
        }))?;
        // The user's channel routes, as server/app.ts has them.
        self.route(router, Method::POST, "/api/channels", |core, comms, _, req| Box::pin(async move {
            let b = match body(req.req).await { Ok(b) => b, Err(r) => return r };
            created(comms.with_channels(&core, |channels, cx| channels.create(cx, &b)).await)
        }))?;
        self.route(router, Method::PATCH, "/api/channels/:id", |core, comms, _, req| Box::pin(async move {
            let id = id_param(&req);
            let b = match body(req.req).await { Ok(b) => b, Err(r) => return r };
            mail_answer(comms.with_channels(&core, |channels, cx| channels.update(cx, &id, &b)).await)
        }))?;
        self.route(router, Method::DELETE, "/api/channels/:id", |core, comms, _, req| Box::pin(async move {
            match comms.remove_channel(&core, &id_param(&req)).await {
                Ok(()) => no_content(),
                Err(e) => mail_answer(Err(e)),
            }
        }))?;
        self.route(router, Method::GET, "/api/channels/:id/posts", |core, _, _, req| Box::pin(async move {
            let posts = Channels::posts(&*core.store.lock().await, &id_param(&req), POSTS_SHOWN);
            mail_answer(posts.map(Value::Array))
        }))?;
        self.route(router, Method::POST, "/api/channels/:id/posts", |core, comms, _, req| Box::pin(async move {
            let id = id_param(&req);
            let b = match body(req.req).await { Ok(b) => b, Err(r) => return r };
            created(comms.post_as_user(&core, &id, &b).await)
        }))?;
        self.route(router, Method::POST, "/api/channels/:id/seen", |core, comms, _, req| Box::pin(async move {
            let id = id_param(&req);
            mail_answer(comms.with_channels(&core, |channels, cx| channels.seen(cx, &id)).await.map(|()| json!({ "ok": true })))
        }))
    }

    fn start(&self, core: Arc<Runtime>) {
        let comms = Arc::new(Comms::default());
        comms.set_issues(self.issues.clone());
        let _ = self.comms.set((core.clone(), comms.clone()));
        core.presentation.set_comms(comms.clone(), self.issues.clone());
        let Ok(handle) = tokio::runtime::Handle::try_current() else { return };
        handle.spawn(async move { comms.recover(&core).await });
    }
}

#[cfg(test)]
#[path = "comms_tests.rs"]
mod tests;
