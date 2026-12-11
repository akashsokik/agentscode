//! The browser sign-in and the front door's check under core=rust (ACH-454, the R13 gate's fourth
//! follow-up), as server/app.ts answers them, so neither needs a TypeScript server:
//!
//! - `GET /login?code=<code>&to=<path>`: open. The one-time sign-in code the server printed. A code
//!   that is not the last one made, or was used, gets 403 and a line of text. A good one is used up
//!   (the next link is printed), clears the legacy cookie, and answers a page that hands a new
//!   browser session to the authentication service worker, then goes to `to` (a path on this server
//!   only, safeNext). The session is the core's (Runtime::sessions); the page and its headers are
//!   app.ts's, byte for byte.
//! - `POST /api/front/check` `{projectId?}`: the user's only (TypeScript's guards). `{}`, or with a
//!   projectId that project's `{id, name, path}` (404 "No project with that id." when there is none).
//!   podcode-core's families asked TypeScript this; under core=rust the core answers it itself.
use super::router::{CoreRequest, CoreRouter, Handler};
use super::runtime::{Runtime, Service};
use crate::proxy::{full, Body};
use hyper::{header::{self, HeaderValue}, Method, Response, StatusCode};
use serde_json::{json, Value};
use std::sync::{Arc, OnceLock, Weak};

/// app.ts's answer to a used or unknown sign-in code.
pub const USED_LINK: &str = "That sign-in link was used already or is not this run's. Look in the PodCode server's terminal for a new one.";
/// app.ts's Content-Security-Policy for the sign-in page.
const LOGIN_CSP: &str = "default-src 'none'; script-src 'unsafe-inline'; worker-src 'self'; connect-src 'self'; frame-ancestors 'none'";

#[derive(Default)]
pub struct UserRoutesService {
    core: Arc<OnceLock<Weak<Runtime>>>,
}

impl Service for UserRoutesService {
    fn name(&self) -> &'static str { "sign-in and the front check" }

    fn routes(&self, router: &mut CoreRouter) -> Result<(), String> {
        let cell = self.core.clone();
        let login: Handler = Arc::new(move |request: CoreRequest| {
            let core = cell.get().and_then(Weak::upgrade);
            Box::pin(async move {
                match core {
                    Some(core) => login(&core, request.req.uri().query().unwrap_or("")),
                    None => super::router::not_ported(),
                }
            })
        });
        router.register(Method::GET, "/login", login)?;
        let cell = self.core.clone();
        let check: Handler = Arc::new(move |request: CoreRequest| {
            let core = cell.get().and_then(Weak::upgrade);
            Box::pin(async move {
                let Some(core) = core else { return super::router::not_ported() };
                let body = match super::routes::read_json(request.req).await {
                    Ok(body) => body.unwrap_or_else(|| json!({})),
                    Err(response) => return response,
                };
                front_check(&core, &body).await
            })
        });
        router.register(Method::POST, "/api/front/check", check)
    }

    fn start(&self, core: Arc<Runtime>) {
        let _ = self.core.set(Arc::downgrade(&core));
    }
}

/// Express's `req.query[key]` for a query string parsed as `qs` does it here: one value is a string;
/// a key given twice is an array, which no string check takes. None for none, or for more than one.
fn one_query_value(query: &str, key: &str) -> Option<String> {
    let mut found = query.split('&').filter_map(|kv| {
        let (k, v) = kv.split_once('=').unwrap_or((kv, ""));
        (super::routes::percent_decode(k) == key).then(|| super::routes::percent_decode(v))
    });
    let first = found.next()?;
    found.next().is_none().then_some(first)
}

/// app.ts GET /login.
pub fn login(core: &Runtime, query: &str) -> Response<Body> {
    let code = one_query_value(query, "code");
    if !core.sessions.redeem_login_code(code.as_deref()) {
        return full(StatusCode::FORBIDDEN, "text/plain; charset=utf-8", USED_LINK);
    }
    // userKey.onLoginUsed: the next link, for another browser.
    core.sessions.print_next();
    let token = core.sessions.new_browser_session();
    let to = one_query_value(query, "to");
    let mut next = String::new();
    crate::state::jsjson::write_str(crate::user_sessions::safe_next(to.as_deref()), &mut next);
    let next = next.replace('<', "\\u003c");
    let page = format!(
        "<!doctype html><title>Signing in to PodCode</title><p>Signing in…</p>
<script>
(async () => {{
  history.replaceState(null, '', '/login');
  await navigator.serviceWorker.register('/browser-auth-sw.js', {{ scope: '/' }});
  const registration = await navigator.serviceWorker.ready;
  const channel = new MessageChannel();
  const saved = new Promise(resolve => channel.port1.onmessage = resolve);
  registration.active.postMessage({{ type: 'podcode:sign-in', token: '{token}' }}, [channel.port2]);
  await saved;
  location.replace({next});
}})().catch(() => {{ document.querySelector('p').textContent = 'Sign-in requires service workers and browser storage. Enable them and use a new sign-in link.'; }});
</script>"
    );
    let mut response = full(StatusCode::OK, "text/html; charset=utf-8", page);
    let headers = response.headers_mut();
    // Clear old host-wide credentials, but never use them, even if another port restores one.
    headers.insert(header::SET_COOKIE, HeaderValue::from_static("podcode_user=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0"));
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(header::REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
    headers.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static(LOGIN_CSP));
    response
}

/// app.ts POST /api/front/check.
pub async fn front_check(core: &Runtime, body: &Value) -> Response<Body> {
    let json_response = |status: StatusCode, value: Value| full(status, "application/json; charset=utf-8", value.to_string());
    let Some(project_id) = body.get("projectId") else { return json_response(StatusCode::OK, json!({})) };
    // manager.project(String(projectId)).
    let id = crate::state::js::string(Some(project_id));
    match core.store.lock().await.project(&id) {
        Some(project) => json_response(StatusCode::OK, json!({ "project": { "id": project.get("id"), "name": project.get("name"), "path": project.get("path") } })),
        None => json_response(StatusCode::NOT_FOUND, json!({ "error": "No project with that id." })),
    }
}

#[cfg(test)]
#[path = "user_routes_tests.rs"]
mod tests;
