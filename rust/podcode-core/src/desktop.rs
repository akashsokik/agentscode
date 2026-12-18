//! R13a (ACH-397): the desktop app's channel to this process, over the stdin and stdout Electron main
//! spawned it with (`--desktop-channel`; docs/rust-migration/desktop-channel.md, the library is
//! podcode_core::desktop_channel, ACH-331). It replaces the utility process's parentPort:
//!
//! - the user's key: made here, in memory only, and published to main, which adds it to its windows'
//!   requests; nothing binds or answers before main acknowledged it (no unauthenticated fallback);
//! - main asking for it again (a window reloaded): the same key;
//! - the current page's renderer error, kept here for /api/health;
//! - LAN relays and sealing: asked of main through [`client`], by the core itself (the machines
//!   family, ACH-453). The loopback relay a TypeScript server asked through went with it (ACH-590).
//!
//! Stdout is the protocol alone from then on: every diagnostic goes to stderr. Stdin's end (main
//! gone) ends the channel, and [`Desktop::closed`] is the process's signal to stop, as stdin's end was.

use podcode_core::desktop_channel::{Client, Connection, Error, Frame, Kind, RENDERER_ERROR_MESSAGE, SEAL_TIMEOUT, USER_TOKEN_MESSAGE, USER_TOKEN_QUERY};
use serde_json::{json, Value};
use std::sync::{Mutex, OnceLock};

/// The channel, once connected: what the core asks main through.
static CLIENT: OnceLock<Client> = OnceLock::new();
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
        let key = new_key();
        let bridge_token = client.publish_key(&key).await?;
        set_key(key.clone());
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
