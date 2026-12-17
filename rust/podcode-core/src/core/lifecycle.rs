//! R11-6 (ACH-345): the project and agent lifecycle as core writes, ports of manager.ts
//! addProject, renameProject, removeProject (and createAgent, updateAgent and removeAgent, below).
//! The Store is the one writer of state.json; `project.json` goes through the one refs writer
//! (ACH-309), after the Store is let go (its lock order).
use super::runtime::Runtime;
use podcode_core::core_routes::{events::{Audience, ServerEvent}, ApiError};
use podcode_core::js::{js_string, trim};
use podcode_core::prompts::send::clip;
use podcode_core::refs::is_code;
use podcode_core::refs::writer::{derive_code, RefFiles, ALL_CODE};
use serde_json::{json, Map, Value};
use std::{
    collections::HashSet,
    path::{Component, Path, PathBuf},
    sync::Arc,
};

fn bad(message: impl Into<String>) -> ApiError { ApiError { status: 400, error: message.into() } }
fn err(status: u16, message: impl Into<String>) -> ApiError { ApiError { status, error: message.into() } }

/// A random v4 id, as randomUUID gives.
pub fn new_id() -> String {
    let mut b = [0u8; 16];
    let _ = getrandom::fill(&mut b);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h: String = b.iter().map(|x| format!("{x:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &h[0..8], &h[8..12], &h[12..16], &h[16..20], &h[20..32])
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// `String(value ?? '')`.
fn text(v: Option<&Value>) -> String {
    match v {
        None | Some(Value::Null) => String::new(),
        Some(v) => js_string(v),
    }
}

fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|x| x != 0.0 && !x.is_nan()),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

/// projects.ts normalizeDir: `~` expanded, then path.resolve: absolute, `.` and `..` resolved
/// lexically, no trailing slash.
pub fn normalize_dir(input: &str, home: &Path) -> PathBuf {
    let input = trim(input);
    let expanded = if input == "~" {
        home.to_path_buf()
    } else if let Some(rest) = input.strip_prefix("~/") {
        home.join(rest)
    } else {
        PathBuf::from(input)
    };
    let absolute = if expanded.is_absolute() { expanded } else { std::env::current_dir().unwrap_or_default().join(expanded) };
    let mut out = PathBuf::new();
    for part in absolute.components() {
        match part {
            Component::ParentDir => { out.pop(); }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// projects.ts isInsideGitRepo: a .git in the folder or any folder above it.
pub fn inside_git_repo(dir: &Path) -> bool { dir.ancestors().any(|d| d.join(".git").exists()) }

fn event(value: Value) -> Option<ServerEvent> { ServerEvent::parse(value).ok() }

/// store.save(), written now rather than on the flush loop's next tick; a failed write is logged, as TypeScript's is.
pub fn persist(store: &mut crate::state::store::Store) {
    store.save();
    if let Err(e) = store.flush() {
        eprintln!("[store] could not save state.json: {e}");
    }
}

/// manager.ts emitAgent: saved, and the `agent` event.
fn emit_agent(core: &Runtime, agent: &Value) {
    if let Some(e) = event(json!({ "type": "agent", "agent": agent })) {
        core.hub.broadcast(&e, None, Audience::All);
    }
}

/// manager.ts addProject (POST /api/projects): a folder as a project, with its permanent code.
pub async fn add_project(core: &Arc<Runtime>, input: &Value) -> Result<Value, ApiError> {
    let raw_path = trim(&text(input.get("path"))).to_owned();
    if raw_path.is_empty() {
        return Err(bad("Choose a folder for the project."));
    }
    let dir = normalize_dir(&raw_path, &core.presentation.home());
    let shown = dir.to_string_lossy().into_owned();
    if !dir.is_dir() {
        if dir.exists() {
            return Err(bad(format!("{shown} is a file, not a folder.")));
        }
        if !truthy(input.get("create")) {
            return Err(bad(format!("{shown} does not exist.")));
        }
        std::fs::create_dir_all(&dir).map_err(|e| err(500, e.to_string()))?;
    }
    let refs = core.presentation.refs_writer();
    let project = {
        let mut store = core.store.lock().await;
        if let Some(duplicate) = store.projects().find(|p| p["path"].as_str() == Some(shown.as_str())) {
            return Err(err(409, format!("That folder is already open as \"{}\".", duplicate["name"].as_str().unwrap_or_default())));
        }
        let given = trim(&text(input.get("name"))).to_owned();
        let name = clip(if given.is_empty() { dir.file_name().map(|f| f.to_string_lossy().into_owned()).unwrap_or_default() } else { given }.as_str(), 40);
        let taken: HashSet<String> = store.projects().filter_map(|p| p["code"].as_str().filter(|c| !c.is_empty()).map(String::from)).collect();
        let code = derive_code(&name, &shown, &taken, refs.as_ref().map(|r| r.files())).map_err(|e| err(500, e))?;
        let mut project = Map::new();
        project.insert("id".into(), json!(new_id()));
        project.insert("name".into(), json!(name));
        project.insert("path".into(), json!(shown));
        project.insert("createdAt".into(), json!(now_ms()));
        project.insert("exists".into(), json!(true));
        project.insert("isGit".into(), json!(inside_git_repo(&dir)));
        project.insert("code".into(), json!(code));
        let project = Value::Object(project);
        store.set_project(project.clone());
        persist(&mut store);
        if let Some(e) = event(json!({ "type": "project", "project": project })) {
            core.hub.broadcast(&e, None, Audience::All);
        }
        project
    };
    // recordProjectCode: after the Store is let go (the refs writer's lock order, ACH-309).
    if let Some(refs) = refs {
        if let Err(e) = refs.record_project(project["code"].as_str().unwrap_or_default(), project["name"].as_str().unwrap_or_default(), &shown).await {
            eprintln!("[refs] could not record {}: {e}", project["code"]);
        }
    }
    Ok(project)
}

/// manager.ts renameProject (PATCH /api/projects/:id).
pub async fn rename_project(core: &Arc<Runtime>, id: &str, input: &Value) -> Result<Value, ApiError> {
    let mut store = core.store.lock().await;
    if store.project(id).is_none() {
        return Err(err(404, "No project with that id."));
    }
    let name = clip(trim(&text(input.get("name"))), 40);
    if name.is_empty() {
        return Err(bad("Name cannot be empty."));
    }
    let project = store.project_mut(id).expect("checked above");
    project["name"] = json!(name);
    let project = project.clone();
    persist(&mut store);
    if let Some(e) = event(json!({ "type": "project", "project": project })) {
        core.hub.broadcast(&e, None, Audience::All);
    }
    Ok(project)
}

/// shared/agentProjects.ts startProjectId: an agent's start folder, the first of its projects.
pub fn start_project_id(agent: &Value) -> Option<&str> {
    match agent.get("projectIds") {
        Some(Value::Array(ids)) => ids.first().and_then(Value::as_str),
        Some(Value::Null) => None,
        // An agent from before projectIds: its single projectId.
        _ => agent.get("projectId").and_then(Value::as_str),
    }
}

/// manager.ts removeProject (DELETE /api/projects/:id): agents that start in it must go first; the
/// others lose it from their lists. Its terminals end once the route answers (Runtime::core_route).
pub async fn remove_project(core: &Arc<Runtime>, id: &str) -> Result<(), ApiError> {
    {
        let mut store = core.store.lock().await;
        let Some(project) = store.project(id).cloned() else { return Err(err(404, "No project with that id.")) };
        let staff: Vec<String> = store.agents().filter(|a| start_project_id(a) == Some(id)).filter_map(|a| a["name"].as_str().map(String::from)).collect();
        if !staff.is_empty() {
            let verb = if staff.len() == 1 { "starts" } else { "start" };
            return Err(err(409, format!("{} still {verb} in {}. Remove them, or give them another start folder, first.", staff.join(", "), project["name"].as_str().unwrap_or_default())));
        }
        let members: Vec<String> = store
            .agents()
            .filter(|a| a["projectIds"].as_array().is_some_and(|ids| ids.iter().any(|p| p == id)))
            .filter_map(|a| a["id"].as_str().map(String::from))
            .collect();
        for agent_id in members {
            if let Some(agent) = store.agent_mut(&agent_id) {
                if let Some(ids) = agent["projectIds"].as_array_mut() {
                    ids.retain(|p| p != id);
                }
                let agent = agent.clone();
                persist(&mut store);
                emit_agent(core, &agent);
            }
        }
        store.remove_project(id);
        persist(&mut store);
        if let Some(e) = event(json!({ "type": "projectRemoved", "id": id })) {
            core.hub.broadcast(&e, None, Audience::All);
        }
    }
    Ok(())
}

// ---- agents ------------------------------------------------------------------------------------

use podcode_core::agent_rules::{self as rules, Look};

/// Math.random: [0, 1), from the system's random source.
fn math_random() -> f64 {
    let mut b = [0u8; 8];
    let _ = getrandom::fill(&mut b);
    (u64::from_le_bytes(b) >> 11) as f64 / (1u64 << 53) as f64
}

/// What manager.ts's constructor and init do to the Store that the core does at boot, since
/// TypeScript runs neither under core=rust (ACH-355): looks, project codes and lead reconciliation. Run before
/// anything reads the Store (and before the issues service keys issues by code); state.json is
/// written only when something changed (ACH-380).
pub fn at_boot(store: &mut crate::state::store::Store, data_dir: &Path) {
    let homes = settle_homes(store, data_dir);
    let looks = settle_looks(store);
    let codes = assign_project_codes(store, &RefFiles::new(data_dir.join("projects")));
    let leads = reconcile_leads(None, store, None);
    let agents = settle_agents(store);
    if homes || looks || codes || leads || agents {
        persist(store);
    }
}

/// init's per-agent defaults (manager.ts init, ACH-571): the legacy promptKey goes (it is kept in the
/// home now, .prompt.json), dreaming is on unless it was turned off, and the SuperAgent never edits,
/// whatever a hand-edited state file says. Whether an agent changed.
fn settle_agents(store: &mut crate::state::store::Store) -> bool {
    let ids: Vec<String> = store.agents().filter_map(|a| a.get("id").and_then(Value::as_str).map(str::to_owned)).collect();
    let mut changed = false;
    for id in ids {
        let Some(Value::Object(agent)) = store.agent_mut(&id) else { continue };
        if agent.shift_remove("promptKey").is_some() {
            changed = true;
        }
        if !agent.get("dreaming").is_some_and(Value::is_boolean) {
            agent.insert("dreaming".into(), Value::Bool(true));
            changed = true;
        }
        if agent.get("role").and_then(Value::as_str) == Some("super") && agent.get("autonomy").and_then(Value::as_str) != Some("readonly") {
            agent.insert("autonomy".into(), Value::from("readonly"));
            changed = true;
        }
    }
    changed
}

/// init's homes (ACH-566): each agent's home is `<data dir>/agents/<id>`. One from before homes
/// existed gets it now, soul.md seeded from its instructions; an existing soul.md, hand edits and
/// all, is kept, and is what its instructions read. An agent with no start folder (every project,
/// or none) then works from the workspace in its home (moveToWorkspace). A home that cannot be made
/// is logged and the agent loads as it is. Whether an agent changed.
fn settle_homes(store: &mut crate::state::store::Store, data_dir: &Path) -> bool {
    use podcode_core::dreams::{homes::AgentHomes, Agent};
    let homes = AgentHomes::new(data_dir.join("agents"), Arc::new(SystemClock));
    let ids: Vec<String> = store.agents().filter_map(|a| a.get("id").and_then(Value::as_str).map(String::from)).collect();
    let mut changed = false;
    for id in ids {
        let Some(before) = store.agent(&id).filter(|a| a.is_object()).cloned() else { continue };
        let home = match homes.path(&id) {
            Ok(home) => home,
            Err(e) => {
                eprintln!("[agents] {id:?} has no home: {}", e.message);
                continue;
            }
        };
        let mut agent = before.clone();
        agent["home"] = json!(home.to_string_lossy());
        let mut who = Agent { id: id.clone(), name: text(agent.get("name")), instructions: text(agent.get("instructions")) };
        let mut note = None;
        let prepared = homes.read_soul(&who).and_then(|soul| {
            agent["instructions"] = json!(soul);
            who.instructions = soul;
            if start_project_id(&agent).is_none() { note = move_to_workspace(&homes, &who, &home, &mut agent)?; }
            Ok(())
        });
        if let Err(e) = prepared { eprintln!("[agents] could not prepare {}: {}", home.display(), e.message); }
        if agent != before {
            if let Some(slot) = store.agent_mut(&id) { *slot = agent; }
            changed = true;
        }
        if let Some(entry) = note {
            if let Err(e) = store.append_entry(&super::entries::prepare(&id, entry, super::entries::now())) {
                eprintln!("[transcript] could not write {id}'s entry: {e}");
            }
        }
    }
    changed
}

/// manager.ts moveToWorkspace: an agent with no start folder works from `<home>/workspace`, so its
/// edit tools cannot rewrite soul.md and memory.md. Claude Code keeps a session per working folder,
/// so a session that started anywhere else (sessionCwd; one from before it was recorded started in
/// the home) cannot resume: it is ended, and the note to write is returned. A session that started
/// in the workspace is kept, so a restart ends nothing twice; so is a Codex thread, which resumes
/// from any folder. Files saved in the home before stay there.
fn move_to_workspace(
    homes: &podcode_core::dreams::homes::AgentHomes,
    who: &podcode_core::dreams::Agent,
    home: &Path,
    agent: &mut Value,
) -> podcode_core::dreams::Result<Option<Value>> {
    let workspace = std::fs::canonicalize(homes.workspace(who)?)?;
    if agent.get("engine").and_then(Value::as_str) == Some("codex")
        || !truthy(agent.get("sessionId"))
        || agent.get("sessionCwd").and_then(Value::as_str) == Some(&*workspace.to_string_lossy())
    {
        return Ok(None);
    }
    agent["sessionId"] = Value::Null;
    if let Some(m) = agent.as_object_mut() {
        for key in ["sessionCwd", "context", "threadUsage"] { m.shift_remove(key); }
    }
    let text = format!(
        "{} now works from {}, so soul.md and memory.md are outside its working folder. The next message starts a fresh session; files saved before are still in {}, and it can still edit them there.",
        who.name,
        home.join("workspace").display(),
        home.display(),
    );
    Ok(Some(json!({ "id": new_id(), "kind": "system", "sessionStart": true, "text": text })))
}

/// init's looks: a look stored under a first-set shape name moves to its new name, colour and eyes
/// kept (migrateLooks), then each agent made before avatars gets a free look once (assignLooks).
/// Whether a look changed.
fn settle_looks(store: &mut crate::state::store::Store) -> bool {
    let agents: Vec<Value> = store.agents().cloned().collect();
    let agents: Vec<&Value> = agents.iter().collect();
    // assignLooks reads the agents after migrateLooks moved theirs; a moved look cleans to the same
    // look, so reading them as they were gives the same picks.
    let mut changes = rules::migrate_looks(&agents);
    changes.extend(rules::assign_looks(&agents, &mut math_random));
    let changed = !changes.is_empty();
    for (id, look) in changes {
        if let Some(Value::Object(agent)) = store.agent_mut(&id) {
            agent.insert("avatar".into(), look.to_json());
        }
    }
    changed
}

/// assignProjectCodes: a project keeps its code when it is a valid one, not ALL, and not one a
/// project before it has; each other gets one (deriveCode, with the refs' codes.json and recorded
/// folders). The refs service records each new code's folder when it starts. Whether a code changed.
pub fn assign_project_codes(store: &mut crate::state::store::Store, files: &RefFiles) -> bool {
    let mut taken: HashSet<String> = HashSet::new();
    let mut missing: Vec<(String, String, String)> = Vec::new();
    for project in store.projects() {
        let field = |k: &str| project.get(k).and_then(Value::as_str).unwrap_or_default().to_owned();
        let code = field("code");
        if !code.is_empty() && is_code(&code) && code != ALL_CODE && !taken.contains(&code) {
            taken.insert(code);
        } else {
            missing.push((field("id"), field("name"), field("path")));
        }
    }
    let mut changed = false;
    for (id, name, path) in missing {
        match derive_code(&name, &path, &taken, Some(files)) {
            Ok(code) => {
                taken.insert(code.clone());
                if let Some(Value::Object(project)) = store.project_mut(&id) {
                    project.insert("code".into(), json!(code));
                    changed = true;
                }
            }
            Err(e) => eprintln!("[refs] no code for {name}: {e}"),
        }
    }
    changed
}

/// The clock and ids the agent homes need (dreams::Runtime).
struct SystemClock;
impl podcode_core::dreams::Runtime for SystemClock {
    fn now(&self) -> i64 { now_ms() }
    fn uuid(&self) -> String { new_id() }
}

/// The agent homes, `<data dir>/agents` (AgentHomes).
pub fn homes(core: &Runtime) -> podcode_core::dreams::homes::AgentHomes {
    podcode_core::dreams::homes::AgentHomes::new(core.data_dir.join("agents"), Arc::new(SystemClock))
}

/// `text.slice(0, n)` in UTF-16 units, a cut surrogate pair's half dropped.
fn slice_units(text: &str, n: usize) -> String {
    let mut out = String::new();
    let mut used = 0;
    for c in text.chars() {
        if used + c.len_utf16() > n { break; }
        used += c.len_utf16();
        out.push(c);
    }
    out
}

/// manager.ts agentName: one line, at most 24, unique ignoring case.
fn agent_name(store: &crate::state::store::Store, raw: Option<&Value>, except: Option<&str>) -> Result<String, ApiError> {
    let name = clip(trim(&text(raw)), 24);
    if name.is_empty() {
        return Err(bad("Give the agent a name."));
    }
    let lower = name.to_lowercase();
    if let Some(taken) = store.agents().find(|a| a["id"].as_str() != except && a["name"].as_str().is_some_and(|n| n.to_lowercase() == lower)) {
        return Err(err(409, format!("There is already an agent called {}.", taken["name"].as_str().unwrap_or_default())));
    }
    Ok(name)
}

/// manager.ts checkProjectIds: None for every project, else existing projects whose folders exist.
fn check_project_ids(store: &crate::state::store::Store, raw: Option<&Value>, legacy: Option<&Value>) -> Result<Option<Vec<String>>, ApiError> {
    if raw.is_none() && legacy.is_none() {
        return Err(bad("Pick a project for this agent, or All projects."));
    }
    let Some(ids) = rules::normalize_project_ids(raw, legacy) else { return Err(bad("Pick at least one project, or All projects.")) };
    let Some(ids) = ids else { return Ok(None) };
    if ids.len() > rules::MAX_AGENT_PROJECTS {
        return Err(bad(format!("Pick at most {} projects.", rules::MAX_AGENT_PROJECTS)));
    }
    for id in &ids {
        let Some(found) = store.project(id) else { return Err(bad("Pick a project for this agent.")) };
        let path = found["path"].as_str().unwrap_or_default();
        if !Path::new(path).is_dir() {
            return Err(bad(format!("The project folder {path} does not exist.")));
        }
    }
    Ok(Some(ids))
}

/// An entry for the agent's transcript (core::entries::add_entry); a failed write is logged.
fn add_entry(core: &Runtime, store: &crate::state::store::Store, agent_id: &str, draft: Map<String, Value>) {
    if let Err(e) = super::entries::add_entry(core, store, agent_id, Value::Object(draft), super::entries::now()) {
        eprintln!("[transcript] could not write {agent_id}'s entry: {e}");
    }
}

/// manager.ts create (POST /api/agents). A first task goes to the turn loop once the agent exists
/// (ACH-530), as a message from this Mac.
pub async fn create_agent(core: &Arc<Runtime>, req: &Value) -> Result<Value, ApiError> { create(core, req, false, "local").await }

/// create for a request of `origin` ("local", or "device" for a paired device's, whose first task's
/// mentions name this machine's agents and projects only, ACH-428), as manager.ts create passes
/// `options.origin` to send.
pub async fn create_agent_from(core: &Arc<Runtime>, req: &Value, origin: &'static str) -> Result<Value, ApiError> { create(core, req, false, origin).await }

/// manager.ts create with `{ super }` (createSuper, ACH-405): the role is the SuperAgent's, never
/// one picked from ROLES; read-only on every engine; its preset's soul; and its own look, so no
/// avatar is stored.
pub async fn create_agent_as(core: &Arc<Runtime>, req: &Value, as_super: bool) -> Result<Value, ApiError> { create(core, req, as_super, "local").await }

async fn create(core: &Arc<Runtime>, req: &Value, as_super: bool, origin: &'static str) -> Result<Value, ApiError> {
    let engine = req.get("engine").and_then(Value::as_str).filter(|e| rules::ENGINES.contains(e)).ok_or_else(|| bad("Pick Claude Code, Codex, OrcaCode or Antigravity."))?.to_owned();
    let engines = core.presentation.engines().await;
    let models = core.presentation.models();
    let (project_ids, project, name, role, autonomy, model, tier, effort, task) = {
        let store = core.store.lock().await;
        let project_ids = check_project_ids(&store, req.get("projectIds"), req.get("projectId"))?;
        let beyond = project_ids.as_ref().is_none_or(|ids| ids.len() > 1);
        if let Some(problem) = rules::engine_problem(&engine, engines.get(&engine), beyond) {
            return Err(bad(problem));
        }
        let project = project_ids.as_ref().and_then(|ids| store.project(&ids[0]).cloned());
        if project_ids.is_none() && truthy(req.get("worktree")) {
            return Err(bad("An agent with no project cannot have its own worktree. Pick a project, or turn the worktree off."));
        }
        let name = agent_name(&store, req.get("name"), None)?;
        let role = if as_super { "super".to_owned() } else { match req.get("role") { None | Some(Value::Null) => "dev".to_owned(), Some(r) => js_string(r) } };
        if !as_super && !rules::ROLES.iter().any(|r| r.id == role) {
            return Err(bad("Unknown agent role."));
        }
        let preset = rules::role_preset(&role);
        let task = trim(&text(req.get("task"))).to_owned();
        if task.encode_utf16().count() > 100_000 {
            return Err(bad("The first task is too long."));
        }
        let autonomy = if as_super { "readonly".to_owned() } else { req.get("autonomy").and_then(Value::as_str).filter(|a| rules::AUTONOMIES.contains(a)).unwrap_or(preset.autonomy).to_owned() };
        let model = clip(trim(&text(req.get("model"))), rules::MODEL_MAX);
        let tier = slice_units(trim(&text(req.get("serviceTier"))), 40);
        let catalog = &models[engine.as_str()];
        if !tier.is_empty() && catalog["discovered"] == true {
            let offered = rules::service_tiers(&model, catalog);
            if !offered.iter().any(|t| t["id"].as_str() == Some(tier.as_str())) {
                return Err(bad(format!("{} has no \"{tier}\" service tier.", if model.is_empty() { "This model" } else { model.as_str() })));
            }
        }
        let effort = rules::valid_effort(req.get("effort")).map_err(bad)?;
        (project_ids, project, name, role, autonomy, model, tier, effort, task)
    };
    // Last fallible step before the agent exists, so a failure leaves nothing behind.
    let worktree = match (&project, truthy(req.get("worktree"))) {
        (Some(project), true) => {
            let path = PathBuf::from(project["path"].as_str().unwrap_or_default());
            let branch = req.get("branch").and_then(Value::as_str).map(str::to_owned);
            let root = core.data_dir.join("worktrees");
            let name = name.clone();
            let made = tokio::task::spawn_blocking(move || podcode_core::turns::worktrees::create_worktree(&path, &name, branch.as_deref(), &root))
                .await
                .map_err(|e| err(500, e.to_string()))?;
            Some(made.map_err(|e| err(e.status, e.message))?)
        }
        _ => None,
    };
    let undo = |worktree: &Option<podcode_core::turns::worktrees::Worktree>| {
        if let Some(w) = worktree { let _ = podcode_core::turns::worktrees::remove_worktree(w, true); }
    };
    let mut store = core.store.lock().await;
    if let Err(e) = agent_name(&store, Some(&json!(name)), None) {
        undo(&worktree);
        return Err(e);
    }
    let id = new_id();
    let now = now_ms();
    let homes = homes(core);
    let home = homes.path(&id).map_err(|e| err(e.status, e.message))?;
    let mut agent = Map::new();
    agent.insert("id".into(), json!(id));
    agent.insert("name".into(), json!(name));
    agent.insert("engine".into(), json!(engine));
    // A look no other agent has yet (shared/avatar.ts).
    let chosen = rules::clean_look(req.get("avatar")).filter(|l: &Look| !rules::is_super_pair(l.shape, l.color));
    let look = chosen.unwrap_or_else(|| {
        let taken: Vec<Look> = store.agents().map(rules::agent_look).collect();
        rules::fresh_look(&taken, &mut math_random)
    });
    if !as_super { agent.insert("avatar".into(), look.to_json()); }
    agent.insert("projectIds".into(), json!(project_ids));
    agent.insert("worktree".into(), worktree.as_ref().map(|w| w.json()).unwrap_or(Value::Null));
    agent.insert("home".into(), json!(home.to_string_lossy()));
    agent.insert("dreaming".into(), json!(true));
    agent.insert("model".into(), json!(model));
    agent.insert("effort".into(), json!(effort));
    if !tier.is_empty() { agent.insert("serviceTier".into(), json!(tier)); }
    agent.insert("autonomy".into(), json!(autonomy));
    agent.insert("useMcp".into(), json!(engine == "claude" && truthy(req.get("useMcp"))));
    agent.insert("role".into(), json!(role));
    let preset_soul = if as_super { rules::SUPER_INSTRUCTIONS } else { rules::role_preset(&role).instructions };
    let instructions = match req.get("instructions") { None | Some(Value::Null) => preset_soul.to_owned(), Some(v) => js_string(v) };
    agent.insert("instructions".into(), json!(slice_units(trim(&instructions), rules::SOUL_LIMIT)));
    for (key, value) in [("status", json!("idle")), ("activity", json!("")), ("currentTask", Value::Null), ("sessionId", Value::Null), ("createdAt", json!(now)), ("lastActiveAt", json!(now)), ("turnStartedAt", Value::Null), ("unread", json!(false)), ("costUsd", json!(0)), ("tokens", json!(0)), ("turns", json!(0)), ("queued", json!(0)), ("lastSummary", json!("")), ("error", Value::Null)] {
        agent.insert(key.into(), value);
    }
    let agent = Value::Object(agent);
    let home_agent = podcode_core::dreams::Agent { id: id.clone(), name: name.clone(), instructions: agent["instructions"].as_str().unwrap_or_default().to_owned() };
    let made = homes.ensure(&home_agent).and_then(|home| if project.is_none() { homes.workspace(&home_agent).map(|_| home) } else { Ok(home) });
    if let Err(e) = made {
        undo(&worktree);
        return Err(err(e.status, e.message));
    }
    store.set_agent(agent.clone());
    // Its worktree's branch is its own (ACH-D34), recorded now so the Work graph can show it (ACH-457).
    if let (Some(p), Some(w), Some(work)) = (&project, &worktree, core.work()) {
        work.note_branch(p["id"].as_str().unwrap_or_default(), &w.path, Some(&w.branch), &id, &name);
    }
    let text = match (&project, &worktree) {
        (None, _) => format!("{name} works across all projects from {}.", home.join("workspace").to_string_lossy()),
        (Some(p), Some(w)) => format!("{name} works on {} in its own worktree on branch {} (from {}) at {}.", p["name"].as_str().unwrap_or_default(), w.branch, w.base, w.cwd),
        (Some(p), None) => format!("{name} works on {} at {}.", p["name"].as_str().unwrap_or_default(), p["path"].as_str().unwrap_or_default()),
    };
    let mut entry = Map::new();
    entry.insert("id".into(), json!(new_id()));
    entry.insert("kind".into(), json!("system"));
    entry.insert("sessionStart".into(), json!(true));
    entry.insert("text".into(), json!(text));
    add_entry(core, &store, &id, entry);
    persist(&mut store);
    emit_agent(core, &agent);
    // manager.ts create: `if (task) this.send(agent.id, task, undefined, req.mentionHints, origin)`;
    // a send that is refused leaves the agent, with an error line in its transcript. The turn loop
    // takes the Store itself, so it is let go first.
    drop(store);
    if !task.is_empty() {
        let mut body = json!({ "text": task });
        if let Some(hints) = req.get("mentionHints") { body["mentionHints"] = hints.clone(); }
        let sent = match core.turns() {
            Some(turns) => turns.send(&id, body, origin).await,
            None => Err((503, "The turn loop stopped.".to_string())),
        };
        if let Err((_, message)) = sent {
            let mut entry = Map::new();
            entry.insert("id".into(), json!(new_id()));
            entry.insert("kind".into(), json!("error"));
            entry.insert("text".into(), json!(format!("Could not start the first task: {message}")));
            let store = core.store.lock().await;
            add_entry(core, &store, &id, entry);
        }
        // The agent as the send left it (TypeScript answers with the same object send changed).
        if let Some(now) = core.store.lock().await.agent(&id).cloned() { return Ok(now); }
    }
    Ok(agent)
}

/// Whether an agent works on a project (shared/agentProjects.ts worksOn): every project with none chosen.
fn works_on(agent: &Value, project_id: &str) -> bool {
    match agent.get("projectIds") {
        Some(Value::Null) => true,
        Some(Value::Array(ids)) => ids.iter().any(|p| p == project_id),
        _ => agent.get("projectId").and_then(Value::as_str) == Some(project_id),
    }
}

/// At boot the Store has already restored the watcher's notes. There is no hub to notify yet.
fn reconcile_leads(core: Option<&Runtime>, store: &mut crate::state::store::Store, gone: Option<&Value>) -> bool {
    let ids: Vec<String> = store.projects().filter_map(|p| p["id"].as_str().map(String::from)).collect();
    let mut former = Vec::new();
    for id in ids {
        let Some(lead_id) = store.project(&id).and_then(|p| p["leadId"].as_str()).filter(|l| !l.is_empty()).map(String::from) else { continue };
        let lead = store.agent(&lead_id);
        if lead.is_some_and(|a| works_on(a, &id)) { continue; }
        let reason = if lead.is_some() { "no longer works on it" } else { "was removed" };
        let name = lead.or_else(|| gone.filter(|a| a["id"] == lead_id))
            .and_then(|a| a["name"].as_str()).unwrap_or("Its lead").to_owned();
        let Some(project) = store.project_mut(&id) else { continue };
        if let Some(map) = project.as_object_mut() { map.shift_remove("leadId"); }
        let title = text(project.get("name"));
        if let Some(core) = core {
            if let Some(e) = event(json!({ "type": "project", "project": project })) { core.hub.broadcast(&e, None, Audience::All); }
        }
        let notice = format!("{name} led {title} and {reason}. {title} has no lead now, so you stand in: its issue updates come to you. Only the user picks a lead.");
        super::wakeups::note_for_super(store, "issues", &format!("lead-cleared:{id}"), &notice);
        if !former.contains(&lead_id) { former.push(lead_id); }
    }
    // Clear all invalid picks before routing any lines, even for a lead of several projects.
    for id in &former { super::issue_feed::hand_over_updates(store, id); }
    !former.is_empty()
}

/// manager.ts checkProjectChange: the SuperAgent keeps every project; an OrcaCode without
/// --add-dir keeps one; a worktree keeps its start folder; a start-folder change waits for the turn.
fn check_project_change(store: &crate::state::store::Store, agent: &Value, raw: &Value, engine: &str, engines: &Value) -> Result<Option<Vec<String>>, ApiError> {
    if agent["role"] == "super" {
        return Err(bad("The SuperAgent works across every project."));
    }
    let next = check_project_ids(store, Some(raw), None)?;
    if engine == "orcacode" && next.as_ref().is_none_or(|n| n.len() > 1) && engines["orcacode"]["addDir"] != true {
        return Err(bad(rules::ORCACODE_NO_ADD_DIR));
    }
    let from = start_project_id(agent).map(String::from);
    let to = next.as_ref().map(|n| n[0].clone());
    let name = agent["name"].as_str().unwrap_or_default();
    if to != from && !agent["worktree"].is_null() && agent.get("worktree").is_some() {
        let project = from.as_deref().and_then(|f| store.project(f)).and_then(|p| p["name"].as_str()).unwrap_or("its project");
        return Err(err(409, format!("{name}'s worktree is a branch of {project}, so {project} stays its start folder. Keep it first, or remove the agent's worktree first.")));
    }
    if to != from && matches!(agent["status"].as_str(), Some("working") | Some("waiting")) {
        return Err(err(409, format!("{name} is in the middle of a turn. Changing where it starts begins a fresh session there, so wait until it finishes, or stop it.")));
    }
    Ok(next)
}

/// manager.ts update (PATCH /api/agents/:id). Provider changes run outside the Store lock.
pub async fn update_agent(core: &Arc<Runtime>, id: &str, patch: &Value) -> Result<Value, ApiError> {
    let engines = core.presentation.engines().await;
    let models = core.presentation.models();
    let mut store = core.store.lock().await;
    let Some(agent) = store.agent(id).cloned() else { return Err(err(404, "No agent with that id.")) };
    let given = |key: &str| patch.get(key);
    let name = match given("name") { None => None, Some(n) => Some(agent_name(&store, Some(n), Some(id))?) };
    if let Some(a) = given("autonomy") {
        if !a.as_str().is_some_and(|a| rules::AUTONOMIES.contains(&a)) { return Err(bad("Unknown autonomy level.")); }
    }
    let role = given("role");
    let is_super = agent["role"] == "super";
    if let Some(r) = role {
        let known = r.as_str().is_some_and(|r| rules::ROLES.iter().any(|p| p.id == r));
        if !known && !(is_super && r == "super") { return Err(bad("Unknown agent role.")); }
        if is_super && r != "super" { return Err(bad("The SuperAgent keeps its role. Remove it to stop using it.")); }
    }
    if is_super && given("autonomy").is_some_and(|a| a != "readonly") {
        return Err(bad("The SuperAgent never edits, so it stays read-only."));
    }
    if given("dreaming").is_some_and(|d| !d.is_boolean()) {
        return Err(bad("Dreaming is on or off: true or false."));
    }
    let avatar = match given("avatar") {
        None => None,
        Some(v) => Some(rules::clean_look(Some(v)).ok_or_else(|| bad("Unknown avatar: pick a shape, colour and eyes from the list."))?),
    };
    if avatar.is_some() && is_super { return Err(bad("The SuperAgent keeps its own look.")); }
    if avatar.is_some_and(|l| rules::is_super_pair(l.shape, l.color)) { return Err(bad("That look is the SuperAgent's. Pick another shape or colour.")); }
    let current_engine = agent["engine"].as_str().unwrap_or_default().to_owned();
    // checkEngineSwitch (ACH-154): the same engine is no switch.
    let mut target = current_engine.clone();
    if let Some(engine) = given("engine") {
        let Some(engine) = engine.as_str().filter(|e| rules::ENGINES.contains(e)) else { return Err(bad("Pick Claude Code, Codex, OrcaCode or Antigravity.")) };
        if engine != current_engine {
            if is_super && engine == "antigravity" { return Err(bad(super::turns::ANTIGRAVITY_NO_SUPER)); }
            let busy = core.turns().is_some_and(|t| t.busy(id)) || matches!(agent["status"].as_str(), Some("working") | Some("waiting"));
            if busy {
                return Err(err(409, format!("{} is in the middle of a turn. Switching its engine begins a fresh session, so wait until it finishes, or stop it.", agent["name"].as_str().unwrap_or_default())));
            }
            if core.turns().is_none() { return Err(err(503, "core route not ported")); }
            target = engine.to_owned();
        }
    }
    let switching = target != current_engine;
    let model = given("model").map(|m| clip(trim(&js_string(m)), rules::MODEL_MAX));
    let effort = match given("effort") { None => None, Some(e) => Some(rules::valid_effort(Some(e)).map_err(bad)?) };
    let tier = given("serviceTier").map(|t| slice_units(trim(&js_string(t)), 40));
    // A switch takes the new engine's defaults unless the patch names a model, effort or tier.
    let next_model = model.clone().unwrap_or_else(|| if switching { String::new() } else { agent["model"].as_str().unwrap_or_default().to_owned() });
    let catalog = &models[target.as_str()];
    let offered = (catalog["discovered"] == true).then(|| rules::service_tiers(&next_model, catalog));
    let offers = |t: &str| offered.as_ref().is_some_and(|o| o.iter().any(|x| x["id"].as_str() == Some(t)));
    if let (Some(t), Some(_)) = (tier.as_deref().filter(|t| !t.is_empty()), &offered) {
        if !offers(t) { return Err(bad(format!("{} has no \"{t}\" service tier.", if next_model.is_empty() { "This model" } else { next_model.as_str() }))); }
    }
    let next_tier = tier.clone().unwrap_or_else(|| if switching { String::new() } else { agent["serviceTier"].as_str().unwrap_or_default().to_owned() });
    let kept_tier = if next_tier.is_empty() || offered.is_none() || offers(&next_tier) { next_tier } else { String::new() };
    let project_ids = match given("projectIds") { None => None, Some(raw) => Some(check_project_change(&store, &agent, raw, &target, &engines)?) };
    // Whether the new engine can run here: installed, new enough, and able to reach its folders.
    if switching {
        let folders = project_ids.clone().unwrap_or_else(|| agent.get("projectIds").and_then(Value::as_array).map(|ids| ids.iter().filter_map(|v| v.as_str().map(String::from)).collect()));
        if let Some(problem) = rules::engine_problem(&target, engines.get(&target), folders.as_ref().is_none_or(|f| f.len() > 1)) { return Err(bad(problem)); }
    }
    let live_change = given("autonomy").filter(|a| **a != agent["autonomy"]).zip(core.turns());
    let home_agent = || podcode_core::dreams::Agent {
        id: id.into(), name: agent["name"].as_str().unwrap_or_default().into(),
        instructions: agent["instructions"].as_str().unwrap_or_default().into(),
    };
    let mut access = None;
    let instructions = if let Some((value, turns)) = live_change {
        let staged = given("instructions").map(|text| homes(core).prepare_soul(&home_agent(), &js_string(text)))
            .transpose().map_err(|e| err(e.status, e.message))?;
        // The turn loop needs the Store to process the provider's reply. The
        // guard retires the changed session on any uncommitted exit below.
        drop(store);
        access = Some(turns.set_autonomy(id, value.as_str().unwrap()).await.map_err(|(status, message)| err(status, message))?);
        store = core.store.lock().await;
        let Some(current) = store.agent(id) else { return Err(err(404, "No agent with that id.")) };
        if ["autonomy", "engine", "role"].iter().any(|key| current[*key] != agent[*key])
            || (staged.is_some() && current["instructions"] != agent["instructions"]) {
            return Err(err(409, "The agent changed during the access update. Refresh and try again."));
        }
        staged.map(|soul| soul.commit()).transpose().map_err(|e| err(e.status, e.message))?
    } else {
        given("instructions").map(|text| homes(core).write_soul(&home_agent(), &js_string(text)))
            .transpose().map_err(|e| err(e.status, e.message))?
    };
    let started = {
        let a = store.agent_mut(id).expect("checked above");
        if role.is_some_and(|r| Some(r) != a.get("role")) { if let Some(m) = a.as_object_mut() { m.shift_remove("roleSetBy"); } }
        if let Some(name) = name { a["name"] = json!(name); }
        if let Some(text) = instructions { a["instructions"] = json!(text); }
        if let Some(r) = role { a["role"] = r.clone(); }
        if let Some(look) = avatar { a["avatar"] = look.to_json(); }
        // manager.ts: a change of dreaming is noted (dreaming.jsonl), and off stops a dream running now.
        let toggled = given("dreaming").filter(|d| *d != a.get("dreaming").unwrap_or(&Value::Null)).and_then(Value::as_bool);
        if let Some(d) = given("dreaming") { a["dreaming"] = d.clone(); }
        if let (Some(on), Some(dreams)) = (toggled, core.dreams()) { dreams.toggled(a, on); }
        if let Some(au) = given("autonomy") { a["autonomy"] = au.clone(); }
        // A switch sets the model, effort and tier itself, on the new engine (switchEngine below).
        if switching {} else if let Some(m) = model.filter(|m| Some(m.as_str()) != a["model"].as_str()) {
            a["model"] = json!(m);
            // dropContextWindow: the window belongs to the model.
            if let Some(ctx) = a.get_mut("context").and_then(Value::as_object_mut) { ctx.shift_remove("window"); }
        }
        if let Some(e) = effort.clone().filter(|e| !switching && Some(e.as_str()) != a["effort"].as_str()) { a["effort"] = json!(e); }
        if !switching && kept_tier != a["serviceTier"].as_str().unwrap_or_default() {
            if kept_tier.is_empty() { if let Some(m) = a.as_object_mut() { m.shift_remove("serviceTier"); } } else { a["serviceTier"] = json!(kept_tier); }
        }
        let from = start_project_id(a).map(String::from);
        if let Some(next) = &project_ids {
            a["projectIds"] = json!(next);
            let to = start_project_id(a).map(String::from);
            if to != from {
                // setProjects: a new start folder begins a fresh session there.
                a["sessionId"] = Value::Null;
                if let Some(m) = a.as_object_mut() { for key in ["sessionCwd", "context", "threadUsage"] { m.shift_remove(key); } }
                Some(to)
            } else { None }
        } else { None }
    };
    if let Some(to) = started {
        let where_ = match &to {
            None => "its own folder, across all projects".to_owned(),
            Some(p) => store.project(p).and_then(|p| p["name"].as_str()).unwrap_or("its new start folder").to_owned(),
        };
        let mut entry = Map::new();
        entry.insert("id".into(), json!(new_id()));
        entry.insert("kind".into(), json!("system"));
        entry.insert("text".into(), json!(format!("Its projects changed, so it now starts in {where_}. The next message begins a fresh session there; earlier context is cleared.")));
        entry.insert("sessionStart".into(), json!(true));
        add_entry(core, &store, id, entry);
    }
    if project_ids.is_some() { reconcile_leads(Some(core), &mut store, None); }
    let updated = store.agent(id).cloned().expect("checked above");
    // Other live settings need no provider acknowledgment.
    if let Some(turns) = core.turns().filter(|_| !switching) {
        for key in ["model", "effort", "serviceTier"] {
            let (before, after) = (agent[key].as_str().unwrap_or_default(), updated[key].as_str().unwrap_or_default());
            if before != after { turns.set_live(id, key, after); }
        }
    }
    let agent = updated;
    persist(&mut store);
    if let Some(change) = access { change.commit(); }
    if !switching {
        emit_agent(core, &agent);
        return Ok(agent);
    }
    drop(store);
    // switchEngine, in the turn loop: its runner goes first; the agent comes back on the new engine.
    let turns = core.turns().ok_or_else(|| err(503, "core route not ported"))?;
    let change = json!({ "to": target, "model": next_model, "effort": effort.unwrap_or_default(), "tier": kept_tier });
    turns.switch_engine(id, change).await.map_err(|(status, message)| err(status, message))?;
    Ok(core.store.lock().await.agent(id).cloned().unwrap_or(agent))
}

/// manager.ts seen (POST /api/agents/:id/seen): the user read it.
pub async fn seen(core: &Arc<Runtime>, id: &str) -> Result<Value, ApiError> {
    let mut store = core.store.lock().await;
    let Some(agent) = store.agent_mut(id) else { return Err(err(404, "No agent with that id.")) };
    if agent["unread"] != true { return Ok(json!({ "ok": true })); }
    agent["unread"] = json!(false);
    let agent = agent.clone();
    persist(&mut store);
    emit_agent(core, &agent);
    Ok(json!({ "ok": true }))
}

/// manager.ts setProjectLead (PATCH /api/projects/:id/lead), the user's pick.
pub async fn set_project_lead(core: &Arc<Runtime>, project_id: &str, raw: Option<&Value>) -> Result<Value, ApiError> {
    let mut store = core.store.lock().await;
    let Some(project) = store.project(project_id).cloned() else { return Err(err(404, "No project with that id.")) };
    let current = project.get("leadId").and_then(Value::as_str).map(String::from);
    let next = match raw {
        Some(Value::Null) => None,
        Some(Value::String(s)) if s.is_empty() => None,
        Some(Value::String(lead_id)) => {
            if lead_id.split_once("--").is_some_and(|(m, rest)| m.len() == 13 && m.starts_with("mach_") && !rest.is_empty()) {
                return Err(bad("An agent on a paired machine cannot lead a project here: the project's issue updates stay on this machine."));
            }
            let Some(lead) = store.agent(lead_id) else { return Err(err(404, "No agent with that id.")) };
            if lead["role"] == "super" {
                return Err(bad("The SuperAgent cannot be a project's lead: it stands in only where there is none."));
            }
            if !works_on(lead, project_id) {
                return Err(bad(format!("{} does not work on {}. Add the project to its projects first, or pick an agent that works on it.", lead["name"].as_str().unwrap_or_default(), project["name"].as_str().unwrap_or_default())));
            }
            Some(lead_id.clone())
        }
        _ => return Err(bad("Give leadId: an agent's id, or null for no lead.")),
    };
    if next == current {
        return Ok(project);
    }
    let project = store.project_mut(project_id).expect("checked above");
    match &next {
        Some(id) => project["leadId"] = json!(id),
        None => { if let Some(map) = project.as_object_mut() { map.shift_remove("leadId"); } }
    }
    let project = project.clone();
    if let Some(old) = current { super::issue_feed::hand_over_updates(&mut store, &old); }
    persist(&mut store);
    if let Some(e) = event(json!({ "type": "project", "project": project })) { core.hub.broadcast(&e, None, Audience::All); }
    Ok(project)
}

/// git for the archive (dreams::archive::Git).
struct SystemGit;
impl podcode_core::dreams::archive::Git for SystemGit {
    fn run(&self, args: &[String], cwd: &Path) -> podcode_core::dreams::Result<String> {
        let out = std::process::Command::new("git").args(args).current_dir(cwd).stdin(std::process::Stdio::null()).output()?;
        if !out.status.success() {
            return Err(podcode_core::dreams::Error::new(500, String::from_utf8_lossy(&out.stderr).trim().to_owned()));
        }
        Ok(String::from_utf8_lossy(&out.stdout).into_owned())
    }
}

/// manager.ts remove (DELETE /api/agents/:id): its worktree as asked, its home and transcript to
/// the archive (never deleted), the projects it led without a lead, then `agentRemoved`. A dream it
/// has running stops first (ACH-361). Its queue, mail, approvals and claims are the other slices'.
pub async fn remove_agent(core: &Arc<Runtime>, id: &str, cleanup: &str) -> Result<(), ApiError> {
    if !["keep", "remove", "discard"].contains(&cleanup) {
        return Err(bad("Unknown worktree option."));
    }
    remove(core, id, cleanup, false).await
}

pub async fn remove_idle_agent(core: &Arc<Runtime>, id: &str) -> Result<(), ApiError> {
    remove(core, id, "keep", true).await
}

async fn remove(core: &Arc<Runtime>, id: &str, cleanup: &str, idle_only: bool) -> Result<(), ApiError> {
    if let Some(turns) = core.turns() {
        return turns.remove_agent(id, cleanup, idle_only).await.map_err(|(status, message)| err(status, message));
    }
    // The lifecycle also runs without a turn service in isolated hosts.
    let agent = core.store.lock().await.agent(id).cloned().ok_or_else(|| err(404, "No agent with that id."))?;
    let kept = archive_agent(core, &agent, cleanup)?;
    finish_removal(core, &mut *core.store.lock().await, id, kept);
    Ok(())
}

/// Filesystem and git portion of removeUnlocked. No store lock is held while archiving.
pub(super) fn archive_agent(core: &Runtime, agent: &Value, cleanup: &str) -> Result<bool, ApiError> {
    let id = agent["id"].as_str().ok_or_else(|| bad("Missing agent id."))?;
    // manager.ts removeUnlocked: a dream it has running stops before its home is archived (ACH-361).
    if let Some(dreams) = core.dreams() { dreams.removed(id); }
    // If removing the worktree fails (uncommitted changes without "discard"), the agent stays.
    if cleanup != "keep" {
        if let Ok(worktree) = serde_json::from_value::<WorktreeRecord>(agent["worktree"].clone()) {
            let worktree = worktree.into_worktree();
            let force = cleanup == "discard";
            podcode_core::turns::worktrees::remove_worktree(&worktree, force)
                .map_err(|e| err(e.status, e.message))?;
        }
    }
    let homes = homes(core);
    let home = homes.path(id).map_err(|e| err(e.status, e.message))?;
    let transcript = core.data_dir.join("transcripts").join(format!("{id}.jsonl"));
    let extras = [podcode_core::dreams::archive::Extra { from: core.data_dir.join("attachments").join(id), name: "attachments".into() }];
    let meta = json!({ "id": id, "name": agent["name"], "role": agent["role"], "engine": agent["engine"], "projectId": start_project_id(agent) });
    let archived = podcode_core::dreams::archive::archive(&podcode_core::dreams::archive::Input {
        home: &home,
        archive_root: &homes.archive_root(),
        agent: meta,
        transcript: Some(&transcript),
        extras: &extras,
        now: now_ms(),
        git: &SystemGit,
        moves: &podcode_core::dreams::archive::Filesystem,
    })
    .map_err(|e| err(e.status, e.message))?;
    // The transcript stays where it is when the archive could not take a copy, or could not be listed.
    let kept = archived.as_ref().is_some_and(|a| !a["transcriptError"].is_null() || !a["metaError"].is_null());
    Ok(kept)
}

pub(super) fn finish_removal(core: &Runtime, store: &mut crate::state::store::Store, id: &str, kept: bool) {
    let transcript = core.data_dir.join("transcripts").join(format!("{id}.jsonl"));
    let gone = store.remove_agent(id);
    reconcile_leads(Some(core), store, gone.as_ref());
    if let Some(lines) = gone.as_ref().and_then(|a| a["ledUpdates"].as_array()) {
        super::issue_feed::route_lead_updates(store, id, lines);
    }
    // Only once the archive holds a copy.
    if !kept { let _ = std::fs::remove_file(&transcript); }
    persist(store);
    if let Some(e) = event(json!({ "type": "agentRemoved", "id": id })) { core.hub.broadcast(&e, None, Audience::All); }
    // manager.ts remove: main closes its browser tabs (ACH-445).
    core.browser.agent_removed(id);
}

/// An agent's worktree as state.json holds it.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorktreeRecord { path: String, cwd: String, branch: String, base: String, base_commit: String, repo_root: String, git_dir: String }
impl WorktreeRecord {
    fn into_worktree(self) -> podcode_core::turns::worktrees::Worktree {
        podcode_core::turns::worktrees::Worktree { path: self.path, cwd: self.cwd, branch: self.branch, base: self.base, base_commit: self.base_commit, repo_root: self.repo_root, git_dir: self.git_dir }
    }
}

#[cfg(test)]
#[path = "lifecycle_tests.rs"]
mod tests;
