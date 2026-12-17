//! The SuperStore live under core=rust (ACH-343, R11-5a, part A): the issues backlog, routines and
//! the SuperAgent's asks as the app's HTTP routes, and the SuperAgent's view sent to the app as
//! server/manager.ts sends it (flushSuper: one `super` event, then a `superPatch` per change, each
//! with its version, through the core hub).
//!
//! Routes (server/app.ts), each answering the view with its version (`removeIssue`: without, as
//! TypeScript does):
//! - GET /api/super;
//! - POST /api/super/issues, PATCH and DELETE /api/super/issues/:issueId, POST …/:issueId/move, and
//!   the same under /api/super/goals (the old name);
//! - POST /api/super/issues/:issueId/{retry,release,cancel} (the Board's row actions, by the user);
//! - POST /api/super/routines, PATCH and DELETE /api/super/routines/:routineId;
//! - POST /api/super/asks/:askId.
//!
//! What other slices own reaches in through [`IssueHooks`] (no-ops until they set them):
//! - the SuperAgent's update feed (superwatch), the claim prompts and settling after each change;
//! - an answered ask starting the SuperAgent's turn (the turn loop, ACH-346).
//!
//! Still the core's 503 here, each with its slice: POST /api/super (creating the SuperAgent, ACH-346),
//! POST /api/super/log/:actionId/undo (ACH-363), GET /api/issues/:issueId/decisions (ACH-309). The
//! issue tools over /api/comms, the claim check and the claim upkeep are ACH-363 (on ACH-342's
//! dispatch); they call the same store through [`IssuesService::issues`] and [`Issues::store`].
//!
//! Each change is one store command (superstore/, R11b: a read, check and write under its lock), and
//! the store writes super.json before issues.json (PLAN.md §4.5, P7).

use super::router::{CoreRequest, CoreRouter, Handler};
use super::runtime::{Runtime, Service};
use crate::proxy::{full, Body};
use http_body_util::BodyExt;
use hyper::{Method, Response, StatusCode};
use podcode_core::core_routes::events::{Audience, ServerEvent};
use podcode_core::superstore::{Actor, NewIssue, Patch, ProjectCodes, StoreError, SuperStore, SystemEnv};
use serde_json::{json, Map, Value};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex, OnceLock, RwLock},
};

/// What the SuperAgent's view and its changes need from other slices.
pub trait IssueHooks: Send + Sync {
    /// The user added an issue (manager.ts: the SuperAgent's updates feed hears of it).
    fn issue_added(&self, _issue: &Value) {}
    /// After each change, before the view goes out: settling claims, the updates feed, claim prompts.
    fn changed(&self) {}
    /// The user answered an ask (not dismissed): the SuperAgent gets a turn with the answer.
    fn answered(&self, _ask: &Value, _answer: &str) {}
}

struct NoHooks;
impl IssueHooks for NoHooks {}

/// What runs on the issues' new state after each change, under the Store lock (ACH-344: the watches'
/// hits). Additive: each slice registers its own (on_change), so none replaces another's.
pub type ChangeListener = Arc<dyn Fn(&mut crate::state::store::Store, &[Map<String, Value>]) + Send + Sync>;

/// The project codes the SuperStore keys issues with, read from the core's Store.
#[derive(Default)]
struct Codes(RwLock<HashMap<String, String>>);
impl ProjectCodes for Codes {
    fn code_for(&self, project_id: &str) -> Option<String> { self.0.read().unwrap().get(project_id).cloned() }
}

/// The view as last sent to the app, and how many were sent this run (manager.ts superSent, superCount).
struct Sent {
    view: Option<Value>,
    count: u64,
}

/// The issues part of the core: the SuperStore, and the view it sends.
pub struct Issues {
    pub store: SuperStore,
    codes: Arc<Codes>,
    sent: Mutex<Sent>,
    /// This run's name in each version (manager.ts superRun), so a window holding a view from before a
    /// restart can never take a patch as its own.
    run: String,
    hooks: RwLock<Arc<dyn IssueHooks>>,
    listeners: RwLock<Vec<ChangeListener>>,
    /// Mail to the SuperAgent its wake-up limits held, by message, with why (manager.ts's mailbox hold,
    /// watcher.noteHeld): told once in its next update (ACH-576). In memory, as TypeScript's heldMail.
    held: Mutex<Vec<(String, String)>>,
}

const ISSUE_ACTIONS: [&str; 3] = ["retry", "release", "cancel"];

fn now_ms() -> f64 { std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0) }

impl Issues {
    /// Mail to the SuperAgent held, with why (watcher.noteHeld): a later hold of the same message keeps its newest reason.
    pub fn note_held(&self, message_id: &str, reason: &str) {
        let mut held = self.held.lock().unwrap_or_else(|e| e.into_inner());
        match held.iter_mut().find(|(id, _)| id == message_id) {
            Some(entry) => entry.1 = reason.to_string(),
            None => held.push((message_id.to_string(), reason.to_string())),
        }
    }

    /// The held mail noted since the SuperAgent's last update, oldest first.
    pub fn held(&self) -> Vec<(String, String)> { self.held.lock().unwrap_or_else(|e| e.into_inner()).clone() }

    /// Its update went: what was held is told (the watcher's heldMail.clear()).
    pub fn clear_held(&self) { self.held.lock().unwrap_or_else(|e| e.into_inner()).clear(); }

    pub fn new(core: &Runtime) -> Issues {
        Self::with_env(core, Arc::new(SystemEnv))
    }

    /// With the store's clock and ids set (`SystemEnv` for real): tests replay TypeScript's traces with them.
    pub fn with_env(core: &Runtime, env: Arc<dyn podcode_core::superstore::Env>) -> Issues {
        let codes = Arc::new(Codes::default());
        let mut bytes = [0u8; 4];
        let _ = getrandom::fill(&mut bytes);
        Issues {
            store: SuperStore::new(core.data_dir.clone(), codes.clone(), env),
            codes,
            sent: Mutex::new(Sent { view: None, count: 0 }),
            run: bytes.iter().map(|b| format!("{b:02x}")).collect(),
            hooks: RwLock::new(Arc::new(NoHooks)),
            listeners: RwLock::new(Vec::new()),
            held: Mutex::new(Vec::new()),
        }
    }

    /// Lets another slice supply the feed, the prompts and the answers.
    pub fn set_hooks(&self, hooks: Arc<dyn IssueHooks>) { *self.hooks.write().unwrap() = hooks; }

    /// Runs `listener` after each change, beside the others (ACH-344).
    pub fn on_change(&self, listener: ChangeListener) { self.listeners.write().unwrap().push(listener); }

    fn hooks(&self) -> Arc<dyn IssueHooks> { self.hooks.read().unwrap().clone() }

    fn version(&self, count: u64) -> String { format!("{}:{count}", self.run) }

    /// Refreshes the project codes from the Store, so a key is made with the project's current code.
    pub(crate) async fn refresh_codes(&self, core: &Runtime) {
        self.set_codes(&*core.store.lock().await);
    }

    /// The project codes as `store` has them (manager.ts's SuperStore reads each project's code live).
    fn set_codes(&self, store: &crate::state::store::Store) {
        let codes: HashMap<String, String> = store.projects().filter_map(|p| Some((p.get("id")?.as_str()?.to_string(), p.get("code")?.as_str()?.to_string()))).collect();
        *self.codes.0.write().unwrap() = codes;
    }

    /// manager.ts superView: the store's view with the held mail and the row actions.
    async fn view(&self, core: &Runtime) -> Result<Value, StoreError> {
        let (super_id, held) = {
            let store = core.store.lock().await;
            let id = store.agents().find(|a| a["role"] == "super").and_then(|a| a["id"].as_str()).map(String::from);
            let held = super::comms::held_mail(&store, Some(self))
                .map_or(Value::Null, |(count, reason)| json!({"count":count,"reason":reason}));
            (id, held)
        };
        let mut view = self.store.view(super_id.as_deref())?;
        if let Value::Object(map) = &mut view {
            map.insert("held".into(), held);
            map.insert("issueActions".into(), json!(ISSUE_ACTIONS));
        }
        Ok(view)
    }

    fn with_version(view: &Value, version: String) -> Value {
        let mut view = view.clone();
        if let Value::Object(map) = &mut view { map.insert("version".into(), json!(version)); }
        view
    }

    /// manager.ts flushSuper: sends what changed since the last view sent (the first: the whole view)
    /// and returns the view with its version.
    pub async fn flush(&self, core: &Runtime) -> Result<Value, StoreError> {
        let view = self.view(core).await?;
        let event = {
            let mut sent = self.sent.lock().unwrap();
            match &sent.view {
                Some(previous) => match diff_super(previous, &view) {
                    None => return Ok(Self::with_version(previous, self.version(sent.count))),
                    Some(patch) => {
                        let from = self.version(sent.count);
                        sent.count += 1;
                        sent.view = Some(view.clone());
                        json!({ "type": "superPatch", "from": from, "to": self.version(sent.count), "patch": patch })
                    }
                },
                None => {
                    sent.count += 1;
                    sent.view = Some(view.clone());
                    json!({ "type": "super", "super": Self::with_version(&view, self.version(sent.count)) })
                }
            }
        };
        if let Ok(event) = ServerEvent::parse(event) { core.hub.broadcast(&event, None, Audience::All); }
        let count = self.sent.lock().unwrap().count;
        Ok(Self::with_version(&view, self.version(count)))
    }

    /// manager.ts publishSuper: the other slices' part after a change, then the view out.
    pub(crate) async fn publish(&self, core: &Runtime) -> Result<Value, StoreError> {
        self.hooks().changed();
        let listeners = self.listeners.read().unwrap().clone();
        if !listeners.is_empty() {
            let issues = self.store.issue_snapshot().unwrap_or_default();
            let mut store = core.store.lock().await;
            for listener in listeners {
                listener(&mut store, &issues);
            }
        }
        self.flush(core).await
    }

    /// manager.ts issueProject: a project id, or null (or nothing) for none; 404 for an unknown one.
    async fn project(core: &Runtime, raw: Option<&Value>) -> Result<Option<String>, StoreError> {
        match raw {
            None | Some(Value::Null) => Ok(None),
            Some(Value::String(s)) if s.is_empty() => Ok(None),
            Some(Value::String(id)) => match core.store.lock().await.project(id) {
                Some(_) => Ok(Some(id.clone())),
                None => Err(StoreError::new(404, "No project with that id.")),
            },
            Some(_) => Err(StoreError::new(400, "A project is given by its id.")),
        }
    }

    /// manager.ts issueAssignee: an agent's id, "user", or null for nobody, as the patch fields.
    async fn assignee(core: &Runtime, raw: Option<&Value>, patch: &mut Map<String, Value>) -> Result<(), StoreError> {
        match raw {
            None => {}
            Some(Value::Null) => { patch.insert("agentId".into(), json!("")); patch.insert("forUser".into(), json!(false)); }
            Some(Value::String(s)) if s.is_empty() => { patch.insert("agentId".into(), json!("")); patch.insert("forUser".into(), json!(false)); }
            Some(Value::String(s)) if s == "user" => { patch.insert("forUser".into(), json!(true)); }
            Some(Value::String(id)) if core.store.lock().await.agent(id).is_some() => { patch.insert("agentId".into(), json!(id)); patch.insert("forUser".into(), json!(false)); }
            Some(_) => return Err(StoreError::new(400, "Assign an issue to an agent (its id), \"user\" or null.")),
        }
        Ok(())
    }

    // ---- the routes ------------------------------------------------------------------------------

    async fn add_issue(&self, core: &Runtime, body: &Map<String, Value>) -> Result<Value, StoreError> {
        if !matches!(body.get("text"), Some(Value::String(_))) { return Err(StoreError::new(400, "Say what the issue is.")); }
        let project_id = Self::project(core, body.get("projectId")).await?;
        self.refresh_codes(core).await;
        let issue = self.store.add_issue(&NewIssue { text: body["text"].clone(), project_id, by_user: true, title: None, status: body.get("status").cloned(), priority: None, due_date: None, labels: None, parent_id: None }, now_ms())?;
        let text = issue.get("text").and_then(Value::as_str).unwrap_or("");
        self.hooks().issue_added(&json!({ "agentId": "user", "key": format!("issue:{}", issue.get("id").and_then(Value::as_str).unwrap_or("")), "text": format!("The user added an issue: \"{text}\"") }));
        self.publish(core).await
    }

    async fn update_issue(&self, core: &Runtime, id: &str, body: &Map<String, Value>) -> Result<Value, StoreError> {
        let not_string = |k: &str| body.get(k).map(|v| !v.is_string()).unwrap_or(false);
        if not_string("text") { return Err(StoreError::new(400, "An issue is text.")); }
        if not_string("title") { return Err(StoreError::new(400, "A title is text.")); }
        if body.get("parentId").map(|v| !v.is_null() && !v.is_string()).unwrap_or(false) { return Err(StoreError::new(400, "A parent is given by its issue id.")); }
        if not_string("comment") { return Err(StoreError::new(400, "A comment is text.")); }
        let mut patch = Map::new();
        Self::assignee(core, body.get("assignee"), &mut patch).await?;
        for key in ["parentId", "relations", "comment", "text", "title"] {
            if let Some(v) = body.get(key) { patch.insert(key.into(), v.clone()); }
        }
        if body.contains_key("projectId") { patch.insert("projectId".into(), Self::project(core, body.get("projectId")).await?.map(Value::from).unwrap_or(Value::Null)); }
        for key in ["status", "priority", "dueDate", "labels"] {
            if let Some(v) = body.get(key) { patch.insert(key.into(), v.clone()); }
        }
        self.refresh_codes(core).await;
        self.store.update_issue(id, &Patch::from_json(&patch), now_ms(), &Actor::User)?;
        self.publish(core).await
    }

    /// The user removed an issue: in the decision log too, so Undo there puts it back. Answers the
    /// view without a version, as manager.ts removeIssue does.
    async fn remove_issue(&self, core: &Runtime, id: &str) -> Result<Value, StoreError> {
        let removed = self.store.remove_issue(id)?;
        let text = removed.get("text").and_then(Value::as_str).unwrap_or("");
        let mut action = Map::new();
        action.insert("tool".into(), json!("remove_issue"));
        action.insert("forUser".into(), json!(true));
        action.insert("why".into(), json!("You removed it in the Issues tab."));
        action.insert("summary".into(), json!(format!("You removed the issue \"{}\"", crate::state::js::clip(text, 120))));
        action.insert("undo".into(), json!({ "kind": "issue", "issueId": removed.get("id").cloned().unwrap_or(Value::Null), "before": Value::Object(removed.clone()), "removed": true }));
        self.store.record(&action, now_ms())?;
        self.publish(core).await?;
        self.view(core).await
    }

    async fn move_issue(&self, core: &Runtime, id: &str, body: &Map<String, Value>) -> Result<Value, StoreError> {
        let to = body.get("to").and_then(Value::as_f64).filter(|n| n.is_finite());
        let Some(to) = to else { return Err(StoreError::new(400, "Give the place to move it to, 0 first.")) };
        self.store.move_issue(id, to)?;
        self.publish(core).await
    }

    /// The Board's row actions (manager.ts issueAction), by the user.
    async fn issue_action(&self, core: &Runtime, id: &str, action: &str) -> Result<Value, StoreError> {
        let issue = self.store.issue(id)?;
        let id = issue.get("id").and_then(Value::as_str).unwrap_or("").to_string();
        let now = now_ms();
        match action {
            "retry" => { self.store.retry_issue(&id, &Actor::User, now)?; }
            "release" => { self.store.release_issue(&id, &Actor::User, None, now)?; }
            "cancel" => { self.store.cancel_issue(&id, &Actor::User, None, now, None)?; }
            _ => return Err(StoreError::new(400, "An issue action is retry, release or cancel.")),
        }
        self.publish(core).await
    }

    async fn add_routine(&self, core: &Runtime, body: &Map<String, Value>) -> Result<Value, StoreError> {
        let mut input = Map::new();
        for key in ["name", "instruction"] { input.insert(key.into(), body.get(key).cloned().unwrap_or(Value::Null)); }
        input.insert("projectId".into(), Self::project(core, body.get("projectId")).await?.map(Value::from).unwrap_or(Value::Null));
        input.insert("schedule".into(), body.get("schedule").cloned().unwrap_or(Value::Null));
        self.store.add_routine(&input, true, now_ms())?;
        self.publish(core).await
    }

    async fn update_routine(&self, core: &Runtime, id: &str, body: &Map<String, Value>) -> Result<Value, StoreError> {
        let mut patch = body.clone();
        if body.contains_key("projectId") {
            patch.insert("projectId".into(), Self::project(core, body.get("projectId")).await?.map(Value::from).unwrap_or(Value::Null));
        } else {
            patch.remove("projectId");
        }
        self.store.update_routine(id, &patch)?;
        self.publish(core).await
    }

    async fn remove_routine(&self, core: &Runtime, id: &str) -> Result<Value, StoreError> {
        self.store.remove_routine(id)?;
        self.publish(core).await
    }

    /// The user answers an ask: an option, their own words, or (dismiss) put aside.
    async fn answer(&self, core: &Runtime, ask_id: &str, body: &Map<String, Value>) -> Result<Value, StoreError> {
        let dismiss = body.get("dismiss") == Some(&Value::Bool(true));
        let answer = if dismiss {
            None
        } else {
            let raw = match body.get("answer") { None | Some(Value::Null) => String::new(), Some(v) => crate::state::js::string(Some(v)) };
            let text = crate::state::js::trim(&raw).to_string();
            if text.is_empty() { return Err(StoreError::new(400, "Pick an option or write an answer.")); }
            if crate::state::js::len(&text) > 4000 { return Err(StoreError::new(400, "That answer is too long.")); }
            Some(text)
        };
        let ask = self.store.answer(ask_id, answer.as_deref(), now_ms())?;
        if let Some(answer) = &answer { self.hooks().answered(&ask, answer); }
        self.publish(core).await
    }
}

// ---- the patch (shared/superPatch.ts diffSuper) ------------------------------------------------------

const SCALARS: [&str; 3] = ["agentId", "held", "issueActions"];
const LISTS: [&str; 4] = ["asks", "log", "issues", "routines"];

/// What changed from `previous` to `next`, or None when nothing did (shared/superPatch.ts diffSuper).
pub fn diff_super(previous: &Value, next: &Value) -> Option<Value> {
    let mut patch = Map::new();
    for key in SCALARS {
        let value = next.get(key).cloned().unwrap_or(Value::Null);
        let before = previous.get(key).cloned().unwrap_or(Value::Null);
        // By JSON text, as TypeScript compares: the same fields in another order count as changed.
        if serde_json::to_string(&value).ok() != serde_json::to_string(&before).ok() { patch.insert(key.into(), value); }
    }
    for list in LISTS {
        let empty = Vec::new();
        let was = previous.get(list).and_then(Value::as_array).unwrap_or(&empty);
        let now = next.get(list).and_then(Value::as_array).unwrap_or(&empty);
        let id = |item: &Value| item.get("id").cloned().unwrap_or(Value::Null);
        let before: HashMap<String, &Value> = was.iter().map(|item| (id(item).to_string(), item)).collect();
        let upsert: Vec<Value> = now.iter().filter(|item| before.get(&id(item).to_string()).map(|old| serde_json::to_string(old).ok() != serde_json::to_string(item).ok()).unwrap_or(true)).cloned().collect();
        let moved = was.len() != now.len() || now.iter().zip(was).any(|(a, b)| id(a) != id(b));
        if upsert.is_empty() && !moved { continue; }
        let mut change = Map::new();
        change.insert("upsert".into(), Value::Array(upsert));
        if moved { change.insert("order".into(), Value::Array(now.iter().map(id).collect())); }
        patch.insert(list.into(), Value::Object(change));
    }
    (!patch.is_empty()).then_some(Value::Object(patch))
}

// ---- the service ------------------------------------------------------------------------------------

/// The issues routes, registered on the core router; the store is built once the core is up.
#[derive(Default)]
pub struct IssuesService {
    issues: Arc<OnceLock<(Arc<Runtime>, Arc<Issues>)>>,
}

impl IssuesService {
    /// The live issues part, once the core has started.
    pub fn issues(&self) -> Option<Arc<Issues>> { self.issues.get().map(|(_, i)| i.clone()) }
}

fn json_answer(status: StatusCode, body: &Value) -> Response<Body> {
    full(status, "application/json; charset=utf-8", podcode_core::js::answer_json(body))
}

fn answer_of(result: Result<Value, StoreError>) -> Response<Body> {
    match result {
        Ok(view) => json_answer(StatusCode::OK, &view),
        Err(e) => json_answer(StatusCode::from_u16(e.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR), &json!({ "error": e.message })),
    }
}

/// The request's JSON body as Express gives it: parsed only for a JSON content type, else `{}`.
async fn body(req: hyper::Request<hyper::body::Incoming>) -> Result<Map<String, Value>, Response<Body>> {
    let json = req.headers().get(hyper::header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).map(|v| v.to_ascii_lowercase().contains("json")).unwrap_or(false);
    let bytes = match http_body_util::Limited::new(req.into_body(), 2 * 1024 * 1024).collect().await {
        Ok(c) => c.to_bytes(),
        Err(_) => return Err(json_answer(StatusCode::PAYLOAD_TOO_LARGE, &json!({ "error": "That upload is too large." }))),
    };
    if !json || bytes.is_empty() { return Ok(Map::new()); }
    match serde_json::from_slice::<Value>(&bytes) {
        Ok(Value::Object(map)) => Ok(map),
        Ok(_) => Ok(Map::new()),
        Err(e) => Err(json_answer(StatusCode::BAD_REQUEST, &json!({ "error": e.to_string() }))),
    }
}

type Op = fn(Arc<Issues>, Arc<Runtime>, super::router::Params, Map<String, Value>) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Value, StoreError>> + Send>>;

impl IssuesService {
    fn route(&self, router: &mut CoreRouter, method: Method, pattern: &str, op: Op) -> Result<(), String> {
        let cell = self.issues.clone();
        let handler: Handler = Arc::new(move |r: CoreRequest| {
            let cell = cell.clone();
            Box::pin(async move {
                let Some((core, issues)) = cell.get().cloned() else { return super::router::not_ported() };
                let CoreRequest { req, params, .. } = r;
                let has_body = req.method() != Method::GET && req.method() != Method::DELETE;
                let map = if has_body { match body(req).await { Ok(m) => m, Err(response) => return response } } else { Map::new() };
                answer_of(op(issues, core, params, map).await)
            })
        });
        router.register(method, pattern, handler)
    }
}

impl Service for IssuesService {
    fn name(&self) -> &'static str { "issues" }

    fn routes(&self, router: &mut CoreRouter) -> Result<(), String> {
        Ok(())
            .and_then(|_| self.route(router, Method::GET, "/api/super", |i, c, _, _| Box::pin(async move { i.flush(&c).await })))
            .and_then(|_| {
                for base in ["/api/super/issues", "/api/super/goals"] {
                    self.route(router, Method::POST, base, |i, c, _, b| Box::pin(async move { i.add_issue(&c, &b).await }))?;
                    self.route(router, Method::PATCH, &format!("{base}/:issueId"), |i, c, r, b| Box::pin(async move { i.update_issue(&c, &r["issueId"], &b).await }))?;
                    self.route(router, Method::DELETE, &format!("{base}/:issueId"), |i, c, r, _| Box::pin(async move { i.remove_issue(&c, &r["issueId"]).await }))?;
                    self.route(router, Method::POST, &format!("{base}/:issueId/move"), |i, c, r, b| Box::pin(async move { i.move_issue(&c, &r["issueId"], &b).await }))?;
                }
                Ok(())
            })
            .and_then(|_| self.route(router, Method::POST, "/api/super/issues/:issueId/retry", |i, c, r, _| Box::pin(async move { i.issue_action(&c, &r["issueId"], "retry").await })))
            .and_then(|_| self.route(router, Method::POST, "/api/super/issues/:issueId/release", |i, c, r, _| Box::pin(async move { i.issue_action(&c, &r["issueId"], "release").await })))
            .and_then(|_| self.route(router, Method::POST, "/api/super/issues/:issueId/cancel", |i, c, r, _| Box::pin(async move { i.issue_action(&c, &r["issueId"], "cancel").await })))
            .and_then(|_| self.route(router, Method::POST, "/api/super/routines", |i, c, _, b| Box::pin(async move { i.add_routine(&c, &b).await })))
            .and_then(|_| self.route(router, Method::PATCH, "/api/super/routines/:routineId", |i, c, r, b| Box::pin(async move { i.update_routine(&c, &r["routineId"], &b).await })))
            .and_then(|_| self.route(router, Method::DELETE, "/api/super/routines/:routineId", |i, c, r, _| Box::pin(async move { i.remove_routine(&c, &r["routineId"]).await })))
            .and_then(|_| self.route(router, Method::POST, "/api/super/asks/:askId", |i, c, r, b| Box::pin(async move { i.answer(&c, &r["askId"], &b).await })))
    }

    fn start(&self, core: Arc<Runtime>) {
        let issues = Arc::new(Issues::new(&core));
        // The codes before anything reads an issue: one stored without a key is keyed by its
        // project's code when the SuperStore first loads, and keeps that key (ACH-380). The core
        // has served nothing yet, so the Store is free.
        match core.store.try_lock() {
            Ok(store) => issues.set_codes(&store),
            Err(_) => eprintln!("[issues] the Store was busy at start: project codes are read at the first change"),
        }
        // The snapshot's `super`: flushSuper, then the view sent (ACH-345). An unreadable store
        // shows the empty view rather than failing the window's first frame.
        let for_snapshot = issues.clone();
        core.set_super_view(Arc::new(move |core: Arc<Runtime>| {
            let issues = for_snapshot.clone();
            Box::pin(async move { issues.flush(&core).await.unwrap_or_else(|_| json!({"agentId":null,"asks":[],"log":[],"issues":[],"routines":[]})) })
        }));
        let _ = self.issues.set((core, issues));
    }
}

#[cfg(test)]
#[path = "issues_tests.rs"]
mod tests;
