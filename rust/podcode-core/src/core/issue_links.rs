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

pub struct IssueLinks {
    pub mentions: RefMentions,
}

impl IssueLinks {
    pub fn new(transcripts: std::path::PathBuf) -> IssueLinks { IssueLinks { mentions: RefMentions::new(transcripts) } }

    /// codes(): ALL, the projects' codes and the codes of the issues' keys.
    fn codes(projects: &[LinkProject], issues: &[Value]) -> Vec<String> {
        let mut codes = vec!["ALL".to_string()];
        codes.extend(projects.iter().filter_map(|p| p.code.clone()).filter(|c| !c.is_empty()));
        for issue in issues {
            if let Some(key) = s(issue, "key") { codes.push(key[..key.rfind('-').unwrap_or(0)].to_string()); }
        }
        codes
    }

    /// index(projectId): each project (all, or the one given) that has an issue, its branch commits.
    async fn index(&mut self, projects: &[LinkProject], issues: &[Value], project_id: Option<Option<&str>>) {
        let chosen: Vec<&LinkProject> = projects
            .iter()
            .filter(|p| project_id.is_none_or(|id| id == Some(p.id.as_str())) && issues.iter().any(|i| s(i, "projectId") == Some(p.id.as_str())))
            .collect();
        for project in chosen {
            if let Some(default) = default_branch(Path::new(&project.path)).await {
                self.index_commits(project, &default, projects, issues).await;
            }
        }
    }

    /// indexCommits: the commits on each keyed branch past the default branch, at most 500 a branch.
    async fn index_commits(&mut self, project: &LinkProject, default_branch: &str, projects: &[LinkProject], all: &[Value]) {
        let codes = Self::codes(projects, all);
        let keys_of = |text: &str| issue_keys_in(text, Some(&codes));
        let issues: Vec<&Value> = all.iter().filter(|i| s(i, "projectId") == Some(project.id.as_str())).collect();
        let cwd = Path::new(&project.path);
        let Ok(heads) = git::read(&["for-each-ref", "--format=%(refname:strip=2)%1f%(objectname)", "refs/heads/"], cwd).await else { return };
        if !heads.ok { return; }
        let mut tips: indexmap::IndexMap<String, String> = indexmap::IndexMap::new();
        for line in heads.out.split('\n') {
            let mut parts = line.split('\u{1f}');
            let (Some(name), Some(hash)) = (parts.next(), parts.next()) else { continue };
            if !name.is_empty() && hex40(hash) { tips.insert(name.to_string(), hash.to_string()); }
        }
        let mut selected: Vec<String> = Vec::new();
        for branch in tips.keys().cloned().chain(issues.iter().filter_map(|i| s(i, "branch").filter(|b| !b.is_empty()).map(str::to_string))) {
            if !selected.contains(&branch) { selected.push(branch); }
        }
        let mut commits: indexmap::IndexMap<String, RefCommit> = indexmap::IndexMap::new();
        for branch in selected {
            let keys: Vec<String> = issues
                .iter()
                .filter(|i| s(i, "branch") == Some(branch.as_str()) || s(i, "key").is_some_and(|k| keys_of(&branch).iter().any(|b| b == k)))
                .filter_map(|i| s(i, "key").map(str::to_string))
                .collect();
            let (Some(tip), Some(base)) = (tips.get(&branch), tips.get(default_branch)) else { continue };
            if keys.is_empty() { continue; }
            let Ok(log) = git::read(&["log", "-500", "--format=%H%x1f%ct%x1f%an%x1f%B%x1e", tip, "--not", base], cwd).await else { continue };
            if !log.ok { continue; }
            for raw in log.out.split('\u{1e}') {
                let fields: Vec<&str> = js_trim(raw).split('\u{1f}').collect();
                let (hash, at) = (fields.first().copied().unwrap_or(""), fields.get(1).copied().unwrap_or(""));
                // Number(at): "" is 0, as in TypeScript.
                let at_n = if js_trim(at).is_empty() { Some(0.0) } else { js_trim(at).parse::<f64>().ok() };
                let (true, Some(at_n)) = (hex40(hash), at_n.filter(|n| n.is_finite())) else { continue };
                let author = fields.get(2).copied().unwrap_or("").to_string();
                let text = fields.get(3..).map(|b| b.join("\u{1f}")).unwrap_or_default();
                let mut issue_keys: Vec<String> = commits.get(hash).map(|c| c.issue_keys.clone()).unwrap_or_default();
                for k in keys.iter().cloned().chain(keys_of(&text)) {
                    if !issue_keys.contains(&k) { issue_keys.push(k); }
                }
                let row = RefCommit { project_id: project.id.clone(), hash: hash.to_string(), branch: branch.clone(), text, author, at: at_n * 1000.0, issue_keys };
                // Map.set on a known hash keeps its place.
                commits.insert(hash.to_string(), row);
            }
        }
        self.mentions.set_commits(&project.id, commits.into_values().collect());
    }

    /// GET /api/issues/:issueId/decisions.
    pub async fn decisions(&mut self, src: &Sources, projects: &[LinkProject], issues: &[Value], kinds: &HashMap<String, char>, id: &str) -> Answer {
        let Some(issue) = issues.iter().find(|i| s(i, "id") == Some(id) || s(i, "key") == Some(id)) else {
            return Err((404, "No issue with that id or key.".into()));
        };
        self.index(projects, issues, Some(s(issue, "projectId"))).await;
        let reference = issue_ref(issue);
        let decisions: Vec<Value> = self
            .mentions
            .issue_decisions(src, &reference)
            .into_iter()
            .filter(|(id, _)| kinds.get(id) == Some(&'D'))
            .map(|(id, citations)| json!({ "id": id, "citations": citations }))
            .collect();
        Ok(json!({ "issueId": issue.get("id").cloned().unwrap_or(Value::Null), "key": issue.get("key").cloned().unwrap_or(Value::Null), "decisions": decisions }))
    }

    /// GET /api/refs/:id/issues (and /api/notes/:id/issues): the issues whose work cites a decision.
    pub async fn issues_for_decision(&mut self, src: &Sources, projects: &[LinkProject], issues: &[Value], kinds: &HashMap<String, char>, raw: &str) -> Answer {
        let Some((id, _, 'D')) = podcode_core::refs::id(raw) else { return Err((400, "Give a decision id such as ACH-D7.".into())) };
        if !kinds.contains_key(&id) { return Err((404, format!("There is no decision {id}."))); }
        self.index(projects, issues, None).await;
        let mut out = Vec::new();
        for issue in issues {
            let reference = issue_ref(issue);
            if let Some((_, citations)) = self.mentions.issue_decisions(src, &reference).into_iter().find(|(d, _)| *d == id) {
                out.push(json!({ "issueId": issue.get("id").cloned().unwrap_or(Value::Null), "key": issue.get("key").cloned().unwrap_or(Value::Null), "title": issue.get("title").cloned().unwrap_or(Value::Null), "citations": citations }));
            }
        }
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
    full(status, "application/json; charset=utf-8", body.to_string())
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

type Route = fn(Arc<tokio::sync::Mutex<Option<IssueLinks>>>, Arc<Runtime>, Vec<Value>, String) -> std::pin::Pin<Box<dyn std::future::Future<Output = Answer> + Send>>;

impl IssueLinksService {
    fn route(&self, router: &mut CoreRouter, pattern: &str, param: &'static str, op: Route) -> Result<(), String> {
        let (core, issues, links) = (self.core.clone(), self.issues.clone(), self.links.clone());
        let handler: Handler = Arc::new(move |r: CoreRequest| {
            let (core, issues, links) = (core.clone(), issues.clone(), links.clone());
            Box::pin(async move {
                let (Some(core), Some(store)) = (core.get().cloned(), issues.issues()) else { return super::router::not_ported() };
                let list = match store.store.issues() {
                    Ok(list) => list.into_iter().map(Value::Object).collect(),
                    Err(e) => return json_answer(Err((e.status, e.message))),
                };
                let id = r.params.get(param).cloned().unwrap_or_default();
                json_answer(op(links, core, list, id).await)
            })
        });
        router.register(Method::GET, pattern, handler)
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
        let _ = self.core.set(core);
    }
}

#[cfg(test)]
#[path = "issue_links_tests.rs"]
mod tests;
