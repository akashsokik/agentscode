//! The core's event hub (ACH-339): server/hub.ts under core=rust. `core_routes::events::Hub`
//! (ACH-275) decides which client gets which frame; this adds the sockets: one channel per client,
//! and a task that writes its frames in order and drops it when the socket closes.
//!
//! The first frame a client gets (TypeScript sends the `snapshot`) comes from the greeting a wiring
//! slice sets (`set_greeting`); with none, a client gets only the events broadcast after it joined.

use futures_util::{SinkExt, StreamExt};
use podcode_core::core_routes::events::{Audience, Hub, RemoteView, ServerEvent};
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex, RwLock,
    },
};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    sync::mpsc,
};
use tokio_tungstenite::{
    tungstenite::{protocol::Role, Message},
    WebSocketStream,
};

/// The first events a new client gets.
pub type Greeting = Box<dyn Fn() -> Vec<ServerEvent> + Send + Sync>;

#[derive(Default)]
pub struct CoreHub {
    hub: Mutex<Hub>,
    senders: Mutex<HashMap<String, mpsc::UnboundedSender<String>>>,
    next: AtomicU64,
    greeting: RwLock<Option<Greeting>>,
}

impl CoreHub {
    /// Sets what a client gets first (the wiring slices' snapshot).
    pub fn set_greeting(&self, greeting: Greeting) { *self.greeting.write().unwrap() = Some(greeting); }

    /// Sends an event to every client that sees it (server/hub.ts broadcast, broadcastLocal and
    /// broadcastRemote by `audience`); `for_local`: what this Mac's own windows get instead.
    pub fn broadcast(&self, event: &ServerEvent, for_local: Option<&ServerEvent>, audience: Audience) {
        let frames = self.hub.lock().unwrap().broadcast(event, for_local, audience);
        let senders = self.senders.lock().unwrap();
        for (id, frame) in frames {
            if let Some(tx) = senders.get(&id) { let _ = tx.send(frame); }
        }
    }

    /// Every client now joined.
    pub fn clients(&self) -> usize { self.senders.lock().unwrap().len() }

    /// Adds a client and returns its id and the frames to write: the greeting first, then each
    /// broadcast it sees. `view`: a paired device's projection; None for this Mac's own windows.
    pub fn join(&self, view: Option<RemoteView>) -> (String, mpsc::UnboundedReceiver<String>) {
        let id = format!("ws{}", self.next.fetch_add(1, Ordering::Relaxed));
        let (tx, rx) = mpsc::unbounded_channel();
        // The greeting goes out before the client can see any broadcast, as TypeScript sends the
        // snapshot as soon as the socket opens.
        if let Some(greet) = self.greeting.read().unwrap().as_ref() {
            for event in greet() { let _ = tx.send(event.json()); }
        }
        self.hub.lock().unwrap().add(id.clone(), true, view);
        self.senders.lock().unwrap().insert(id.clone(), tx);
        (id, rx)
    }

    pub fn leave(&self, id: &str) {
        self.hub.lock().unwrap().remove(id);
        self.senders.lock().unwrap().remove(id);
    }

    /// Serves one upgraded /ws socket until it closes: frames down, everything up ignored (the
    /// stream is server to client only), a ping answered.
    pub async fn serve<S>(self: Arc<Self>, io: S, view: Option<RemoteView>)
    where
        S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    {
        let (id, rx) = self.join(view);
        self.serve_joined(io, id, rx).await
    }
}

// ACH-345: a client whose first frames the core builds itself (the snapshot, under the Store lock,
// so no event committed in between is lost: runtime.rs `join_events`).
impl CoreHub {
    /// Adds a client whose first frames are `events`, in place of the greeting.
    pub fn join_with_events(&self, view: Option<RemoteView>, events: Vec<ServerEvent>) -> (String, mpsc::UnboundedReceiver<String>) {
        let id = format!("ws{}", self.next.fetch_add(1, Ordering::Relaxed));
        let (tx, rx) = mpsc::unbounded_channel();
        for event in events { let _ = tx.send(event.json()); }
        self.hub.lock().unwrap().add(id.clone(), true, view);
        self.senders.lock().unwrap().insert(id.clone(), tx);
        (id, rx)
    }

    /// Serves one upgraded /ws socket for a client already joined, until it closes.
    pub async fn serve_joined<S>(self: Arc<Self>, io: S, id: String, mut rx: mpsc::UnboundedReceiver<String>)
    where
        S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    {
        let ws = WebSocketStream::from_raw_socket(io, Role::Server, None).await;
        let (mut sink, mut stream) = ws.split();
        loop {
            tokio::select! {
                frame = rx.recv() => match frame {
                    Some(text) => if sink.send(Message::text(text)).await.is_err() { break },
                    None => break,
                },
                message = stream.next() => match message {
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                    Some(Ok(_)) => {}
                },
            }
        }
        self.leave(&id);
        let _ = sink.close().await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn event(kind: &str, extra: serde_json::Value) -> ServerEvent {
        let mut v = extra;
        v["type"] = json!(kind);
        ServerEvent::parse(v).unwrap()
    }

    #[tokio::test]
    async fn a_websocket_client_gets_the_greeting_then_each_broadcast() {
        let hub = Arc::new(CoreHub::default());
        hub.set_greeting(Box::new(|| vec![event("refs", json!({}))]));
        let (server_io, client_io) = tokio::io::duplex(64 * 1024);
        tokio::spawn(hub.clone().serve(server_io, None));
        let mut client = WebSocketStream::from_raw_socket(client_io, Role::Client, None).await;
        let first = client.next().await.unwrap().unwrap();
        assert_eq!(first.into_text().unwrap().as_str(), r#"{"type":"refs"}"#);
        // Joined once the greeting arrived; then a broadcast reaches it.
        while hub.clients() == 0 { tokio::task::yield_now().await; }
        hub.broadcast(&event("agentRemoved", json!({ "id": "a1" })), None, Audience::All);
        let second = client.next().await.unwrap().unwrap();
        assert_eq!(second.into_text().unwrap().as_str(), r#"{"id":"a1","type":"agentRemoved"}"#);
        client.close(None).await.unwrap();
        while hub.clients() != 0 { tokio::task::yield_now().await; }
    }

    #[test]
    fn remote_and_local_audiences() {
        let hub = CoreHub::default();
        let (_local, mut local_rx) = hub.join(None);
        let (_remote, mut remote_rx) = hub.join(Some(Box::new(|e: &ServerEvent| Some(json!({ "seen": e.value()["type"] })))));
        hub.broadcast(&event("refs", json!({})), None, Audience::Local);
        hub.broadcast(&event("refs", json!({})), None, Audience::Remote);
        assert_eq!(local_rx.try_recv().unwrap(), r#"{"type":"refs"}"#);
        assert!(local_rx.try_recv().is_err(), "a remote-only event skips this Mac's windows");
        assert_eq!(remote_rx.try_recv().unwrap(), r#"{"seen":"refs"}"#);
        assert!(remote_rx.try_recv().is_err(), "a local-only event skips paired devices");
    }
}
