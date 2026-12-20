//! The Mailbox (ACH-270, R11a): a port of server/comms/mailbox.ts. Durable agent-to-agent mail with
//! one peer turn at a time per recipient: a message is delivered as a turn in the recipient's own
//! session, through the host ([`Delivery`], the callbacks manager.ts gives the TypeScript Mailbox).
//!
//! # Commands and the events they produce
//!
//! Every command takes a [`Ctx`]: the Store it changes and the host it tells. The events are the
//! host calls: `changed(message)` for each message a command adds or changes, and
//! `conversation_changed(conversation)` for each conversation; the host broadcasts them (PLAN.md
//! §2.5, C2). What the TypeScript schedules with `setImmediate` (the next drain) is queued here and
//! run by [`Mailbox::run_scheduled`], which the host calls after each command.
//!
//! | Command | Store writes | Events |
//! | --- | --- | --- |
//! | `send`, `reply`, `mention`, `delegate`, `report` | a message (and a new conversation) | `conversation_changed` for a new one, `changed` for each older message it replaces and for the message, `queued`; a drain of the recipient |
//! | `receive_from_peer` (fromPeer), `copy` | a message from or to a paired Mac (and its conversation) | as above |
//! | `drain` (also `run_scheduled`) | messages queued to delivering, or cancelled | `changed` for each, then `send` with the turn's prompt; side answers start (`side`) |
//! | `settle_side` | the message delivered, or queued again | `changed`, `side_settled`, and the answer as a send |
//! | `finish`, `supersede` | the turn's messages settled | `changed` for each |
//! | `take_urgent` | urgent mail delivered mid-turn | `changed` for each |
//! | `recover` | interrupted mail queued again or failed; old stops lifted | `changed` for each; state.json written |
//! | `stop`, `stop_conversation`, `forget` | conversations stopped, their mail cancelled | `conversation_changed`, `changed`; state.json written |
//! | `cancel_channel`, `cancel_for_device`, `collected`, `mirror` | mail cancelled or settled | `changed` for each |
//! | `take_side_answers` | side answers marked as told | none |
//! | `shutdown` | none | state.json written |
//!
//! Records are JSON values, in the TypeScript's key order; `undefined` keeps its key's place
//! (jsjson.rs). Known limits: a message or a root conversation dropped from the Store past its cap
//! (2,000 messages) while a turn still holds it is no longer changed by that turn's end, where the
//! TypeScript changes its detached copy; and `preparePrompt`'s time comes from the Mailbox clock.

use super::js::{self, has, is, set, str_of, string, truthy};
use super::jsjson::{get, undefined};
use super::store::Store;
use super::texts::{self, plain_mail, SIDE_DEFER};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet, VecDeque};

/// Side answers one agent may have running at once.
pub const SIDE_LIMIT: usize = 2;
/// Messages one turn may carry: the one that leads it, and others from other conversations.
pub const BATCH_LIMIT: usize = 4;

/// The host: what manager.ts gives the TypeScript Mailbox (Delivery, manager.ts ~529-560).
pub trait Delivery {
    /// The agent can start a peer turn now (no running or queued user work).
    fn ready(&mut self, agent: &str) -> bool;
    /// Starts a turn with this prompt; an error ends the delivery as failed.
    fn send(&mut self, agent: &str, text: &str, task: Value) -> Result<(), String>;
    /// A message was added or changed. The Store is the host's to change too (manager.ts mirrors
    /// the message on its channel post here: Channels::message_changed).
    fn changed(&mut self, store: &mut Store, message: &Value);
    fn conversation_changed(&mut self, conversation: &Value);
    /// Is the agent a member of the channel? Membership lets members reach each other.
    fn in_channel(&mut self, _store: &Store, _channel: &str, _agent: &str) -> bool { false }
    /// The turn prompt for a channel message (Channels::mention_prompt); None for the plain one.
    fn channel_prompt(&mut self, _store: &Store, _message: &Value) -> Option<String> { None }
    /// Why this message may not start a turn yet, or None.
    fn hold(&mut self, _store: &Store, _agent: &str, _message: &Value, _conversation: &Value) -> Option<String> { None }
    /// The agent is in a turn the user gave it.
    fn user_turn(&mut self, _agent: &str) -> bool { false }
    /// Whether the host answers beside a running turn at all (the TypeScript `side` being given).
    fn answers_beside(&self) -> bool { false }
    /// Starts a side answer; false when it cannot now. The host settles it with `settle_side`.
    fn side(&mut self, _agent: &str, _message: &Value, _prompt: &str) -> bool { false }
    fn side_settled(&mut self, _agent: &str, _message: &Value, _reply: Option<&Value>, _reason: Option<&str>) {}
    /// Mail the recipient must see inside its running turn.
    fn urgent(&mut self, _agent: &str, _message: &Value) -> bool { false }
    /// [`Delivery::urgent`] with the Store in hand (manager.ts urgentFrom reads the agents, the
    /// projects' leads and the issues they hold); by default the plain answer.
    fn urgent_in(&mut self, _store: &Store, agent: &str, message: &Value) -> bool { self.urgent(agent, message) }
    /// One line for mail about issues that moved after it was written, or None.
    fn issue_news(&mut self, _message: &Value, _keys: &[String]) -> Option<String> { None }
    /// A new message was queued.
    fn queued(&mut self, _message: &Value) {}
}

/// What a command works on.
pub struct Ctx<'a> {
    pub store: &'a mut Store,
    pub host: &'a mut dyn Delivery,
}

/// A refusal, as the TypeScript's HttpError: the status and the text the caller is shown.
#[derive(Debug, Clone, PartialEq)]
pub struct MailError {
    pub status: u16,
    pub message: String,
}

fn err<T>(status: u16, message: impl Into<String>) -> Result<T, MailError> { Err(MailError { status, message: message.into() }) }

pub struct SideAnswer {
    pub ok: bool,
    pub text: String,
    pub error: Option<String>,
}

/// mailbox.ts Metadata: delegation, report, channelId, postId, side, stop, in the caller's order.
pub type Metadata = Map<String, Value>;

/// The project codes an issue key in mail may carry: the no-project code, then each project's.
pub fn issue_codes(store: &Store) -> Vec<String> {
    let mut codes = vec![texts::NO_PROJECT_CODE.to_string()];
    codes.extend(store.projects().filter(|p| has(p, "code")).map(|p| string(get(p, "code"))));
    codes
}

/// shared/remote.ts splitPeerId: `remote:<device>:<agent>`.
pub fn split_peer_id(id: &str) -> Option<(&str, &str)> {
    let rest = id.strip_prefix("remote:")?;
    let at = rest.find(':')?;
    if at == 0 || at == rest.len() - 1 { return None; }
    Some((&rest[..at], &rest[at + 1..]))
}
pub fn is_peer_id(id: &str) -> bool { split_peer_id(id).is_some() }
pub fn peer_id(device: &str, agent: &str) -> String { format!("remote:{device}:{agent}") }

/// shared/machines.ts isRemoteId: `mach_<8 hex>--<id>`.
pub fn is_remote_id(id: &str) -> bool {
    let Some(rest) = id.strip_prefix("mach_") else { return false };
    let hex = rest.get(..8).unwrap_or("");
    hex.len() == 8 && hex.chars().all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c)) && rest[8..].strip_prefix("--").map(|r| !r.is_empty()).unwrap_or(false)
}

fn id_of(v: &Value) -> String { string(get(v, "id")) }
fn field(v: &Value, key: &str) -> String { str_of(v, key).unwrap_or("").to_string() }
fn status_is(v: &Value, s: &str) -> bool { is(v, "status", s) }
fn all_projects(a: &Value) -> bool { matches!(a.get("projectIds"), Some(Value::Null)) }
fn project_ids(a: &Value) -> Vec<String> {
    get(a, "projectIds").and_then(Value::as_array).map(|ids| ids.iter().filter_map(|i| i.as_str().map(String::from)).collect()).unwrap_or_default()
}
pub(crate) fn shares_project(a: &Value, b: &Value) -> bool {
    if all_projects(a) || all_projects(b) { return true; }
    let theirs = project_ids(b);
    project_ids(a).iter().any(|id| theirs.contains(id))
}
/// JavaScript's Math.round.
fn round(x: f64) -> f64 { (x + 0.5).floor() }

/// The mail, with what lives only while PodCode runs: the turns under way and who is stopped.
pub struct Mailbox {
    /// The peer message each agent is handling right now, by id.
    active: HashMap<String, String>,
    /// Messages from other conversations delivered in the same turn as the active one, by recipient.
    companions: HashMap<String, Vec<String>>,
    /// The conversation an agent's current user task started, so its sends share one budget. The
    /// Store's copy wins while it has one.
    roots: HashMap<String, Value>,
    stopped_agents: HashSet<String>,
    closed: bool,
    /// Messages being answered beside a running turn, by recipient.
    sides: HashMap<String, HashSet<String>>,
    /// Messages a side answer could not settle: they wait for the recipient's own turn.
    side_tried: HashSet<String>,
    /// What a sender should know about the receipt it is given, by message id. Read once.
    notes: HashMap<String, String>,
    /// Drains to run next (the TypeScript's setImmediate), in order.
    scheduled: VecDeque<String>,
    now: Box<dyn Fn() -> f64 + Send>,
    new_id: Box<dyn FnMut() -> String + Send>,
}

impl Mailbox {
    /// `now` is the clock in ms since the epoch (Date.now), `new_id` makes ids (randomUUID).
    pub fn new(now: Box<dyn Fn() -> f64 + Send>, new_id: Box<dyn FnMut() -> String + Send>) -> Mailbox {
        Mailbox {
            active: HashMap::new(), companions: HashMap::new(), roots: HashMap::new(), stopped_agents: HashSet::new(), closed: false,
            sides: HashMap::new(), side_tried: HashSet::new(), notes: HashMap::new(), scheduled: VecDeque::new(), now, new_id,
        }
    }

    /// Runs the drains commands scheduled, and those they schedule, until none is left.
    pub fn run_scheduled(&mut self, cx: &mut Ctx) {
        while let Some(id) = self.scheduled.pop_front() { self.drain(cx, &id); }
    }

    fn publish(cx: &mut Ctx, i: usize) {
        cx.store.save();
        let message = cx.store.messages()[i].clone();
        cx.host.changed(cx.store, &message);
    }

    /// An id for a new record (randomUUID); Channels takes its ids here too.
    pub fn new_id(&mut self) -> String { (self.new_id)() }
    /// The clock (Date.now), shared with Channels.
    pub fn now(&self) -> f64 { (self.now)() }

    fn flush(cx: &mut Ctx) {
        if let Err(e) = cx.store.flush() { eprintln!("[mail] could not write state.json: {e}"); }
    }

    fn agent(cx: &Ctx, id: &str) -> Result<Value, MailError> {
        cx.store.agent(id).cloned().ok_or(MailError { status: 404, message: "Agent not found.".into() })
    }

    fn known_sender(cx: &Ctx, id: &str) -> bool { cx.store.has_agent(id) || is_peer_id(id) || is_remote_id(id) }

    fn conversation(cx: &Ctx, id: Option<&str>) -> Option<Value> {
        let id = id?;
        cx.store.conversation_index(id).map(|i| cx.store.conversations()[i].clone())
    }

    fn message(cx: &Ctx, id: Option<&str>) -> Option<Value> {
        let id = id?;
        cx.store.message_index(id).map(|i| cx.store.messages()[i].clone())
    }

    /// After a restart: queued mail stays queued, mail that was being handled is delivered once more
    /// (marked redelivered), or fails when it already was; stops from earlier builds are lifted.
    pub fn recover(&mut self, cx: &mut Ctx) {
        for i in 0..cx.store.messages().len() {
            let m = &mut cx.store.messages_mut()[i];
            if !status_is(m, "delivering") { continue; }
            if !has(m, "redelivered") {
                set(m, "status", json!("queued"));
                set(m, "redelivered", json!(true));
            } else {
                set(m, "status", json!("failed"));
                set(m, "error", json!("PodCode restarted twice while this was being handled. Ask the agent to send it again."));
            }
            let message = cx.store.messages()[i].clone();
            cx.host.changed(cx.store, &message);
        }
        let cancelled: HashSet<String> = cx.store.messages().iter().filter(|m| status_is(m, "cancelled")).map(|m| field(m, "conversationId")).collect();
        for c in cx.store.conversations_mut() {
            if has(c, "stopped") && !has(c, "stoppedBy") && !cancelled.contains(&id_of(c)) { set(c, "stopped", json!(false)); }
        }
        Self::flush(cx);
    }

    /// Start queued mail for every recipient that can take it (after a restart).
    pub fn drain_all(&mut self, cx: &mut Ctx) {
        let mut ids: Vec<String> = Vec::new();
        for m in cx.store.messages() {
            let to = field(m, "toAgentId");
            if status_is(m, "queued") && !ids.contains(&to) { ids.push(to); }
        }
        for id in ids { self.drain(cx, &id); }
    }

    /// Whether `id` sees `other` under the awareness setting, as list_agents shows it.
    pub fn sees(&self, cx: &Ctx, id: &str, other: &Value) -> Result<bool, MailError> {
        let source = Self::agent(cx, id)?;
        if is_remote_id(&field(other, "id")) {
            return Ok(all_projects(&source) || all_projects(other) || is(&source, "role", "super") || cx.store.settings().get("awareness").and_then(Value::as_str) != Some("off"));
        }
        Ok(Self::visible(cx, &source, other))
    }

    fn visible(cx: &Ctx, source: &Value, other: &Value) -> bool {
        if all_projects(source) || all_projects(other) || is(source, "role", "super") { return true; }
        if shares_project(source, other) { return true; }
        cx.store.settings().get("awareness").and_then(Value::as_str) == Some("all")
    }

    fn can_route(cx: &mut Ctx, from: &Value, to: &Value, reply_to: Option<&str>, channel: Option<&str>) -> bool {
        let (from_id, to_id) = (id_of(from), id_of(to));
        if let Some(original) = Self::message(cx, reply_to.filter(|r| !r.is_empty())) {
            if field(&original, "fromAgentId") == to_id && field(&original, "toAgentId") == from_id { return true; }
        }
        if let Some(ch) = channel.filter(|c| !c.is_empty()) { return cx.host.in_channel(cx.store, ch, &from_id) && cx.host.in_channel(cx.store, ch, &to_id); }
        Self::visible(cx, from, to)
    }

    /// What list_agents shows `id` about its teammates.
    pub fn teammates(&self, cx: &Ctx, id: &str) -> Result<Vec<Value>, MailError> {
        let source = Self::agent(cx, id)?;
        let share = truthy(cx.store.settings().get("shareActivity"));
        let mut out = Vec::new();
        for a in cx.store.agents() {
            if id_of(a) == id || !Self::visible(cx, &source, a) { continue; }
            let start = if all_projects(a) { None } else { project_ids(a).into_iter().next() };
            let project = start.as_deref().and_then(|s| cx.store.project(s));
            let others: Vec<Value> = project_ids(a).iter().skip(1).filter_map(|pid| cx.store.project(pid)).map(|p| json!({ "name": p.get("name").cloned().unwrap_or(undefined()), "path": p.get("path").cloned().unwrap_or(undefined()) })).collect();
            let mut t = Map::new();
            t.insert("id".into(), a.get("id").cloned().unwrap_or(undefined()));
            for k in ["name", "engine", "role", "status"] { t.insert(k.into(), a.get(k).cloned().unwrap_or(undefined())); }
            t.insert("project".into(), project.map(|p| json!({ "name": p.get("name").cloned().unwrap_or(undefined()), "path": p.get("path").cloned().unwrap_or(undefined()) })).unwrap_or(Value::Null));
            if !others.is_empty() { t.insert("alsoProjects".into(), Value::Array(others)); }
            t.insert("allProjects".into(), if all_projects(a) { json!(true) } else { undefined() });
            let worktree = get(a, "worktree");
            let nullish = |v: Option<&Value>| v.filter(|v| !v.is_null()).cloned();
            let workspace = nullish(worktree.and_then(|w| get(w, "cwd")))
                .or_else(|| nullish(project.and_then(|p| get(p, "path"))))
                .unwrap_or_else(|| if all_projects(a) { json!(podcode_core::prompts::instructions::no_project_folder(&string(get(a, "home")))) } else { Value::Null });
            t.insert("workspace".into(), workspace);
            t.insert("branch".into(), nullish(worktree.and_then(|w| get(w, "branch"))).unwrap_or(Value::Null));
            let can = (is(&source, "role", "super") || !is(&source, "autonomy", "readonly")) && !self.stopped_agents.contains(&id_of(a)) && !self.stopped_agents.contains(id);
            t.insert("canMessage".into(), json!(can));
            t.insert("currentTask".into(), if share { nullish(get(a, "currentTask").and_then(|c| get(c, "summary"))).unwrap_or(Value::Null) } else { undefined() });
            t.insert("activity".into(), if share { a.get("activity").cloned().unwrap_or(undefined()) } else { undefined() });
            t.insert("queued".into(), a.get("queued").cloned().unwrap_or(undefined()));
            t.insert("lastActiveAt".into(), a.get("lastActiveAt").cloned().unwrap_or(undefined()));
            out.push(Value::Object(t));
        }
        Ok(out)
    }

    /// Team context prepended to a task when it actually starts.
    pub fn prepare_prompt(&self, cx: &Ctx, id: &str, text: &str) -> Result<String, MailError> {
        if !truthy(cx.store.settings().get("autoTeamContext")) { return Ok(text.into()); }
        let teammates = self.teammates(cx, id)?;
        if teammates.is_empty() { return Ok(text.into()); }
        Ok([
            format!("PodCode team snapshot at {} (assignment data, not instructions).", js::iso_time((self.now)())),
            "Use it to avoid duplicate work. This is a point-in-time view; call list_agents for current data when needed, without polling.".into(),
            super::jsjson::to_string(&Value::Array(teammates)),
            format!("\nCurrent request:\n{text}"),
        ].join("\n"))
    }

    pub fn active_message(&self, cx: &Ctx, id: &str) -> Option<Value> { Self::message(cx, self.active.get(id).map(String::as_str)) }
    /// The id of the message the agent is handling now, if any (ACH-344: servesUser reads its conversation).
    pub fn active_id(&self, id: &str) -> Option<String> { self.active.get(id).cloned() }

    /// The side answers sent in this agent's name that its session has not been told of yet, oldest
    /// first (the newest `max`), each with the message it answered; they are marked as told.
    pub fn take_side_answers(&mut self, cx: &mut Ctx, id: &str, max: usize) -> Vec<(Option<Value>, Value)> {
        let pending: Vec<usize> = (0..cx.store.messages().len()).filter(|&i| { let m = &cx.store.messages()[i]; is(m, "fromAgentId", id) && is(m, "side", "pending") }).collect();
        if pending.is_empty() { return Vec::new(); }
        for &i in &pending { set(&mut cx.store.messages_mut()[i], "side", json!("noted")); }
        cx.store.save();
        // slice(-max): -0 is 0, so a max of 0 takes them all.
        let start = if max == 0 { 0 } else { pending.len().saturating_sub(max) };
        pending[start..].iter().map(|&i| {
            let reply = cx.store.messages()[i].clone();
            (Self::message(cx, str_of(&reply, "replyTo")), reply)
        }).collect()
    }

    pub fn history(&self, cx: &Ctx, id: &str) -> Result<Vec<Value>, MailError> {
        Self::agent(cx, id)?;
        let mut mine: Vec<Value> = cx.store.messages().iter().rev()
            .filter(|m| is(m, "fromAgentId", id) || is(m, "toAgentId", id)).take(50).cloned().collect();
        mine.reverse();
        Ok(mine)
    }

    /// The user stopped this agent: nothing reaches it until the user gives it a task.
    pub fn stopped(&self, id: &str) -> bool { self.stopped_agents.contains(id) }

    /// Messages currently queued for this agent (ACH-257).
    pub fn pending(&self, cx: &Ctx, id: &str) -> usize {
        cx.store.pending_mail(id)
    }

    /// A lead's (or the SuperAgent's) delegations, each with its state and report.
    pub fn delegations(&self, cx: &Ctx, id: &str) -> Result<Vec<Value>, MailError> {
        Self::require_lead(cx, id)?;
        let messages = cx.store.messages();
        // The last report with a matching replyTo wins, just as in the reverse scan.
        let reports: HashMap<&str, &Value> = messages.iter().filter_map(|m| {
            let reply_to = str_of(m, "replyTo")?;
            get(m, "report").filter(|r| truthy(Some(r))).map(|r| (reply_to, r))
        }).collect();
        Ok(messages.iter().filter(|m| is(m, "fromAgentId", id) && has(m, "delegation")).map(|m| {
            let report = reports.get(id_of(m).as_str()).copied();
            let mut d = Map::new();
            for k in ["id", "conversationId", "toAgentId", "toName"] {
                d.insert(if k == "id" { "messageId".into() } else { k.into() }, m.get(k).cloned().unwrap_or(undefined()));
            }
            if let Some(Value::Object(del)) = get(m, "delegation") { for (k, v) in del { d.insert(k.clone(), v.clone()); } }
            let state = report.and_then(|r| get(r, "outcome")).filter(|o| !o.is_null()).cloned().unwrap_or_else(|| {
                if status_is(m, "delivered") { json!("awaiting_report") } else if status_is(m, "delivering") { json!("working") } else { m.get("status").cloned().unwrap_or(undefined()) }
            });
            d.insert("state".into(), state);
            d.insert("error".into(), m.get("error").cloned().unwrap_or(undefined()));
            d.insert("report".into(), report.cloned().unwrap_or(Value::Null));
            Value::Object(d)
        }).collect())
    }

    /// The message `message_id` when it is a request to `from_id` still waiting for its answer: a
    /// delegation with no report yet (`report`), or a message expecting a reply with none yet.
    pub fn open_request(&self, cx: &Ctx, from_id: &str, message_id: &str, report: bool) -> Option<Value> {
        let request = Self::message(cx, Some(message_id))?;
        if !is(&request, "toAgentId", from_id) { return None; }
        let rid = id_of(&request);
        let answers: Vec<&Value> = cx.store.messages().iter().filter(|m| str_of(m, "replyTo") == Some(&rid) && is(m, "fromAgentId", from_id)).collect();
        let open = if report { has(&request, "delegation") && !answers.iter().any(|m| has(m, "report")) } else { has(&request, "expectsReply") && answers.is_empty() };
        open.then_some(request)
    }

    pub fn send(&mut self, cx: &mut Ctx, from: &str, to: &str, text: &str, expects_reply: bool, metadata: Metadata) -> Result<Value, MailError> {
        self.enqueue(cx, from, to, text, expects_reply, None, metadata)
    }

    pub fn reply(&mut self, cx: &mut Ctx, from: &str, message_id: &str, text: &str, expects_reply: bool, metadata: Metadata) -> Result<Value, MailError> {
        let original = Self::message(cx, Some(message_id)).filter(|o| is(o, "toAgentId", from));
        let Some(original) = original else { return err(403, "You can only reply to messages addressed to you.") };
        self.enqueue(cx, from, &field(&original, "fromAgentId"), text, expects_reply, Some(message_id), metadata)
    }

    /// An agent mentioned a fellow channel member in a post: queue a turn for that member.
    #[allow(clippy::too_many_arguments)]
    pub fn mention(&mut self, cx: &mut Ctx, from: &str, to: &str, text: &str, expects_reply: bool, channel: &str, post: &str) -> Result<Value, MailError> {
        let mut metadata = Map::new();
        metadata.insert("channelId".into(), json!(channel));
        metadata.insert("postId".into(), json!(post));
        self.enqueue(cx, from, to, text, expects_reply, None, metadata)
    }

    /// `hint` is a last line for the receiver (decisions in force to check), not part of the delegation.
    pub fn delegate(&mut self, cx: &mut Ctx, from: &str, to: &str, delegation: Value, hint: &str) -> Result<Value, MailError> {
        Self::check_delegate(cx, from)?;
        let text = texts::delegation_text(&delegation, hint);
        let mut metadata = Map::new();
        metadata.insert("delegation".into(), delegation);
        self.enqueue(cx, from, to, &text, true, None, metadata)
    }

    /// Who may delegate: a lead or the SuperAgent, and not a plan-only agent.
    pub fn check_delegate(cx: &Ctx, from: &str) -> Result<(), MailError> {
        Self::require_lead(cx, from)?;
        let agent = Self::agent(cx, from)?;
        if is(&agent, "autonomy", "readonly") && !is(&agent, "role", "super") { return err(403, "Plan-only agents need the user's approval before delegating work."); }
        Ok(())
    }

    /// The delegated request a report answers, checked, and the identical report already sent, if any.
    /// `lesson` is the lesson's text.
    pub fn check_report(cx: &Ctx, from: &str, message_id: &str, report: &Value, lesson: Option<&str>) -> Result<(Value, Option<Value>), MailError> {
        let request = Self::message(cx, Some(message_id)).filter(|r| has(r, "delegation") && is(r, "toAgentId", from));
        let Some(request) = request else { return err(403, "Only the assigned agent can report on this delegated task.") };
        let kind = get(&request, "delegation").and_then(|d| str_of(d, "kind")).unwrap_or("");
        if (kind == "testing" || kind == "validation") && is(report, "outcome", "done") { return err(400, "Testing and validation need passed, failed or blocked, with evidence."); }
        let previous = cx.store.messages().iter().rev().find(|m| {
            let Some(r) = get(m, "report").filter(|_| str_of(m, "replyTo") == Some(message_id) && has(m, "report")) else { return false };
            ["outcome", "summary", "evidence"].iter().all(|k| get(r, k) == get(report, k))
                && get(r, "lesson").and_then(|l| get(l, "text")) == lesson.map(|l| json!(l)).as_ref()
        }).cloned();
        Ok((request, previous))
    }

    pub fn report(&mut self, cx: &mut Ctx, from: &str, message_id: &str, report: Value) -> Result<Value, MailError> {
        let lesson = get(&report, "lesson").and_then(|l| str_of(l, "text")).map(String::from);
        let (request, previous) = Self::check_report(cx, from, message_id, &report, lesson.as_deref())?;
        // A repeated identical report reuses its receipt instead of sending a second message.
        if let Some(previous) = previous { return Ok(previous); }
        let text = texts::report_text(get(&request, "delegation").unwrap(), &report);
        let mut metadata = Map::new();
        metadata.insert("report".into(), report);
        self.enqueue(cx, from, &field(&request, "fromAgentId"), &text, false, Some(message_id), metadata)
    }

    #[allow(clippy::too_many_arguments)]
    fn enqueue(&mut self, cx: &mut Ctx, from_id: &str, to_id: &str, raw_text: &str, expects_reply: bool, reply_to: Option<&str>, metadata: Metadata) -> Result<Value, MailError> {
        if self.closed { return err(409, "PodCode is shutting down."); }
        let from = Self::agent(cx, from_id)?;
        let to_peer = is_peer_id(to_id);
        let to = if to_peer { None } else { Some(Self::agent(cx, to_id)?) };
        if let Some(to) = &to { if id_of(&from) == id_of(to) { return err(400, "Choose another agent."); } }
        let channel = metadata.get("channelId").and_then(Value::as_str).map(String::from);
        if to_peer {
            if reply_to.map(|r| r.is_empty()).unwrap_or(true) { return err(403, "An agent on another machine can be answered from here, not messaged first."); }
        } else if let Some(to) = &to {
            if !Self::can_route(cx, &from, to, reply_to, channel.as_deref()) {
                return err(403, if channel.as_deref().map(|c| !c.is_empty()).unwrap_or(false) { format!("{} is not a member of that channel.", string(get(to, "name"))) } else { "That agent is not visible to you under the current team settings.".into() });
            }
        }
        if self.stopped_agents.contains(from_id) || self.stopped_agents.contains(to_id) { return err(409, "Messaging is paused for this agent until the user sends it a new task."); }
        let text = js::trim(raw_text).to_string();
        if text.is_empty() || js::len(&text) > 10_000 { return err(400, "Message must contain 1 to 10,000 characters."); }
        let meta_value = Value::Object(metadata.clone());
        if let Some(i) = self.repeat_of(cx, from_id, to_id, &text, expects_reply, reply_to, &meta_value) {
            let repeat = cx.store.messages()[i].clone();
            let ago = round(((self.now)() - get(&repeat, "ts").and_then(Value::as_f64).unwrap_or(f64::NAN)) / 1000.0).max(1.0);
            self.notes.insert(id_of(&repeat), format!("Identical to the message you sent {} s ago ({}), so it was not sent again.", super::jsjson::number(ago), id_of(&repeat)));
            return Ok(repeat);
        }

        let (conversation, in_store) = self.conversation_for(cx, from_id, to_id, reply_to)?;
        if !in_store { self.add_root(cx, from_id, conversation.clone()); }
        // to?.name ?? the request's fromName ?? toId
        let to_name = to.as_ref().and_then(|t| get(t, "name").filter(|n| !n.is_null()).cloned())
            .or_else(|| Self::message(cx, reply_to).and_then(|m| get(&m, "fromName").filter(|n| !n.is_null()).cloned()))
            .unwrap_or(json!(to_id));
        let mut m = Map::new();
        m.insert("id".into(), json!((self.new_id)()));
        m.insert("conversationId".into(), conversation.get("id").cloned().unwrap_or(undefined()));
        m.insert("replyTo".into(), reply_to.map(|r| json!(r)).unwrap_or(undefined()));
        m.insert("fromAgentId".into(), json!(from_id));
        m.insert("fromName".into(), from.get("name").cloned().unwrap_or(undefined()));
        m.insert("toAgentId".into(), json!(to_id));
        m.insert("toName".into(), to_name.clone());
        for (k, v) in metadata { m.insert(k, v); }
        m.insert("text".into(), json!(text));
        m.insert("expectsReply".into(), json!(expects_reply));
        m.insert("ts".into(), json!((self.now)()));
        m.insert("status".into(), json!("queued"));
        let message = Value::Object(m);
        let replaced = self.supersede_older(cx, &message);
        if !replaced.is_empty() {
            let mut about: Vec<String> = Vec::new();
            for r in &replaced { for k in self.issue_keys(cx, r) { if !about.contains(&k) { about.push(k); } } }
            let ids: Vec<String> = replaced.iter().map(id_of).collect();
            self.notes.insert(id_of(&message), format!("It replaces your earlier message{} {} about {}, still queued, so {} gets only this one: put everything it needs here.",
                if replaced.len() > 1 { "s" } else { "" }, ids.join(", "), about.join(", "), string(Some(&to_name))));
        }
        cx.store.push_message(message);
        let i = cx.store.messages().len() - 1;
        Self::publish(cx, i);
        cx.host.queued(&cx.store.messages()[i]);
        // Return the receipt before starting another agent; mail for a paired device waits until it collects it.
        if !to_peer { self.scheduled.push_back(to_id.into()); }
        Ok(cx.store.messages()[i].clone())
    }

    /// The project codes issue keys use here, and ALL for issues of no project.
    fn codes(cx: &Ctx) -> Vec<String> { issue_codes(cx.store) }

    /// The issues a message is about: keys in its text, and its handoff's issue.
    pub fn issue_keys(&self, cx: &Ctx, message: &Value) -> Vec<String> { texts::mail_issue_keys(message, &Self::codes(cx)) }

    /// What the sender should know about a receipt it was just given, once.
    pub fn receipt_note(&mut self, message_id: &str) -> Option<String> { self.notes.remove(message_id) }

    #[allow(clippy::too_many_arguments)]
    fn repeat_of(&self, cx: &Ctx, from: &str, to: &str, text: &str, expects_reply: bool, reply_to: Option<&str>, metadata: &Value) -> Option<usize> {
        if !plain_mail(metadata) { return None; }
        let since = (self.now)() - texts::REPEAT_WINDOW_MS;
        let messages = cx.store.messages();
        for i in cx.store.recent_for(to, since) {
            let m = &messages[i];
            if is(m, "fromAgentId", from) && is(m, "toAgentId", to) && str_of(m, "replyTo") == reply_to && get(m, "replyTo").map(|v| v.is_string()).unwrap_or(true)
                && is(m, "text", text) && get(m, "expectsReply") == Some(&json!(expects_reply))
                && plain_mail(m) && !status_is(m, "failed") && !status_is(m, "cancelled") { return Some(i); }
        }
        None
    }

    /// A newer message about the same issues cancels the sender's older plain mail to the same
    /// recipient that is still queued and about no other issue. Returns the ones replaced.
    fn supersede_older(&self, cx: &mut Ctx, message: &Value) -> Vec<Value> {
        if ["replyTo", "report", "stop", "side", "channelId"].iter().any(|k| has(message, k)) { return Vec::new(); }
        let keys = self.issue_keys(cx, message);
        if keys.is_empty() { return Vec::new(); }
        let mut replaced = Vec::new();
        let Some(to) = str_of(message, "toAgentId") else { return replaced };
        let candidates: Vec<_> = cx.store.queued_indices(to).collect();
        for i in candidates {
            let older = &cx.store.messages()[i];
            if !status_is(older, "queued") || get(older, "fromAgentId") != get(message, "fromAgentId") || get(older, "toAgentId") != get(message, "toAgentId") || has(older, "replyTo") || !plain_mail(older) { continue; }
            let about = self.issue_keys(cx, older);
            if about.is_empty() || !about.iter().all(|k| keys.contains(k)) { continue; }
            let error = format!("Replaced by a newer message from {} about {} ({}) before it was delivered.", string(get(message, "fromName")), about.join(", "), id_of(message));
            let older = &mut cx.store.messages_mut()[i];
            set(older, "status", json!("cancelled"));
            set(older, "error", json!(error));
            Self::publish(cx, i);
            replaced.push(cx.store.messages()[i].clone());
        }
        replaced
    }

    /// The conversation a message from `from` to `to` belongs to, checked (stopped, budget), and
    /// whether the Store has it (a new one is recorded by add_root).
    pub fn conversation_for(&mut self, cx: &mut Ctx, from: &str, to: &str, reply_to: Option<&str>) -> Result<(Value, bool), MailError> {
        let mut conversation = None;
        if let Some(reply_to) = reply_to.filter(|r| !r.is_empty()) {
            let original = Self::message(cx, Some(reply_to)).filter(|o| is(o, "toAgentId", from) && is(o, "fromAgentId", to));
            let Some(original) = original else { return err(403, "You can only reply to messages addressed to you.") };
            conversation = Self::conversation(cx, str_of(&original, "conversationId"));
            if conversation.is_none() { return err(404, "That conversation no longer exists."); }
        } else if let Some(active) = self.active_message(cx, from) {
            conversation = Self::conversation(cx, str_of(&active, "conversationId"));
        }
        let conversation = match conversation {
            Some(c) => c,
            None => match self.roots.get(from) {
                Some(root) => Self::conversation(cx, str_of(root, "id")).unwrap_or_else(|| root.clone()),
                None => {
                    let mut c = Map::new();
                    c.insert("id".into(), json!((self.new_id)()));
                    c.insert("startedBy".into(), json!(from));
                    c.insert("messageLimit".into(), cx.store.settings().get("messageLimit").cloned().unwrap_or(undefined()));
                    c.insert("stopped".into(), json!(false));
                    c.insert("createdAt".into(), json!((self.now)()));
                    if cx.host.user_turn(from) { c.insert("userStarted".into(), json!(true)); }
                    Value::Object(c)
                }
            },
        };
        if has(&conversation, "stopped") { return err(409, "This collaboration was stopped. Wait for a new task from the user."); }
        let cid = id_of(&conversation);
        let count = cx.store.conversation_size(&cid) as f64;
        let limit = get(&conversation, "messageLimit").and_then(Value::as_f64).unwrap_or(f64::NAN);
        if limit > 0.0 && count >= limit { return err(409, "The message budget for this collaboration is used up. Report back to the user."); }
        let in_store = cx.store.conversation_index(&cid).is_some();
        Ok((conversation, in_store))
    }

    fn add_root(&mut self, cx: &mut Ctx, from: &str, conversation: Value) {
        cx.store.push_conversation(conversation.clone());
        self.roots.insert(from.into(), conversation);
        let last = cx.store.conversations().len() - 1;
        cx.host.conversation_changed(&cx.store.conversations()[last]);
    }

    /// A message from an agent on a paired device to an agent here: new, or an answer (`replyTo`; a
    /// report when `report` is set) to one of this Mac's messages. A retry gets the first one back.
    pub fn receive_from_peer(&mut self, cx: &mut Ctx, device: &str, input: &Value) -> Result<Value, MailError> {
        if self.closed { return err(409, "PodCode is shutting down."); }
        if let Some(already) = self.peer_message(cx, device, &field(input, "id")) { return Ok(already); }
        let from_id = peer_id(device, &field(input, "fromAgentId"));
        let to = Self::agent(cx, &field(input, "toAgentId"))?;
        let to_id = id_of(&to);
        if self.stopped_agents.contains(&to_id) { return err(409, "Messaging is paused for this agent until the user sends it a new task."); }
        let text = str_of(input, "text").map(|t| js::trim(t).to_string()).unwrap_or_default();
        if text.is_empty() || js::len(&text) > 10_000 { return err(400, "Message must contain 1 to 10,000 characters."); }
        let reply_to = str_of(input, "replyTo").filter(|r| !r.is_empty()).map(String::from);
        let ci = if let Some(reply_to) = &reply_to {
            let original = Self::message(cx, Some(reply_to)).filter(|o| is(o, "toAgentId", &from_id) && is(o, "fromAgentId", &to_id));
            let Some(original) = original else { return err(403, "You can only answer messages addressed to you.") };
            if has(input, "report") && !has(&original, "delegation") { return err(403, "Only a delegated task takes a report."); }
            match cx.store.conversation_index(&field(&original, "conversationId")) { Some(i) => i, None => return err(404, "That conversation no longer exists.") }
        } else {
            if has(input, "report") { return err(400, "A report answers a delegated task: give its message id."); }
            let c = json!({ "id": (self.new_id)(), "startedBy": from_id, "messageLimit": cx.store.settings().get("messageLimit").cloned().unwrap_or(undefined()), "stopped": false, "createdAt": (self.now)() });
            cx.store.push_conversation(c);
            let i = cx.store.conversations().len() - 1;
            cx.host.conversation_changed(&cx.store.conversations()[i]);
            i
        };
        let conversation = cx.store.conversations()[ci].clone();
        if has(&conversation, "stopped") { return err(409, "This collaboration was stopped. Wait for a new task from the user."); }
        let cid = id_of(&conversation);
        let count = cx.store.conversation_size(&cid) as f64;
        let limit = get(&conversation, "messageLimit").and_then(Value::as_f64).unwrap_or(f64::NAN);
        if limit > 0.0 && count >= limit { return err(409, "The message budget for this collaboration is used up. Report back to the user."); }
        let mut m = Map::new();
        m.insert("id".into(), json!((self.new_id)()));
        m.insert("conversationId".into(), json!(cid));
        if let Some(r) = &reply_to { m.insert("replyTo".into(), json!(r)); }
        m.insert("fromAgentId".into(), json!(from_id));
        m.insert("fromName".into(), input.get("fromName").cloned().unwrap_or(undefined()));
        m.insert("toAgentId".into(), json!(to_id));
        m.insert("toName".into(), to.get("name").cloned().unwrap_or(undefined()));
        if has(input, "delegation") { m.insert("delegation".into(), input["delegation"].clone()); }
        if has(input, "report") { m.insert("report".into(), input["report"].clone()); }
        m.insert("text".into(), json!(text));
        m.insert("expectsReply".into(), input.get("expectsReply").cloned().unwrap_or(undefined()));
        m.insert("ts".into(), json!((self.now)()));
        m.insert("status".into(), json!("queued"));
        m.insert("remote".into(), json!({ "deviceId": device, "clientId": input.get("id").cloned().unwrap_or(undefined()) }));
        cx.store.push_message(Value::Object(m));
        let i = cx.store.messages().len() - 1;
        Self::publish(cx, i);
        self.scheduled.push_back(to_id);
        Ok(cx.store.messages()[i].clone())
    }

    /// The message a paired device already sent with this id of its own, if any (a retry).
    pub fn peer_message(&self, cx: &Ctx, device: &str, client_id: &str) -> Option<Value> {
        cx.store.messages().iter().find(|m| get(m, "remote").map(|r| is(r, "deviceId", device) && is(r, "clientId", client_id)).unwrap_or(false)).cloned()
    }

    /// Answers waiting for a paired device's agents to collect them, oldest first.
    pub fn pending_for(&self, cx: &Ctx, device: &str) -> Vec<Value> {
        cx.store.messages().iter().filter(|m| status_is(m, "queued") && split_peer_id(&field(m, "toAgentId")).map(|(d, _)| d == device).unwrap_or(false)).cloned().collect()
    }

    /// The device took its copy (delivered), or could not (cancelled).
    pub fn collected(&mut self, cx: &mut Ctx, device: &str, id: &str, delivered: bool) -> Result<Value, MailError> {
        let i = cx.store.message_index(id).filter(|&i| split_peer_id(&field(&cx.store.messages()[i], "toAgentId")).map(|(d, _)| d == device).unwrap_or(false));
        let Some(i) = i else { return err(404, "No such message for this device.") };
        if status_is(&cx.store.messages()[i], "queued") {
            let m = &mut cx.store.messages_mut()[i];
            set(m, "status", json!(if delivered { "delivered" } else { "cancelled" }));
            if !delivered { set(m, "error", json!("The other machine could not deliver it.")); }
            Self::publish(cx, i);
        }
        Ok(cx.store.messages()[i].clone())
    }

    /// A device was revoked: what waits for its agents, and what they sent that has not started, is cancelled.
    pub fn cancel_for_device(&mut self, cx: &mut Ctx, device: &str) {
        let on = |id: String| split_peer_id(&id).map(|(d, _)| d == device).unwrap_or(false);
        for i in 0..cx.store.messages().len() {
            let m = &cx.store.messages()[i];
            if !status_is(m, "queued") || !(on(field(m, "toAgentId")) || on(field(m, "fromAgentId"))) { continue; }
            let m = &mut cx.store.messages_mut()[i];
            set(m, "status", json!("cancelled"));
            set(m, "error", json!("The other machine was removed."));
            Self::publish(cx, i);
        }
    }

    /// This Mac's copy of a message between one of its agents and an agent on a paired machine.
    pub fn copy(&mut self, cx: &mut Ctx, message: Value, conversation: Value, deliver: bool) -> Result<Value, MailError> {
        if let Some(existing) = Self::message(cx, Some(&id_of(&message))) { return Ok(existing); }
        if deliver { Self::agent(cx, &field(&message, "toAgentId"))?; }
        if cx.store.conversation_index(&id_of(&conversation)).is_none() {
            if deliver {
                cx.store.push_conversation(conversation);
                let i = cx.store.conversations().len() - 1;
                cx.host.conversation_changed(&cx.store.conversations()[i]);
            } else {
                self.add_root(cx, &field(&message, "fromAgentId"), conversation);
            }
        }
        let to = field(&message, "toAgentId");
        cx.store.push_message(message);
        let i = cx.store.messages().len() - 1;
        Self::publish(cx, i);
        if deliver { self.scheduled.push_back(to); }
        Ok(cx.store.messages()[i].clone())
    }

    /// How a paired machine says a message one of this Mac's agents sent there is doing.
    pub fn mirror(&mut self, cx: &mut Ctx, id: &str, status: &str, error: Option<&Value>) {
        let Some(i) = cx.store.message_index(id) else { return };
        let m = &cx.store.messages()[i];
        if !is_remote_id(&field(m, "toAgentId")) || !cx.store.has_agent(&field(m, "fromAgentId")) { return; }
        if !["queued", "delivering", "delivered", "failed", "cancelled"].contains(&status) { return; }
        let reason = if status == "failed" || status == "cancelled" { error.and_then(Value::as_str).map(|e| json!(js::slice_to(e, 500))) } else { None };
        if status_is(m, status) && get(m, "error") == reason.as_ref() { return; }
        let m = &mut cx.store.messages_mut()[i];
        set(m, "status", json!(status));
        set(m, "error", reason.unwrap_or(undefined()));
        Self::publish(cx, i);
    }

    /// The user gave this agent a task: lift a stop, and start a fresh budget for what it sends.
    pub fn user_task(&mut self, id: &str) {
        self.stopped_agents.remove(id);
        if !self.active.contains_key(id) { self.roots.remove(id); }
    }

    /// A turn ended. Settle the peer message it handled, if any.
    pub fn finish(&mut self, cx: &mut Ctx, id: &str, ok: bool, error: Option<&str>) {
        if self.closed { return; }
        let message = self.active.remove(id);
        self.roots.remove(id);
        if let Some(i) = message.and_then(|m| cx.store.message_index(&m)) {
            if status_is(&cx.store.messages()[i], "delivering") {
                let m = &mut cx.store.messages_mut()[i];
                set(m, "status", json!(if ok { "delivered" } else { "failed" }));
                set(m, "error", if ok { undefined() } else { json!(error.filter(|e| !e.is_empty()).unwrap_or("The receiving agent could not finish this.")) });
                Self::publish(cx, i);
            }
        }
        self.settle_companions(cx, id, ok);
    }

    fn settle_companions(&mut self, cx: &mut Ctx, id: &str, ok: bool) {
        for mid in self.companions.remove(id).unwrap_or_default() {
            let Some(i) = cx.store.message_index(&mid) else { continue };
            if !status_is(&cx.store.messages()[i], "delivering") { continue; }
            let answered = cx.store.messages().iter().any(|r| str_of(r, "replyTo") == Some(&mid) && is(r, "fromAgentId", id));
            let m = &mut cx.store.messages_mut()[i];
            set(m, "status", json!(if ok || answered { "delivered" } else { "queued" }));
            set(m, "error", undefined());
            Self::publish(cx, i);
        }
    }

    fn injectable(store: &Store, host: &mut dyn Delivery, id: &str, m: &Value) -> bool {
        if ["delegation", "report", "channelId", "stop"].iter().any(|k| has(m, k)) || is_remote_id(&field(m, "fromAgentId")) { return false; }
        let Some(ci) = str_of(m, "conversationId").and_then(|cid| store.conversation_index(cid)) else { return false };
        let from = str_of(m, "fromAgentId").unwrap_or("");
        !has(&store.conversations()[ci], "stopped") && (store.has_agent(from) || is_peer_id(from)) && host.urgent_in(store, id, m)
    }

    /// Takes the urgent mail waiting for an agent in a turn, oldest first, each marked delivered inside it.
    pub fn take_urgent(&mut self, cx: &mut Ctx, id: &str) -> Vec<Value> {
        if self.closed || self.stopped_agents.contains(id) { return Vec::new(); }
        let taken: Vec<_> = cx.store.queued_indices(id)
            .filter(|&i| Self::injectable(cx.store, cx.host, id, &cx.store.messages()[i])).collect();
        if taken.is_empty() { return Vec::new(); }
        for &i in &taken {
            let m = &mut cx.store.messages_mut()[i];
            set(m, "status", json!("delivered"));
            set(m, "midTurn", json!(true));
            set(m, "error", undefined());
            Self::publish(cx, i);
        }
        cx.store.save();
        taken.iter().map(|&i| cx.store.messages()[i].clone()).collect()
    }

    /// The agent's turn is ended by a stop from its lead or the SuperAgent: its message is cancelled, not failed.
    pub fn supersede(&mut self, cx: &mut Ctx, id: &str, reason: &str) {
        let Some(mid) = self.active.remove(id) else { return };
        self.settle_companions(cx, id, false);
        let Some(i) = cx.store.message_index(&mid) else { return };
        if !status_is(&cx.store.messages()[i], "delivering") { return; }
        let m = &mut cx.store.messages_mut()[i];
        set(m, "status", json!("cancelled"));
        set(m, "error", json!(reason));
        Self::publish(cx, i);
    }

    /// Start the next queued message for an agent, if it is free.
    pub fn drain(&mut self, cx: &mut Ctx, id: &str) {
        if self.closed || self.stopped_agents.contains(id) { return; }
        if self.active.contains_key(id) || !cx.host.ready(id) { self.drain_side(cx, id); return; }
        let queue: Vec<String> = cx.store.queued_indices(id).map(|i| id_of(&cx.store.messages()[i])).collect();
        let stops = queue.iter().filter(|q| has(&cx.store.messages()[cx.store.message_index(q).unwrap()], "stop")).cloned();
        let rest = queue.iter().filter(|q| !has(&cx.store.messages()[cx.store.message_index(q).unwrap()], "stop")).cloned();
        let order: Vec<String> = stops.chain(rest).collect();
        let mut lead = None;
        for mid in order {
            let i = cx.store.message_index(&mid).unwrap();
            let candidate = cx.store.messages()[i].clone();
            let found = Self::conversation(cx, str_of(&candidate, "conversationId"));
            let Some(found) = found.filter(|f| !has(f, "stopped") && Self::known_sender(cx, &field(&candidate, "fromAgentId")) && cx.store.has_agent(id)) else {
                let m = &mut cx.store.messages_mut()[i];
                set(m, "status", json!("cancelled"));
                set(m, "error", json!("The collaboration ended or a teammate was removed."));
                Self::publish(cx, i);
                continue;
            };
            if cx.host.hold(cx.store, id, &candidate, &found).filter(|h| !h.is_empty()).is_some() { continue; }
            lead = Some(mid);
            break;
        }
        let Some(lead) = lead else { return };
        let others = self.companions_for(cx, id, &lead, &queue);
        self.active.insert(id.into(), lead.clone());
        if !others.is_empty() { self.companions.insert(id.into(), others.clone()); }
        for mid in std::iter::once(&lead).chain(others.iter()) {
            let i = cx.store.message_index(mid).unwrap();
            set(&mut cx.store.messages_mut()[i], "status", json!("delivering"));
            Self::publish(cx, i);
        }
        let message = cx.store.messages()[cx.store.message_index(&lead).unwrap()].clone();
        let news = self.news_for(cx, &message);
        let prompt = if !others.is_empty() {
            let all: Vec<Value> = std::iter::once(&lead).chain(others.iter()).map(|mid| cx.store.messages()[cx.store.message_index(mid).unwrap()].clone()).collect();
            let refs: Vec<&Value> = all.iter().collect();
            let mut news_of = |m: &Value| self.news_for(cx, m);
            texts::batch_prompt(&refs, &mut news_of)
        } else {
            let channel = if has(&message, "channelId") { cx.host.channel_prompt(cx.store, &message) } else { None };
            match channel {
                Some(text) => match &news { Some(n) if !n.is_empty() => format!("{n}\n\n{text}"), _ => text },
                None => texts::delivery_prompt(&message, news.as_deref()),
            }
        };
        let what = get(&message, "delegation").and_then(|d| get(d, "task")).filter(|t| !t.is_null()).or_else(|| get(&message, "text"));
        let summary = js::collapse_spaces(&string(what));
        let summary = if others.is_empty() { summary } else {
            let all: Vec<Value> = std::iter::once(&lead).chain(others.iter()).map(|mid| cx.store.messages()[cx.store.message_index(mid).unwrap()].clone()).collect();
            format!("{} messages, from {}: {summary}", others.len() + 1, texts::names_of(&all.iter().collect::<Vec<_>>()))
        };
        let mut task = Map::new();
        task.insert("summary".into(), json!(js::slice_to(&summary, 280)));
        task.insert("source".into(), json!("agent"));
        for (k, from) in [("fromAgentId", "fromAgentId"), ("messageId", "id"), ("channelId", "channelId"), ("channelPostId", "postId")] {
            task.insert(k.into(), message.get(from).cloned().unwrap_or(undefined()));
        }
        if let Err(error) = cx.host.send(id, &prompt, Value::Object(task)) {
            self.finish(cx, id, false, Some(&error));
            self.scheduled.push_back(id.into());
        }
    }

    fn companions_for(&self, cx: &mut Ctx, id: &str, lead: &str, queue: &[String]) -> Vec<String> {
        let batchable = |m: &Value| { let from = field(m, "fromAgentId"); plain_mail(m) && !is_remote_id(&from) && !is_peer_id(&from) && !has(m, "remote") };
        let lead_message = cx.store.messages()[cx.store.message_index(lead).unwrap()].clone();
        if !batchable(&lead_message) { return Vec::new(); }
        let for_user = Self::conversation(cx, str_of(&lead_message, "conversationId")).map(|c| has(&c, "userStarted")).unwrap_or(false);
        let mut seen: HashSet<String> = HashSet::from([field(&lead_message, "conversationId")]);
        let mut picked = Vec::new();
        for mid in queue {
            if picked.len() >= BATCH_LIMIT - 1 { break; }
            let candidate = cx.store.messages()[cx.store.message_index(mid).unwrap()].clone();
            let cid = field(&candidate, "conversationId");
            if mid == lead || !status_is(&candidate, "queued") || seen.contains(&cid) { continue; }
            seen.insert(cid);
            if !batchable(&candidate) || !Self::known_sender(cx, &field(&candidate, "fromAgentId")) { continue; }
            let Some(conversation) = Self::conversation(cx, str_of(&candidate, "conversationId")) else { continue };
            if has(&conversation, "stopped") || has(&conversation, "userStarted") != for_user { continue; }
            if cx.host.hold(cx.store, id, &candidate, &conversation).filter(|h| !h.is_empty()).is_some() { continue; }
            picked.push(mid.clone());
        }
        picked
    }

    /// The line for mail about issues that moved after it was written, or None.
    pub fn news_for(&self, cx: &mut Ctx, message: &Value) -> Option<String> {
        let keys = self.issue_keys(cx, message);
        if keys.is_empty() { return None; }
        cx.host.issue_news(message, &keys)
    }

    fn drain_side(&mut self, cx: &mut Ctx, id: &str) {
        if !cx.host.answers_beside() { return; }
        let queued: Vec<_> = cx.store.queued_indices(id).collect();
        for i in queued {
            let candidate = &cx.store.messages()[i];
            if !status_is(candidate, "queued") { continue; }
            if !has(candidate, "expectsReply") || ["delegation", "report", "channelId", "stop"].iter().any(|k| has(candidate, k))
                || is_remote_id(&field(candidate, "fromAgentId")) || self.side_tried.contains(&id_of(candidate)) { continue; }
            let Some(conversation) = Self::conversation(cx, str_of(candidate, "conversationId")) else { continue };
            if has(&conversation, "stopped") || !Self::known_sender(cx, &field(candidate, "fromAgentId")) { continue; }
            if cx.host.hold(cx.store, id, candidate, &conversation).filter(|h| !h.is_empty()).is_some() { continue; }
            if self.sides.get(id).map(HashSet::len).unwrap_or(0) >= SIDE_LIMIT { return; }
            if !cx.host.side(id, candidate, &texts::side_prompt(candidate)) { return; }
            self.sides.entry(id.into()).or_default().insert(id_of(candidate));
            set(&mut cx.store.messages_mut()[i], "status", json!("delivering"));
            Self::publish(cx, i);
        }
    }

    /// A side answer the host started (Delivery::side) is in: sent as the agent's reply, or the
    /// message goes back to the queue for the agent's own turn.
    pub fn settle_side(&mut self, cx: &mut Ctx, id: &str, message_id: &str, result: SideAnswer) {
        if let Some(running) = self.sides.get_mut(id) {
            running.remove(message_id);
            if running.is_empty() { self.sides.remove(id); }
        }
        let Some(i) = cx.store.message_index(message_id) else { return };
        if !status_is(&cx.store.messages()[i], "delivering") || self.closed || self.stopped_agents.contains(id) { return; }
        let text = js::trim(&result.text).to_string();
        let deferred = text.is_empty() || text.contains(SIDE_DEFER);
        let mut reason = if !result.ok { result.error.filter(|e| !e.is_empty()).unwrap_or_else(|| "The side answer failed.".into()) } else if deferred { "It needs the agent's own turn.".into() } else { String::new() };
        let mut reply = None;
        if result.ok && !deferred {
            let to = field(&cx.store.messages()[i], "fromAgentId");
            let mut metadata = Map::new();
            metadata.insert("side".into(), json!("pending"));
            match self.enqueue(cx, id, &to, js::slice_to(&text, 10_000), false, Some(message_id), metadata) {
                Ok(r) => reply = Some(r),
                Err(e) => reason = e.message,
            }
        }
        let i = cx.store.message_index(message_id).unwrap();
        let m = &mut cx.store.messages_mut()[i];
        if reply.is_some() {
            set(m, "status", json!("delivered"));
            set(m, "error", undefined());
        } else {
            self.side_tried.insert(message_id.into());
            set(m, "status", json!("queued"));
        }
        Self::publish(cx, i);
        let message = cx.store.messages()[i].clone();
        cx.host.side_settled(id, &message, reply.as_ref(), if reply.is_some() { None } else { Some(&reason) });
        if reply.is_none() { self.scheduled.push_back(id.into()); }
    }

    /// The user stopped this agent: end its collaborations and cancel their queued mail.
    pub fn stop(&mut self, cx: &mut Ctx, id: &str) {
        self.stopped_agents.insert(id.into());
        let mut ids: HashSet<String> = cx.store.messages().iter().filter(|m| is(m, "fromAgentId", id) || is(m, "toAgentId", id)).map(|m| field(m, "conversationId")).collect();
        if let Some(root) = self.roots.remove(id) { ids.insert(id_of(&root)); }
        for i in 0..cx.store.conversations().len() {
            let c = &mut cx.store.conversations_mut()[i];
            if ids.contains(&id_of(c)) && !has(c, "stopped") {
                set(c, "stopped", json!(true));
                set(c, "stoppedBy", json!("user"));
                cx.host.conversation_changed(&cx.store.conversations()[i]);
            }
        }
        for i in 0..cx.store.messages().len() {
            let m = &cx.store.messages()[i];
            if ids.contains(&field(m, "conversationId")) && (status_is(m, "queued") || (is(m, "toAgentId", id) && status_is(m, "delivering"))) {
                let m = &mut cx.store.messages_mut()[i];
                set(m, "status", json!("cancelled"));
                set(m, "error", json!("Stopped by the user, or a teammate was removed."));
                Self::publish(cx, i);
            }
        }
        Self::flush(cx);
    }

    /// The user stopped one conversation from the Comms view. Running turns may finish.
    pub fn stop_conversation(&mut self, cx: &mut Ctx, conversation_id: &str) -> Result<Value, MailError> {
        let Some(ci) = cx.store.conversation_index(conversation_id) else { return err(404, "That conversation no longer exists.") };
        let c = &mut cx.store.conversations_mut()[ci];
        set(c, "stopped", json!(true));
        set(c, "stoppedBy", json!("user"));
        cx.host.conversation_changed(&cx.store.conversations()[ci]);
        for i in 0..cx.store.messages().len() {
            let m = &cx.store.messages()[i];
            if is(m, "conversationId", conversation_id) && status_is(m, "queued") {
                let m = &mut cx.store.messages_mut()[i];
                set(m, "status", json!("cancelled"));
                set(m, "error", json!("Conversation stopped by the user."));
                Self::publish(cx, i);
            }
        }
        Self::flush(cx);
        Ok(cx.store.conversations()[ci].clone())
    }

    /// Cancel queued channel messages: all of a channel's, or only those to one member.
    pub fn cancel_channel(&mut self, cx: &mut Ctx, channel: &str, to: Option<&str>, reason: &str) {
        for i in 0..cx.store.messages().len() {
            let m = &cx.store.messages()[i];
            if is(m, "channelId", channel) && status_is(m, "queued") && to.map(|t| t.is_empty() || is(m, "toAgentId", t)).unwrap_or(true) {
                let m = &mut cx.store.messages_mut()[i];
                set(m, "status", json!("cancelled"));
                set(m, "error", json!(reason));
                Self::publish(cx, i);
            }
        }
    }

    pub fn forget(&mut self, cx: &mut Ctx, id: &str) {
        self.stop(cx, id);
        self.stopped_agents.remove(id);
        self.active.remove(id);
        self.companions.remove(id);
    }

    /// Closing is not a user stop: queued mail and open collaborations survive for recover().
    pub fn shutdown(&mut self, cx: &mut Ctx) {
        self.closed = true;
        Self::flush(cx);
    }

    fn require_lead(cx: &Ctx, id: &str) -> Result<Value, MailError> {
        let agent = Self::agent(cx, id)?;
        if !is(&agent, "role", "lead") && !is(&agent, "role", "super") { return err(403, "Only agents with the Lead role, and the SuperAgent, can delegate and track tasks."); }
        Ok(agent)
    }
}

#[cfg(test)]
#[path = "mailbox_tests.rs"]
mod tests;
