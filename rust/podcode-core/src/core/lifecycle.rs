//! R11-6 (ACH-345): the project and agent lifecycle as core writes, ports of manager.ts
//! addProject, renameProject, removeProject (and createAgent, updateAgent and removeAgent, below).
//! The Store is the one writer of state.json; `project.json` goes through the one refs writer
//! (ACH-309), after the Store is let go (its lock order).
use super::runtime::Runtime;
use podcode_core::core_routes::{events::{Audience, ServerEvent}, ApiError};
use podcode_core::js::{js_string, trim};
use podcode_core::prompts::send::clip;
use podcode_core::refs::writer::derive_code;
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

/// store.save(): written now, as there is no flush loop yet; a failed write is logged, as TypeScript's is.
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
/// others lose it from their lists. Its terminals close through the hook the terminals' owner sets.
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
    core.presentation.project_removed(id);
    Ok(())
}

// ---- agents ------------------------------------------------------------------------------------

use podcode_core::agent_rules::{self as rules, Look};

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

/// manager.ts addEntry: on the transcript, and the `entry` event.
pub fn add_entry(core: &Runtime, store: &crate::state::store::Store, agent_id: &str, draft: Map<String, Value>) {
    let mut entry = draft;
    entry.insert("agentId".into(), json!(agent_id));
    if !entry.contains_key("ts") { entry.insert("ts".into(), json!(now_ms())); }
    let entry = Value::Object(entry);
    if let Err(e) = store.append_entry(&entry) {
        eprintln!("[transcript] could not write {agent_id}'s entry: {e}");
    }
    if let Some(e) = event(json!({ "type": "entry", "entry": entry })) {
        core.hub.broadcast(&e, None, Audience::All);
    }
}

/// manager.ts create (POST /api/agents). A first task is the turn loop's to send (ACH-346): until it
/// runs in the core, a create that carries one answers 503 before anything is made.
pub async fn create_agent(core: &Arc<Runtime>, req: &Value) -> Result<Value, ApiError> {
    let engine = req.get("engine").and_then(Value::as_str).filter(|e| rules::ENGINES.contains(e)).ok_or_else(|| bad("Pick Claude Code, Codex, OrcaCode or Antigravity."))?.to_owned();
    let engines = core.presentation.engines().await.clone();
    let models = core.presentation.models();
    let (project_ids, project, name, role, autonomy, model, tier, effort) = {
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
        let role = match req.get("role") { None | Some(Value::Null) => "dev".to_owned(), Some(r) => js_string(r) };
        if !rules::ROLES.iter().any(|r| r.id == role) {
            return Err(bad("Unknown agent role."));
        }
        let preset = rules::role_preset(&role);
        let task = trim(&text(req.get("task"))).to_owned();
        if task.encode_utf16().count() > 100_000 {
            return Err(bad("The first task is too long."));
        }
        if !task.is_empty() {
            return Err(err(503, "core route not ported"));
        }
        let autonomy = req.get("autonomy").and_then(Value::as_str).filter(|a| rules::AUTONOMIES.contains(a)).unwrap_or(preset.autonomy).to_owned();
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
        (project_ids, project, name, role, autonomy, model, tier, effort)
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
        let mut random = || { let mut b = [0u8; 8]; let _ = getrandom::fill(&mut b); (u64::from_le_bytes(b) >> 11) as f64 / (1u64 << 53) as f64 };
        rules::fresh_look(&taken, &mut random)
    });
    agent.insert("avatar".into(), look.to_json());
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
    let instructions = match req.get("instructions") { None | Some(Value::Null) => rules::role_preset(&role).instructions.to_owned(), Some(v) => js_string(v) };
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
    Ok(agent)
}

#[cfg(test)]
#[path = "lifecycle_tests.rs"]
mod tests;
