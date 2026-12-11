//! ACH-262: validated stateless routes. Unknown identities, unsupported query shapes and errors
//! go back to TypeScript (ACH-N198); no body is consumed by the preflight.
use super::{AxumFamily, Context, Family, Reply};
use axum::{body::Body, http::StatusCode, response::IntoResponse, Router};
use hyper::{body::Incoming, Method, Request};
use podcode_core::{auth, files, git};
use serde_json::Value;
use sha1::{Digest, Sha1};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
};

pub struct Files;

fn json_response(status: StatusCode, value: &Value, head: bool) -> axum::response::Response {
    let bytes = serde_json::to_vec(value).unwrap();
    let hash = data_encoding::BASE64_NOPAD.encode(&Sha1::digest(&bytes));
    axum::response::Response::builder()
        .status(status)
        .header("content-type", "application/json; charset=utf-8")
        .header("content-length", bytes.len())
        .header("etag", format!("W/\"{:x}-{hash}\"", bytes.len()))
        .body(if head {
            Body::empty()
        } else {
            Body::from(bytes)
        })
        .unwrap()
}

/// What a GET asked to be told only if changed, as Express's fresh() reads it.
#[derive(Clone, Default)]
struct Conditional {
    none_match: Option<String>,
    modified_since: bool,
    no_cache: bool,
}

impl Conditional {
    fn of(headers: &hyper::HeaderMap) -> Conditional {
        let text = |name: &str| headers.get(name).and_then(|v| v.to_str().ok()).map(str::to_string);
        Conditional {
            none_match: text("if-none-match"),
            modified_since: headers.contains_key("if-modified-since"),
            no_cache: text("cache-control").is_some_and(|c| c.split(',').any(|t| t.trim() == "no-cache")),
        }
    }

    /// fresh(): a matching If-None-Match (or `*`), no `no-cache`, and no If-Modified-Since (these JSON
    /// answers have no Last-Modified, so one always reads as stale).
    fn fresh(&self, etag: Option<&str>) -> bool {
        let Some(none_match) = &self.none_match else { return false };
        if self.no_cache || self.modified_since {
            return false;
        }
        if none_match.trim() == "*" {
            return true;
        }
        let Some(etag) = etag else { return false };
        let weak = |t: &str| t.trim().trim_start_matches("W/").to_string();
        none_match.split(',').any(|t| weak(t) == weak(etag))
    }
}

/// Express's 304: the ETag kept, no body, and no Content-Type or Content-Length.
fn not_modified(fresh: &axum::response::Response) -> axum::response::Response {
    let mut response = axum::response::Response::builder().status(StatusCode::NOT_MODIFIED);
    if let Some(etag) = fresh.headers().get("etag") {
        response = response.header("etag", etag);
    }
    response.body(Body::empty()).unwrap()
}

pub(crate) fn static_path(path: &str) -> bool {
    // API errors, sign-in, sockets and the contract/private routes always stay with their owner.
    let lower = path.to_ascii_lowercase();
    if lower == "/api"
        || lower.starts_with("/api/")
        || lower == "/login"
        || lower.starts_with("/login/")
        || lower.starts_with("/__")
        || lower == "/ws"
        || lower.starts_with("/ws/")
    {
        return false;
    }
    true
}

fn names_proven(value: &Value, key: &str) -> bool {
    value[key].as_array().is_some_and(|a| {
        a.iter()
            .all(|e| e["name"].as_str().is_some_and(files::simple_name))
    })
}

fn query(raw: Option<&str>) -> Option<HashMap<String, String>> {
    let mut out = HashMap::new();
    for part in raw.unwrap_or("").split('&').filter(|p| !p.is_empty()) {
        let (key, value) = part.split_once('=').unwrap_or((part, ""));
        let key = decode(key)?;
        if key.contains(['[', ']']) || out.contains_key(&key) {
            return None;
        }
        out.insert(key, decode(value)?);
    }
    Some(out)
}
fn decode(raw: &str) -> Option<String> {
    let mut bytes = Vec::new();
    let mut rest = raw.bytes();
    while let Some(b) = rest.next() {
        bytes.push(match b {
            b'+' => b' ',
            b'%' => {
                (char::from(rest.next()?).to_digit(16)? * 16
                    + char::from(rest.next()?).to_digit(16)?) as u8
            }
            _ => b,
        });
    }
    String::from_utf8(bytes).ok()
}
fn by_id<'a>(state: &'a Value, key: &str, id: &str) -> Option<&'a Value> {
    // Paired-machine IDs are owned by TS until R12.
    if id.is_empty() || id.contains('/') || id.contains("--") {
        return None;
    }
    state
        .get(key)?
        .as_array()?
        .iter()
        .find(|a| a.get("id").and_then(Value::as_str) == Some(id))
}
fn root(data: &Path, q: &HashMap<String, String>) -> Option<(PathBuf, Option<String>)> {
    if q.get("folder").is_some_and(|f| !f.is_empty()) {
        return None;
    } // Work owns checkout authorization.
    let state: Value =
        serde_json::from_slice(&std::fs::read(data.join("state.json")).ok()?).ok()?;
    let project = |id: &str| {
        by_id(&state, "projects", id)?
            .get("path")?
            .as_str()
            .map(PathBuf::from)
    };
    let (root, base) = if let Some(id) = q.get("agent").filter(|s| !s.is_empty()) {
        let agent = by_id(&state, "agents", id)?;
        if let Some(cwd) = agent
            .get("worktree")
            .and_then(|w| w.get("cwd"))
            .and_then(Value::as_str)
        {
            (
                PathBuf::from(cwd),
                agent["worktree"]["baseCommit"].as_str().map(str::to_owned),
            )
        } else {
            let ids = agent.get("projectIds")?;
            if let Some(id) = ids
                .as_array()
                .and_then(|a| a.first())
                .and_then(Value::as_str)
            {
                (project(id)?, None)
            } else if ids.is_null() || ids.as_array().is_some_and(|a| a.is_empty()) {
                let home = PathBuf::from(agent.get("home")?.as_str()?);
                // AgentHomes.ensure may migrate old homes: leave that case to TS.
                if home != data.join("agents").join(id) {
                    return None;
                }
                (home.join("workspace"), None)
            } else {
                return None;
            }
        }
    } else {
        (project(q.get("project")?)?, None)
    };
    root.is_absolute().then_some(())?;
    root.is_dir().then_some((root, base))
}

/**
 * TS's refusals that Rust can prove exactly (ACH-379): the fixed messages of server/workspace.ts and
 * manager.ts. An error carrying an OS message (whose text Node words differently) is never answered
 * here; it still goes to TypeScript.
 */
const TS_REFUSALS: [&str; 7] = [
    "That path is outside the workspace.",
    "That file no longer exists.",
    "That path is not a folder.",
    "That path is not a file.",
    "No agent with that id.",
    "No project with that id.",
    "Choose an agent or a project.",
];

fn proven_refusal(e: files::ApiError) -> Option<files::ApiError> {
    TS_REFUSALS.contains(&e.message.as_str()).then_some(e)
}

/**
 * Why rootOf (server/app.ts) refuses, when Rust can say for sure: no agent or project given (400), or
 * an id that names none (404). A paired machine's id (R12), a folder (Work) or an unreadable
 * state.json is never decided here.
 */
fn root_refusal(data: &Path, q: &HashMap<String, String>) -> Option<files::ApiError> {
    if q.get("folder").is_some_and(|f| !f.is_empty()) {
        return None;
    }
    let plain = |id: &str| !id.is_empty() && !id.contains('/') && !id.contains("--");
    let state: Value =
        serde_json::from_slice(&std::fs::read(data.join("state.json")).ok()?).ok()?;
    if let Some(agent) = q.get("agent").filter(|s| !s.is_empty()) {
        return (plain(agent) && by_id(&state, "agents", agent).is_none())
            .then(|| files::ApiError::new(404, "No agent with that id."));
    }
    match q.get("project").filter(|s| !s.is_empty()) {
        Some(project) => (plain(project) && by_id(&state, "projects", project).is_none())
            .then(|| files::ApiError::new(404, "No project with that id.")),
        None => Some(files::ApiError::new(400, "Choose an agent or a project.")),
    }
}

/** What a read route found: an answer, a refusal with TS's exact status and words, or neither. */
enum Outcome {
    Answer(Value),
    Refuse(files::ApiError),
    Decline,
}

impl Family for Files {
    fn name(&self) -> &'static str {
        "files"
    }
    fn owns(&self, req: &Request<Incoming>) -> bool {
        if matches!(req.method(), &Method::GET | &Method::HEAD) && static_path(req.uri().path()) {
            return true;
        }
        (req.method() == Method::POST && req.uri().path().trim_end_matches('/') == "/api/fs/mkdir")
            || matches!(req.method(), &Method::GET | &Method::HEAD)
                && matches!(
                    req.uri().path().trim_end_matches('/'),
                    "/api/files/tree"
                        | "/api/files/read"
                        | "/api/files/list"
                        | "/api/git/status"
                        | "/api/git/diff"
                        | "/api/fs"
                )
    }
    fn handle<'a>(&'a self, req: Request<Incoming>, ctx: &'a Context) -> Reply<'a> {
        Box::pin(async move {
            if !auth::local_host(req.headers().get("host").and_then(|h| h.to_str().ok())) {
                return Err(req);
            }
            // Under core=rust TypeScript no longer answers the API routes (a hand-back is a 503), so their
            // conditional requests are answered here as Express's res.json answers them (fresh(): a 304
            // for a matching If-None-Match; Range and the If-Match family change nothing there). Under
            // core=ts, and for the static files, TypeScript still answers them (ACH-403).
            let rust_api = ctx.core().is_some() && !static_path(req.uri().path());
            if !rust_api
                && [
                    "range",
                    "if-range",
                    "if-none-match",
                    "if-match",
                    "if-modified-since",
                    "if-unmodified-since",
                ]
                .iter()
                .any(|h| req.headers().contains_key(*h))
            {
                return Err(req);
            }
            let conditional = Conditional::of(req.headers());
            if static_path(req.uri().path()) {
                let Some(assets) = ctx.assets.clone() else {
                    return Err(req);
                };
                let uri = req.uri().clone();
                let method = req.method().clone();
                let response = tokio::task::spawn_blocking(move || assets.serve(&uri, &method))
                    .await
                    .ok()
                    .flatten();
                let Some(response) = response else {
                    return Err(req);
                };
                use http_body_util::BodyExt;
                return Ok(response.map(|body| {
                    body.map_err(|e| -> crate::proxy::BoxError { e.into() })
                        .boxed_unsync()
                }));
            }
            if req.method() == Method::POST {
                // Without a provable origin, content type and bounded body, TS owns the request.
                let host = req
                    .headers()
                    .get("host")
                    .and_then(|h| h.to_str().ok())
                    .unwrap_or("");
                if req
                    .headers()
                    .get("origin")
                    .is_some_and(|o| o.to_str().ok() != Some(format!("http://{host}").as_str()))
                {
                    return Err(req);
                }
                if req.headers().contains_key("content-encoding")
                    || req.headers().contains_key("transfer-encoding")
                {
                    return Err(req);
                }
                let json = req
                    .headers()
                    .get("content-type")
                    .and_then(|v| v.to_str().ok())
                    .is_some_and(|v| {
                        matches!(v, "application/json" | "application/json; charset=utf-8")
                    });
                let size = req
                    .headers()
                    .get("content-length")
                    .and_then(|v| v.to_str().ok())
                    .and_then(|s| s.parse::<usize>().ok());
                if !json || !size.is_some_and(|s| s <= 2 * 1024 * 1024) {
                    return Err(req);
                }
                let (upstream, core_rust) = (ctx.upstream, ctx.core().is_some());
                let family = AxumFamily {
                    name: "files",
                    owns: |_| true,
                    router: Router::new().fallback(move |req: Request<Body>| mkdir(req, upstream, core_rust)),
                };
                return family.handle(req, ctx).await;
            }
            let Some(q) = query(req.uri().query()) else {
                return Err(req);
            };
            let route = req.uri().path().trim_end_matches('/').to_owned();
            let data = ctx.data_dir.clone();
            let head = req.method() == Method::HEAD;
            // ACH-461: Work authorizes a listed checkout against this repository, in the core.
            let checkout = if matches!(route.as_str(), "/api/git/status" | "/api/git/diff") {
                match (ctx.core(), q.get("folder").filter(|f| !f.is_empty())) {
                    (Some(core), Some(folder)) => {
                        let Some(work) = core.work() else { return Err(req) };
                        Some(work.checkout(q.get("project").map(String::as_str).unwrap_or(""), folder).await)
                    }
                    _ => None,
                }
            } else { None };
            let outcome = tokio::task::spawn_blocking(move || {
                let answer = |v: Option<Value>| v.map_or(Outcome::Decline, Outcome::Answer);
                let rel = q.get("path").map(String::as_str).unwrap_or("");
                if route == "/api/fs" {
                    let Some(home) = std::env::var_os("HOME") else {
                        return Outcome::Decline;
                    };
                    // A folder that cannot be opened: TS's 400 with Node's words, when Rust knows them.
                    return match files::list_dirs(rel, q.get("hidden").map(String::as_str) == Some("1"), &PathBuf::from(home)) {
                        Ok(v) if names_proven(&v, "dirs") => Outcome::Answer(v),
                        Err(e) if e.status == 400 && files::NODE_WORDED_FOLDER.iter().any(|p| e.message.starts_with(p)) => Outcome::Refuse(e),
                        _ => Outcome::Decline,
                    };
                }
                let (root, base) = match checkout {
                    Some(Ok(root)) => (PathBuf::from(root), None),
                    Some(Err((code, message))) => return Outcome::Refuse(files::ApiError::new(code, message)),
                    None => match root(&data, &q) {
                        Some(root) => root,
                        None => return root_refusal(&data, &q).map_or(Outcome::Decline, Outcome::Refuse),
                    },
                };
                // tree and read: TS's own refusals (outside, missing, wrong kind) are answered as TS words them.
                let checked =
                    |r: Result<Value, files::ApiError>, proven: &dyn Fn(&Value) -> bool| match r {
                        Ok(v) if proven(&v) => Outcome::Answer(v),
                        Ok(_) => Outcome::Decline,
                        Err(e) => proven_refusal(e).map_or(Outcome::Decline, Outcome::Refuse),
                    };
                match route.as_str() {
                    "/api/files/tree" => {
                        checked(files::tree(&root, rel), &|v| names_proven(v, "entries"))
                    }
                    "/api/files/read" => checked(files::read_file(&root, rel), &|_| true),
                    "/api/files/list" => answer(files::list_files_proven(&root)),
                    "/api/git/status" => Outcome::Answer(git::git_status(&root, base.as_deref())),
                    // gitDiff's own refusals; a root it cannot resolve fails with the OS's words there.
                    "/api/git/diff" => match git::git_diff(&root, rel) {
                        Ok(v) => Outcome::Answer(v),
                        Err(e) if matches!((e.status, e.message.as_str()), (400, "Choose a file.") | (403, "That path is outside the workspace.")) => Outcome::Refuse(e),
                        Err(_) => Outcome::Decline,
                    },
                    _ => Outcome::Decline,
                }
            })
            .await
            .unwrap_or(Outcome::Decline);
            let (status, value) = match outcome {
                Outcome::Answer(v) => (StatusCode::OK, v),
                // Under core=rust TypeScript no longer answers these routes (its hand-back is a 503), so
                // the refusal is Rust's to give, byte for byte as TS's error handler gives it. Under
                // core=ts, TypeScript still answers, as before.
                Outcome::Refuse(e) if ctx.core().is_some() => {
                    match StatusCode::from_u16(e.status) {
                        Ok(status) => (status, serde_json::json!({ "error": e.message })),
                        Err(_) => return Err(req),
                    }
                }
                Outcome::Refuse(_) | Outcome::Decline => return Err(req),
            };
            // Axum owns response construction after the preflight; URI casing/trailing slash and HEAD
            // have already been resolved, so a fallback handler avoids router normalization drift.
            let family = AxumFamily {
                name: "files",
                owns: |_| true,
                router: Router::new().fallback(move || {
                    let (value, conditional) = (value.clone(), conditional.clone());
                    async move {
                        let response = json_response(status, &value, head);
                        if status == StatusCode::OK && conditional.fresh(response.headers().get("etag").and_then(|v| v.to_str().ok())) {
                            return not_modified(&response);
                        }
                        response
                    }
                }),
            };
            family.handle(req, ctx).await
        })
    }
}

/// After buffering, Incoming cannot be rebuilt. Invalid bodies and filesystem errors still get the
/// TS response by forwarding the original request parts and bytes, rather than approximating errors.
async fn mkdir(req: Request<Body>, upstream: u16, core_rust: bool) -> axum::response::Response {
    let (parts, body) = req.into_parts();
    let bytes = match axum::body::to_bytes(body, 2 * 1024 * 1024).await {
        Ok(bytes) => bytes,
        Err(_) => return StatusCode::BAD_REQUEST.into_response(),
    };
    // `if (!req.body?.path)`: a JSON object or array with no truthy path is TS's 400, which under
    // core=rust is this family's to give (TypeScript no longer answers the route). A body that does
    // not parse, or an OS error, keeps TS's own words, so those still go to it (ACH-403).
    if core_rust {
        let falsy = |v: Option<&Value>| match v {
            None | Some(Value::Null) | Some(Value::Bool(false)) => true,
            Some(Value::String(s)) => s.is_empty(),
            Some(Value::Number(n)) => n.as_f64().is_some_and(|x| x == 0.0 || x.is_nan()),
            Some(_) => false,
        };
        match serde_json::from_slice::<Value>(&bytes) {
            Ok(Value::Object(body)) if falsy(body.get("path")) => return json_response(StatusCode::BAD_REQUEST, &serde_json::json!({ "error": "Folder path is empty." }), false),
            Ok(Value::Array(_)) => return json_response(StatusCode::BAD_REQUEST, &serde_json::json!({ "error": "Folder path is empty." }), false),
            _ => {}
        }
    }
    let input = serde_json::from_slice::<Value>(&bytes)
        .ok()
        .and_then(|v| v.get("path").and_then(Value::as_str).map(str::to_owned))
        .filter(|p| !p.is_empty());
    if let Some(input) = input {
        let made = tokio::task::spawn_blocking(move || {
            files::mkdir(&input, &PathBuf::from(std::env::var_os("HOME")?)).ok()
        })
        .await
        .ok()
        .flatten();
        if let Some(made) = made {
            return json_response(StatusCode::CREATED, &made, false);
        }
    }
    let req = Request::from_parts(parts, Body::from(bytes));
    async fn forward(
        req: Request<Body>,
        upstream: u16,
    ) -> Result<axum::response::Response, crate::proxy::BoxError> {
        let stream = tokio::net::TcpStream::connect(("127.0.0.1", upstream)).await?;
        let (mut sender, conn) =
            hyper::client::conn::http1::handshake(hyper_util::rt::TokioIo::new(stream)).await?;
        tokio::spawn(async move {
            let _ = conn.await;
        });
        Ok(sender.send_request(req).await?.map(Body::new))
    }
    forward(req, upstream)
        .await
        .unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ambiguous_queries_are_declined() {
        assert!(query(Some("agent=a&agent=b")).is_none());
        assert!(query(Some("project%5Bx%5D=y")).is_none());
        assert!(query(Some("path=%zz")).is_none());
        assert_eq!(query(Some("path=a%2Bb+c")).unwrap()["path"], "a+b c");
    }
    #[test]
    fn unknown_or_legacy_state_is_declined() {
        let temp = tempfile::tempdir().unwrap();
        std::fs::write(
            temp.path().join("state.json"),
            r#"{"agents":[],"projects":[]}"#,
        )
        .unwrap();
        assert!(root(
            temp.path(),
            &HashMap::from([("agent".into(), "missing".into())])
        )
        .is_none());
        assert!(root(
            temp.path(),
            &HashMap::from([("folder".into(), "/tmp".into())])
        )
        .is_none());
    }
    #[tokio::test]
    async fn mounted_family_serves_files_mkdir_and_statics_and_preserves_fallbacks() {
        use bytes::Bytes;
        use http_body_util::{BodyExt, Full};
        use hyper::{server::conn::http1, service::service_fn, Response};
        use hyper_util::rt::TokioIo;
        use std::{convert::Infallible, sync::Arc};
        use tokio::net::{TcpListener, TcpStream};
        const KEY: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("workspace");
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("note"), "Rust served this").unwrap();
        std::fs::write(
            dir.path().join("state.json"),
            serde_json::json!({"projects":[{"id":"p","path":root}],"agents":[]}).to_string(),
        )
        .unwrap();
        let assets = podcode_core::statics::AssetRoots {
            dist: dir.path().join("dist"),
            public: dir.path().join("public"),
            demos: dir.path().join("demos"),
        };
        for path in [&assets.dist, &assets.public, &assets.demos] {
            std::fs::create_dir(path).unwrap();
        }
        std::fs::write(assets.dist.join("index.html"), "<main>shell</main>").unwrap();
        std::fs::write(assets.public.join("browser-auth-sw.js"), "// worker").unwrap();
        std::fs::write(assets.demos.join("index.html"), "demo").unwrap();
        let upstream = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_port = upstream.local_addr().unwrap().port();
        let upstream_task = tokio::spawn(async move {
            while let Ok((socket, _)) = upstream.accept().await {
                tokio::spawn(async move {
                    let service = service_fn(|req: Request<Incoming>| async move {
                        let (parts, body) = req.into_parts();
                        let bytes = body.collect().await.unwrap().to_bytes();
                        let value = serde_json::json!({"method":parts.method.as_str(),"uri":parts.uri.to_string(),"body":String::from_utf8_lossy(&bytes),"origin":parts.headers.get("origin").and_then(|h|h.to_str().ok())});
                        Ok::<_, Infallible>(
                            Response::builder()
                                .status(418)
                                .body(Full::new(Bytes::from(value.to_string())))
                                .unwrap(),
                        )
                    });
                    let _ = http1::Builder::new()
                        .serve_connection(TokioIo::new(socket), service)
                        .await;
                });
            }
        });
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let mut context = Context::new(dir.path().to_owned(), upstream_port, Some(KEY.into()));
        context.assets = Some(assets);
        let front = Arc::new(crate::proxy::Front {
            upstream: upstream_port,
            hooks: Arc::new(crate::events::NoHooks),
            families: vec![Arc::new(Files)],
            context,
        });
        let front_task = tokio::spawn(crate::proxy::serve(listener, Some(front)));
        async fn call(
            port: u16,
            method: &str,
            uri: &str,
            body: &str,
            headers: &[(&str, &str)],
        ) -> (u16, hyper::HeaderMap, Bytes) {
            let socket = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            let (mut sender, connection) =
                hyper::client::conn::http1::handshake(TokioIo::new(socket))
                    .await
                    .unwrap();
            tokio::spawn(async move {
                let _ = connection.await;
            });
            let mut req = Request::builder()
                .method(method)
                .uri(uri)
                .header("host", "localhost:4320")
                .header("x-podcode-user", KEY)
                .header("content-type", "application/json")
                .header("content-length", body.len());
            for (name, value) in headers {
                req = req.header(*name, *value);
            }
            let response = sender
                .send_request(
                    req.body(Full::new(Bytes::copy_from_slice(body.as_bytes())))
                        .unwrap(),
                )
                .await
                .unwrap();
            let (parts, body) = response.into_parts();
            (
                parts.status.as_u16(),
                parts.headers,
                body.collect().await.unwrap().to_bytes(),
            )
        }
        let (status, _, body) =
            call(port, "GET", "/api/files/read?project=p&path=note", "", &[]).await;
        assert_eq!(status, 200);
        assert_eq!(
            serde_json::from_slice::<Value>(&body).unwrap()["text"],
            "Rust served this"
        );
        let made = root.join("nested/created");
        let body = serde_json::json!({"path":made}).to_string();
        assert_eq!(
            call(
                port,
                "POST",
                "/api/fs/mkdir",
                &body,
                &[("origin", "http://localhost:4320")]
            )
            .await
            .0,
            201
        );
        assert!(made.is_dir());
        for uri in [
            "/api/files/read?project=missing&path=note",
            "/api/files/read?project=p&path=missing",
            "/api/files/read?project=p&path=../state.json",
            "/api/git/status?project=p&folder=/unknown",
            "/api/files/tree?project=p&project=other",
        ] {
            assert_eq!(
                call(port, "GET", uri, "", &[]).await.0,
                418,
                "{uri} must reach TS"
            );
        }
        let denied = root.join("denied");
        let body = serde_json::json!({"path":denied}).to_string();
        let (status, _, reply) = call(
            port,
            "POST",
            "/api/fs/mkdir",
            &body,
            &[("origin", "https://foreign.example")],
        )
        .await;
        assert_eq!(status, 418);
        assert_eq!(
            serde_json::from_slice::<Value>(&reply).unwrap()["body"],
            body
        );
        assert!(!denied.exists());
        let (status, _, reply) = call(port, "POST", "/api/fs/mkdir", "{bad", &[]).await;
        assert_eq!(status, 418);
        assert_eq!(
            serde_json::from_slice::<Value>(&reply).unwrap()["body"],
            "{bad"
        );
        let (status, headers, body) = call(port, "GET", "/client-route", "", &[]).await;
        assert_eq!(status, 200);
        assert_eq!(body, "<main>shell</main>");
        assert_eq!(headers["content-security-policy"], "frame-ancestors 'self'");
        assert_eq!(
            call(port, "GET", "/client-route", "", &[("if-none-match", "x")])
                .await
                .0,
            418
        );
        let (status, headers, body) = call(port, "GET", "/browser-auth-sw.js", "", &[]).await;
        assert_eq!(status, 200);
        assert_eq!(body, "// worker");
        assert_eq!(headers["cache-control"], "no-cache");
        let (status, headers, body) = call(port, "GET", "/demos/", "", &[]).await;
        assert_eq!(status, 200);
        assert_eq!(body, "demo");
        assert_eq!(
            headers["content-security-policy"],
            "sandbox allow-scripts allow-popups; frame-ancestors 'self'"
        );
        assert_eq!(headers["cache-control"], "no-store");
        front_task.abort();
        upstream_task.abort();
    }

    /// ACH-379: the refusals Rust answers under core=rust, each with TS's exact status and words, and
    /// the ones it leaves to TypeScript.
    #[test]
    fn refusals_rust_can_prove() {
        let dir = std::env::temp_dir().join(format!("ach379-{}", std::process::id()));
        let project = dir.join("project");
        std::fs::create_dir_all(&project).unwrap();
        std::fs::write(project.join("index.ts"), "x").unwrap();
        std::fs::write(dir.join("secret.txt"), "s").unwrap();
        std::fs::write(
            dir.join("state.json"),
            serde_json::json!({ "projects": [{ "id": "p1", "path": project }], "agents": [{ "id": "a1", "projectIds": ["p1"] }] }).to_string(),
        )
        .unwrap();
        let q = |pairs: &[(&str, &str)]| {
            pairs
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect::<HashMap<_, _>>()
        };
        let refusal = |e: Option<files::ApiError>| e.map(|e| (e.status, e.message));

        // rootOf: neither given, or an id that names nothing.
        assert_eq!(
            refusal(root_refusal(&dir, &q(&[]))),
            Some((400, "Choose an agent or a project.".into()))
        );
        assert_eq!(
            refusal(root_refusal(&dir, &q(&[("project", "")]))),
            Some((400, "Choose an agent or a project.".into()))
        );
        assert_eq!(
            refusal(root_refusal(&dir, &q(&[("project", "nope")]))),
            Some((404, "No project with that id.".into()))
        );
        assert_eq!(
            refusal(root_refusal(
                &dir,
                &q(&[("agent", "nope"), ("project", "p1")])
            )),
            Some((404, "No agent with that id.".into()))
        );
        // Never decided here: a paired machine's id, a Work folder, a known id.
        assert_eq!(
            refusal(root_refusal(&dir, &q(&[("project", "m1--p1")]))),
            None
        );
        assert_eq!(refusal(root_refusal(&dir, &q(&[("agent", "m1/a1")]))), None);
        assert_eq!(
            refusal(root_refusal(
                &dir,
                &q(&[("project", "p1"), ("folder", "x")])
            )),
            None
        );
        assert_eq!(refusal(root_refusal(&dir, &q(&[("project", "p1")]))), None);

        // workspace.ts: outside, missing, wrong kind, in TS's words; an OS-worded error is not answered.
        let read = |rel: &str| {
            refusal(
                files::read_file(&project, rel)
                    .err()
                    .and_then(proven_refusal),
            )
        };
        assert_eq!(
            read("../secret.txt"),
            Some((403, "That path is outside the workspace.".into()))
        );
        assert_eq!(
            read("missing.ts"),
            Some((404, "That file no longer exists.".into()))
        );
        assert_eq!(read("."), Some((400, "That path is not a file.".into())));
        assert_eq!(
            refusal(
                files::tree(&project, "index.ts")
                    .err()
                    .and_then(proven_refusal)
            ),
            Some((400, "That path is not a folder.".into()))
        );
        assert_eq!(
            refusal(proven_refusal(files::ApiError::new(
                404,
                "No such file or directory (os error 2)"
            ))),
            None
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod conditional_tests {
    use super::*;

    fn asked(pairs: &[(&str, &str)]) -> Conditional {
        let mut headers = hyper::HeaderMap::new();
        for (k, v) in pairs { headers.insert(hyper::header::HeaderName::from_bytes(k.as_bytes()).unwrap(), v.parse().unwrap()); }
        Conditional::of(&headers)
    }

    /// Express's fresh() for res.json, which sets an ETag and no Last-Modified (ACH-403).
    #[test]
    fn a_get_is_fresh_as_express_reads_it() {
        let tag = Some("W/\"6-abc\"");
        assert!(!asked(&[]).fresh(tag), "nothing asked");
        assert!(asked(&[("if-none-match", "W/\"6-abc\"")]).fresh(tag));
        assert!(asked(&[("if-none-match", "\"6-abc\"")]).fresh(tag), "a weak comparison");
        assert!(asked(&[("if-none-match", "\"x\", W/\"6-abc\"")]).fresh(tag), "any of a list");
        assert!(asked(&[("if-none-match", "*")]).fresh(tag));
        assert!(!asked(&[("if-none-match", "W/\"7-abd\"")]).fresh(tag));
        assert!(!asked(&[("if-none-match", "W/\"6-abc\""), ("cache-control", "max-age=0, no-cache")]).fresh(tag), "no-cache");
        assert!(!asked(&[("if-none-match", "W/\"6-abc\""), ("if-modified-since", "Thu, 01 Jan 2026 00:00:00 GMT")]).fresh(tag), "no Last-Modified: stale");
        assert!(!asked(&[("if-modified-since", "Thu, 01 Jan 2026 00:00:00 GMT")]).fresh(tag));
        assert!(!asked(&[("if-none-match", "W/\"6-abc\"")]).fresh(None), "no ETag to match");
    }

    /// Node's words for the fs errors it words the same everywhere; the others are not Rust's to say.
    #[test]
    fn node_words_a_missing_folder_a_file_and_no_permission() {
        let at = Path::new("/x/y");
        let say = |kind| files::node_fs_message(&std::io::Error::from(kind), "scandir", at);
        assert_eq!(say(std::io::ErrorKind::NotFound).as_deref(), Some("ENOENT: no such file or directory, scandir '/x/y'"));
        assert_eq!(say(std::io::ErrorKind::NotADirectory).as_deref(), Some("ENOTDIR: not a directory, scandir '/x/y'"));
        assert_eq!(say(std::io::ErrorKind::PermissionDenied).as_deref(), Some("EACCES: permission denied, scandir '/x/y'"));
        assert_eq!(say(std::io::ErrorKind::Interrupted), None);
    }
}
