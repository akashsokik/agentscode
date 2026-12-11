//! GET /api/work under `"core": "rust"` (ACH-457, R13 gate g2b): the core builds the Work view itself,
//! as server/work.ts `WorkService.view` does, from its own Store. It is the only writer of the Work
//! files (work_writer.rs): the merge records, the fast-forwards and the owners. TypeScript neither
//! builds nor writes them under core=rust, so /api/internal/work/* is no TypeScript lane any more
//! (router.rs).
//!
//! As TypeScript does it:
//! - Each project's view is kept for 10 s (`ttlMs`), unless the read asks `fresh=1`.
//! - A build that throws is the project's error row (`{ ...empty, error }`, cached as well).
//! - The merges a build verified close the issues they name (`onMerges`, issue_links.rs) before the
//!   answer goes out, as `settleMergeCloses` waits for them.
//!
//! Builds run one at a time, which is what TypeScript's shared in-flight build amounts to for the answers.
//! The agents' branches (noteBranch, from the turn loop and new agents) go through [`WorkViewService::note_branch`].

use super::issue_links::IssueLinksService;
use super::router::{CoreRequest, CoreRouter, Handler};
use super::runtime::{Runtime, Service, WorkNotes};
use super::work_writer::{task_refs, Owner, Writer};
use crate::proxy::{full, Body};
use crate::work::worktrees::{Checkout, Live, LiveAgent, Message, WorkingIn};
use crate::work::{self, Agent, Facts, Project, Writes};
use hyper::{Method, Response, StatusCode};
use podcode_core::js;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, OnceLock};

/// server/work.ts `ttlMs`: how long a project's view is reused before git is asked again.
const TTL_MS: f64 = 10_000.0;

#[derive(Default)]
struct State {
    writer: Option<Writer>,
    /// Each project's last view and when it was built.
    cache: HashMap<String, (f64, Value)>,
}

pub struct WorkViewService {
    inner: Arc<Inner>,
}

struct Inner {
    links: Arc<IssueLinksService>,
    core: OnceLock<Arc<Runtime>>,
    state: tokio::sync::Mutex<State>,
}

fn now_ms() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0)
}

fn s<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(Value::as_str).unwrap_or("")
}

/// `query(req, name)`: the parameter when the query has it once, as Express's parser gives a string;
/// '' when it is missing or repeated (an array there).
fn query(raw: Option<&str>, name: &str) -> String {
    let decode = |text: &str| {
        let bytes = text.as_bytes();
        let mut out = Vec::with_capacity(bytes.len());
        let mut i = 0;
        while i < bytes.len() {
            let hex = (bytes[i] == b'%' && i + 3 <= bytes.len()).then(|| std::str::from_utf8(&bytes[i + 1..i + 3]).ok().and_then(|h| u8::from_str_radix(h, 16).ok())).flatten();
            match hex {
                Some(b) => {
                    out.push(b);
                    i += 3;
                }
                None => {
                    out.push(if bytes[i] == b'+' { b' ' } else { bytes[i] });
                    i += 1;
                }
            }
        }
        String::from_utf8_lossy(&out).into_owned()
    };
    let found: Vec<String> = raw.unwrap_or("").split('&').filter_map(|pair| {
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        (decode(key) == name).then(|| decode(value))
    }).collect();
    if found.len() == 1 { found.into_iter().next().unwrap_or_default() } else { String::new() }
}

/// A JavaScript truthy value, joined as `[...].filter(Boolean).join('\n')` joins it.
fn truthy_text(value: Option<&Value>) -> Option<String> {
    value.filter(|v| work::truthy(v)).map(js::js_string)
}

/// The live inputs `coreContext` gave the Rust build, from the core's Store: the agents, the whole
/// mail (each message's words and its task's refs), the agents' and data folders, and now.
fn live_from(agents: &[Value], messages: &[Value], data_dir: &Path, known: &dyn Fn(&str) -> bool) -> Live {
    let agents = agents
        .iter()
        .map(|a| LiveAgent {
            id: s(a, "id").into(),
            name: s(a, "name").into(),
            role: s(a, "role").into(),
            status: s(a, "status").into(),
            worktree: a.get("worktree").filter(|w| w.is_object()).map(|w| Checkout { path: s(w, "path").into() }),
            working_in: a.get("workingIn").filter(|w| w.is_object()).map(|w| WorkingIn { root: s(w, "root").into() }),
        })
        .collect();
    let messages = messages
        .iter()
        .map(|m| {
            let delegation = m.get("delegation").filter(|d| work::truthy(d));
            let report = m.get("report").filter(|r| work::truthy(r));
            let text: Vec<String> = [m.get("text"), delegation.and_then(|d| d.get("task")), delegation.and_then(|d| d.get("context")), delegation.and_then(|d| d.get("acceptanceCriteria")), report.and_then(|r| r.get("summary"))]
                .into_iter()
                .filter_map(truthy_text)
                .collect();
            let opt = |k: &str| m.get(k).and_then(Value::as_str).map(str::to_string);
            Message {
                id: s(m, "id").into(),
                from_agent_id: s(m, "fromAgentId").into(),
                to_agent_id: s(m, "toAgentId").into(),
                from_name: s(m, "fromName").into(),
                to_name: s(m, "toName").into(),
                text: text.join("\n"),
                delegation: delegation.is_some(),
                report: report.is_some(),
                outcome: report.and_then(|r| r.get("outcome")).and_then(Value::as_str).map(str::to_string),
                reply_to: opt("replyTo"),
                conversation_id: opt("conversationId"),
                refs: delegation.map(|d| task_refs(s(d, "task")).into_iter().filter(|id| known(id)).collect()).unwrap_or_default(),
            }
        })
        .collect();
    Live {
        agents,
        messages,
        agents_dir: data_dir.join("agents").to_string_lossy().into_owned(),
        data_dir: Some(data_dir.to_string_lossy().into_owned()),
        now: now_ms() as u64,
    }
}

/// TypeScript's catch in `project()`: the empty row with the message, cut to 300 UTF-16 units.
fn error_row(project: &Project, message: &str) -> Value {
    let mut row = work::empty(project);
    let units: Vec<u16> = message.encode_utf16().take(300).collect();
    if let Value::Object(map) = &mut row {
        map.insert("error".into(), json!(String::from_utf16_lossy(&units)));
    }
    row
}

impl WorkViewService {
    pub fn new(links: Arc<IssueLinksService>) -> WorkViewService {
        WorkViewService { inner: Arc::new(Inner { links, core: OnceLock::new(), state: Default::default() }) }
    }
}

impl Inner {
    async fn project(&self, core: &Runtime, id: &str) -> Result<Project, (u16, String)> {
        let p = core.store.lock().await.project(id).cloned().ok_or((404, "No project with that id.".to_string()))?;
        Ok(Project { id: s(&p, "id").into(), name: p.get("name").cloned().unwrap_or(Value::Null), code: p.get("code").and_then(Value::as_str).map(str::to_string), path: s(&p, "path").into() })
    }
    async fn project_row(&self, core: &Runtime, id: &str, fresh: bool) -> Result<Value, (u16, String)> {
        let view = self.view(core, Some(id), fresh).await?;
        Ok(view["projects"][0].clone())
    }
    async fn checkout(&self, project_id: &str, folder: &str) -> Result<String, (u16, String)> {
        let core = self.core.get().ok_or((503, "core route not ported".to_string()))?;
        let project = self.project(core, project_id).await?;
        let view = self.project_row(core, project_id, false).await?;
        crate::work::inspection::checkout(&project, &view, folder).await.map_err(|e| (e.status, e.message))
    }
    async fn inspect(&self, core: &Runtime, project_id: &str, kind: &str, id: &str, file: Option<&str>) -> Result<String, (u16, String)> {
        let project = self.project(core, project_id).await?;
        if id.is_empty() || !["branch", "commit", "merge"].contains(&kind) { return Err((400, "Choose a branch or commit.".into())) }
        let view = self.project_row(core, project_id, false).await?;
        let result = match file {
            Some(file) => crate::work::inspection::diff(&project, &view, kind, id, file).await,
            None => crate::work::inspection::changes(&project, &view, kind, id).await.map(|v| js::stringify(&v)),
        };
        result.map_err(|e| (e.status, e.message))
    }
    async fn cleanup(&self, core: &Runtime, body: Value) -> Result<String, (u16, String)> {
        let id = body.get("projectId").filter(|v| !v.is_null()).map(js::js_string).unwrap_or_default();
        let project = self.project(core, &id).await?;
        let view = self.project_row(core, &id, true).await?;
        let list = |key: &str| body.get(key).and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).take(500).map(str::to_string).collect::<Vec<_>>();
        let request = json!({"folders":list("folders"),"branches":list("branches"),"forceFolders":list("forceFolders")});
        let result = crate::work::inspection::cleanup(&project, &view, &request).await.map_err(|e| (e.status, e.message))?;
        self.state.lock().await.cache.remove(&id);
        Ok(js::stringify(&result))
    }
    /// `view(projects, fresh)`: every project's row, built or from the cache, and the time. A project
    /// id the Store does not have is TypeScript's 404.
    pub async fn view(&self, core: &Runtime, project: Option<&str>, fresh: bool) -> Result<Value, (u16, String)> {
        let (projects, live_projects, agents, messages) = {
            let store = core.store.lock().await;
            let all: Vec<Value> = store.projects().cloned().collect();
            let chosen: Vec<Value> = match project {
                Some(id) => vec![store.project(id).cloned().ok_or((404, "No project with that id.".to_string()))?],
                None => all.clone(),
            };
            (chosen, all, store.agents().cloned().collect::<Vec<Value>>(), store.messages().to_vec())
        };
        let known: HashSet<String> = podcode_core::refs::Reader::load(&core.data_dir.join("projects"), &live_projects).map(|r| r.entries.iter().map(|e| e.id.clone()).collect()).unwrap_or_default();
        let known_ref = |id: &str| known.contains(id);
        let live = live_from(&agents, &messages, &core.data_dir, &known_ref);
        let named: Vec<Agent> = agents.iter().map(|a| Agent { id: a.get("id").cloned().unwrap_or(Value::Null), name: s(a, "name").into() }).collect();
        let empty = Value::Object(Map::new());
        let facts = Facts { agents: &named, merges: &empty, forwards: &empty, owners: &empty };

        let mut state = self.state.lock().await;
        let state = &mut *state;
        let writer = state.writer.get_or_insert_with(|| Writer::new(&core.data_dir));
        let mut rows = Vec::new();
        for p in &projects {
            let project = Project { id: s(p, "id").into(), name: p.get("name").cloned().unwrap_or(Value::Null), code: p.get("code").and_then(Value::as_str).map(str::to_string), path: s(p, "path").into() };
            if let Some((at, view)) = state.cache.get(&project.id) {
                if !fresh && now_ms() - at < TTL_MS {
                    rows.push(view.clone());
                    continue;
                }
            }
            let mut writes = Writes { writer, known_ref: &known_ref };
            let (row, merges) = match work::project_view_live(&project, &facts, Some(&live), Some(&mut writes)).await {
                Ok(built) => (built.row, built.merges),
                Err(declined) => (error_row(&project, &declined.0), None),
            };
            state.cache.insert(project.id.clone(), (now_ms(), row.clone()));
            // onMerges: the verified records, as the stores hold them, close their issues now.
            if let Some((root, hashes)) = merges {
                let chosen: HashSet<&str> = hashes.iter().map(String::as_str).collect();
                let mut records = writer.merges.list(&root).unwrap_or_default();
                records.extend(writer.forwards.list(&root).unwrap_or_default());
                records.retain(|r| r.get("hash").and_then(Value::as_str).is_some_and(|h| chosen.contains(h)));
                if let Some(Err((_, message))) = self.links.local_merges(&project.id, &records).await {
                    eprintln!("[issue-links] Work's merges did not close their issues: {message}");
                }
            }
            rows.push(row);
        }
        Ok(json!({ "projects": rows, "at": now_ms() as u64 }))
    }

    /// `noteBranch(projectId, folder, branch, agent)` (ACH-D34): the branch is the agent's when the
    /// folder is its own (its worktree, or a folder under its home), and owners.json is saved.
    async fn note_branch(&self, project_id: &str, folder: &str, branch: Option<&str>, agent_id: &str, agent_name: &str) {
        let Some(core) = self.core.get().cloned() else { return };
        let Some(branch) = branch.filter(|b| crate::work::worktrees::ownable(b)) else { return };
        let agents: Vec<Value> = core.store.lock().await.agents().cloned().collect();
        let owner_id = owner_of(Path::new(folder), &agents, &core.data_dir.join("agents"));
        if owner_id.as_deref() != Some(agent_id) {
            return;
        }
        let mut state = self.state.lock().await;
        let writer = state.writer.get_or_insert_with(|| Writer::new(&core.data_dir));
        let owner = Owner { agent_id: agent_id.into(), name: agent_name.into() };
        if writer.owners.note_branch(project_id, Some(branch), &owner, now_ms()).is_ok() {
            if let Err(e) = writer.owners.save() {
                eprintln!("[work] owners.json was not saved: {e}");
            }
        }
    }
}

/// server/work.ts `owner(folder, agents)`: the agent whose worktree is this folder, else the agent whose
/// home holds it.
fn owner_of(folder: &Path, agents: &[Value], agents_dir: &Path) -> Option<String> {
    let real = crate::work::text::real_or_self(folder);
    if let Some(a) = agents.iter().find(|a| a.get("worktree").filter(|w| w.is_object()).is_some_and(|w| crate::work::text::real_or_self(Path::new(s(w, "path"))) == real)) {
        return Some(s(a, "id").to_string());
    }
    let home = crate::work::text::real_or_self(agents_dir);
    let id = real.strip_prefix(&home).ok()?.components().next()?.as_os_str().to_str()?.to_string();
    agents.iter().find(|a| s(a, "id") == id).map(|a| s(a, "id").to_string())
}

/// The turn loop's and new agents' noteBranch, through the runtime (ACH-457): in the background, after
/// what holds the Work files now.
struct Notes(Arc<Inner>);

impl WorkNotes for Notes {
    fn checkout(&self, project_id: &str, folder: &str) -> super::runtime::WorkCheckout {
        let (inner, project_id, folder) = (self.0.clone(), project_id.to_string(), folder.to_string());
        Box::pin(async move { inner.checkout(&project_id, &folder).await })
    }

    fn note_branch(&self, project_id: &str, folder: &str, branch: Option<&str>, agent_id: &str, agent_name: &str) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else { return };
        let inner = self.0.clone();
        let (project_id, folder, branch, agent_id, agent_name) = (project_id.to_string(), folder.to_string(), branch.map(str::to_string), agent_id.to_string(), agent_name.to_string());
        runtime.spawn(async move { inner.note_branch(&project_id, &folder, branch.as_deref(), &agent_id, &agent_name).await });
    }
}

impl Service for WorkViewService {
    fn name(&self) -> &'static str {
        "work"
    }

    fn routes(&self, router: &mut CoreRouter) -> Result<(), String> {
        for (method, path) in [(Method::GET, "/api/work"), (Method::GET, "/api/work/changes"), (Method::GET, "/api/work/diff"), (Method::POST, "/api/work/cleanup")] {
            let inner = self.inner.clone();
            let handler: Handler = Arc::new(move |r: CoreRequest| {
                let inner = inner.clone();
                Box::pin(async move {
                    let Some(core) = inner.core.get().cloned() else { return super::router::not_ported() };
                    let raw = r.req.uri().query();
                    let project = query(raw, "project");
                    let answer = match path {
                        "/api/work" => inner.view(&core, (!project.is_empty()).then_some(project.as_str()), query(raw, "fresh") == "1").await.map(|v| js::stringify(&v)),
                        "/api/work/changes" | "/api/work/diff" => {
                            let (kind, id, file) = (query(raw, "kind"), query(raw, "id"), query(raw, "path"));
                            inner.inspect(&core, &project, &kind, &id, (path == "/api/work/diff").then_some(file.as_str())).await
                        }
                        _ => {
                            let body = match super::routes::read_json(r.req).await { Ok(body) => body.unwrap_or_else(|| json!({})), Err(response) => return response };
                            inner.cleanup(&core, body).await
                        }
                    };
                    let (status, body) = match answer {
                        Ok(body) => (StatusCode::OK, body),
                        Err((code, message)) => (StatusCode::from_u16(code).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR), js::stringify(&json!({"error":message}))),
                    };
                    let response: Response<Body> = full(status, "application/json; charset=utf-8", body);
                    response
                })
            });
            router.register(method, path, handler)?;
        }
        Ok(())
    }

    fn start(&self, core: Arc<Runtime>) {
        core.set_work(Arc::new(Notes(self.inner.clone())));
        let _ = self.inner.core.set(core);
    }
}

#[cfg(test)]
#[path = "work_view_tests.rs"]
mod tests;
