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
pub const SUPER_COMMANDS: [&str; 15] = ["ask_user", "list_routines", "propose_routine", "take_action", "list_issues", "add_issue", "update_issue", "complete_issue", "create_channel", "update_channel", "create_agent", "update_agent", "new_session", "stop_agent", "read_transcript"];
/// Roles the SuperAgent may give: any role but its own (comms/tools.ts teamRole).
const TEAM_ROLES: [&str; 7] = ["dev", "lead", "reviewer", "tester", "planner", "scout", "custom"];
const ENGINES: [&str; 4] = ["claude", "codex", "orcacode", "antigravity"];
/// shared/issues.ts ISSUE_TEXT_MAX and ISSUE_TITLE_MAX.
const ISSUE_TEXT_MAX: usize = 4000;
const ISSUE_TITLE_MAX: usize = 120;

/// The issue statuses, current and old (shared/issues.ts ISSUE_STATUSES and its legacy names).
const STATUSES: [&str; 10] = ["needs_you", "in_review", "in_progress", "waiting", "todo", "backlog", "done", "canceled", "queued", "blocked"];
const PRIORITIES: [&str; 5] = ["urgent", "high", "normal", "low", "none"];

/// shared/autonomy.ts FULL_ACTIONS: the kinds Full does without asking, each with how it is undone.
const FULL_ACTIONS: [&str; 8] = ["merge", "restart", "push", "release", "deploy", "cleanup", "project", "costly"];
/// shared/autonomy.ts NEEDS_BACKUP.
const NEEDS_BACKUP: [&str; 2] = ["cleanup", "delete_data"];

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
    /// Approvals a take_action is using now (manager.ts reservedAsks), so two cannot both use one.
    reserved: std::sync::Mutex<std::collections::HashSet<String>>,
    /// The runtime, for the agent lifecycle's writes (attach).
    core: std::sync::OnceLock<std::sync::Weak<Runtime>>,
    /// take_action merge's gate and start (ACH-409's issue_merge), once set (ACH-429).
    merge: std::sync::OnceLock<Arc<super::issue_merge::IssueMerge>>,
    /// take_action restart's slot (ACH-430): restart_arming.rs's desk, once the service gives it.
    restart: std::sync::OnceLock<Arc<super::restart_arming::RestartDesk>>,
}

/// The service: once the issues and mail are up, the commands are on the dispatch.
pub struct SuperCommandsService {
    issues: Arc<IssuesService>,
    comms: Arc<CommsService>,
    merge: Option<Arc<super::issue_merge::IssueMergeService>>,
    restart: std::sync::OnceLock<Arc<super::restart_arming::RestartDesk>>,
}

impl SuperCommandsService {
    pub fn new(issues: Arc<IssuesService>, comms: Arc<CommsService>) -> SuperCommandsService {
        SuperCommandsService { issues, comms, merge: None, restart: std::sync::OnceLock::new() }
    }
    /// take_action merge goes through this service's gate and start (ACH-429).
    pub fn with_merge(mut self, merge: Arc<super::issue_merge::IssueMergeService>) -> SuperCommandsService {
        self.merge = Some(merge);
        self
    }
    /// The restart slot's desk take_action restart arms through (ACH-430).
    pub fn set_restart(&self, desk: Arc<super::restart_arming::RestartDesk>) {
        let _ = self.restart.set(desk);
    }
}

impl Service for SuperCommandsService {
    fn name(&self) -> &'static str {
        "SuperAgent commands"
    }
    fn start(&self, core: Arc<Runtime>) {
        let (Some(issues), Some(comms)) = (self.issues.issues(), self.comms.comms()) else { return };
        // The wall clock, as mail's and the issue tools' (not Comms::now: that takes the mailbox lock,
        // which a desk call inside with_mail already holds).
        let desk = SuperDesk::new(issues.clone(), comms.clone(), Arc::new(wall_ms));
        if let Some(merge) = &self.merge {
            desk.set_merge(merge.desk());
        }
        desk.attach(&core);
        if let Some(restart) = self.restart.get() {
            desk.set_restart(restart.clone());
        }
        desk.register(&comms);
        // The user's answer to an ask comes back to the SuperAgent as a turn of theirs.
        issues.set_hooks(Arc::new(Answers { core: Arc::downgrade(&core), comms }));
    }
}

/// manager.ts answerSuper's turn: the user answered one of the SuperAgent's asks (not dismissed), so
/// it gets the answer as the user's task. The transcript keeps only the user's words; the question
/// goes in the prompt, so a dream never reads it as something the user said.
pub(super) struct Answers {
    pub(super) core: std::sync::Weak<Runtime>,
    pub(super) comms: Arc<Comms>,
}

impl super::issues::IssueHooks for Answers {
    /// manager.ts addIssue: the SuperAgent's updates hear of an issue the user added (watcher.note), as
    /// "The user added an issue" under its key (ACH-576).
    fn issue_added(&self, issue: &Value) {
        let Some(core) = self.core.upgrade() else { return };
        let mut event = issue.clone();
        if let Value::Object(map) = &mut event { map.insert("at".into(), podcode_core::js::js_num(wall_ms())); }
        tokio::spawn(async move { core.store.lock().await.note_super(event); });
    }

    fn answered(&self, ask: &Value, answer: &str) {
        let Some(core) = self.core.upgrade() else { return };
        let comms = self.comms.clone();
        let (question, ask_id, answer) = (js::string(ask.get("question")), js::string(ask.get("id")), answer.to_string());
        tokio::spawn(async move {
            let super_id = core.store.lock().await.agents().find(|a| js::is(a, "role", "super")).map(|a| js::string(a.get("id")));
            let Some(super_id) = super_id else { return };
            let record = format!("If this answer approves something or sets a rule worth keeping, record it with decision_add (decided_by \"You\", links [\"ask:{ask_id}\"]); otherwise do not.");
            let prompt = format!("Answer to your question \"{question}\" (question {ask_id}): {answer}\n\n{record}");
            let task = json!({ "summary": js::clip(&answer, 280), "source": "user" });
            if let Err(e) = comms.turns().start_user_task(&super_id, &answer, &prompt, task, Value::Null, &[], None) {
                eprintln!("podcode-core: the SuperAgent's answer turn did not start: {e}");
            }
        });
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
        Arc::new(SuperDesk { issues, comms, clock, reserved: std::sync::Mutex::new(std::collections::HashSet::new()), core: std::sync::OnceLock::new(), merge: std::sync::OnceLock::new(), restart: std::sync::OnceLock::new() })
    }

    /// take_action merge's own part: ACH-409's gate and start (ACH-429).
    pub fn set_merge(&self, merge: Arc<super::issue_merge::IssueMerge>) {
        let _ = self.merge.set(merge);
    }

    /// take_action restart's slot (ACH-430).
    pub fn set_restart(&self, desk: Arc<super::restart_arming::RestartDesk>) {
        let _ = self.restart.set(desk);
    }

    /// recordSuper for another slice's take_action entry (the restart's, ACH-430).
    pub(super) async fn record_entry(&self, core: &Runtime, action: Args) -> Result<Value, MailError> {
        self.record(core, action).await
    }

    /// superStore.consumeAsk: an approval used, by the entry (or action) it was used for.
    pub(super) fn consume_ask(&self, ask_id: &str, by: &str) -> Result<(), MailError> {
        self.store()?.store.consume_ask(ask_id, by, self.now()).map_err(store_error)
    }

    /// The runtime the agent commands create and change agents in.
    pub fn attach(&self, core: &Arc<Runtime>) {
        let _ = self.core.set(Arc::downgrade(core));
    }

    /// The commands on the dispatch, once mail is up; the SuperAgent's handoffs go through this desk too.
    pub fn register(self: &Arc<Self>, comms: &Comms) {
        for name in SUPER_COMMANDS {
            comms.register_tool(name, Arc::new(Tool { name, desk: self.clone() }));
        }
        comms.set_super_desk(self.clone());
    }

    fn now(&self) -> f64 {
        (self.clock)()
    }

    fn store(&self) -> Result<Arc<Issues>, MailError> {
        Ok(self.issues.clone())
    }

    pub(super) async fn call(&self, core: &Runtime, caller: &Value, tool: &str, args: &Args) -> Result<Value, MailError> {
        match tool {
            "ask_user" => self.ask_user(core, caller, args).await,
            "list_routines" => Ok(json!({ "routines": self.store()?.store.routines().map_err(store_error)? })),
            "propose_routine" => self.propose_routine(core, args).await,
            "take_action" => self.take_action(core, caller, args).await,
            "list_issues" => self.list_issues(core, args).await,
            "add_issue" => self.add_issue(core, caller, args).await,
            "update_issue" | "complete_issue" => self.update_issue(core, caller, tool, args).await,
            "create_channel" => self.create_channel(core, caller, args).await,
            "update_channel" => self.update_channel(core, args).await,
            "create_agent" => self.create_agent(core, caller, args).await,
            "update_agent" => self.update_agent(core, caller, args).await,
            "new_session" | "stop_agent" => self.agent_command(core, caller, tool, args).await,
            "read_transcript" => self.read_transcript(core, args).await,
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
        let mut input = Map::new();
        input.insert("question".into(), json!(question));
        // The one final OK on a finished look demo: its walkthrough, with the screens, named in the ask.
        if let Some(walkthrough_id) = look_ok {
            let (agent_id, agent_name, title) = look_demo(core, &walkthrough_id).await?;
            let demo = format!("The look demo: walkthrough \"{}\" by {agent_name} ({walkthrough_id}).", js::string(title.as_ref()));
            input.insert("detail".into(), json!([detail.unwrap_or_default(), demo].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join("\n\n")));
            input.insert("options".into(), json!(options));
            let mut look = Map::new();
            look.insert("walkthroughId".into(), json!(walkthrough_id));
            look.insert("agentId".into(), json!(agent_id));
            if let Some(title) = title { look.insert("title".into(), title); }
            input.insert("lookOk".into(), Value::Object(look));
            let ask = issues.store.ask(&input, now).map_err(store_error)?;
            self.publish(core).await;
            return Ok(json!({ "asked": ask, "note": "The user sees it in PodCode; their answer arrives as a later turn. Do not wait or ask again." }));
        }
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

    /// manager.ts servesUser: the caller's turn is the user's task, or it handles mail in a
    /// conversation the user started (inUserWorkMail).
    async fn serves_user(&self, core: &Runtime, caller: &Value) -> bool {
        user_task(caller) || self.in_user_work_mail(core, caller).await
    }

    /// manager.ts inUserWorkMail: the agent is handling mail in a conversation the user started.
    async fn in_user_work_mail(&self, core: &Runtime, caller: &Value) -> bool {
        let id = js::string(caller.get("id"));
        self.comms
            .with_mail(core, |mailbox, cx| {
                let Some(message) = mailbox.active_message(cx, &id) else { return false };
                let conversation = js::string(message.get("conversationId"));
                cx.store.conversations().iter().any(|c| js::is(c, "id", &conversation) && js::truthy(c.get("userStarted")))
            })
            .await
    }

    // ---- take_action -------------------------------------------------------------------------

    /// manager.ts takeAction (ALL-D9): a step under the user's Autonomy setting, checked here. Never
    /// rewrites shared history; an ask-first step needs the user's yes to an ask_user question for
    /// exactly this task; removals name their backup. Then the step goes to the agent (or the agent is
    /// removed) and Decisions logs it with how to undo it.
    async fn take_action(&self, core: &Runtime, caller: &Value, args: &Args) -> Result<Value, MailError> {
        let parsed = (|| -> Result<_, ()> {
            let kind = need(text(args, "kind", 0, usize::MAX))?;
            if !super::super_gate::ACTION_KINDS.contains(&kind.as_str()) { return Err(()); }
            let summary = need(text(args, "summary", 1, 300))?;
            let why = need(text(args, "why", 1, 500))?;
            let agent = need(text(args, "agent", 1, 100))?;
            let task = text(args, "task", 1, 3000)?;
            let undo = text(args, "undo", 1, 1000)?;
            let target = text(args, "target", 1, 200)?;
            let branch = text(args, "branch", 1, 200)?;
            let issue = text(args, "issue", 1, 40)?;
            let commit = text(args, "commit", 0, usize::MAX)?;
            if let Some(c) = &commit {
                if !(7..=40).contains(&c.len()) || !c.bytes().all(|b| b.is_ascii_hexdigit()) { return Err(()); }
            }
            let project = text(args, "project", 1, 200)?;
            let backup = text(args, "backup", 1, 500)?;
            let no_undo = text(args, "no_undo", 1, 300)?;
            let approved = text(args, "approved_ask_id", 1, 100)?;
            Ok(Action { kind, summary, why, agent, task, undo, target, branch, issue, commit, project, backup, no_undo, approved })
        })();
        let Ok(input) = parsed else { return fail(400, "Give a kind, a summary, a why, the agent, and (except for remove_user_agent) the task.") };
        let kind = input.kind.as_str();
        let (level, ask_first, paused) = {
            let store = core.store.lock().await;
            let settings = store.settings();
            (js::string(settings.get("superAutonomy")), AskFirst::from_json(settings.get("superAskFirst")), js::truthy(settings.get("superPaused")))
        };
        let for_user = self.serves_user(core, caller).await;
        if !for_user && paused {
            return fail(409, "The user paused you. Start nothing on your own until they resume.");
        }
        // Shared history: rewrite_history never; other kinds get an early warning from the text (the
        // push check every agent's git runs is the real gate). A force_push the user approved is the one exception.
        let rewrite = if kind == "force_push" && input.approved.is_some() { None } else { super::super_gate::forbidden_git(&format!("{}\n{}", input.task.as_deref().unwrap_or(""), input.undo.as_deref().unwrap_or(""))) };
        if kind == "rewrite_history" || rewrite.is_some() {
            let asks = rewrite.map(|r| format!("That asks for {r}. ")).unwrap_or_default();
            return fail(403, format!("{asks}Rewriting or force-pushing shared history (main, tags, a pushed branch) is never allowed, at any Autonomy level. Find another way, such as a revert commit."));
        }
        if kind == "costly" && !for_user {
            let gate = crate::wakeups::gate::GateSettings::from_json(&Value::Object(core.store.lock().await.settings().clone()));
            if super::wakeups::daily_limit_reached(&gate, Some(&self.issues), None, self.now()) {
                return fail(409, "Today's budget is used. Costly work you start on your own waits for tomorrow: say so in one line, do not ask (ALL-D15). The user can raise the budget in Settings.");
            }
        }
        let target = teammate(&*core.store.lock().await, &input.agent)?;
        // An approval to remove one teammate cannot be redirected by supplying a different agent.
        let subject = if kind == "remove_user_agent" {
            js::string(target.get("name"))
        } else {
            js::trim(input.target.as_deref().or(input.branch.as_deref()).unwrap_or(&js::string(target.get("name")))).to_string()
        };
        // Its own new agents (made on its own) it may remove at any level; agents you made, it asks first.
        let own_agent = kind == "remove_user_agent" && js::is(&target, "createdBy", "super");
        let verdict = if own_agent { "act" } else { action_verdict(kind, &level, &ask_first) };
        let mut approval: Option<Value> = None;
        if verdict == "ask" {
            let issues = self.store()?;
            let super_id = js::string(caller.get("id"));
            let view = issues.store.view(Some(&super_id)).map_err(store_error)?;
            let found = input.approved.as_ref().and_then(|id| view.get("asks").and_then(Value::as_array).and_then(|asks| asks.iter().find(|a| js::is(a, "id", id))).cloned());
            let now = self.now();
            let why = match &found {
                None => Some("no approved_ask_id given".to_string()),
                Some(a) => {
                    let action = a.get("forAction");
                    let options = a.get("options").and_then(Value::as_array);
                    if action.is_none_or(|f| !js::is(f, "kind", kind) || js::string(f.get("target")).to_lowercase() != subject.to_lowercase()) {
                        Some(format!("that question was not for {kind} of \"{subject}\" (ask_user with for_action {{kind: \"{kind}\", target: \"{subject}\", task}})"))
                    } else if js::string(action.and_then(|f| f.get("taskHash"))) != task_hash(input.task.as_deref()) {
                        Some("the task is not the one the user approved (ask again with this task)".into())
                    } else if a.get("answeredAt").is_none() {
                        Some("the user has not answered it yet".into())
                    } else if js::truthy(a.get("dismissed")) || a.get("answer") != options.and_then(|o| o.first()) {
                        Some("the user did not choose Yes".into())
                    } else if a.get("consumedAt").is_some() || self.reserved.lock().unwrap().contains(&js::string(a.get("id"))) {
                        Some("that approval was used already".into())
                    } else if now - a.get("answeredAt").and_then(Value::as_f64).unwrap_or(0.0) > ASK_TTL_MS {
                        Some("that approval is over a day old".into())
                    } else {
                        None
                    }
                }
            };
            if let Some(why) = why {
                return fail(409, format!("Your Autonomy setting ({level}) asks the user first for {}: {why}. Ask with ask_user (for_action set; PodCode adds the Yes and No), then call take_action again with approved_ask_id.", kind.replacen('_', " ", 1)));
            }
            // Reserved now, before anything waits, so two calls cannot both use it; given back if this one fails.
            let id = js::string(found.as_ref().and_then(|a| a.get("id")));
            if !self.reserved.lock().unwrap().insert(id) {
                return fail(409, "That approval was used already.");
            }
            approval = found;
        }
        let result = self.take_approved(core, caller, &input, verdict, for_user, &target, approval.as_ref(), &level).await;
        if let Some(a) = &approval {
            self.reserved.lock().unwrap().remove(&js::string(a.get("id")));
        }
        result
    }

    /// manager.ts takeApprovedAction: the step's own checks, then the hand-off and the log.
    #[allow(clippy::too_many_arguments)]
    async fn take_approved(&self, core: &Runtime, caller: &Value, input: &Action, verdict: &str, for_user: bool, target: &Value, approval: Option<&Value>, level: &str) -> Result<Value, MailError> {
        let kind = input.kind.as_str();
        let project = match &input.project {
            Some(p) => {
                let store = core.store.lock().await;
                let id = project_ref(&store, p)?;
                store.project(&id).cloned()
            }
            None => None,
        };
        // merge's gate (ACH-409's issue_merge, ACH-429), before the step's other checks: the branch and the
        // exact commit a reviewer the user made passed; the tip the branch is at now is what is merged.
        let merge_tip = match (kind, self.merge.get()) {
            ("merge", Some(merge)) => Some(merge.gate(core, project.as_ref(), input.branch.as_deref(), input.commit.as_deref()).await?),
            ("merge", None) => return fail(503, "take_action merge is not live in the Rust core yet: the issue_merge service is not up."),
            _ => None,
        };
        // A force-push the user approves is for one feature branch of one project: never main, master,
        // the remote's default branch or a tag (ALL-D9: shared history is never rewritten), and its
        // token works only for that branch on that project's remotes (ACH-429, pushGuard.ts's).
        let force_push = if kind == "force_push" {
            let given = js::trim(input.branch.as_deref().unwrap_or(""));
            let raw = given.strip_prefix("refs/heads/").unwrap_or(given).to_string();
            let Some(project) = project.as_ref().filter(|_| !raw.is_empty()) else {
                return fail(400, "A force-push names its project and the branch (never main, a tag or the default branch).");
            };
            if raw.starts_with("refs/") || raw.starts_with("tags/") {
                return fail(403, "Tags are shared history: they are never force-pushed.");
            }
            let (dir, name) = (std::path::PathBuf::from(js::string(project.get("path"))), js::string(project.get("name")));
            if main_lines(&dir).await.contains(&raw) {
                return fail(403, format!("{raw} is a shared main line of {name}: it is never force-pushed, at any level. Push a revert instead."));
            }
            if git_out(&["rev-parse", "--verify", "--quiet", &format!("refs/tags/{raw}")], &dir).await.is_some() {
                return fail(403, format!("{raw} is a tag in {name}: tags are never force-pushed."));
            }
            let remotes = push_remotes(&dir).await;
            if remotes.is_empty() {
                return fail(400, format!("{name} has no remote to push to."));
            }
            Some((raw, remotes))
        } else {
            None
        };
        if NEEDS_BACKUP.contains(&kind) {
            let Some(backup) = input.backup.as_deref() else { return fail(400, "Name the backup (a ref in the project, or an existing path) before anything is removed.") };
            let backup = js::trim(backup);
            // A path: an existing folder or file under a backups folder, never / or a home folder itself.
            let path = std::path::Path::new(backup);
            let as_path = path.is_absolute() && path.exists() && path.components().any(|c| c.as_os_str().to_string_lossy().to_lowercase().contains("backup"));
            if !as_path {
                // A ref: a backup/* branch or tag in the project that holds the target commit.
                let Some(project) = &project else { return fail(400, "Name the project, so the backup ref can be checked there.") };
                let shaped = backup.strip_prefix("refs/heads/").or_else(|| backup.strip_prefix("refs/tags/")).unwrap_or(backup);
                let name_ok = shaped.strip_prefix("backup/").is_some_and(|rest| !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_alphanumeric() || b"_./-".contains(&b)));
                if !name_ok || Some(backup) == input.branch.as_deref() {
                    return fail(400, format!("The backup must be a backup/… ref (or a path in a backups folder), not \"{backup}\"."));
                }
                let target_ref = input.commit.clone().or_else(|| input.branch.as_ref().map(|b| format!("refs/heads/{b}")));
                let Some(target_ref) = target_ref else { return fail(400, "Name the branch or commit being removed, so the backup can be checked to hold it.") };
                let dir = std::path::PathBuf::from(js::string(project.get("path")));
                let name = js::string(project.get("name"));
                let ok = |r: Result<crate::work::git::GitResult, crate::work::git::Abort>| r.is_ok_and(|g| g.ok);
                if !ok(crate::work::git::read(&["rev-parse", "--verify", "--quiet", &format!("{backup}^{{commit}}")], &dir).await) {
                    return fail(400, format!("The backup \"{backup}\" does not exist in {name}. Make it first."));
                }
                if !ok(crate::work::git::read(&["merge-base", "--is-ancestor", &target_ref, backup], &dir).await) {
                    return fail(400, format!("The backup \"{backup}\" does not hold {}. Make it from that commit first.", input.commit.as_deref().or(input.branch.as_deref()).unwrap_or("")));
                }
            }
        }
        if verdict == "act" && FULL_ACTIONS.contains(&kind) && input.undo.is_none() && input.no_undo.is_none() {
            return fail(400, "Say how to undo it (undo), or why it cannot be undone (no_undo).");
        }
        // PodCode's own restart goes through the restart slot (ACH-215, ACH-430), not an agent's hand-made verifier.
        if kind == "restart" {
            let Some(restart) = self.restart.get().cloned() else { return fail(409, "The restart slot runs only in the PodCode app; it is not set up here.") };
            let how = super::restart_arming::How { why: &input.why, undo: input.undo.as_deref(), no_undo: input.no_undo.as_deref(), for_user, verdict, level, approval };
            return restart.arm(self, core, project.as_ref(), target, how).await;
        }
        let target_id = js::string(target.get("id"));
        let receipt = if let (Some(tip), Some(issue), Some(project), Some(merge)) = (&merge_tip, &input.issue, &project, self.merge.get()) {
            // Named by its issue (ACH-213): PodCode merges it itself (merge_issue), locked, at exactly that
            // commit, checked in a pinned worktree before main moves; the result comes back as an update.
            merge.start(&self.runtime()?, caller, issue, project, input.branch.as_deref().unwrap_or(""), tip).await?
        } else if kind == "remove_user_agent" {
            if self.comms.turns().busy(&target_id) {
                return fail(409, format!("{} is working. Stop it first.", js::string(target.get("name"))));
            }
            super::lifecycle::remove_idle_agent(&self.runtime()?, &target_id).await
                .map_err(|e| MailError { status: e.status, message: e.error })?;
            json!({ "removed": { "id": target_id, "name": target["name"] } })
        } else {
            let Some(task) = input.task.as_deref() else { return fail(400, "Give the task: what the agent should do, step by step.") };
            // A force-push the user approved: one token, good for one push, which PodCode's push check
            // accepts. Only from their yes to this exact push: with the switch off it acts without a
            // token, so the push check still refuses overwriting anything already pushed.
            let token = match (&force_push, verdict, approval) {
                (Some((branch, remotes)), "ask", Some(_)) => Some(crate::pushguard::shared().issue(branch, remotes).map_err(|e| MailError { status: 400, message: e })?),
                _ => None,
            };
            let backup = input.backup.as_ref().map(|b| format!(" Backup: {b}.")).unwrap_or_default();
            let criteria = match token {
                Some(token) => one_push_criteria(&token),
                None => format!("Do exactly this {} step and report_result with evidence (commands and their output).{backup} Ordinary pushes that overwrite or delete pushed history are refused by PodCode's push check.", kind.replacen('_', " ", 1)),
            };
            let delegation = json!({ "kind": "implementation", "task": task, "acceptanceCriteria": criteria, "context": input.why });
            let from = js::string(caller.get("id"));
            self.comms.with_mail(core, |mailbox, cx| mailbox.delegate(cx, &from, &target_id, delegation, "")).await?
        };
        let mut action = Map::new();
        action.insert("tool".into(), json!("take_action"));
        action.insert("why".into(), json!(input.why));
        action.insert("summary".into(), json!(js::clip(&input.summary, 300)));
        if for_user { action.insert("forUser".into(), json!(true)); }
        if verdict == "act" { action.insert("autonomy".into(), json!(level)); }
        if kind == "remove_user_agent" {
            let reason = input.no_undo.as_deref().filter(|_| input.undo.is_none()).unwrap_or("The agent is removed (its files are kept).");
            action.insert("noUndo".into(), json!(reason));
        } else if let Some(undo) = &input.undo {
            action.insert("undo".into(), json!({ "kind": "reverse", "how": undo, "agentId": target_id }));
        } else if let Some(no_undo) = &input.no_undo {
            action.insert("noUndo".into(), json!(no_undo));
        }
        let entry = self.record(core, action).await?;
        if let Some(a) = approval {
            self.store()?.store.consume_ask(&js::string(a.get("id")), &js::string(entry.get("id")), self.now()).map_err(store_error)?;
        }
        let mut result = json!({ "done": kind, "by": js::string(target.get("name")), "verdict": verdict, "receipt": receipt });
        // Only costly actions assign work. Operations such as merge and restart remain available.
        if let ("costly", Some(board)) = (kind, self.comms.usage.get()) {
            let engines = core.presentation.engines().await;
            let store = core.store.lock().await;
            if let Some(note) = board.note(&engines, &store, target, &js::string(caller.get("id")), None) {
                result["engineNote"] = json!(note);
            }
        }
        Ok(result)
    }

    // ---- the backlog -------------------------------------------------------------------------

    /// manager.ts superCommand list_issues and listIssues: the backlog, filtered; each issue without
    /// its activity (only its count), each relation with its target's key or gone.
    async fn list_issues(&self, core: &Runtime, args: &Args) -> Result<Value, MailError> {
        let parsed = (|| -> Result<_, ()> {
            let list = |key: &str, allowed: &[&str], max: usize| -> Result<Option<Vec<String>>, ()> {
                match args.get(key) {
                    None => Ok(None),
                    Some(Value::Array(items)) if items.len() <= max => items.iter().map(|v| v.as_str().filter(|s| allowed.contains(s)).map(str::to_owned).ok_or(())).collect::<Result<Vec<_>, ()>>().map(Some),
                    Some(_) => Err(()),
                }
            };
            let due = text(args, "due", 0, usize::MAX)?;
            if due.as_deref().is_some_and(|d| !["overdue", "today", "this_week", "none"].contains(&d)) { return Err(()); }
            Ok((list("status", &STATUSES, 10)?, list("priority", &PRIORITIES, 5)?, text(args, "assignee", 1, 100)?, text(args, "project", 1, 200)?, text(args, "label", 1, 30)?, due, text(args, "parent", 1, 40)?, text(args, "query", 1, 200)?))
        })();
        let Ok((statuses, priorities, assignee, project, label, due, parent, query)) = parsed else {
            return fail(400, "Filter by status, priority, assignee, project, label, due (overdue, today, this_week, none), parent or query.");
        };
        let statuses: Option<Vec<String>> = statuses.map(|s| s.iter().map(|x| status_from(x).to_string()).collect());
        let issues = self.store()?;
        let all = issues.store.issues().map_err(store_error)?;
        let (project, assignee_id) = {
            let store = core.store.lock().await;
            let project: Option<Option<String>> = match &project {
                None => None,
                Some(p) if p.to_uppercase() == crate::state::texts::NO_PROJECT_CODE => Some(None),
                Some(p) => Some(Some(match store.projects().find(|x| js::string(x.get("code")) == p.to_uppercase()) {
                    Some(x) => js::string(x.get("id")),
                    None => project_ref(&store, p)?,
                })),
            };
            let lower = assignee.as_ref().map(|a| a.to_lowercase());
            let assignee_id = match (&assignee, lower.as_deref()) {
                (Some(a), Some(l)) if l != "user" && l != "none" => Some(js::string(teammate(&store, a)?.get("id"))),
                _ => None,
            };
            (project, assignee_id)
        };
        let assignee = assignee.map(|a| a.to_lowercase());
        let parent_id = match &parent {
            Some(p) => Some(issue_field(&Value::Object(issues.store.issue_by_ref(p).map_err(store_error)?), "id")),
            None => None,
        };
        let words: Vec<String> = query.unwrap_or_default().to_lowercase().split_whitespace().map(str::to_owned).collect();
        let now = self.now();
        let zone = podcode_core::localtime::process_zone();
        let day = |at: f64| podcode_core::localtime::local(&zone, at).map(|t| t.date_key()).unwrap_or_default();
        let (today, week_end) = (day(now), day(now + 6.0 * 86_400_000.0));
        let by_id: std::collections::HashMap<String, &Map<String, Value>> = all.iter().map(|i| (js::string(i.get("id")), i)).collect();
        let shown: Vec<Value> = all
            .iter()
            .filter(|i| {
                let i = Value::Object((*i).clone());
                let f = |k: &str| issue_field(&i, k);
                let due_date = f("dueDate");
                statuses.as_ref().is_none_or(|s| s.contains(&f("status")))
                    && priorities.as_ref().is_none_or(|p| p.contains(&f("priority")))
                    && project.as_ref().is_none_or(|p| match p { None => i.get("projectId").is_none_or(Value::is_null), Some(id) => f("projectId") == *id })
                    && !(assignee.as_deref() == Some("user") && !js::truthy(i.get("forUser")))
                    && !(assignee.as_deref() == Some("none") && (js::truthy(i.get("agentId")) || js::truthy(i.get("forUser"))))
                    && assignee_id.as_ref().is_none_or(|a| f("agentId") == *a)
                    && label.as_ref().is_none_or(|l| i.get("labels").and_then(Value::as_array).is_some_and(|ls| ls.iter().any(|x| x.as_str() == Some(&l.to_lowercase()))))
                    && parent_id.as_ref().is_none_or(|p| f("parentId") == *p)
                    && !(due.as_deref() == Some("none") && !due_date.is_empty())
                    && !(due.as_deref() == Some("overdue") && !(!due_date.is_empty() && due_date < today && crate::wakeups::is_open_status(Some(&f("status")))))
                    && !(due.as_deref() == Some("today") && due_date != today)
                    && !(due.as_deref() == Some("this_week") && !(!due_date.is_empty() && due_date >= today && due_date <= week_end))
                    && (words.is_empty() || {
                        let hay = format!("{} {} {}", f("key"), f("title"), f("text")).to_lowercase();
                        words.iter().all(|w| hay.contains(w.as_str()))
                    })
            })
            .map(|i| {
                let mut out = Map::new();
                for (k, v) in i {
                    if k != "activity" && k != "relations" { out.insert(k.clone(), v.clone()); }
                }
                let relations: Vec<Value> = i.get("relations").and_then(Value::as_array).cloned().unwrap_or_default().into_iter().map(|r| {
                    let mut r = r.as_object().cloned().unwrap_or_default();
                    match by_id.get(&js::string(r.get("issueId"))) {
                        Some(target) => { r.insert("key".into(), target.get("key").cloned().unwrap_or(Value::Null)); }
                        None => { r.insert("gone".into(), json!(true)); }
                    }
                    Value::Object(r)
                }).collect();
                out.insert("relations".into(), Value::Array(relations));
                let parent = i.get("parentId").and_then(Value::as_str).unwrap_or("").to_string();
                if !parent.is_empty() && !by_id.contains_key(&parent) { out.insert("parentGone".into(), json!(true)); }
                if js::is(&Value::Object(i.clone()), "status", "in_review") && !js::truthy(i.get("agentId")) && !js::truthy(i.get("forUser")) { out.insert("unowned".into(), json!(true)); }
                out.insert("activityCount".into(), json!(i.get("activity").and_then(Value::as_array).map_or(0, Vec::len)));
                Value::Object(out)
            })
            .collect();
        Ok(json!({ "issues": shown }))
    }

    /// manager.ts issueHandOutGate: handing out an issue (to an agent, or into progress) waits while the
    /// user paused it, and never happens while it handles a report on the user's own work.
    pub(super) async fn hand_out_gate(&self, core: &Runtime, caller: &Value, status: Option<&str>, agent_id: Option<&str>) -> Result<(), MailError> {
        if status != Some("in_progress") && agent_id.is_none_or(str::is_empty) {
            return Ok(());
        }
        let paused = js::truthy(core.store.lock().await.settings().get("superPaused"));
        let in_mail = self.in_user_work_mail(core, caller).await;
        if paused && !user_task(caller) && !in_mail {
            return fail(409, "The user paused you. Hand out no issues until they resume.");
        }
        if in_mail {
            return fail(409, "Hand out issues only in update turns, not while handling a report or reply on work the user asked for. Finish this turn; the next update lists the queued issues.");
        }
        Ok(())
    }

    /// manager.ts superCommand add_issue.
    async fn add_issue(&self, core: &Runtime, caller: &Value, args: &Args) -> Result<Value, MailError> {
        let parsed = (|| -> Result<_, ()> {
            Ok((need(text(args, "text", 1, ISSUE_TEXT_MAX))?, text(args, "title", 1, ISSUE_TITLE_MAX)?, text(args, "project", 1, 200)?, status(args)?, priority(args)?, due(args)?, labels(args)?, text(args, "parent", 1, 40)?, text(args, "assignee", 0, 100)?, need(text(args, "why", 1, 500))?))
        })();
        let Ok((body, title, project, status, priority, due_date, labels, parent, assignee, why)) = parsed else {
            return fail(400, "Give the issue's description (text), and optionally a title, project, status, priority, due_date, labels, parent and assignee, and a why.");
        };
        let assignee = match &assignee { Some(a) => Some(self.assignee(core, a).await?), None => None };
        self.hand_out_gate(core, caller, status.as_deref(), assignee.as_ref().and_then(|a| a.0.as_deref())).await?;
        let project_id = match &project { Some(p) => Some(project_ref(&*core.store.lock().await, p)?), None => None };
        let issues = self.store()?;
        let parent_id = match &parent { Some(p) => Some(issue_field(&Value::Object(issues.store.issue_by_ref(p).map_err(store_error)?), "id")), None => None };
        let input = podcode_core::superstore::NewIssue {
            text: json!(body),
            project_id,
            by_user: false,
            title: title.map(Value::String),
            status: status.map(Value::String),
            priority: priority.map(Value::String),
            due_date: due_date.filter(|d| !d.is_empty()).map(Value::String),
            labels,
            parent_id,
        };
        let now = self.now();
        // A key with the project's current code (manager.ts's SuperStore reads it live).
        issues.refresh_codes(core).await;
        let mut issue = issues.store.add_issue(&input, now).map_err(store_error)?;
        if let Some((agent_id, for_user)) = &assignee {
            if agent_id.as_deref().is_some_and(|a| !a.is_empty()) || *for_user {
                let patch = podcode_core::superstore::Patch { agent_id: agent_id.clone().map(Value::String), for_user: Some(*for_user), ..Default::default() };
                issue = issues.store.update_issue(&issue_field(&Value::Object(issue.clone()), "id"), &patch, now, &podcode_core::superstore::Actor::Super).map_err(store_error)?;
            }
        }
        let issue = Value::Object(issue);
        let mut action = Map::new();
        action.insert("tool".into(), json!("add_issue"));
        action.insert("why".into(), json!(why));
        action.insert("undo".into(), json!({ "kind": "issue", "issueId": issue_field(&issue, "id"), "before": null }));
        action.insert("summary".into(), json!(format!("Added the issue {} \"{}\"", issue_field(&issue, "key"), js::clip(&issue_field(&issue, "title"), 120))));
        self.record(core, action).await?;
        Ok(json!({ "added": issue }))
    }

    /// manager.ts issueToolAssignee: '' or none for nobody, user for the user, else an agent.
    async fn assignee(&self, core: &Runtime, raw: &str) -> Result<(Option<String>, bool), MailError> {
        if raw.is_empty() || raw.to_lowercase() == "none" {
            return Ok((Some(String::new()), false));
        }
        if raw.to_lowercase() == "user" {
            return Ok((None, true));
        }
        let agent = teammate(&*core.store.lock().await, raw)?;
        Ok((Some(js::string(agent.get("id"))), false))
    }

    /// manager.ts superCommand update_issue and complete_issue.
    async fn update_issue(&self, core: &Runtime, caller: &Value, tool: &str, args: &Args) -> Result<Value, MailError> {
        let complete = tool == "complete_issue";
        let parsed = (|| -> Result<_, ()> {
            let issue_id = need(text(args, "issue_id", 1, 40))?;
            let why = need(text(args, "why", 1, 500))?;
            let notes = text(args, "notes", 0, 1000)?;
            if complete {
                return Ok(Update { issue_id, why, notes, ..Default::default() });
            }
            let parent = match args.get("parent") {
                Some(Value::String(p)) if js::trim(p).is_empty() && p.is_empty() => Some(String::new()),
                _ => text(args, "parent", 1, 40)?,
            };
            let relations = match args.get("relations") {
                None => None,
                Some(Value::Array(items)) if items.len() <= 50 => Some(items.iter().map(|r| {
                    let r = r.as_object().ok_or(())?;
                    let kind = need(text(r, "type", 0, usize::MAX))?;
                    if !["blocks", "related", "duplicate_of"].contains(&kind.as_str()) { return Err(()); }
                    Ok((kind, need(text(r, "issue", 1, 40))?))
                }).collect::<Result<Vec<_>, ()>>()?),
                Some(_) => return Err(()),
            };
            Ok(Update {
                issue_id, why, notes,
                status: status(args)?, text: text(args, "text", 1, ISSUE_TEXT_MAX)?, title: text(args, "title", 1, ISSUE_TITLE_MAX)?,
                priority: priority(args)?, due_date: due(args)?, labels: labels(args)?, parent, relations,
                assignee: text(args, "assignee", 0, 100)?, agent_id: text(args, "agent_id", 0, 100)?, delegation_id: text(args, "delegation_id", 0, 100)?,
                comment: text(args, "comment", 1, ISSUE_TEXT_MAX)?,
            })
        })();
        let Ok(input) = parsed else {
            return fail(400, "Give the issue id or key, what to change (status, text, title, priority, due_date, labels, parent, relations, assignee, agent_id, delegation_id, notes or comment), and a why.");
        };
        if !complete && input.status.is_none() && input.text.is_none() && input.title.is_none() && input.priority.is_none() && input.due_date.is_none() && input.labels.is_none() && input.parent.is_none() && input.relations.is_none() && input.assignee.is_none() && input.agent_id.is_none() && input.delegation_id.is_none() && input.notes.is_none() && input.comment.is_none() {
            return fail(400, "Say what to change: status, text, title, priority, due_date, labels, parent, relations, assignee, agent_id, delegation_id, notes or comment.");
        }
        // assignee is the new name for agent_id, and can also be the user.
        let assignee: Option<(Option<String>, bool)> = match (&input.assignee, &input.agent_id) {
            (Some(a), _) => Some(self.assignee(core, a).await?),
            (None, Some(a)) if a.is_empty() => Some((Some(String::new()), false)),
            (None, Some(a)) => Some((Some(js::string(teammate(&*core.store.lock().await, a)?.get("id"))), false)),
            _ => None,
        };
        if !complete {
            self.hand_out_gate(core, caller, input.status.as_deref(), assignee.as_ref().and_then(|a| a.0.as_deref())).await?;
        }
        let issues = self.store()?;
        let before = Value::Object(issues.store.issue_by_ref(&input.issue_id).map_err(store_error)?);
        // Into review only with someone holding it (ACH-147, M1).
        if !complete && input.status.as_deref() == Some("in_review") && issue_field(&before, "status") != "in_review" && !js::truthy(before.get("claim")) && assignee.as_ref().and_then(|a| a.0.as_deref()).is_none_or(str::is_empty) {
            return fail(409, format!("{} has no one holding it, so it cannot go into review: give it to its developer (assignee), or let them submit_issue.", issue_field(&before, "key")));
        }
        let relations = match &input.relations {
            Some(list) => {
                let had: Vec<String> = before.get("relations").and_then(Value::as_array).map(|r| r.iter().map(|x| issue_field(x, "issueId")).collect()).unwrap_or_default();
                let mut out = Vec::new();
                for (kind, issue) in list {
                    let id = if had.contains(issue) { issue.clone() } else { issue_field(&Value::Object(issues.store.issue_by_ref(issue).map_err(store_error)?), "id") };
                    out.push(json!({ "type": kind, "issueId": id }));
                }
                Some(Value::Array(out))
            }
            None => None,
        };
        let parent_id = match &input.parent {
            Some(p) if p.is_empty() => Some(Value::Null),
            Some(p) => Some(json!(issue_field(&Value::Object(issues.store.issue_by_ref(p).map_err(store_error)?), "id"))),
            None => None,
        };
        let patch = podcode_core::superstore::Patch {
            status: if complete { Some(json!("done")) } else { input.status.clone().map(Value::String) },
            text: input.text.clone().map(Value::String),
            title: input.title.clone().map(Value::String),
            priority: input.priority.clone().map(Value::String),
            due_date: input.due_date.clone().map(Value::String),
            labels: input.labels.clone(),
            parent_id,
            relations,
            agent_id: assignee.as_ref().and_then(|a| a.0.clone()).map(Value::String),
            for_user: assignee.as_ref().map(|a| a.1),
            delegation_id: input.delegation_id.clone().map(Value::String),
            notes: input.notes.clone().map(Value::String),
            comment: input.comment.clone().map(Value::String),
            ..Default::default()
        };
        let issue = Value::Object(issues.store.update_issue(&issue_field(&before, "id"), &patch, self.now(), &podcode_core::superstore::Actor::Super).map_err(store_error)?);
        let who = if !issue_field(&issue, "agentId").is_empty() {
            core.store.lock().await.agent(&issue_field(&issue, "agentId")).map(|a| js::string(a.get("name")))
        } else if js::truthy(issue.get("forUser")) { Some("you".to_string()) } else { None };
        let summary = if complete {
            format!("Completed the issue {} \"{}\"", issue_field(&issue, "key"), js::clip(&issue_field(&issue, "title"), 120))
        } else {
            let mut changed: Vec<String> = Vec::new();
            if issue_field(&issue, "status") != issue_field(&before, "status") { changed.push(issue_field(&issue, "status").replacen('_', " ", 1)); }
            if let Some(who) = &who {
                if issue.get("agentId") != before.get("agentId") || js::truthy(issue.get("forUser")) != js::truthy(before.get("forUser")) { changed.push(format!("given to {who}")); }
            }
            if issue_field(&issue, "priority") != issue_field(&before, "priority") { changed.push(format!("priority {}", issue_field(&issue, "priority"))); }
            for (given, word) in [(input.text.is_some(), "reworded"), (input.title.is_some(), "retitled"), (input.notes.is_some(), "notes"), (input.comment.is_some(), "comment"), (input.labels.is_some(), "labels"), (input.relations.is_some(), "relations"), (input.parent.is_some(), "parent"), (input.due_date.is_some(), "due date")] {
                if given { changed.push(word.into()); }
            }
            let changed = if changed.is_empty() { "updated".to_string() } else { changed.join(", ") };
            format!("Issue {} \"{}\": {changed}", issue_field(&issue, "key"), js::clip(&issue_field(&issue, "title"), 100))
        };
        let mut action = Map::new();
        action.insert("tool".into(), json!(tool));
        action.insert("why".into(), json!(input.why));
        action.insert("undo".into(), json!({ "kind": "issue", "issueId": issue_field(&issue, "id"), "before": before }));
        action.insert("summary".into(), json!(summary));
        self.record(core, action).await?;
        Ok(json!({ "updated": issue }))
    }

    // ---- channels ----------------------------------------------------------------------------

    /// Paused, the SuperAgent starts nothing on its own (ALL-D9): only the user's work goes.
    async fn paused_gate(&self, core: &Runtime, caller: &Value) -> Result<(), MailError> {
        let paused = js::truthy(core.store.lock().await.settings().get("superPaused"));
        if paused && !user_task(caller) && !self.in_user_work_mail(core, caller).await {
            return fail(409, "The user paused you. Start nothing on your own until they resume.");
        }
        Ok(())
    }

    /// manager.ts superCommand new_session and stop_agent, through the turn loop. A fresh session would
    /// lift a Stop the user pressed, so only their yes restarts a stopped agent; paused, a fresh session
    /// (an agent working again) waits for the user too.
    async fn agent_command(&self, core: &Runtime, caller: &Value, tool: &str, args: &Args) -> Result<Value, MailError> {
        let parsed = (|| -> Result<_, ()> { Ok((need(text(args, "agent_id", 1, 100))?, need(text(args, "why", 1, 500))?, text(args, "approved_ask_id", 1, 100)?)) })();
        let Ok((reference, why, approved)) = parsed else { return fail(400, "Give the agent id or name, and a why.") };
        let agent = teammate(&*core.store.lock().await, &reference)?;
        let new_session = tool == "new_session";
        if new_session {
            self.paused_gate(core, caller).await?;
        }
        let id = js::string(agent.get("id"));
        if new_session && self.comms.mail_stopped(&id) {
            let Some(ask) = approved else { return fail(409, stopped_hint(&js::string(agent.get("name")))) };
            self.use_stopped_approval(core, &ask, &agent, tool).await?;
        }
        let Some(done) = self.comms.turns().agent_command(&id, new_session) else {
            return fail(503, format!("{tool} is not live in the Rust core yet: it needs the turn loop (ACH-346)."));
        };
        done.await?;
        let name = js::string(core.store.lock().await.agent(&id).and_then(|a| a.get("name")).or(agent.get("name")));
        let mut action = Map::new();
        action.insert("tool".into(), json!(tool));
        action.insert("why".into(), json!(why));
        action.insert("summary".into(), json!(if new_session { format!("Started a fresh session for {name}") } else { format!("Stopped {name}'s turn") }));
        self.record(core, action).await?;
        Ok(json!({ "done": true, "agent": name }))
    }

    /// manager.ts pairedAgent: a namespaced id must be in the paired snapshot.
    /// Local ids and names win over remote names, which must be unambiguous.
    async fn transcript_entries(&self, core: &Runtime, reference: &str) -> Result<(Value, Vec<Value>), MailError> {
        use podcode_core::remote_view::split_remote_id;
        let by_id = split_remote_id(reference).is_some();
        let local = teammate_or_self(&*core.store.lock().await, reference);
        if by_id || local.is_err() {
            let hooks = self.comms.hooks();
            let pairing = hooks.pairing().await;
            let lower = reference.to_lowercase();
            let mut candidates = pairing.agents.into_iter().filter(|agent| {
                if by_id { agent["id"] == reference }
                else { agent["name"].as_str().is_some_and(|name| name.to_lowercase() == lower) }
            });
            if let Some(agent) = candidates.next().filter(|_| by_id || candidates.next().is_none()) {
                let Some((machine, id)) = agent["id"].as_str().and_then(split_remote_id) else {
                    return fail(404, format!("No agent called {reference}."));
                };
                let answer = hooks.paired_entries(&machine, &id).await.map_err(|e| MailError {
                    // manager.ts pairedError preserves client refusals and reports transport failures as conflicts.
                    status: if (400..500).contains(&e.status) { e.status } else { 409 },
                    message: if e.message.is_empty() { "The other machine could not take that.".into() } else { e.message },
                })?;
                let Value::Array(entries) = answer else { return fail(409, "The other machine could not take that.") };
                return Ok((agent, entries));
            }
        }
        let agent = local?;
        let path = core.data_dir.join("transcripts").join(format!("{}.jsonl", js::string(agent.get("id"))));
        // The local store reads 400 entries. A paired Mac returns its own window.
        let entries = tokio::task::spawn_blocking(move || crate::transcripts::Transcript::read_recent(&path, 400))
            .await.unwrap_or_default();
        Ok((agent, entries))
    }

    /// manager.ts readTranscript: the latest of any agent's transcript, short, oldest first (turn
    /// markers left out). A paired agent is read on its own machine (ACH-112).
    async fn read_transcript(&self, core: &Runtime, args: &Args) -> Result<Value, MailError> {
        let parsed = (|| -> Result<_, ()> {
            let agent = need(text(args, "agent_id", 1, 100))?;
            let limit = match args.get("limit") {
                None => 20,
                Some(Value::Number(n)) => match n.as_f64() {
                    Some(x) if x.fract() == 0.0 && (1.0..=50.0).contains(&x) => x as usize,
                    _ => return Err(()),
                },
                Some(_) => return Err(()),
            };
            Ok((agent, limit))
        })();
        let Ok((reference, limit)) = parsed else { return fail(400, "Give an agent id or name, and a limit from 1 to 50.") };
        let (agent, entries) = self.transcript_entries(core, &reference).await?;
        let shown: Vec<&Value> = entries.iter().filter(|e| !js::is(e, "kind", "turn")).collect();
        let shown = &shown[shown.len().saturating_sub(limit)..];
        let mut who = Map::new();
        for key in ["id", "name", "status", "activity", "lastSummary"] {
            if let Some(v) = agent.get(key) { who.insert(key.into(), v.clone()); }
        }
        if let Some(machine) = agent.get("machine").filter(|m| js::truthy(Some(m))) {
            who.insert("machine".into(), machine.get("name").cloned().unwrap_or(Value::Null));
        }
        let entries: Vec<Value> = shown
            .iter()
            .map(|e| {
                let mut out = Map::new();
                out.insert("at".into(), json!(js::iso_time(e.get("ts").and_then(Value::as_f64).unwrap_or(0.0))));
                if let Some(kind) = e.get("kind") { out.insert("kind".into(), kind.clone()); }
                match e.get("tool").filter(|t| js::truthy(Some(t))) {
                    Some(tool) => {
                        if let Some(name) = tool.get("name") { out.insert("tool".into(), name.clone()); }
                        out.insert("summary".into(), json!(js::clip(tool.get("summary").and_then(Value::as_str).unwrap_or(""), 200)));
                        if let Some(status) = tool.get("status") { out.insert("status".into(), status.clone()); }
                    }
                    None => { out.insert("text".into(), json!(js::clip(e.get("text").and_then(Value::as_str).unwrap_or(""), 600))); }
                }
                Value::Object(out)
            })
            .collect();
        Ok(json!({ "agent": who, "entries": entries }))
    }

    /// manager.ts superCommand create_channel.
    async fn create_channel(&self, core: &Runtime, caller: &Value, args: &Args) -> Result<Value, MailError> {
        self.paused_gate(core, caller).await?;
        let parsed = (|| -> Result<_, ()> { Ok((need(text(args, "name", 1, 60))?, text(args, "topic", 0, 500)?, agent_refs(args, "member_ids")?, need(text(args, "why", 1, 500))?)) })();
        let Ok((name, topic, members, why)) = parsed else { return fail(400, "Give a channel name, an optional topic, member agent ids, and a why.") };
        let member_ids = {
            let store = core.store.lock().await;
            members.iter().map(|m| teammate_or_self(&store, m).map(|a| js::string(a.get("id")))).collect::<Result<Vec<_>, _>>()?
        };
        let mut input = Map::new();
        input.insert("name".into(), json!(name));
        if let Some(topic) = topic { input.insert("topic".into(), json!(topic)); }
        input.insert("memberIds".into(), json!(member_ids));
        let input = Value::Object(input);
        let channel = self.comms.with_channels(core, |channels, cx| channels.create(cx, &input)).await?;
        let names = self.names(core, &member_ids).await;
        let mut action = Map::new();
        action.insert("tool".into(), json!("create_channel"));
        action.insert("why".into(), json!(why));
        action.insert("undo".into(), json!({ "kind": "removeChannel", "channelId": channel.get("id").cloned().unwrap_or(Value::Null) }));
        action.insert("summary".into(), json!(format!("Created #{} with {names}", js::string(channel.get("name")))));
        self.record(core, action).await?;
        Ok(json!({ "created": channel }))
    }

    /// manager.ts superCommand update_channel.
    async fn update_channel(&self, core: &Runtime, args: &Args) -> Result<Value, MailError> {
        let parsed = (|| -> Result<_, ()> {
            Ok((need(text(args, "channel", 1, 100))?, text(args, "name", 1, 60)?, text(args, "topic", 0, 500)?, agent_refs(args, "add_member_ids")?, agent_refs(args, "remove_member_ids")?, need(text(args, "why", 1, 500))?))
        })();
        let Ok((reference, name, topic, add, remove, why)) = parsed else { return fail(400, "Give the channel, what to change (name, topic, members to add or remove), and a why.") };
        let (channel, add, remove) = {
            let store = core.store.lock().await;
            let key = js::trim(&reference).trim_start_matches('#').to_lowercase();
            let Some(channel) = store.channels().find(|c| js::is(c, "id", js::trim(&reference)) || js::string(c.get("name")) == key).cloned() else {
                return fail(404, format!("No channel called {reference}."));
            };
            let ids = |refs: &[String]| refs.iter().map(|m| teammate_or_self(&store, m).map(|a| js::string(a.get("id")))).collect::<Result<Vec<_>, _>>();
            (channel, ids(&add)?, ids(&remove)?)
        };
        let before_members: Vec<String> = channel.get("memberIds").and_then(Value::as_array).map(|m| m.iter().map(|x| js::string(Some(x))).collect()).unwrap_or_default();
        let mut members: Vec<String> = Vec::new();
        for m in before_members.iter().chain(add.iter()) {
            if !members.contains(m) && !remove.contains(m) { members.push(m.clone()); }
        }
        let mut removed: Vec<String> = Vec::new();
        for m in &remove { if !removed.contains(m) { removed.push(m.clone()); } }
        let mut before = Map::new();
        before.insert("name".into(), channel.get("name").cloned().unwrap_or(Value::Null));
        before.insert("topic".into(), channel.get("topic").cloned().unwrap_or(Value::Null));
        before.insert("memberIds".into(), json!(before_members));
        let mut input = Map::new();
        if let Some(name) = &name { input.insert("name".into(), json!(name)); }
        if let Some(topic) = &topic { input.insert("topic".into(), json!(topic)); }
        input.insert("memberIds".into(), json!(members));
        let input = Value::Object(input);
        let id = js::string(channel.get("id"));
        let updated = self.comms.with_channels(core, |channels, cx| channels.update(cx, &id, &input)).await?;
        let mut changes: Vec<String> = Vec::new();
        if name.is_some() { changes.push(format!("renamed to #{}", js::string(updated.get("name")))); }
        if topic.is_some() { changes.push("new topic".into()); }
        if !add.is_empty() { changes.push(format!("added {}", self.names(core, &add).await)); }
        if !removed.is_empty() { changes.push(format!("removed {}", self.names(core, &removed).await)); }
        let changes = if changes.is_empty() { "nothing".to_string() } else { changes.join(", ") };
        let mut action = Map::new();
        action.insert("tool".into(), json!("update_channel"));
        action.insert("why".into(), json!(why));
        action.insert("undo".into(), json!({ "kind": "channel", "channelId": id, "before": before }));
        action.insert("summary".into(), json!(format!("Changed #{}: {changes}", js::string(channel.get("name")))));
        self.record(core, action).await?;
        Ok(json!({ "updated": updated }))
    }

    /// manager.ts names: the agents' names, joined.
    async fn names(&self, core: &Runtime, ids: &[String]) -> String {
        let store = core.store.lock().await;
        let names: Vec<String> = ids.iter().map(|id| store.agent(id).map(|a| js::string(a.get("name"))).unwrap_or_else(|| "a removed agent".into())).collect();
        if names.is_empty() { "no members".into() } else { names.join(", ") }
    }

    /// A hand-off in Decisions (manager.ts recordSuper with gatedMark): the gated steps it mentions,
    /// marked with the Autonomy level when it went on its own.
    pub async fn record_handoff(&self, core: &Runtime, tool: &str, summary: &str, why: &str, gate: &(Vec<&'static str>, bool)) -> Result<(), MailError> {
        let mut action = Map::new();
        action.insert("tool".into(), json!(tool));
        action.insert("summary".into(), json!(summary));
        action.insert("why".into(), json!(why));
        if !gate.0.is_empty() {
            action.insert("gated".into(), json!(gate.0));
            if !gate.1 {
                action.insert("autonomy".into(), json!(js::string(core.store.lock().await.settings().get("superAutonomy"))));
            }
        }
        self.record(core, action).await.map(|_| ())
    }

    /// manager.ts useStoppedApproval: the user's yes to restarting an agent they stopped, used once.
    pub async fn use_stopped_approval(&self, core: &Runtime, ask_id: &str, agent: &Value, tool: &str) -> Result<(), MailError> {
        let (id, name) = (js::string(agent.get("id")), js::string(agent.get("name")));
        let issues = self.store()?;
        let view = issues.store.view(None).map_err(store_error)?;
        let ask = view.get("asks").and_then(Value::as_array).and_then(|asks| asks.iter().find(|a| js::is(a, "id", ask_id))).cloned();
        let why = match &ask {
            None => Some("there is no such question".to_string()),
            Some(a) if a.get("stoppedAgent").is_none_or(|s| !js::is(s, "agentId", &id)) => Some(format!("that question was not about restarting {name}")),
            Some(a) if a.get("answeredAt").is_none() => Some("the user has not answered it yet".into()),
            Some(a) if js::truthy(a.get("dismissed")) || a.get("answer") != a.get("options").and_then(Value::as_array).and_then(|o| o.first()) => Some("the user did not choose Yes".into()),
            Some(a) if a.get("consumedAt").is_some() => Some("that yes was used already".into()),
            Some(a) if self.now() - a.get("answeredAt").and_then(Value::as_f64).unwrap_or(0.0) > ASK_TTL_MS => Some("that yes is over a day old".into()),
            _ => None,
        };
        if let Some(why) = why {
            return fail(409, format!("Restarting {name}, whom the user stopped, needs their yes: {why}. {STOPPED_ASK}"));
        }
        issues.store.consume_ask(ask_id, &format!("{tool}:{id}"), self.now()).map_err(store_error)?;
        self.comms.mail_user_task(&id);
        {
            let mut store = core.store.lock().await;
            if let Some(Value::Object(a)) = store.agent_mut(&id) { a.shift_remove("stoppedByUser"); }
            store.save();
        }
        let mut action = Map::new();
        action.insert("tool".into(), json!(tool));
        action.insert("summary".into(), json!(format!("Restarted {name}, whom the user had stopped, with their yes (question {ask_id})")));
        action.insert("why".into(), json!("The user answered Yes to restarting it."));
        self.record(core, action).await.map(|_| ())
    }

    // ---- agents ------------------------------------------------------------------------------

    fn runtime(&self) -> Result<Arc<Runtime>, MailError> {
        self.core.get().and_then(std::sync::Weak::upgrade).ok_or(MailError { status: 503, message: "PodCode is closing.".into() })
    }

    /// manager.ts superHandoffGate (ALL-D9): paused, nothing of its own starts; a shared-history
    /// rewrite is refused at every level; the gated steps the text mentions go to Decisions.
    pub async fn handoff_gate(&self, core: &Runtime, caller: &Value, text: &str, starts_work: bool) -> Result<(Vec<&'static str>, bool), MailError> {
        let for_user = self.serves_user(core, caller).await;
        if starts_work && !for_user && js::truthy(core.store.lock().await.settings().get("superPaused")) {
            return fail(409, "The user paused you. Start nothing on your own until they resume.");
        }
        if let Some(rewrite) = super::super_gate::forbidden_git(text) {
            return fail(403, format!("That asks for {rewrite}. Rewriting or force-pushing shared history is never allowed, at any Autonomy level; agents' ordinary pushes that would do it are refused by PodCode's push check too."));
        }
        Ok((super::super_gate::gated_verbs(text), for_user))
    }

    /// manager.ts superCommand create_agent: its role's default permissions, never Full access; on
    /// Ask and Standard at most superMaxCreatesPerDay a day of its own.
    async fn create_agent(&self, core: &Runtime, caller: &Value, args: &Args) -> Result<Value, MailError> {
        let parsed = (|| -> Result<_, ()> {
            let name = need(text(args, "name", 1, 60))?;
            let engine = text(args, "engine", 0, usize::MAX)?.unwrap_or_else(|| "claude".into());
            if !ENGINES.contains(&engine.as_str()) { return Err(()); }
            let project = text(args, "project", 1, 200)?;
            let projects = match args.get("projects") {
                None => None,
                Some(Value::Array(items)) if (1..=12).contains(&items.len()) => Some(items.iter().map(|v| match v {
                    Value::String(s) if (1..=200).contains(&js::len(js::trim(s))) => Ok(js::trim(s).to_string()),
                    _ => Err(()),
                }).collect::<Result<Vec<_>, ()>>()?),
                Some(_) => return Err(()),
            };
            let role = text(args, "role", 0, usize::MAX)?.unwrap_or_else(|| "dev".into());
            if !TEAM_ROLES.contains(&role.as_str()) { return Err(()); }
            let model = text(args, "model", 0, 200)?;
            let worktree = match args.get("worktree") { None => false, Some(Value::Bool(b)) => *b, Some(_) => return Err(()) };
            let task = text(args, "task", 0, 10_000)?;
            Ok((name, engine, project, projects, role, model, worktree, task, need(text(args, "why", 1, 500))?))
        })();
        let Ok((name, engine, project, projects, role, model, worktree, task, why)) = parsed else {
            return fail(400, "Give a name, engine, role, an optional project, model, worktree and first task, and a why.");
        };
        // The cap stops only agents it creates on its own: in a turn you gave it, or on mail about work
        // you asked for, it creates what the work needs.
        let (gated, for_user) = self.handoff_gate(core, caller, task.as_deref().unwrap_or(""), true).await?;
        let (level, cap) = {
            let store = core.store.lock().await;
            (js::string(store.settings().get("superAutonomy")), store.settings().get("superMaxCreatesPerDay").and_then(Value::as_f64).unwrap_or(f64::NAN))
        };
        if !for_user && level != "full" && self.store()?.store.created_since(self.now() - 86_400_000.0).map_err(store_error)? as f64 >= cap {
            return fail(429, format!("You created {} agents in the last day, the most the user allows (Settings, SuperAgent). Use the agents you have or wait, and say so in one line, without asking (ALL-D15); the user can raise the cap in Settings.", crate::wakeups::js_number(cap).to_string().trim_matches('"')));
        }
        if project.is_some() && projects.is_some() {
            return fail(400, "Give project or projects, not both.");
        }
        let refs: Option<Vec<String>> = projects.or_else(|| project.map(|p| vec![p]));
        let project_ids: Option<Vec<String>> = match &refs {
            None => None,
            Some(refs) => {
                let store = core.store.lock().await;
                let mut ids: Vec<String> = Vec::new();
                for r in refs {
                    let id = project_ref(&store, r)?;
                    if !ids.contains(&id) { ids.push(id); }
                }
                Some(ids)
            }
        };
        let mut req = Map::new();
        req.insert("name".into(), json!(name));
        req.insert("engine".into(), json!(engine));
        req.insert("projectIds".into(), project_ids.as_ref().map_or(Value::Null, |ids| json!(ids)));
        req.insert("role".into(), json!(role));
        if let Some(model) = &model { req.insert("model".into(), json!(model)); }
        req.insert("worktree".into(), json!(worktree));
        if let Some(task) = &task { req.insert("task".into(), json!(task)); }
        let runtime = self.runtime()?;
        let agent = super::lifecycle::create_agent(&runtime, &Value::Object(req)).await.map_err(|e| MailError { status: e.status, message: e.error })?;
        let id = js::string(agent.get("id"));
        // Made on its own (not for your work): its reviews do not count for the merge gate.
        if !for_user {
            let mut store = core.store.lock().await;
            if let Some(a) = store.agent_mut(&id) { js::set(a, "createdBy", json!("super")); }
            store.save();
            if let Some(a) = store.agent(&id) { super::comms::emit(core, json!({ "type": "agent", "agent": a })); }
        }
        let names: Vec<String> = {
            let store = core.store.lock().await;
            project_ids.iter().flatten().filter_map(|p| store.project(p).map(|x| js::string(x.get("name")))).collect()
        };
        let mut summary = format!("Created {} ({}, {}) {}", js::string(agent.get("name")), podcode_core::agent_rules::role_preset(&js::string(agent.get("role"))).name, podcode_core::agent_rules::engine_label(&js::string(agent.get("engine"))), if names.is_empty() { "across all projects".to_string() } else { format!("on {}", names.join(" and ")) });
        if let Some(task) = task.as_ref().filter(|t| !t.is_empty()) {
            summary.push_str(&format!(", first task: {}", js::clip(task, 120)));
        }
        let mut action = Map::new();
        action.insert("tool".into(), json!("create_agent"));
        action.insert("why".into(), json!(why));
        action.insert("undo".into(), json!({ "kind": "removeAgent", "agentId": id }));
        if for_user { action.insert("forUser".into(), json!(true)); }
        if !for_user && level == "full" { action.insert("autonomy".into(), json!("full")); }
        if !gated.is_empty() { action.insert("gated".into(), json!(gated)); }
        action.insert("summary".into(), json!(summary));
        self.record(core, action).await?;
        Ok(json!({ "created": { "id": id, "name": agent.get("name"), "role": agent.get("role"), "autonomy": agent.get("autonomy"), "projectIds": agent.get("projectIds") } }))
    }

    /// manager.ts superCommand update_agent.
    async fn update_agent(&self, core: &Runtime, caller: &Value, args: &Args) -> Result<Value, MailError> {
        let parsed = (|| -> Result<_, ()> {
            let agent = need(text(args, "agent_id", 1, 100))?;
            let name = text(args, "name", 1, 60)?;
            let role = text(args, "role", 0, usize::MAX)?;
            if role.as_deref().is_some_and(|r| !TEAM_ROLES.contains(&r)) { return Err(()); }
            let engine = text(args, "engine", 0, usize::MAX)?;
            if engine.as_deref().is_some_and(|e| !ENGINES.contains(&e)) { return Err(()); }
            Ok((agent, name, role, engine, text(args, "model", 0, 200)?, text(args, "effort", 0, 12)?, need(text(args, "why", 1, 500))?))
        })();
        let Ok((reference, name, role, engine, model, effort, why)) = parsed else {
            return fail(400, "Give the agent and what to change (name, role, engine: claude, codex, orcacode or antigravity, model or effort), and a why.");
        };
        let agent = teammate(&*core.store.lock().await, &reference)?;
        // Paused: nothing of its own, not even a change to an agent (ALL-D9).
        self.paused_gate(core, caller).await?;
        let id = js::string(agent.get("id"));
        let mut before = Map::new();
        for key in ["name", "role", "model", "effort", "engine"] {
            if let Some(v) = agent.get(key) { before.insert(key.into(), v.clone()); }
        }
        let mut patch = Map::new();
        if let Some(n) = name.as_ref().filter(|n| !n.is_empty()) { patch.insert("name".into(), json!(n)); }
        if let Some(r) = role.as_ref().filter(|r| !r.is_empty()) { patch.insert("role".into(), json!(r)); }
        if let Some(e) = engine.as_ref().filter(|e| !e.is_empty()) { patch.insert("engine".into(), json!(e)); }
        if let Some(m) = &model { patch.insert("model".into(), json!(m)); }
        if let Some(e) = &effort { patch.insert("effort".into(), json!(e)); }
        let runtime = self.runtime()?;
        super::lifecycle::update_agent(&runtime, &id, &Value::Object(patch)).await.map_err(|e| MailError { status: e.status, message: e.error })?;
        // A role it gave (a reviewer, say) does not count for the merge gate: only roles you set do.
        let after = {
            let mut store = core.store.lock().await;
            if role.as_ref().is_some_and(|r| Some(r.as_str()) != agent.get("role").and_then(Value::as_str)) {
                if let Some(a) = store.agent_mut(&id) { js::set(a, "roleSetBy", json!("super")); }
                store.save();
            }
            store.agent(&id).cloned().unwrap_or(Value::Null)
        };
        let f = |k: &str| js::string(after.get(k));
        let mut changes: Vec<String> = Vec::new();
        if name.is_some() { changes.push(format!("name {} to {}", js::string(agent.get("name")), f("name"))); }
        if role.is_some() { changes.push(format!("role to {}", podcode_core::agent_rules::role_preset(&f("role")).name)); }
        if engine.as_ref().is_some_and(|e| Some(e.as_str()) != agent.get("engine").and_then(Value::as_str)) {
            changes.push(format!("engine {} to {} (a fresh session)", podcode_core::agent_rules::engine_label(&js::string(agent.get("engine"))), podcode_core::agent_rules::engine_label(&f("engine"))));
        }
        let or_default = |v: Option<&Value>| v.and_then(Value::as_str).filter(|s| !s.is_empty()).unwrap_or("default").to_string();
        if model.is_some() { changes.push(format!("model to {}", or_default(after.get("model")))); }
        if effort.is_some() { changes.push(format!("effort to {}", or_default(after.get("effort")))); }
        let mut action = Map::new();
        action.insert("tool".into(), json!("update_agent"));
        action.insert("why".into(), json!(why));
        action.insert("undo".into(), json!({ "kind": "agent", "agentId": id, "before": before }));
        action.insert("summary".into(), json!(format!("Changed {}: {}", f("name"), if changes.is_empty() { "nothing".to_string() } else { changes.join(", ") })));
        self.record(core, action).await?;
        Ok(json!({ "updated": { "id": id, "name": after.get("name"), "role": after.get("role"), "engine": after.get("engine"), "model": after.get("model"), "effort": after.get("effort") } }))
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

/// manager.ts lookDemo: the walkthrough with this id, in whichever agent's home holds it (agents in
/// their order), as (agent id, agent name, title). A look OK needs the finished demo's screens.
async fn look_demo(core: &Runtime, id: &str) -> Result<(String, String, Option<Value>), MailError> {
    let agents: Vec<(String, String)> = core.store.lock().await.agents().map(|a| (js::string(a.get("id")), js::string(a.get("name")))).collect();
    let homes = podcode_core::dreams::homes::AgentHomes::new(core.data_dir.join("agents"), Arc::new(super::dreams::SystemClock));
    for (agent_id, agent_name) in agents {
        let Ok(home) = homes.path(&agent_id) else { continue };
        let Ok(found) = podcode_core::dreams::walkthroughs::read_walkthrough(&home.join("walkthroughs"), id) else { continue };
        let screens = found.get("steps").and_then(Value::as_array).is_some_and(|steps| steps.iter().any(|s| js::is(s, "kind", "image") && js::truthy(s.get("image"))));
        if !screens {
            return fail(400, format!("ALL-D15: a look OK needs the finished demo's screens; walkthrough {id} has no image step. Add the screens, then ask once."));
        }
        return Ok((agent_id, agent_name, found.get("title").cloned()));
    }
    fail(404, format!("No walkthrough {id}. Publish the finished look demo with create_walkthrough (image steps), then ask with its id."))
}

/// manager.ts takeApprovedAction's acceptance criteria for an approved force-push: the one-use token
/// the push check redeems, in the worker's environment for that one push (ACH-429).
fn one_push_criteria(token: &str) -> String {
    format!("Do exactly this push, once, with PODCODE_PUSH_OVERRIDE={token} in its environment (it works for one push only), and report_result with evidence (commands and their output).")
}

/// pushGuard.ts gitOut: a fixed read-only git call's output, or None when it fails (10 s at most).
async fn git_out(args: &[&str], cwd: &std::path::Path) -> Option<String> {
    let run = tokio::process::Command::new("git").args(args).current_dir(cwd).stdin(std::process::Stdio::null()).output();
    match tokio::time::timeout(std::time::Duration::from_secs(10), run).await {
        Ok(Ok(out)) if out.status.success() => Some(String::from_utf8_lossy(&out.stdout).into_owned()),
        _ => None,
    }
}

/// pushGuard.ts mainLines: the branches that are a project's shared main line.
pub(crate) async fn main_lines(cwd: &std::path::Path) -> std::collections::HashSet<String> {
    let mut lines: std::collections::HashSet<String> = ["main", "master", "develop", "trunk"].iter().map(|s| s.to_string()).collect();
    if let Some(head) = git_out(&["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], cwd).await.map(|h| h.trim().to_string()).filter(|h| !h.is_empty()) {
        lines.insert(head.split_once('/').map_or(head.clone(), |(_, rest)| rest.to_string()));
    }
    if let Some(configured) = git_out(&["config", "--get", "init.defaultBranch"], cwd).await.map(|c| c.trim().to_string()).filter(|c| !c.is_empty()) {
        lines.insert(configured);
    }
    lines
}

/// pushGuard.ts pushRemotes: where a push from the project goes, each remote's push URLs as git
/// resolves them (pushurl, insteadOf and pushInsteadOf applied), then the raw config values; once each.
pub(crate) async fn push_remotes(cwd: &std::path::Path) -> Vec<String> {
    let Some(config) = git_out(&["config", "--get-regexp", r"^remote\..*\.(url|pushurl)$"], cwd).await else { return Vec::new() };
    let lines: Vec<&str> = config.split('\n').filter(|l| !l.is_empty()).collect();
    let raw: Vec<String> = lines.iter().map(|l| l.split(' ').skip(1).collect::<Vec<_>>().join(" ").trim().to_string()).filter(|s| !s.is_empty()).collect();
    let mut names: Vec<String> = Vec::new();
    for line in &lines {
        let key = line.split(' ').next().unwrap_or("");
        let name = key.strip_prefix("remote.").and_then(|k| k.strip_suffix(".pushurl").or_else(|| k.strip_suffix(".url")));
        if let Some(name) = name.filter(|n| !n.is_empty()) {
            if !names.iter().any(|n| n == name) { names.push(name.to_string()); }
        }
    }
    let mut resolved: Vec<String> = Vec::new();
    for name in &names {
        if let Some(urls) = git_out(&["remote", "get-url", "--push", "--all", name], cwd).await {
            resolved.extend(urls.split('\n').map(|s| s.trim().to_string()).filter(|s| !s.is_empty()));
        }
    }
    let mut out: Vec<String> = Vec::new();
    for url in resolved.into_iter().chain(raw) {
        if !out.contains(&url) { out.push(url); }
    }
    out
}

/// The caller's turn is the user's task.
fn user_task(caller: &Value) -> bool {
    caller.get("currentTask").and_then(|t| t.get("source")).and_then(Value::as_str) == Some("user")
}

/// An issue status (current or old name), as zod's enum reads it.
fn status(args: &Args) -> Result<Option<String>, ()> {
    match text(args, "status", 0, usize::MAX)? {
        Some(s) if STATUSES.contains(&s.as_str()) => Ok(Some(s)),
        Some(_) => Err(()),
        None => Ok(None),
    }
}

fn priority(args: &Args) -> Result<Option<String>, ()> {
    match text(args, "priority", 0, usize::MAX)? {
        Some(p) if PRIORITIES.contains(&p.as_str()) => Ok(Some(p)),
        Some(_) => Err(()),
        None => Ok(None),
    }
}

/// A calendar day "2026-11-20", or '' to clear it.
fn due(args: &Args) -> Result<Option<String>, ()> {
    match args.get("due_date") {
        None => Ok(None),
        Some(Value::String(d)) if d.is_empty() => Ok(Some(String::new())),
        Some(Value::String(d)) => {
            let t = js::trim(d);
            let shaped = t.len() == 10 && t.bytes().enumerate().all(|(i, b)| if i == 4 || i == 7 { b == b'-' } else { b.is_ascii_digit() });
            if shaped { Ok(Some(t.to_string())) } else { Err(()) }
        }
        Some(_) => Err(()),
    }
}

/// Up to 10 labels, each at most 30 characters.
fn labels(args: &Args) -> Result<Option<Value>, ()> {
    match args.get("labels") {
        None => Ok(None),
        Some(Value::Array(items)) if items.len() <= 10 => items.iter().map(|l| match l {
            Value::String(s) if (1..=30).contains(&js::len(js::trim(s))) => Ok(json!(js::trim(s))),
            _ => Err(()),
        }).collect::<Result<Vec<_>, ()>>().map(|v| Some(Value::Array(v))),
        Some(_) => Err(()),
    }
}

/// update_issue's input, as updateIssueInput reads it.
#[derive(Default)]
struct Update {
    issue_id: String,
    why: String,
    notes: Option<String>,
    status: Option<String>,
    text: Option<String>,
    title: Option<String>,
    priority: Option<String>,
    due_date: Option<String>,
    labels: Option<Value>,
    parent: Option<String>,
    relations: Option<Vec<(String, String)>>,
    assignee: Option<String>,
    agent_id: Option<String>,
    delegation_id: Option<String>,
    comment: Option<String>,
}

/// take_action's input, as takeActionInput reads it.
struct Action {
    kind: String,
    summary: String,
    why: String,
    agent: String,
    task: Option<String>,
    undo: Option<String>,
    target: Option<String>,
    branch: Option<String>,
    issue: Option<String>,
    commit: Option<String>,
    project: Option<String>,
    backup: Option<String>,
    no_undo: Option<String>,
    approved: Option<String>,
}

const STOPPED_ASK: &str = "If the work needs it, ask once with ask_user and stopped_agent {agent_id}, then call new_session or send_message again with approved_ask_id; otherwise mention it in one line (ALL-D15).";

/// manager.ts stoppedHint: the refusal when the SuperAgent reaches for an agent the user stopped without their yes.
pub fn stopped_hint(name: &str) -> String {
    format!("The user stopped {name}, so restarting it needs their yes. {STOPPED_ASK}")
}

/// manager.ts taskHash: the first 16 hex digits of the trimmed task's SHA-256, or '' for none.
pub fn task_hash(task: Option<&str>) -> String {
    use sha2::{Digest, Sha256};
    match task.map(js::trim).filter(|t| !t.is_empty()) {
        Some(t) => Sha256::digest(t.as_bytes()).iter().map(|b| format!("{b:02x}")).collect::<String>()[..16].to_string(),
        None => String::new(),
    }
}

/// A string field of an issue ('' when absent or not a string).
fn issue_field(issue: &Value, key: &str) -> String {
    issue.get(key).and_then(Value::as_str).unwrap_or("").to_string()
}

/// shared/issues.ts issueStatusFrom: a current status, or an old name's (queued is todo, blocked is needs_you).
fn status_from(status: &str) -> &str {
    match status {
        "queued" => "todo",
        "blocked" => "needs_you",
        other => other,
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

/// manager.ts teammateOrSelf: an agent by id or name (any case), the SuperAgent included.
fn teammate_or_self(store: &Store, reference: &str) -> Result<Value, MailError> {
    let key = js::trim(reference);
    store.agent(key).or_else(|| store.agents().find(|a| js::string(a.get("name")).to_lowercase() == key.to_lowercase())).cloned().ok_or_else(|| MailError { status: 404, message: format!("No agent called {key}.") })
}

/// Up to 30 agent ids or names (z.array(agentRef).max(30).default([])).
fn agent_refs(args: &Args, key: &str) -> Result<Vec<String>, ()> {
    match args.get(key) {
        None => Ok(Vec::new()),
        Some(Value::Array(items)) if items.len() <= 30 => items.iter().map(|v| match v {
            Value::String(s) if (1..=100).contains(&js::len(js::trim(s))) => Ok(js::trim(s).to_string()),
            _ => Err(()),
        }).collect(),
        Some(_) => Err(()),
    }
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

#[cfg(test)]
#[path = "super_force_push_tests.rs"]
mod force_push_tests;
