//! A paired device's requests under core=rust (ACH-420, slice 1 of 3: HTTP). With every family the
//! core's, TypeScript's internal remote app (server/remoteServer.ts createInternalRemote) answered a
//! device from its boot copy of the Store: a device's message to an agent the core made was a 404
//! there. So under core=rust the LAN listener (remote.rs) hands what its edge let through
//! (remote_edge.rs: Host, Origin, the device's token, the remote-route filter) to this app, and no
//! request of a device reaches TypeScript. It is remoteServer.ts's listener app, in its order:
//!
//! - the listener's own routes: the folder picker (GET /api/remote/folders) and the mail of the
//!   device's agents (POST /api/remote/messages, with the cap on new conversations; GET
//!   .../pending; POST .../:id/collected), through the core's peer routes (comms.rs);
//! - the routes it stands in for, or checks first: GET /api/state (the remote snapshot), POST
//!   /api/agents and PATCH /api/agents/:id (their fields only; on the SuperAgent only the picker's),
//!   DELETE /api/agents/:id (worktrees kept unless asked; never the SuperAgent), POST /api/projects
//!   (an existing folder in the home, never made), PATCH /api/projects/:id (a name only), the
//!   SuperAgent's memory, dreams and soul (403), the dreams' remote views, the archive without the
//!   SuperAgent, a PR detail only for a project's repository, and the terminals a device opens
//!   (closed when it is revoked);
//! - every other remote route: the core's own lane in process (Runtime::handle: a switched-on
//!   family first, then the core router), as the user. TypeScript's lane is a 404 here.
//!
//! What reaches the core is the device's request with only [`KEPT`] of its headers: never its
//! token, its cookies, a conditional header or any x-podcode-* header it sent. The core's caller
//! headers are set: a loopback Host, the user's key, the device's id, and machines.rs's mark for
//! this machine's own, so the paired-machines family never takes a device's request on to a
//! machine paired with this one (TypeScript's app has no such chaining). A body that must be read
//! first goes again to the front door's own port on loopback, in the core's lane as the user. Every
//! answer is `Cache-Control: no-store` without an ETag, as TypeScript's app answers.
//!
//! The device's sockets (ACH-427): its handshake is answered here ([`handshake`]), the edge having
//! proved the device; the feed (/ws) is the core hub's, greeted by Runtime::join_device and seen
//! through [`device_view`]; a terminal (/ws/terminal/<id>) is the terminals family's, held to a
//! device's limits. Both ping every 30 s and end when the device is revoked. A live view of an
//! agent's browser tab (/ws/browser/<tab>) is the core's too since ACH-451 (core/browser_live.rs),
//! and the tabs list a device is sent is the core's own (core/browser_bridge.rs).
//!
//! Not here yet: a device origin for sends and creates (ACH-105's mention scoping, ACH-428). The
//! identity a device is told stays TypeScript's (GET /__remote/identity) until R13.

use crate::core_runtime::hub::CoreHub;
use crate::core_runtime::Runtime;
use crate::proxy::{self, full, Body, Front};
use crate::state::{js, jsjson};
use bytes::Bytes;
use http_body_util::{BodyExt, Full, Limited};
use hyper::body::Incoming;
use hyper::header::{self, HeaderMap, HeaderValue};
use hyper::{Method, Request, Response, StatusCode};
use podcode_core::remote_forward::{DEVICE_HEADER, USER_HEADER};
use super::machines::MARKER as MACHINES_LOCAL;
use podcode_core::remote_routes::{self, Class, FolderRules, RouteMatch, REMOTE_FOLDERS_MAX};
use podcode_core::remote_store::RemoteDevice;
use futures_util::{SinkExt, StreamExt};
use hyper_util::rt::TokioIo;
use podcode_core::core_routes::events::{RemoteView, ServerEvent};
use podcode_core::remote_view::{self, LocalAgent, MESSAGE_REFUSAL};
use serde_json::{json, Map, Value};
use std::collections::{BTreeSet, HashMap, HashSet};
use tokio::sync::{mpsc, Notify};
use tokio_tungstenite::tungstenite::{handshake::derive_accept_key, protocol::Role, Message};
use tokio_tungstenite::WebSocketStream;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// The headers of a device's request the core sees: how its body is framed and typed, what it
/// accepts, and an upload's file name. Nothing else the device sent.
pub const KEPT: [&str; 6] = ["content-type", "content-length", "transfer-encoding", "content-encoding", "accept", "x-file-name"];
/// express.json's limit in the listener app.
const JSON_LIMIT: usize = 2 * 1024 * 1024;
/// How long a body may take to arrive.
const BODY_TIME: Duration = Duration::from_secs(10);
/// remoteServer.ts NEW_CONVERSATIONS (ACH-105).
const NEW_CONVERSATIONS_MAX: usize = 30;
const NEW_CONVERSATIONS_WINDOW_MS: f64 = 600_000.0;
/// shared/remote.ts REMOTE_CREATE_FIELDS: what a local create takes (ACH-D128, ACH-D129).
const CREATE_FIELDS: [&str; 16] = ["name", "engine", "projectIds", "projectId", "model", "effort", "serviceTier", "autonomy", "useMcp", "role", "instructions", "avatar", "worktree", "branch", "task", "mentionHints"];
/// shared/remote.ts REMOTE_AGENT_FIELDS: what a local PATCH takes.
const AGENT_FIELDS: [&str; 11] = ["name", "autonomy", "engine", "model", "effort", "serviceTier", "role", "instructions", "dreaming", "avatar", "projectIds"];
/// shared/remote.ts REMOTE_SUPER_FIELDS: the SuperAgent's settings the composer's picker changes.
const SUPER_FIELDS: [&str; 3] = ["model", "effort", "serviceTier"];
/// shared/remote.ts REMOTE_PROJECT_FIELDS and REMOTE_PROJECT_PATCH_FIELDS.
const PROJECT_FIELDS: [&str; 2] = ["path", "name"];
const PROJECT_PATCH_FIELDS: [&str; 1] = ["name"];
/// remoteServer.ts SUPER_LOCAL_ROUTES: never on the SuperAgent from a paired device (ACH-100).
const SUPER_LOCAL: [&str; 7] = [
    "GET /api/agents/:id/memory",
    "PATCH /api/agents/:id/memory/:entryId",
    "DELETE /api/agents/:id/memory/:entryId",
    "GET /api/agents/:id/dreams",
    "POST /api/agents/:id/dream",
    "POST /api/agents/:id/dreams/:dreamId/undo",
    "POST /api/agents/:id/soul-proposal",
];

/// What a device's request is served with.
pub struct Caller<'a> {
    pub core: &'a Arc<Runtime>,
    pub front: &'a Arc<Front>,
    /// The user's key.
    pub key: &'a str,
    pub device: &'a RemoteDevice,
}

/// The listener app's state across requests.
#[derive(Default)]
pub struct DeviceApp {
    /// When each device's agents last started conversations here, within the cap's window.
    started: Mutex<HashMap<String, Vec<f64>>>,
    /// The terminals each device opened: they end when it is revoked.
    terminals: Mutex<HashMap<String, BTreeSet<String>>>,
}

impl DeviceApp {
    /// Answers one request the edge let through.
    pub async fn serve(&self, caller: Caller<'_>, req: Request<Incoming>) -> Response<Body> {
        device_answer(self.route(&caller, req).await)
    }

    /// The cap on a device's new conversations (remoteServer.ts, ACH-105): its starts older than the
    /// window are dropped, and when `max` are left, the seconds to wait and the refusal text.
    fn capped(&self, device: &str, now: f64, max: usize, window_ms: f64) -> Option<(i64, String)> {
        let mut started = self.started.lock().unwrap();
        let recent: Vec<f64> = started.get(device).map(|at| at.iter().copied().filter(|at| now - at < window_ms).collect()).unwrap_or_default();
        let capped = remote_view::conversation_cap_refusal(&recent, now, max, window_ms);
        started.insert(device.to_string(), recent);
        capped
    }

    /// A conversation a device started at `at`, as message() notes one it let through.
    #[cfg(test)]
    fn note_start(&self, device: &str, at: f64) {
        self.started.lock().unwrap().entry(device.to_string()).or_default().push(at);
    }

    /// A device was revoked: forgets its conversations, and gives back the terminals it opened.
    pub fn revoked(&self, device: &str) -> Vec<String> {
        self.started.lock().unwrap().remove(device);
        self.terminals.lock().unwrap().remove(device).map(|ids| ids.into_iter().collect()).unwrap_or_default()
    }

    /// A terminal a device opened, as open_terminal notes it.
    #[cfg(test)]
    pub fn note_terminal(&self, device: &str, id: &str) {
        self.terminals.lock().unwrap().entry(device.to_string()).or_default().insert(id.to_string());
    }

    /// The listener closed (remote access turned off, moved to another address, or PodCode stopping):
    /// gives back every terminal a device opened, with its device, as remoteServer.ts closeAll ends
    /// them (ACH-569). The conversation caps stay: they are about time, not the listener.
    pub fn listener_closed(&self) -> Vec<(String, String)> {
        let all = std::mem::take(&mut *self.terminals.lock().unwrap());
        all.into_iter().flat_map(|(device, ids)| ids.into_iter().map(move |id| (device.clone(), id))).collect()
    }

    async fn route(&self, caller: &Caller<'_>, req: Request<Incoming>) -> Response<Body> {
        let target = req.uri().path_and_query().map(|p| p.as_str().to_string()).unwrap_or_else(|| "/".into());
        let query = req.uri().query().map(str::to_string);
        let RouteMatch::Route(matched) = remote_routes::match_request(req.method().as_str(), &target) else { return not_found() };
        let id = matched.params.iter().find(|(name, _)| name == "id").map(|(_, value)| value.clone()).unwrap_or_default();
        if SUPER_LOCAL.contains(&matched.key) && is_super(caller.core, &id).await {
            return refusal(StatusCode::FORBIDDEN, "super-not-allowed", "The SuperAgent\u{2019}s memory, dreams and soul are kept on its own machine.");
        }
        match matched.key {
            "GET /api/remote/folders" => folders(caller, query.as_deref()),
            "POST /api/remote/messages" => self.message(caller, req).await,
            "GET /api/remote/messages/pending" => core_call(caller, Method::GET, &format!("/api/core/peer-pending?deviceId={}", encode(&caller.device.id)), None).await,
            "POST /api/remote/messages/:id/collected" => collected(caller, &id, req).await,
            "GET /api/state" => {
                let device = caller.device.id.clone();
                filtered(caller, req, move |snapshot| remote_routes::remote_snapshot(&snapshot, Some(&device))).await
            }
            "POST /api/agents" => create(caller, req).await,
            "PATCH /api/agents/:id" => patch_agent(caller, &id, req).await,
            "DELETE /api/agents/:id" => remove(caller, &id, req, query.as_deref()).await,
            "POST /api/projects" => add_project(caller, req).await,
            "PATCH /api/projects/:id" => patch_project(caller, req).await,
            "GET /api/agents/:id/dreams" => filtered(caller, req, |view| remote_routes::remote_dreams(&view)).await,
            "POST /api/agents/:id/dreams/:dreamId/undo" => filtered(caller, req, |dream| remote_routes::remote_dream(&dream)).await,
            // Removed agents without the SuperAgent, which stays on this Mac (ACH-94).
            "GET /api/archive/agents" => filtered(caller, req, without_super).await,
            "GET /api/github/prs/detail" => pr_detail(caller, req, query.as_deref()).await,
            "POST /api/terminals" => self.open_terminal(caller, req).await,
            _ if matched.class == Class::Remote => pass(caller, req).await,
            // Pairing, hello and the proof are the edge's.
            _ => not_found(),
        }
    }

    /// A device's agents messaging this Mac's agents (ACH-112, ACH-D128): new messages and
    /// delegations, and answers to what this Mac's agents sent them. A new conversation counts
    /// against the device's cap; an answer or a retry never does (ACH-105).
    async fn message(&self, caller: &Caller<'_>, req: Request<Incoming>) -> Response<Body> {
        let input = match read_json(req).await {
            Err(answer) => return answer,
            Ok((_, _, Json::Unreadable)) => return error(StatusCode::BAD_REQUEST, "The request body is not valid JSON."),
            Ok((_, _, Json::Absent)) => None,
            Ok((_, _, Json::Value(body))) => remote_view::parse_remote_message(&body),
        };
        let Some(input) = input else { return error(StatusCode::BAD_REQUEST, MESSAGE_REFUSAL) };
        let device = &caller.device.id;
        let client_id = js::string(jsjson::get(&input, "id"));
        let (agents, sent_before) = {
            let store = caller.core.store.lock().await;
            let agents: Vec<LocalAgent> = store.agents().filter_map(|a| serde_json::from_value(a.clone()).ok()).collect();
            let sent = store.messages().iter().any(|m| jsjson::get(m, "remote").is_some_and(|r| js::is(r, "deviceId", device) && js::is(r, "clientId", &client_id)));
            (agents, sent)
        };
        let starts = !js::truthy(jsjson::get(&input, "replyTo")) && !sent_before;
        if starts {
            if let Some((wait, message)) = self.capped(device, now_ms(), NEW_CONVERSATIONS_MAX, NEW_CONVERSATIONS_WINDOW_MS) {
                let mut answer = refusal(StatusCode::TOO_MANY_REQUESTS, "too-many-conversations", &message);
                answer.headers_mut().insert(header::RETRY_AFTER, HeaderValue::from(wait));
                return answer;
            }
        }
        let framed = remote_view::frame_remote_message(&input, &agents, &caller.device.name);
        if framed["ok"] != Value::Bool(true) {
            let status = framed["status"].as_u64().and_then(|s| StatusCode::from_u16(s as u16).ok()).unwrap_or(StatusCode::FORBIDDEN);
            return refusal(status, framed["code"].as_str().unwrap_or(""), framed["message"].as_str().unwrap_or(""));
        }
        let body = json!({ "deviceId": device, "message": framed["message"] });
        let sent = core_call(caller, Method::POST, "/api/core/peer-message", Some(json_bytes(&body))).await;
        if sent.status() != StatusCode::OK {
            return sent;
        }
        if starts {
            self.started.lock().unwrap().entry(device.clone()).or_default().push(now_ms());
        }
        with_status(sent, StatusCode::CREATED)
    }

    /// Terminals a device opens are its own: revoking it ends them.
    async fn open_terminal(&self, caller: &Caller<'_>, req: Request<Incoming>) -> Response<Body> {
        let response = pass(caller, req).await;
        if response.status() != StatusCode::CREATED {
            return response;
        }
        let (parts, body) = response.into_parts();
        let Ok(bytes) = body.collect().await.map(|c| c.to_bytes()) else { return error(StatusCode::BAD_GATEWAY, "Server error.") };
        if let Some(id) = serde_json::from_slice::<Value>(&bytes).ok().and_then(|v| v.get("id").and_then(Value::as_str).map(str::to_string)) {
            self.terminals.lock().unwrap().entry(caller.device.id.clone()).or_default().insert(id);
        }
        Response::from_parts(parts, bytes_body(bytes))
    }
}

// ---- the routes it stands in for -------------------------------------------------------------------

/// A new agent: every field a local create takes, checked as a local create checks it; nothing else.
async fn create(caller: &Caller<'_>, req: Request<Incoming>) -> Response<Body> {
    let (parts, bytes, body) = match read_json(req).await {
        Ok(read) => read,
        Err(answer) => return answer,
    };
    let body = match body {
        Json::Unreadable => return resend(caller, &parts, bytes).await,
        Json::Absent => return resend(caller, &parts, json_bytes(&json!({})).1).await,
        Json::Value(body) => body,
    };
    let Some(extra) = extra_keys(&body, &CREATE_FIELDS) else { return error(StatusCode::BAD_REQUEST, "Send the new agent as a JSON object.") };
    if !extra.is_empty() {
        return refusal(StatusCode::FORBIDDEN, "field-not-allowed", &not_allowed(&extra));
    }
    resend(caller, &parts, bytes).await
}

/// An agent's settings: every field a local PATCH takes (ACH-93, ACH-D129); on the SuperAgent only
/// what the composer's picker changes.
async fn patch_agent(caller: &Caller<'_>, id: &str, req: Request<Incoming>) -> Response<Body> {
    let (parts, bytes, body) = match read_json(req).await {
        Ok(read) => read,
        Err(answer) => return answer,
    };
    let body = match body {
        Json::Unreadable => return resend(caller, &parts, bytes).await,
        Json::Absent => Value::Null,
        Json::Value(body) => body,
    };
    let Some(fields) = js_keys(&body) else { return error(StatusCode::BAD_REQUEST, "Send the change as a JSON object.") };
    let refused: Vec<String> = fields.iter().filter(|f| !AGENT_FIELDS.contains(&f.as_str())).cloned().collect();
    if !refused.is_empty() {
        return refusal(StatusCode::FORBIDDEN, "field-not-allowed", &not_allowed(&refused));
    }
    let beyond: Vec<String> = fields.iter().filter(|f| !SUPER_FIELDS.contains(&f.as_str())).cloned().collect();
    if !beyond.is_empty() && is_super(caller.core, id).await {
        return refusal(StatusCode::FORBIDDEN, "super-not-allowed", &format!("The SuperAgent's {} can only be changed on its own machine.", first_five(&beyond)));
    }
    resend(caller, &parts, bytes).await
}

/// A project's new name, and nothing else (ACH-93).
async fn patch_project(caller: &Caller<'_>, req: Request<Incoming>) -> Response<Body> {
    let (parts, bytes, body) = match read_json(req).await {
        Ok(read) => read,
        Err(answer) => return answer,
    };
    let body = match body {
        Json::Unreadable => return resend(caller, &parts, bytes).await,
        Json::Absent => Value::Null,
        Json::Value(body) => body,
    };
    let Some(fields) = js_keys(&body) else { return error(StatusCode::BAD_REQUEST, "Send the change as a JSON object.") };
    let refused: Vec<String> = fields.into_iter().filter(|f| !PROJECT_PATCH_FIELDS.contains(&f.as_str())).collect();
    if !refused.is_empty() {
        return refusal(StatusCode::FORBIDDEN, "field-not-allowed", &not_allowed(&refused));
    }
    resend(caller, &parts, bytes).await
}

/// Removing an agent with every worktree option a local remove has (kept by default), but never
/// the SuperAgent.
async fn remove(caller: &Caller<'_>, id: &str, mut req: Request<Incoming>, query: Option<&str>) -> Response<Body> {
    let cleanup = match query_value(query, "worktree") {
        Query::Absent => "keep".to_string(),
        Query::One(raw) if raw.is_empty() => "keep".to_string(),
        Query::One(raw) => raw,
        Query::Many => String::new(),
    };
    if !matches!(cleanup.as_str(), "keep" | "remove" | "discard") {
        return error(StatusCode::BAD_REQUEST, "Unknown worktree option.");
    }
    if is_super(caller.core, id).await {
        return refusal(StatusCode::FORBIDDEN, "super-not-allowed", "The SuperAgent can only be removed on its own machine.");
    }
    let path = req.uri().path().to_string();
    match format!("{path}?worktree={cleanup}").parse() {
        Ok(uri) => *req.uri_mut() = uri,
        Err(_) => return not_found(),
    }
    pass(caller, req).await
}

/// A project: an existing folder in this Mac user's home, by its real path; never created.
async fn add_project(caller: &Caller<'_>, req: Request<Incoming>) -> Response<Body> {
    let (parts, bytes, body) = match read_json(req).await {
        Ok(read) => read,
        Err(answer) => return answer,
    };
    let body = match body {
        Json::Unreadable => return resend(caller, &parts, bytes).await,
        Json::Absent => json!({}),
        Json::Value(body) => body,
    };
    let Some(extra) = extra_keys(&body, &PROJECT_FIELDS) else { return error(StatusCode::BAD_REQUEST, "Send the project as a JSON object.") };
    if !extra.is_empty() {
        return refusal(StatusCode::FORBIDDEN, "field-not-allowed", &not_allowed(&extra));
    }
    let name = body.get("name");
    if name.is_some_and(|n| !n.is_string()) {
        return error(StatusCode::BAD_REQUEST, "A project\u{2019}s name is text.");
    }
    let folder = match remote_routes::check_remote_folder(body.get("path"), &folder_rules(caller), false) {
        Ok(Ok(folder)) => folder,
        Ok(Err(refused)) => return refusal(StatusCode::from_u16(refused.status).unwrap_or(StatusCode::BAD_REQUEST), refused.code, refused.error),
        Err(e) => return error(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
    };
    let folder = folder.to_string_lossy().into_owned();
    // addProject trims and resolves the path again: it must name the very folder checked.
    if js::trim(&folder) != folder {
        return refusal(StatusCode::BAD_REQUEST, "not-a-folder", "That folder\u{2019}s name cannot be used for a project.");
    }
    let mut project = Map::new();
    project.insert("path".into(), Value::String(folder));
    if let Some(name) = name {
        project.insert("name".into(), name.clone());
    }
    project.insert("create".into(), Value::Bool(false));
    core_call(caller, Method::POST, "/api/projects", Some(json_bytes(&Value::Object(project)))).await
}

/// The folder picker: folder names and real paths only, in this Mac user's home.
fn folders(caller: &Caller<'_>, query: Option<&str>) -> Response<Body> {
    let input = match query_value(query, "path") {
        Query::Absent => None,
        Query::One(path) => Some(Value::String(path)),
        Query::Many => return refusal(StatusCode::BAD_REQUEST, "path-not-absolute", "Give one folder\u{2019}s full path."),
    };
    match remote_routes::list_remote_folders(input.as_ref(), &folder_rules(caller), REMOTE_FOLDERS_MAX) {
        Ok(Ok(listing)) => json_answer(StatusCode::OK, &listing.to_json()),
        Ok(Err(refused)) => refusal(StatusCode::from_u16(refused.status).unwrap_or(StatusCode::BAD_REQUEST), refused.code, refused.error),
        Err(e) => error(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
    }
}

/// The device took an answer its agent was sent (delivered), or could not (cancelled).
async fn collected(caller: &Caller<'_>, id: &str, req: Request<Incoming>) -> Response<Body> {
    let body = match read_json(req).await {
        Err(answer) => return answer,
        Ok((_, _, Json::Unreadable)) => return error(StatusCode::BAD_REQUEST, "The request body is not valid JSON."),
        Ok((_, _, Json::Absent)) => json!({}),
        Ok((_, _, Json::Value(body))) => body,
    };
    // z.object({ status: z.enum(['delivered', 'cancelled']).default('delivered') }).strict()
    let status = match body.as_object() {
        Some(o) if o.keys().all(|k| k == "status") => match o.get("status") {
            None => Some("delivered"),
            Some(Value::String(s)) if s == "delivered" || s == "cancelled" => Some(s.as_str()),
            Some(_) => None,
        },
        _ => None,
    };
    let Some(status) = status else { return error(StatusCode::BAD_REQUEST, "Say delivered or cancelled.") };
    let body = json!({ "deviceId": caller.device.id, "id": id, "status": status });
    core_call(caller, Method::POST, "/api/core/peer-collected", Some(json_bytes(&body))).await
}

/// A PR's files and commits only for a repository of this Mac's projects, as the list maps them
/// (ACH-97, ACH-D133). A malformed repo goes on to the route's own 400 (ACH-102).
async fn pr_detail(caller: &Caller<'_>, req: Request<Incoming>, query: Option<&str>) -> Response<Body> {
    let repo = match query_value(query, "repo") {
        Query::One(repo) => repo,
        Query::Absent | Query::Many => String::new(),
    };
    if crate::prs::is_detail_repo(&repo) {
        let paths: Vec<PathBuf> = caller.core.store.lock().await.projects().filter_map(|p| p.get("path").and_then(Value::as_str).map(PathBuf::from)).collect();
        if !crate::prs::is_project_repo(paths, &repo).await {
            return refusal(StatusCode::FORBIDDEN, "repo-not-allowed", "Only the pull requests of the projects\u{2019} own repositories can be read from a paired machine.");
        }
    }
    pass(caller, req).await
}

fn without_super(archive: Value) -> Value {
    match archive {
        Value::Array(agents) => Value::Array(agents.into_iter().filter(|a| !js::is(a, "role", "super")).collect()),
        other => other,
    }
}

// ---- into the core ---------------------------------------------------------------------------------

/// The device's request on to the core's own lane, in process, as the user (see the module notes).
async fn pass(caller: &Caller<'_>, mut req: Request<Incoming>) -> Response<Body> {
    if set_caller(req.headers_mut(), caller).is_err() {
        return error(StatusCode::SERVICE_UNAVAILABLE, "PodCode is starting.");
    }
    match caller.core.handle(req, &caller.front.context, &caller.front.families).await {
        Ok(response) => response,
        // TypeScript's lane: never a device's.
        Err(_) => not_found(),
    }
}

/// The core's answer, its JSON passed through `view` when it is a 200 (a HEAD gets the GET's
/// headers and no body).
async fn filtered(caller: &Caller<'_>, mut req: Request<Incoming>, view: impl FnOnce(Value) -> Value) -> Response<Body> {
    let head = req.method() == Method::HEAD;
    if head {
        *req.method_mut() = Method::GET;
    }
    let response = pass(caller, req).await;
    if response.status() != StatusCode::OK {
        return response;
    }
    let (mut parts, body) = response.into_parts();
    let Ok(bytes) = body.collect().await.map(|c| c.to_bytes()) else { return error(StatusCode::BAD_GATEWAY, "Server error.") };
    let Ok(value) = serde_json::from_slice::<Value>(&bytes) else { return Response::from_parts(parts, bytes_body(bytes)) };
    let text = jsjson::to_string(&view(value));
    parts.headers.insert(header::CONTENT_LENGTH, HeaderValue::from(text.len()));
    Response::from_parts(parts, bytes_body(if head { Bytes::new() } else { Bytes::from(text) }))
}

/// A request whose body was read, sent again as it came to the core's lane.
async fn resend(caller: &Caller<'_>, parts: &hyper::http::request::Parts, bytes: Bytes) -> Response<Body> {
    let target = parts.uri.path_and_query().map(|p| p.as_str()).unwrap_or("/");
    let content_type = parts.headers.get(header::CONTENT_TYPE).cloned();
    core_call(caller, parts.method.clone(), target, Some((content_type, bytes))).await
}

/// One request to the front door's own port on loopback, in the core's lane as the user.
async fn core_call(caller: &Caller<'_>, method: Method, target: &str, body: Option<(Option<HeaderValue>, Bytes)>) -> Response<Body> {
    call(caller.core, caller.key, &caller.device.id, method, target, body).await
}

/// [`core_call`] outside a request (a revoke): the core, the user's key and the device.
pub async fn call(core: &Runtime, key: &str, device: &str, method: Method, target: &str, body: Option<(Option<HeaderValue>, Bytes)>) -> Response<Body> {
    let Some(port) = core.public_port() else { return error(StatusCode::SERVICE_UNAVAILABLE, "PodCode is starting.") };
    let (content_type, bytes) = body.unwrap_or((None, Bytes::new()));
    let Ok(request) = Request::builder().method(method).uri(target).body(()) else { return not_found() };
    let (mut parts, ()) = request.into_parts();
    if let Some(content_type) = content_type {
        parts.headers.insert(header::CONTENT_TYPE, content_type);
    }
    parts.headers.insert(header::CONTENT_LENGTH, HeaderValue::from(bytes.len()));
    let set = (|| -> Result<(), header::InvalidHeaderValue> {
        parts.headers.insert(header::HOST, HeaderValue::from_str(&format!("127.0.0.1:{port}"))?);
        parts.headers.insert(USER_HEADER, HeaderValue::from_str(key)?);
        parts.headers.insert(DEVICE_HEADER, HeaderValue::from_str(device)?);
        parts.headers.insert(MACHINES_LOCAL, HeaderValue::from_static("1"));
        Ok(())
    })();
    if set.is_err() {
        return error(StatusCode::SERVICE_UNAVAILABLE, "PodCode is starting.");
    }
    proxy::forward_buffered(port, parts, bytes).await
}

/// Only [`KEPT`] of the device's headers, and the core's caller. Err: a key or id a header cannot
/// carry, and then nothing goes on.
fn set_caller(headers: &mut HeaderMap, caller: &Caller<'_>) -> Result<(), header::InvalidHeaderValue> {
    let port = caller.core.public_port().unwrap_or(caller.front.upstream);
    *headers = caller_headers(headers, port, caller.key, &caller.device.id)?;
    Ok(())
}

/// The headers a device's request goes into the core with: [`KEPT`] of its own, then a loopback
/// Host, the user's key, the device's id, and this machine's own (machines.rs MARKER): a device
/// reaches this Mac only, never a machine paired with it, as TypeScript's listener app mounts only
/// this Mac's routes ("never a machine's, so no chaining").
fn caller_headers(from: &HeaderMap, port: u16, key: &str, device: &str) -> Result<HeaderMap, header::InvalidHeaderValue> {
    let mut headers = HeaderMap::new();
    for (name, value) in from.iter().filter(|(name, _)| KEPT.contains(&name.as_str())) {
        headers.append(name.clone(), value.clone());
    }
    headers.insert(header::HOST, HeaderValue::from_str(&format!("127.0.0.1:{port}"))?);
    headers.insert(USER_HEADER, HeaderValue::from_str(key)?);
    headers.insert(DEVICE_HEADER, HeaderValue::from_str(device)?);
    headers.insert(MACHINES_LOCAL, HeaderValue::from_static("1"));
    Ok(headers)
}

/// Every answer to a device: never stored, never an ETag (the listener app turns both off).
fn device_answer(mut response: Response<Body>) -> Response<Body> {
    let headers = response.headers_mut();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.remove(header::ETAG);
    headers.remove(header::LAST_MODIFIED);
    response
}

async fn is_super(core: &Runtime, id: &str) -> bool {
    core.store.lock().await.agent(id).is_some_and(|agent| js::is(agent, "role", "super"))
}

fn folder_rules(caller: &Caller<'_>) -> FolderRules {
    // os.homedir(): HOME, else (Windows) USERPROFILE.
    let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).map(PathBuf::from).unwrap_or_default();
    FolderRules { home, data_dir: caller.core.data_dir.clone() }
}

// ---- bodies, keys and queries ------------------------------------------------------------------------

/// What express.json made of a request's body, as the handlers it stands before see it.
enum Json {
    /// No JSON body: `req.body` is undefined.
    Absent,
    Value(Value),
    /// Not JSON express.json takes: the route's own answer decides (its 400).
    Unreadable,
}

/// The request's parts, its body (2 MB at most: 413 past it), and what express.json made of it:
/// only an application/json body with a length or a transfer encoding is read; an empty one is {};
/// else strict JSON, an object or an array, in UTF-8 and not compressed.
async fn read_json(req: Request<Incoming>) -> Result<(hyper::http::request::Parts, Bytes, Json), Response<Body>> {
    let (parts, body) = req.into_parts();
    let bytes = match tokio::time::timeout(BODY_TIME, Limited::new(body, JSON_LIMIT).collect()).await {
        Ok(Ok(collected)) => collected.to_bytes(),
        _ => return Err(error(StatusCode::PAYLOAD_TOO_LARGE, "That upload is too large.")),
    };
    let media = parts.headers.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("");
    let is_json = media.split(';').next().unwrap_or("").trim().eq_ignore_ascii_case("application/json");
    let has_body = parts.headers.contains_key(header::TRANSFER_ENCODING) || parts.headers.get(header::CONTENT_LENGTH).and_then(|v| v.to_str().ok()).is_some_and(|v| v.trim().parse::<u64>().is_ok());
    if !is_json || !has_body {
        return Ok((parts, bytes, Json::Absent));
    }
    let utf8 = media.split(';').skip(1).all(|p| p.split_once('=').is_none_or(|(k, v)| !k.trim().eq_ignore_ascii_case("charset") || v.trim().trim_matches('"').eq_ignore_ascii_case("utf-8")));
    let plain = parts.headers.get(header::CONTENT_ENCODING).and_then(|v| v.to_str().ok()).is_none_or(|e| e.trim().eq_ignore_ascii_case("identity"));
    if !utf8 || !plain {
        return Ok((parts, bytes, Json::Unreadable));
    }
    if bytes.is_empty() {
        return Ok((parts, bytes, Json::Value(json!({}))));
    }
    let strict = bytes.iter().find(|b| !matches!(b, b' ' | b'\t' | b'\n' | b'\r')).is_some_and(|b| *b == b'{' || *b == b'[');
    let json = match serde_json::from_slice::<Value>(&bytes) {
        Ok(value) if strict => Json::Value(value),
        _ => Json::Unreadable,
    };
    Ok((parts, bytes, json))
}

/// Object.keys: an object's keys in JavaScript's order (array indexes first, ascending, then the
/// rest as written); None for anything but an object.
fn js_keys(value: &Value) -> Option<Vec<String>> {
    let object = value.as_object()?;
    let index = |k: &str| k.parse::<u32>().ok().filter(|n| *n != u32::MAX && n.to_string() == k);
    let mut indexes: Vec<(u32, String)> = object.keys().filter_map(|k| index(k).map(|n| (n, k.clone()))).collect();
    indexes.sort();
    let mut keys: Vec<String> = indexes.into_iter().map(|(_, k)| k).collect();
    keys.extend(object.keys().filter(|k| index(k).is_none()).cloned());
    Some(keys)
}

/// extraKeys: the body's keys outside `allowed`; None when the body is not a JSON object.
fn extra_keys(body: &Value, allowed: &[&str]) -> Option<Vec<String>> {
    Some(js_keys(body)?.into_iter().filter(|k| !allowed.contains(&k.as_str())).collect())
}

fn first_five(keys: &[String]) -> String {
    keys.iter().take(5).cloned().collect::<Vec<_>>().join(", ")
}

/// Worded for the Mac that shows it, not the one that sends it (remoteServer.ts notAllowed).
fn not_allowed(extra: &[String]) -> String {
    format!("Not accepted from a paired machine: {}.", first_five(extra))
}

/// A query key as Express 5's simple parser gives it: absent, one string, or several (an array).
#[derive(Debug, PartialEq)]
enum Query {
    Absent,
    One(String),
    Many,
}

fn query_value(query: Option<&str>, key: &str) -> Query {
    // Node's querystring: at most 1000 pairs, empty ones counted; '+' is a space, %XX decoded.
    let capped = query.unwrap_or("").split('&').take(1000).collect::<Vec<_>>().join("&");
    let mut found = Query::Absent;
    for (k, v) in url::form_urlencoded::parse(capped.as_bytes()) {
        if k != key {
            continue;
        }
        found = match found {
            Query::Absent => Query::One(v.into_owned()),
            _ => Query::Many,
        };
    }
    found
}

/// encodeURIComponent.
fn encode(text: &str) -> String {
    let mut out = String::new();
    for b in text.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

// ---- answers -----------------------------------------------------------------------------------------

fn json_bytes(value: &Value) -> (Option<HeaderValue>, Bytes) {
    (Some(HeaderValue::from_static("application/json")), Bytes::from(jsjson::to_string(value)))
}

fn bytes_body(bytes: Bytes) -> Body {
    Full::new(bytes).map_err(|never| match never {}).boxed_unsync()
}

fn json_answer(status: StatusCode, value: &Value) -> Response<Body> {
    full(status, "application/json; charset=utf-8", jsjson::to_string(value))
}

fn error(status: StatusCode, message: &str) -> Response<Body> {
    json_answer(status, &json!({ "error": message }))
}

/// A refusal of the listener's own: `{ error, code }`.
fn refusal(status: StatusCode, code: &str, message: &str) -> Response<Body> {
    json_answer(status, &json!({ "error": message, "code": code }))
}

fn not_found() -> Response<Body> {
    error(StatusCode::NOT_FOUND, "Not found.")
}

fn with_status(mut response: Response<Body>, status: StatusCode) -> Response<Body> {
    *response.status_mut() = status;
    response
}

fn now_ms() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0)
}

// ---- sockets (ACH-427) -------------------------------------------------------------------------------

/// remoteServer.ts SUPER_LOCAL_EVENTS: the SuperAgent's memory, dreams and soul never reach a device.
const SUPER_LOCAL_EVENTS: [&str; 3] = ["memory", "dream", "soulProposal"];
/// How often a device's sockets are pinged (remoteServer.ts: every 30 s).
pub const PING: Duration = Duration::from_secs(30);

/// What a device's feed sees of an event (remoteServer.ts: `hub.add(ws, …remoteEvent(event, device))`):
/// the device's own agents' mail only, and never the SuperAgent's memory, dreams or soul. That part
/// fails closed: an agent counts as the SuperAgent unless it is known not to be, from the greeting
/// (`not_super`) and then each `agent`, `agentRemoved` and `snapshot` event the view sees.
pub fn device_view(device: String, not_super: HashSet<String>) -> RemoteView {
    let known = Mutex::new(not_super);
    Box::new(move |event: &ServerEvent| {
        let value = event.value();
        let kind = value["type"].as_str().unwrap_or("");
        {
            let mut known = known.lock().unwrap();
            match kind {
                "agent" => {
                    if let Some(id) = value["agent"]["id"].as_str() {
                        if value["agent"]["role"] == "super" {
                            known.remove(id);
                        } else {
                            known.insert(id.to_string());
                        }
                    }
                }
                "agentRemoved" => {
                    if let Some(id) = value["id"].as_str() {
                        known.remove(id);
                    }
                }
                "snapshot" => {
                    if let Some(agents) = value["data"]["agents"].as_array() {
                        *known = agents.iter().filter(|a| a["role"] != "super").filter_map(|a| a["id"].as_str().map(String::from)).collect();
                    }
                }
                _ => {}
            }
            if SUPER_LOCAL_EVENTS.contains(&kind) && value.get("agentId").is_some_and(|agent| !agent.as_str().is_some_and(|id| known.contains(id))) {
                return None;
            }
        }
        remote_routes::remote_event(value, Some(&device))
    })
}

/// The answer to a device's socket handshake, as `ws` answers it (handleUpgrade): an Upgrade to
/// websocket, version 13 (or 8) and a 16-byte key; then 101 with the accept value, podcode.v1 echoed
/// only when the device offered it (remoteServer.ts `pick`), and no extension. Err: a 400.
pub fn handshake(headers: &HeaderMap) -> Result<Response<Body>, StatusCode> {
    let text = |name: header::HeaderName| headers.get(name).and_then(|v| v.to_str().ok()).map(str::trim);
    let upgrade = text(header::UPGRADE).is_some_and(|u| u.eq_ignore_ascii_case("websocket"));
    let version = matches!(text(header::SEC_WEBSOCKET_VERSION), Some("13" | "8"));
    let key = text(header::SEC_WEBSOCKET_KEY).filter(|k| k.len() == 24 && k.ends_with("==") && k[..22].bytes().all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/'));
    let (true, true, Some(key)) = (upgrade, version, key) else { return Err(StatusCode::BAD_REQUEST) };
    let offered = headers.get_all(header::SEC_WEBSOCKET_PROTOCOL).iter().filter_map(|v| v.to_str().ok()).flat_map(|v| v.split(',')).any(|p| p.trim() == podcode_core::remote_edge::REMOTE_PROTOCOL);
    let mut answer = Response::builder()
        .status(StatusCode::SWITCHING_PROTOCOLS)
        .header(header::UPGRADE, "websocket")
        .header(header::CONNECTION, "Upgrade")
        .header(header::SEC_WEBSOCKET_ACCEPT, derive_accept_key(key.as_bytes()));
    if offered {
        answer = answer.header(header::SEC_WEBSOCKET_PROTOCOL, podcode_core::remote_edge::REMOTE_PROTOCOL);
    }
    answer.body(bytes_body(Bytes::new())).map_err(|_| StatusCode::BAD_REQUEST)
}

/// Serves a device's feed from the core hub once joined: frames down, a ping every [`PING`], nothing
/// up read but a close; it ends when the device is revoked or the listener closes (`cancel`).
pub async fn serve_feed(hub: Arc<CoreHub>, io: TokioIo<hyper::upgrade::Upgraded>, id: String, mut rx: mpsc::UnboundedReceiver<String>, cancel: Arc<Notify>) {
    let ws = WebSocketStream::from_raw_socket(io, Role::Server, None).await;
    let (mut sink, mut stream) = ws.split();
    let mut ping = tokio::time::interval(PING);
    ping.tick().await;
    loop {
        tokio::select! {
            frame = rx.recv() => match frame {
                Some(text) => if sink.send(Message::text(text)).await.is_err() { break },
                None => break,
            },
            message = stream.next() => match message {
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                Some(Ok(_)) => {}
            },
            _ = ping.tick() => if sink.send(Message::Ping(Bytes::new())).await.is_err() { break },
            _ = cancel.notified() => break,
        }
    }
    hub.leave(&id);
    let _ = sink.close().await;
}

#[cfg(test)]
#[path = "remote_device_tests.rs"]
mod tests;
