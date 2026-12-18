//! ACH-345: live R11f controllers. The runtime's Store is the only state.json writer.
//! Sibling services supply current approval/profile/SuperAgent views through named callbacks.
use super::{models::{BinaryStamp, ModelIo}, router::{CoreRequest, CoreRouter, Handler}, runtime::{Runtime, Service}};
use crate::{proxy::{full, Body}, state::store::Store};
use http_body_util::{BodyExt, Limited};
use hyper::{body::Incoming, Method, Request, Response, StatusCode};
use podcode_core::core_routes::{self, events::{Audience, ServerEvent}, models::{Catalogs, ContextWindows}, routes::{Argument, Call, Host, HostResult}, snapshot::SnapshotParts, ApiError};
use serde_json::{json, Value};
use std::{collections::HashMap, path::{Path, PathBuf}, sync::{Arc, OnceLock, RwLock, Weak}, time::Duration};

pub type SnapshotPart = Arc<dyn Fn() -> Value + Send + Sync>;
pub type DrainSuper = Arc<dyn Fn(String) + Send + Sync>;
/// manager.ts flushSuper for the snapshot: sends what changed to the windows already open, and
/// returns the view with its version, which the next superPatch builds on (ACH-257).
pub type SuperView = Arc<dyn Fn(Arc<Runtime>) -> std::pin::Pin<Box<dyn std::future::Future<Output = Value> + Send>> + Send + Sync>;
struct DetectedEngines {
    info: Value,
    orca: Option<BinaryStamp>,
}

/// Presentation state has no second copy of agents, projects, messages, or settings.
pub struct Presentation {
    io: ModelIo,
    engines: tokio::sync::OnceCell<RwLock<DetectedEngines>>,
    catalogs: RwLock<Catalogs>,
    windows: RwLock<ContextWindows>,
    parts: RwLock<HashMap<String, SnapshotPart>>,
    drain: RwLock<Option<DrainSuper>>,
    refresh: tokio::sync::Mutex<()>,
    super_view: RwLock<Option<SuperView>>,
    /// The one notes and decisions writer (ACH-309): RefsService hands it over at start.
    refs: OnceLock<podcode_core::refs::writer::RefsWriter>,
    /// The Mailbox and Channels (ACH-342): the comms service hands them over at start, for a family
    /// that sets their hooks (the machines family's paired-mail bridge, ACH-375).
    comms: OnceLock<(Arc<super::comms::Comms>, Arc<super::issues::IssuesService>)>,
}
impl Default for Presentation {
    #[cfg(not(test))]
    fn default() -> Self { Self::new(ModelIo::ambient()) }
    #[cfg(test)]
    fn default() -> Self { Self::new(ModelIo::inert()) }
}
impl Presentation {
    pub fn new(io: ModelIo) -> Self { Self { io, engines:tokio::sync::OnceCell::new(), catalogs:RwLock::new(Catalogs::default()), windows:RwLock::new(ContextWindows::default()), parts:RwLock::new(HashMap::new()), drain:RwLock::new(None), refresh:tokio::sync::Mutex::new(()), super_view:RwLock::new(None), refs:OnceLock::new(), comms:OnceLock::new() } }
    /// The context windows OrcaCode's model listing gave (the turn spec's `orcacode.windows`).
    pub fn orcacode_windows(&self) -> Value { Value::Object(self.windows.read().unwrap().entries()) }
    async fn detected(&self) -> &RwLock<DetectedEngines> {
        self.engines.get_or_init(|| async {
            let (info, orca) = self.io.engines().await;
            RwLock::new(DetectedEngines { info, orca })
        }).await
    }
    pub async fn engines(&self) -> Value { self.detected().await.read().unwrap().info.clone() }

    /// Called under the model refresh mutex. Recheck only the binary we selected at boot.
    /// Never hold the snapshot lock while waiting for a CLI to answer.
    async fn refresh_orcacode(&self) {
        let detected = self.detected().await;
        if self.io.inert { return; }
        let Some(bin) = detected.read().unwrap().info["orcacode"]["path"].as_str().map(PathBuf::from) else { return };
        let stamp = BinaryStamp::read(&bin);
        if detected.read().unwrap().orca == stamp { return; }
        let info = if stamp.is_some() {
            self.io.probe_engine("orcacode", &bin).await
        } else {
            json!({"available":false, "path":bin, "version":null, "addDir":false})
        };
        let mut cache = detected.write().unwrap();
        cache.info["orcacode"] = info;
        cache.orca = stamp;
    }
    /// A service can already have read the inert engine list during boot.
    /// Replace it even if the initial read finished before the test installed its fixtures.
    #[cfg(test)]
    pub async fn set_engines_for_test(&self, engines: Value) {
        *self.detected().await.write().unwrap() = DetectedEngines { info: engines, orca: None };
    }
    pub fn set_part(&self, name: &str, get: SnapshotPart) -> Result<(), String> {
        if !["approvals","profile","terminals","build","machines"].contains(&name) { return Err(format!("Not a snapshot extension: {name}")); }
        self.parts.write().unwrap().insert(name.into(),get); Ok(())
    }
    /// The user's home (os.homedir()).
    pub fn home(&self) -> PathBuf { self.io.home.clone() }
    /// The model catalogs as the snapshot shows them.
    pub fn models(&self) -> Value { self.catalogs.read().unwrap().models.clone() }
    pub fn set_refs_writer(&self, writer: podcode_core::refs::writer::RefsWriter) { let _ = self.refs.set(writer); }
    pub fn refs_writer(&self) -> Option<podcode_core::refs::writer::RefsWriter> { self.refs.get().cloned() }
    pub fn set_comms(&self, comms: Arc<super::comms::Comms>, issues: Arc<super::issues::IssuesService>) { let _ = self.comms.set((comms, issues)); }
    /// The Mailbox and Channels, and the issues service mail records reports on.
    pub fn comms(&self) -> Option<(Arc<super::comms::Comms>, Arc<super::issues::IssuesService>)> { self.comms.get().cloned() }
    fn part(&self, name: &str, fallback: impl FnOnce()->Value) -> Value {
        let get = self.parts.read().unwrap().get(name).cloned();
        get.map(|get|get()).unwrap_or_else(fallback)
    }
}
#[derive(Default)]
pub struct RoutesService { core: Arc<OnceLock<Weak<Runtime>>> }
impl Service for RoutesService {
    fn name(&self) -> &'static str { "core routes" }
    fn routes(&self, router: &mut CoreRouter) -> Result<(),String> {
        for (method,path) in [(Method::GET,"/api/state"),(Method::GET,"/api/archive/agents"),(Method::PATCH,"/api/settings"),(Method::POST,"/api/models/refresh"),(Method::GET,"/api/agents/:id/commands"),(Method::POST,"/api/projects"),(Method::PATCH,"/api/projects/:id"),(Method::DELETE,"/api/projects/:id"),(Method::POST,"/api/agents"),(Method::PATCH,"/api/agents/:id"),(Method::DELETE,"/api/agents/:id"),(Method::GET,"/api/agents/:id/entries"),(Method::POST,"/api/agents/:id/seen"),(Method::PATCH,"/api/projects/:id/lead")] {
            let cell = self.core.clone();
            let handler: Handler = Arc::new(move |request| {
                let core = cell.get().and_then(Weak::upgrade);
                Box::pin(async move { match core { Some(core)=>dispatch(core,request).await, None=>super::router::not_ported() } })
            });
            router.register(method,path,handler)?;
        }
        Ok(())
    }
    fn start(&self, core: Arc<Runtime>) {
        let _ = self.core.set(Arc::downgrade(&core));
        // The model lists, once the engines are found; a boot outside a runtime (a plain test) runs none.
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(async move { core.refresh_models().await; });
        }
    }
}
impl Runtime {
    /// Extensions must not lock Store: snapshots already hold it. Register the owning service's
    /// current view, not a second Store or a boot-time copy. Registration is additive by name.
    pub fn set_snapshot_part(&self, name: &str, get: SnapshotPart) -> Result<(),String> { self.presentation.set_part(name,get) }
    pub fn set_settings_drain(&self, drain: DrainSuper) { *self.presentation.drain.write().unwrap()=Some(drain); }
    /// The SuperAgent's view in the snapshot: the issues slice (ACH-343) installs it at start.
    pub fn set_super_view(&self, view: SuperView) { *self.presentation.super_view.write().unwrap()=Some(view); }
    /// flushSuper, then the view with its version; the empty view while no slice supplies one.
    async fn super_view(self: &Arc<Self>) -> Value {
        let view = self.presentation.super_view.read().unwrap().clone();
        match view {
            Some(view) => view(self.clone()).await,
            None => json!({"agentId":null,"asks":[],"log":[],"issues":[],"routines":[]}),
        }
    }
    /// GET /api/state: view.snapshot() (server/app.ts), paired machines merged by R12.
    pub async fn snapshot(self: &Arc<Self>) -> Value {
        self.presentation.detected().await;
        let super_view = self.super_view().await;
        let mut store = self.store.lock().await;
        self.snapshot_locked(&mut store, super_view)
    }
    fn snapshot_locked(&self, store: &mut Store, super_view: Value) -> Value {
        refresh_projects(store);
        let p = &self.presentation;
        let mut snapshot = core_routes::snapshot::assemble(SnapshotParts {
            agents:store.agents().cloned().collect(), projects:store.projects().cloned().collect(),
            approvals:p.part("approvals",||json!([])).as_array().cloned().unwrap_or_default(),
            messages:store.messages().to_vec(), conversations:store.conversations().to_vec(), channels:store.channels().cloned().collect(),
            settings:json!(store.settings()), engines:p.engines.get().map(|e| e.read().unwrap().info.clone()).unwrap_or_else(||json!({})), models:p.catalogs.read().unwrap().models.clone(),
            home:p.io.home.to_string_lossy().into(), platform:platform().into(),
            profile:p.part("profile",||read_profile(&self.data_dir)),
            super_view,
        });
        // Machines.snapshot adds the paired machines' list last; R12 (ACH-277) supplies it.
        if let Some(map) = snapshot.as_object_mut() { map.insert("machines".into(), p.part("machines",||json!([]))); }
        snapshot
    }
    /// A window's first frames, as server/app.ts sends them on connect: the SuperAgent's view
    /// flushed to the windows already open, then snapshot, terminals and build. The client joins
    /// while the Store is held, so an event committed under it is never lost between the snapshot
    /// and the stream (one sent after the snapshot may come twice, which applies cleanly).
    pub async fn join_events(self: &Arc<Self>, dist: Option<PathBuf>) -> (String, tokio::sync::mpsc::UnboundedReceiver<String>) {
        self.presentation.detected().await;
        let super_view = self.super_view().await;
        let mut store = self.store.lock().await;
        let snapshot = self.snapshot_locked(&mut store, super_view);
        let events = [
            json!({"type":"snapshot","data":snapshot}),
            json!({"type":"terminals","terminals":self.presentation.part("terminals",||json!([]))}),
            json!({"type":"build","id":self.presentation.part("build",||build_id(dist.as_deref()))}),
        ].into_iter().filter_map(|e| ServerEvent::parse(e).ok()).collect();
        // A window of this Mac's: the paired machines' part too (ACH-389), in memory, no request.
        let events = self.hub.greet_local(events);
        self.hub.join_with_events(None,events)
    }
    /// A paired device's first frames (remoteServer.ts greet, ACH-427): its snapshot (the same one
    /// GET /api/state answers, as the device sees it), this Mac's terminals and the agents' browser
    /// tabs, never a paired machine's part (no greet_local). The view is made under the Store lock
    /// from the agents that are not the SuperAgent then, and the client joins there, so no event
    /// committed in between is lost.
    pub async fn join_device(self: &Arc<Self>, device: &str, browser_tabs: Value, view: impl FnOnce(std::collections::HashSet<String>) -> podcode_core::core_routes::events::RemoteView) -> (String, tokio::sync::mpsc::UnboundedReceiver<String>) {
        self.presentation.detected().await;
        let super_view = self.super_view().await;
        let mut store = self.store.lock().await;
        let snapshot = self.snapshot_locked(&mut store, super_view);
        let not_super = store.agents().filter(|a| a["role"] != "super").filter_map(|a| a["id"].as_str().map(String::from)).collect();
        let events = [
            json!({"type":"snapshot","data":podcode_core::remote_routes::remote_snapshot(&snapshot, Some(device))}),
            json!({"type":"terminals","terminals":self.presentation.part("terminals",||json!([]))}),
            json!({"type":"browserTabs","tabs":browser_tabs}),
        ].into_iter().filter_map(|e| ServerEvent::parse(e).ok()).collect();
        self.hub.join_with_events(Some(view(not_super)), events)
    }
    pub async fn update_settings(&self, patch: Value) -> Result<Value,ApiError> {
        let mut store = self.store.lock().await;
        let super_id = store.agents().find(|a|a["role"]=="super").and_then(|a|a["id"].as_str()).map(String::from);
        let change = core_routes::settings::update(&json!(store.settings()),&patch,super_id)?;
        let old = store.settings().clone();
        store.replace_settings(change.settings.as_object().unwrap().clone());
        if let Err(e) = store.flush() { store.replace_settings(old); return Err(ApiError { status:500, error:format!("Could not save settings: {e}") }); }
        self.hub.broadcast(&ServerEvent::parse(change.event).unwrap(),None,Audience::All);
        if let Some(id) = change.drain_super {
            if let Some(drain)=self.presentation.drain.read().unwrap().clone() { tokio::spawn(async move { tokio::task::yield_now().await; drain(id); }); }
        }
        Ok(change.settings)
    }
    pub async fn refresh_models(&self) -> Value {
        let p = &self.presentation;
        let _refresh = p.refresh.lock().await;
        p.refresh_orcacode().await;
        let engines = &p.engines().await;
        let names=p.catalogs.read().unwrap().pending(engines);
        let jobs=names.into_iter().map(|name|async move {
            let result=core_routes::models::discover(&p.io,name,engines[name]["path"].as_str(),&p.io.home,&p.io.env).await;
            let mut catalogs=p.catalogs.write().unwrap();
            let result=result.map(|found| { p.windows.write().unwrap().apply(&found.windows); found.catalog });
            if let Some(event)=catalogs.complete(name,result) { self.hub.broadcast(&ServerEvent::parse(event).unwrap(),None,Audience::All); }
        });
        futures_util::future::join_all(jobs).await;
        p.catalogs.read().unwrap().models.clone()
    }
}
/// manager.ts refreshProjects: whether each project's folder is there, and inside a git repository.
fn refresh_projects(store: &mut Store) {
    let ids: Vec<String> = store.projects().filter_map(|p| p["id"].as_str().map(String::from)).collect();
    for id in ids {
        let Some(project) = store.project_mut(&id) else { continue };
        let path = project["path"].as_str().map(PathBuf::from).unwrap_or_default();
        let exists = path.is_dir();
        project["exists"] = json!(exists);
        project["isGit"] = json!(exists && inside_git_repo(&path));
    }
}
/// projects.ts isInsideGitRepo: a .git in the folder or any folder above it.
fn inside_git_repo(dir: &Path) -> bool {
    let start = std::path::absolute(dir).unwrap_or_else(|_| dir.to_path_buf());
    start.ancestors().any(|d| d.join(".git").exists())
}
fn platform() -> &'static str { if cfg!(target_os="macos") { "darwin" } else if cfg!(windows) { "win32" } else { std::env::consts::OS } }
// ProfileStore's view is read-through, with no second cached writer. ACH-347 installs its live view.
fn read_profile(dir: &Path) -> Value {
    struct ReadOnly;
    impl podcode_core::dreams::Runtime for ReadOnly { fn now(&self)->i64 { panic!("read only") } fn uuid(&self)->String { panic!("read only") } }
    podcode_core::dreams::profile::ProfileStore::new(dir.into(),Arc::new(ReadOnly)).view()
}
fn build_id(dist: Option<&Path>) -> Value {
    let Some(stamp)=dist.and_then(|p|std::fs::read(p.join("build.json")).ok()).and_then(|b|serde_json::from_slice::<Value>(&b).ok()) else { return Value::Null; };
    match stamp["date"].as_str().filter(|s|!s.is_empty()) { Some(d)=>json!(format!("{}+{}@{d}",stamp["version"].as_str().unwrap_or(""),stamp["commit"].as_str().unwrap_or(""))), None=>Value::Null }
}
// serde_json::to_string writes what Display does, into a buffer instead of through fmt (ACH-499).
/// A JSON answer. Store records may hold the undefined marker (js::UNDEFINED): it is left out here,
/// as res.json's JSON.stringify left it out (ACH-550).
pub fn json(status: StatusCode, value: Value) -> Response<Body> { full(status,"application/json; charset=utf-8",podcode_core::js::answer_json(&value)) }
pub fn error(error: ApiError) -> Response<Body> { json(StatusCode::from_u16(error.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),json!({"error":error.error})) }
pub async fn agent(core: &Runtime, id: &str) -> Result<Value,ApiError> {
    core.store.lock().await.agent(id).cloned().ok_or_else(||ApiError {status:404,error:"No agent with that id.".into()})
}
pub async fn read_json(req: Request<Incoming>) -> Result<Option<Value>,Response<Body>> {
    read_json_limited(req, 5*1024*1024).await
}
/// A route with a smaller Express body limit (ACH-456: the local updater uses 2 MB).
pub(crate) async fn read_json_limited(req: Request<Incoming>, limit: usize) -> Result<Option<Value>,Response<Body>> {
    if !req.headers().get(hyper::header::CONTENT_TYPE).and_then(|h|h.to_str().ok()).is_some_and(|s|s.split(';').next().is_some_and(|s|s.trim().eq_ignore_ascii_case("application/json"))) { return Ok(None); }
    let bytes=tokio::time::timeout(Duration::from_secs(5),Limited::new(req.into_body(),limit).collect()).await
        .map_err(|_|json(StatusCode::REQUEST_TIMEOUT,json!({"error":"Request body timed out."})))?
        .map_err(|_|json(StatusCode::PAYLOAD_TOO_LARGE,json!({"error":"request entity too large"})))?.to_bytes();
    if bytes.is_empty() { return Ok(Some(json!({}))); }
    let value:Value=serde_json::from_slice(&bytes).map_err(|_|json(StatusCode::BAD_REQUEST,json!({"error":"Invalid JSON."})))?;
    if !value.is_object() && !value.is_array() { return Err(json(StatusCode::BAD_REQUEST,json!({"error":"Invalid JSON."}))); }
    Ok(Some(value))
}
async fn dispatch(core: Arc<Runtime>, request: CoreRequest) -> Response<Body> {
    let method=request.req.method().to_string(); let path=request.req.uri().path().to_string();
    // The router takes one trailing slash, as Express does; so do these two (ACH-596: else a 503).
    let bare=path.strip_suffix('/').unwrap_or(&path).to_string();
    // What the transcripts family hands back (it proves only what it can from state.json): the
    // core holds the Store, so it says what TypeScript would (ACH-345).
    if request.req.method()==Method::GET && bare.ends_with("/entries") {
        let id=request.params.get("id").cloned().unwrap_or_default();
        let from=request.req.uri().query().unwrap_or("").split('&').find_map(|kv| kv.strip_prefix("from=")).map(percent_decode).filter(|v| !v.is_empty());
        return entries(&core,&id,from).await;
    }
    // PATCH /api/projects/:id/lead is not in the controllers' table: the user's pick (ACH-138).
    if request.req.method()==Method::PATCH && bare.ends_with("/lead") {
        let id=request.params.get("id").cloned().unwrap_or_default();
        let body=match read_json(request.req).await { Ok(body)=>body.unwrap_or_else(|| json!({})), Err(response)=>return response };
        return match super::lifecycle::set_project_lead(&core,&id,body.get("leadId")).await {
            Ok(project)=>json(StatusCode::OK,project), Err(e)=>error(e),
        };
    }
    // DELETE /api/projects/:id and /api/agents/:id are not in the controllers' table: 204.
    if request.req.method()==Method::DELETE && (path.starts_with("/api/projects/") || path.starts_with("/api/agents/")) {
        let id=request.params.get("id").cloned().unwrap_or_default();
        let cleanup=request.req.uri().query().unwrap_or("").split('&').find_map(|kv| kv.strip_prefix("worktree=")).map(String::from).unwrap_or_default();
        let removed = if path.starts_with("/api/agents/") {
            super::lifecycle::remove_agent(&core,&id,if cleanup.is_empty() { "keep" } else { cleanup.as_str() }).await
        } else {
            super::lifecycle::remove_project(&core,&id).await
        };
        return match removed {
            // res.status(204).end(): no body, no content type.
            Ok(())=>Response::builder().status(StatusCode::NO_CONTENT).body(http_body_util::Empty::new().map_err(|never| match never {}).boxed_unsync()).unwrap_or_else(|_| super::router::not_ported()),
            Err(e)=>error(e),
        };
    }
    // A paired device's request (remoteServer.ts DEVICE_HEADER): a new agent's first task goes out as its (ACH-530).
    let origin=if request.req.headers().contains_key(podcode_core::remote_forward::DEVICE_HEADER) { "device" } else { "local" };
    let body=match read_json(request.req).await { Ok(body)=>body,Err(response)=>return response };
    let input=core_routes::routes::Request {method,path,body,..Default::default()};
    let plan=match core_routes::routes::route(&input) { Ok(Some(plan))=>plan,Ok(None)=>return super::router::not_ported(),Err(e)=>return error(e) };
    match core_routes::routes::execute(&mut RouteHost(core,origin),plan).await {
        Ok(result)=>json(StatusCode::from_u16(result.status).unwrap(),result.body), Err(e)=>error(e),
    }
}
/// manager.ts entries and entriesFrom: 404 for an agent that is not there, else its transcript
/// read now (none yet reads as no entries).
async fn entries(core: &Arc<Runtime>, id: &str, from: Option<String>) -> Response<Body> {
    if core.store.lock().await.agent(id).is_none() {
        return error(ApiError { status: 404, error: "No agent with that id.".into() });
    }
    let path = core.data_dir.join("transcripts").join(format!("{id}.jsonl"));
    let body = tokio::task::spawn_blocking(move || {
        let mut transcript = crate::transcripts::Transcript::new();
        let _ = transcript.sync(&path);
        let mut out = Vec::new();
        transcript.write_entries(from.as_deref(), &mut out);
        out
    }).await.unwrap_or_default();
    full(StatusCode::OK, "application/json; charset=utf-8", String::from_utf8_lossy(&body).into_owned())
}

/// A query value as Express's parser decodes it: %XX, and + as a space.
pub(crate) fn percent_decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => { out.push(b' '); i += 1; }
            b'%' if text.get(i + 1..i + 3).is_some_and(|hex| u8::from_str_radix(hex, 16).is_ok()) => {
                out.push(u8::from_str_radix(&text[i + 1..i + 3], 16).unwrap_or(b'%'));
                i += 3;
            }
            b => { out.push(b); i += 1; }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

struct RouteHost(Arc<Runtime>, &'static str);
impl Host for RouteHost {
    fn call(&mut self, call: Call) -> HostResult<'_> { Box::pin(async move {
        let arg=|i:usize|match call.args.get(i) { Some(Argument::Value(value))=>value.clone(),_=>Value::Null };
        match (call.service.as_str(),call.operation.as_str()) {
            ("view","snapshot")=>Ok(self.0.snapshot().await),
            ("manager","archivedAgents") => {
                // Only metadata, never live agent state. Remote devices are filtered by remote_device.
                let root = super::lifecycle::homes(&self.0).archive_root();
                tokio::task::spawn_blocking(move || Value::Array(podcode_core::dreams::archive::list(&root)))
                    .await.map_err(|e| ApiError { status: 500, error: e.to_string() })
            }
            ("manager","updateSettings")=>self.0.update_settings(arg(0)).await,
            ("manager","refreshModels")=>Ok(self.0.refresh_models().await),
            ("manager","seen")=>super::lifecycle::seen(&self.0,arg(0).as_str().unwrap_or("")).await,
            ("manager","update")=>super::lifecycle::update_agent(&self.0,arg(0).as_str().unwrap_or(""),&arg(1)).await,
            ("manager","create")=>super::lifecycle::create_agent_from(&self.0,&arg(0),self.1).await,
            ("manager","addProject")=>super::lifecycle::add_project(&self.0,&arg(0)).await,
            ("manager","renameProject")=>super::lifecycle::rename_project(&self.0,arg(0).as_str().unwrap_or(""),&arg(1)).await,
            ("manager","commands")=>{
                let a=agent(&self.0,arg(0).as_str().unwrap_or("")).await?;
                let root = if let Some(cwd)=a["worktree"]["cwd"].as_str() { PathBuf::from(cwd) }
                else {
                    let project_id=a["projectIds"].as_array().and_then(|ids|ids.first()).and_then(Value::as_str);
                    if let Some(id)=project_id {
                        self.0.store.lock().await.project(id).and_then(|p|p["path"].as_str()).map(PathBuf::from).ok_or(ApiError{status:404,error:"No project with that id.".into()})?
                    } else { self.0.data_dir.join("agents").join(a["id"].as_str().unwrap()).join("workspace") }
                };
                if !root.is_dir() { return Err(ApiError{status:409,error:format!("The workspace folder is missing: {}.",root.display())}); }
                let mut commands=serde_json::to_value(core_routes::skills::discover(a["engine"].as_str().unwrap_or("claude"),&root,&self.0.presentation.io.home)).unwrap();
                if let Some(rows)=commands.as_array_mut() { for row in rows { row.as_object_mut().unwrap().remove("path"); } }
                // manager.ts commands: the running session's own list, each matched to what was found
                // on disk (ACH-416); without a session, what was found.
                let live = match self.0.turns() { Some(turns) => turns.commands(a["id"].as_str().unwrap_or("")).await, None => None };
                let Some(live) = live.filter(|l| !l.is_empty()) else { return Ok(commands) };
                let found: Vec<Value> = commands.as_array().cloned().unwrap_or_default();
                let engine = a["engine"].as_str().unwrap_or("claude").to_string();
                Ok(Value::Array(live.into_iter().map(|c| {
                    let name = c["name"].as_str().unwrap_or("").to_string();
                    match found.iter().find(|f| f["name"].as_str() == Some(name.as_str())) {
                        Some(known) => {
                            let mut out = known.clone();
                            if let Some(d) = c["description"].as_str().filter(|d| !d.is_empty()) { out["description"] = json!(d); }
                            if let Some(h) = c.get("argumentHint") { out["argumentHint"] = h.clone(); }
                            out
                        }
                        None => {
                            let plugin = name.find(':').map(|i| name[..i].to_string());
                            let mut out = c.clone();
                            out["scope"] = json!(if plugin.is_some() { "plugin" } else { "user" });
                            out["source"] = json!(plugin.unwrap_or(engine.clone()));
                            out
                        }
                    }
                }).collect()))
            },
            _=>Err(ApiError{status:503,error:"core route not ported".into()}),
        }
    }) }
}
#[cfg(test)]
#[path="routes_tests.rs"]
mod tests;
