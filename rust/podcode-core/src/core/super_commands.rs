//! R11-7d (ACH-411): the SuperAgent's commands on the core's /api/comms, ports of manager.ts
//! superCommand and takeAction. Each is a CommsTool the dispatch reaches only for the SuperAgent, in
//! a turn (comms_tools.rs checks both). They change the backlog, the routines, the asks, the channels
//! and the agents through the services that own them, and log what they did in Decisions with how to
//! undo it (super.json's log; the undo route itself is ACH-388's).
//!
//! Held to the TypeScript manager by tests/fixtures/super/core-super-commands-golden.json
//! (tests/coreSuperCommandsGolden.test.ts), answers and files byte for byte.

use super::comms::{Comms, CommsService, CommsTool};
use super::issues::{Issues, IssuesService};
use super::runtime::{Runtime, Service};
use super::super_gate::{action_verdict, AskFirst};
use crate::state::js;
use crate::state::mailbox::MailError;
use crate::state::store::Store;
use serde_json::{json, Map, Value};
use std::sync::Arc;

/// A question waits at most a day (manager.ts ASK_TTL_MS), and so does a yes (APPROVAL_TTL_MS).
const ASK_TTL_MS: f64 = 24.0 * 60.0 * 60.0 * 1000.0;

/// The commands this slice answers (manager.ts SUPER_TOOLS, as they are ported).
pub const SUPER_COMMANDS: [&str; 3] = ["ask_user", "list_routines", "propose_routine"];

type Args = Map<String, Value>;

fn fail<T>(status: u16, message: impl Into<String>) -> Result<T, MailError> {
    Err(MailError { status, message: message.into() })
}

fn store_error(e: podcode_core::superstore::StoreError) -> MailError {
    MailError { status: e.status, message: e.message }
}

/// A string as zod reads `z.string().trim().min(min).max(max)`: Err(()) when it is not one, or its
/// trimmed length (UTF-16) is out of range; Ok(None) when absent and optional.
fn text(args: &Args, key: &str, min: usize, max: usize) -> Result<Option<String>, ()> {
    match args.get(key) {
        None => Ok(None),
        Some(Value::String(s)) => {
            let t = js::trim(s).to_string();
            let n = js::len(&t);
            if n < min || n > max { Err(()) } else { Ok(Some(t)) }
        }
        Some(_) => Err(()),
    }
}

fn need<T>(v: Result<Option<T>, ()>) -> Result<T, ()> {
    v.and_then(|v| v.ok_or(()))
}

/// A nested object, `.strict()` when `strict` (no other keys).
fn object<'a>(args: &'a Args, key: &str, allowed: &[&str], strict: bool) -> Result<Option<&'a Args>, ()> {
    match args.get(key) {
        None => Ok(None),
        Some(Value::Object(o)) if !strict || o.keys().all(|k| allowed.contains(&k.as_str())) => Ok(Some(o)),
        Some(_) => Err(()),
    }
}

/// The SuperAgent's command desk: the backlog and mail the commands change, and the clock.
pub struct SuperDesk {
    issues: Arc<Issues>,
    comms: Arc<Comms>,
    clock: Arc<dyn Fn() -> f64 + Send + Sync>,
}

/// The service: once the issues and mail are up, the commands are on the dispatch.
pub struct SuperCommandsService {
    issues: Arc<IssuesService>,
    comms: Arc<CommsService>,
}

impl SuperCommandsService {
    pub fn new(issues: Arc<IssuesService>, comms: Arc<CommsService>) -> SuperCommandsService {
        SuperCommandsService { issues, comms }
    }
}

impl Service for SuperCommandsService {
    fn name(&self) -> &'static str {
        "SuperAgent commands"
    }
    fn start(&self, _core: Arc<Runtime>) {
        let (Some(issues), Some(comms)) = (self.issues.issues(), self.comms.comms()) else { return };
        // manager.ts's clock: the contract clock in a contract run (ACH-344's), the wall clock otherwise.
        SuperDesk::new(issues, comms.clone(), Arc::new(wall_ms)).register(&comms);
    }
}

fn wall_ms() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0)
}

struct Tool {
    name: &'static str,
    desk: Arc<SuperDesk>,
}

impl CommsTool for Tool {
    fn call<'a>(&'a self, core: &'a Runtime, caller: &'a Value, args: &'a Value) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Value, MailError>> + Send + 'a>> {
        Box::pin(async move { self.desk.call(core, caller, self.name, &args.as_object().cloned().unwrap_or_default()).await })
    }
}

impl SuperDesk {
    pub fn new(issues: Arc<Issues>, comms: Arc<Comms>, clock: Arc<dyn Fn() -> f64 + Send + Sync>) -> Arc<SuperDesk> {
        Arc::new(SuperDesk { issues, comms, clock })
    }

    /// The commands on the dispatch, once mail is up.
    pub fn register(self: &Arc<Self>, comms: &Comms) {
        for name in SUPER_COMMANDS {
            comms.register_tool(name, Arc::new(Tool { name, desk: self.clone() }));
        }
    }

    fn now(&self) -> f64 {
        (self.clock)()
    }

    fn store(&self) -> Result<Arc<Issues>, MailError> {
        Ok(self.issues.clone())
    }

    async fn call(&self, core: &Runtime, caller: &Value, tool: &str, args: &Args) -> Result<Value, MailError> {
        match tool {
            "ask_user" => self.ask_user(core, caller, args).await,
            "list_routines" => Ok(json!({ "routines": self.store()?.store.routines().map_err(store_error)? })),
            "propose_routine" => self.propose_routine(core, args).await,
            _ => fail(503, format!("{tool} is not live in the Rust core yet.")),
        }
    }

    /// manager.ts recordSuper: the Decisions entry (its why on one line, at most 500), then the view out.
    async fn record(&self, core: &Runtime, action: Args) -> Result<Value, MailError> {
        let mut action = action;
        let why = action.get("why").and_then(Value::as_str).unwrap_or("").to_string();
        action.insert("why".into(), json!(js::clip(&why, 500)));
        let entry = self.store()?.store.record(&action, self.now()).map_err(store_error)?;
        self.publish(core).await;
        Ok(entry)
    }

    async fn publish(&self, core: &Runtime) {
        let _ = self.issues.publish(core).await;
    }

    // ---- ask_user ---------------------------------------------------------------------------

    /// manager.ts superCommand ask_user (ALL-D15): only for an ask-first step (for_action), a finished
    /// look demo's one OK (look_ok), or restarting an agent the user stopped (stopped_agent); one
    /// question at a time, and none waits more than a day.
    async fn ask_user(&self, core: &Runtime, _caller: &Value, args: &Args) -> Result<Value, MailError> {
        const KINDS: [&str; 13] = super::super_gate::ACTION_KINDS;
        let parsed = (|| -> Result<_, ()> {
            let question = need(text(args, "question", 1, 300))?;
            let detail = text(args, "detail", 0, 1500)?;
            let options = match args.get("options") {
                Some(Value::Array(items)) if (1..=4).contains(&items.len()) => items
                    .iter()
                    .map(|o| match o {
                        Value::String(s) if (1..=80).contains(&js::len(js::trim(s))) => Ok(js::trim(s).to_string()),
                        _ => Err(()),
                    })
                    .collect::<Result<Vec<_>, ()>>()?,
                _ => return Err(()),
            };
            let for_action = match object(args, "for_action", &[], false)? {
                Some(o) => {
                    let kind = need(text(o, "kind", 0, usize::MAX))?;
                    if !KINDS.contains(&kind.as_str()) { return Err(()); }
                    Some((kind, need(text(o, "target", 1, 200))?, text(o, "task", 1, 3000)?))
                }
                None => None,
            };
            let look_ok = object(args, "look_ok", &["walkthrough_id"], true)?.map(|o| need(text(o, "walkthrough_id", 1, 100))).transpose()?;
            let stopped = object(args, "stopped_agent", &["agent_id"], true)?.map(|o| need(text(o, "agent_id", 1, 100))).transpose()?;
            Ok((question, detail, options, for_action, look_ok, stopped))
        })();
        let Ok((question, detail, options, for_action, look_ok, stopped)) = parsed else {
            return fail(400, "Ask one question of up to 300 characters, with 1 to 4 options of up to 80 characters each.");
        };
        let purposes = [for_action.is_some(), look_ok.is_some(), stopped.is_some()].iter().filter(|p| **p).count();
        if purposes == 0 {
            return fail(400, "ALL-D15: decide this yourself and report what you chose in one line; the user can override. ask_user is only for a step your Autonomy setting makes ask-first (for_action), the one final OK on a finished look demo (look_ok with its walkthrough_id), or restarting an agent the user stopped (stopped_agent).");
        }
        if purposes > 1 {
            return fail(400, "ALL-D15: one ask has one purpose: for_action, look_ok or stopped_agent, not more.");
        }
        if let Some((kind, _, _)) = &for_action {
            let (level, ask_first) = {
                let store = core.store.lock().await;
                let settings = store.settings();
                (js::string(settings.get("superAutonomy")), AskFirst::from_json(settings.get("superAskFirst")))
            };
            let step = kind.replacen('_', " ", 1);
            match action_verdict(kind, &level, &ask_first) {
                "never" => return fail(400, format!("ALL-D15: {step} is never allowed, at any Autonomy level; there is nothing to ask.")),
                "act" => return fail(400, format!("ALL-D15: {step} is not ask-first at your Autonomy level ({level}): do it with take_action, without asking, and report it in one line.")),
                _ => {}
            }
        }
        // A question unanswered for a day is put aside and logged, so it never holds up this one.
        let issues = self.store()?;
        let now = self.now();
        for old in issues.store.expire_asks(now - ASK_TTL_MS, now).map_err(store_error)? {
            let question = js::string(old.get("question"));
            let mut action = Map::new();
            action.insert("tool".into(), json!("ask_user"));
            action.insert("summary".into(), json!(format!("Put aside a question the user had not answered in a day: \"{}\"", js::clip(&question, 120))));
            action.insert("why".into(), json!("ALL-D15: a question waits at most a day, so it never holds up a newer one."));
            self.record(core, action).await?;
        }
        if let Some(waiting) = issues.store.open_asks().map_err(store_error)?.first() {
            return fail(400, format!("ALL-D15: one question at a time. \"{}\" is still waiting for the user; put what else they must decide into one ask after it is answered, and decide the rest yourself.", js::clip(&js::string(waiting.get("question")), 120)));
        }
        if look_ok.is_some() {
            return fail(503, "A look OK (ask_user look_ok) is not live in the Rust core yet: its walkthroughs are read by ACH-411's follow-up.");
        }
        let mut input = Map::new();
        input.insert("question".into(), json!(question));
        if let Some(agent_ref) = stopped {
            let stopped = {
                let store = core.store.lock().await;
                teammate(&store, &agent_ref)?
            };
            let (id, name) = (js::string(stopped.get("id")), js::string(stopped.get("name")));
            if !self.comms.mail_stopped(&id) {
                return fail(400, format!("ALL-D15: {name} is not stopped by the user; there is nothing to ask. Message or delegate to it as usual."));
            }
            if let Some(detail) = detail.filter(|d| !d.is_empty()) { input.insert("detail".into(), json!(detail)); }
            input.insert("options".into(), json!([js::clip(&format!("Yes, restart {name}"), 80), "No"]));
            input.insert("stoppedAgent".into(), json!({ "agentId": id, "name": name }));
            let ask = issues.store.ask(&input, now).map_err(store_error)?;
            self.publish(core).await;
            let ask_id = js::string(ask.get("id"));
            return Ok(json!({ "asked": ask, "note": format!("The user sees it in PodCode. After a Yes, call new_session or send_message for {name} once with approved_ask_id \"{ask_id}\". Do not wait or ask again.") }));
        }
        // A step's approval: PodCode writes the choices, so the yes is always first and plain, and the
        // approval holds only for this task text (its hash), which the question shows.
        let (kind, target, task) = for_action.expect("one purpose");
        let _ = options;
        let detail = [detail.unwrap_or_default(), task.as_ref().map(|t| format!("The task, exactly:\n{t}")).unwrap_or_default()].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join("\n\n");
        input.insert("detail".into(), json!(detail));
        input.insert("options".into(), json!([js::clip(&format!("Yes, {} {target}", kind.replacen('_', " ", 1)), 80), "No"]));
        let mut action = Map::new();
        action.insert("kind".into(), json!(kind));
        action.insert("target".into(), json!(target));
        action.insert("taskHash".into(), json!(task_hash(task.as_deref())));
        if let Some(task) = task { action.insert("task".into(), json!(task)); }
        input.insert("forAction".into(), Value::Object(action));
        let ask = issues.store.ask(&input, now).map_err(store_error)?;
        self.publish(core).await;
        Ok(json!({ "asked": ask, "note": "The user sees it in PodCode; their answer arrives as a later turn. Do not wait or ask again." }))
    }

    // ---- routines ----------------------------------------------------------------------------

    /// manager.ts superCommand propose_routine: it waits for the user to confirm it.
    async fn propose_routine(&self, core: &Runtime, args: &Args) -> Result<Value, MailError> {
        let parsed = (|| -> Result<_, ()> {
            let name = need(text(args, "name", 1, 80))?;
            let schedule = match args.get("schedule") {
                Some(Value::Object(s)) if s.get("kind") == Some(&json!("daily")) => {
                    let at = need(text(s, "at", 0, usize::MAX))?;
                    let (h, m) = at.split_once(':').ok_or(())?;
                    if h.is_empty() || h.len() > 2 || m.len() != 2 || !h.bytes().chain(m.bytes()).all(|b| b.is_ascii_digit()) { return Err(()); }
                    json!({ "kind": "daily", "at": at })
                }
                Some(Value::Object(s)) if s.get("kind") == Some(&json!("every")) => {
                    let hours = s.get("hours").and_then(Value::as_f64).filter(|h| h.fract() == 0.0 && (1.0..=168.0).contains(h)).ok_or(())?;
                    json!({ "kind": "every", "hours": hours as i64 })
                }
                _ => return Err(()),
            };
            Ok((name, schedule, text(args, "project", 1, 200)?, need(text(args, "instruction", 1, 1000))?, need(text(args, "why", 1, 500))?))
        })();
        let Ok((name, schedule, project, instruction, why)) = parsed else {
            return fail(400, "Give a name, a schedule (daily at \"HH:MM\", or every 1 to 168 hours), an optional project, the instruction and a why.");
        };
        let project_id = match project {
            Some(p) => json!(project_ref(&*core.store.lock().await, &p)?),
            None => Value::Null,
        };
        let mut input = Map::new();
        input.insert("name".into(), json!(name));
        input.insert("instruction".into(), json!(instruction));
        input.insert("projectId".into(), project_id);
        input.insert("schedule".into(), schedule.clone());
        input.insert("why".into(), json!(why));
        let routine = self.store()?.store.add_routine(&input, false, self.now()).map_err(store_error)?;
        let mut action = Map::new();
        action.insert("tool".into(), json!("propose_routine"));
        action.insert("why".into(), json!(why));
        action.insert("undo".into(), json!({ "kind": "routine", "routineId": routine.get("id").cloned().unwrap_or(Value::Null) }));
        action.insert("summary".into(), json!(format!("Proposed the routine \"{}\" ({})", js::string(routine.get("name")), schedule_text(routine.get("schedule").unwrap_or(&schedule)))));
        self.record(core, action).await?;
        Ok(json!({ "proposed": routine, "note": "It waits for the user to confirm it in the Routines tab; it never runs before that." }))
    }
}

/// manager.ts taskHash: the first 16 hex digits of the trimmed task's SHA-256, or '' for none.
pub fn task_hash(task: Option<&str>) -> String {
    use sha2::{Digest, Sha256};
    match task.map(js::trim).filter(|t| !t.is_empty()) {
        Some(t) => Sha256::digest(t.as_bytes()).iter().map(|b| format!("{b:02x}")).collect::<String>()[..16].to_string(),
        None => String::new(),
    }
}

/// superAgent.ts scheduleText.
fn schedule_text(schedule: &Value) -> String {
    if schedule.get("kind") == Some(&json!("daily")) {
        format!("daily at {}", js::string(schedule.get("at")))
    } else {
        let hours = schedule.get("hours").and_then(Value::as_f64).unwrap_or(0.0);
        format!("every {} {}", crate::wakeups::js_number(hours).to_string().trim_matches('"'), if hours == 1.0 { "hour" } else { "hours" })
    }
}

/// manager.ts teammate: an agent by id or name (any case), never the SuperAgent itself.
fn teammate(store: &Store, reference: &str) -> Result<Value, MailError> {
    let key = js::trim(reference);
    let agent = store.agent(key).or_else(|| store.agents().find(|a| js::string(a.get("name")).to_lowercase() == key.to_lowercase())).cloned();
    let Some(agent) = agent else { return fail(404, format!("No agent called {key}.")) };
    if js::is(&agent, "role", "super") {
        return fail(400, "The SuperAgent cannot run that command on itself.");
    }
    Ok(agent)
}

/// manager.ts projectRef: a project by id or name (any case); its id.
fn project_ref(store: &Store, reference: &str) -> Result<String, MailError> {
    let key = js::trim(reference).to_lowercase();
    if let Some(p) = store.projects().find(|p| js::is(p, "id", js::trim(reference)) || js::string(p.get("name")).to_lowercase() == key) {
        return Ok(js::string(p.get("id")));
    }
    let settings = store.settings();
    let verdict = action_verdict("project", &js::string(settings.get("superAutonomy")), &AskFirst::from_json(settings.get("superAskFirst")));
    let add = if verdict == "ask" {
        "adding a new one is an ask-first step at your Autonomy level (ask_user with for_action, kind project)"
    } else {
        "add a new one yourself with take_action (kind project) if the work needs it, and say so in one line"
    };
    fail(404, format!("No project called {reference}. Use one of the user's projects; {add}."))
}

#[cfg(test)]
#[path = "super_commands_tests.rs"]
mod tests;
