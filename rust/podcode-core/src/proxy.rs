//! The front door (ACH-258, docs/rust-migration/PLAN.md section 4.1): every request and upgrade
//! podcode-core does not own goes to the TypeScript server unchanged. The method, path, query, every
//! header (Host, Origin and the user-key header among them) and the body pass as they came, so
//! TypeScript's localOnly and userOnly guards keep working. After a 101, the two sockets are joined
//! byte for byte, binary WebSocket frames included.
//!
//! `/ws` (server-to-client events) can instead be relayed frame by frame when event hooks are active,
//! so a later slice can merge its own events and patch the first `snapshot` frame (section 4.1,
//! "Events from two processes"). No slice owns anything yet, so in this build /ws is joined byte for
//! byte like every other upgrade.

use crate::events::{self, EventHooks};
use crate::family::{Context, Family};
use bytes::Bytes;
use http_body_util::{combinators::UnsyncBoxBody, BodyExt, Full};
use hyper::{
    body::Incoming,
    header::{CONNECTION, SEC_WEBSOCKET_EXTENSIONS, UPGRADE},
    Request, Response, StatusCode,
};
use hyper_util::rt::TokioIo;
use hyper::{server::conn::http1, service::service_fn};
use std::sync::Arc;
use tokio::net::{TcpListener, TcpStream};

pub type BoxError = Box<dyn std::error::Error + Send + Sync>;
/// Every response body the front door sends: the TypeScript server's (hyper), its own, or a family's.
pub type Body = UnsyncBoxBody<Bytes, BoxError>;

/// The front door's upstream when no TypeScript server runs behind it: "server": "none" under "core":
/// "rust" (R13c, ACH-447). Nothing can listen on port 0, so no request, key or token the core would
/// pass to TypeScript (a forwarded route, the renderer error, the bridge token lookup) ever reaches
/// another process; a route the core does not answer gets [`no_typescript`] instead.
pub const NO_TYPESCRIPT: u16 = 0;

/// The no-TypeScript answer, as the contract harness's stand-in gives it (tests/contract/target.ts
/// NO_TS_ERROR, ACH-446): 503, naming the route.
pub(crate) fn no_typescript<B>(req: &Request<B>) -> Response<Body> {
    let route = format!("{} {}", req.method(), req.uri().path());
    full(StatusCode::SERVICE_UNAVAILABLE, "application/json; charset=utf-8", serde_json::json!({ "error": "no TypeScript server behind podcode-core", "route": route }).to_string())
}

pub struct Front {
    /// The TypeScript server, on loopback; [`NO_TYPESCRIPT`] when there is none.
    pub upstream: u16,
    pub hooks: Arc<dyn EventHooks>,
    /// The route families rust.json gives to Rust (family.rs); empty: everything goes to TypeScript.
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

/// podcode-core's own route: whether it runs and where it forwards. Under /__core/ so it never shadows a TypeScript route.
fn health(front: &Front) -> Response<Body> {
    // keyed: whether it has the user's key, so families may serve (ACH-N198). Never the key itself.
    let body = serde_json::json!({ "ok": true, "name": "podcode-core", "version": env!("CARGO_PKG_VERSION"), "front": true, "upstream": front.upstream, "keyed": front.context.has_user_key() });
    full(StatusCode::OK, "application/json", body.to_string())
}

pub async fn handle(front: Arc<Front>, mut req: Request<Incoming>) -> Result<Response<Body>, BoxError> {
    if req.uri().path() == "/__core/health" {
        return Ok(health(&front));
    }
    // The TypeScript server's LAN and sealing messages to the desktop app (ACH-397): a local Host,
    // the user's key, and the relay key only the server main started holds (ACH-421), as only it could
    // ask over parentPort. A window has the user's key (main adds it to its requests), never this one.
    if req.uri().path() == "/__core/desktop" {
        if req.method() != hyper::Method::POST || !front.context.authorized(&req) {
            return Ok(full(StatusCode::FORBIDDEN, "application/json", r#"{"error":"The desktop relay needs the user's key."}"#));
        }
        if !crate::desktop::relay_allowed(req.headers().get(crate::desktop::RELAY_HEADER).map(|v| v.as_bytes())) {
            return Ok(full(StatusCode::FORBIDDEN, "application/json", r#"{"error":"The desktop relay is the server's: it needs the relay key main gave it."}"#));
        }
        let body = match http_body_util::Limited::new(req.into_body(), 64 * 1024).collect().await {
            Ok(body) => body.to_bytes(),
            Err(_) => return Ok(full(StatusCode::PAYLOAD_TOO_LARGE, "application/json", r#"{"error":"Too large."}"#)),
        };
        let Ok(message) = serde_json::from_slice::<serde_json::Value>(&body) else {
            return Ok(full(StatusCode::BAD_REQUEST, "application/json", r#"{"error":"Send the message as JSON."}"#));
        };
        let (status, answer) = crate::desktop::relay(message).await;
        let status = StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY);
        return Ok(if status == StatusCode::NO_CONTENT { full(status, "text/plain", "") } else { full(status, "application/json; charset=utf-8", answer.to_string()) });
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
    // unless the family hands it back; everything else goes to TypeScript unchanged.
    if let Some(family) = front.families.iter().find(|f| f.owns(&req)) {
        // Or a family that proves its caller itself, behind the same local-Host gate (ACH-265).
        if front.context.authorized(&req) || (family.checks_caller(&req) && front.context.caller_gate(&req)) {
            match family.handle(req, &front.context).await {
                Ok(response) => return Ok(response),
                Err(declined) => req = declined,
            }
        } else if front.upstream == NO_TYPESCRIPT {
            // With no TypeScript server behind, its guards answer here (server/app.ts, in its order:
            // a localhost Host, a local Origin, then the user): a family's route without the user's key
            // is refused with their 403 or 401, never handed to nobody as a 503 (ACH-562).
            if let Some(refusal) = crate::core_runtime::router::refuse(&req, &front.context, false) {
                return Ok(refusal);
            }
        }
    }
    if front.upstream == NO_TYPESCRIPT {
        return Ok(no_typescript(&req));
    }
    Ok(forward(front.upstream, front.hooks.clone(), req).await)
}

/// A body a family read, or why it could not (`read_small_body`).
#[allow(dead_code)] // R6 (ACH-265) reads /api/comms bodies with it
pub enum SmallBody {
    /// The request's parts and its whole body: answer it, or pass it on with `forward_buffered`.
    Read(hyper::http::request::Parts, Bytes),
    /// Not read at all (an upgrade, no Content-Length, one over the limit, or a Transfer-Encoding):
    /// hand it back as it came.
    Untouched(Request<Incoming>),
    /// The read began and failed or ran out of time, so the body is gone: answer with this.
    Failed(Response<Body>),
}

/// Reads a small request body for a family that must look inside it (R6 routes /api/comms by its
/// `tool`, ACH-265), leaving every other request untouched so it can still go to TypeScript as it came.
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

/// A request whose body a family has read, to the TypeScript server: the same method, target,
/// headers (Content-Length included) and bytes; its answer as it came.
#[allow(dead_code)] // R6 (ACH-265)
pub async fn forward_buffered(upstream: u16, parts: hyper::http::request::Parts, body: Bytes) -> Response<Body> {
    let mut sender = match connect::<Full<Bytes>>(upstream).await {
        Ok(sender) => sender,
        Err(response) => return response,
    };
    match sender.send_request(Request::from_parts(parts, Full::new(body))).await {
        Ok(response) => response.map(|body| body.map_err(BoxError::from).boxed_unsync()),
        Err(err) => full(StatusCode::BAD_GATEWAY, "text/plain; charset=utf-8", format!("front door: {err}")),
    }
}

/// A client connection to the TypeScript server, upgrades allowed; Err: the response that says it is not answering.
pub async fn connect<B>(upstream: u16) -> Result<hyper::client::conn::http1::SendRequest<B>, Response<Body>>
where
    B: hyper::body::Body + Send + 'static,
    B::Data: Send,
    B::Error: Into<BoxError>,
{
    let stream = TcpStream::connect(("127.0.0.1", upstream)).await.map_err(|err| {
        full(StatusCode::BAD_GATEWAY, "text/plain; charset=utf-8", format!("PodCode's server is not answering behind the front door (127.0.0.1:{upstream}): {err}"))
    })?;
    let _ = stream.set_nodelay(true);
    let (sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
        .await
        .map_err(|err| full(StatusCode::BAD_GATEWAY, "text/plain; charset=utf-8", format!("front door: {err}")))?;
    tokio::spawn(async move {
        let _ = conn.with_upgrades().await;
    });
    Ok(sender)
}

/// A request to the TypeScript server as it came, plain or an upgrade, and its answer: what the front
/// door does with every request no family owns, and what a family does with one it passes through.
pub async fn forward(upstream: u16, hooks: Arc<dyn EventHooks>, mut req: Request<Incoming>) -> Response<Body> {
    let mut sender = match connect(upstream).await {
        Ok(sender) => sender,
        Err(response) => return response,
    };

    if !is_upgrade(&req) {
        // The request as it came: origin-form URI, every header, the body streamed.
        let response = match sender.send_request(req).await {
            Ok(response) => response,
            Err(err) => return full(StatusCode::BAD_GATEWAY, "text/plain; charset=utf-8", format!("front door: {err}")),
        };
        return response.map(|body| body.map_err(BoxError::from).boxed_unsync());
    }

    // An upgrade (WebSockets: /ws, terminals, browser streams, the browser bridge): the handshake goes
    // through as it came; once both sides switched protocols, their sockets are joined.
    let path = req.uri().path().to_string();
    let client_side = hyper::upgrade::on(&mut req);
    let (parts, body) = req.into_parts();
    let upstream_req = Request::from_parts(parts, body);
    let mut response = match sender.send_request(upstream_req).await {
        Ok(response) => response,
        Err(err) => return full(StatusCode::BAD_GATEWAY, "text/plain; charset=utf-8", format!("front door: {err}")),
    };
    if response.status() != StatusCode::SWITCHING_PROTOCOLS {
        // Refused (a bad ticket, a foreign origin): the refusal goes back as it came.
        return response.map(|body| body.map_err(BoxError::from).boxed_unsync());
    }
    let upstream_side = hyper::upgrade::on(&mut response);
    // Frames can be read only without a negotiated extension (compression changes the payloads).
    let relay_frames = path == "/ws" && hooks.active() && !response.headers().contains_key(SEC_WEBSOCKET_EXTENSIONS);
    tokio::spawn(async move {
        let (Ok(client), Ok(upstream)) = tokio::join!(client_side, upstream_side) else { return };
        let (client, upstream) = (TokioIo::new(client), TokioIo::new(upstream));
        if relay_frames {
            events::relay(client, upstream, hooks).await;
        } else {
            let (mut client, mut upstream) = (client, upstream);
            let _ = tokio::io::copy_bidirectional(&mut client, &mut upstream).await;
        }
    });
    response.map(|body| body.map_err(BoxError::from).boxed_unsync())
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
