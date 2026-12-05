//! ACH-305: the read-only storage family. Live source/color/locale order and cleanup generation
//! come from TS's desktop-key-only bridge. Cleanup/reveal and all their writes remain TypeScript's.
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
async fn source(ctx: &Context) -> Option<Envelope> {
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
    async fn answer(&self, ctx: &Context, force: bool, head: bool) -> Option<Response<Body>> {
        // Read the epoch on cache hits too. Re-check after scanning to catch cleanup in the middle
        // of the scan even when no other storage request arrived to observe the invalidation.
        for _ in 0..3 {
            let before = source(ctx).await?;
            let snapshot = self
                .cache
                .get(before.source, before.generation.clone(), force)
                .await?;
            let after = source(ctx).await?;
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
            || (*req.method() == Method::POST && path_is(req.uri().path(), "/api/storage/refresh"))
    }
    fn handle<'a>(&'a self, req: Request<Incoming>, ctx: &'a Context) -> Reply<'a> {
        Box::pin(async move {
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
                    Ok(proxy::forward_buffered(ctx.upstream, parts, bytes).await)
                }
            }
        })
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
