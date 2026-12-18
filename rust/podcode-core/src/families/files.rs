//! ACH-262: the file, git and folder-picker routes. With no TypeScript server behind the core, every
//! API route here answers in Rust, refusals included (ACH-595).
use super::{AxumFamily, Context, Family, Reply};
use axum::{body::Body, http::StatusCode, Router};
use hyper::{body::Incoming, Method, Request};
use podcode_core::{files, git};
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
    !(lower == "/api"
        || lower.starts_with("/api/")
        || lower == "/login"
        || lower.starts_with("/login/")
        || lower.starts_with("/__")
        || lower == "/ws"
        || lower.starts_with("/ws/"))
}

/// Express's `query(req, name)` (app.ts): a name given once as a plain value is that string; one given
/// twice, or with brackets (qs makes an array or an object of it), is ''. A value that does not decode
/// is kept as written, as qs keeps it (ACH-595: no query shape is handed back any more).
fn query(raw: Option<&str>) -> HashMap<String, String> {
    let mut out: HashMap<String, Option<String>> = HashMap::new();
    for part in raw.unwrap_or("").split('&').filter(|p| !p.is_empty()) {
        let (key, value) = part.split_once('=').unwrap_or((part, ""));
        let key = decode(key);
        let (name, nested) = match key.find('[') {
            Some(i) if i > 0 => (key[..i].to_string(), true),
            _ => (key, false),
        };
        let value = (!nested).then(|| decode(value));
        match out.get_mut(&name) {
            Some(seen) => *seen = None,
            None => {
                out.insert(name, value);
            }
        }
    }
    out.into_iter().map(|(k, v)| (k, v.unwrap_or_default())).collect()
}
/// qs's decode: `+` is a space, then decodeURIComponent, or the text as it stands when that fails.
fn decode(raw: &str) -> String {
    let spaced = raw.replace('+', " ");
    let mut bytes = Vec::new();
    let mut rest = spaced.bytes();
    while let Some(b) = rest.next() {
        if b != b'%' {
            bytes.push(b);
            continue;
        }
        let hex = |b: Option<u8>| b.and_then(|b| char::from(b).to_digit(16));
        match (hex(rest.next()), hex(rest.next())) {
            (Some(h), Some(l)) => bytes.push((h * 16 + l) as u8),
            _ => return spaced,
        }
    }
    String::from_utf8(bytes).unwrap_or(spaced)
}
fn by_id<'a>(state: &'a Value, key: &str, id: &str) -> Option<&'a Value> {
    // A paired machine's objects are the machines family's, which runs first (family.rs): an id it
    // left here names nothing on this machine.
    if id.is_empty() || id.contains('/') || id.contains("--") {
        return None;
    }
    state
        .get(key)?
        .as_array()?
        .iter()
        .find(|a| a.get("id").and_then(Value::as_str) == Some(id))
}

/// rootOf (server/app.ts) and manager.workspaceOf: the agent's checkout, its first project, or its
/// home's workspace; else the project's folder. Every case answers (ACH-595): an id that names
/// nothing is a 404, neither id a 400, a folder that is gone a 404. `folder` is git's (gitRootOf)
/// and is not read here, as rootOf did not read it.
fn root(data: &Path, q: &HashMap<String, String>) -> Result<(PathBuf, Option<String>), files::ApiError> {
    let state: Value = std::fs::read(data.join("state.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .ok_or_else(|| files::ApiError::new(500, "Cannot read PodCode's state."))?;
    let project = |id: &str| -> Result<PathBuf, files::ApiError> {
        by_id(&state, "projects", id)
            .and_then(|p| p.get("path")?.as_str().map(PathBuf::from))
            .ok_or_else(|| files::ApiError::new(404, "No project with that id."))
    };
    let (root, base) = if let Some(id) = q.get("agent").filter(|s| !s.is_empty()) {
        let agent = by_id(&state, "agents", id).ok_or_else(|| files::ApiError::new(404, "No agent with that id."))?;
        if let Some(cwd) = agent.get("worktree").and_then(|w| w.get("cwd")).and_then(Value::as_str) {
            (PathBuf::from(cwd), agent["worktree"]["baseCommit"].as_str().map(str::to_owned))
        } else if let Some(first) = agent.get("projectIds").and_then(Value::as_array).and_then(|a| a.first()) {
            (project(first.as_str().unwrap_or(""))?, None)
        } else {
            // The home the core settles every agent to at boot (lifecycle.rs settle_homes, ACH-566),
            // never a path state.json merely names.
            (data.join("agents").join(id).join("workspace"), None)
        }
    } else if let Some(id) = q.get("project").filter(|s| !s.is_empty()) {
        (project(id)?, None)
    } else {
        return Err(files::ApiError::new(400, "Choose an agent or a project."));
    };
    if !root.is_absolute() || !root.is_dir() {
        return Err(files::ApiError::new(404, "That workspace folder no longer exists."));
    }
    Ok((root, base))
}

/// What a read route found: an answer, or a refusal with its status and words. Every route of this
/// family answers in Rust: with no TypeScript server, a hand-back would be a 503 (ACH-595).
enum Outcome {
    Answer(Value),
    Refuse(files::ApiError),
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
            // The server's guards in its order (a localhost Host, a local Origin for a write), answered
            // here too for a request that reached this family without passing the router's.
            if let Some(refused) = crate::core_runtime::router::refuse(&req, ctx, true) {
                use http_body_util::BodyExt;
                return Ok(refused.map(|body| body.map_err(|e| -> crate::proxy::BoxError { e.into() }).boxed_unsync()));
            }
            if static_path(req.uri().path()) {
                // The core's own lane serves the statics before any family (runtime.rs); this branch
                // only runs on the front door's path and keeps its earlier behaviour.
                if [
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
            // Express's res.json answers a conditional GET (fresh(): a 304 for a matching
            // If-None-Match; Range and the If-Match family change nothing there) (ACH-403).
            let conditional = Conditional::of(req.headers());
            if req.method() == Method::POST {
                let family = AxumFamily {
                    name: "files",
                    owns: |_| true,
                    router: Router::new().fallback(mkdir),
                };
                return family.handle(req, ctx).await;
            }
            let q = query(req.uri().query());
            let route = req.uri().path().trim_end_matches('/').to_owned();
            let data = ctx.data_dir.clone();
            let head = req.method() == Method::HEAD;
            // ACH-461: Work authorizes a listed checkout against this repository, in the core.
            let folder = q.get("folder").filter(|f| !f.is_empty()).cloned();
            let checkout = match folder {
                Some(folder) if matches!(route.as_str(), "/api/git/status" | "/api/git/diff") => {
                    match ctx.core().and_then(|core| core.work()) {
                        Some(work) => Some(work.checkout(q.get("project").map(String::as_str).unwrap_or(""), &folder).await),
                        None => Some(Err((503, "Work is still starting. Try again in a moment.".to_string()))),
                    }
                }
                _ => None,
            };
            let outcome = tokio::task::spawn_blocking(move || {
                let rel = q.get("path").map(String::as_str).unwrap_or("");
                if route == "/api/fs" {
                    let home = files::home_dir().unwrap_or_default();
                    // Every folder is listed; one that cannot be opened is listDirs's 400.
                    return match files::list_dirs(rel, q.get("hidden").map(String::as_str) == Some("1"), &home) {
                        Ok(v) => Outcome::Answer(v),
                        Err(e) => Outcome::Refuse(e),
                    };
                }
                let (root, base) = match checkout {
                    Some(Ok(root)) => (PathBuf::from(root), None),
                    Some(Err((code, message))) => return Outcome::Refuse(files::ApiError::new(code, message)),
                    None => match root(&data, &q) {
                        Ok(root) => root,
                        Err(e) => return Outcome::Refuse(e),
                    },
                };
                let answered = |r: Result<Value, files::ApiError>| r.map_or_else(Outcome::Refuse, Outcome::Answer);
                match route.as_str() {
                    "/api/files/tree" => answered(files::tree(&root, rel)),
                    "/api/files/read" => answered(files::read_file(&root, rel)),
                    "/api/files/list" => Outcome::Answer(files::list_files(&root)),
                    "/api/git/status" => Outcome::Answer(git::git_status(&root, base.as_deref())),
                    "/api/git/diff" => answered(git::git_diff(&root, rel)),
                    _ => Outcome::Refuse(files::ApiError::new(404, "Not found.")),
                }
            })
            .await
            .unwrap_or_else(|_| Outcome::Refuse(files::ApiError::new(500, "The request failed.")));
            let (status, value) = match outcome {
                Outcome::Answer(v) => (StatusCode::OK, v),
                // The refusal as the server's error handler gave it: its status and `{ error }`.
                Outcome::Refuse(e) => (
                    StatusCode::from_u16(e.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
                    serde_json::json!({ "error": e.message }),
                ),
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

/// POST /api/fs/mkdir, as app.ts answered it behind express.json({ limit: '2mb' }): a body with no
/// truthy `path` (or no JSON body at all) is 400 "Folder path is empty.", a folder that cannot be made
/// is 400 "Cannot create <dir>: <why>", and the made folder is 201 `{ path }` (ACH-595: nothing is
/// handed back).
async fn mkdir(req: Request<Body>) -> axum::response::Response {
    let refuse = |status: StatusCode, error: &str| json_response(status, &serde_json::json!({ "error": error }), false);
    let encoded = req
        .headers()
        .get("content-encoding")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| !v.trim().eq_ignore_ascii_case("identity"));
    if encoded {
        return refuse(StatusCode::UNSUPPORTED_MEDIA_TYPE, "Unsupported content encoding.");
    }
    let json = req
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').next())
        .is_some_and(|v| v.trim().eq_ignore_ascii_case("application/json"));
    let bytes = match axum::body::to_bytes(req.into_body(), 2 * 1024 * 1024).await {
        Ok(bytes) => bytes,
        Err(_) => return refuse(StatusCode::PAYLOAD_TOO_LARGE, "request entity too large"),
    };
    // express.json leaves a body it does not read as {}.
    let body = if json && !bytes.is_empty() {
        match serde_json::from_slice::<Value>(&bytes) {
            Ok(body) => body,
            Err(_) => return refuse(StatusCode::BAD_REQUEST, "The request body is not valid JSON."),
        }
    } else {
        serde_json::json!({})
    };
    // `if (!req.body?.path)`, then `String(req.body.path)`.
    let input = match body.get("path") {
        Some(Value::String(s)) if !s.is_empty() => s.clone(),
        Some(Value::Number(n)) if n.as_f64().is_some_and(|x| x != 0.0 && !x.is_nan()) => n.to_string(),
        Some(Value::Bool(true)) => "true".to_string(),
        Some(Value::Array(_)) | Some(Value::Object(_)) => return refuse(StatusCode::BAD_REQUEST, "Folder path must be text."),
        _ => return refuse(StatusCode::BAD_REQUEST, "Folder path is empty."),
    };
    let made = tokio::task::spawn_blocking(move || files::mkdir(&input, &files::home_dir().unwrap_or_default())).await;
    match made {
        Ok(Ok(made)) => json_response(StatusCode::CREATED, &made, false),
        Ok(Err(e)) => refuse(StatusCode::from_u16(e.status).unwrap_or(StatusCode::BAD_REQUEST), &e.message),
        Err(_) => refuse(StatusCode::INTERNAL_SERVER_ERROR, "The request failed."),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    /// ACH-595: every query shape is read as app.ts's query() read it, never handed back: a name
    /// given twice or with brackets is '', and text that does not decode stays as written.
    #[test]
    fn queries_read_as_express_reads_them() {
        assert_eq!(query(Some("agent=a&agent=b"))["agent"], "");
        assert_eq!(query(Some("project%5Bx%5D=y"))["project"], "");
        assert_eq!(query(Some("path=%zz"))["path"], "%zz");
        assert_eq!(query(Some("path=a%2Bb+c"))["path"], "a+b c");
        assert_eq!(query(Some("path=%C3%85ngstr%C3%B6m&hidden=1"))["path"], "Ångström");
        assert!(!query(None).contains_key("path"));
    }
    /// ACH-595: an id that names nothing, or no id, is answered, not handed back; `folder` is git's.
    #[test]
    fn every_root_lookup_answers() {
        let temp = tempfile::tempdir().unwrap();
        std::fs::write(
            temp.path().join("state.json"),
            r#"{"agents":[],"projects":[]}"#,
        )
        .unwrap();
        let refused = |q: &[(&str, &str)]| {
            let q = q.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect::<HashMap<_, _>>();
            root(temp.path(), &q).err().map(|e| (e.status, e.message))
        };
        assert_eq!(refused(&[("agent", "missing")]), Some((404, "No agent with that id.".into())));
        assert_eq!(refused(&[("folder", "/tmp")]), Some((400, "Choose an agent or a project.".into())));
        let unreadable = tempfile::tempdir().unwrap();
        assert_eq!(
            root(unreadable.path(), &HashMap::from([("project".into(), "p".into())])).err().map(|e| e.status),
            Some(500),
            "no state.json is an answer too"
        );
    }
    #[tokio::test]
    async fn mounted_family_answers_every_api_route_and_serves_statics() {
        use bytes::Bytes;
        use http_body_util::{BodyExt, Full};
        use hyper_util::rt::TokioIo;
        use std::sync::Arc;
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
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let mut context = Context::new(dir.path().to_owned(), Some(KEY.into()));
        context.assets = Some(assets);
        let front = Arc::new(crate::proxy::Front {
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
        // ACH-595: with no TypeScript server, each of these is this family's to answer, never a 503
        // "core route not ported".
        for (uri, status, error) in [
            ("/api/files/read?project=missing&path=note", 404, "No project with that id."),
            ("/api/files/read?project=p&path=missing", 404, "That file no longer exists."),
            ("/api/files/read?project=p&path=../state.json", 403, "That path is outside the workspace."),
            ("/api/files/read?project=m1--p&path=note", 404, "No project with that id."),
            ("/api/git/status?project=p&folder=/unknown", 503, "Work is still starting. Try again in a moment."),
            ("/api/files/tree?project=p&project=other", 400, "Choose an agent or a project."),
            ("/api/files/tree?project=p&folder=elsewhere", 200, ""),
        ] {
            let (got, _, reply) = call(port, "GET", uri, "", &[]).await;
            assert_eq!(got, status, "{uri}");
            let reply: Value = serde_json::from_slice(&reply).unwrap();
            assert_eq!(reply["error"].as_str().unwrap_or(""), error, "{uri}");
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
        assert_eq!(status, 403);
        assert_eq!(serde_json::from_slice::<Value>(&reply).unwrap()["error"], "Cross-origin request refused.");
        assert!(!denied.exists());
        let (status, _, reply) = call(port, "POST", "/api/fs/mkdir", "{bad", &[]).await;
        assert_eq!(status, 400);
        assert_eq!(serde_json::from_slice::<Value>(&reply).unwrap()["error"], "The request body is not valid JSON.");
        let (status, _, reply) = call(port, "POST", "/api/fs/mkdir", r#"{"path":""}"#, &[]).await;
        assert_eq!((status, serde_json::from_slice::<Value>(&reply).unwrap()["error"].clone()), (400, Value::from("Folder path is empty.")));
        let blocker = root.join("blocker");
        std::fs::write(&blocker, "a file").unwrap();
        let body = serde_json::json!({"path":blocker.join("inside")}).to_string();
        let (status, _, reply) = call(port, "POST", "/api/fs/mkdir", &body, &[]).await;
        assert_eq!(status, 400);
        assert!(serde_json::from_slice::<Value>(&reply).unwrap()["error"].as_str().unwrap().starts_with("Cannot create "));

        // ACH-595: the Add project picker lists every folder, whatever its name, in listDirs's order
        // (localeCompare base); the names here all failed the old "simple name" proof, and an
        // unreadable folder is listed as one and answered with a 400 when opened.
        let picker = dir.path().join("picker");
        let names = ["fun-projects", "fun_projects", "Ångström", "angstrom2", "Zeta", "alpha", "OneDrive - Org", "Web", "10x", "9x", "my.dir", "~tilde"];
        for name in names {
            std::fs::create_dir_all(picker.join(name)).unwrap();
        }
        std::fs::write(picker.join("not-a-folder.txt"), "x").unwrap();
        std::fs::create_dir(picker.join(".hidden-one")).unwrap();
        let enc = |s: &str| s.bytes().map(|b| if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") }).collect::<String>();
        let (status, _, reply) = call(port, "GET", &format!("/api/fs?path={}", enc(&picker.to_string_lossy())), "", &[]).await;
        assert_eq!(status, 200, "{}", String::from_utf8_lossy(&reply));
        let listed: Value = serde_json::from_slice(&reply).unwrap();
        let got: Vec<&str> = listed["dirs"].as_array().unwrap().iter().map(|d| d["name"].as_str().unwrap()).collect();
        // Node 26's `[...].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }))`.
        assert_eq!(got, ["~tilde", "10x", "9x", "alpha", "Ångström", "angstrom2", "fun_projects", "fun-projects", "my.dir", "OneDrive - Org", "Web", "Zeta"]);
        let (_, _, reply) = call(port, "GET", &format!("/api/fs?hidden=1&path={}", enc(&picker.to_string_lossy())), "", &[]).await;
        assert!(serde_json::from_slice::<Value>(&reply).unwrap()["dirs"].as_array().unwrap().iter().any(|d| d["name"] == ".hidden-one"));
        let (status, _, reply) = call(port, "GET", &format!("/api/fs?path={}", enc(&picker.join("nowhere").to_string_lossy())), "", &[]).await;
        assert_eq!(status, 400);
        assert!(serde_json::from_slice::<Value>(&reply).unwrap()["error"].as_str().unwrap().starts_with("Cannot open that folder: ENOENT: "));
        #[cfg(unix)]
        if unsafe { libc::geteuid() } != 0 {
            use std::os::unix::fs::PermissionsExt;
            let locked = picker.join("locked");
            std::fs::create_dir(&locked).unwrap();
            std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o000)).unwrap();
            let (status, _, reply) = call(port, "GET", &format!("/api/fs?path={}", enc(&picker.to_string_lossy())), "", &[]).await;
            assert_eq!(status, 200);
            assert!(serde_json::from_slice::<Value>(&reply).unwrap()["dirs"].as_array().unwrap().iter().any(|d| d["name"] == "locked"));
            let (status, _, reply) = call(port, "GET", &format!("/api/fs?path={}", enc(&locked.to_string_lossy())), "", &[]).await;
            std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o755)).unwrap();
            assert_eq!(status, 400);
            assert!(serde_json::from_slice::<Value>(&reply).unwrap()["error"].as_str().unwrap().starts_with("Cannot open that folder: EACCES: "));
        }
        // The file tree and the @ picker list such names too (both declined before), in TS's orders.
        for name in ["B-file.txt", "a_file.txt", "Ärger.md", "c file.md"] {
            std::fs::write(root.join(name), "x").unwrap();
        }
        std::fs::create_dir(root.join("dir-x")).unwrap();
        std::fs::write(root.join("dir-x/inner_Y.ts"), "x").unwrap();
        let (status, _, reply) = call(port, "GET", "/api/files/tree?project=p", "", &[]).await;
        assert_eq!(status, 200);
        let tree: Value = serde_json::from_slice(&reply).unwrap();
        let entries: Vec<&str> = tree["entries"].as_array().unwrap().iter().map(|e| e["name"].as_str().unwrap()).collect();
        assert_eq!(entries, ["dir-x", "nested", "a_file.txt", "Ärger.md", "B-file.txt", "blocker", "c file.md", "note"]);
        let (status, _, reply) = call(port, "GET", "/api/files/list?project=p", "", &[]).await;
        assert_eq!(status, 200);
        assert_eq!(
            serde_json::from_slice::<Value>(&reply).unwrap()["files"],
            serde_json::json!(["a_file.txt", "Ärger.md", "B-file.txt", "blocker", "dir-x/inner_Y.ts", "note"])
        );
        let (status, headers, body) = call(port, "GET", "/client-route", "", &[]).await;
        assert_eq!(status, 200);
        assert_eq!(body, "<main>shell</main>");
        assert_eq!(headers["content-security-policy"], "frame-ancestors 'self'");
        assert_eq!(
            call(port, "GET", "/client-route", "", &[("if-none-match", "x")])
                .await
                .0,
            503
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
    }

    /// ACH-379, ACH-595: the refusals, each with TS's status and words where TS had fixed ones; with no
    /// TypeScript server, the rest (a paired machine's id nobody claimed, a Work folder) are answered too.
    #[test]
    fn refusals_rust_answers() {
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
        let root_refusal = |pairs: &[(&str, &str)]| refusal(root(&dir, &q(pairs)).err());

        // rootOf: neither given, or an id that names nothing.
        assert_eq!(root_refusal(&[]), Some((400, "Choose an agent or a project.".into())));
        assert_eq!(root_refusal(&[("project", "")]), Some((400, "Choose an agent or a project.".into())));
        assert_eq!(root_refusal(&[("project", "nope")]), Some((404, "No project with that id.".into())));
        assert_eq!(
            root_refusal(&[("agent", "nope"), ("project", "p1")]),
            Some((404, "No agent with that id.".into()))
        );
        // A paired machine's id the machines family did not claim names nothing here.
        assert_eq!(root_refusal(&[("project", "m1--p1")]), Some((404, "No project with that id.".into())));
        assert_eq!(root_refusal(&[("agent", "m1/a1")]), Some((404, "No agent with that id.".into())));
        // Known ids resolve; `folder` is git's, so rootOf's answer stands.
        assert_eq!(root(&dir, &q(&[("project", "p1"), ("folder", "x")])).map(|r| r.0).ok(), Some(project.clone()));
        assert_eq!(root(&dir, &q(&[("agent", "a1")])).map(|r| r.0).ok(), Some(project.clone()));

        // workspace.ts: outside, missing, wrong kind, in TS's words.
        let read = |rel: &str| refusal(files::read_file(&project, rel).err());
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
            refusal(files::tree(&project, "index.ts").err()),
            Some((400, "That path is not a folder.".into()))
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
