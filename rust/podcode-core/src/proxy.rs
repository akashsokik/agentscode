//! The front door (ACH-258, docs/rust-migration/PLAN.md section 4.1). It answers every request and
//! upgrade itself: the core's own routes and sockets, then the route families. Nothing is passed on
//! to another process: the TypeScript server it once fronted is gone (R14, ACH-581), and a route
//! nobody here serves gets [`not_served`].

use crate::family::{Context, Family};
use bytes::Bytes;
use http_body_util::{combinators::UnsyncBoxBody, BodyExt, Full};
use hyper::{
    body::Incoming,
    header::{CONNECTION, UPGRADE},
    Request, Response, StatusCode,
};
use hyper_util::rt::TokioIo;
use hyper::{server::conn::http1, service::service_fn};
use std::sync::Arc;
use tokio::net::TcpListener;

pub type BoxError = Box<dyn std::error::Error + Send + Sync>;
/// Every response body the front door sends: its own, the core's, or a family's.
pub type Body = UnsyncBoxBody<Bytes, BoxError>;

/// The answer for a route nobody here serves: 503, naming the route. The words are the ones the
/// contract harness's stand-in for the TypeScript server gave (ACH-446), kept so callers and goldens
/// that know them still do.
pub(crate) fn not_served<B>(req: &Request<B>) -> Response<Body> {
    not_served_route(req.method(), req.uri().path())
}

/// [`not_served`] for a request already taken apart.
pub(crate) fn not_served_route(method: &hyper::Method, path: &str) -> Response<Body> {
    let route = format!("{method} {path}");
    full(StatusCode::SERVICE_UNAVAILABLE, "application/json; charset=utf-8", serde_json::json!({ "error": "no TypeScript server behind podcode-core", "route": route }).to_string())
}

pub struct Front {
    /// The route families rust.json gives to Rust (family.rs).
    pub families: Vec<Arc<dyn Family>>,
    pub context: Context,
}

pub(crate) fn full(status: StatusCode, content_type: &str, body: impl Into<Bytes>) -> Response<Body> {
    Response::builder()
        .status(status)
        .header("content-type", content_type)
        .body(Full::new(body.into()).map_err(|never| match never {}).boxed_unsync())
        .unwrap()
}

pub(crate) fn is_upgrade(req: &Request<Incoming>) -> bool {
    req.headers().contains_key(UPGRADE)
        && req.headers().get_all(CONNECTION).iter().any(|v| v.to_str().map(|s| s.to_ascii_lowercase().contains("upgrade")).unwrap_or(false))
}

/// podcode-core's own route: whether it runs. `upstream` is always 0 (nothing is forwarded); the field
/// stays for readers of the older shape.
fn health(front: &Front) -> Response<Body> {
    // keyed: whether it has the user's key, so families may serve (ACH-N198). Never the key itself.
    let body = serde_json::json!({ "ok": true, "name": "podcode-core", "version": env!("CARGO_PKG_VERSION"), "front": true, "upstream": 0, "keyed": front.context.has_user_key() });
    full(StatusCode::OK, "application/json", body.to_string())
}

pub async fn handle(front: Arc<Front>, mut req: Request<Incoming>) -> Result<Response<Body>, BoxError> {
    if req.uri().path() == "/__core/health" {
        return Ok(health(&front));
    }
    // Under "core": "rust", a live browser session counts as the user's key from here on (ACH-454).
    if let crate::family::Session::Refused(error) = front.context.take_session(&mut req) {
        return Ok(full(StatusCode::FORBIDDEN, "application/json; charset=utf-8", serde_json::json!({ "error": error }).to_string()));
    }
    // Under "core": "rust" (ACH-339), the core answers /ws and every core route itself, and a core
    // route never goes to TypeScript (core_runtime/router.rs); the rest continues below as before.
    if let Some(core) = front.context.core() {
        match core.handle(req, &front.context, &front.families).await {
            // A socket the core refused (ACH-452): no answer, the connection closes, as TypeScript's
            // socket.destroy() closes it.
            Ok(response) if response.extensions().get::<crate::core_runtime::socket_auth::Destroy>().is_some() => return Err(Box::new(crate::core_runtime::socket_auth::Destroy)),
            Ok(response) => return Ok(response),
            Err(not_core) => req = not_core,
        }
    }
    // A request a Rust family owns, from a local Host with the user's key (ACH-N198), is answered here
    // unless the family hands it back.
    if let Some(family) = front.families.iter().find(|f| f.owns(&req)) {
        // Or a family that proves its caller itself, behind the same local-Host gate (ACH-265).
        if front.context.authorized(&req) || (family.checks_caller(&req) && front.context.caller_gate(&req)) {
            match family.handle(req, &front.context).await {
                Ok(response) => return Ok(response),
                Err(declined) => req = declined,
            }
        } else {
            // The guards answer here, in the order the TypeScript server had them (a localhost Host, a
            // local Origin, then the user): a family's route without the user's key is refused with
            // their 403 or 401, never a 503 (ACH-562).
            if let Some(refusal) = crate::core_runtime::router::refuse(&req, &front.context, false) {
                return Ok(refusal);
            }
        }
    }
    if front.context.core().is_some() {
        return Ok(no_route(&req, &front.context));
    }
    Ok(not_served(&req))
}

/// The last answer under core=rust (ACH-596): no TypeScript server stands behind the core any more, so
/// what no family answered (an unknown /api/remote or /api/auth path, a write a family handed back, a
/// page socket path asked for without the upgrade) is answered as server/app.ts answered it: its
/// guards first (localOnly's 403, the user's 401), then `app.use('/api')`'s 404 for an /api path, and
/// finalhandler's `Cannot GET /path` page for anything else.
fn no_route(req: &Request<Incoming>, ctx: &crate::family::Context) -> Response<Body> {
    if let Some(refusal) = crate::core_runtime::router::refuse(req, ctx, ctx.authorized(req)) {
        return refusal;
    }
    let lower = req.uri().path().to_ascii_lowercase();
    if lower == "/api" || lower.starts_with("/api/") {
        return full(StatusCode::NOT_FOUND, "application/json; charset=utf-8", r#"{"error":"Not found."}"#);
    }
    podcode_core::statics_core::not_found(req.method(), req.uri()).map(|body| body.map_err(|e| -> BoxError { e.into() }).boxed_unsync())
}

/// A body a family read, or why it could not (`read_small_body`).
#[allow(dead_code)] // R6 (ACH-265) reads /api/comms bodies with it
pub enum SmallBody {
    /// The request's parts and its whole body.
    Read(hyper::http::request::Parts, Bytes),
    /// Not read at all (an upgrade, no Content-Length, one over the limit, or a Transfer-Encoding):
    /// hand it back as it came.
    Untouched(Request<Incoming>),
    /// The read began and failed or ran out of time, so the body is gone: answer with this.
    Failed(Response<Body>),
}

/// Reads a small request body for a family that must look inside it (R6 routes /api/comms by its
/// `tool`, ACH-265), leaving every other request untouched.
#[allow(dead_code)] // R6 (ACH-265)
pub async fn read_small_body(req: Request<Incoming>, max: usize, timeout: std::time::Duration) -> SmallBody {
    let length = req.headers().get(hyper::header::CONTENT_LENGTH).and_then(|v| v.to_str().ok()).and_then(|v| v.trim().parse::<usize>().ok());
    let chunked = req.headers().contains_key(hyper::header::TRANSFER_ENCODING);
    let Some(length) = length.filter(|n| *n <= max && !chunked && !is_upgrade(&req)) else { return SmallBody::Untouched(req) };
    let (parts, body) = req.into_parts();
    match tokio::time::timeout(timeout, http_body_util::Limited::new(body, max).collect()).await {
        Ok(Ok(collected)) => {
            let bytes = collected.to_bytes();
            if bytes.len() == length { SmallBody::Read(parts, bytes) } else { SmallBody::Failed(full(StatusCode::BAD_REQUEST, "text/plain; charset=utf-8", "The request body did not match its Content-Length.")) }
        }
        Ok(Err(err)) => SmallBody::Failed(full(StatusCode::BAD_REQUEST, "text/plain; charset=utf-8", format!("The request body could not be read: {err}"))),
        Err(_) => SmallBody::Failed(full(StatusCode::REQUEST_TIMEOUT, "text/plain; charset=utf-8", "The request body did not arrive in time.")),
    }
}

/// A request of the core's own to its own front door, on loopback (a paired machine's request for
/// this Mac, a view to merge): the parts and bytes as given; the answer as it came. `port`: the port
/// the door listens on, None before it does.
pub(crate) async fn ask_door(port: Option<u16>, parts: hyper::http::request::Parts, body: Bytes) -> Response<Body> {
    let unanswered = |why: String| full(StatusCode::BAD_GATEWAY, "text/plain; charset=utf-8", format!("front door: {why}"));
    let Some(port) = port else { return unanswered("not listening yet".into()) };
    let stream = match tokio::net::TcpStream::connect(("127.0.0.1", port)).await {
        Ok(stream) => stream,
        Err(err) => return unanswered(err.to_string()),
    };
    let _ = stream.set_nodelay(true);
    let (mut sender, conn) = match hyper::client::conn::http1::handshake(TokioIo::new(stream)).await {
        Ok(pair) => pair,
        Err(err) => return unanswered(err.to_string()),
    };
    tokio::spawn(async move {
        let _ = conn.await;
    });
    match sender.send_request(Request::from_parts(parts, Full::new(body))).await {
        Ok(response) => response.map(|body| body.map_err(BoxError::from).boxed_unsync()),
        Err(err) => unanswered(err.to_string()),
    }
}

/// A test's client connection to a front door on loopback, upgrades allowed.
#[cfg(test)]
pub(crate) async fn connect<B>(port: u16) -> Result<hyper::client::conn::http1::SendRequest<B>, BoxError>
where
    B: hyper::body::Body + Send + 'static,
    B::Data: Send,
    B::Error: Into<BoxError>,
{
    let stream = tokio::net::TcpStream::connect(("127.0.0.1", port)).await?;
    let (sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(stream)).await?;
    tokio::spawn(async move {
        let _ = conn.with_upgrades().await;
    });
    Ok(sender)
}

/// The standalone sidecar (no upstream): GET /healthz only, as the ACH-253 spike shipped it.
pub async fn standalone(req: Request<Incoming>) -> Result<Response<Body>, BoxError> {
    if req.uri().path() == "/healthz" {
        let body = serde_json::json!({ "ok": true, "name": "podcode-core", "version": env!("CARGO_PKG_VERSION") });
        return Ok(full(StatusCode::OK, "application/json", body.to_string()));
    }
    Ok(full(StatusCode::NOT_FOUND, "text/plain; charset=utf-8", "Not found"))
}

/// Accepts connections for ever: the front door when `front` is set, else the standalone sidecar.
pub async fn serve(listener: TcpListener, front: Option<Arc<Front>>) {
    loop {
        let Ok((stream, _)) = listener.accept().await else { continue };
        let _ = stream.set_nodelay(true);
        let front = front.clone();
        tokio::spawn(async move {
            let io = TokioIo::new(stream);
            let result = match front {
                Some(front) => http1::Builder::new().serve_connection(io, service_fn(move |req| handle(front.clone(), req))).with_upgrades().await,
                None => http1::Builder::new().serve_connection(io, service_fn(standalone)).await,
            };
            if let Err(err) = result {
                // A refused socket's closed connection is not an error to report.
                let refused = std::error::Error::source(&err).is_some_and(|cause| cause.is::<crate::core_runtime::socket_auth::Destroy>());
                if !err.is_incomplete_message() && !refused {
                    eprintln!("podcode-core: connection: {err}");
                }
            }
        });
    }
}
