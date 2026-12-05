//! The "process" family (ACH-268, R9 of docs/rust-migration/PLAN.md), R9a: the force-push guard. With
//! rust.json's `front` and `families.process` on Rust, podcode-core owns `<data dir>/git-hooks/` and the
//! one-time force-push tokens (pushguard.rs); TypeScript only points agents at the folder.
//!
//!   POST /__core/push-guard/check     {url, realGit}: write the guard (the first time) or put back what
//!                                      changed; `{restored}`. TypeScript calls it before every agent turn,
//!                                      with the URL the hooks ask (PODCODE_PUBLIC_PORT) and the git it found,
//!                                      so the files are byte for byte the ones it would write.
//!   POST /__core/push-guard/override  {branch, remotes}: a token for one approved force-push (take_action)
//!   POST /__core/push-guard/redeem    {token, refs, remote}: the pre-push asking about a token
//!   POST /api/push-guard/check|redeem the same, as the hooks call them
//!
//! The front door hands a family only requests with the user's key (ACH-N198), and the hooks carry
//! none: until it admits families that check their own guards, the hooks' calls reach TypeScript, which
//! passes them on here over the keyed /__core/ routes. merge_issue, run_check and review_sandbox stay
//! TypeScript's: they arrive over /api/comms, which this family does not own before R6's routing (R9b).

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

fn route(method: &Method, path: &str) -> Option<Route> {
    if *method != Method::POST {
        return None;
    }
    let path = path.strip_suffix('/').unwrap_or(path).to_ascii_lowercase();
    match path.as_str() {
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

#[derive(Default)]
pub struct ProcessFamily {
    /// The guard as TypeScript last described it; None until its first check.
    guard: Mutex<Option<Guard>>,
    overrides: Overrides,
}

impl ProcessFamily {
    /// The check: with `{url, realGit}` (TypeScript's), the guard is (re)described and written; without,
    /// the guard as last described is checked. `{restored}` names what was put back.
    fn check(&self, body: &Value, ctx: &Context) -> Value {
        let described = body.get("url").and_then(Value::as_str).map(|url| Guard {
            dir: ctx.data_dir.join("git-hooks"),
            url: url.to_string(),
            real_git: body.get("realGit").and_then(Value::as_str).map(str::to_string).unwrap_or_else(|| find_real_git(&ctx.data_dir.join("git-hooks"), std::env::var_os("PATH").as_deref())),
        });
        let mut current = self.guard.lock().unwrap();
        let restored = match described {
            Some(guard) if current.as_ref().is_none_or(|g| g.url != guard.url || g.real_git != guard.real_git) => {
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
    fn handle<'a>(&'a self, req: Request<Incoming>, ctx: &'a Context) -> Reply<'a> {
        Box::pin(async move {
            let Some(which) = route(req.method(), req.uri().path()) else { return Err(req) };
            let body = read_json(req).await;
            Ok(match which {
                Route::Check => json_response(StatusCode::OK, &self.check(&body, ctx)),
                Route::Redeem => self.redeem(&body),
                Route::Override => self.issue(&body),
            })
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
        assert_eq!(route(&Method::POST, "/API/Push-Guard/Redeem/"), Some(Route::Redeem));
        assert_eq!(route(&Method::POST, "/__core/push-guard/override"), Some(Route::Override));
        assert_eq!(route(&Method::GET, "/api/push-guard/check"), None);
        assert_eq!(route(&Method::POST, "/api/push-guard/override"), None, "tokens are issued only over the keyed internal route");
        assert_eq!(route(&Method::POST, "/api/comms"), None, "the tools stay TypeScript's until R6");
    }

    #[cfg(unix)]
    #[test]
    fn the_check_writes_the_guard_typescript_describes_then_puts_back_changes() {
        let ctx = context("check");
        let family = ProcessFamily::default();
        assert_eq!(family.check(&Value::Null, &ctx), json!({ "restored": [] }), "nothing described yet: nothing to do");
        std::fs::create_dir_all(ctx.data_dir.join("git-hooks/overrides")).unwrap();
        let described = json!({ "url": "http://127.0.0.1:4320", "realGit": "/usr/bin/git" });
        assert_eq!(family.check(&described, &ctx), json!({ "restored": [] }));
        let hooks = ctx.data_dir.join("git-hooks");
        assert!(hooks.join("pre-push").exists() && hooks.join("bin/git").exists());
        assert!(!hooks.join("overrides").exists());
        assert!(std::fs::read_to_string(hooks.join("pre-push")).unwrap().contains("url='http://127.0.0.1:4320'"));
        std::fs::write(hooks.join("pre-push"), "exit 0\n").unwrap();
        assert_eq!(family.check(&Value::Null, &ctx), json!({ "restored": ["pre-push"] }), "the hooks' own check");
        assert_eq!(family.check(&described, &ctx), json!({ "restored": [] }));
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
