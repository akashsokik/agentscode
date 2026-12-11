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

/// How often a /ws socket is pinged (server/app.ts's 30 s).
pub const PING: std::time::Duration = std::time::Duration::from_secs(30);

/// The first events a new client gets.
pub type Greeting = Box<dyn Fn() -> Vec<ServerEvent> + Send + Sync>;

#[derive(Default)]
pub struct CoreHub {
    hub: Mutex<Hub>,
    senders: Mutex<HashMap<String, mpsc::UnboundedSender<String>>>,
    next: AtomicU64,
    greeting: RwLock<Option<Greeting>>,
    /// A family's frames for this Mac's own windows (ACH-389: the paired machines' view merged into
    /// the snapshot and the terminals, their tabs after the first snapshot). Never a device's feed.
    hooks: RwLock<Option<Arc<dyn crate::events::EventHooks>>>,
}

impl CoreHub {
    /// Sets what a client gets first (the wiring slices' snapshot).
    pub fn set_greeting(&self, greeting: Greeting) { *self.greeting.write().unwrap() = Some(greeting); }

    /// Sends an event to every client that sees it (server/hub.ts broadcast, broadcastLocal and
    /// broadcastRemote by `audience`); `for_local`: what this Mac's own windows get instead.
    pub fn broadcast(&self, event: &ServerEvent, for_local: Option<&ServerEvent>, audience: Audience) {
        // A family's patch (a `snapshot` or `terminals` with the paired machines' merged in) is what
        // this Mac's own windows get; a device sees the event as it was.
        let patched = self.hooks().and_then(|hooks| {
            let mut frame: serde_json::Value = serde_json::from_str(&for_local.unwrap_or(event).json()).ok()?;
            hooks.patch_event(&mut frame).then(|| ServerEvent::parse(frame).ok()).flatten()
        });
        let for_local = patched.as_ref().or(for_local);
        let frames = self.hub.lock().unwrap().broadcast(event, for_local, audience);
        let senders = self.senders.lock().unwrap();
        for (id, frame) in frames {
            if let Some(tx) = senders.get(&id) { let _ = tx.send(frame); }
        }
    }

    /// Every client now joined.
    pub fn clients(&self) -> usize { self.senders.lock().unwrap().len() }

    /// Sets a family's frames for this Mac's own windows, and passes its own events to them.
    pub fn set_hooks(self: &Arc<Self>, hooks: Arc<dyn crate::events::EventHooks>) {
        let events = hooks.subscribe();
        *self.hooks.write().unwrap() = Some(hooks);
        let Some(mut events) = events else { return };
        let Ok(runtime) = tokio::runtime::Handle::try_current() else { return };
        let hub = Arc::downgrade(self);
        runtime.spawn(async move {
            loop {
                let text = match events.recv().await {
                    Ok(text) => text,
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(_) => return,
                };
                let Some(hub) = hub.upgrade() else { return };
                let Some(event) = serde_json::from_str(&text).ok().and_then(|v| ServerEvent::parse(v).ok()) else { continue };
                // Its own events as they are: never patched again, and only for this Mac's windows.
                let frames = hub.hub.lock().unwrap().broadcast(&event, None, Audience::Local);
                let senders = hub.senders.lock().unwrap();
                for (id, frame) in frames {
                    if let Some(tx) = senders.get(&id) { let _ = tx.send(frame); }
                }
            }
        });
    }

    pub fn hooks(&self) -> Option<Arc<dyn crate::events::EventHooks>> { self.hooks.read().unwrap().clone() }

    /// A local window's first frames with the family's part: the snapshot patched, then its frames
    /// for after the first snapshot.
    pub fn greet_local(&self, mut events: Vec<ServerEvent>) -> Vec<ServerEvent> {
        let Some(hooks) = self.hooks() else { return events };
        let is_snapshot = |e: &ServerEvent| serde_json::from_str::<serde_json::Value>(&e.json()).ok().is_some_and(|v| v["type"] == "snapshot");
        if let Some(at) = events.iter().position(is_snapshot) {
            if let Ok(mut frame) = serde_json::from_str::<serde_json::Value>(&events[at].json()) {
                if hooks.patch_snapshot(&mut frame) {
                    if let Ok(patched) = ServerEvent::parse(frame) { events[at] = patched; }
                }
            }
            let after: Vec<ServerEvent> = hooks.after_snapshot().iter().filter_map(|t| serde_json::from_str(t).ok().and_then(|v| ServerEvent::parse(v).ok())).collect();
            events.splice(at + 1..at + 1, after);
        }
        events
    }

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
        // A ping every 30 s, as server/app.ts pings its sockets, so proxies and sleeping laptops
        // keep an idle one open (ACH-452).
        let mut ping = tokio::time::interval_at(tokio::time::Instant::now() + PING, PING);
        loop {
            tokio::select! {
                frame = rx.recv() => match frame {
                    Some(text) => if sink.send(Message::text(text)).await.is_err() { break },
                    None => break,
                },
                _ = ping.tick() => if sink.send(Message::Ping(Default::default())).await.is_err() { break },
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

    /// A family's part of this Mac's windows (ACH-389): what the machines family gives the core hub.
    struct Machines(tokio::sync::broadcast::Sender<String>);
    impl crate::events::EventHooks for Machines {
        fn active(&self) -> bool { true }
        fn patch_snapshot(&self, frame: &mut serde_json::Value) -> bool {
            frame["data"]["agents"].as_array_mut().unwrap().push(json!({ "id": "mach_0a1b2c3d--r1" }));
            true
        }
        fn subscribe(&self) -> Option<tokio::sync::broadcast::Receiver<String>> { Some(self.0.subscribe()) }
        fn patch_event(&self, frame: &mut serde_json::Value) -> bool {
            if frame["type"] != "terminals" { return false; }
            frame["terminals"].as_array_mut().unwrap().push(json!({ "id": "mach_0a1b2c3d--t1" }));
            true
        }
        fn after_snapshot(&self) -> Vec<String> { vec![r#"{"type":"browserTabs","tabs":[],"machineId":"mach_0a1b2c3d"}"#.into()] }
    }

    #[tokio::test]
    async fn a_familys_part_reaches_this_macs_windows_and_never_a_devices_feed() {
        let hub = Arc::new(CoreHub::default());
        let (own, _) = tokio::sync::broadcast::channel(8);
        hub.set_hooks(Arc::new(Machines(own.clone())));
        // The first frames: the snapshot merged, the family's frames right after it, then the rest.
        let greeting = hub.greet_local(vec![event("snapshot", json!({ "data": { "agents": [] } })), event("terminals", json!({ "terminals": [] }))]);
        let texts: Vec<String> = greeting.iter().map(ServerEvent::json).collect();
        assert_eq!(texts, [
            r#"{"data":{"agents":[{"id":"mach_0a1b2c3d--r1"}]},"type":"snapshot"}"#.to_string(),
            r#"{"type":"browserTabs","tabs":[],"machineId":"mach_0a1b2c3d"}"#.to_string(),
            r#"{"terminals":[],"type":"terminals"}"#.to_string(),
        ]);
        let (_local, mut local_rx) = hub.join(None);
        let (_device, mut device_rx) = hub.join(Some(Box::new(|e: &ServerEvent| Some(e.value().clone()))));
        hub.broadcast(&event("terminals", json!({ "terminals": [{ "id": "t1" }] })), None, Audience::All);
        assert_eq!(local_rx.try_recv().unwrap(), r#"{"terminals":[{"id":"t1"},{"id":"mach_0a1b2c3d--t1"}],"type":"terminals"}"#, "merged for this Mac");
        assert_eq!(device_rx.try_recv().unwrap(), r#"{"terminals":[{"id":"t1"}],"type":"terminals"}"#, "as it was for a device");
        hub.broadcast(&event("refs", json!({})), None, Audience::All);
        assert_eq!(local_rx.try_recv().unwrap(), r#"{"type":"refs"}"#, "an event the family leaves alone");
        assert_eq!(device_rx.try_recv().unwrap(), r#"{"type":"refs"}"#);
        // The family's own events: this Mac's windows only.
        own.send(r#"{"type":"agent","agent":{"id":"mach_0a1b2c3d--r1","name":"Rae"}}"#.into()).unwrap();
        let frame = tokio::time::timeout(std::time::Duration::from_secs(5), local_rx.recv()).await.unwrap().unwrap();
        assert!(frame.contains("mach_0a1b2c3d--r1"), "{frame}");
        tokio::task::yield_now().await;
        assert!(device_rx.try_recv().is_err(), "never to a device");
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
