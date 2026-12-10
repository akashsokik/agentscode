//! R11-5d (ACH-424): POST /api/super/log/:actionId/undo under core=rust, manager.ts undoSuper. The
//! SuperAgent's Decisions log and its undo records are ACH-411's (super_commands.rs); this takes one
//! back by the record's kind, refuses what TypeScript refuses (a second undo, a record with no undo,
//! a busy agent, a gone channel, agent or routine, a routine the user confirmed), marks it undone so
//! the record is single-use, tells the SuperAgent through its watcher, and answers the SuperAgent's
//! view. A take_action (a merge included) is never reversed here: its `reverse` record goes back to
//! the SuperAgent as the user's task, as in TypeScript.

use super::comms::{Comms, CommsService};
use super::issues::{Issues, IssuesService};
use super::router::{CoreRequest, CoreRouter, Handler};
use super::runtime::{Runtime, Service};
use super::wakeups::WakeupsService;
use crate::proxy::{full, Body};
use crate::state::js;
use hyper::{Method, Response, StatusCode};
use serde_json::{json, Map, Value};
use std::collections::HashSet;
use std::sync::{Arc, LazyLock, Mutex, OnceLock};

type Parts = (Arc<Runtime>, Arc<Issues>, Arc<Comms>);

/// An HTTP refusal: its status and the `error` text TypeScript's HttpError sends.
#[derive(Debug, PartialEq)]
pub(crate) struct Refusal {
    pub(crate) status: u16,
    pub(crate) error: String,
}

fn refuse<T>(status: u16, error: impl Into<String>) -> Result<T, Refusal> {
    Err(Refusal { status, error: error.into() })
}

impl From<podcode_core::superstore::StoreError> for Refusal {
    fn from(e: podcode_core::superstore::StoreError) -> Self { Refusal { status: e.status, error: e.message } }
}
impl From<crate::state::mailbox::MailError> for Refusal {
    fn from(e: crate::state::mailbox::MailError) -> Self { Refusal { status: e.status, error: e.message } }
}
impl From<podcode_core::core_routes::ApiError> for Refusal {
    fn from(e: podcode_core::core_routes::ApiError) -> Self { Refusal { status: e.status, error: e.error } }
}

pub struct SuperUndoService {
    issues: Arc<IssuesService>,
    comms: Arc<CommsService>,
    wakeups: Arc<WakeupsService>,
    parts: Arc<OnceLock<Parts>>,
}

impl SuperUndoService {
    pub fn new(issues: Arc<IssuesService>, comms: Arc<CommsService>, wakeups: Arc<WakeupsService>) -> SuperUndoService {
        SuperUndoService { issues, comms, wakeups, parts: Arc::new(OnceLock::new()) }
    }
}

impl Service for SuperUndoService {
    fn name(&self) -> &'static str { "SuperAgent undo" }

    fn routes(&self, router: &mut CoreRouter) -> Result<(), String> {
        let (parts, wakeups) = (self.parts.clone(), self.wakeups.clone());
        let handler: Handler = Arc::new(move |r: CoreRequest| {
            let (parts, wakeups) = (parts.clone(), wakeups.clone());
            Box::pin(async move {
                let Some((core, issues, comms)) = parts.get().cloned() else { return super::router::not_ported() };
                let id = r.params.get("actionId").cloned().unwrap_or_default();
                match undo(&core, &issues, &comms, &wakeups, &id).await {
                    Ok(view) => answer(StatusCode::OK, &view),
                    Err(e) => answer(StatusCode::from_u16(e.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR), &json!({ "error": e.error })),
                }
            })
        });
        router.register(Method::POST, "/api/super/log/:actionId/undo", handler)
    }

    fn start(&self, core: Arc<Runtime>) {
        if let (Some(issues), Some(comms)) = (self.issues.issues(), self.comms.comms()) {
            let _ = self.parts.set((core, issues, comms));
        }
    }
}

fn answer(status: StatusCode, body: &Value) -> Response<Body> {
    full(status, "application/json; charset=utf-8", body.to_string())
}

fn wall_ms() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0)
}

/// The undos under way, by record (ACH-438). TypeScript's undo paths are synchronous, so its
/// single-use check holds by itself; several here await before the record is marked undone. A record
/// is claimed before its first await and let go only once it is marked (or refused), so of two
/// undos at once one is taken and the other refused, whatever the runtime's scheduling.
static UNDOING: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(|| Mutex::new(HashSet::new()));

/// A record claimed in [`UNDOING`]; dropped, the claim ends.
struct Claim(String);

impl Claim {
    /// None while another undo of the same record is under way.
    fn take(action_id: &str) -> Option<Claim> {
        UNDOING.lock().unwrap().insert(action_id.to_string()).then(|| Claim(action_id.to_string()))
    }
}

impl Drop for Claim {
    fn drop(&mut self) {
        UNDOING.lock().unwrap().remove(&self.0);
    }
}

/// manager.ts undoSuper: take back one of the SuperAgent's decisions, and tell it so it learns.
pub(crate) async fn undo(core: &Arc<Runtime>, issues: &Issues, comms: &Comms, wakeups: &WakeupsService, action_id: &str) -> Result<Value, Refusal> {
    // Claimed first, then read: an undo that finished marked the record before it let go, so the one
    // after it sees undoneAt, and one still under way holds the claim (ACH-438).
    let Some(_claim) = Claim::take(action_id) else { return refuse(409, "That was already undone.") };
    let action = issues.store.action(action_id)?;
    if js::truthy(action.get("undoneAt")) { return refuse(409, "That was already undone."); }
    let Some(undo) = action.get("undo").filter(|u| js::truthy(Some(u))) else { return refuse(409, "That cannot be undone from here.") };
    let field = |key: &str| js::string(undo.get(key));
    match js::str_of(undo, "kind").unwrap_or("") {
        "removeAgent" => {
            let agent = core.store.lock().await.agent(&field("agentId")).cloned();
            if let Some(agent) = agent {
                let id = js::string(agent.get("id"));
                if comms.turns().busy(&id) { return refuse(409, format!("{} is working. Stop it first, then undo.", js::string(agent.get("name")))); }
                super::lifecycle::remove_agent(core, &id, "keep").await?;
            }
        }
        "removeChannel" => {
            let id = field("channelId");
            let present = core.store.lock().await.channels().any(|c| js::is(c, "id", &id));
            if present { comms.remove_channel(core, &id).await?; }
        }
        "channel" => {
            let id = field("channelId");
            let input = {
                let store = core.store.lock().await;
                if !store.channels().any(|c| js::is(c, "id", &id)) { return refuse(409, "That channel is gone."); }
                let mut input: Map<String, Value> = undo.get("before").and_then(Value::as_object).cloned().unwrap_or_default();
                // A record written without a topic (super_commands.rs keeps it as null) leaves the topic as
                // it is, as TypeScript's, whose record has no topic key then.
                if input.get("topic").is_some_and(Value::is_null) { input.remove("topic"); }
                let members: Vec<Value> = input.get("memberIds").and_then(Value::as_array).map(|m| m.iter().filter(|x| x.as_str().is_some_and(|a| store.agent(a).is_some())).cloned().collect()).unwrap_or_default();
                input.insert("memberIds".into(), json!(members));
                Value::Object(input)
            };
            comms.with_channels(core, |channels, cx| channels.update(cx, &id, &input)).await?;
        }
        "issue" => {
            let removed = undo.get("removed") == Some(&Value::Bool(true));
            issues.store.restore_issue(&field("issueId"), undo.get("before"), removed)?;
        }
        "reverse" => {
            // The reverse step goes back to the SuperAgent as your request, so it runs whatever the caps or a pause.
            let (super_id, who) = {
                let store = core.store.lock().await;
                let super_id = store.agents().find(|a| js::is(a, "role", "super")).map(|a| js::string(a.get("id")));
                (super_id, store.agent(&field("agentId")).map(|a| js::string(a.get("name"))).unwrap_or_else(|| "an agent".into()))
            };
            let Some(super_id) = super_id else { return refuse(409, "There is no SuperAgent to undo it.") };
            let summary = js::string(action.get("summary"));
            let text = format!("Undo: {summary}");
            let prompt = format!("The user pressed Undo on \"{summary}\" in Decisions. Undo it now: have {who} (or another free agent) do this with take_action or delegate_task, and report back: {}", field("how"));
            let task = json!({ "summary": js::clip(&text, 280), "source": "user" });
            if let Err(e) = comms.turns().start_user_task(&super_id, &text, &prompt, task, Value::Null, &[], None) { return refuse(409, e); }
        }
        "routine" => {
            // Withdraw a proposal; one the user confirmed since is theirs now.
            let id = field("routineId");
            let Some(routine) = issues.store.routines()?.into_iter().find(|r| js::is(r, "id", &id)) else { return refuse(409, "That routine was removed since.") };
            if !js::truthy(routine.get("proposed")) { return refuse(409, "The user confirmed that routine, so it is theirs now. Change it in the Routines tab."); }
            issues.store.remove_routine(&id)?;
        }
        _ => {
            let id = field("agentId");
            if core.store.lock().await.agent(&id).is_none() { return refuse(409, "That agent is gone."); }
            let before = undo.get("before").cloned().unwrap_or_else(|| json!({}));
            super::lifecycle::update_agent(core, &id, &before).await?;
        }
    }
    issues.store.mark_undone(action_id, wall_ms())?;
    let summary = js::string(action.get("summary"));
    wakeups.note(core, "user", &format!("undo:{action_id}"), &format!("The user undid your decision \"{summary}\". Take it as a preference.")).await;
    Ok(issues.publish(core).await?)
}

#[cfg(test)]
#[path = "super_undo_tests.rs"]
mod tests;
