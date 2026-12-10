//! The "process" family (ACH-268, R9 of docs/rust-migration/PLAN.md), R9a: the force-push guard. With
//! rust.json's `front` and `families.process` on Rust, podcode-core owns `<data dir>/git-hooks/` and the
//! one-time force-push tokens (pushguard.rs); TypeScript only points agents at the folder.
//!
//!   POST /__core/push-guard/check     {url, realGit, mergeLock}: write the guard (the first time) or put
//!                                      back what changed; `{restored}`. TypeScript calls it before every
//!                                      agent turn, with the URL the hooks ask (PODCODE_PUBLIC_PORT), the git
//!                                      it found and whether it has the merge-lock script, so the files are
//!                                      byte for byte the ones it would write.
//!   POST /__core/push-guard/override  {branch, remotes}: a token for one approved force-push (take_action)
//!   POST /__core/push-guard/redeem    {token, refs, remote}: the pre-push asking about a token
//!   POST /api/push-guard/check|redeem the same, as the hooks call them
//!
//! The hooks carry no user key. The front door hands this family their calls anyway: it proves them
//! itself (`checks_caller`, ACH-312), with TypeScript's guards for these open routes, a local Host (the
//! front door's `caller_gate`) and no Origin but the page's own. Anything it cannot prove goes back to
//! TypeScript, which refuses it, or, without a core that has the key, passes the hooks' calls on here
//! over the keyed /__core/ routes. run_check's executor is here too (R9b-1, ACH-310): TypeScript keeps
//! the tool's entry point and asks POST /__core/process/run-check. merge_issue and review_sandbox stay
//! TypeScript's for now (ACH-406, ACH-407).

use crate::family::{Context, Family, Reply};
use crate::proxy::{full, Body};
use crate::pushguard::{find_real_git, Guard};
use http_body_util::BodyExt;
use hyper::{body::Incoming, Method, Request, Response, StatusCode};
use serde_json::{json, Value};
use std::sync::Mutex;

/// The largest body read: these are a few hundred bytes.
const BODY_LIMIT: usize = 64 * 1024;

#[derive(Debug, PartialEq)]
enum Route {
    Check,
    Redeem,
    Override,
    /// run_check's executor (ACH-310): TypeScript keeps the tool's entry point and asks this.
    RunCheck,
    /// The restart worker's start (ACH-408): launchRestartWorker.
    RestartStart,
    /// merge_issue's executor (ACH-406): start a merge, and how one stands.
    MergeStart,
    MergeStatus,
    /// review_sandbox's executor (ACH-407): start a sandbox run, and how one stands.
    SandboxStart,
    SandboxStatus,
}

/// As Express routes them here: case-sensitive (server/app.ts sets it), one trailing slash allowed.
fn route(method: &Method, path: &str) -> Option<Route> {
    if *method != Method::POST {
        return None;
    }
    match path.strip_suffix('/').unwrap_or(path) {
        "/api/push-guard/check" | "/__core/push-guard/check" => Some(Route::Check),
        "/api/push-guard/redeem" | "/__core/push-guard/redeem" => Some(Route::Redeem),
        "/__core/push-guard/override" => Some(Route::Override),
        "/__core/process/run-check" => Some(Route::RunCheck),
        "/__core/process/restart-slot/start" => Some(Route::RestartStart),
        "/__core/process/merge/start" => Some(Route::MergeStart),
        "/__core/process/merge/status" => Some(Route::MergeStatus),
        "/__core/process/sandbox/start" => Some(Route::SandboxStart),
        "/__core/process/sandbox/status" => Some(Route::SandboxStatus),
        _ => None,
    }
}

/// POST /__core/process/run-check (ACH-310), keyed: `{cwd, command, ref?, count?, stat?, scripts}`,
/// the folder and the options TypeScript's manager settled (the project, the caller's worktree, Full
/// access for npm scripts). 200: runCheck's result; 403: its refusal (CheckError); 400: no folder.
async fn run_check(body: &Value) -> Response<Body> {
    let cwd = body.get("cwd").and_then(Value::as_str).map(std::path::Path::new).filter(|p| p.is_absolute() && p.is_dir());
    let (Some(cwd), Some(command)) = (cwd, body.get("command").and_then(Value::as_str)) else {
        return json_response(StatusCode::BAD_REQUEST, &json!({ "error": "Give the folder and the check." }));
    };
    let options = crate::run_check::Options {
        r#ref: body.get("ref").and_then(Value::as_str).map(str::to_string),
        count: body.get("count").and_then(Value::as_f64),
        stat: body.get("stat") == Some(&Value::Bool(true)),
        scripts: body.get("scripts") == Some(&Value::Bool(true)),
    };
    let env: Vec<(String, String)> = std::env::vars().collect();
    match crate::run_check::run_check(cwd, command, &options, &env, crate::run_check::HEAVY_QUEUE_MAX).await {
        Ok(result) => json_response(StatusCode::OK, &result),
        Err(crate::run_check::CheckError(message)) => json_response(StatusCode::FORBIDDEN, &json!({ "error": message })),
    }
}

/// POST /__core/process/restart-slot/start (ACH-408), keyed: the slot's options as the manager builds
/// them (repository, data folder, installed app, Node runtime, the app's origin). Starts one detached
/// worker, staged from this binary, as launchRestartWorker does: 200 `{pid, state}`, or 409 with its
/// refusal word for word. Without an origin there is nothing to check the restarted app at: 400.
fn restart_start(body: &Value) -> Response<Body> {
    if !body.get("origin").is_some_and(Value::is_string) {
        return json_response(StatusCode::BAD_REQUEST, &json!({ "error": "Give the restart slot's options, the app's origin included." }));
    }
    let binary = match std::env::current_exe() {
        Ok(binary) => binary,
        Err(error) => return json_response(StatusCode::CONFLICT, &json!({ "error": error.to_string() })),
    };
    let env: Vec<(String, String)> = std::env::vars().collect();
    match crate::restart_slot::worker::start(body, &binary, &env, cfg!(target_os = "macos")) {
        Ok(started) => json_response(StatusCode::OK, &crate::restart_slot::worker::started_json(&started)),
        Err(error) => json_response(StatusCode::CONFLICT, &json!({ "error": error })),
    }
}

/// The merge a body names: `{repo, branch?, sha, issueKey?}`, with repo absolute; None for anything else.
fn merge_named(body: &Value, branch: bool) -> Option<crate::merge_issue::Options> {
    let text = |k: &str| body.get(k).and_then(Value::as_str);
    let repo = text("repo").filter(|r| std::path::Path::new(r).is_absolute())?;
    let issue_key = match body.get("issueKey") {
        None | Some(Value::Null) => None,
        Some(Value::String(k)) => Some(k.clone()),
        Some(_) => return None,
    };
    Some(crate::merge_issue::Options {
        repo: repo.into(),
        branch: if branch { text("branch")?.to_string() } else { String::new() },
        sha: text("sha")?.to_string(),
        issue_key,
        temp_root: None,
        lock_dir: None,
    })
}

/// The folder to run in, when `repo` is a project's (ACH-419): merge_issue's and review_sandbox's callers
/// name only a project's path (manager.ts startMerge and reviewSandboxTool, issue_merge.rs), so a route
/// naming any other folder is refused (None) before git runs in it. The projects are the core's when it
/// runs here, else TypeScript's in state.json, read as they stand. The same path, or the same folder once
/// links are resolved; the run then goes to that resolved folder, so a link swapped after this check
/// cannot move it (ACH-433).
async fn approved_repo(ctx: &Context, repo: &std::path::Path) -> Option<std::path::PathBuf> {
    let paths: Vec<Value> = match ctx.core() {
        Some(core) => core.store.lock().await.projects().filter_map(|p| p.get("path").cloned()).collect(),
        None => std::fs::read_to_string(ctx.data_dir.join("state.json"))
            .ok()
            .and_then(|text| serde_json::from_str::<Value>(&text).ok())
            .and_then(|state| state.get("projects").and_then(Value::as_array).cloned())
            .unwrap_or_default()
            .iter()
            .filter_map(|p| p.get("path").cloned())
            .collect(),
    };
    let real = std::fs::canonicalize(repo).ok();
    let known = paths.iter().filter_map(Value::as_str).map(std::path::Path::new).any(|path| path == repo || (real.is_some() && std::fs::canonicalize(path).ok() == real));
    known.then(|| real.unwrap_or_else(|| repo.to_path_buf()))
}

/// The refusal for a folder that is no project's (ACH-419): `what` is the tool and what it does there.
fn not_a_project(what: &str, repo: &std::path::Path) -> Response<Body> {
    json_response(StatusCode::FORBIDDEN, &json!({ "error": format!("{what} a PodCode project's repository, and {} is not one.", repo.display()) }))
}

const MERGES: &str = "merge_issue merges only";
const SANDBOXES: &str = "review_sandbox runs only in";

/// POST /__core/process/merge/start (ACH-406), keyed: starts mergeIssue for `{repo, branch, sha,
/// issueKey}` in the background, once per issue and SHA (merge_issue/jobs.rs), and says how it stands.
/// Its refusals are mergeIssue's, in the status; 400 for a body that names no merge, 403 for a
/// repository that is no project's (ACH-419).
async fn merge_start(ctx: &Context, body: &Value) -> Response<Body> {
    let Some(mut options) = merge_named(body, true) else {
        return json_response(StatusCode::BAD_REQUEST, &json!({ "error": "Give the repository, the branch and the reviewed SHA." }));
    };
    let Some(repo) = approved_repo(ctx, &options.repo).await else {
        return not_a_project(MERGES, &options.repo);
    };
    options.repo = repo;
    let key = crate::merge_issue::jobs::key(options.issue_key.as_deref(), &options.repo.to_string_lossy(), &options.sha);
    let env: Vec<(String, String)> = std::env::vars().collect();
    json_response(StatusCode::OK, &crate::merge_issue::jobs::start(key, move || async move {
        let git = crate::merge_issue::Git { base_env: env.clone() };
        let npm = crate::merge_issue::check::Npm { base_env: env, timing: crate::merge_issue::check::TIMING, log_dir: std::env::temp_dir() };
        crate::merge_issue::merge_issue(&options, &git, &npm).await
    }))
}

/// POST /__core/process/merge/status (ACH-406), keyed: `{repo, sha, issueKey}`: running, merged with
/// mergeIssue's result, failed with its refusal, or unknown; 403 for a repository that is no project's.
async fn merge_status(ctx: &Context, body: &Value) -> Response<Body> {
    let Some(mut options) = merge_named(body, false) else {
        return json_response(StatusCode::BAD_REQUEST, &json!({ "error": "Give the repository and the reviewed SHA." }));
    };
    // Keyed by the folder the start ran in: the same resolved folder.
    let Some(repo) = approved_repo(ctx, &options.repo).await else {
        return not_a_project(MERGES, &options.repo);
    };
    options.repo = repo;
    json_response(StatusCode::OK, &crate::merge_issue::jobs::status(&crate::merge_issue::jobs::key(options.issue_key.as_deref(), &options.repo.to_string_lossy(), &options.sha)))
}

/// The run id TypeScript made for a sandbox run: 1 to 100 letters, digits and dashes.
fn run_id(body: &Value) -> Option<String> {
    body.get("runId").and_then(Value::as_str).filter(|id| (1..=100).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')).map(String::from)
}

/// POST /__core/process/sandbox/start (ACH-407), keyed: starts reviewSandbox for `{runId, repo, sha}`
/// in the background, once per run id, with the default checks onto local main (as the manager asks
/// it), and says how it stands. The body names nothing to run: no commands, base or mutations. Its
/// refusals are reviewSandbox's, in the status; 400 for a body that names no run, 403 for a repository
/// that is no project's (ACH-419).
async fn sandbox_start(ctx: &Context, body: &Value) -> Response<Body> {
    let text = |k: &str| body.get(k).and_then(Value::as_str);
    let (Some(id), Some(repo), Some(sha)) = (run_id(body), text("repo").filter(|r| std::path::Path::new(r).is_absolute()), text("sha")) else {
        return json_response(StatusCode::BAD_REQUEST, &json!({ "error": "Give the run id, the repository and the submitted SHA." }));
    };
    let Some(repo) = approved_repo(ctx, std::path::Path::new(repo)).await else {
        return not_a_project(SANDBOXES, std::path::Path::new(repo));
    };
    let options = crate::review_sandbox::Options { repo, sha: sha.to_string(), ..Default::default() };
    let env: Vec<(String, String)> = std::env::vars().collect();
    json_response(StatusCode::OK, &crate::review_sandbox::RUNS.start(id, move || async move { crate::review_sandbox::review_sandbox(&options, &env).await }))
}

/// POST /__core/process/sandbox/status (ACH-407), keyed: `{runId}`: running, done with reviewSandbox's
/// result, failed with its refusal, or unknown.
fn sandbox_status(body: &Value) -> Response<Body> {
    let Some(id) = run_id(body) else {
        return json_response(StatusCode::BAD_REQUEST, &json!({ "error": "Give the run id." }));
    };
    json_response(StatusCode::OK, &crate::review_sandbox::RUNS.status(&id))
}

fn json_response(status: StatusCode, body: &Value) -> Response<Body> {
    full(status, "application/json; charset=utf-8", body.to_string())
}

async fn read_json(req: Request<Incoming>) -> Value {
    match http_body_util::Limited::new(req.into_body(), BODY_LIMIT).collect().await {
        Ok(collected) => serde_json::from_slice::<Value>(&collected.to_bytes()).unwrap_or(Value::Null),
        Err(_) => Value::Null,
    }
}

/// One of the hooks' open routes (not the keyed /__core/ ones).
fn open_route(path: &str) -> bool {
    path.starts_with("/api/push-guard/")
}

/// One of the keyed routes in podcode-core's own namespace, which TypeScript has no route for.
fn core_route(path: &str) -> bool {
    path.starts_with("/__core/push-guard/") || path.starts_with("/__core/process/")
}

/// TypeScript's localOnly for a write: no Origin (the hooks' curl sends none) or the page's own,
/// `http://<Host>`. Another local origin (the dev server's) goes back to TypeScript, which knows its ports.
fn same_origin(req: &Request<Incoming>) -> bool {
    let Some(origin) = req.headers().get(hyper::header::ORIGIN) else { return true };
    let host = req.headers().get(hyper::header::HOST).and_then(|h| h.to_str().ok()).unwrap_or("");
    origin.to_str().ok().is_some_and(|o| !host.is_empty() && o == format!("http://{host}"))
}

#[derive(Default)]
pub struct ProcessFamily {
    /// The guard as last described (by TypeScript, or under core=rust by the core itself at start);
    /// None until then.
    guard: Mutex<Option<Guard>>,
    /// The process's approved force-pushes, which take_action issues into under core=rust (ACH-429).
    overrides: crate::pushguard::SharedOverrides,
}

/// The guard as TypeScript describes it under core=rust, from what this core knows itself (ACH-381):
/// the hooks ask the front door, at the port TypeScript calls PUBLIC_PORT; the real git is found on
/// the same PATH, as TypeScript's findRealGit finds it; and the merge-lock hook is written where
/// TypeScript has the script, `server/../scripts/hooks/podcode-merge-lock`, from the folder
/// podcode-core starts `node server/index.ts` in (its server mode; the desktop app does not run
/// core=rust yet). None without the front door's port: nothing is guessed.
pub fn own_description(data_dir: &std::path::Path, public_port: Option<u16>, cwd: Option<&std::path::Path>, path_var: Option<&std::ffi::OsStr>) -> Option<Guard> {
    let dir = data_dir.join("git-hooks");
    Some(Guard {
        url: format!("http://127.0.0.1:{}", public_port?),
        real_git: find_real_git(&dir, path_var),
        merge_lock: cwd.is_some_and(|cwd| cwd.join("scripts/hooks/podcode-merge-lock").is_file()),
        dir,
    })
}

/// An answer that is not `{restored}`: the status and its message.
type Refused = (StatusCode, String);

impl ProcessFamily {
    /// Takes a description: first described (or moved), the guard is written as at TypeScript's
    /// start, old token files cleared; the same again changes nothing. Err: it could not be written
    /// (kept, so every check tries again).
    fn describe(&self, guard: Guard) -> std::io::Result<()> {
        let mut current = self.guard.lock().unwrap();
        if current.as_ref().is_some_and(|g| g.url == guard.url && g.real_git == guard.real_git && g.merge_lock == guard.merge_lock) {
            return Ok(());
        }
        let result = guard.install();
        *current = Some(guard);
        result
    }

    /// The check: with `{url, realGit, mergeLock}` (TypeScript's, keyed), the guard is (re)described
    /// and written; without, the guard as last described is checked. `{restored}` names what was put
    /// back. It fails closed: under core=rust a guard never described is an error, never "nothing
    /// changed", and so is a file that cannot be put back (TypeScript's route answers 500 then).
    fn check(&self, body: &Value, ctx: &Context) -> Result<Value, Refused> {
        let described = body.get("url").and_then(Value::as_str).map(|url| Guard {
            dir: ctx.data_dir.join("git-hooks"),
            url: url.to_string(),
            real_git: body.get("realGit").and_then(Value::as_str).map(str::to_string).unwrap_or_else(|| find_real_git(&ctx.data_dir.join("git-hooks"), std::env::var_os("PATH").as_deref())),
            merge_lock: body.get("mergeLock").and_then(Value::as_bool).unwrap_or(false),
        });
        if let Some(guard) = described {
            let moved = self.guard.lock().unwrap().as_ref().is_none_or(|g| g.url != guard.url || g.real_git != guard.real_git || g.merge_lock != guard.merge_lock);
            if moved {
                if let Err(err) = self.describe(guard) {
                    eprintln!("[push-guard] could not install: {err}");
                }
                return Ok(json!({ "restored": [] }));
            }
        }
        let current = self.guard.lock().unwrap();
        match current.as_ref() {
            Some(guard) => guard.ensure().map(|restored| json!({ "restored": restored })).map_err(|err| (StatusCode::INTERNAL_SERVER_ERROR, err.to_string())),
            None if ctx.core().is_some() => Err((StatusCode::SERVICE_UNAVAILABLE, "PodCode's push guard is not set up yet.".into())),
            None => Ok(json!({ "restored": [] })),
        }
    }

    /// A route's answer. Only TypeScript (or, under core=rust, the core itself) describes the guard:
    /// the hooks' open check route has it checked as last described and ignores its body, as app.ts's
    /// route does. A keyless caller (any process on this Mac) can never re-point the pre-push or the
    /// shim's git (Ivy's review of ACH-268, B1).
    fn answer(&self, which: Route, keyed: bool, body: &Value, ctx: &Context) -> Response<Body> {
        match which {
            Route::Check => match self.check(if keyed { body } else { &Value::Null }, ctx) {
                Ok(restored) => json_response(StatusCode::OK, &restored),
                Err((status, error)) => json_response(status, &json!({ "error": error })),
            },
            Route::Redeem => self.redeem(body),
            Route::Override => self.issue(body),
            // Asynchronous: handled before this (`handle`).
            Route::RunCheck | Route::RestartStart | Route::MergeStart | Route::MergeStatus | Route::SandboxStart | Route::SandboxStatus => json_response(StatusCode::NOT_FOUND, &json!({ "error": "Not found." })),
        }
    }

    fn redeem(&self, body: &Value) -> Response<Body> {
        let refs = match body.get("refs") {
            Some(Value::String(s)) => s.clone(),
            None | Some(Value::Null) => String::new(),
            Some(other) => other.to_string(),
        };
        match self.overrides.redeem(body.get("token").and_then(Value::as_str), &refs, body.get("remote").and_then(Value::as_str)) {
            Ok(()) => json_response(StatusCode::OK, &json!({ "ok": true })),
            Err(why) => json_response(StatusCode::FORBIDDEN, &json!({ "ok": false, "why": why })),
        }
    }

    fn issue(&self, body: &Value) -> Response<Body> {
        let branch = body.get("branch").and_then(Value::as_str).unwrap_or("");
        let remotes: Vec<String> = body.get("remotes").and_then(Value::as_array).map(|a| a.iter().filter_map(|r| r.as_str().map(str::to_string)).collect()).unwrap_or_default();
        match self.overrides.issue(branch, &remotes) {
            Ok(token) => json_response(StatusCode::OK, &json!({ "token": token })),
            Err(error) => json_response(StatusCode::BAD_REQUEST, &json!({ "error": error })),
        }
    }
}

impl Family for ProcessFamily {
    fn name(&self) -> &'static str {
        "process"
    }
    fn owns(&self, req: &Request<Incoming>) -> bool {
        route(req.method(), req.uri().path()).is_some()
    }
    /// The hooks' keyless calls to the open routes: proven here (a local Host is the front door's part).
    /// The keyed /__core/ routes too, so a call without the key is refused here (403, `handle`), not
    /// passed to TypeScript: /__core/ is the core's namespace.
    fn checks_caller(&self, req: &Request<Incoming>) -> bool {
        let path = req.uri().path();
        (open_route(path) && same_origin(req)) || core_route(path)
    }
    /// Under core=rust there is no TypeScript Store to describe the guard from, so the core describes
    /// it itself at start and writes it before anything is served (ACH-381). Under core=ts TypeScript
    /// still does, over the keyed route, as before.
    fn boot(&self, front: &std::sync::Arc<crate::proxy::Front>) {
        let ctx = &front.context;
        if ctx.core().is_none() {
            return;
        }
        let cwd = std::env::current_dir().ok();
        match own_description(&ctx.data_dir, ctx.public_port(), cwd.as_deref(), std::env::var_os("PATH").as_deref()) {
            Some(guard) => {
                // The turn loop checks this same guard before each turn (ACH-346).
                if let Some(core) = ctx.core() { core.set_push_guard(guard.clone()); }
                if let Err(err) = self.describe(guard) {
                    eprintln!("[push-guard] could not install: {err}");
                }
            }
            None => eprintln!("[push-guard] the front door's port is unknown: the guard is not set up, and its check refuses"),
        }
    }
    fn handle<'a>(&'a self, req: Request<Incoming>, ctx: &'a Context) -> Reply<'a> {
        Box::pin(async move {
            let Some(which) = route(req.method(), req.uri().path()) else { return Err(req) };
            // The keyed routes take the front door's own check (Context::authorized), nothing of their own.
            if core_route(req.uri().path()) && !ctx.authorized(&req) {
                return Ok(json_response(StatusCode::FORBIDDEN, &json!({ "error": "This needs PodCode's user key." })));
            }
            // A cross-origin write, even with the key: TypeScript refuses it as it always did.
            if open_route(req.uri().path()) && !same_origin(&req) {
                return Err(req);
            }
            let keyed = core_route(req.uri().path());
            let body = read_json(req).await;
            if which == Route::RunCheck {
                return Ok(run_check(&body).await);
            }
            if which == Route::RestartStart {
                return Ok(restart_start(&body));
            }
            if which == Route::MergeStart {
                return Ok(merge_start(ctx, &body).await);
            }
            if which == Route::MergeStatus {
                return Ok(merge_status(ctx, &body).await);
            }
            if which == Route::SandboxStart {
                return Ok(sandbox_start(ctx, &body).await);
            }
            if which == Route::SandboxStatus {
                return Ok(sandbox_status(&body));
            }
            Ok(self.answer(which, keyed, &body, ctx))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    fn context(name: &str) -> Context {
        let dir = std::env::temp_dir().join(format!("podcode-process-family-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        Context::new(dir, 1, Some("k".repeat(64)))
    }

    #[test]
    fn routes_are_the_push_guards_posts_only() {
        assert_eq!(route(&Method::POST, "/api/push-guard/check"), Some(Route::Check));
        assert_eq!(route(&Method::POST, "/api/push-guard/redeem/"), Some(Route::Redeem));
        assert_eq!(route(&Method::POST, "/API/push-guard/check"), None, "case-sensitive, as Express is here: another casing is no route");
        assert_eq!(route(&Method::POST, "/api/Push-Guard/redeem"), None);
        assert_eq!(route(&Method::POST, "/__core/push-guard/override"), Some(Route::Override));
        assert_eq!(route(&Method::GET, "/api/push-guard/check"), None);
        assert_eq!(route(&Method::POST, "/api/push-guard/override"), None, "tokens are issued only over the keyed internal route");
        assert_eq!(route(&Method::POST, "/api/comms"), None, "the tools stay TypeScript's until R6");
    }

    /// A request as the front door would hand it over (the body is not read by these checks).
    async fn request(path: &str, headers: &[(&str, &str)]) -> Request<Incoming> {
        use hyper::server::conn::http1;
        use hyper_util::rt::TokioIo;
        let (tx, mut rx) = tokio::sync::mpsc::channel(1);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let _ = http1::Builder::new()
                .serve_connection(TokioIo::new(stream), hyper::service::service_fn(move |req: Request<Incoming>| {
                    let tx = tx.clone();
                    async move {
                        let _ = tx.send(req).await;
                        Ok::<_, std::convert::Infallible>(Response::new(http_body_util::Empty::<bytes::Bytes>::new()))
                    }
                }))
                .await;
        });
        let mut out = format!("POST {path} HTTP/1.1\r\nContent-Length: 2\r\n");
        for (k, v) in headers {
            out.push_str(&format!("{k}: {v}\r\n"));
        }
        out.push_str("\r\n{}");
        let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        tokio::io::AsyncWriteExt::write_all(&mut stream, out.as_bytes()).await.unwrap();
        let req = rx.recv().await.unwrap();
        std::mem::forget(stream);
        req
    }

    #[tokio::test]
    async fn the_hooks_keyless_calls_are_proven_here_and_a_foreign_origin_goes_back() {
        let family = ProcessFamily::default();
        let hook = request("/api/push-guard/redeem", &[("Host", "127.0.0.1:4320")]).await;
        assert!(family.checks_caller(&hook), "the hooks' curl: no key, no Origin");
        let page = request("/api/push-guard/check", &[("Host", "127.0.0.1:4320"), ("Origin", "http://127.0.0.1:4320")]).await;
        assert!(family.checks_caller(&page), "the page's own origin");
        let foreign = request("/api/push-guard/check", &[("Host", "127.0.0.1:4320"), ("Origin", "https://foreign.example")]).await;
        assert!(!family.checks_caller(&foreign));
        let ctx = Context::new(std::env::temp_dir(), 1, Some("k".repeat(64)));
        assert!(family.handle(foreign, &ctx).await.is_err(), "handed back, even if it had the key: TypeScript refuses it");
        // The keyed /__core/ routes are claimed too, and refused here without the key: tokens only to a keyed caller.
        let internal = request("/__core/push-guard/override", &[("Host", "127.0.0.1:4320")]).await;
        assert!(family.checks_caller(&internal));
        let Ok(refused) = family.handle(internal, &ctx).await else { panic!("answered here, not handed to TypeScript") };
        assert_eq!(refused.status(), StatusCode::FORBIDDEN);
        let wrong = request("/__core/push-guard/override", &[("Host", "127.0.0.1:4320"), ("x-podcode-user", &"f".repeat(64))]).await;
        let Ok(refused) = family.handle(wrong, &ctx).await else { panic!("a wrong key: answered here too") };
        assert_eq!(refused.status(), StatusCode::FORBIDDEN);
    }

    #[cfg(unix)]
    #[test]
    fn the_check_writes_the_guard_typescript_describes_then_puts_back_changes() {
        let ctx = context("check");
        let family = ProcessFamily::default();
        assert_eq!(family.check(&Value::Null, &ctx), Ok(json!({ "restored": [] })), "nothing described yet (core=ts): nothing to do");
        std::fs::create_dir_all(ctx.data_dir.join("git-hooks/overrides")).unwrap();
        let described = json!({ "url": "http://127.0.0.1:4320", "realGit": "/usr/bin/git", "mergeLock": false });
        assert_eq!(family.check(&described, &ctx), Ok(json!({ "restored": [] })));
        let hooks = ctx.data_dir.join("git-hooks");
        assert!(hooks.join("pre-push").exists() && hooks.join("bin/git").exists());
        assert!(!hooks.join("bin/podcode-merge-lock").exists(), "TypeScript has no merge-lock script: none here either");
        assert!(!hooks.join("overrides").exists());
        assert!(std::fs::read_to_string(hooks.join("pre-push")).unwrap().contains("url='http://127.0.0.1:4320'"));
        std::fs::write(hooks.join("pre-push"), "exit 0\n").unwrap();
        assert_eq!(family.check(&Value::Null, &ctx), Ok(json!({ "restored": ["pre-push"] })), "the hooks' own check");
        assert_eq!(family.check(&described, &ctx), Ok(json!({ "restored": [] })));
        // Described again with the script: written then.
        let with_lock = json!({ "url": "http://127.0.0.1:4320", "realGit": "/usr/bin/git", "mergeLock": true });
        assert_eq!(family.check(&with_lock, &ctx), Ok(json!({ "restored": [] })));
        assert!(hooks.join("bin/podcode-merge-lock").exists());
        let _ = std::fs::remove_dir_all(&ctx.data_dir);
    }

    #[cfg(unix)]
    #[test]
    fn the_hooks_open_check_never_re_points_the_guard() {
        let ctx = context("repoint");
        let family = ProcessFamily::default();
        let hooks = ctx.data_dir.join("git-hooks");
        let described = json!({ "url": "http://127.0.0.1:4320", "realGit": "/usr/bin/git", "mergeLock": false });
        assert_eq!(family.answer(Route::Check, true, &described, &ctx).status(), StatusCode::OK);
        let files = || (std::fs::read_to_string(hooks.join("pre-push")).unwrap(), std::fs::read_to_string(hooks.join("bin/git")).unwrap());
        let before = files();
        // Any local process, no key: a URL of its own that would say yes to every redeem, a "git" of its own.
        let attacker = json!({ "url": "http://127.0.0.1:1", "realGit": "/tmp/not-git", "mergeLock": true });
        assert_eq!(family.answer(Route::Check, false, &attacker, &ctx).status(), StatusCode::OK);
        assert_eq!(files(), before, "the open route only checks");
        assert!(!hooks.join("bin/podcode-merge-lock").exists());
        // What it does do: put back a changed pre-push, as described by TypeScript.
        std::fs::write(hooks.join("pre-push"), "exit 0\n").unwrap();
        assert_eq!(family.check(&Value::Null, &ctx), Ok(json!({ "restored": ["pre-push"] })));
        std::fs::write(hooks.join("pre-push"), "exit 0\n").unwrap();
        assert_eq!(family.answer(Route::Check, false, &attacker, &ctx).status(), StatusCode::OK);
        assert_eq!(files(), before);
        // The keyed route still re-describes it (TypeScript moving its port, say).
        let moved = json!({ "url": "http://127.0.0.1:4321", "realGit": "/usr/bin/git", "mergeLock": false });
        family.answer(Route::Check, true, &moved, &ctx);
        assert!(files().0.contains("url='http://127.0.0.1:4321'"));
        let _ = std::fs::remove_dir_all(&ctx.data_dir);
    }

    /// A front door under core=rust (ACH-381): a core runtime of its own, and the front door's port.
    #[cfg(unix)]
    fn core_front(name: &str, port: Option<u16>) -> std::sync::Arc<crate::proxy::Front> {
        let ctx = context(name);
        ctx.set_core(crate::core_runtime::Runtime::boot(&ctx.data_dir, Vec::new()).unwrap());
        if let Some(port) = port {
            ctx.set_public_port(port);
        }
        std::sync::Arc::new(crate::proxy::Front { upstream: 1, hooks: std::sync::Arc::new(crate::events::NoHooks), families: Vec::new(), context: ctx })
    }

    #[cfg(unix)]
    #[test]
    fn under_core_rust_the_core_describes_the_guard_at_start_and_the_open_check_restores_it() {
        // No TypeScript at all: nothing ever describes the guard over the keyed route.
        let front = core_front("core-start", Some(4321));
        let ctx = &front.context;
        let family = ProcessFamily::default();
        family.boot(&front);
        let hooks = ctx.data_dir.join("git-hooks");
        let guarded = std::fs::read_to_string(hooks.join("pre-push")).expect("written at start, before anything is served");
        assert!(guarded.contains("url='http://127.0.0.1:4321'"), "the hooks ask the front door's own port");
        assert!(std::fs::read_to_string(hooks.join("bin/git")).unwrap().contains("url='http://127.0.0.1:4321'"));
        assert_eq!(family.check(&Value::Null, ctx), Ok(json!({ "restored": [] })));
        std::fs::write(hooks.join("pre-push"), "#!/bin/sh\nexit 0\n").unwrap();
        assert_eq!(family.check(&Value::Null, ctx), Ok(json!({ "restored": ["pre-push"] })), "the hooks' open check puts it back");
        assert_eq!(std::fs::read_to_string(hooks.join("pre-push")).unwrap(), guarded);
        // A keyless caller still cannot re-point it.
        let attacker = json!({ "url": "http://127.0.0.1:1", "realGit": "/tmp/not-git", "mergeLock": true });
        assert_eq!(family.answer(Route::Check, false, &attacker, ctx).status(), StatusCode::OK);
        assert_eq!(std::fs::read_to_string(hooks.join("pre-push")).unwrap(), guarded);
        // TypeScript describing the same guard over the keyed route changes nothing (no second install).
        let cwd = std::env::current_dir().unwrap();
        let same = json!({ "url": "http://127.0.0.1:4321", "realGit": find_real_git(&hooks, std::env::var_os("PATH").as_deref()), "mergeLock": cwd.join("scripts/hooks/podcode-merge-lock").is_file() });
        std::fs::create_dir_all(hooks.join("overrides")).unwrap();
        assert_eq!(family.check(&same, ctx), Ok(json!({ "restored": [] })));
        assert!(hooks.join("overrides").exists(), "not installed again: the same description");
        let _ = std::fs::remove_dir_all(&ctx.data_dir);
    }

    #[cfg(unix)]
    #[test]
    fn under_core_rust_a_guard_it_cannot_describe_or_write_fails_the_check_closed() {
        // No port: nothing is guessed, and the check says so rather than "nothing changed".
        let front = core_front("core-no-port", None);
        let family = ProcessFamily::default();
        family.boot(&front);
        assert!(!front.context.data_dir.join("git-hooks/pre-push").exists());
        assert_eq!(family.check(&Value::Null, &front.context).map_err(|(status, _)| status), Err(StatusCode::SERVICE_UNAVAILABLE));
        assert_eq!(family.answer(Route::Check, false, &Value::Null, &front.context).status(), StatusCode::SERVICE_UNAVAILABLE);
        let _ = std::fs::remove_dir_all(&front.context.data_dir);
        // Described, then a file that cannot be put back: an error, as TypeScript's route answers 500.
        let front = core_front("core-unwritable", Some(4321));
        let family = ProcessFamily::default();
        family.boot(&front);
        let bin = front.context.data_dir.join("git-hooks/bin");
        std::fs::remove_dir_all(&bin).unwrap();
        std::fs::write(&bin, "not a folder").unwrap();
        assert_eq!(family.check(&Value::Null, &front.context).map_err(|(status, _)| status), Err(StatusCode::INTERNAL_SERVER_ERROR));
        let _ = std::fs::remove_dir_all(&front.context.data_dir);
    }

    #[test]
    fn under_core_ts_the_core_never_describes_the_guard_itself() {
        let dir = std::env::temp_dir().join(format!("podcode-process-family-core-ts-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let ctx = Context::new(dir.clone(), 1, Some("k".repeat(64)));
        ctx.set_public_port(4321);
        let front = std::sync::Arc::new(crate::proxy::Front { upstream: 1, hooks: std::sync::Arc::new(crate::events::NoHooks), families: Vec::new(), context: ctx });
        let family = ProcessFamily::default();
        family.boot(&front);
        assert!(!dir.join("git-hooks").exists(), "TypeScript describes it under core=ts, as before");
        assert_eq!(family.check(&Value::Null, &front.context), Ok(json!({ "restored": [] })));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn its_own_description_is_typescripts() {
        let data = std::path::Path::new("/tmp/podcode-data");
        assert!(own_description(data, None, None, None).is_none(), "no port, no guess");
        let guard = own_description(data, Some(4320), None, Some(std::ffi::OsStr::new(""))).unwrap();
        assert_eq!(guard.url, "http://127.0.0.1:4320");
        assert_eq!(guard.dir, data.join("git-hooks"));
        assert!(!guard.merge_lock, "no folder TypeScript runs from: no merge-lock hook");
        let checkout = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(checkout.path().join("scripts/hooks")).unwrap();
        std::fs::write(checkout.path().join("scripts/hooks/podcode-merge-lock"), "#!/bin/sh\n").unwrap();
        assert!(own_description(data, Some(4320), Some(checkout.path()), None).unwrap().merge_lock, "TypeScript has the script there");
    }

    #[tokio::test]
    async fn run_check_is_keyed_and_answers_runchecks_result_or_refusal() {
        let family = ProcessFamily::default();
        let ctx = Context::new(std::env::temp_dir(), 1, Some("k".repeat(64)));
        let keyless = request("/__core/process/run-check", &[("Host", "127.0.0.1:4320")]).await;
        assert!(family.checks_caller(&keyless));
        let Ok(refused) = family.handle(keyless, &ctx).await else { panic!("answered here") };
        assert_eq!(refused.status(), StatusCode::FORBIDDEN, "only with the user's key");
        let status = |r: Response<Body>| r.status();
        assert_eq!(status(run_check(&json!({ "command": "git status" })).await), StatusCode::BAD_REQUEST, "no folder");
        assert_eq!(status(run_check(&json!({ "cwd": "relative", "command": "git status" })).await), StatusCode::BAD_REQUEST);
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(status(run_check(&json!({ "cwd": dir.path(), "command": "git push" })).await), StatusCode::FORBIDDEN, "runCheck's refusal");
        assert_eq!(status(run_check(&json!({ "cwd": dir.path(), "command": "npm test" })).await), StatusCode::FORBIDDEN, "npm scripts need scripts: true");
        let ran = run_check(&json!({ "cwd": dir.path(), "command": "git rev-parse", "ref": "HEAD" })).await;
        assert_eq!(ran.status(), StatusCode::OK, "a failing command is a result, not an error");
        let body: Value = serde_json::from_slice(&ran.into_body().collect().await.unwrap().to_bytes()).unwrap();
        assert_eq!(body["command"], "git rev-parse");
        assert_ne!(body["exitCode"], 0, "not a repository");
    }

    /// ACH-408: the restart worker's start is keyed, and needs the app's origin.
    #[tokio::test(flavor = "current_thread")]
    async fn the_restart_slot_start_is_keyed_and_needs_an_origin() {
        let family = ProcessFamily::default();
        let ctx = Context::new(std::env::temp_dir(), 1, Some("k".repeat(64)));
        let keyless = request("/__core/process/restart-slot/start", &[("Host", "127.0.0.1:4320")]).await;
        let Ok(refused) = family.handle(keyless, &ctx).await else { panic!("answered here") };
        assert_eq!(refused.status(), StatusCode::FORBIDDEN, "only with the user's key");
        assert_eq!(restart_start(&json!({ "repo": "/r", "dataDir": "/d", "appPath": "/a", "runtime": "/n" })).status(), StatusCode::BAD_REQUEST, "no origin: nothing defaults to the live app");
        assert_eq!(restart_start(&json!({ "repo": "relative", "dataDir": "/d", "appPath": "/a", "runtime": "/n", "origin": "http://127.0.0.1:1" })).status(), StatusCode::CONFLICT, "launchRestartWorker's refusal");
    }

    /// ACH-406: the merge routes are keyed; a body that names no merge is a 400; a merge started here
    /// runs mergeIssue in the background and its refusal comes back in the status, word for word.
    #[cfg(unix)]
    #[tokio::test(flavor = "current_thread")]
    async fn merge_start_and_status_are_keyed_and_run_merge_issue_once() {
        let family = ProcessFamily::default();
        let data = tempfile::tempdir().unwrap();
        let ctx = Context::new(data.path().to_path_buf(), 1, Some("k".repeat(64)));
        for path in ["/__core/process/merge/start", "/__core/process/merge/status"] {
            let keyless = request(path, &[("Host", "127.0.0.1:4320")]).await;
            let Ok(refused) = family.handle(keyless, &ctx).await else { panic!("answered here") };
            assert_eq!(refused.status(), StatusCode::FORBIDDEN, "{path}: only with the user's key");
        }
        let body = |r: Response<Body>| async move { serde_json::from_slice::<Value>(&r.into_body().collect().await.unwrap().to_bytes()).unwrap() };
        assert_eq!(merge_start(&ctx, &json!({ "repo": "relative", "branch": "b", "sha": "a" })).await.status(), StatusCode::BAD_REQUEST);
        assert_eq!(merge_start(&ctx, &json!({ "repo": "/r", "sha": "a" })).await.status(), StatusCode::BAD_REQUEST, "no branch");
        assert_eq!(merge_start(&ctx, &json!({ "repo": "/r", "branch": "b", "sha": "a", "issueKey": 7 })).await.status(), StatusCode::BAD_REQUEST);
        assert_eq!(merge_status(&ctx, &json!({ "sha": "a" })).await.status(), StatusCode::BAD_REQUEST);
        // A project's repository off main: mergeIssue refuses it, and nothing else happens.
        let dir = tempfile::tempdir().unwrap();
        let repo = std::fs::canonicalize(dir.path()).unwrap();
        std::fs::write(data.path().join("state.json"), json!({ "projects": [{ "id": "p1", "name": "r", "path": repo }] }).to_string()).unwrap();
        let git = |args: &[&str]| assert!(std::process::Command::new("git").args(["-c", "init.defaultBranch=main"]).args(args).current_dir(&repo).env("GIT_CONFIG_GLOBAL", "/dev/null").env("GIT_CONFIG_NOSYSTEM", "1").output().unwrap().status.success(), "{args:?}");
        git(&["init", "-q"]);
        git(&["-c", "user.name=F", "-c", "user.email=f@example.invalid", "commit", "-q", "--allow-empty", "-m", "first"]);
        git(&["checkout", "-q", "-b", "feature"]);
        let named = json!({ "repo": repo, "branch": "feature", "sha": "a".repeat(40), "issueKey": "ACH-406" });
        assert_eq!(body(merge_status(&ctx, &named).await).await, json!({ "state": "unknown" }));
        let started = body(merge_start(&ctx, &named).await).await;
        assert_eq!(started["state"], "running");
        let mut now = json!(null);
        for _ in 0..400 {
            now = body(merge_status(&ctx, &named).await).await;
            if now["state"] != "running" {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        assert_eq!(now, json!({ "id": started["id"], "state": "failed", "error": "The shared checkout must be on main." }));
        assert!(!repo.join(".git").join(crate::merge_issue::LOCK_FILE).exists(), "the lock is released");
    }

    /// ACH-419: the merge routes name only a project's folder, TypeScript's (state.json) under core=ts,
    /// the core's own under core=rust; any other folder is refused before git runs in it.
    #[cfg(unix)]
    #[tokio::test(flavor = "current_thread")]
    async fn merges_name_only_a_projects_repository() {
        let body = |r: Response<Body>| async move { (r.status(), serde_json::from_slice::<Value>(&r.into_body().collect().await.unwrap().to_bytes()).unwrap()) };
        let scratch = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(scratch.path()).unwrap();
        let (data, project, other) = (root.join("data"), root.join("project"), root.join("other"));
        for dir in [&data, &project, &other] {
            std::fs::create_dir_all(dir).unwrap();
        }
        std::os::unix::fs::symlink(&project, root.join("link")).unwrap();
        let state = |paths: &[&std::path::Path]| std::fs::write(data.join("state.json"), json!({ "projects": paths.iter().enumerate().map(|(i, p)| json!({ "id": format!("p{i}"), "name": "x", "path": p })).collect::<Vec<_>>() }).to_string()).unwrap();
        let named = |repo: &std::path::Path| json!({ "repo": repo, "branch": "feature", "sha": "b".repeat(40), "issueKey": "ACH-419" });
        let refusal = |repo: &std::path::Path| json!({ "error": format!("merge_issue merges only a PodCode project's repository, and {} is not one.", repo.display()) });

        // core=ts: TypeScript's projects, as state.json has them now.
        let ctx = Context::new(data.clone(), 1, Some("k".repeat(64)));
        assert_eq!(body(merge_start(&ctx, &named(&other)).await).await, (StatusCode::FORBIDDEN, refusal(&other)));
        assert_eq!(body(merge_status(&ctx, &named(&other)).await).await, (StatusCode::FORBIDDEN, refusal(&other)), "no state.json: no project at all");
        state(&[&project]);
        assert_eq!(body(merge_start(&ctx, &named(&other)).await).await, (StatusCode::FORBIDDEN, refusal(&other)));
        assert!(!other.join(".git").exists() && std::fs::read_dir(&other).unwrap().next().is_none(), "nothing ran in it");
        assert_eq!(body(merge_status(&ctx, &named(&project)).await).await, (StatusCode::OK, json!({ "state": "unknown" })));
        assert_eq!(body(merge_status(&ctx, &named(&root.join("link"))).await).await.0, StatusCode::OK, "a link to the project's folder is that folder");
        assert_eq!(body(merge_status(&ctx, &named(&root.join("project/sub/.."))).await).await.0, StatusCode::FORBIDDEN, "no such folder: not the project, however it reads");
        std::fs::write(data.join("state.json"), "not json").unwrap();
        assert_eq!(body(merge_status(&ctx, &named(&project)).await).await.0, StatusCode::FORBIDDEN, "an unreadable state.json names no project");

        // core=rust: the core's projects, whatever state.json says since.
        state(&[&project]);
        let ctx = Context::new(data.clone(), 1, Some("k".repeat(64)));
        ctx.set_core(crate::core_runtime::Runtime::boot(&data, Vec::new()).unwrap());
        state(&[&other]);
        assert_eq!(body(merge_status(&ctx, &named(&project)).await).await, (StatusCode::OK, json!({ "state": "unknown" })));
        assert_eq!(body(merge_status(&ctx, &named(&other)).await).await, (StatusCode::FORBIDDEN, refusal(&other)));
    }

    /// ACH-433: a merge or a sandbox named by a link to a project's folder runs in the folder the gate
    /// resolved, and is known by it: the link pointed elsewhere afterwards moves neither.
    #[cfg(unix)]
    #[tokio::test(flavor = "current_thread")]
    async fn a_run_named_by_a_link_goes_to_the_folder_the_gate_resolved() {
        let body = |r: Response<Body>| async move { serde_json::from_slice::<Value>(&r.into_body().collect().await.unwrap().to_bytes()).unwrap() };
        let scratch = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(scratch.path()).unwrap();
        let (data, project, other, link) = (root.join("data"), root.join("project"), root.join("other"), root.join("link"));
        for dir in [&data, &project, &other] {
            std::fs::create_dir_all(dir).unwrap();
        }
        std::os::unix::fs::symlink(&project, &link).unwrap();
        // Both folders are projects, so the swapped link still passes the gate: only the folder the
        // gate resolved at the start tells the runs apart.
        std::fs::write(data.join("state.json"), json!({ "projects": [{ "id": "p1", "name": "x", "path": project }, { "id": "p2", "name": "y", "path": other }] }).to_string()).unwrap();
        let ctx = Context::new(data.clone(), 1, Some("k".repeat(64)));
        // No issue key: the merge is known by its folder.
        let named = |repo: &std::path::Path| json!({ "repo": repo, "branch": "feature", "sha": "c".repeat(40) });
        let ran_in = |outcome: &Value, folder: &std::path::Path| outcome.to_string().contains(&folder.display().to_string());

        assert_eq!(approved_repo(&ctx, &link).await, Some(project.clone()), "the link resolves to the project's folder");
        assert_eq!(body(merge_start(&ctx, &named(&link)).await).await["state"], "running");
        // Swapped before the merge's task first runs (this runtime runs it only at the next await).
        std::fs::remove_file(&link).unwrap();
        std::os::unix::fs::symlink(&other, &link).unwrap();
        let mut merged = Value::Null;
        for _ in 0..1000 {
            merged = body(merge_status(&ctx, &named(&project)).await).await;
            if merged["state"] != "running" {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        assert_eq!(merged["state"], "failed", "known by the project's folder, where it ran: {merged}");
        assert!(ran_in(&merged, &project) && !ran_in(&merged, &other), "{merged}");
        assert_eq!(body(merge_status(&ctx, &named(&other)).await).await, json!({ "state": "unknown" }), "nothing is known by the other folder");

        // The sandbox: its refusal names the folder it ran in, the resolved one.
        std::fs::remove_file(&link).unwrap();
        std::os::unix::fs::symlink(&project, &link).unwrap();
        let started = body(sandbox_start(&ctx, &json!({ "runId": "ach433-link", "repo": link, "sha": "d".repeat(40) })).await).await;
        assert_eq!(started["state"], "running");
        std::fs::remove_file(&link).unwrap();
        std::os::unix::fs::symlink(&other, &link).unwrap();
        let mut now = Value::Null;
        for _ in 0..1000 {
            now = body(sandbox_status(&json!({ "runId": "ach433-link" }))).await;
            if now["state"] != "running" {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        let text = now.to_string();
        assert!(text.contains(&format!("is not a commit in {}", project.display())), "run in the project's folder: {text}");
        assert!(!text.contains(&link.display().to_string()) && !text.contains(&other.display().to_string()), "{text}");
    }

    /// ACH-407: the sandbox routes are keyed; a body that names no run is a 400; a run started here runs
    /// reviewSandbox in the background under its run id, once, and its refusal or result comes back in
    /// the status. The body names nothing to run but the repository and the SHA.
    #[cfg(unix)]
    #[tokio::test(flavor = "current_thread")]
    async fn sandbox_start_and_status_are_keyed_and_run_review_sandbox_once_per_run_id() {
        let family = ProcessFamily::default();
        let data = tempfile::tempdir().unwrap();
        let ctx = Context::new(data.path().to_path_buf(), 1, Some("k".repeat(64)));
        for path in ["/__core/process/sandbox/start", "/__core/process/sandbox/status"] {
            let keyless = request(path, &[("Host", "127.0.0.1:4320")]).await;
            let Ok(refused) = family.handle(keyless, &ctx).await else { panic!("answered here") };
            assert_eq!(refused.status(), StatusCode::FORBIDDEN, "{path}: only with the user's key");
        }
        let body = |r: Response<Body>| async move { serde_json::from_slice::<Value>(&r.into_body().collect().await.unwrap().to_bytes()).unwrap() };
        assert_eq!(sandbox_start(&ctx, &json!({ "runId": "r1", "repo": "relative", "sha": "a" })).await.status(), StatusCode::BAD_REQUEST);
        assert_eq!(sandbox_start(&ctx, &json!({ "repo": "/r", "sha": "a" })).await.status(), StatusCode::BAD_REQUEST, "no run id");
        assert_eq!(sandbox_start(&ctx, &json!({ "runId": "r 1", "repo": "/r", "sha": "a" })).await.status(), StatusCode::BAD_REQUEST, "not an id");
        assert_eq!(sandbox_start(&ctx, &json!({ "runId": "x".repeat(101), "repo": "/r", "sha": "a" })).await.status(), StatusCode::BAD_REQUEST);
        assert_eq!(sandbox_start(&ctx, &json!({ "runId": "r1", "repo": "/r" })).await.status(), StatusCode::BAD_REQUEST, "no SHA");
        assert_eq!(sandbox_status(&json!({})).status(), StatusCode::BAD_REQUEST);
        let settled = |id: &'static str| async move {
            for _ in 0..1000 {
                let now = body(sandbox_status(&json!({ "runId": id }))).await;
                if now["state"] != "running" {
                    return now;
                }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
            panic!("{id} never finished")
        };
        // Only a project's folder (ACH-419): refused before a run starts, and none is known by its id.
        let projects = |paths: &[&str]| std::fs::write(data.path().join("state.json"), json!({ "projects": paths.iter().map(|p| json!({ "id": p, "name": "x", "path": p })).collect::<Vec<_>>() }).to_string()).unwrap();
        let unknown = sandbox_start(&ctx, &json!({ "runId": "ach419-not-a-project", "repo": "/nowhere", "sha": "a".repeat(40) })).await;
        assert_eq!(body(unknown).await, json!({ "error": "review_sandbox runs only in a PodCode project's repository, and /nowhere is not one." }));
        assert_eq!(body(sandbox_status(&json!({ "runId": "ach419-not-a-project" }))).await, json!({ "state": "unknown" }));
        projects(&["/nowhere"]);
        // Refused before any git: the refusal word for word.
        let id = "ach407-route-refused";
        assert_eq!(body(sandbox_status(&json!({ "runId": id }))).await, json!({ "state": "unknown" }));
        let started = body(sandbox_start(&ctx, &json!({ "runId": id, "repo": "/nowhere", "sha": "--output=x" })).await).await;
        assert_eq!(started["state"], "running");
        assert_eq!(settled(id).await, json!({ "id": started["id"], "state": "failed", "error": "The submitted SHA must be 7 to 40 hex characters." }));
        // A run: its result under its id; asked to start again, the same run, nothing run twice.
        let dir = tempfile::tempdir().unwrap();
        let repo = std::fs::canonicalize(dir.path()).unwrap();
        let git = |args: &[&str]| assert!(std::process::Command::new("git").args(["-c", "init.defaultBranch=main", "-c", "user.name=F", "-c", "user.email=f@example.invalid", "-c", "commit.gpgsign=false"]).args(args).current_dir(&repo).env("GIT_CONFIG_GLOBAL", "/dev/null").env("GIT_CONFIG_NOSYSTEM", "1").output().unwrap().status.success(), "{args:?}");
        git(&["init", "-q"]);
        git(&["commit", "-q", "--allow-empty", "-m", "first"]);
        projects(&["/nowhere", &repo.to_string_lossy()]);
        let id = "ach407-route-run";
        let named = json!({ "runId": id, "repo": repo, "sha": "a".repeat(40) });
        let started = body(sandbox_start(&ctx, &named).await).await;
        let done = settled(id).await;
        assert_eq!(done["id"], started["id"]);
        assert_eq!(done["state"], "done");
        assert_eq!(done["result"]["error"], format!("{} is not a commit in {}.", "a".repeat(40), repo.display()));
        assert_eq!(body(sandbox_start(&ctx, &named).await).await, done, "done: its result, nothing run again");
        let logs = done["result"]["logs"].as_str().unwrap();
        assert!(logs.contains("review-sandbox-"), "{logs}");
        let _ = std::fs::remove_dir_all(std::path::Path::new(logs).parent().unwrap());
    }

    #[test]
    fn a_token_issued_here_is_redeemed_here_once() {
        let family = ProcessFamily::default();
        let issued = family.issue(&json!({ "branch": "feature", "remotes": ["/tmp/remote.git"] }));
        assert_eq!(issued.status(), StatusCode::OK);
        let token = {
            let rt = tokio::runtime::Builder::new_current_thread().build().unwrap();
            let bytes = rt.block_on(async { issued.into_body().collect().await.unwrap().to_bytes() });
            serde_json::from_slice::<Value>(&bytes).unwrap()["token"].as_str().unwrap().to_string()
        };
        assert_eq!(family.issue(&json!({ "branch": "main" })).status(), StatusCode::BAD_REQUEST);
        let push = json!({ "token": token, "refs": " refs/heads/feature(overwrite)", "remote": "/tmp/remote" });
        assert_eq!(family.redeem(&push).status(), StatusCode::OK);
        assert_eq!(family.redeem(&push).status(), StatusCode::FORBIDDEN, "once");
        assert_eq!(family.redeem(&json!({})).status(), StatusCode::FORBIDDEN);
    }
}
