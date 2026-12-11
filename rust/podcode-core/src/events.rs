//! The `/ws` merge and snapshot-patch hooks (docs/rust-migration/PLAN.md section 4.1, "Events from
//! two processes"). `/ws` carries events from server to client only, so the front door can:
//! - patch the fields it owns in the first `snapshot` frame;
//! - patch the TypeScript server's later frames (`patch_event`: R7's `terminals` frames, ACH-266);
//! - merge its own events into the TypeScript stream.
//!
//! The client still sees one stream. With no enabled family's hooks, `NoHooks` is inactive and /ws
//! is joined byte for byte in proxy.rs.

use futures_util::{SinkExt, StreamExt};
use serde_json::Value;
use std::sync::Arc;
use tokio::{
    io::{AsyncRead, AsyncWrite},
    sync::broadcast,
};
use tokio_tungstenite::{
    tungstenite::{protocol::Role, Message},
    WebSocketStream,
};

pub trait EventHooks: Send + Sync {
    /// Whether /ws needs frame relaying at all; false: the sockets are joined byte for byte.
    fn active(&self) -> bool;
    /// Patches the first `snapshot` frame's owned fields in place; true when it changed anything.
    fn patch_snapshot(&self, snapshot: &mut Value) -> bool;
    /// Events of this process's own, as JSON text frames, merged into every /ws stream.
    fn subscribe(&self) -> Option<broadcast::Receiver<String>>;
    /// Patches one of the TypeScript server's later frames in place (not the first snapshot, nor this
    /// process's own events); true when it changed anything. R7: each `terminals` frame (ACH-266).
    fn patch_event(&self, _event: &mut Value) -> bool {
        false
    }
    /// Whether [`EventHooks::patch_event`] may change an event of this type; false lets the caller skip
    /// copying the event for it (ACH-499: the core hub copied every event it sent). True by default.
    fn patches_event(&self, _kind: &str) -> bool {
        true
    }
    /// Frames of this process's own for one window, sent right after its first snapshot (R12e2,
    /// ACH-376: each paired machine's browser tabs, as app.ts sends them to a window that connects).
    fn after_snapshot(&self) -> Vec<String> {
        Vec::new()
    }
}

/// Several families' hooks as one (main.rs): active when any is, each patch applied in turn, and
/// every subscription merged.
pub struct Combined(pub Vec<Arc<dyn EventHooks>>);

impl EventHooks for Combined {
    fn active(&self) -> bool {
        self.0.iter().any(|h| h.active())
    }
    fn patches_event(&self, kind: &str) -> bool {
        self.0.iter().any(|h| h.patches_event(kind))
    }
    fn patch_snapshot(&self, snapshot: &mut Value) -> bool {
        self.0.iter().fold(false, |changed, h| h.patch_snapshot(snapshot) | changed)
    }
    fn subscribe(&self) -> Option<broadcast::Receiver<String>> {
        let receivers: Vec<_> = self.0.iter().filter_map(|h| h.subscribe()).collect();
        match receivers.len() {
            0 => None,
            1 => receivers.into_iter().next(),
            _ => {
                // One stream from many: each forwarded into a shared channel for this connection.
                let (tx, rx) = broadcast::channel(256);
                for mut receiver in receivers {
                    let tx = tx.clone();
                    tokio::spawn(async move {
                        loop {
                            match receiver.recv().await {
                                Ok(text) => {
                                    if tx.send(text).is_err() {
                                        break;
                                    }
                                }
                                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                                Err(broadcast::error::RecvError::Closed) => break,
                            }
                        }
                    });
                }
                Some(rx)
            }
        }
    }
    fn patch_event(&self, event: &mut Value) -> bool {
        self.0.iter().fold(false, |changed, h| h.patch_event(event) | changed)
    }
    fn after_snapshot(&self) -> Vec<String> {
        self.0.iter().flat_map(|h| h.after_snapshot()).collect()
    }
}

/// R1: nothing owned yet.
pub struct NoHooks;

impl EventHooks for NoHooks {
    fn active(&self) -> bool {
        false
    }
    fn patch_snapshot(&self, _snapshot: &mut Value) -> bool {
        false
    }
    fn subscribe(&self) -> Option<broadcast::Receiver<String>> {
        None
    }
}

/// Whether a TypeScript text frame is a snapshot.
fn is_snapshot(text: &str) -> bool {
    serde_json::from_str::<Value>(text).ok().is_some_and(|v| v.get("type").and_then(Value::as_str) == Some("snapshot"))
}

/// A TypeScript text frame, patched: the first when it is the snapshot, a later one by `patch_event`;
/// None when nothing changed, so it goes on as it came.
fn patched(text: &str, first: bool, hooks: &dyn EventHooks) -> Option<String> {
    let mut value: Value = serde_json::from_str(text).ok()?;
    if first {
        if value.get("type").and_then(Value::as_str) != Some("snapshot") {
            return None;
        }
        return hooks.patch_snapshot(&mut value).then(|| value.to_string());
    }
    hooks.patch_event(&mut value).then(|| value.to_string())
}

/// Relays /ws frame by frame between the upgraded sockets: the client's frames go up unchanged; the
/// server's come down unchanged but for the first snapshot's patch, with this process's events merged in.
pub async fn relay<C, U>(client: C, upstream: U, hooks: Arc<dyn EventHooks>)
where
    C: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    U: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let client = WebSocketStream::from_raw_socket(client, Role::Server, None).await;
    let upstream = WebSocketStream::from_raw_socket(upstream, Role::Client, None).await;
    let (mut to_client, mut from_client) = client.split();
    let (mut to_upstream, mut from_upstream) = upstream.split();
    let mut own = hooks.subscribe();

    let up = async move {
        while let Some(Ok(message)) = from_client.next().await {
            let closing = message.is_close();
            if to_upstream.send(message).await.is_err() || closing {
                break;
            }
        }
        let _ = to_upstream.close().await;
    };
    let down = async move {
        let mut first_text = true;
        loop {
            // This process's own events go as they are; only the TypeScript server's frames are patched.
            let (message, own_event) = tokio::select! {
                message = from_upstream.next() => match message { Some(Ok(message)) => (message, false), _ => break },
                event = async { match own.as_mut() { Some(rx) => rx.recv().await.ok(), None => std::future::pending().await } } => match event {
                    Some(text) => (Message::text(text), true),
                    None => continue,
                },
            };
            let mut after = Vec::new();
            let message = match message {
                Message::Text(text) if !own_event => {
                    let first = std::mem::replace(&mut first_text, false);
                    if first && is_snapshot(text.as_str()) {
                        after = hooks.after_snapshot();
                    }
                    match patched(text.as_str(), first, hooks.as_ref()) {
                        Some(changed) => Message::text(changed),
                        None => Message::Text(text),
                    }
                }
                other => other,
            };
            let closing = message.is_close();
            if to_client.send(message).await.is_err() || closing {
                break;
            }
            for frame in after {
                if to_client.send(Message::text(frame)).await.is_err() {
                    break;
                }
            }
        }
        let _ = to_client.close().await;
    };
    // Either side ending ends the relay; dropping the other half closes its socket.
    tokio::select! {
        _ = up => {}
        _ = down => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Terminals;
    impl EventHooks for Terminals {
        fn active(&self) -> bool {
            true
        }
        fn patch_snapshot(&self, snapshot: &mut Value) -> bool {
            snapshot["terminals"] = serde_json::json!([{ "id": "rust-term" }]);
            true
        }
        fn subscribe(&self) -> Option<broadcast::Receiver<String>> {
            None
        }
    }

    #[test]
    fn only_a_snapshot_is_patched() {
        assert_eq!(patched(r#"{"type":"snapshot","terminals":[]}"#, true, &Terminals).unwrap(), r#"{"type":"snapshot","terminals":[{"id":"rust-term"}]}"#);
        assert!(patched(r#"{"type":"agent","agent":{}}"#, true, &Terminals).is_none());
        assert!(patched("not json", true, &Terminals).is_none());
        assert!(patched(r#"{"type":"snapshot"}"#, true, &NoHooks).is_none(), "an inactive hook changes nothing");
        assert!(patched(r#"{"type":"snapshot","terminals":[]}"#, false, &Terminals).is_none(), "a later frame is not the first snapshot");
    }

    /// Rewrites every later `terminals` frame, as R7 does.
    struct Later;
    impl EventHooks for Later {
        fn active(&self) -> bool {
            true
        }
        fn patch_snapshot(&self, _snapshot: &mut Value) -> bool {
            false
        }
        fn subscribe(&self) -> Option<broadcast::Receiver<String>> {
            None
        }
        fn patch_event(&self, event: &mut Value) -> bool {
            if event["type"] != "terminals" {
                return false;
            }
            event["terminals"] = serde_json::json!(["rust"]);
            true
        }
    }

    #[test]
    fn later_frames_go_through_patch_event_and_hooks_combine() {
        assert_eq!(patched(r#"{"type":"terminals","terminals":[]}"#, false, &Later).unwrap(), r#"{"type":"terminals","terminals":["rust"]}"#);
        assert!(patched(r#"{"type":"agent"}"#, false, &Later).is_none());
        let both = Combined(vec![Arc::new(Terminals), Arc::new(Later)]);
        assert!(both.active());
        assert!(patched(r#"{"type":"snapshot","terminals":[]}"#, true, &both).is_some());
        assert_eq!(patched(r#"{"type":"terminals","terminals":[]}"#, false, &both).unwrap(), r#"{"type":"terminals","terminals":["rust"]}"#);
        assert!(!Combined(vec![Arc::new(NoHooks)]).active());
    }

    /// R12e2: frames of its own after a window's first snapshot (the machines' browser tabs).
    struct Tabs;
    impl EventHooks for Tabs {
        fn active(&self) -> bool {
            true
        }
        fn patch_snapshot(&self, _snapshot: &mut Value) -> bool {
            false
        }
        fn subscribe(&self) -> Option<broadcast::Receiver<String>> {
            None
        }
        fn after_snapshot(&self) -> Vec<String> {
            vec![r#"{"type":"browserTabs","machineId":"m","tabs":[]}"#.to_string()]
        }
    }

    #[tokio::test]
    async fn after_the_first_snapshot_a_window_gets_the_hooks_own_frames_once() {
        let (client_ours, client_theirs) = tokio::io::duplex(1 << 16);
        let (upstream_ours, upstream_theirs) = tokio::io::duplex(1 << 16);
        tokio::spawn(relay(client_ours, upstream_ours, Arc::new(Combined(vec![Arc::new(Tabs), Arc::new(NoHooks)]))));
        let mut server = WebSocketStream::from_raw_socket(upstream_theirs, Role::Server, None).await;
        let mut window = WebSocketStream::from_raw_socket(client_theirs, Role::Client, None).await;
        for frame in [r#"{"type":"snapshot","data":{}}"#, r#"{"type":"terminals","terminals":[]}"#, r#"{"type":"snapshot","data":{}}"#] {
            server.send(Message::text(frame)).await.unwrap();
        }
        let mut got = vec![];
        for _ in 0..4 {
            got.push(window.next().await.unwrap().unwrap().into_text().unwrap().to_string());
        }
        assert_eq!(got, [r#"{"type":"snapshot","data":{}}"#, r#"{"type":"browserTabs","machineId":"m","tabs":[]}"#, r#"{"type":"terminals","terminals":[]}"#, r#"{"type":"snapshot","data":{}}"#]);
    }
}
