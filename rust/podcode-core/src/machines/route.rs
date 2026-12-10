//! Where a connection to a paired machine opens (server/lanClient.ts, ACH-89). The default is the
//! machine's own address. In the desktop app it is a relay the app's main process opens on
//! 127.0.0.1 (electron/lanRelay.ts), so the LAN socket belongs to PodCode, the identity macOS Local
//! Network permission is granted to. Either way the HTTP Host header and the token stay the
//! machine's own (machines/client.rs).
//!
//! The relay is asked over the desktop channel (docs/rust-migration/desktop-channel.md): a
//! `podcode:lan` request with an 8 s deadline. No answer in time fails with ETIMEDOUT and lets the
//! machine back off; it never falls back to a direct socket from this process (the bug ACH-89 fixed).

use crate::desktop_channel::{Client, LAN_TIMEOUT};
use crate::js::js_string;
use crate::remote_view::{LanMachine, LAN_MESSAGE};
use serde_json::{json, Value};
use std::{future::Future, pin::Pin, sync::Arc, time::Duration};
use tokio::sync::mpsc;

/// Where to connect: an address, and for a relay the 32 bytes each connection must open with.
#[derive(Clone, PartialEq, Eq)]
pub struct MachineTarget {
    pub host: String,
    pub port: u16,
    pub prefix: Option<Vec<u8>>,
}

// A relay's secret never appears in diagnostics (as desktop_channel's Frame).
impl std::fmt::Debug for MachineTarget {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MachineTarget").field("host", &self.host).field("port", &self.port).field("prefix", &self.prefix.as_ref().map(|_| "<redacted>")).finish()
    }
}

/// A failed connection, as Node reports one: its errno-style `code` is what `classify` reads.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConnectError {
    pub message: String,
    pub code: String,
}

impl ConnectError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        ConnectError { message: message.into(), code: code.to_string() }
    }
}

pub type TargetFuture<'a> = Pin<Box<dyn Future<Output = Result<MachineTarget, ConnectError>> + Send + 'a>>;

/// Where connections to a machine are opened: `DirectRoute` (its own address, or a test's dial), or
/// the desktop app's relays (`ChannelRoute`).
pub trait MachineRoute: Send + Sync {
    /// `id`: the paired machine at its stored address; None while pairing with a link's address.
    fn target<'a>(&'a self, id: Option<&'a str>, host: &'a str, port: u16) -> TargetFuture<'a>;
    /// The paired machines now (relays to any other, or to a changed address, close).
    fn machines(&self, _list: Vec<LanMachine>) {}
    /// Pairing with this address is over.
    fn done(&self, _host: &str, _port: u16) {}
}

/// `(host, port)` to the address actually opened (tests send every machine to 127.0.0.1).
pub type Dial = Arc<dyn Fn(&str, u16) -> (String, u16) + Send + Sync>;

/// The machine's own address (npm run dev, tests, a server the app did not start), through `dial` when given.
#[derive(Clone, Default)]
pub struct DirectRoute {
    pub dial: Option<Dial>,
}

impl MachineRoute for DirectRoute {
    fn target<'a>(&'a self, _id: Option<&'a str>, host: &'a str, port: u16) -> TargetFuture<'a> {
        let (host, port) = match &self.dial {
            Some(dial) => dial(host, port),
            None => (host.to_string(), port),
        };
        Box::pin(async move { Ok(MachineTarget { host, port, prefix: None }) })
    }
}

/// The desktop app's relays and Local Network check, asked over the desktop channel.
pub struct ChannelRoute {
    client: Client,
    timeout: Duration,
    /// Events (`machines`, `done`) go out in the order they were made, as parentPort.postMessage keeps them.
    events: mpsc::UnboundedSender<Value>,
}

impl ChannelRoute {
    /// Needs a tokio runtime: one task sends the events in order.
    pub fn new(client: Client) -> Self {
        Self::with_timeout(client, LAN_TIMEOUT)
    }
    pub fn with_timeout(client: Client, timeout: Duration) -> Self {
        let (events, mut queue) = mpsc::unbounded_channel::<Value>();
        let sender = client.clone();
        tokio::spawn(async move {
            while let Some(event) = queue.recv().await {
                // Fire and forget, as postMessage is: a closed channel ends the core anyway (R13).
                let _ = sender.notify(event, LAN_TIMEOUT).await;
            }
        });
        ChannelRoute { client, timeout, events }
    }
    async fn ask(&self, payload: Value) -> Option<Value> {
        self.client.request(payload, self.timeout).await.ok()
    }
    /// The desktop app's Local Network check; `now` stamps the fallback status.
    pub async fn probe(&self, fresh: bool, now: f64) -> Value {
        let reply = self.ask(json!({"type": LAN_MESSAGE, "op": "probe", "fresh": fresh})).await;
        probe_status(reply.as_ref(), now)
    }
}

impl MachineRoute for ChannelRoute {
    fn target<'a>(&'a self, id: Option<&'a str>, host: &'a str, port: u16) -> TargetFuture<'a> {
        Box::pin(async move {
            let reply = self.ask(relay_request(id, host, port)).await;
            relay_target(reply.as_ref())
        })
    }
    fn machines(&self, list: Vec<LanMachine>) {
        let _ = self.events.send(json!({"type": LAN_MESSAGE, "op": "machines", "machines": list}));
    }
    fn done(&self, host: &str, port: u16) {
        let _ = self.events.send(json!({"type": LAN_MESSAGE, "op": "done", "host": host, "port": port}));
    }
}

/// The relay request as lanClient.ts posts it, without the id the channel's envelope carries.
pub fn relay_request(id: Option<&str>, host: &str, port: u16) -> Value {
    json!({"type": LAN_MESSAGE, "op": "relay", "machineId": id, "host": host, "port": port})
}

/// A relay answer (None: none in time) as lanClient.ts's `target` reads it.
pub fn relay_target(reply: Option<&Value>) -> Result<MachineTarget, ConnectError> {
    let Some(reply) = reply else {
        return Err(ConnectError::new("ETIMEDOUT", "The PodCode app did not answer in time."));
    };
    if !truthy(reply.get("ok")) {
        // `new Error(reply.error)`: no error is an empty message; `reply.code ?? 'ERELAYREFUSED'`.
        let message = reply.get("error").map(js_string).unwrap_or_default();
        let code = match reply.get("code") {
            None | Some(Value::Null) => "ERELAYREFUSED".to_string(),
            Some(code) => js_string(code),
        };
        return Err(ConnectError { message, code });
    }
    let prefix = reply.get("secret").and_then(Value::as_str).map(node_base64);
    let port = reply.get("port").filter(|p| p.is_number()).and_then(Value::as_u64).and_then(|p| u16::try_from(p).ok());
    match (port, prefix) {
        (Some(port), Some(prefix)) if prefix.len() == 32 => Ok(MachineTarget { host: "127.0.0.1".into(), port, prefix: Some(prefix) }),
        // A port that is a number but no TCP port (main never sends one) is refused here too:
        // TypeScript would accept it and fail at connect.
        _ => Err(ConnectError::new("ERELAYREFUSED", "No relay port.")),
    }
}

/// A probe answer (None: none in time) as lanClient.ts's `probe` reads it.
pub fn probe_status(reply: Option<&Value>, now: f64) -> Value {
    if let Some(reply) = reply {
        if truthy(reply.get("ok")) && truthy(reply.get("status")) {
            return reply["status"].clone();
        }
    }
    json!({
        "state": "unknown",
        "reason": "ambiguous",
        "message": "The check could not tell whether PodCode may reach the local network.",
        "checkedAt": crate::js::js_num(now),
    })
}

/// `Buffer.from(text, 'base64url')` as Node decodes it: either alphabet, every other character
/// skipped (whitespace, '.', non-ASCII), the first '=' ends it, and a lone trailing character dropped.
pub fn node_base64(text: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(text.len() * 3 / 4);
    let (mut acc, mut n) = (0u32, 0);
    for c in text.chars() {
        let v = match c {
            'A'..='Z' => c as u32 - 'A' as u32,
            'a'..='z' => c as u32 - 'a' as u32 + 26,
            '0'..='9' => c as u32 - '0' as u32 + 52,
            '+' | '-' => 62,
            '/' | '_' => 63,
            '=' => break,
            _ => continue,
        };
        acc = (acc << 6) | v;
        n += 1;
        if n == 4 {
            out.extend([(acc >> 16) as u8, (acc >> 8) as u8, acc as u8]);
            (acc, n) = (0, 0);
        }
    }
    match n {
        2 => out.push((acc >> 4) as u8),
        3 => out.extend([(acc >> 10) as u8, (acc >> 2) as u8]),
        _ => {}
    }
    out
}

/// JavaScript truthiness of a JSON value (`undefined` as None).
pub(crate) fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|x| x != 0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

#[cfg(test)]
#[path = "route_tests.rs"]
mod tests;
