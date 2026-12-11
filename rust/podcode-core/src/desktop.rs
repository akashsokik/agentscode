//! R13a (ACH-397): the desktop app's channel to this process, over the stdin and stdout Electron main
//! spawned it with (`--desktop-channel`; docs/rust-migration/desktop-channel.md, the library is
//! podcode_core::desktop_channel, ACH-331). It replaces the utility process's parentPort:
//!
//! - the user's key: made here, in memory only, and published to main, which adds it to its windows'
//!   requests; nothing binds or answers before main acknowledged it (no unauthenticated fallback);
//! - main asking for it again (a window reloaded): the same key;
//! - the current page's renderer error, kept here for /api/health;
//! - LAN relays and sealing: asked of main through [`client`] (the relays that use it are the
//!   server's loopback routes, ACH-397 stage c).
//!
//! Stdout is the protocol alone from then on: every diagnostic goes to stderr. Stdin's end (main
//! gone) ends the channel, and [`Desktop::closed`] is the process's signal to stop, as stdin's end was.

use podcode_core::desktop_channel::{Client, Connection, Error, Frame, Kind, LAN_MESSAGE, LAN_TIMEOUT, RENDERER_ERROR_MESSAGE, SEAL_TIMEOUT, SECRET_MESSAGE, USER_TOKEN_MESSAGE, USER_TOKEN_QUERY};
use serde_json::{json, Value};
use std::sync::{Mutex, OnceLock};

/// The channel, once connected: what the relays ask main through.
static CLIENT: OnceLock<Client> = OnceLock::new();
/// The relay's own key (ACH-421), made with the user's key and given to main, which passes it to the
/// server it starts over that server's stdin. Main adds the user's key to every request its windows
/// make, so that key alone would let a page ask main to seal or open secrets; no window holds this one.
static RELAY_KEY: OnceLock<String> = OnceLock::new();
/// The header the server sends the relay key in (server/desktopChannel.ts RELAY_HEADER).
pub const RELAY_HEADER: &str = "x-podcode-relay";

/// Whether `given` is the relay key (POST /__core/desktop's second check, after the user's key).
pub fn relay_allowed(given: Option<&[u8]>) -> bool {
    match (RELAY_KEY.get(), given) {
        (Some(key), Some(given)) => crate::family::same(given, key.as_bytes()),
        _ => false,
    }
}
/// The current page's renderer error as main last said it (null: none).
static RENDERER_ERROR: Mutex<Option<Value>> = Mutex::new(None);

pub struct Desktop {
    client: Client,
    _connection: Connection,
    /// Main's browser bridge token, from its acknowledgement of the keys (ACH-476); None from a main before it.
    bridge_token: Option<String>,
}

/// The channel to main, when this process was started over it.
pub fn client() -> Option<Client> { CLIENT.get().cloned() }

/// The current page's renderer error (shared/rendererErrors.ts's shape), or None.
#[allow(dead_code)] // /api/health reads it (ACH-397 stage c)
pub fn renderer_error() -> Option<Value> { RENDERER_ERROR.lock().unwrap().clone() }

/// A fresh user key: 64 lowercase hex digits from the OS's random bytes.
pub fn new_key() -> String {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).expect("OS random bytes");
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

impl Desktop {
    /// Connects over this process's stdin and stdout, makes the user's key and publishes it to main.
    /// Ok once main acknowledged it; an Err means no key reached main and nothing may be served.
    pub async fn connect(set_key: impl Fn(String) + Send + 'static, on_renderer_error: impl Fn(Value) + Send + Sync + 'static) -> Result<Desktop, Error> {
        let (client, mut incoming, connection) = Client::connect(tokio::io::BufReader::new(tokio::io::stdin()), tokio::io::stdout());
        let (key, relay) = (new_key(), new_key());
        let bridge_token = client.publish_keys(&key, &relay).await?;
        set_key(key.clone());
        let _ = RELAY_KEY.set(relay);
        let _ = CLIENT.set(client.clone());
        let answer = client.clone();
        tokio::spawn(async move {
            while let Some(frame) = incoming.recv().await {
                handle(&answer, &key, frame, &on_renderer_error).await;
            }
        });
        Ok(Desktop { client, _connection: connection, bridge_token })
    }

    /// Main's browser bridge token (ACH-476): it never leaves this process, and goes only to the bridge.
    pub fn bridge_token(&self) -> Option<&str> { self.bridge_token.as_deref() }

    /// Resolves when the channel ends: main gone (stdin's end), or a broken frame.
    pub async fn closed(&self) -> Error { self.client.closed().await }
}

/// What main sends unasked: its key query, and the renderer error.
async fn handle(client: &Client, key: &str, frame: Frame, on_renderer_error: &(impl Fn(Value) + Send + Sync)) {
    let Ok(payload) = frame.payload_value() else { return };
    match (frame.kind, payload.get("type").and_then(Value::as_str)) {
        (Kind::Request, Some(USER_TOKEN_QUERY)) => {
            if let Some(id) = frame.id {
                let _ = client.reply(id, json!({ "type": USER_TOKEN_MESSAGE, "token": key }), SEAL_TIMEOUT).await;
            }
        }
        (Kind::Event, Some(RENDERER_ERROR_MESSAGE)) => {
            let error = payload.get("error").cloned().filter(|e| !e.is_null());
            *RENDERER_ERROR.lock().unwrap() = error;
            on_renderer_error(payload.get("error").cloned().unwrap_or(Value::Null));
        }
        _ => {}
    }
}

/// POST /__core/desktop (the front door, the user's key and the relay key): the TypeScript server's LAN and sealing
/// messages, as it sent them over parentPort (server/desktopChannel.ts coreRelayPort). A request
/// (with its id) goes to main and its reply comes back with the id; an event goes on as one. Any
/// other message, or no channel, is refused: the asker's own timeout answers, as before.
pub async fn relay(message: Value) -> (u16, Value) {
    let Some(client) = client() else { return (503, json!({ "error": "No desktop channel." })) };
    let kind = message.get("type").and_then(Value::as_str).unwrap_or("");
    let deadline = match kind {
        LAN_MESSAGE => LAN_TIMEOUT,
        SECRET_MESSAGE => SEAL_TIMEOUT,
        _ => return (400, json!({ "error": "Only LAN and sealing messages go to the desktop app." })),
    };
    let mut payload = message;
    let id = payload.as_object_mut().and_then(|m| m.shift_remove("id"));
    match id {
        Some(Value::String(id)) => match client.request(payload, deadline).await {
            Ok(mut reply) => {
                if let Some(map) = reply.as_object_mut() { map.insert("id".into(), Value::String(id)); }
                (200, reply)
            }
            Err(err) => (504, json!({ "error": err.to_string() })),
        },
        None => match client.notify(payload, SEAL_TIMEOUT).await {
            Ok(()) => (204, Value::Null),
            Err(err) => (503, json!({ "error": err.to_string() })),
        },
        Some(_) => (400, json!({ "error": "A message id is a string." })),
    }
}

/// POSTs `body` to the TypeScript server behind the front door with the user's key; best effort.
pub async fn tell_typescript(front: &crate::proxy::Front, path: &str, body: Value) {
    use bytes::Bytes;
    use http_body_util::Full;
    let Some(key) = front.context.bridge_key() else { return };
    let Ok(request) = hyper::Request::post(path)
        .header(hyper::header::HOST, format!("127.0.0.1:{}", front.upstream))
        .header(hyper::header::CONTENT_TYPE, "application/json")
        .header("x-podcode-user", key)
        .body(Full::new(Bytes::from(body.to_string())))
    else { return };
    let Ok(mut sender) = crate::proxy::connect::<Full<Bytes>>(front.upstream).await else { return };
    let _ = tokio::time::timeout(std::time::Duration::from_secs(5), sender.send_request(request)).await;
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_key_is_64_lowercase_hex_digits_and_new_each_time() {
        let (a, b) = (super::new_key(), super::new_key());
        assert_eq!(a.len(), 64);
        assert!(a.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)));
        assert_ne!(a, b);
    }
}
