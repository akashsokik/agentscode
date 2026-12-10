//! The agents' memory tools under core=rust (ACH-361): remember and forget through POST /api/comms,
//! as manager.ts commsTool does them, on the dreams service's handlers (ACH-347). Scope "agent" is
//! the agent's own memory.md; scope "user" the profile every agent shares (user.md), where an agent
//! removes only what it saved. When the agent's session had seen the section as it was, its seen key
//! moves on (sawOwnMemory, sawOwnProfile), so its next turn does not tell it its own change.

use super::comms::{Comms, CommsTool};
use super::dreams::Inner;
use super::runtime::Runtime;
use crate::state::mailbox::MailError;
use podcode_core::dreams::{
    homes::{cap_memory, Entry, MEMORY_TEXT_LIMIT, MEMORY_WHY_LIMIT},
    profile::cap_profile,
    Agent,
};
use podcode_core::js;
use podcode_core::prompts::instructions::{memory_section, profile_section};
use podcode_core::refs::prompt::section_key;
use serde_json::{json, Value};
use std::sync::Arc;

pub const DREAM_TOOLS: [&str; 3] = ["remember", "forget", "create_walkthrough"];

fn fail<T>(status: u16, message: impl Into<String>) -> Result<T, MailError> {
    Err(MailError { status, message: message.into() })
}

fn mail(e: podcode_core::dreams::Error) -> MailError {
    MailError { status: e.status, message: e.message }
}

fn units(s: &str) -> usize {
    s.encode_utf16().count()
}

/// z.string().trim().min(min).max(max): the trimmed text, or None.
fn text_arg(args: &Value, key: &str, min: usize, max: usize) -> Option<Option<String>> {
    match args.get(key) {
        None | Some(Value::Null) => Some(None),
        Some(Value::String(s)) => {
            let t = js::trim(s).to_string();
            (units(&t) >= min && units(&t) <= max).then_some(Some(t))
        }
        Some(_) => None,
    }
}

/// `scope`: "agent" (the default) or "user".
fn scope_arg(args: &Value) -> Option<&str> {
    match args.get("scope") {
        None | Some(Value::Null) => Some("agent"),
        Some(Value::String(s)) if s == "agent" || s == "user" => Some(s.as_str()),
        _ => None,
    }
}

fn memory_key(name: &str, entries: &[Entry]) -> String {
    let (kept, omitted) = cap_memory(name, entries);
    section_key(&memory_section(&kept, omitted))
}

fn profile_key(entries: &[Entry]) -> String {
    let (kept, omitted) = cap_profile(entries);
    section_key(&profile_section(&kept, omitted))
}

struct Tool {
    name: &'static str,
    dreams: Arc<dyn Fn() -> Option<Arc<Inner>> + Send + Sync>,
}

impl CommsTool for Tool {
    fn call<'a>(&'a self, _core: &'a Runtime, caller: &'a Value, args: &'a Value) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Value, MailError>> + Send + 'a>> {
        Box::pin(async move {
            let Some(inner) = (self.dreams)() else { return fail(503, "Memory is not running in the Rust core yet.") };
            let agent: Agent = serde_json::from_value(caller.clone()).map_err(|e| MailError { status: 500, message: e.to_string() })?;
            match self.name {
                "remember" => remember(&inner, &agent, args),
                "forget" => forget(&inner, &agent, args),
                _ => create_walkthrough(_core, &inner, caller, args).await,
            }
        })
    }
}

fn remember(inner: &Inner, agent: &Agent, args: &Value) -> Result<Value, MailError> {
    let refused = || fail(400, format!("Say what to remember in 1 to {MEMORY_TEXT_LIMIT} characters, with an optional why of up to {MEMORY_WHY_LIMIT}, and scope \"agent\" or \"user\"."));
    let (Some(Some(text)), Some(why), Some(scope)) = (text_arg(args, "text", 1, MEMORY_TEXT_LIMIT), text_arg(args, "why", 0, MEMORY_WHY_LIMIT), scope_arg(args)) else { return refused() };
    let why = why.map(Value::String).unwrap_or(Value::Null);
    if scope == "user" {
        let before = inner.profile_entries();
        let change = inner.learn(agent, &Value::String(text), &why).map_err(mail)?;
        if change.added {
            saw_own_profile(inner, agent, &before, &change.entries).map_err(mail)?;
        }
        return Ok(if change.added {
            json!({ "remembered": change.entry, "scope": "user", "note": "Saved to user.md; every agent gets it on its next turn, and the user can edit or delete it in PodCode." })
        } else {
            json!({ "remembered": change.entry, "scope": "user", "duplicate": "The user profile already says that; nothing was added." })
        });
    }
    let before = inner.memory_of(agent).map_err(mail)?;
    let change = inner.remember(agent, &Value::String(text), &why).map_err(mail)?;
    if change.added {
        saw_own_memory(inner, agent, &before, &change.entries).map_err(mail)?;
        return Ok(json!({ "remembered": change.entry }));
    }
    Ok(json!({ "remembered": change.entry, "duplicate": "Already in memory; nothing was added." }))
}

fn forget(inner: &Inner, agent: &Agent, args: &Value) -> Result<Value, MailError> {
    let (Some(Some(id)), Some(scope)) = (text_arg(args, "id", 1, 40), scope_arg(args)) else {
        return fail(400, "Give the id of the entry to forget, and scope \"agent\" or \"user\".");
    };
    if scope == "user" {
        let before = inner.profile_entries();
        let change = inner.unlearn(agent, &id).map_err(mail)?;
        saw_own_profile(inner, agent, &before, &change.entries).map_err(mail)?;
        return Ok(json!({ "forgot": change.entry, "scope": "user" }));
    }
    let before = inner.memory_of(agent).map_err(mail)?;
    let change = inner.forget(agent, &id).map_err(mail)?;
    saw_own_memory(inner, agent, &before, &change.entries).map_err(mail)?;
    Ok(json!({ "forgot": change.entry }))
}

/// manager.ts sawOwnMemory.
fn saw_own_memory(inner: &Inner, agent: &Agent, before: &[Entry], after: &[Entry]) -> podcode_core::dreams::Result<()> {
    let mut seen = inner.homes().seen(agent)?;
    if seen.get("memory").and_then(Value::as_str) != Some(memory_key(&agent.name, before).as_str()) {
        return Ok(());
    }
    seen["memory"] = json!(memory_key(&agent.name, after));
    inner.homes().set_seen(agent, &seen)
}

/// manager.ts sawOwnProfile: a session that never saw the section saw it empty, as an empty profile says.
fn saw_own_profile(inner: &Inner, agent: &Agent, before: &[Entry], after: &[Entry]) -> podcode_core::dreams::Result<()> {
    let mut seen = inner.homes().seen(agent)?;
    let was = match seen.get("user").and_then(Value::as_str) {
        Some(key) => Some(key.to_string()),
        None if before.is_empty() => Some(profile_key(&[])),
        None => None,
    };
    if was.as_deref() != Some(profile_key(before).as_str()) {
        return Ok(());
    }
    seen["user"] = json!(profile_key(after));
    inner.homes().set_seen(agent, &seen)
}

// ---- create_walkthrough ------------------------------------------------------------------------

const WALKTHROUGH_MAX_STEPS: usize = 30;
const STEP_KINDS: [&str; 6] = ["note", "code", "diff", "command", "image", "diagram"];

/// An optional `z.number().int().min(1)`.
fn line_number(path: &str, v: Option<&Value>, out: &mut Vec<String>) -> Option<Value> {
    use super::refs_tools::type_name;
    match v {
        None => None,
        Some(Value::Number(n)) => {
            let x = n.as_f64().unwrap_or(f64::NAN);
            if x.fract() != 0.0 || !x.is_finite() {
                out.push(format!("{path}: Invalid input: expected int, received number"));
                None
            } else if x < 1.0 {
                out.push(format!("{path}: Too small: expected number to be >=1"));
                None
            } else {
                Some(Value::Number(n.clone()))
            }
        }
        Some(other) => {
            out.push(format!("{path}: Invalid input: expected number, received {}", type_name(other)));
            None
        }
    }
}

/// tools.ts walkthroughInput: the parsed input (trimmed, unknown keys dropped, body defaulting to
/// ''), or zod's issues.
pub fn walkthrough_input(args: &Value) -> Result<Value, Vec<String>> {
    use super::refs_tools::{size_issues, text, type_name};
    let mut out = Vec::new();
    let title = text("title", args.get("title"), false, 1, 120, &mut out);
    let summary = text("summary", args.get("summary"), false, 1, 2000, &mut out);
    let mut steps = Vec::new();
    match args.get("steps") {
        Some(Value::Array(items)) => {
            for (i, item) in items.iter().enumerate() {
                let at = |k: &str| format!("steps.{i}.{k}");
                let Value::Object(_) = item else {
                    out.push(format!("steps.{i}: Invalid input: expected object, received {}", type_name(item)));
                    continue;
                };
                let mut step = serde_json::Map::new();
                match item.get("kind") {
                    Some(Value::String(k)) if STEP_KINDS.contains(&k.as_str()) => { step.insert("kind".into(), json!(k)); }
                    _ => out.push(format!("{}: Invalid option: expected one of {}", at("kind"), STEP_KINDS.iter().map(|k| format!("\"{k}\"")).collect::<Vec<_>>().join("|"))),
                }
                if let Some(t) = text(&at("title"), item.get("title"), false, 1, 120, &mut out) { step.insert("title".into(), json!(t)); }
                match item.get("body") {
                    None => { step.insert("body".into(), json!("")); }
                    Some(v) => { if let Some(b) = text(&at("body"), Some(v), false, 0, 4000, &mut out) { step.insert("body".into(), json!(b)); } }
                }
                if let Some(p) = text(&at("path"), item.get("path"), true, 1, 1000, &mut out) { step.insert("path".into(), json!(p)); }
                if let Some(n) = line_number(&at("start_line"), item.get("start_line"), &mut out) { step.insert("start_line".into(), n); }
                if let Some(n) = line_number(&at("end_line"), item.get("end_line"), &mut out) { step.insert("end_line".into(), n); }
                if let Some(c) = text(&at("command"), item.get("command"), true, 1, 4000, &mut out) { step.insert("command".into(), json!(c)); }
                match item.get("output") {
                    None => {}
                    Some(Value::String(o)) => {
                        let before = out.len();
                        size_issues(&at("output"), &Value::String(o.clone()), None, Some(20_000), &mut out);
                        if out.len() == before { step.insert("output".into(), json!(o)); }
                    }
                    Some(other) => out.push(format!("{}: Invalid input: expected string, received {}", at("output"), type_name(other))),
                }
                if let Some(src) = text(&at("source"), item.get("source"), true, 1, 20_000, &mut out) { step.insert("source".into(), json!(src)); }
                steps.push(Value::Object(step));
            }
            size_issues("steps", &Value::Array(items.clone()), Some(1), Some(WALKTHROUGH_MAX_STEPS), &mut out);
        }
        None => out.push("steps: Invalid input: expected array, received undefined".into()),
        Some(other) => out.push(format!("steps: Invalid input: expected array, received {}", type_name(other))),
    }
    if !out.is_empty() {
        return Err(out);
    }
    Ok(json!({ "title": title, "summary": summary, "steps": steps }))
}

fn real(dir: &str) -> Option<String> {
    std::fs::canonicalize(dir).ok().map(|p| p.to_string_lossy().into_owned())
}

fn inside(target: &str, dir: &str) -> bool {
    target == dir || target.starts_with(&format!("{dir}{}", std::path::MAIN_SEPARATOR))
}

/// manager.ts stepRoot's view of the core: the places, the worktrees' agents, the agent's own folders.
struct WalkHost {
    places: Vec<podcode_core::turns::whereabouts::Place>,
    /// Each worktree's agent, and that worktree's cwd (real).
    worktree_cwds: std::collections::HashMap<String, Option<String>>,
    agent_id: String,
    start: Option<String>,
    own: Option<String>,
    home: Option<String>,
}

impl podcode_core::dreams::walkthroughs::Host for WalkHost {
    fn root_of(&self, path: &std::path::Path) -> Option<podcode_core::dreams::walkthroughs::StepRoot> {
        use podcode_core::dreams::walkthroughs::StepRoot;
        let target = path.to_string_lossy().into_owned();
        let at = |root: &str, open: Value, project: Value| Some(StepRoot { root: root.into(), open, project_id: project });
        if let Some(place) = podcode_core::turns::whereabouts::locate(&target, &self.places) {
            if let Some(owner) = &place.agent_id {
                // A worktree opens through its agent, whose workspace is the worktree's cwd.
                return match self.worktree_cwds.get(owner).cloned().flatten() {
                    Some(cwd) if inside(&target, &cwd) => at(&cwd, json!({ "agent": owner }), json!(place.project_id)),
                    _ => at(&place.root, Value::Null, json!(place.project_id)),
                };
            }
            return at(&place.root, json!({ "project": place.project_id }), json!(place.project_id));
        }
        if let Some(own) = self.own.as_deref().filter(|own| inside(&target, own)) {
            return at(own, json!({ "agent": self.agent_id }), json!(self.start));
        }
        if let Some(home) = self.home.as_deref().filter(|home| inside(&target, home)) {
            return at(home, Value::Null, Value::Null);
        }
        None
    }

    fn diff(&self, root: &std::path::Path, relative: &str) -> podcode_core::dreams::Result<String> {
        match podcode_core::git::git_diff(root, relative) {
            Ok(v) => Ok(v["diff"].as_str().unwrap_or("").to_string()),
            Err(e) => Err(podcode_core::dreams::Error::new(e.status, e.message)),
        }
    }

    fn head(&self, root: &std::path::Path) -> (Option<String>, Option<String>) {
        let git = |args: &[&str]| {
            std::process::Command::new("git").args(args).current_dir(root).stdin(std::process::Stdio::null()).output().ok()
                .filter(|o| o.status.success()).map(|o| js::trim(&String::from_utf8_lossy(&o.stdout)).to_string()).filter(|t| !t.is_empty())
        };
        (git(&["branch", "--show-current"]), git(&["rev-parse", "--short", "HEAD"]))
    }
}

/// walkthroughs.ts newId: the local date, then four random bytes.
fn walkthrough_id(now: i64) -> String {
    let local = podcode_core::localtime::local(&podcode_core::localtime::process_zone(), now as f64);
    let day = local.map(|l| format!("{}{:02}{:02}", l.year, l.month, l.day)).unwrap_or_default();
    let mut b = [0u8; 4];
    let _ = getrandom::fill(&mut b);
    format!("{day}-{}", b.iter().map(|x| format!("{x:02x}")).collect::<String>())
}

async fn create_walkthrough(core: &Runtime, inner: &Arc<Inner>, caller: &Value, args: &Value) -> Result<Value, MailError> {
    let input = walkthrough_input(args).map_err(|issues| MailError {
        status: 400,
        message: format!("Give a title, a summary and 1 to 30 steps, each with a kind and a title. {}", issues.iter().take(3).cloned().collect::<Vec<_>>().join("; ")),
    })?;
    let agent: Agent = serde_json::from_value(caller.clone()).map_err(|e| MailError { status: 500, message: e.to_string() })?;
    let s = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).map(String::from);
    let start = super::lifecycle::start_project_id(caller).map(String::from);
    let homes = inner.homes();
    let workspace = homes.workspace(&agent).ok().map(|p| p.to_string_lossy().into_owned());
    let (places, worktree_cwds, project_path) = {
        let store = core.store.lock().await;
        let mut places: Vec<podcode_core::turns::whereabouts::Place> = store.projects().filter_map(|p| Some(podcode_core::turns::whereabouts::Place { root: real(&s(p, "path")?)?, project_id: s(p, "id")?, branch: None, agent_id: None })).collect();
        let mut cwds = std::collections::HashMap::new();
        for a in store.agents() {
            let (Some(start), Some(wt)) = (super::lifecycle::start_project_id(a), a.get("worktree").filter(|w| w.is_object())) else { continue };
            let Some(root) = s(wt, "path").and_then(|p| real(&p)) else { continue };
            let id = s(a, "id").unwrap_or_default();
            places.push(podcode_core::turns::whereabouts::Place { root, project_id: start.into(), branch: s(wt, "branch"), agent_id: Some(id.clone()) });
            cwds.insert(id, s(wt, "cwd").and_then(|c| real(&c)));
        }
        let project_path = start.as_deref().and_then(|p| store.project(p)).and_then(|p| s(p, "path"));
        (places, cwds, project_path)
    };
    let worktree_cwd = caller.get("worktree").and_then(|w| s(w, "cwd"));
    // workspaceOf and cwdOf: the worktree's cwd, else the start project's folder, else the agent's own workspace.
    let own_root = worktree_cwd.clone().or_else(|| if start.is_none() { workspace.clone() } else { project_path.clone() });
    let cwd = worktree_cwd.or(project_path).or(workspace).map(|c| real(&c).unwrap_or(c)).unwrap_or_default();
    let host = WalkHost {
        places,
        worktree_cwds,
        agent_id: agent.id.clone(),
        start: start.clone(),
        own: own_root.as_deref().and_then(real),
        home: homes.path(&agent.id).ok().and_then(|p| real(&p.to_string_lossy())),
    };
    let working = caller.get("workingIn").filter(|w| w.is_object());
    let fallback = json!({
        "projectId": working.and_then(|w| w.get("projectId")).cloned().unwrap_or_else(|| json!(start)),
        "root": working.and_then(|w| w.get("root")).cloned().unwrap_or(Value::Null),
        "branch": working.and_then(|w| w.get("branch")).cloned().unwrap_or(Value::Null),
    });
    let dir = homes.path(&agent.id).map_err(mail)?.join("walkthroughs");
    let home = std::env::var_os("HOME").map(std::path::PathBuf::from);
    let now = podcode_core::dreams::Runtime::now(&super::dreams::SystemClock);
    let id = walkthrough_id(now);
    let (agent_id, agent_name, folder, id_made) = (agent.id.clone(), agent.name.clone(), dir.clone(), id.clone());
    let walkthrough = tokio::task::spawn_blocking(move || {
        let ctx = podcode_core::dreams::walkthroughs::Context { agent_id: &agent_id, agent_name: &agent_name, dir: &folder, cwd: std::path::Path::new(&cwd), home: home.as_deref(), fallback, host: &host };
        podcode_core::dreams::walkthroughs::create(&ctx, &input, now, &id_made)
    }).await.map_err(|e| MailError { status: 500, message: e.to_string() })?.map_err(mail)?;
    Ok(json!({
        "created": podcode_core::dreams::walkthroughs::summary(&walkthrough),
        "folder": dir.join(&id).to_string_lossy(),
        "note": "The user can open it from your transcript in PodCode.",
    }))
}

/// The tools on the core's /api/comms dispatch, once mail is up.
pub fn register(comms: &Comms, dreams: Arc<dyn Fn() -> Option<Arc<Inner>> + Send + Sync>) {
    for name in DREAM_TOOLS {
        comms.register_tool(name, Arc::new(Tool { name, dreams: dreams.clone() }));
    }
}
