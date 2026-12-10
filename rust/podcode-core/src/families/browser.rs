//! R11-16 (ACH-378): the browser bridge's reads under `"core": "rust"`.
//!
//! - `GET /api/agents/:id/browser-shots/:file`: a screenshot an agent's browser tool saved in its
//!   home (manager.ts browserShot), sent as server/app.ts sendStoredImage sends it.
//! - `GET /api/browser/tabs`: the agents' browser tabs a paired machine may see (remoteBrowserTabs).
//!   The tabs themselves stay in TypeScript, where Electron's `/browser-bridge` socket reports them
//!   until R13: the family reads them over TypeScript's run-key bridge
//!   (`GET /api/internal/browser/tabs`) and filters them against the core's agents.
//!
//! Under `"core": "ts"` both go to TypeScript, as before.
use crate::family::{Context, Family, Reply};
use crate::proxy::{self, full, Body};
use bytes::Bytes;
use http_body_util::{BodyExt, Full, Limited};
use hyper::{body::Incoming, header, Method, Request, Response, StatusCode};
use serde_json::{json, Value};
use std::time::Duration;

pub struct Browser;

enum Route {
    Shot(String, String),
    Tabs,
    /// TypeScript's nudge that the agents' tabs changed (ACH-427): paired devices are told.
    TabsChanged,
}

/// Where TypeScript tells the core the agents' browser tabs changed (POST, the user's key): the
/// core reads them over the run-key bridge itself and sends paired devices their part.
pub const TABS_CHANGED: &str = "/api/core/browser-tabs-changed";

fn route(req: &Request<Incoming>) -> Option<Route> {
    if req.method() == Method::POST && req.uri().path() == TABS_CHANGED {
        return Some(Route::TabsChanged);
    }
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

/// The agents' browser tabs a paired device may see (remoteBrowserTabs against the core's agents
/// now); None when TypeScript cannot say.
pub(crate) async fn device_tabs(ctx: &Context, core: &crate::core_runtime::Runtime) -> Option<Value> {
    let tabs = typescript_tabs(ctx).await?;
    let agents: Vec<Value> = core.store.lock().await.agents().cloned().collect();
    Some(podcode_core::core_routes::routes::remote_browser_tabs(&tabs, &Value::Array(agents)))
}

/// The tabs changed: paired devices get the list, with `opened` when that tab is one they may see
/// (remoteServer.ts browserTabs, broadcastRemote).
async fn tabs_changed(ctx: &Context, core: &crate::core_runtime::Runtime, opened: Option<String>) {
    let Some(tabs) = device_tabs(ctx, core).await else { return };
    let opened = opened.filter(|id| tabs.as_array().is_some_and(|t| t.iter().any(|tab| tab["id"] == id.as_str())));
    let mut event = json!({ "type": "browserTabs", "tabs": tabs });
    if let Some(id) = opened {
        event["opened"] = Value::String(id);
    }
    if let Ok(event) = podcode_core::core_routes::events::ServerEvent::parse(event) {
        core.hub.broadcast(&event, None, podcode_core::core_routes::events::Audience::Remote);
    }
}

/// TypeScript's tabs, over its run-key bridge; None when it cannot say.
async fn typescript_tabs(ctx: &Context) -> Option<Value> {
    let key = ctx.bridge_key()?;
    let request = Request::get("/api/internal/browser/tabs")
        .header(header::HOST, format!("127.0.0.1:{}", ctx.upstream))
        .header("x-podcode-user", key)
        .body(Full::new(Bytes::new()))
        .ok()?;
    tokio::time::timeout(Duration::from_secs(10), async {
        let mut sender = proxy::connect::<Full<Bytes>>(ctx.upstream).await.ok()?;
        let response = sender.send_request(request).await.ok()?;
        if response.status() != StatusCode::OK {
            return None;
        }
        let bytes = Limited::new(response.into_body(), 8 * 1024 * 1024).collect().await.ok()?.to_bytes();
        serde_json::from_slice::<Value>(&bytes).ok().filter(Value::is_array)
    })
    .await
    .ok()
    .flatten()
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
                Some(Route::TabsChanged) => {
                    let body = Limited::new(req.into_body(), 4096).collect().await.map(|c| c.to_bytes()).unwrap_or_default();
                    let opened = serde_json::from_slice::<Value>(&body).ok().and_then(|v| v.get("opened").and_then(Value::as_str).map(String::from));
                    tabs_changed(ctx, core, opened).await;
                    Response::builder().status(StatusCode::NO_CONTENT).body(Full::new(Bytes::new()).map_err(|never| match never {}).boxed_unsync()).unwrap()
                }
                Some(Route::Shot(agent, file)) => shot(core, &agent, &file).await,
                Some(Route::Tabs) => match typescript_tabs(ctx).await {
                    Some(tabs) => {
                        let agents: Vec<Value> = core.store.lock().await.agents().cloned().collect();
                        let body = podcode_core::core_routes::routes::remote_browser_tabs(&tabs, &Value::Array(agents));
                        full(StatusCode::OK, "application/json; charset=utf-8", body.to_string())
                    }
                    None => crate::core_runtime::router::not_ported(),
                },
                None => return Err(req),
            })
        })
    }
}

#[cfg(test)]
#[path = "browser_tests.rs"]
mod tests;
