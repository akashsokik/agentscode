//! The agents' tool calls, POST /api/comms, under core=rust (ACH-342): manager.ts commsCall and
//! commsTool, in the TypeScript's order of checks, with the mail, delegation and channel tools
//! answered here on the core's Mailbox and Channels:
//! list_agents, read_messages, list_delegations, list_channels, read_channel, set_task_summary,
//! send_message, reply, delegate_task, report_result and post_to_channel; note_add, decision_add
//! and the lessons with reply and report_result on the refs writer ([`super::refs_tools`], ACH-383).
//!
//! Every other tool TypeScript knows goes to the slice that registers it ([`Comms::register_tool`],
//! ACH-363's issue tools for one) and answers 503 until one does. Unknown tools are 400, as before.
//!
//! What stays outside this slice fails closed, before anything is sent (each a 503 naming its
//! owner), never a send the TypeScript would have checked or recorded differently:
//! - the SuperAgent's sends and posts (its handoff gate and log, ACH-346);
//! - a delegation that hands out an issue, and a delegated review's verdict (the claim upkeep,
//!   ACH-363);
//! - anything to a paired Mac's agent while no bridge to the machines is set
//!   ([`CommsHooks::send_paired`]; ACH-375's is TypeScript's run-key bridge, core/paired_mail.rs).
//!
//! Turns and tokens come from the turn loop ([`TurnHost`], [`CommsTokens`]): without it no token is
//! known, so every call is 401.

use super::comms::{emit, Comms};
use super::entries::add_entry;
use super::issues::Issues;
use super::paired_mail::PairedSend;
use super::refs_tools;
use super::runtime::Runtime;
use podcode_core::remote_view::split_remote_id;
use crate::state::channels::Channels;
use crate::state::mailbox::{is_remote_id, Ctx, MailError, Mailbox, Metadata};
use crate::state::store::Store;
use crate::state::{js, jsjson};
use serde_json::{json, Map, Value};
use std::sync::Arc;

// ---- the tool lists (server/comms/tools.ts, server/agents/claude.ts) ------------------------------

use podcode_core::tool_names::{has_eyes, BROWSER_TOOLS, CLAIM_TOOLS, COMMS_ONLY, EYES_TOOLS, ISSUE_TOOL_ALIASES, REF_TOOLS, SUPER_BROWSER_TOOLS, SUPER_SIDE_COMMS, SUPER_TOOLS, WAKE_TOOLS};

/// The key /api/comms answers under when urgent mail waits for the caller's turn (MID_TURN_MAIL_KEY).
pub const MID_TURN_MAIL_KEY: &str = "podcodeMidTurnMail";
/// shared/roles.ts LEAD_USER_ONLY.
const LEAD_USER_ONLY: &str = "Only the user picks a project's lead (ALL-D18): no agent and no tool sets it, the SuperAgent included. If a project needs one, say so to the user in one line.";
/// manager.ts USER_TURN_STOP_NOTE.
const USER_TURN_STOP_NOTE: &str = "Not stopped: it is working on a task the user gave it, which only the user stops. Your message reaches it in its next tool result instead.";
const LESSON_LIMIT: usize = 1000;

fn known_tool(tool: &str) -> bool {
    COMMS_ONLY.contains(&tool) || REF_TOOLS.contains(&tool) || CLAIM_TOOLS.contains(&tool) || WAKE_TOOLS.contains(&tool) || BROWSER_TOOLS.contains(&tool) || SUPER_TOOLS.contains(&tool) || EYES_TOOLS.contains(&tool)
}


fn fail<T>(status: u16, message: impl Into<String>) -> Result<T, MailError> { Err(MailError { status, message: message.into() }) }

/// What this slice leaves to another, refused before anything is sent.
fn not_live<T>(what: &str, owner: &str) -> Result<T, MailError> {
    fail(503, format!("{what} is not live in the Rust core yet ({owner}). Nothing was sent."))
}

/// server/comms/tools.ts canonicalTool: an old goal command as its issue command, goal_id read as
/// issue_id (kept last, as `{ ...rest, issue_id }` puts it); anything else as it is.
fn canonical_tool(tool: &str, args: Map<String, Value>) -> (String, Map<String, Value>) {
    let Some((_, renamed)) = ISSUE_TOOL_ALIASES.iter().find(|(old, _)| *old == tool) else { return (tool.to_string(), args) };
    let mut rest = args;
    let goal = rest.shift_remove("goal_id");
    if let Some(goal) = goal {
        if !rest.contains_key("issue_id") { rest.insert("issue_id".into(), goal); }
    }
    (renamed.to_string(), rest)
}

// ---- the inputs, as zod 4 reads them (server/comms/tools.ts) ---------------------------------------

type Args = Map<String, Value>;

/// `z.string()` with `.trim()` when `trim`, then min and max in code points (zod 4). Ok(None) for a
/// missing key; Err for anything else that is not such a string (null included: optional is not nullable).
fn string(args: &Args, key: &str, trim: bool, min: usize, max: usize) -> Result<Option<String>, ()> {
    match args.get(key) {
        None => Ok(None),
        Some(Value::String(s)) => {
            let s = if trim { js::trim(s) } else { s.as_str() };
            (min..=max).contains(&s.chars().count()).then(|| Some(s.to_string())).ok_or(())
        }
        Some(_) => Err(()),
    }
}

fn required(v: Result<Option<String>, ()>) -> Result<String, ()> { v?.ok_or(()) }

/// `z.boolean()`, `.default(d)` when given, else optional.
fn boolean(args: &Args, key: &str, default: Option<bool>) -> Result<Option<bool>, ()> {
    match args.get(key) {
        None => Ok(default),
        Some(Value::Bool(b)) => Ok(Some(*b)),
        Some(_) => Err(()),
    }
}

fn one_of(args: &Args, key: &str, options: &[&str]) -> Result<String, ()> {
    args.get(key).and_then(Value::as_str).filter(|s| options.contains(s)).map(str::to_string).ok_or(())
}

/// `z.number().int().min(min).max(max).default(d)`.
fn int(args: &Args, key: &str, min: f64, max: f64, default: f64) -> Result<f64, ()> {
    match args.get(key) {
        None => Ok(default),
        Some(Value::Number(n)) => n.as_f64().filter(|x| x.fract() == 0.0 && *x >= min && *x <= max).ok_or(()),
        Some(_) => Err(()),
    }
}

struct SendInput { to: String, text: String, expects_reply: bool, approved_ask_id: Option<String>, stop: bool }
fn send_input(args: &Args) -> Result<SendInput, ()> {
    Ok(SendInput {
        to: required(string(args, "to_agent_id", false, 1, usize::MAX))?,
        text: required(string(args, "text", true, 1, 10_000))?,
        expects_reply: boolean(args, "expects_reply", Some(true))?.unwrap_or(true),
        approved_ask_id: string(args, "approved_ask_id", true, 1, 100)?,
        stop: boolean(args, "stop", None)?.unwrap_or(false),
    })
}

struct ReplyInput { message_id: String, text: String, expects_reply: bool, lesson: Option<String>, stop: bool }
fn reply_input(args: &Args) -> Result<ReplyInput, ()> {
    Ok(ReplyInput {
        message_id: required(string(args, "message_id", false, 1, usize::MAX))?,
        text: required(string(args, "text", true, 1, 10_000))?,
        expects_reply: boolean(args, "expects_reply", Some(false))?.unwrap_or(false),
        lesson: string(args, "lesson", true, 1, LESSON_LIMIT)?,
        stop: boolean(args, "stop", None)?.unwrap_or(false),
    })
}

struct DelegationInput { to: String, kind: String, task: String, acceptance: String, context: Option<String>, project: Option<String>, issue: Option<String> }
fn delegation_input(args: &Args) -> Result<DelegationInput, ()> {
    Ok(DelegationInput {
        to: required(string(args, "to_agent_id", false, 1, usize::MAX))?,
        kind: one_of(args, "kind", &["implementation", "testing", "validation", "review"])?,
        task: required(string(args, "task", true, 1, 1000))?,
        acceptance: required(string(args, "acceptance_criteria", true, 1, 3000))?,
        context: string(args, "context", true, 0, 3000)?,
        project: string(args, "project", true, 1, 200)?,
        issue: string(args, "issue", true, 1, 40)?,
    })
}

struct ReportInput { message_id: String, report: Value, lesson: Option<String> }
fn report_input(args: &Args) -> Result<ReportInput, ()> {
    let message_id = required(string(args, "message_id", false, 1, usize::MAX))?;
    let outcome = one_of(args, "outcome", &["passed", "failed", "blocked", "done"])?;
    let summary = required(string(args, "summary", true, 1, 2000))?;
    let evidence = required(string(args, "evidence", true, 1, 5000))?;
    let lesson = string(args, "lesson", true, 1, LESSON_LIMIT)?;
    Ok(ReportInput { message_id, report: json!({ "outcome": outcome, "summary": summary, "evidence": evidence }), lesson })
}

struct PostInput { channel: String, text: String, mentions: Vec<String>, expects_reply: bool, thread: Option<String> }
fn post_input(args: &Args) -> Result<PostInput, ()> {
    let mentions = match args.get("mention_agent_ids") {
        None => Vec::new(),
        Some(Value::Array(items)) if items.len() <= 24 => items.iter().map(|i| i.as_str().filter(|s| !s.is_empty()).map(str::to_string).ok_or(())).collect::<Result<_, _>>()?,
        Some(_) => return Err(()),
    };
    Ok(PostInput {
        channel: required(string(args, "channel", true, 1, 80))?,
        text: required(string(args, "text", true, 1, 10_000))?,
        mentions,
        expects_reply: boolean(args, "expects_reply", Some(true))?.unwrap_or(true),
        thread: string(args, "thread_id", true, 1, 80)?,
    })
}

// ---- reads of the Store --------------------------------------------------------------------------

fn agent_of(store: &Store, id: &str) -> Result<Value, MailError> {
    store.agent(id).cloned().ok_or_else(|| MailError { status: 404, message: "No agent with that id.".into() })
}

fn field(v: &Value, key: &str) -> String { js::string(jsjson::get(v, key)) }

/// `v[key]` as JavaScript reads it, undefined when missing (JSON.stringify then leaves the key out).
fn or_undefined(v: &Value, key: &str) -> Value { jsjson::get(v, key).cloned().unwrap_or_else(jsjson::undefined) }

/// manager.ts urgentFrom(id, fromId): the SuperAgent, or the agent's lead (on one of its projects, or
/// on an issue it holds), may reach it inside its turn and stop it.
fn urgent_from(store: &Store, issues: &[Map<String, Value>], id: &str, from: &str) -> bool {
    let Some(agent) = store.agent(id) else { return false };
    if js::is(agent, "role", "super") || from == id { return false; }
    if store.agents().find(|a| js::is(a, "role", "super")).is_some_and(|s| field(s, "id") == from) { return true; }
    let Some(sender) = store.agent(from) else { return false };
    if js::has(sender, "stoppedByUser") { return false; }
    let project_ids: Vec<String> = match jsjson::get(agent, "projectIds") {
        Some(Value::Array(ids)) => ids.iter().filter_map(|p| p.as_str().map(str::to_string)).collect(),
        _ => Vec::new(),
    };
    if project_ids.iter().filter_map(|p| store.project(p)).any(|p| js::is(p, "leadId", from)) { return true; }
    let lead_for = |issue: &Map<String, Value>| -> Option<String> {
        let project = issue.get("projectId").and_then(Value::as_str).filter(|p| !p.is_empty()).and_then(|p| store.project(p))?;
        let lead = project.get("leadId").and_then(Value::as_str).and_then(|l| store.agent(l))?;
        (!js::has(lead, "stoppedByUser")).then(|| field(lead, "id"))
    };
    issues.iter().any(|i| {
        let holds = ["claim", "review"].iter().any(|k| i.get(*k).and_then(|c| c.get("agentId")).and_then(Value::as_str) == Some(id));
        holds && (lead_for(i).as_deref() == Some(from) || i.get("batch").and_then(|b| b.get("leadId")).and_then(Value::as_str) == Some(from))
    })
}

/// manager.ts checkStop: who may stop another agent's turn with a message (ACH-149).
fn check_stop(store: &Store, issues: &[Map<String, Value>], sender: &Value, target: Option<&Value>) -> Result<(), MailError> {
    let Some(target) = target else { return fail(400, "stop works only on a message to an agent on this Mac, outside channels.") };
    if !js::is(sender, "role", "super") && !urgent_from(store, issues, &field(target, "id"), &field(sender, "id")) {
        let name = field(target, "name");
        return fail(403, format!("Only the SuperAgent or {name}'s lead can stop its turn. Send the message without stop; it arrives when {name}'s turn ends."));
    }
    Ok(())
}

/// A receipt with its notes: `{ ...receipt, mailNote?, stopNote?, ... }`, or the receipt itself.
fn noted(mut receipt: Value, notes: &[(&str, Option<String>)]) -> Value {
    for (key, note) in notes {
        if let Some(note) = note { js::set(&mut receipt, key, json!(note)); }
    }
    receipt
}

impl Comms {
    /// manager.ts commsCall: the tool's answer, with urgent mail for the caller's running turn.
    pub async fn comms_call(&self, core: &Runtime, issues: Option<Arc<Issues>>, token: &str, tool: &Value, args: &Value) -> Result<Value, MailError> {
        let result = self.comms_tool(core, issues, token, tool, args).await?;
        Ok(self.with_turn_mail(core, token, result).await)
    }

    /// manager.ts withCommsMail. A side answer's token never takes the agent's mail; Claude takes its
    /// mail through its own hook, so only other engines get it with a tool's answer.
    async fn with_turn_mail(&self, core: &Runtime, token: &str, result: Value) -> Value {
        let Some((id, false)) = (!token.is_empty()).then(|| self.tokens().agent_for(token)).flatten() else { return result };
        let claude = core.store.routing(|s| s.agent(&id).is_some_and(|a| js::is(a, "engine", "claude"))).await;
        let turns = self.turns();
        if claude || !turns.busy(&id) { return result; }
        let mail = match turns.mid_turn_mail_later(&id) {
            Some(later) => later.await,
            None => turns.mid_turn_mail(&id),
        };
        match mail {
            Some(mail) => json!({ MID_TURN_MAIL_KEY: mail, "result": result }),
            None => result,
        }
    }

    /// A tool another slice answers, or 503 until one registers it.
    async fn other_tool(&self, core: &Runtime, tool: &str, caller: &Value, args: &Value) -> Result<Value, MailError> {
        match self.tool(tool) {
            Some(handler) => handler.call(core, caller, args).await,
            None => fail(503, format!("{tool} is not live in the Rust core yet.")),
        }
    }

    /// manager.ts commsTool, for every tool this slice answers; the rest go to [`Comms::other_tool`].
    pub async fn comms_tool(&self, core: &Runtime, issues: Option<Arc<Issues>>, token: &str, raw_tool: &Value, given: &Value) -> Result<Value, MailError> {
        let tokens = self.tokens();
        let Some((id, side)) = (!token.is_empty()).then(|| tokens.agent_for(token)).flatten() else { return fail(401, "Agent credentials expired.") };
        let Some(raw) = raw_tool.as_str() else { return fail(400, "Unknown comms tool.") };
        let (tool, args) = canonical_tool(raw, given.as_object().cloned().unwrap_or_default());
        let tool = tool.as_str();
        if tool == "set_project_lead" { return fail(403, LEAD_USER_ONLY); }
        if !known_tool(tool) { return fail(400, "Unknown comms tool."); }
        let args_value = Value::Object(args.clone());
        if side && !SUPER_SIDE_COMMS.contains(&tool) { return fail(403, "A side answer can only read. Leave this to the main session."); }
        let direct = matches!(tool, "send_message" | "reply") && args.get("stop") != Some(&Value::Bool(true));
        let caller = if direct { core.store.routing(|s| agent_of(s, &id)).await? } else { agent_of(&*core.store.lock().await, &id)? };
        let is_super = js::is(&caller, "role", "super");
        if SUPER_TOOLS.contains(&tool) && !is_super { return fail(403, "Only the SuperAgent can run that command."); }
        if is_super && BROWSER_TOOLS.contains(&tool) && !SUPER_BROWSER_TOOLS.contains(&tool) {
            return fail(403, "The SuperAgent only looks at pages; it never clicks, types or runs scripts in them.");
        }
        if tool == "read_transcript" { return self.other_tool(core, tool, &caller, &args_value).await; }
        if EYES_TOOLS.contains(&tool) {
            if !has_eyes(&field(&caller, "role")) { return fail(403, "Only the SuperAgent, reviewers and testers have the GitHub, CI and screenshot tools."); }
            return self.other_tool(core, tool, &caller, &args_value).await;
        }
        match tool {
            "list_agents" => return self.list_agents(core, &id).await,
            "read_messages" => return self.with_mail(core, |m, cx| m.history(cx, &id)).await.map(Value::Array),
            "list_delegations" => return self.with_mail(core, |m, cx| m.delegations(cx, &id)).await.map(Value::Array),
            "list_channels" => return Ok(Value::Array(Channels::for_agent(&*core.store.lock().await, &id))),
            // manager.ts: `{ guide: openuiGuide() }`, the generated guide (ACH-529).
            "openui_guide" => return Ok(json!({ "guide": podcode_core::core_routes::OPENUI_GUIDE })),
            "engine_usage" => {
                let Some(board) = self.usage.get() else { return fail(503, "Engine usage is not available in this PodCode.") };
                return board.read(self.hooks().as_ref(), &core.presentation.engines().await, args.get("engine")).await;
            }
            "ref_get" | "ref_search" => return self.other_tool(core, tool, &caller, &args_value).await,
            "read_channel" => {
                let parsed = (|| -> Result<_, ()> { Ok((required(string(&args, "channel", true, 1, 80))?, int(&args, "limit", 1.0, 100.0, 30.0)?, string(&args, "thread", true, 1, 80)?)) })();
                let Ok((channel, limit, thread)) = parsed else { return fail(400, "Provide a channel id or name, and a limit from 1 to 100.") };
                let thread = thread.map(Value::String);
                return Channels::read(&*core.store.lock().await, &id, &channel, limit as usize, thread.as_ref());
            }
            _ => {}
        }
        // Outside a turn an agent may only answer an open request addressed to it.
        let turns = self.turns();
        if !turns.busy(&id) {
            let answer = match (tool, args.get("message_id").and_then(Value::as_str)) {
                ("report_result" | "reply", Some(message_id)) => self.with_mail(core, |m, cx| m.open_request(cx, &id, message_id, tool == "report_result")).await,
                _ => None,
            };
            if answer.is_none() { return fail(409, "Messages can only be sent during an active turn. Outside one you can only report_result or reply to an open request addressed to you."); }
        }
        let agent = if direct { core.store.routing(|s| agent_of(s, &id)).await? } else { agent_of(&*core.store.lock().await, &id)? };
        if tool == "set_task_summary" { return self.set_task_summary(core, &id, &args).await; }
        // Notes and decisions describe work, so plan-only agents may add them too (ACH-383).
        if tool == "note_add" || tool == "decision_add" { return refs_tools::add(core, self.hooks().as_ref(), &agent, tool, &args).await; }
        if ["remember", "forget", "create_walkthrough"].contains(&tool) || REF_TOOLS.contains(&tool) || BROWSER_TOOLS.contains(&tool)
            || CLAIM_TOOLS.contains(&tool) || WAKE_TOOLS.contains(&tool) || (is_super && SUPER_TOOLS.contains(&tool)) {
            return self.other_tool(core, tool, &agent, &args_value).await;
        }
        // Plan-only agents answer with findings; sending work to teammates needs the user's approval.
        if js::is(&agent, "autonomy", "readonly") && !is_super
            && (tool == "send_message" || tool == "delegate_task" || (tool == "reply" && args.get("expects_reply") == Some(&Value::Bool(true)))) {
            return fail(403, "Plan-only agents can reply with findings, but need the user's approval before sending work to teammates.");
        }
        // Only stop authorization consults the issue backlog. Keep the snapshot outside
        // the main Store lock and preserve the same empty fallback when unavailable.
        let issue_list = if matches!(tool, "send_message" | "reply") && args.get("stop") == Some(&Value::Bool(true)) {
            issues.as_ref().and_then(|i| i.store.issue_snapshot().ok())
        } else { None };
        let issue_list = issue_list.as_deref().unwrap_or_default();
        match tool {
            "post_to_channel" => self.post_to_channel(core, &agent, is_super, &args).await,
            "delegate_task" => self.delegate_task(core, &agent, is_super, &args).await,
            "report_result" => self.report_result(core, issues, &id, &args).await,
            "send_message" => self.send_message(core, &agent, is_super, issue_list, &args).await,
            _ => self.reply(core, &agent, is_super, issue_list, &args).await,
        }
    }

    /// manager.ts listAgents: this Mac's teammates the agent may see, then the paired Macs' agents it
    /// sees (ACH-D145 limit 5: none when awareness is off, unless it is on every project or the
    /// SuperAgent), with whether it may message them.
    async fn list_agents(&self, core: &Runtime, id: &str) -> Result<Value, MailError> {
        let hooks = self.hooks();
        let pairing = hooks.pairing().await;
        let engines = if self.usage.get().is_some() { core.presentation.engines().await } else { Value::Null };
        let (paired, projects) = (&pairing.agents, &pairing.projects);
        self.with_mail(core, |mailbox, cx| {
            let usage = |a: &mut Value, machine: Option<&str>| {
                if let Some(board) = self.usage.get() {
                    let u = board.field(&engines, &field(a, "engine"), machine);
                    js::set(a, "usage", u);
                }
            };
            let mut out: Vec<Value> = mailbox.teammates(cx, id)?.into_iter().map(|mut a| { usage(&mut a, None); a }).collect();
            if paired.is_empty() { return Ok(Value::Array(out)); }
            let source = agent_of(cx.store, id)?;
            let share = js::truthy(cx.store.settings().get("shareActivity"));
            let may = (js::is(&source, "role", "super") || !js::is(&source, "autonomy", "readonly")) && !mailbox.stopped(id);
            for a in paired {
                if !mailbox.sees(cx, id, a)? { continue; }
                let machine_id = split_remote_id(&field(a, "id")).map(|(m, _)| m).unwrap_or_default();
                let start = match jsjson::get(a, "projectIds") { Some(Value::Array(ids)) => ids.first().and_then(Value::as_str).map(str::to_string), _ => None };
                let project = start.and_then(|s| projects.iter().find(|p| field(p, "id") == s));
                let machine = jsjson::get(a, "machine");
                let mut view = Map::new();
                for key in ["id", "name", "engine", "role", "status"] { view.insert(key.into(), or_undefined(a, key)); }
                view.insert("machine".into(), machine.and_then(|m| jsjson::get(m, "name")).cloned().unwrap_or(Value::Null));
                view.insert("project".into(), project.map(|p| json!({ "name": or_undefined(p, "name"), "path": or_undefined(p, "path") })).unwrap_or(Value::Null));
                view.insert("allProjects".into(), if matches!(a.get("projectIds"), Some(Value::Null)) { json!(true) } else { jsjson::undefined() });
                view.insert("branch".into(), jsjson::get(a, "worktree").and_then(|w| jsjson::get(w, "branch")).cloned().unwrap_or(Value::Null));
                view.insert("canMessage".into(), json!(may && !js::is(a, "role", "super") && pairing.can_message(&machine_id)));
                view.insert("currentTask".into(), if share { jsjson::get(a, "currentTask").and_then(|t| jsjson::get(t, "summary")).cloned().unwrap_or(Value::Null) } else { jsjson::undefined() });
                view.insert("activity".into(), if share { or_undefined(a, "activity") } else { jsjson::undefined() });
                view.insert("queued".into(), or_undefined(a, "queued"));
                view.insert("lastActiveAt".into(), or_undefined(a, "lastActiveAt"));
                let mut view = Value::Object(view);
                // That machine's reading, never this Mac's under its name.
                let reading = if !machine_id.is_empty() { machine_id.clone() } else { machine.map(|m| field(m, "id")).filter(|m| !m.is_empty()).unwrap_or_else(|| "unknown-machine".into()) };
                usage(&mut view, Some(&reading));
                out.push(view);
            }
            Ok(Value::Array(out))
        }).await
    }

    /// set_task_summary: the running task's one-line summary, whitespace collapsed.
    async fn set_task_summary(&self, core: &Runtime, id: &str, args: &Args) -> Result<Value, MailError> {
        let Ok(summary) = required(string(args, "summary", true, 1, 280)) else { return fail(400, "Task summary must contain 1 to 280 characters.") };
        let now = self.now();
        let mut store = core.store.lock().await;
        let agent = store.agent_mut(id).ok_or_else(|| MailError { status: 404, message: "No agent with that id.".into() })?;
        let Some(mut task) = jsjson::get(agent, "currentTask").filter(|t| js::truthy(Some(t))).cloned() else { return fail(409, "There is no active task to describe.") };
        js::set(&mut task, "summary", json!(js::collapse_spaces(&summary)));
        js::set(agent, "currentTask", task.clone());
        js::set(agent, "lastActiveAt", crate::wakeups::js_number(now));
        let view = agent.clone();
        store.save();
        emit(core, json!({ "type": "agent", "agent": view }));
        Ok(task)
    }

    /// manager.ts stopForRedirect: a stop ends the target's running turn; the message it was handling
    /// is superseded (not failed), and the stop runs next. Nothing to do when it is not in a turn.
    /// Decide under the send's Store lock, before the mailbox can start the
    /// stop itself as a new turn on an idle recipient.
    fn redirect(&self, core: &Runtime, mailbox: &mut Mailbox, cx: &mut Ctx, target: &str, sender: &Value) {
        if !self.turns().stop_for_redirect(target) { return; }
        let name = field(sender, "name");
        mailbox.supersede(cx, target, &format!("Superseded: {name} stopped this turn with a new instruction."));
        let entry = json!({ "id": mailbox.new_id(), "kind": "system", "text": format!("{name} stopped this turn; its message runs once the work queued before it is done.") });
        if let Err(err) = add_entry(core, cx.store, target, entry, mailbox.now()) { eprintln!("podcode-core: could not write {target}'s transcript: {err}"); }
    }

    async fn post_to_channel(&self, core: &Runtime, agent: &Value, is_super: bool, args: &Args) -> Result<Value, MailError> {
        let Ok(input) = post_input(args) else { return fail(400, "Provide a channel id or name, 1 to 10,000 characters of text, and member ids to mention.") };
        // The SuperAgent's posts: the shared-history warning always; paused, no mentions that start agents (ACH-411).
        if is_super {
            let Some(desk) = self.super_desk() else { return not_live("The SuperAgent's channel posts", "its handoff gate, ACH-411") };
            desk.handoff_gate(core, agent, &input.text, !input.mentions.is_empty()).await?;
        }
        if js::is(agent, "autonomy", "readonly") && !input.mentions.is_empty() {
            return fail(403, "Plan-only agents can post findings, but need the user's approval before starting teammates. Post without mentions.");
        }
        let id = field(agent, "id");
        self.with_channels(core, |channels, cx| channels.post_as_agent(cx, &id, &input.channel, &input.text, &input.mentions, input.expects_reply, input.thread.as_deref())).await
    }

    async fn delegate_task(&self, core: &Runtime, agent: &Value, is_super: bool, args: &Args) -> Result<Value, MailError> {
        let Ok(input) = delegation_input(args) else { return fail(400, "Provide a recipient, task kind, task and acceptance criteria within the tool limits.") };
        let super_desk = if is_super { Some(self.super_desk().ok_or(MailError { status: 503, message: "The SuperAgent's handoffs are not live in the Rust core yet (its handoff gate, ACH-411).".into() })?) } else { None };
        let gate = match &super_desk {
            Some(d) => Some(d.handoff_gate(core, agent, &format!("{}\n{}\n{}", input.task, input.acceptance, input.context.as_deref().unwrap_or("")), true).await?),
            None => None,
        };
        let hooks = self.hooks();
        let id = field(agent, "id");
        let project = match &input.project {
            Some(p) => { let codes = refs_tools::known_codes(core, hooks.as_ref()); Some(refs_tools::ref_code(&*core.store.lock().await, &codes, p)?) }
            None => None,
        };
        let hint = if is_remote_id(&input.to) { String::new() } else {
            refs_tools::decision_hint(core, &input.to, format!("{}\n{}\n{}", input.task, input.acceptance, input.context.as_deref().unwrap_or("")), project.as_deref()).await
        };
        // The issue the work is for (ACH-D41), checked before sending as the issue tools check it (ACH-363):
        // scope, a claimed issue only its claimant's, one review thread.
        let desk = self.issue_desk();
        let issue = match &input.issue {
            Some(reference) => {
                let Some(desk) = &desk else { return not_live("Handing out an issue with delegate_task", "the issue tools, ACH-363") };
                let store = core.store.lock().await;
                let text = format!("{}\n{}\n{}", input.task, input.acceptance, input.context.as_deref().unwrap_or(""));
                Some(desk.check_hand_out(&store, agent, reference, &input.kind, &input.to, &text)?)
            }
            None => None,
        };
        // The SuperAgent hands out an issue only in an update turn (manager.ts issueHandOutGate).
        if let (Some(d), Some(_), "implementation") = (&super_desk, &issue, input.kind.as_str()) {
            d.hand_out_gate(core, agent, None, Some(&input.to)).await?;
        }
        let kind = input.kind.clone();
        let super_why = js::clip(input.context.as_deref().unwrap_or(&input.acceptance), 300);
        let super_task = js::clip(&js::collapse_spaces(&input.task), 160);
        let mut delegation = json!({ "kind": input.kind, "task": input.task, "acceptanceCriteria": input.acceptance, "context": input.context.map(Value::String).unwrap_or_else(jsjson::undefined) });
        if let Some(project) = project { js::set(&mut delegation, "project", json!(project)); }
        if let Some(issue) = &issue {
            let at = |k: &str| issue.get(k).cloned().unwrap_or(Value::Null);
            js::set(&mut delegation, "issue", json!({ "id": at("id"), "key": at("key"), "title": at("title") }));
        }
        let receipt = if is_remote_id(&input.to) {
            self.with_mail(core, |_, cx| Mailbox::check_delegate(cx, &id)).await?;
            let text = crate::state::texts::delegation_text(&delegation, "");
            self.send_paired(core, agent, &input.to, PairedSend { text, expects_reply: true, reply_to: None, delegation: Some(delegation) }).await?
        } else {
            self.with_mail(core, |m, cx| m.delegate(cx, &id, &input.to, delegation, &hint)).await?
        };
        // The issue records the handoff, and the recipient holds it as a claim would (ACH-147).
        let issue_note = match (&issue, &desk) {
            (Some(issue), Some(desk)) => desk.handed_out(core, &id, is_super, issue, &kind, &receipt).await,
            _ => None,
        };
        if let (Some(d), Some(gate)) = (&super_desk, &gate) {
            let on = issue.as_ref().and_then(|i| i.get("key")).and_then(Value::as_str).map(|k| format!(" on {k}")).unwrap_or_default();
            let summary = format!("Delegated {kind}{on} to {}: {super_task}", field(&receipt, "toName"));
            d.record_handoff(core, "delegate_task", &summary, &super_why, gate).await?;
        }
        let mail_note = self.receipt_note(&field(&receipt, "id"));
        let engine_note = if let Some(board) = self.usage.get() {
            let engines = core.presentation.engines().await;
            if let Some((machine, _)) = split_remote_id(&input.to) {
                let pairing = hooks.pairing().await;
                let store = core.store.lock().await;
                pairing.agents.iter().find(|a| js::is(a, "id", &input.to))
                    .and_then(|a| board.note(&engines, &store, a, &id, Some(&machine)))
            } else {
                let store = core.store.lock().await;
                store.agent(&input.to).and_then(|a| board.note(&engines, &store, a, &id, None))
            }
        } else { None };
        Ok(noted(receipt, &[("issueNote", issue_note), ("mailNote", mail_note), ("engineNote", engine_note)]))
    }

    async fn report_result(&self, core: &Runtime, issues: Option<Arc<Issues>>, id: &str, args: &Args) -> Result<Value, MailError> {
        let Ok(input) = report_input(args) else { return fail(400, "Provide the request message ID, outcome, summary and evidence within the tool limits.") };
        let lesson = if let Some(lesson) = &input.lesson {
            // Checked first, as manager.ts does: a repeat answers with the report already sent.
            let mut with_lesson = input.report.clone();
            js::set(&mut with_lesson, "lesson", json!(lesson));
            let (request, previous) = self.with_mail(core, |_, cx| Mailbox::check_report(cx, id, &input.message_id, &with_lesson, Some(lesson))).await?;
            if let Some(previous) = previous { return Ok(previous); }
            // The note is checked and its id known first, but written only once the report is sent.
            let project = jsjson::get(&request, "delegation").and_then(|d| jsjson::get(d, "project")).filter(|p| !p.is_null()).map(|p| js::string(Some(p)));
            Some((refs_tools::prepare_lesson(core, id, lesson, project, vec![format!("delegation:{}", input.message_id)]).await?, lesson.clone()))
        } else {
            None
        };
        let delegation = {
            let store = core.store.lock().await;
            store.message_index(&input.message_id).and_then(|i| jsjson::get(&store.messages()[i], "delegation").cloned())
        };
        let issue_id = delegation.as_ref().and_then(|d| jsjson::get(d, "issue")).map(|i| field(i, "id"));
        if issue_id.is_some() && issues.is_none() { return not_live("Reporting on a delegation with an issue", "the issues, ACH-343"); }
        let now = self.now();
        let mut report = input.report.clone();
        if let Some((note, text)) = &lesson { js::set(&mut report, "lesson", json!({ "id": note.id, "text": text })); }
        let sent = self.with_mail(core, |m, cx| m.report(cx, id, &input.message_id, report)).await?;
        if let Some(issue_id) = &issue_id {
            self.log_report(core, issues.clone(), id, &input.message_id, &input.report, &sent, now).await?;
            // manager.ts logReportOnIssue: a delegated review that holds the issue's review gives its verdict
            // with its report (ACH-147), as review_issue would: passed waits for the merge, failed goes back.
            let outcome = field(&input.report, "outcome");
            let reviewer = core.store.lock().await.agent(id).cloned();
            let holds = issues.as_ref().and_then(|live| live.store.issue(issue_id).ok()).is_some_and(|now| {
                let review = now.get("review");
                now.get("status").and_then(Value::as_str) == Some("in_review")
                    && review.and_then(|r| r.get("agentId")).and_then(Value::as_str) == Some(id)
                    && !review.and_then(|r| r.get("verdict")).is_some_and(|v| js::truthy(Some(v)))
            });
            let is_review = delegation.as_ref().is_some_and(|d| js::is(d, "kind", "review"));
            if let (Some(reviewer), Some(desk), true, true, true) = (reviewer, self.issue_desk(), is_review, outcome == "passed" || outcome == "failed", holds) {
                desk.reviewed(core, issue_id, &reviewer, outcome == "passed", &field(&input.report, "summary"), now).await?;
            }
        }
        // As manager.ts: the lesson is written after the report and its issue's log.
        let Some((note, _)) = lesson else { return Ok(sent) };
        Ok(noted(sent, &[("lessonError", note.commit(core))]))
    }

    fn paired_receipt(&self, receipt: Value) -> (Value, Option<String>) {
        let note = self.receipt_note(&field(&receipt, "id"));
        (receipt, note)
    }

    async fn send_message(&self, core: &Runtime, agent: &Value, is_super: bool, issues: &[Map<String, Value>], args: &Args) -> Result<Value, MailError> {
        let Ok(input) = send_input(args) else { return fail(400, "Provide a recipient ID and 1 to 10,000 characters of text.") };
        let super_desk = if is_super { Some(self.super_desk().ok_or(MailError { status: 503, message: "The SuperAgent's messages are not live in the Rust core yet (its handoff gate, ACH-411).".into() })?) } else { None };
        let gate = match &super_desk { Some(d) => Some(d.handoff_gate(core, agent, &input.text, true).await?), None => None };
        let turns = self.turns();
        let id = field(agent, "id");
        let remote = is_remote_id(&input.to);
        let target = if remote { None } else { core.store.routing(|store| store.agent(&input.to).cloned()).await };
        // An agent the user stopped: the SuperAgent reaches it only with the user's yes (ACH-120).
        let stopped = target.as_ref().is_some_and(|t| self.mail_stopped(&field(t, "id")));
        match (&input.approved_ask_id, &super_desk) {
            (Some(_), None) => return fail(403, "Only the SuperAgent uses approved_ask_id."),
            (Some(ask), Some(d)) => {
                let Some(target) = target.as_ref().filter(|_| stopped) else { return fail(409, "approved_ask_id is for an agent the user stopped, and this one is not stopped. Leave it out.") };
                d.use_stopped_approval(core, ask, target, "send_message").await?;
            }
            (None, Some(_)) if stopped => return fail(409, super::super_commands::stopped_hint(&field(target.as_ref().unwrap(), "name"))),
            _ => {}
        }
        if input.stop { check_stop(&*core.store.lock().await, issues, agent, target.as_ref())?; }
        // Recheck the target under the mailbox lock after asynchronous hint lookup.
        let mut user_turn = false;
        let hint = if remote { String::new() } else { refs_tools::decision_hint(core, &input.to, input.text.clone(), None).await };
        // The hint is extra: a message near the length limit goes without it.
        let text = if !hint.is_empty() && js::len(&input.text) + js::len(&hint) + 2 <= 10_000 { format!("{}\n\n{hint}", input.text) } else { input.text.clone() };
        let (receipt, mail_note) = if remote {
            let receipt = self.send_paired(core, agent, &input.to, PairedSend { text, expects_reply: input.expects_reply, reply_to: None, delegation: None }).await?;
            self.paired_receipt(receipt)
        } else {
            self.direct_mail(core, (!input.stop && !is_super).then_some(input.to.as_str()), |m, cx| {
                user_turn = input.stop && turns.in_user_turn(&input.to);
                let stop_now = input.stop && !user_turn;
                let mut metadata = Metadata::new();
                if stop_now { metadata.insert("stop".into(), json!(true)); }
                let receipt = m.send(cx, &id, &input.to, &text, input.expects_reply, metadata)?;
                let note = m.receipt_note(&field(&receipt, "id"));
                if stop_now { self.redirect(core, m, cx, &input.to, agent); }
                Ok::<_, MailError>((receipt, note))
            }).await?
        };
        if let (Some(d), Some(gate)) = (&super_desk, &gate) {
            d.record_handoff(core, "send_message", &format!("Messaged {}: {}", field(&receipt, "toName"), js::clip(&js::collapse_spaces(&input.text), 160)), "", gate).await?;
        }
        Ok(noted(receipt, &[("mailNote", mail_note), ("stopNote", user_turn.then(|| USER_TURN_STOP_NOTE.to_string()))]))
    }

    async fn reply(&self, core: &Runtime, agent: &Value, is_super: bool, issues: &[Map<String, Value>], args: &Args) -> Result<Value, MailError> {
        let Ok(input) = reply_input(args) else { return fail(400, format!("Provide the message ID and 1 to 10,000 characters of text, and a lesson of up to {LESSON_LIMIT} if any.")) };
        // The SuperAgent's replies: the shared-history warning always; paused, none that start a turn (ACH-411).
        if is_super {
            let Some(desk) = self.super_desk() else { return not_live("The SuperAgent's replies", "its handoff gate, ACH-411") };
            desk.handoff_gate(core, agent, &input.text, input.expects_reply).await?;
        }
        let id = field(agent, "id");
        let (original, asker, channel_known) = core.store.routing(|store| {
            let original = store.message_index(&input.message_id).map(|i| store.messages()[i].clone());
            // A stop in a reply goes to the asker, by plain mail only: not into a channel or to another Mac.
            let asker = original.as_ref()
                .filter(|o| input.stop && js::is(o, "toAgentId", &id) && !js::has(o, "channelId") && !is_remote_id(&field(o, "fromAgentId")))
                .and_then(|o| store.agent(&field(o, "fromAgentId")).cloned());
            let channel_known = original.as_ref().is_some_and(|o| js::has(o, "channelId") && store.channel(&field(o, "channelId")).is_some());
            if input.stop { check_stop(store, issues, agent, asker.as_ref())?; }
            Ok::<_, MailError>((original, asker, channel_known))
        }).await?;
        let turns = self.turns();
        let mut user_turn = false;
        let to_me = original.as_ref().is_some_and(|o| js::is(o, "toAgentId", &id));
        let mut text = input.text.clone();
        let lesson = match (&input.lesson, &original) {
            (None, _) => None,
            (Some(lesson), Some(o)) if to_me => {
                // Checked and numbered now, written only once the reply is sent (every send guard, length included).
                let delegation = jsjson::get(o, "delegation").filter(|d| js::truthy(Some(d)));
                let project = delegation.and_then(|d| jsjson::get(d, "project")).filter(|p| !p.is_null()).map(|p| js::string(Some(p)));
                let link = format!("{}:{}", if delegation.is_some() { "delegation" } else { "message" }, field(o, "id"));
                let note = refs_tools::prepare_lesson(core, &id, lesson, project, vec![link]).await?;
                text = format!("{text}\n\nLesson saved as {} (read it with ref_get).", note.id);
                Some(note)
            }
            _ => return fail(403, "You can only reply to messages addressed to you."),
        };
        let (sent, mail_note) = match &original {
            // Replying to a channel mention answers in the channel, where the user follows along.
            Some(o) if to_me && channel_known => (self.with_channels(core, |c, cx| c.reply_in_channel(cx, &id, o, &text, input.expects_reply)).await?, None),
            // An answer from a paired Mac's agent is answered there (ACH-112).
            Some(o) if to_me && is_remote_id(&field(o, "fromAgentId")) => {
                let receipt = self.send_paired(core, agent, &field(o, "fromAgentId"), PairedSend { text: text.clone(), expects_reply: input.expects_reply, reply_to: Some(o.clone()), delegation: None }).await?;
                self.paired_receipt(receipt)
            }
            _ => {
                let recipient = original.as_ref().filter(|o| !input.stop && !is_super && !js::has(o, "channelId"))
                    .and_then(|o| o["fromAgentId"].as_str());
                self.direct_mail(core, recipient, |m, cx| {
                    user_turn = asker.as_ref().is_some_and(|a| turns.in_user_turn(&field(a, "id")));
                    let stop_target = asker.as_ref().filter(|_| !user_turn);
                    let mut metadata = Metadata::new();
                    if stop_target.is_some() { metadata.insert("stop".into(), json!(true)); }
                    let receipt = m.reply(cx, &id, &input.message_id, &text, input.expects_reply, metadata)?;
                    let note = m.receipt_note(&field(&receipt, "id"));
                    if let Some(target) = stop_target { self.redirect(core, m, cx, &field(target, "id"), agent); }
                    Ok::<_, MailError>((receipt, note))
                }).await?
            }
        };
        let noted = noted(sent, &[("mailNote", mail_note), ("stopNote", user_turn.then(|| USER_TURN_STOP_NOTE.to_string()))]);
        let Some(note) = lesson else { return Ok(noted) };
        let id = note.id.clone();
        let error = note.commit(core);
        let mut out = noted;
        js::set(&mut out, "lesson", json!(id));
        Ok(self::noted(out, &[("lessonError", error)]))
    }
}

#[cfg(test)]
#[path = "comms_tools_tests.rs"]
mod tests;
