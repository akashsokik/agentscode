//! R11-16 (ACH-378): the browser bridge's reads under `"core": "rust"`.
//!
//! - `GET /api/agents/:id/browser-shots/:file`: a screenshot an agent's browser tool saved in its
//!   home (manager.ts browserShot), sent as server/app.ts sendStoredImage sends it.
//! - `GET /api/browser/tabs`: the agents' browser tabs a paired machine may see (remoteBrowserTabs):
//!   the core's own, as Electron main reports them on the core's `/browser-bridge` (R13b, ACH-445;
//!   core/browser_bridge.rs), filtered against the core's agents.
//!
//! Under `"core": "ts"` both go to TypeScript, as before.
use crate::family::{Context, Family, Reply};
use crate::proxy::{full, Body};
use hyper::{body::Incoming, header, Method, Request, Response, StatusCode};
use serde_json::json;

pub struct Browser;

enum Route {
    Shot(String, String),
    Tabs,
}

fn route(req: &Request<Incoming>) -> Option<Route> {
    if req.method() != Method::GET {
        return None;
    }
    let path = req.uri().path().trim_end_matches('/');
    if path == "/api/browser/tabs" {
        return Some(Route::Tabs);
    }
    let rest = path.strip_prefix("/api/agents/")?;
    let (id, file) = rest.split_once("/browser-shots/")?;
    (!id.is_empty() && !id.contains('/') && !file.is_empty() && !file.contains('/')).then(|| Route::Shot(decode(id), decode(file)))
}

/// A path segment as Express's params decode it.
fn decode(segment: &str) -> String {
    let bytes = segment.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match segment.get(i + 1..i + 3).filter(|_| bytes[i] == b'%').and_then(|hex| u8::from_str_radix(hex, 16).ok()) {
            Some(b) => { out.push(b); i += 3; }
            None => { out.push(bytes[i]); i += 1; }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn json_error(status: StatusCode, error: &str) -> Response<Body> {
    full(status, "application/json; charset=utf-8", json!({ "error": error }).to_string())
}

/// browserShot: a `[\w-]+.png` name (else 404), an agent the core has (else 404), a file there.
async fn shot(core: &crate::core_runtime::Runtime, agent: &str, file: &str) -> Response<Body> {
    let name_ok = file.strip_suffix(".png").is_some_and(|stem| !stem.is_empty() && stem.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'));
    if !name_ok {
        return json_error(StatusCode::NOT_FOUND, "No such screenshot.");
    }
    if core.store.lock().await.agent(agent).is_none() {
        return json_error(StatusCode::NOT_FOUND, "No agent with that id.");
    }
    let path = core.data_dir.join("agents").join(agent).join("browser").join(file);
    match tokio::task::spawn_blocking(move || std::fs::read(path)).await.ok().and_then(Result::ok) {
        None => json_error(StatusCode::NOT_FOUND, "No such screenshot."),
        Some(bytes) => {
            // sendStoredImage: its type, never sniffed, cached for good.
            let mut response = full(StatusCode::OK, "image/png", bytes);
            let headers = response.headers_mut();
            headers.insert("x-content-type-options", header::HeaderValue::from_static("nosniff"));
            headers.insert(header::CACHE_CONTROL, header::HeaderValue::from_static("private, max-age=31536000, immutable"));
            response
        }
    }
}

impl Family for Browser {
    fn name(&self) -> &'static str {
        "browser"
    }
    fn owns(&self, req: &Request<Incoming>) -> bool {
        route(req).is_some()
    }
    fn handle<'a>(&'a self, req: Request<Incoming>, ctx: &'a Context) -> Reply<'a> {
        Box::pin(async move {
            let Some(core) = ctx.core() else { return Err(req) };
            Ok(match route(&req) {
                Some(Route::Shot(agent, file)) => shot(core, &agent, &file).await,
                Some(Route::Tabs) => {
                    let body = crate::core_runtime::browser_bridge::device_tabs(core).await;
                    full(StatusCode::OK, "application/json; charset=utf-8", body.to_string())
                }
                None => return Err(req),
            })
        })
    }
}

#[cfg(test)]
#[path = "browser_tests.rs"]
mod tests;
