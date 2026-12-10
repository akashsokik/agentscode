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

#[cfg(test)]
#[path = "lifecycle_tests.rs"]
mod tests;
