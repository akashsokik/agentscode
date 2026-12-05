//! ACH-262: validated stateless routes. Unknown identities, unsupported query shapes and errors
//! go back to TypeScript (ACH-N198); no body is consumed by the preflight.
use super::{AxumFamily, Context, Family, Reply};
use axum::{body::Body, http::StatusCode, response::IntoResponse, Router};
use hyper::{body::Incoming, Method, Request};
use podcode_core::{auth, files, git};
use serde_json::Value;
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
};

pub struct Files;

fn static_path(path: &str) -> bool {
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
    if (lower == "/demos" || lower.starts_with("/demos/"))
        && !(path == "/demos" || path.starts_with("/demos/"))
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
            if static_path(req.uri().path()) {
                let Some(assets) = ctx.assets.clone() else {
                    return Err(req);
                };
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
                let upstream = ctx.upstream;
                let family = AxumFamily {
                    name: "files",
                    owns: |_| true,
                    router: Router::new().fallback(move |req: Request<Body>| mkdir(req, upstream)),
                };
                return family.handle(req, ctx).await;
            }
            let Some(q) = query(req.uri().query()) else {
                return Err(req);
            };
            let route = req.uri().path().trim_end_matches('/').to_owned();
            let data = ctx.data_dir.clone();
            let head = req.method() == Method::HEAD;
            let value = tokio::task::spawn_blocking(move || {
                let rel = q.get("path").map(String::as_str).unwrap_or("");
                if route == "/api/fs" {
                    return files::list_dirs(
                        rel,
                        q.get("hidden").map(String::as_str) == Some("1"),
                        &PathBuf::from(std::env::var_os("HOME")?),
                    )
                    .ok()
                    .filter(|v| names_proven(v, "dirs"));
                }
                let (root, base) = root(&data, &q)?;
                match route.as_str() {
                    "/api/files/tree" => files::tree(&root, rel)
                        .ok()
                        .filter(|v| names_proven(v, "entries")),
                    "/api/files/read" => files::read_file(&root, rel).ok(),
                    "/api/files/list" => files::list_files_proven(&root),
                    "/api/git/status" => Some(git::git_status(&root, base.as_deref())),
                    "/api/git/diff" => git::git_diff(&root, rel).ok(),
                    _ => None,
                }
            })
            .await
            .ok()
            .flatten();
            let Some(value) = value else { return Err(req) };
            // Axum owns response construction after the preflight; URI casing/trailing slash and HEAD
            // have already been resolved, so a fallback handler avoids router normalization drift.
            let response = serde_json::to_vec(&value).unwrap();
            let length = response.len();
            let family = AxumFamily {
                name: "files",
                owns: |_| true,
                router: Router::new().fallback(move || {
                    let response = response.clone();
                    async move {
                        (
                            StatusCode::OK,
                            [
                                ("content-type", "application/json; charset=utf-8"),
                                ("content-length", &length.to_string()),
                            ],
                            if head {
                                Body::empty()
                            } else {
                                Body::from(response)
                            },
                        )
                            .into_response()
                    }
                }),
            };
            family.handle(req, ctx).await
        })
    }
}

/// After buffering, Incoming cannot be rebuilt. Invalid bodies and filesystem errors still get the
/// TS response by forwarding the original request parts and bytes, rather than approximating errors.
async fn mkdir(req: Request<Body>, upstream: u16) -> axum::response::Response {
    let (parts, body) = req.into_parts();
    let bytes = match axum::body::to_bytes(body, 2 * 1024 * 1024).await {
        Ok(bytes) => bytes,
        Err(_) => return StatusCode::BAD_REQUEST.into_response(),
    };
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
            return (
                StatusCode::CREATED,
                [("content-type", "application/json; charset=utf-8")],
                serde_json::to_vec(&made).unwrap(),
            )
                .into_response();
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
}
