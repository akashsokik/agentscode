//! ACH-305: the read-only storage family. Live source/color/locale order and cleanup generation
//! come from TS's desktop-key-only bridge; under core=rust from the core itself, which also answers
//! the bridge and reveal (ACH-364), and the cleanup: its candidates, the cleanup and emptying backups
//! (ACH-385, storage/cleanup.rs). Each cleanup and emptying moves the generation on, so the next
//! scan is fresh (ACH-65). Under core=ts the cleanup stays TypeScript's, untouched.
use crate::{
    family::{Context, Family, Reply},
    proxy::{self, Body},
    storage::{cache::Cache, Source},
};
use bytes::Bytes;
use http_body_util::{BodyExt, Full, Limited};
use hyper::{body::Incoming, header, Method, Request, Response, StatusCode};
use serde::Deserialize;
use std::time::Duration;

#[derive(Default)]
pub struct Storage {
    cache: Cache,
    /// Cleanups and emptyings so far under core=rust: the generation's second part.
    cleanups: std::sync::atomic::AtomicU64,
}
#[derive(Deserialize)]
struct Envelope {
    generation: String,
    #[serde(flatten)]
    source: Source,
}
const BUDGET: Duration = Duration::from_secs(10);

fn path_is(path: &str, wanted: &str) -> bool {
    path == wanted || path.strip_suffix('/') == Some(wanted)
}
fn decode(raw: &str) -> String {
    let mut out = Vec::new();
    let bytes = raw.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Some(n) = std::str::from_utf8(&bytes[i + 1..i + 3])
                .ok()
                .and_then(|h| u8::from_str_radix(h, 16).ok())
            {
                out.push(n);
                i += 3;
                continue;
            }
        }
        out.push(if bytes[i] == b'+' { b' ' } else { bytes[i] });
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}
/// Express's simple query parser: one refresh=true, among its first 1000 raw pairs; duplicates
/// produce an array and therefore are not === 'true'. Unknown and bracketed names are irrelevant.
fn refresh(query: Option<&str>) -> bool {
    let values: Vec<_> = query
        .unwrap_or("")
        .split('&')
        .take(1000)
        .filter_map(|pair| {
            let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
            (decode(k) == "refresh").then(|| decode(v))
        })
        .collect();
    values == ["true"]
}
/// This process's part of the generation: a cache from an earlier core never passes for this one's.
static INSTANCE: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| {
    let mut b = [0u8; 16];
    let _ = getrandom::fill(&mut b);
    b.iter().map(|x| format!("{x:02x}")).collect()
});

/// StorageUsage.bridgeSource from the core's Store (ACH-364): the data dir, the worktrees root, the
/// cleanup generation (`cleanups` so far, ACH-385), and each agent with its look's fill and its
/// place by name.
pub async fn core_source(core: &crate::core_runtime::Runtime, cleanups: u64) -> serde_json::Value {
    use podcode_core::agent_rules::{agent_look, avatar_fill};
    let agents: Vec<serde_json::Value> = core.store.lock().await.agents().cloned().collect();
    // a.name.localeCompare(b.name): names are unique ignoring case, so the base order decides.
    let mut by_name: Vec<usize> = (0..agents.len()).collect();
    by_name.sort_by(|&a, &b| podcode_core::remote_routes::collate(agents[a]["name"].as_str().unwrap_or_default(), agents[b]["name"].as_str().unwrap_or_default()));
    let mut order = vec![0; agents.len()];
    for (place, &i) in by_name.iter().enumerate() { order[i] = place; }
    let rows: Vec<serde_json::Value> = agents
        .iter()
        .enumerate()
        .map(|(i, a)| serde_json::json!({ "id": a["id"], "name": a["name"], "worktree": a.get("worktree").cloned().unwrap_or(serde_json::Value::Null), "color": avatar_fill(agent_look(a).color), "nameOrder": order[i] }))
        .collect();
    serde_json::json!({ "dataDir": core.data_dir, "worktreesRoot": core.data_dir.join("worktrees"), "generation": format!("{}:{cleanups}", *INSTANCE), "agents": rows })
}

async fn source(ctx: &Context, cleanups: u64) -> Option<Envelope> {
    if let Some(core) = ctx.core() {
        return serde_json::from_value(core_source(core, cleanups).await).ok();
    }
    tokio::time::timeout(BUDGET, async {
        let request = Request::builder()
            .method(Method::GET)
            .uri("/api/internal/storage/source")
            .header(header::HOST, format!("127.0.0.1:{}", ctx.upstream))
            .header("x-podcode-user", ctx.bridge_key()?)
            .body(Full::new(Bytes::new()))
            .ok()?;
        let mut sender = proxy::connect::<Full<Bytes>>(ctx.upstream).await.ok()?;
        let response = sender.send_request(request).await.ok()?;
        if response.status() != StatusCode::OK {
            return None;
        }
        let bytes = Limited::new(response.into_body(), 8 * 1024 * 1024)
            .collect()
            .await
            .ok()?
            .to_bytes();
        let result: Envelope = serde_json::from_slice(&bytes).ok()?;
        (!result.generation.is_empty()).then_some(result)
    })
    .await
    .ok()
    .flatten()
}
impl Storage {
    fn generation(&self) -> u64 {
        self.cleanups.load(std::sync::atomic::Ordering::SeqCst)
    }

    /// After a cleanup or an emptying, whatever it changed: the next scan is a fresh one (ACH-65).
    async fn invalidate(&self) {
        self.cleanups.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        self.cache.clear().await;
    }

    /// storageCleanupRoutes.ts under core=rust: the candidates, a cleanup, emptying backups.
    async fn cleanup_route(&self, core: &std::sync::Arc<crate::core_runtime::Runtime>, ctx: &Context, req: Request<Incoming>) -> Response<Body> {
        #[cfg(test)]
        use cleanup_route_tests::service as cleanup;
        #[cfg(not(test))]
        use crate::storage::cleanup;
        let deps = cleanup_deps(core, ctx);
        if req.method() == Method::GET {
            return match tokio::task::spawn_blocking(move || cleanup::list_candidates(&deps)).await {
                Ok(Ok(candidates)) => json_reply(StatusCode::OK, &serde_json::json!({ "candidates": candidates })),
                Ok(Err(error)) => json_reply(StatusCode::INTERNAL_SERVER_ERROR, &serde_json::json!({ "error": error })),
                Err(error) => json_reply(StatusCode::INTERNAL_SERVER_ERROR, &serde_json::json!({ "error": error.to_string() })),
            };
        }
        let emptying = path_is(req.uri().path(), "/api/storage/backups/empty");
        let body = match crate::core_runtime::routes::read_json(req).await {
            Ok(body) => body,
            Err(refused) => return refused,
        };
        if emptying {
            if body.as_ref().and_then(|b| b.get("confirm")) != Some(&serde_json::Value::Bool(true)) {
                return json_reply(StatusCode::BAD_REQUEST, &serde_json::json!({ "error": "Confirm before permanently emptying storage-cleanup backups." }));
            }
            let done = tokio::task::spawn_blocking(move || cleanup::empty_backups(&deps)).await;
            self.invalidate().await;
            return match done {
                Ok(Ok(freed)) => json_reply(StatusCode::OK, &freed),
                Ok(Err(error)) => json_reply(StatusCode::INTERNAL_SERVER_ERROR, &serde_json::json!({ "error": error })),
                Err(error) => json_reply(StatusCode::INTERNAL_SERVER_ERROR, &serde_json::json!({ "error": error.to_string() })),
            };
        }
        let Some(ids) = body.as_ref().and_then(|b| b.get("ids")).filter(|ids| ids.is_array()).cloned() else {
            return json_reply(StatusCode::BAD_REQUEST, &serde_json::json!({ "error": "Choose candidate ids." }));
        };
        let done = tokio::task::spawn_blocking(move || cleanup::cleanup(&ids, &deps)).await;
        // As the route's finally: after any cleanup that began, refused or not.
        self.invalidate().await;
        match done {
            Ok(Ok(result)) => json_reply(StatusCode::OK, &result),
            Ok(Err((status, error))) => json_reply(StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR), &serde_json::json!({ "error": error })),
            Err(error) => json_reply(StatusCode::INTERNAL_SERVER_ERROR, &serde_json::json!({ "error": error.to_string() })),
        }
    }

    async fn answer(&self, ctx: &Context, force: bool, head: bool) -> Option<Response<Body>> {
        // Read the epoch on cache hits too. Re-check after scanning to catch cleanup in the middle
        // of the scan even when no other storage request arrived to observe the invalidation.
        for _ in 0..3 {
            let before = source(ctx, self.generation()).await?;
            let snapshot = self
                .cache
                .get(before.source, before.generation.clone(), force)
                .await?;
            let after = source(ctx, self.generation()).await?;
            if before.generation != after.generation {
                self.cache.clear().await;
                continue;
            }
            let bytes = serde_json::to_vec(&*snapshot).ok()?;
            return Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
                .header(header::CONTENT_LENGTH, bytes.len())
                .body(
                    Full::new(if head {
                        Bytes::new()
                    } else {
                        Bytes::from(bytes)
                    })
                    .map_err(|never| match never {})
                    .boxed_unsync(),
                )
                .ok();
        }
        None
    }
}
impl Family for Storage {
    fn name(&self) -> &'static str {
        "storage"
    }
    fn owns(&self, req: &Request<Incoming>) -> bool {
        (matches!(*req.method(), Method::GET | Method::HEAD)
            && path_is(req.uri().path(), "/api/storage"))
            // Under core=rust only: the core's bridge and reveal (handed back to TypeScript otherwise).
            || (*req.method() == Method::GET && req.uri().path() == "/api/internal/storage/source")
            || (*req.method() == Method::POST && path_is(req.uri().path(), "/api/storage/reveal"))
            || (*req.method() == Method::POST && path_is(req.uri().path(), "/api/storage/refresh"))
            || is_cleanup_route(req)
    }
    fn handle<'a>(&'a self, req: Request<Incoming>, ctx: &'a Context) -> Reply<'a> {
        Box::pin(async move {
            if is_cleanup_route(&req) {
                // Under core=ts the cleanup is TypeScript's: handed back unread.
                let Some(core) = ctx.core() else { return Err(req) };
                return Ok(self.cleanup_route(core, ctx, req).await);
            }
            if req.uri().path() == "/api/internal/storage/source" {
                let Some(core) = ctx.core() else { return Err(req) };
                // The desktop run key only: never a browser session or an agent (storageRoutes.ts).
                if !ctx.authorized(&req) {
                    return Ok(json_reply(StatusCode::UNAUTHORIZED, &serde_json::json!({ "error": "The storage bridge needs the core key." })));
                }
                return Ok(json_reply(StatusCode::OK, &core_source(core, self.generation()).await));
            }
            if path_is(req.uri().path(), "/api/storage/reveal") {
                let Some(core) = ctx.core() else { return Err(req) };
                return Ok(reveal(core, req).await);
            }
            let head = req.method() == Method::HEAD;
            if req.method() != Method::POST {
                // Express parses JSON bodies even on a GET. Leave any such unusual request intact.
                if req.headers().contains_key(header::TRANSFER_ENCODING)
                    || req
                        .headers()
                        .get(header::CONTENT_LENGTH)
                        .is_some_and(|h| h != "0")
                {
                    return Err(req);
                }
                let force = refresh(req.uri().query());
                if let Some(response) = self.answer(ctx, force, head).await {
                    return Ok(response);
                }
                self.cache.clear().await;
                return Err(req);
            }
            // The refresh route ignores its body, but Express's origin/JSON guards must still apply.
            // A request whose guards we cannot prove stays TS's; consume only a known small body.
            let local_origin = req.headers().get(header::ORIGIN).is_none_or(|v| {
                req.headers().get(header::HOST).is_some_and(|host| {
                    v.as_bytes() == format!("http://{}", host.to_str().unwrap_or("")).as_bytes()
                })
            });
            if !local_origin || req.headers().contains_key(header::CONTENT_ENCODING) {
                self.cache.clear().await;
                return Err(req);
            }
            match proxy::read_small_body(req, 2 * 1024 * 1024, BUDGET).await {
                proxy::SmallBody::Untouched(req) => {
                    self.cache.clear().await;
                    Err(req)
                }
                proxy::SmallBody::Failed(response) => {
                    self.cache.clear().await;
                    Ok(response)
                }
                proxy::SmallBody::Read(parts, bytes) => {
                    let json = parts
                        .headers
                        .get(header::CONTENT_TYPE)
                        .and_then(|h| h.to_str().ok())
                        .is_some_and(|s| {
                            let value = s.to_ascii_lowercase().replace(' ', "");
                            value == "application/json" || value == "application/json;charset=utf-8"
                        });
                    let valid = bytes.is_empty()
                        || (json
                            && serde_json::from_slice::<serde_json::Value>(&bytes)
                                .ok()
                                .is_some_and(|v| v.is_object() || v.is_array()));
                    if valid {
                        if let Some(response) = self.answer(ctx, true, false).await {
                            return Ok(response);
                        }
                    }
                    self.cache.clear().await;
                    if ctx.core().is_some() {
                        // Never TypeScript's under core=rust. What express.json would refuse before
                        // the route is refused here alike (ACH-385); a body it would not read (not
                        // JSON) is ignored, and the refresh answered.
                        if let Some(refused) = json_body_refusal(&parts.headers, &bytes) {
                            return Ok(refused);
                        }
                        if !valid && !is_json_type(&parts.headers) {
                            if let Some(response) = self.answer(ctx, true, false).await {
                                return Ok(response);
                            }
                        }
                        return Ok(crate::core_runtime::router::not_ported());
                    }
                    Ok(proxy::forward_buffered(ctx.upstream, parts, bytes).await)
                }
            }
        })
    }
}

/// Whether express.json reads this body: an application/json content type, whatever its parameters.
fn is_json_type(headers: &hyper::HeaderMap) -> bool {
    headers.get(header::CONTENT_TYPE).and_then(|h| h.to_str().ok()).is_some_and(|t| t.split(';').next().unwrap_or("").trim().eq_ignore_ascii_case("application/json"))
}

/// What express.json answers before any route for a JSON body it will not take (ACH-385): 415 for a
/// charset other than UTF ("unsupported charset", body-parser's text), 400 for one that is not a JSON
/// object or array. None: a body it takes, or one it does not read.
fn json_body_refusal(headers: &hyper::HeaderMap, bytes: &[u8]) -> Option<Response<Body>> {
    if !is_json_type(headers) || bytes.is_empty() {
        return None;
    }
    let media = headers.get(header::CONTENT_TYPE).and_then(|h| h.to_str().ok()).unwrap_or("");
    let charset = media.split(';').skip(1).find_map(|p| p.split_once('=').filter(|(k, _)| k.trim().eq_ignore_ascii_case("charset")).map(|(_, v)| v.trim().trim_matches('"').to_ascii_lowercase())).unwrap_or_else(|| "utf-8".into());
    if !charset.starts_with("utf-") {
        return Some(json_reply(StatusCode::UNSUPPORTED_MEDIA_TYPE, &serde_json::json!({ "error": format!("unsupported charset \"{}\"", charset.to_ascii_uppercase()) })));
    }
    let strict = bytes.iter().find(|b| !matches!(b, b' ' | b'\t' | b'\n' | b'\r')).is_none_or(|b| *b == b'{' || *b == b'[');
    let parsed = strict && serde_json::from_slice::<serde_json::Value>(bytes).is_ok_and(|v| v.is_object() || v.is_array());
    (!parsed).then(|| json_reply(StatusCode::BAD_REQUEST, &serde_json::json!({ "error": "Invalid JSON." })))
}

/// The cleanup's routes (storageCleanupRoutes.ts).
fn is_cleanup_route(req: &Request<Incoming>) -> bool {
    let path = req.uri().path();
    (*req.method() == Method::GET && path_is(path, "/api/storage/cleanup/candidates"))
        || (*req.method() == Method::POST && (path_is(path, "/api/storage/cleanup") || path_is(path, "/api/storage/backups/empty")))
}

/// The cleanup's view of the core: its data dir, and the agents and projects as they are at each check.
/// storageCleanupRoutes.ts's deps: the core's agents and projects, and the desktop app's runtime as
/// app.ts gives it (`IN_DESKTOP_APP ? NODE_RUNTIME.command`), here Electron's `--desktop-runtime`. Without
/// one, Protection stands in with this binary, as TypeScript does with its own Node (ACH-385 M1).
fn cleanup_deps(core: &std::sync::Arc<crate::core_runtime::Runtime>, ctx: &Context) -> crate::storage::cleanup::Deps {
    use crate::storage::cleanup::{Deps, Owner, WorktreeRef};
    use std::path::PathBuf;
    let text = |v: &serde_json::Value, k: &str| v.get(k).and_then(serde_json::Value::as_str).unwrap_or_default().to_string();
    let agents_core = core.clone();
    let projects_core = core.clone();
    Deps {
        data_dir: core.data_dir.clone(),
        desktop_executable: ctx.desktop_runtime().map(std::path::Path::to_path_buf),
        // Read on the blocking thread the cleanup runs on.
        agents: std::sync::Arc::new(move || {
            agents_core
                .store
                .blocking_lock()
                .agents()
                .map(|a| Owner {
                    id: text(a, "id"),
                    name: text(a, "name"),
                    home: PathBuf::from(text(a, "home")),
                    status: text(a, "status"),
                    worktree: a.get("worktree").filter(|w| w.is_object()).map(|w| WorktreeRef {
                        path: PathBuf::from(text(w, "path")),
                        cwd: PathBuf::from(text(w, "cwd")),
                        branch: text(w, "branch"),
                        repo_root: PathBuf::from(text(w, "repoRoot")),
                        git_dir: PathBuf::from(text(w, "gitDir")),
                    }),
                })
                .collect()
        }),
        projects: std::sync::Arc::new(move || projects_core.store.blocking_lock().projects().map(|p| PathBuf::from(text(p, "path"))).collect()),
        git_env: Vec::new(),
    }
}

fn json_reply(status: StatusCode, value: &serde_json::Value) -> Response<Body> {
    proxy::full(status, "application/json; charset=utf-8", value.to_string())
}

/// storageRoutes.ts POST /api/storage/reveal under core=rust: one of PodCode's own folders opened in
/// the file manager (an agent's home, the data dir, its backups), never anything outside it.
async fn reveal(core: &crate::core_runtime::Runtime, req: Request<Incoming>) -> Response<Body> {
    let is_json = req.headers().get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).is_some_and(|v| v.contains("json"));
    let bytes = match Limited::new(req.into_body(), 2 * 1024 * 1024).collect().await {
        Ok(c) => c.to_bytes(),
        Err(_) => return json_reply(StatusCode::PAYLOAD_TOO_LARGE, &serde_json::json!({ "error": "request entity too large" })),
    };
    let body: serde_json::Value = if is_json && !bytes.is_empty() {
        match serde_json::from_slice(&bytes) { Ok(v) => v, Err(_) => return json_reply(StatusCode::BAD_REQUEST, &serde_json::json!({ "error": "Invalid JSON." })) }
    } else {
        serde_json::json!({})
    };
    let refuse = |status: StatusCode, error: &str| json_reply(status, &serde_json::json!({ "error": error }));
    let data_dir = core.data_dir.clone();
    let target = match body.get("agentId") {
        Some(id) if !id.is_null() => {
            let known = match id.as_str() { Some(id) => core.store.lock().await.agent(id).is_some(), None => false };
            if !known { return refuse(StatusCode::NOT_FOUND, "Agent not found."); }
            data_dir.join("agents").join(id.as_str().unwrap_or_default())
        }
        _ => match body.get("target").and_then(serde_json::Value::as_str) {
            Some("data") => data_dir.clone(),
            Some("backups") => data_dir.join("backups"),
            _ => return refuse(StatusCode::BAD_REQUEST, "Choose a PodCode folder."),
        },
    };
    let Ok(root) = std::fs::canonicalize(&data_dir) else { return refuse(StatusCode::NOT_FOUND, "The requested folder does not exist.") };
    let resolved = match std::fs::canonicalize(&target) {
        Ok(p) => p,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return refuse(StatusCode::NOT_FOUND, "The requested folder does not exist."),
        Err(e) => return refuse(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
    };
    if !resolved.starts_with(&root) || !resolved.is_dir() {
        return refuse(StatusCode::FORBIDDEN, "Only folders inside PodCode data can be opened.");
    }
    let opener = if cfg!(target_os = "macos") { "open" } else if cfg!(windows) { "explorer.exe" } else { "xdg-open" };
    let opened = tokio::process::Command::new(opener).arg(&resolved).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).status().await;
    match opened {
        Ok(status) if status.success() => json_reply(StatusCode::OK, &serde_json::json!({ "opened": true })),
        _ => refuse(StatusCode::INTERNAL_SERVER_ERROR, "Could not open the folder."),
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn refresh_is_express_strict_equality() {
        for q in [
            "refresh=true",
            "refresh=%74rue",
            "x=1&refresh=true",
            "re%66resh=true",
        ] {
            assert!(refresh(Some(q)), "{q}");
        }
        for q in [
            "refresh=1",
            "refresh=True",
            "refresh=true&refresh=true",
            "refresh[]=true",
            "refresh=true+",
        ] {
            assert!(!refresh(Some(q)), "{q}");
        }
        assert!(!refresh(Some(&format!("{}refresh=true", "&".repeat(1000)))));
        assert!(path_is("/api/storage/", "/api/storage"));
        assert!(!path_is("/API/storage", "/api/storage"));
    }

    #[test]
    fn json_bodies_are_refused_as_express_json_refuses_them() {
        let headers = |t: &str| {
            let mut h = hyper::HeaderMap::new();
            h.insert(header::CONTENT_TYPE, t.parse().unwrap());
            h
        };
        let status = |t: &str, body: &[u8]| json_body_refusal(&headers(t), body).map(|r| r.status().as_u16());
        assert_eq!(status("application/json; charset=iso-8859-1", b"{}"), Some(415));
        assert_eq!(status("application/json; charset=\"latin1\"", b"{}"), Some(415));
        assert_eq!(status("application/json", b"{broken"), Some(400));
        assert_eq!(status("application/json", b"\"text\""), Some(400), "strict: an object or an array");
        assert_eq!(status("application/json", b"7"), Some(400));
        assert_eq!(status("application/json; charset=UTF-8", b" {}"), None);
        assert_eq!(status("application/json", b""), None, "an empty body is {{}}");
        assert_eq!(status("text/plain", b"{broken"), None, "a body express.json does not read");
    }
}

#[cfg(test)]
mod bridge_tests {
    use super::*;
    use crate::events::NoHooks;
    use crate::proxy::Front;
    use hyper::{server::conn::http1, service::service_fn};
    use hyper_util::rt::TokioIo;
    use std::{
        convert::Infallible,
        sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        },
    };
    use tokio::net::TcpListener;
    #[tokio::test]
    async fn a_cached_scan_still_requires_a_readable_generation_on_every_request() {
        let home = std::env::temp_dir().join(format!(
            "podcode-storage-bridge-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&home).unwrap();
        let mode = Arc::new(AtomicUsize::new(0));
        let data = serde_json::json!({"generation":"one", "dataDir":home, "worktreesRoot":home.join("worktrees"), "agents":[]});
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream = listener.local_addr().unwrap().port();
        let mode_server = mode.clone();
        tokio::spawn(async move {
            loop {
                let (stream, _) = listener.accept().await.unwrap();
                let mode = mode_server.clone();
                let data = data.clone();
                tokio::spawn(async move {
                    let service = service_fn(move |req: Request<Incoming>| {
                        let mode = mode.load(Ordering::SeqCst);
                        let data = data.clone();
                        async move {
                            let (status, body) =
                                if req.uri().path() != "/api/internal/storage/source" {
                                    (StatusCode::OK, "{\"owner\":\"ts\"}".into())
                                } else {
                                    assert_eq!(
                                        req.headers().get("x-podcode-user").unwrap(),
                                        "desktop-key"
                                    );
                                    match mode {
                                        0 => (StatusCode::OK, data.to_string()),
                                        1 => (StatusCode::OK, "{\"agents\":[]}".into()),
                                        2 => (StatusCode::SERVICE_UNAVAILABLE, "{}".into()),
                                        _ => (StatusCode::OK, "not JSON".into()),
                                    }
                                };
                            Ok::<_, Infallible>(
                                Response::builder()
                                    .status(status)
                                    .body(Full::new(Bytes::from(body)))
                                    .unwrap(),
                            )
                        }
                    });
                    let _ = http1::Builder::new()
                        .serve_connection(TokioIo::new(stream), service)
                        .await;
                });
            }
        });
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let front = Front {
            upstream,
            hooks: Arc::new(NoHooks),
            families: vec![Arc::new(Storage::default())],
            context: Context::new(home.clone(), upstream, Some("desktop-key".into())),
        };
        tokio::spawn(proxy::serve(listener, Some(Arc::new(front))));
        for bad in 0..4 {
            mode.store(bad, Ordering::SeqCst);
            let mut sender = proxy::connect::<Full<Bytes>>(port).await.unwrap();
            let request = Request::builder()
                .uri("/api/storage")
                .header(header::HOST, "localhost")
                .header("x-podcode-user", "desktop-key")
                .body(Full::new(Bytes::new()))
                .unwrap();
            let response = sender.send_request(request).await.unwrap();
            let body = response.into_body().collect().await.unwrap().to_bytes();
            let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
            if bad == 0 && cfg!(unix) {
                assert_eq!(json["status"], "complete");
            } else {
                assert_eq!(json["owner"], "ts");
            }
        }
        std::fs::remove_dir_all(home).unwrap();
    }
}

/// ACH-385: the cleanup's routes through the front door. Under core=ts they are TypeScript's, handed
/// over unread; under core=rust the core answers them, and the generation moves on exactly when
/// storageCleanupRoutes.ts invalidates: after a cleanup that began (refused inside or not) and after
/// an emptying, never on a read, a missing `ids` or an unconfirmed emptying.
#[cfg(test)]
mod cleanup_route_tests {
    use super::*;
    use crate::events::NoHooks;
    use crate::proxy::Front;
    use hyper::{server::conn::http1, service::service_fn};
    use hyper_util::rt::TokioIo;
    use std::sync::{Arc, Mutex};
    use tokio::net::TcpListener;

    const KEY: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    // Only the registered disposable home gets a service failure after a real filesystem change.
    pub(super) mod service {
        use crate::storage::cleanup::{self, Deps, Refusal};
        pub use cleanup::list_candidates;
        use serde_json::Value;
        pub static HOME: std::sync::OnceLock<std::path::PathBuf> = std::sync::OnceLock::new();

        pub fn cleanup(ids: &Value, deps: &Deps) -> Result<Value, Refusal> {
            if HOME.get() != Some(&deps.data_dir) {
                return cleanup::cleanup(ids, deps);
            }
            std::fs::rename(deps.data_dir.join("output"), deps.data_dir.join("backup")).unwrap();
            Err((500, "cleanup failed after move".into()))
        }

        pub fn empty_backups(deps: &Deps) -> Result<Value, String> {
            if HOME.get() != Some(&deps.data_dir) {
                return cleanup::empty_backups(deps);
            }
            std::fs::remove_dir_all(deps.data_dir.join("backup")).unwrap();
            Err("empty failed after removal".into())
        }
    }

    #[tokio::test]
    async fn both_posts_invalidate_after_partial_failure() {
        let (port, _, dir) = door(true).await;
        service::HOME.set(dir.path().to_owned()).unwrap();
        let output = dir.path().join("output");
        let backup = dir.path().join("backup");
        std::fs::create_dir(&output).unwrap();
        std::fs::write(output.join("file"), "payload").unwrap();
        let initial = generation(port).await;
        let prefix = initial.strip_suffix(":0").unwrap();
        let ids = serde_json::json!({"ids":["a".repeat(64)]});
        assert_eq!(send(port, Method::POST, "/api/storage/cleanup", Some(ids)).await,
            (500, serde_json::json!({"error":"cleanup failed after move"})));
        assert!(!output.exists() && backup.join("file").exists());
        assert_eq!(generation(port).await, format!("{prefix}:1"));
        assert_eq!(send(port, Method::POST, "/api/storage/backups/empty", Some(serde_json::json!({"confirm":true}))).await,
            (500, serde_json::json!({"error":"empty failed after removal"})));
        assert!(!backup.exists());
        assert_eq!(generation(port).await, format!("{prefix}:2"));
    }

    /// A stand-in TypeScript server that records each request's method, path and body.
    async fn typescript(seen: Arc<Mutex<Vec<(String, String, String)>>>) -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else { continue };
                let seen = seen.clone();
                tokio::spawn(async move {
                    let service = service_fn(move |req: Request<Incoming>| {
                        let seen = seen.clone();
                        async move {
                            let (method, path) = (req.method().to_string(), req.uri().path().to_string());
                            let body = req.into_body().collect().await.unwrap().to_bytes();
                            seen.lock().unwrap().push((method, path, String::from_utf8_lossy(&body).into_owned()));
                            Ok::<_, std::convert::Infallible>(Response::new(Full::new(Bytes::from_static(b"{\"owner\":\"ts\"}"))))
                        }
                    });
                    let _ = http1::Builder::new().serve_connection(TokioIo::new(stream), service).await;
                });
            }
        });
        port
    }

    async fn door(core: bool) -> (u16, Arc<Mutex<Vec<(String, String, String)>>>, tempfile::TempDir) {
        let dir = tempfile::tempdir().unwrap();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let upstream = typescript(seen.clone()).await;
        let context = Context::new(dir.path().to_path_buf(), upstream, Some(KEY.into()));
        if core {
            context.set_core(crate::core_runtime::Runtime::boot(dir.path(), Vec::new()).unwrap());
        }
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let front = Front { upstream, hooks: Arc::new(NoHooks), families: vec![Arc::new(Storage::default())], context };
        tokio::spawn(proxy::serve(listener, Some(Arc::new(front))));
        (port, seen, dir)
    }

    async fn send(port: u16, method: Method, path: &str, body: Option<serde_json::Value>) -> (u16, serde_json::Value) {
        let mut sender = proxy::connect::<Full<Bytes>>(port).await.unwrap();
        let mut request = Request::builder().method(method).uri(path).header(header::HOST, "localhost").header("x-podcode-user", KEY);
        if body.is_some() {
            request = request.header(header::CONTENT_TYPE, "application/json");
        }
        let request = request.body(Full::new(Bytes::from(body.map(|b| b.to_string()).unwrap_or_default()))).unwrap();
        let response = sender.send_request(request).await.unwrap();
        let status = response.status().as_u16();
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        (status, serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null))
    }

    async fn generation(port: u16) -> String {
        send(port, Method::GET, "/api/internal/storage/source", None).await.1["generation"].as_str().unwrap().to_string()
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn under_core_ts_the_cleanup_is_typescripts_untouched() {
        let (port, seen, _dir) = door(false).await;
        let body = serde_json::json!({ "ids": [] });
        assert_eq!(send(port, Method::POST, "/api/storage/cleanup", Some(body.clone())).await, (200, serde_json::json!({ "owner": "ts" })));
        assert_eq!(send(port, Method::GET, "/api/storage/cleanup/candidates", None).await.1, serde_json::json!({ "owner": "ts" }));
        assert_eq!(send(port, Method::POST, "/api/storage/backups/empty", Some(serde_json::json!({ "confirm": true }))).await.1, serde_json::json!({ "owner": "ts" }));
        let seen = seen.lock().unwrap().clone();
        assert_eq!(seen[0], ("POST".into(), "/api/storage/cleanup".into(), body.to_string()), "the body reaches TypeScript as it came");
        assert_eq!(seen.len(), 3);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn under_core_rust_the_core_answers_and_moves_the_generation_as_typescript_invalidates() {
        let (port, seen, _dir) = door(true).await;
        let start = generation(port).await;
        assert!(start.ends_with(":0"), "{start}");
        let step = |expected: u64| {
            let prefix = start.trim_end_matches(":0").to_string();
            move |g: String| assert_eq!(g, format!("{prefix}:{expected}"))
        };
        assert_eq!(send(port, Method::GET, "/api/storage/cleanup/candidates", None).await, (200, serde_json::json!({ "candidates": [] })));
        step(0)(generation(port).await);
        assert_eq!(send(port, Method::POST, "/api/storage/cleanup", Some(serde_json::json!({}))).await, (400, serde_json::json!({ "error": "Choose candidate ids." })));
        assert_eq!(send(port, Method::POST, "/api/storage/cleanup", None).await.0, 400, "no JSON body: no ids");
        assert_eq!(send(port, Method::POST, "/api/storage/backups/empty", Some(serde_json::json!({ "confirm": false }))).await, (400, serde_json::json!({ "error": "Confirm before permanently emptying storage-cleanup backups." })));
        step(0)(generation(port).await);
        assert_eq!(send(port, Method::POST, "/api/storage/cleanup", Some(serde_json::json!({ "ids": ["not-an-id"] }))).await, (400, serde_json::json!({ "error": "Choose at most 500 candidate ids from the cleanup list." })));
        step(1)(generation(port).await);
        assert_eq!(send(port, Method::POST, "/api/storage/cleanup", Some(serde_json::json!({ "ids": [] }))).await, (200, serde_json::json!({ "backupDir": null, "removed": [], "skipped": [], "freedBytes": 0 })));
        step(2)(generation(port).await);
        assert_eq!(send(port, Method::POST, "/api/storage/backups/empty", Some(serde_json::json!({ "confirm": true }))).await, (200, serde_json::json!({ "freedBytes": 0 })));
        step(3)(generation(port).await);
        assert!(seen.lock().unwrap().iter().all(|(_, path, _)| !path.contains("/cleanup") && !path.contains("/backups")), "never TypeScript's under core=rust");
    }
    /// ACH-385 M1: in a dev run Electron runs from `<checkout>/node_modules/electron` and podcode-core from
    /// `<checkout>/rust/target/release`. TypeScript protects the checkout through Electron's path
    /// (app.ts: `IN_DESKTOP_APP ? NODE_RUNTIME.command`), with or without a .git; so does the core once
    /// Electron names its runtime. Without one (no desktop app), this binary stands in, as Node does there.
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread")]
    async fn the_cleanup_protects_the_checkout_electron_runs_from() {
        let scratch = tempfile::tempdir().unwrap();
        let checkout = scratch.path().canonicalize().unwrap().join("C");
        let electron = checkout.join("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
        let data = checkout.join(".podcode");
        let workspace = data.join("agents/a1/workspace");
        for (file, text) in [(&electron, "electron"), (&workspace.join("app/package.json"), "{}"), (&workspace.join("app/dist/main.js"), "built\n")] {
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, text).unwrap();
        }
        let core = crate::core_runtime::Runtime::boot(&data, Vec::new()).unwrap();
        core.store.lock().await.set_agent(serde_json::json!({ "id": "a1", "name": "a1", "status": "done", "home": data.join("agents/a1") }));
        let candidates = |runtime: Option<&std::path::Path>| {
            let (core, data) = (core.clone(), data.clone());
            let runtime = runtime.map(std::path::Path::to_path_buf);
            async move {
                let seen = Arc::new(Mutex::new(Vec::new()));
                let upstream = typescript(seen).await;
                let context = Context::new(data, upstream, Some(KEY.into()));
                context.set_core(core);
                if let Some(runtime) = runtime {
                    context.set_desktop_runtime(runtime);
                }
                let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
                let port = listener.local_addr().unwrap().port();
                let front = Front { upstream, hooks: Arc::new(NoHooks), families: vec![Arc::new(Storage::default())], context };
                tokio::spawn(proxy::serve(listener, Some(Arc::new(front))));
                let (status, json) = send(port, Method::GET, "/api/storage/cleanup/candidates", None).await;
                assert_eq!(status, 200, "{json}");
                json["candidates"].as_array().unwrap().iter().map(|c| c["relPath"].as_str().unwrap_or_default().to_string()).collect::<Vec<_>>()
            }
        };
        assert_eq!(candidates(None).await, vec!["agents/a1/workspace/app/dist"], "no desktop runtime: the core's own binary protects nothing here");
        assert_eq!(candidates(Some(&electron)).await, Vec::<String>::new(), "Electron's runtime: the whole checkout is protected, no .git needed");
        std::fs::create_dir(checkout.join(".git")).unwrap();
        assert_eq!(candidates(Some(&electron)).await, Vec::<String>::new(), "and with one");
    }
}
