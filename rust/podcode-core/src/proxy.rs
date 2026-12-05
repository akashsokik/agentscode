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

pub struct Front {
    /// The TypeScript server, on loopback.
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
    // A request a Rust family owns, from a local Host with the user's key (ACH-N198), is answered here
    // unless the family hands it back; everything else goes to TypeScript unchanged.
    if let Some(family) = front.families.iter().find(|f| f.owns(&req)) {
        if front.context.authorized(&req) {
            match family.handle(req, &front.context).await {
                Ok(response) => return Ok(response),
                Err(declined) => req = declined,
            }
        }
    }
    Ok(forward(front.upstream, front.hooks.clone(), req).await)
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
                if !err.is_incomplete_message() {
                    eprintln!("podcode-core: connection: {err}");
                }
            }
        });
    }
}
