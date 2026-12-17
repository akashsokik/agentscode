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
//! - One build per project at a time ([`Flights`], ACH-539; `building` and `freshNext` there): a read
//!   that may use a build under way shares it, and the fresh reads that come during one wait for it
//!   and share one more.
//!
//! Builds of different projects run one after another here (they share the Work files' writer), where
//! TypeScript runs them side by side; the answers are the same.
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
}

/// A build's row, once it ends: what the reads sharing it wait on. Closed with nothing when the
/// read that was building went away (its request was dropped).
type Built = tokio::sync::watch::Receiver<Option<Value>>;

#[derive(Default)]
struct Flight {
    /// The project's last view and when it was built.
    cache: Option<(f64, Value)>,
    /// The build under way (`building`), by its number.
    running: Option<(u64, Built)>,
    /// A fresh read waiting for the running build to end, shared by every fresh read that comes
    /// meanwhile (`freshNext`, ACH-238), by its number.
    next: Option<(u64, Built)>,
}

/// server/work.ts `project(project, fresh)`'s sharing, per project id: the view kept for [`TTL_MS`],
/// one build at a time, a poll sharing the build under way, and the fresh reads that come during a
/// build sharing one more after it.
#[derive(Default)]
struct Flights {
    slots: std::sync::Mutex<HashMap<String, Flight>>,
    numbers: std::sync::atomic::AtomicU64,
}

/// Which of a flight's two places a read holds.
#[derive(Clone, Copy)]
enum Place {
    Running,
    Next,
}

/// Gives a place back if its read goes away before it ends (a dropped request): the reads waiting
/// on it see it closed and start over, and the next read finds nothing under way.
struct Held<'a> {
    flights: &'a Flights,
    id: &'a str,
    place: Place,
    number: u64,
}

impl Drop for Held<'_> {
    fn drop(&mut self) {
        self.flights.release(self.id, self.place, self.number);
    }
}

/// What a read does next.
enum Step {
    Done(Value),
    /// Share this build or queued read: its row, or start over if it went away.
    Share(Built),
    /// The first fresh read during a build: wait for the build, then read once more for all that asked meanwhile.
    Lead(Built, u64),
    Build(u64, tokio::sync::watch::Sender<Option<Value>>),
}

/// The row a build or a queued read ended with; None when it went away without one.
async fn ended(mut built: Built) -> Option<Value> {
    loop {
        if let Some(row) = built.borrow_and_update().clone() {
            return Some(row);
        }
        if built.changed().await.is_err() {
            return built.borrow().clone();
        }
    }
}

impl Flights {
    fn slots(&self) -> std::sync::MutexGuard<'_, HashMap<String, Flight>> {
        self.slots.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn release(&self, id: &str, place: Place, number: u64) {
        let mut slots = self.slots();
        let Some(flight) = slots.get_mut(id) else { return };
        let held = match place {
            Place::Running => &mut flight.running,
            Place::Next => &mut flight.next,
        };
        if held.as_ref().is_some_and(|(n, _)| *n == number) {
            *held = None;
        }
    }

    /// Forgets a project's kept view (after a cleanup changed what it shows).
    fn forget(&self, id: &str) {
        if let Some(flight) = self.slots().get_mut(id) {
            flight.cache = None;
        }
    }

    /// One project's row: kept, shared or built, as `project(project, fresh)` decides. `build` runs
    /// only when this read is the one that builds.
    async fn row<F, Fut>(&self, id: &str, fresh: bool, build: F) -> Value
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = Value>,
    {
        // The queued fresh read this one leads, once it does: the reads that came meanwhile wait on
        // it, and get whatever this read ends with, however many builds it has to wait out.
        let mut led: Option<(u64, tokio::sync::watch::Sender<Option<Value>>, Built)> = None;
        let row = loop {
            let step = {
                let mut slots = self.slots();
                let flight = slots.entry(id.to_string()).or_default();
                let channel = || (self.numbers.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1, tokio::sync::watch::channel(None));
                match (&flight.cache, &flight.running, &flight.next) {
                    (Some((at, row)), _, _) if !fresh && now_ms() - at < TTL_MS => Step::Done(row.clone()),
                    (_, Some((_, running)), _) if !fresh => Step::Share(running.clone()),
                    (_, Some(_), Some((_, queued))) => Step::Share(queued.clone()),
                    (_, Some((_, running)), None) => {
                        let running = running.clone();
                        let (number, _, waiting) = led.get_or_insert_with(|| {
                            let (number, (tx, rx)) = channel();
                            (number, tx, rx)
                        });
                        flight.next = Some((*number, waiting.clone()));
                        Step::Lead(running, *number)
                    }
                    (_, None, _) => {
                        let (number, (tx, rx)) = channel();
                        flight.running = Some((number, rx));
                        Step::Build(number, tx)
                    }
                }
            };
            match step {
                Step::Done(row) => break row,
                Step::Share(built) => match ended(built).await {
                    Some(row) => break row,
                    // The read it shared went away: decide again.
                    None => continue,
                },
                Step::Lead(running, number) => {
                    // `running.catch(() => undefined).then(() => { freshNext.delete(project.id); return
                    // this.project(project, true); })`: whether the build ended or went away, the
                    // place is given back and this read goes once more. A fresh read from then on
                    // queues anew, behind the build this one starts.
                    let held = Held { flights: self, id, place: Place::Next, number };
                    let _ = ended(running).await;
                    drop(held);
                }
                Step::Build(number, tx) => {
                    let _held = Held { flights: self, id, place: Place::Running, number };
                    let row = build().await;
                    if let Some(flight) = self.slots().get_mut(id) {
                        flight.cache = Some((now_ms(), row.clone()));
                        flight.running = None;
                    }
                    let _ = tx.send(Some(row.clone()));
                    break row;
                }
            }
        };
        if let Some((_, waiting, _)) = led {
            let _ = waiting.send(Some(row.clone()));
        }
        row
    }
}

pub struct WorkViewService {
    inner: Arc<Inner>,
}

struct Inner {
    links: Arc<IssueLinksService>,
    core: OnceLock<Arc<Runtime>>,
    /// The Work files' writer: one build, or one noted branch, at a time.
    state: tokio::sync::Mutex<State>,
    flights: Flights,
    /// server/work.ts `mergeVersions`: each project's merge version as its last good build found it.
    merge_versions: std::sync::Mutex<HashMap<String, String>>,
    /// One idle refresh at a time (issueLinks.ts `refreshing`).
    refreshing: std::sync::atomic::AtomicBool,
    /// How many project builds have started: each is dozens of Git reads, an idle refresh none.
    builds: std::sync::atomic::AtomicU64,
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
        WorkViewService { inner: Arc::new(Inner { links, core: OnceLock::new(), state: Default::default(), flights: Flights::default(), merge_versions: Default::default(), refreshing: Default::default(), builds: Default::default() }) }
    }
}

impl WorkViewService {
    /// What the minute tick calls (ACH-567): the idle issue-link refresh, started and not waited for.
    pub fn links_refresh(&self) -> Arc<dyn Fn(Arc<Runtime>) + Send + Sync> {
        let inner = self.inner.clone();
        Arc::new(move |core: Arc<Runtime>| {
            let inner = inner.clone();
            tokio::spawn(async move { inner.refresh_merges(&core).await });
        })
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
        self.flights.forget(&id);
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

        let mut rows = Vec::new();
        for p in &projects {
            let project = Project { id: s(p, "id").into(), name: p.get("name").cloned().unwrap_or(Value::Null), code: p.get("code").and_then(Value::as_str).map(str::to_string), path: s(p, "path").into() };
            let build = || async {
                self.builds.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                // Capture before the build: a concurrent merge must remain detectable on the next tick.
                let version = self.merge_version(&project);
                let mut state = self.state.lock().await;
                let writer = state.writer.get_or_insert_with(|| Writer::new(&core.data_dir));
                let mut writes = Writes { writer, known_ref: &known_ref };
                let (row, merges) = match work::project_view_live(&project, &facts, Some(&live), Some(&mut writes)).await {
                    Ok(built) => (built.row, built.merges),
                    Err(declined) => (error_row(&project, &declined.0), None),
                };
                // onMerges: the verified records, as the stores hold them, close their issues now.
                let mut applied = true;
                if let Some((root, hashes)) = merges {
                    let chosen: HashSet<&str> = hashes.iter().map(String::as_str).collect();
                    let mut records = writer.merges.list(&root).unwrap_or_default();
                    records.extend(writer.forwards.list(&root).unwrap_or_default());
                    records.retain(|r| r.get("hash").and_then(Value::as_str).is_some_and(|h| chosen.contains(h)));
                    if let Some(Err((_, message))) = self.links.local_merges(&project.id, &records).await {
                        eprintln!("[issue-links] Work's merges did not close their issues: {message}");
                        applied = false;
                    }
                }
                // A build whose merges could not close their issues (the issues' file did not save) is
                // not this version's last word: the next idle refresh builds again and retries.
                if applied && row.get("error").is_none_or(Value::is_null) {
                    self.merge_versions.lock().unwrap_or_else(|e| e.into_inner()).insert(project.id.clone(), version);
                }
                row
            };
            rows.push(self.flights.row(&project.id, fresh, build).await);
        }
        Ok(json!({ "projects": rows, "at": now_ms() as u64 }))
    }

    /// server/work.ts `mergeVersion(project)`, with the default branch the last view found.
    fn merge_version(&self, project: &Project) -> String {
        let default_branch = self.flights.slots().get(&project.id).and_then(|f| f.cache.as_ref()).and_then(|(_, row)| row.get("defaultBranch").and_then(Value::as_str).map(str::to_string));
        work::version::merge_version(&project.path, default_branch.as_deref())
    }

    /// issueLinks.ts `refresh()` with work.ts `refreshMerges` (ACH-567): the minute tick's check that
    /// main's merges have closed their issues. Only projects with an open issue are looked at, and one
    /// whose merge version is the last good build's is left alone, so an idle tick runs no Git. A
    /// changed one is built fresh, which hands its merges to the issue links (onMerges). A refresh
    /// that finds one under way does nothing; a failed read is retried next tick.
    pub async fn refresh_merges(&self, core: &Runtime) {
        use std::sync::atomic::Ordering;
        if self.refreshing.swap(true, Ordering::SeqCst) { return }
        struct Done<'a>(&'a std::sync::atomic::AtomicBool);
        impl Drop for Done<'_> { fn drop(&mut self) { self.0.store(false, Ordering::SeqCst); } }
        let _done = Done(&self.refreshing);
        let Some(issues) = self.links.open_issue_projects() else { return };
        let projects: Vec<Project> = {
            let store = core.store.lock().await;
            store.projects().filter(|p| issues.contains(s(p, "id"))).map(|p| Project { id: s(p, "id").into(), name: p.get("name").cloned().unwrap_or(Value::Null), code: p.get("code").and_then(Value::as_str).map(str::to_string), path: s(p, "path").into() }).collect()
        };
        for project in projects {
            let known = self.merge_versions.lock().unwrap_or_else(|e| e.into_inner()).get(&project.id).cloned();
            if known.as_deref() == Some(self.merge_version(&project).as_str()) { continue }
            // A build under way is waited for, not doubled (`building`); otherwise a fresh one.
            let building = self.flights.slots().get(&project.id).is_some_and(|f| f.running.is_some());
            let _ = self.view(core, Some(&project.id), !building).await;
        }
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

// tests/work.test.ts, ported (R14 final, ACH-561).
#[cfg(test)]
#[path = "work_ts_tests.rs"]
mod ts_tests;

#[cfg(test)]
#[path = "work_idle_links_tests.rs"]
mod idle_links_tests;

#[cfg(test)]
#[path = "work_view_tests.rs"]
mod tests;
