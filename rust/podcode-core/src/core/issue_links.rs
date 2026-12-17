//! server/issueLinks.ts, its read half (ACH-377, R11-15): which decisions an issue's work cites, and
//! which issues cite a decision, as core routes under core=rust:
//! - GET /api/issues/:issueId/decisions
//! - GET /api/refs/:id/issues and GET /api/notes/:id/issues
//!
//! The evidence is RefMentions' ([`super::ref_mentions`]): chats, posts and messages, plus each keyed
//! branch's commit messages, read with git the way Work reads (`work::git::read`).
//!
//! Not here: the write half (`localMerges` and `githubMerges`, which close an issue when its branch
//! or PR merges) is no route and is its own slice; until it lands no merge records reach the index,
//! so commits are read from branch tips only. Work's in-progress list is not consulted either: every
//! local branch head is scanned already, so it only changes which branch a commit on two keyed
//! branches is credited to.
use super::ref_mentions::{IssueRef, RefCommit, RefMentions, Sources};
use super::router::{CoreRequest, CoreRouter, Handler};
use super::runtime::{Runtime, Service};
use crate::proxy::{full, Body};
use crate::state::js::trim as js_trim;
use crate::state::texts::issue_keys_in;
use crate::work::git;
use hyper::{Method, Response, StatusCode};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, OnceLock};

/// A project as the links read it: its id, folder and code.
#[derive(Clone, Debug)]
pub struct LinkProject {
    pub id: String,
    pub path: String,
    pub code: Option<String>,
}

/// An answer, or TS's refusal (status and words).
pub type Answer = Result<Value, (u16, String)>;

fn s<'a>(v: &'a Value, key: &str) -> Option<&'a str> { v.get(key).and_then(Value::as_str) }

fn hex40(s: &str) -> bool { s.len() == 40 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) }

/// A branch's commits past its base, as git log gave them: hash, time (s), author, message.
type Rows = Vec<(String, f64, String, String)>;

pub struct IssueLinks {
    pub mentions: RefMentions,
    transcripts: std::path::PathBuf,
    /// Each keyed branch's commits by its immutable range (project, folder, tip, base), as TypeScript's
    /// commitCache keeps them; a project keeps only the ranges its last index read (ACH-377).
    commit_cache: HashMap<String, Rows>,
    /// How many `git log` runs indexing has made (tests).
    pub git_logs: usize,
    /// Work's verified merge records by project, as localMerges keeps them: each merge's own commits
    /// are read for the decisions index too (ACH-386).
    records: HashMap<String, Vec<Value>>,
}

impl IssueLinks {
    pub fn new(transcripts: std::path::PathBuf) -> IssueLinks {
        IssueLinks { mentions: RefMentions::new(transcripts.clone()), transcripts, commit_cache: HashMap::new(), git_logs: 0, records: HashMap::new() }
    }

    /// Runs `f` on the mentions off the core's one runtime thread (main.rs runs tokio current_thread):
    /// reading the transcripts and the evidence is file and CPU work that would stall every route
    /// meanwhile (ACH-377). None when it panicked; the mentions then start over.
    async fn off_thread<T: Send + 'static>(&mut self, f: impl FnOnce(&mut RefMentions) -> T + Send + 'static) -> Option<T> {
        let mut mentions = std::mem::replace(&mut self.mentions, RefMentions::new(self.transcripts.clone()));
        match tokio::task::spawn_blocking(move || { let out = f(&mut mentions); (mentions, out) }).await {
            Ok((mentions, out)) => { self.mentions = mentions; Some(out) }
            Err(_) => None,
        }
    }

    /// localMerges' `this.records.set(project.id, records)`.
    pub fn set_records(&mut self, project_id: &str, records: Vec<Value>) { self.records.insert(project_id.to_string(), records); }

    /// codes(): ALL, the projects' codes and the codes of the issues' keys.
    fn codes(projects: &[LinkProject], issues: &[Value]) -> Vec<String> {
        // issue_keys_in normalizes every supplied code for every commit. Keep just one
        // copy per code even when thousands of issues belong to the same project.
        let mut codes = indexmap::IndexSet::from(["ALL"]);
        codes.extend(projects.iter().filter_map(|p| p.code.as_deref()).filter(|c| !c.is_empty()));
        codes.extend(issues.iter().filter_map(|i| s(i, "key")?.rsplit_once('-').map(|(code, _)| code)));
        codes.into_iter().map(str::to_owned).collect()
    }

    /// index(projectId): each project (all, or the one given) that has an issue, its branch commits.
    async fn index(&mut self, projects: &[LinkProject], issues: &[Value], project_id: Option<Option<&str>>) {
        let chosen: Vec<&LinkProject> = projects
            .iter()
            .filter(|p| project_id.is_none_or(|id| id == Some(p.id.as_str())) && issues.iter().any(|i| s(i, "projectId") == Some(p.id.as_str())))
            .collect();
        for project in chosen {
            if let Some(default) = default_branch(Path::new(&project.path)).await {
                self.index_commits(project, &default, projects, issues, git::read).await;
            }
        }
    }

    /// indexCommits: the commits on each keyed branch past the default branch, at most 500 a branch.
    async fn index_commits(
        &mut self, project: &LinkProject, default_branch: &str, projects: &[LinkProject], all: &[Value],
        mut read: impl AsyncFnMut(&[&str], &Path) -> Result<git::GitResult, git::Abort>,
    ) {
        let codes = Self::codes(projects, all);
        let keys_of = |text: &str| issue_keys_in(text, Some(&codes));
        let issues: Vec<_> = all.iter()
            .filter(|i| s(i, "projectId") == Some(project.id.as_str()))
            .map(|i| (s(i, "branch"), s(i, "key")))
            .collect();
        let cwd = Path::new(&project.path);
        let Ok(heads) = read(&["for-each-ref", "--format=%(refname:strip=2)%1f%(objectname)", "refs/heads/"], cwd).await else { return };
        if !heads.ok { return; }
        let mut tips: indexmap::IndexMap<String, String> = indexmap::IndexMap::new();
        for line in heads.out.split('\n') {
            let mut parts = line.split('\u{1f}');
            let (Some(name), Some(hash)) = (parts.next(), parts.next()) else { continue };
            if !name.is_empty() && hex40(hash) { tips.insert(name.to_string(), hash.to_string()); }
        }
        let mut selected: Vec<String> = Vec::new();
        for branch in tips.keys().cloned().chain(issues.iter().filter_map(|(branch, _)| branch.filter(|b| !b.is_empty()).map(str::to_string))) {
            if !selected.contains(&branch) { selected.push(branch); }
        }
        let mut commits: indexmap::IndexMap<String, RefCommit> = indexmap::IndexMap::new();
        let prefix = format!("{}\u{1f}{}\u{1f}", project.id, project.path);
        let mut used: std::collections::HashSet<String> = std::collections::HashSet::new();
        let keys_for = |branch: &str| -> Vec<String> {
            let named = keys_of(branch);
            issues
                .iter()
                .filter_map(|&(assigned, key)| {
                    let key = key?;
                    (assigned == Some(branch) || named.iter().any(|b| b == key)).then(|| key.to_owned())
                })
                .collect()
        };
        // Each keyed branch past the default branch, then each of Work's merge records, tip past its
        // parent, in that order (indexCommits' two loops).
        let mut ranges: Vec<(String, String, String, Vec<String>)> = Vec::new();
        for branch in selected {
            let keys = keys_for(&branch);
            let (Some(tip), Some(base)) = (tips.get(&branch), tips.get(default_branch)) else { continue };
            if keys.is_empty() { continue; }
            ranges.push((branch, tip.clone(), base.clone(), keys));
        }
        for record in self.records.get(&project.id).cloned().unwrap_or_default() {
            let branch = s(&record, "branch").unwrap_or("").to_string();
            let keys = keys_for(&branch);
            let (tip, parent) = (s(&record, "tip").unwrap_or("").to_string(), s(&record, "parent").unwrap_or("").to_string());
            if !keys.is_empty() && hex40(&tip) && hex40(&parent) { ranges.push((branch, tip, parent, keys)); }
        }
        for (branch, tip, base, keys) in ranges {
            let (tip, base) = (tip.as_str(), base.as_str());
            // Both ends are hashes read together: a range never changes, so its rows are read once.
            let range = format!("{prefix}{tip}\u{1f}{base}");
            used.insert(range.clone());
            if !self.commit_cache.contains_key(&range) {
                self.git_logs += 1;
                let Ok(log) = read(&["log", "-500", "--format=%H%x1f%ct%x1f%an%x1f%B%x1e", tip, "--not", base], cwd).await else { continue };
                // A failed read is never cached.
                if !log.ok { continue; }
                let mut rows: Rows = Vec::new();
                for raw in log.out.split('\u{1e}') {
                    let fields: Vec<&str> = js_trim(raw).split('\u{1f}').collect();
                    let (hash, at) = (fields.first().copied().unwrap_or(""), fields.get(1).copied().unwrap_or(""));
                    // Number(at): "" is 0, as in TypeScript.
                    let at_n = if js_trim(at).is_empty() { Some(0.0) } else { js_trim(at).parse::<f64>().ok() };
                    let (true, Some(at_n)) = (hex40(hash), at_n.filter(|n| n.is_finite())) else { continue };
                    rows.push((hash.to_string(), at_n, fields.get(2).copied().unwrap_or("").to_string(), fields.get(3..).map(|b| b.join("\u{1f}")).unwrap_or_default()));
                }
                self.commit_cache.insert(range.clone(), rows);
            }
            for (hash, at_n, author, text) in self.commit_cache.get(&range).cloned().unwrap_or_default() {
                let (hash, at_n) = (hash.as_str(), at_n);
                let mut issue_keys: Vec<String> = commits.get(hash).map(|c| c.issue_keys.clone()).unwrap_or_default();
                for k in keys.iter().cloned().chain(keys_of(&text)) {
                    if !issue_keys.contains(&k) { issue_keys.push(k); }
                }
                let row = RefCommit { project_id: project.id.clone(), hash: hash.to_string(), branch: branch.clone(), text, author, at: at_n * 1000.0, issue_keys };
                // Map.set on a known hash keeps its place.
                commits.insert(hash.to_string(), row);
            }
        }
        // Ranges this project no longer has (a moved tip or base) go; the others' stay.
        self.commit_cache.retain(|range, _| !range.starts_with(&prefix) || used.contains(range));
        self.mentions.set_commits(&project.id, commits.into_values().collect());
    }

    /// GET /api/issues/:issueId/decisions.
    pub async fn decisions(&mut self, src: &Sources, projects: &[LinkProject], issues: &[Value], kinds: &HashMap<String, char>, id: &str) -> Answer {
        let Some(issue) = issues.iter().find(|i| s(i, "id") == Some(id) || s(i, "key") == Some(id)) else {
            return Err((404, "No issue with that id or key.".into()));
        };
        self.index(projects, issues, Some(s(issue, "projectId"))).await;
        let (src, owned, kinds) = (src.clone(), issue.clone(), kinds.clone());
        let decisions: Vec<Value> = self
            .off_thread(move |mentions| {
                mentions
                    .issue_decisions(&src, &issue_ref(&owned))
                    .into_iter()
                    .filter(|(id, _)| kinds.get(id) == Some(&'D'))
                    .map(|(id, citations)| json!({ "id": id, "citations": citations }))
                    .collect()
            })
            .await
            .ok_or((500, "Reading the citations failed.".to_string()))?;
        Ok(json!({ "issueId": issue.get("id").cloned().unwrap_or(Value::Null), "key": issue.get("key").cloned().unwrap_or(Value::Null), "decisions": decisions }))
    }

    /// GET /api/refs/:id/issues (and /api/notes/:id/issues): the issues whose work cites a decision.
    pub async fn issues_for_decision(&mut self, src: &Sources, projects: &[LinkProject], issues: &[Value], kinds: &HashMap<String, char>, raw: &str) -> Answer {
        let Some((id, _, 'D')) = podcode_core::refs::id(raw) else { return Err((400, "Give a decision id such as ACH-D7.".into())) };
        if !kinds.contains_key(&id) { return Err((404, format!("There is no decision {id}."))); }
        self.index(projects, issues, None).await;
        // The evidence once for every issue, not once per issue: that was ACH-404's stall (ACH-377).
        let (src, issues, wanted) = (src.clone(), issues.to_vec(), id.clone());
        let out: Vec<Value> = self
            .off_thread(move |mentions| {
                let evidence = mentions.evidence(&src);
                issues
                    .iter()
                    .filter_map(|issue| {
                        let (_, citations) = mentions.issue_decisions_in(&evidence, &issue_ref(issue)).into_iter().find(|(d, _)| *d == wanted)?;
                        Some(json!({ "issueId": issue.get("id").cloned().unwrap_or(Value::Null), "key": issue.get("key").cloned().unwrap_or(Value::Null), "title": issue.get("title").cloned().unwrap_or(Value::Null), "citations": citations }))
                    })
                    .collect()
            })
            .await
            .ok_or((500, "Reading the citations failed.".to_string()))?;
        Ok(json!({ "id": id, "issues": out }))
    }
}

fn issue_ref(issue: &Value) -> IssueRef<'_> {
    IssueRef { key: s(issue, "key").unwrap_or(""), project_id: s(issue, "projectId"), delegation_id: s(issue, "delegationId") }
}

/// Work's default branch (work/mod.rs facts): origin/HEAD's, else main, else master, else the
/// checked-out branch, else main. None when the folder is not in a git repository.
pub async fn default_branch(cwd: &Path) -> Option<String> {
    let ok = |args: &'static [&'static str]| async move { git::read(args, cwd).await.ok() };
    let top = ok(&["rev-parse", "--show-toplevel"]).await?;
    if !top.ok { return None; }
    let root = std::path::PathBuf::from(js_trim(&top.out));
    let read = |args: Vec<String>| { let root = root.clone(); async move { git::read(&args.iter().map(String::as_str).collect::<Vec<_>>(), &root).await.ok() } };
    let mut branch = String::new();
    if let Some(head) = read(vec!["symbolic-ref".into(), "--quiet".into(), "--short".into(), "refs/remotes/origin/HEAD".into()]).await {
        let name = js_trim(&head.out);
        if head.ok && !name.is_empty() { branch = name.strip_prefix("origin/").unwrap_or(name).to_string(); }
    }
    for name in [branch.clone(), "main".into(), "master".into()] {
        if !name.is_empty() && read(vec!["rev-parse".into(), "--verify".into(), "--quiet".into(), format!("refs/heads/{name}")]).await.is_some_and(|r| r.ok) {
            return Some(name);
        }
    }
    let current = read(vec!["symbolic-ref".into(), "--quiet".into(), "--short".into(), "HEAD".into()]).await?;
    let name = js_trim(&current.out);
    Some(if name.is_empty() { "main".into() } else { name.to_string() })
}

// ---- the service ------------------------------------------------------------------------------------

/// The three routes, over the core's Store, the issues service's store and the notes and decisions.
pub struct IssueLinksService {
    issues: Arc<super::issues::IssuesService>,
    core: Arc<OnceLock<Arc<Runtime>>>,
    links: Arc<tokio::sync::Mutex<Option<IssueLinks>>>,
}

impl IssueLinksService {
    pub fn new(issues: Arc<super::issues::IssuesService>) -> IssueLinksService {
        IssueLinksService { issues, core: Arc::default(), links: Arc::default() }
    }
}

fn json_answer(answer: Answer) -> Response<Body> {
    let (status, body) = match answer {
        Ok(v) => (StatusCode::OK, v),
        Err((code, message)) => (StatusCode::from_u16(code).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR), json!({ "error": message })),
    };
    full(status, "application/json; charset=utf-8", podcode_core::js::answer_json(&body))
}

/// What the routes read, taken from the Store under its lock.
async fn gather(core: &Runtime) -> (Sources, Vec<LinkProject>, Vec<Value>) {
    let store = core.store.lock().await;
    let projects: Vec<LinkProject> = store
        .projects()
        .filter_map(|p| Some(LinkProject { id: s(p, "id")?.to_string(), path: s(p, "path").unwrap_or("").to_string(), code: s(p, "code").map(str::to_string) }))
        .collect();
    let live: Vec<Value> = store.projects().cloned().collect();
    let channels: HashMap<String, String> = store.channels().filter_map(|c| Some((s(c, "id")?.to_string(), s(c, "name").unwrap_or("").to_string()))).collect();
    let sources = Sources {
        agent_names: store.agents().filter_map(|a| Some((s(a, "id")?.to_string(), s(a, "name").unwrap_or("").to_string()))).collect(),
        project_codes: projects.iter().filter_map(|p| p.code.clone()).filter(|c| !c.is_empty()).collect(),
        messages: store.messages().to_vec(),
        posts: store.posts_by_channel().map(|(id, posts)| (id.clone(), channels.get(id).cloned(), posts.clone())).collect(),
    };
    (sources, projects, live)
}

/// Materialize the issue file once per route. Neither the branch nor the commit
/// loop can re-read the store, even when a request spans several projects.
fn issue_snapshot(
    read: impl FnOnce() -> Result<Vec<podcode_core::superstore::Issue>, podcode_core::superstore::StoreError>,
) -> Result<Vec<Value>, (u16, String)> {
    read().map(|rows| rows.into_iter().map(Value::Object).collect()).map_err(|e| (e.status, e.message))
}

type Route = fn(Arc<tokio::sync::Mutex<Option<IssueLinks>>>, Arc<Runtime>, Vec<Value>, String) -> std::pin::Pin<Box<dyn std::future::Future<Output = Answer> + Send>>;

impl IssueLinksService {
    fn route(&self, router: &mut CoreRouter, pattern: &str, param: &'static str, op: Route) -> Result<(), String> {
        let (core, issues, links) = (self.core.clone(), self.issues.clone(), self.links.clone());
        let handler: Handler = Arc::new(move |r: CoreRequest| {
            let (core, issues, links) = (core.clone(), issues.clone(), links.clone());
            Box::pin(async move {
                let (Some(core), Some(store)) = (core.get().cloned(), issues.issues()) else { return super::router::not_ported() };
                let list = match issue_snapshot(|| store.store.issues()) {
                    Ok(list) => list,
                    Err(e) => return json_answer(Err(e)),
                };
                let id = r.params.get(param).cloned().unwrap_or_default();
                json_answer(op(links, core, list, id).await)
            })
        });
        router.register(Method::GET, pattern, handler)
    }
}

/// Where Work's verified merge records reach the core under core=rust: TypeScript, which writes them,
/// sends them from its onMerges (ACH-386).
pub const ISSUE_MERGES: &str = "/api/core/issue-merges";

fn now_ms() -> f64 { std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0) }

/// The projects' codes, from the core's Store.
async fn project_codes(core: &Runtime) -> Vec<String> {
    core.store.lock().await.projects().filter_map(|p| s(p, "code").map(str::to_string)).collect()
}

impl IssueLinksService {
    /// githubMerges(prs): merged pull requests close the issues they name; for the PR reads under
    /// core=rust (ACH-402). Publishes the issues when it logged a merge. None before the core started.
    pub async fn github_merges(&self, prs: &[Value]) -> Option<Result<super::merge_closes::Merged, podcode_core::superstore::StoreError>> {
        let (core, issues) = (self.core.get().cloned()?, self.issues.issues()?);
        let codes = project_codes(&core).await;
        let merged = super::merge_closes::github_merges(&issues.store, prs, &codes, now_ms());
        if merged.as_ref().is_ok_and(|m| m.observed > 0) { let _ = issues.publish(&core).await; }
        Some(merged)
    }

    /// The ids of the projects that have an open issue: the only ones the idle refresh looks at
    /// (issueLinks.ts refresh). None before the issues are up.
    pub fn open_issue_projects(&self) -> Option<std::collections::HashSet<String>> {
        let issues = self.issues.issues()?.store.issues().ok()?;
        Some(issues.iter().filter(|i| !matches!(i.get("status").and_then(Value::as_str), Some("done" | "canceled"))).filter_map(|i| i.get("projectId").and_then(Value::as_str).map(str::to_string)).collect())
    }

    /// onMerges under core=rust, from the core's own Work build (ACH-457): as POST /api/core/issue-merges
    /// takes them. None before the core started.
    pub async fn local_merges(&self, project_id: &str, records: &[Value]) -> Option<Answer> {
        let (core, store) = (self.core.get().cloned()?, self.issues.issues()?);
        Some(local_merges(&core, &store, &self.links, project_id, records).await)
    }

    /// POST /api/core/issue-merges: { projectId, records } from TypeScript's onMerges. The records go
    /// to the decisions index, and each merge closes the issues it names (localMerges); the answer is
    /// how many it closed.
    fn merges_route(&self, router: &mut CoreRouter) -> Result<(), String> {
        let (core, issues, links) = (self.core.clone(), self.issues.clone(), self.links.clone());
        let handler: Handler = Arc::new(move |r: CoreRequest| {
            let (core, issues, links) = (core.clone(), issues.clone(), links.clone());
            Box::pin(async move {
                let (Some(core), Some(store)) = (core.get().cloned(), issues.issues()) else { return super::router::not_ported() };
                use http_body_util::BodyExt;
                let Ok(bytes) = http_body_util::Limited::new(r.req.into_body(), 32 * 1024 * 1024).collect().await.map(|c| c.to_bytes()) else {
                    return json_answer(Err((413, "That upload is too large.".into())));
                };
                let body: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
                let (Some(project_id), Some(records)) = (s(&body, "projectId").filter(|p| !p.is_empty()), body.get("records").and_then(Value::as_array)) else {
                    return json_answer(Err((400, "Give a project id and its merge records.".into())));
                };
                json_answer(local_merges(&core, &store, &links, project_id, records).await)
            })
        });
        router.register(Method::POST, ISSUE_MERGES, handler)
    }
}

/// localMerges(project, records): the records go to the decisions index, and each merge closes the
/// issues it names; the answer is how many it closed. Publishes the issues when one closed.
async fn local_merges(core: &Arc<Runtime>, store: &Arc<super::issues::Issues>, links: &tokio::sync::Mutex<Option<IssueLinks>>, project_id: &str, records: &[Value]) -> Answer {
    {
        let mut guard = links.lock().await;
        guard.get_or_insert_with(|| IssueLinks::new(core.data_dir.join("transcripts"))).set_records(project_id, records.to_vec());
    }
    let codes = project_codes(core).await;
    match super::merge_closes::local_merges(&store.store, project_id, records, &codes, now_ms()) {
        Ok(merged) => {
            if merged.observed > 0 { let _ = store.publish(core).await; }
            Ok(json!({ "changed": merged.changed }))
        }
        Err(e) => Err((e.status, e.message)),
    }
}

/// The notes and decisions' kinds, by id, as ProjectRefs.get gives them.
fn kinds(core: &Runtime, live: &[Value]) -> HashMap<String, char> {
    podcode_core::refs::Reader::load(&core.data_dir.join("projects"), live)
        .map(|r| r.entries.iter().map(|e| (e.id.clone(), e.kind)).collect())
        .unwrap_or_default()
}

impl Service for IssueLinksService {
    fn name(&self) -> &'static str { "issue-links" }

    fn routes(&self, router: &mut CoreRouter) -> Result<(), String> {
        self.merges_route(router)?;
        self.route(router, "/api/issues/:issueId/decisions", "issueId", |links, core, issues, id| {
            Box::pin(async move {
                let (src, projects, live) = gather(&core).await;
                let kinds = kinds(&core, &live);
                let mut guard = links.lock().await;
                let links = guard.get_or_insert_with(|| IssueLinks::new(core.data_dir.join("transcripts")));
                links.decisions(&src, &projects, &issues, &kinds, &id).await
            })
        })?;
        for pattern in ["/api/refs/:id/issues", "/api/notes/:id/issues"] {
            self.route(router, pattern, "id", |links, core, issues, raw| {
                Box::pin(async move {
                    let (src, projects, live) = gather(&core).await;
                    let kinds = kinds(&core, &live);
                    let mut guard = links.lock().await;
                    let links = guard.get_or_insert_with(|| IssueLinks::new(core.data_dir.join("transcripts")));
                    links.issues_for_decision(&src, &projects, &issues, &kinds, &raw).await
                })
            })?;
        }
        Ok(())
    }

    fn start(&self, core: Arc<Runtime>) {
        let _ = self.core.set(core.clone());
        // manager.ts prs onRead: a PR list read without an error closes the issues its merged pull
        // requests name (githubMerges, ACH-386), before the list is answered, as TypeScript does it.
        let issues = self.issues.clone();
        let weak = Arc::downgrade(&core);
        core.set_github_merges(Arc::new(move |list: &Value| {
            let (Some(core), Some(store)) = (weak.upgrade(), issues.issues()) else { return Ok(()) };
            let prs = list["pullRequests"].as_array().cloned().unwrap_or_default();
            // The projects' codes when the Store is free; without them the issues' own keys still carry
            // every code a merge can name an issue by, so the closes are the same.
            let codes: Vec<String> = core.store.try_lock().map(|s| s.projects().filter_map(|p| p.get("code").and_then(Value::as_str).map(str::to_string)).collect()).unwrap_or_default();
            match super::merge_closes::github_merges(&store.store, &prs, &codes, now_ms()) {
                Ok(merged) if merged.observed > 0 => {
                    if let Ok(runtime) = tokio::runtime::Handle::try_current() {
                        runtime.spawn(async move { let _ = store.publish(&core).await; });
                    }
                }
                Ok(_) => {}
                Err(e) => return Err(e.message),
            }
            Ok(())
        }));
    }
}

#[cfg(test)]
#[path = "issue_links_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "decision_issues_tests.rs"]
mod decision_issues_tests;

#[cfg(test)]
#[path = "issue_index_tests.rs"]
mod issue_index_tests;

#[cfg(test)] #[path = "../r14_g_o_tests/links_cache.rs"] mod r14_g_o_links_cache;
