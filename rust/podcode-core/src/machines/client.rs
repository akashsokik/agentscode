//! The wire to a paired machine (machines.ts `call`, `openFeed`, `connectTo`): HTTP/1.1 and
//! WebSocket over a TCP socket that opens with the relay's secret when the route gives one (ACH-89),
//! before any HTTP or WebSocket bytes. Each request carries the machine's own Host and the device
//! token as a Bearer, never the page's headers (which carry this machine's user key).

use super::core::{BoxFuture, CallOptions, CallResult, Caller, Dest, Feeds, Machines, Timings};
use super::protocol::REMOTE_PROTOCOL;
use super::route::{ConnectError, MachineRoute, MachineTarget};
use bytes::Bytes;
use futures_util::StreamExt;
use http_body_util::{BodyExt, Full, Limited};
use hyper_util::rt::TokioIo;
use serde_json::Value;
use std::collections::HashMap;
use std::io;
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;
use tokio::io::AsyncWriteExt;
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::{self, handshake::client::generate_key, protocol::WebSocketConfig, Message};
use tokio_tungstenite::WebSocketStream;

/// The largest answer read from a machine.
pub const MAX_RESPONSE: usize = 32 * 1024 * 1024;
/// The largest event-feed frame (a snapshot of a busy machine).
pub const FEED_MAX_PAYLOAD: usize = 64 * 1024 * 1024;

/// A socket error as the errno code Node gives it, which `classify` reads.
pub fn io_error(err: &io::Error) -> ConnectError {
    use io::ErrorKind::*;
    let code = match err.kind() {
        ConnectionRefused => "ECONNREFUSED",
        TimedOut => "ETIMEDOUT",
        HostUnreachable => "EHOSTUNREACH",
        NetworkUnreachable => "ENETUNREACH",
        ConnectionReset => "ECONNRESET",
        ConnectionAborted => "ECONNABORTED",
        BrokenPipe => "EPIPE",
        AddrNotAvailable => "EADDRNOTAVAIL",
        _ => "",
    };
    ConnectError::new(code, err.to_string())
}

/// A socket to `target` that opens with its relay secret when it has one.
pub async fn connect_to(target: &MachineTarget) -> Result<TcpStream, ConnectError> {
    let mut stream = TcpStream::connect((target.host.as_str(), target.port)).await.map_err(|e| io_error(&e))?;
    let _ = stream.set_nodelay(true);
    if let Some(prefix) = &target.prefix {
        stream.write_all(prefix).await.map_err(|e| io_error(&e))?;
    }
    Ok(stream)
}

fn header_value(text: &str) -> Option<http::HeaderValue> {
    http::HeaderValue::from_str(text).ok().or_else(|| http::HeaderValue::from_bytes(text.as_bytes()).ok())
}

/// HTTP/1.1 calls to paired machines, through the route.
pub struct HttpCaller {
    pub route: Arc<dyn MachineRoute>,
}

impl HttpCaller {
    async fn send(route: Arc<dyn MachineRoute>, dest: Dest, o: CallOptions) -> Result<CallResult, ConnectError> {
        let target = route.target(dest.id.as_deref(), &dest.host, dest.port).await?;
        let stream = connect_to(&target).await?;
        let (mut sender, connection) = hyper::client::conn::http1::handshake(TokioIo::new(stream)).await.map_err(|e| ConnectError::new("ECONNRESET", e.to_string()))?;
        tokio::spawn(async move {
            let _ = connection.await;
        });
        let mut request = http::Request::builder().method(o.method.as_str()).uri(o.path.as_str());
        let headers = request.headers_mut().expect("a request under construction");
        headers.insert(http::header::HOST, header_value(&crate::remote_routes::host_for(&dest.host, dest.port)).ok_or_else(|| ConnectError::new("", "Bad host."))?);
        if let Some(token) = &o.token {
            headers.insert(http::header::AUTHORIZATION, header_value(&format!("Bearer {token}")).ok_or_else(|| ConnectError::new("", "Bad token."))?);
        }
        let body = o.body.clone().unwrap_or_default();
        if o.body.is_some() {
            headers.insert(http::header::CONTENT_TYPE, header_value(o.content_type.as_deref().unwrap_or("application/octet-stream")).unwrap_or(http::HeaderValue::from_static("application/octet-stream")));
            headers.insert(http::header::CONTENT_LENGTH, http::HeaderValue::from(body.len()));
        }
        if let Some(name) = o.file_name.as_deref().and_then(header_value) {
            headers.insert("x-file-name", name);
        }
        let request = request.body(Full::new(Bytes::from(body))).map_err(|e| ConnectError::new("", e.to_string()))?;
        let response = sender.send_request(request).await.map_err(|e| ConnectError::new("ECONNRESET", e.to_string()))?;
        let status = response.status().as_u16();
        let mut headers = vec![];
        for (name, value) in response.headers() {
            if !headers.iter().any(|(n, _): &(String, String)| n == name.as_str()) {
                headers.push((name.as_str().to_string(), String::from_utf8_lossy(value.as_bytes()).into_owned()));
            }
        }
        let body = Limited::new(response.into_body(), MAX_RESPONSE).collect().await.map_err(|e| {
            if e.downcast_ref::<http_body_util::LengthLimitError>().is_some() {
                ConnectError::new("ETOOBIG", "The answer was too large.")
            } else {
                ConnectError::new("ECONNRESET", e.to_string())
            }
        })?;
        Ok(CallResult { status, headers, body: body.to_bytes().to_vec() })
    }
}

impl Caller for HttpCaller {
    fn call(&self, dest: Dest, options: CallOptions) -> BoxFuture<'static, Result<CallResult, ConnectError>> {
        let route = self.route.clone();
        let limit = Duration::from_millis(options.timeout_ms);
        Box::pin(async move {
            match tokio::time::timeout(limit, Self::send(route, dest, options)).await {
                Ok(result) => result,
                Err(_) => Err(ConnectError::new("ETIMEDOUT", "No answer in time.")),
            }
        })
    }
}

/// How a WebSocket to a machine did not open: its HTTP answer (a 401 is a revoke), or a socket error.
pub enum WsRefusal {
    Status(u16),
    Failed(ConnectError),
}

/// A WebSocket to `path` on the machine at `target`, with the machine's own Host (`host`), the token
/// and the remote subprotocol, within `timeout`.
pub async fn ws_connect(target: &MachineTarget, host: &str, path: &str, token: &str, timeout: Duration, max_payload: usize) -> Result<WebSocketStream<TcpStream>, WsRefusal> {
    let open = async {
        let stream = connect_to(target).await.map_err(WsRefusal::Failed)?;
        let authority = if target.host.contains(':') { format!("[{}]:{}", target.host, target.port) } else { format!("{}:{}", target.host, target.port) };
        let request = http::Request::builder()
            .uri(format!("ws://{authority}{path}"))
            .header("Host", host)
            .header("Connection", "Upgrade")
            .header("Upgrade", "websocket")
            .header("Sec-WebSocket-Version", "13")
            .header("Sec-WebSocket-Key", generate_key())
            .header("Sec-WebSocket-Protocol", REMOTE_PROTOCOL)
            .header("Authorization", format!("Bearer {token}"))
            .body(())
            .map_err(|e| WsRefusal::Failed(ConnectError::new("", e.to_string())))?;
        let config = WebSocketConfig::default().max_message_size(Some(max_payload)).max_frame_size(Some(max_payload));
        match tokio_tungstenite::client_async_with_config(request, stream, Some(config)).await {
            Ok((ws, _)) => Ok(ws),
            Err(tungstenite::Error::Http(response)) => Err(WsRefusal::Status(response.status().as_u16())),
            Err(tungstenite::Error::Io(e)) => Err(WsRefusal::Failed(io_error(&e))),
            Err(e) => Err(WsRefusal::Failed(ConnectError::new("", e.to_string()))),
        }
    };
    match tokio::time::timeout(timeout, open).await {
        Ok(result) => result,
        Err(_) => Err(WsRefusal::Failed(ConnectError::new("", "Opening handshake has timed out"))),
    }
}

/// Each connection's event feed, a WebSocket to its /ws. Silence longer than `feed_silence_ms`
/// (the other machine pings every 30 s) counts as a dropped feed.
pub struct WsFeeds {
    pub timings: Timings,
    running: Arc<Mutex<HashMap<(String, u64), tokio::task::AbortHandle>>>,
}

impl WsFeeds {
    pub fn new(timings: Timings) -> Self {
        WsFeeds { timings, running: Arc::default() }
    }
}

impl Feeds for WsFeeds {
    fn open(&self, machines: Weak<Machines>, id: &str, feed: u64, token: &str, target: &MachineTarget, host: &str) {
        let (id_owned, token, target, host) = (id.to_string(), token.to_string(), target.clone(), host.to_string());
        let connect = Duration::from_millis(self.timings.connect_timeout_ms);
        let silence = Duration::from_millis(self.timings.feed_silence_ms);
        let id = id_owned.clone();
        let running = self.running.clone();
        let task = tokio::spawn(async move {
            let _done = Done(running, (id.clone(), feed));
            let feed_id = Some(feed);
            let ws = match ws_connect(&target, &host, "/ws", &token, connect, FEED_MAX_PAYLOAD).await {
                Ok(ws) => ws,
                Err(refusal) => {
                    if let Some(m) = machines.upgrade() {
                        match refusal {
                            WsRefusal::Status(status) => m.feed_refused(&id, feed_id, status).await,
                            WsRefusal::Failed(err) => m.feed_lost(&id, feed_id, Some(err)).await,
                        }
                    }
                    return;
                }
            };
            let Some(m) = machines.upgrade() else { return };
            m.feed_open(&id, feed_id);
            drop(m);
            let (_sink, mut stream) = ws.split();
            let lost = loop {
                let next = match tokio::time::timeout(silence, stream.next()).await {
                    Err(_) => break None,
                    Ok(next) => next,
                };
                let Some(m) = machines.upgrade() else { return };
                match next {
                    Some(Ok(Message::Text(text))) => m.feed_event(&id, feed_id, serde_json::from_str::<Value>(text.as_str()).unwrap_or(Value::Null)).await,
                    Some(Ok(Message::Binary(bytes))) => m.feed_event(&id, feed_id, serde_json::from_slice::<Value>(&bytes).unwrap_or(Value::Null)).await,
                    Some(Ok(Message::Ping(_))) | Some(Ok(Message::Pong(_))) => m.feed_open(&id, feed_id),
                    Some(Ok(Message::Close(_))) | None => break None,
                    Some(Ok(Message::Frame(_))) => {}
                    Some(Err(tungstenite::Error::Io(e))) => break Some(io_error(&e)),
                    Some(Err(e)) => break Some(ConnectError::new("", e.to_string())),
                }
            };
            if let Some(m) = machines.upgrade() {
                m.feed_lost(&id, feed_id, lost).await;
            }
        });
        self.running.lock().unwrap().insert((id_owned, feed), task.abort_handle());
    }

    fn close(&self, id: &str, feed: u64) {
        if let Some(task) = self.running.lock().unwrap().remove(&(id.to_string(), feed)) {
            task.abort();
        }
    }
}

/// Takes a finished feed out of the running list.
struct Done(Arc<Mutex<HashMap<(String, u64), tokio::task::AbortHandle>>>, (String, u64));

impl Drop for Done {
    fn drop(&mut self) {
        self.0.lock().unwrap().remove(&self.1);
    }
}

#[cfg(test)]
#[path = "client_tests.rs"]
mod tests;
