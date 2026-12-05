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
//! over the keyed /__core/ routes. merge_issue, run_check and review_sandbox stay TypeScript's: they
//! arrive over /api/comms, which this family does not own before R6's routing (R9b).

use crate::family::{Context, Family, Reply};
use crate::proxy::{full, Body};
use crate::pushguard::{find_real_git, Guard, Overrides};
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
        _ => None,
    }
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
    path.starts_with("/__core/push-guard/")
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
    /// The guard as TypeScript last described it; None until its first check.
    guard: Mutex<Option<Guard>>,
    overrides: Overrides,
}

impl ProcessFamily {
    /// The check: with `{url, realGit, mergeLock}` (TypeScript's), the guard is (re)described and written; without,
    /// the guard as last described is checked. `{restored}` names what was put back.
    fn check(&self, body: &Value, ctx: &Context) -> Value {
        let described = body.get("url").and_then(Value::as_str).map(|url| Guard {
            dir: ctx.data_dir.join("git-hooks"),
            url: url.to_string(),
            real_git: body.get("realGit").and_then(Value::as_str).map(str::to_string).unwrap_or_else(|| find_real_git(&ctx.data_dir.join("git-hooks"), std::env::var_os("PATH").as_deref())),
            merge_lock: body.get("mergeLock").and_then(Value::as_bool).unwrap_or(false),
        });
        let mut current = self.guard.lock().unwrap();
        let restored = match described {
            Some(guard) if current.as_ref().is_none_or(|g| g.url != guard.url || g.real_git != guard.real_git || g.merge_lock != guard.merge_lock) => {
                // First described (or moved): written as at TypeScript's start, old token files cleared.
                let result = guard.install();
                *current = Some(guard);
                match result {
                    Ok(()) => Vec::new(),
                    Err(err) => {
                        eprintln!("[push-guard] could not install: {err}");
                        Vec::new()
                    }
                }
            }
            _ => current.as_ref().map(Guard::ensure).unwrap_or_default(),
        };
        json!({ "restored": restored })
    }

    /// A route's answer. Only TypeScript describes the guard, over the keyed route: the hooks' open
    /// check route has it checked as last described and ignores its body, as app.ts's route does. A
    /// keyless caller (any process on this Mac) can never re-point the pre-push or the shim's git
    /// (Ivy's review of ACH-268, B1).
    fn answer(&self, which: Route, keyed: bool, body: &Value, ctx: &Context) -> Response<Body> {
        match which {
            Route::Check => json_response(StatusCode::OK, &self.check(if keyed { body } else { &Value::Null }, ctx)),
            Route::Redeem => self.redeem(body),
            Route::Override => self.issue(body),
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
        assert_eq!(family.check(&Value::Null, &ctx), json!({ "restored": [] }), "nothing described yet: nothing to do");
        std::fs::create_dir_all(ctx.data_dir.join("git-hooks/overrides")).unwrap();
        let described = json!({ "url": "http://127.0.0.1:4320", "realGit": "/usr/bin/git", "mergeLock": false });
        assert_eq!(family.check(&described, &ctx), json!({ "restored": [] }));
        let hooks = ctx.data_dir.join("git-hooks");
        assert!(hooks.join("pre-push").exists() && hooks.join("bin/git").exists());
        assert!(!hooks.join("bin/podcode-merge-lock").exists(), "TypeScript has no merge-lock script: none here either");
        assert!(!hooks.join("overrides").exists());
        assert!(std::fs::read_to_string(hooks.join("pre-push")).unwrap().contains("url='http://127.0.0.1:4320'"));
        std::fs::write(hooks.join("pre-push"), "exit 0\n").unwrap();
        assert_eq!(family.check(&Value::Null, &ctx), json!({ "restored": ["pre-push"] }), "the hooks' own check");
        assert_eq!(family.check(&described, &ctx), json!({ "restored": [] }));
        // Described again with the script: written then.
        let with_lock = json!({ "url": "http://127.0.0.1:4320", "realGit": "/usr/bin/git", "mergeLock": true });
        assert_eq!(family.check(&with_lock, &ctx), json!({ "restored": [] }));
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
        assert_eq!(family.check(&Value::Null, &ctx), json!({ "restored": ["pre-push"] }));
        std::fs::write(hooks.join("pre-push"), "exit 0\n").unwrap();
        assert_eq!(family.answer(Route::Check, false, &attacker, &ctx).status(), StatusCode::OK);
        assert_eq!(files(), before);
        // The keyed route still re-describes it (TypeScript moving its port, say).
        let moved = json!({ "url": "http://127.0.0.1:4321", "realGit": "/usr/bin/git", "mergeLock": false });
        family.answer(Route::Check, true, &moved, &ctx);
        assert!(files().0.contains("url='http://127.0.0.1:4321'"));
        let _ = std::fs::remove_dir_all(&ctx.data_dir);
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
