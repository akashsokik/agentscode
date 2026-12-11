//! ACH-331: library-only desktop stdio transport. See docs/rust-migration/desktop-channel.md.
//! Nothing here opens stdin/stdout or starts a server. The R13 binding owns the Connection.
use serde::{Deserialize, Serialize};
use serde_json::{json, value::RawValue, Value};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    io::{AsyncBufRead, AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader},
    sync::{mpsc, oneshot, watch},
    task::JoinHandle,
    time::timeout,
};

pub const USER_TOKEN_MESSAGE: &str = "podcode:user-token";
pub const USER_TOKEN_QUERY: &str = "podcode:user-token?";
pub const LAN_MESSAGE: &str = "podcode:lan";
pub const SECRET_MESSAGE: &str = "podcode:secret";
pub const RENDERER_ERROR_MESSAGE: &str = "podcode:renderer-error";
pub const SEAL_TIMEOUT: Duration = Duration::from_millis(3000);
pub const LAN_TIMEOUT: Duration = Duration::from_millis(8000);
pub const MAX_FRAME_BYTES: usize = 64 * 1024;
pub const MAX_PENDING: usize = 128;
const INBOX_SIZE: usize = 32;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Error {
    Closed,
    Io,
    InvalidFrame,
    FrameTooLarge,
    Timeout,
    Busy,
    Refused,
}
impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "desktop channel: {self:?}")
    }
}
impl std::error::Error for Error {}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Request,
    Reply,
    Event,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Frame {
    pub v: u8,
    pub kind: Kind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    /// Original parentPort payload, with its correlation id moved to the envelope.
    pub payload: Box<RawValue>,
}
// Keys, sealed and unsealed tokens and relay secrets must never appear in diagnostics.
impl std::fmt::Debug for Frame {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Frame")
            .field("kind", &self.kind)
            .finish_non_exhaustive()
    }
}
fn channel(payload: &Value) -> Result<&str, Error> {
    if payload.get("id").is_some() {
        return Err(Error::InvalidFrame);
    }
    match payload.get("type").and_then(Value::as_str) {
        Some(
            t @ (USER_TOKEN_MESSAGE
            | USER_TOKEN_QUERY
            | LAN_MESSAGE
            | SECRET_MESSAGE
            | RENDERER_ERROR_MESSAGE),
        ) => Ok(t),
        _ => Err(Error::InvalidFrame),
    }
}
impl PartialEq for Frame {
    fn eq(&self, other: &Self) -> bool {
        self.v == other.v
            && self.kind == other.kind
            && self.id == other.id
            && self.payload.get() == other.payload.get()
    }
}
fn raw_channel(payload: &RawValue) -> Result<String, Error> {
    // Decode only the header. JS strings may contain escaped lone surrogates in renderer errors;
    // retain their raw JSON rather than killing the transport or silently changing their bytes.
    let fields: HashMap<String, Box<RawValue>> =
        serde_json::from_str(payload.get()).map_err(|_| Error::InvalidFrame)?;
    if fields.contains_key("id") {
        return Err(Error::InvalidFrame);
    }
    let kind: String = serde_json::from_str(fields.get("type").ok_or(Error::InvalidFrame)?.get())
        .map_err(|_| Error::InvalidFrame)?;
    channel(&json!({"type": kind}))?;
    Ok(kind)
}
impl Frame {
    pub fn payload_value(&self) -> Result<Value, Error> {
        serde_json::from_str(self.payload.get()).map_err(|_| Error::InvalidFrame)
    }
    pub fn new(kind: Kind, id: Option<String>, payload: Value) -> Self {
        Self {
            v: 1,
            kind,
            id,
            payload: serde_json::value::to_raw_value(&payload).expect("JSON Value serializes"),
        }
    }
    fn validate(&self) -> Result<(), Error> {
        raw_channel(&self.payload)?;
        let id_ok = match (&self.kind, &self.id) {
            (Kind::Event, None) => true,
            (Kind::Request | Kind::Reply, Some(id)) => !id.is_empty() && id.len() <= 128,
            _ => false,
        };
        if self.v != 1 || !id_ok {
            return Err(Error::InvalidFrame);
        }
        Ok(())
    }
}

/// One UTF-8 JSON object plus LF; embedded newlines remain JSON escapes.
pub fn encode(frame: &Frame) -> Result<Vec<u8>, Error> {
    frame.validate()?;
    let mut bytes = serde_json::to_vec(frame).map_err(|_| Error::InvalidFrame)?;
    if bytes.len() > MAX_FRAME_BYTES {
        return Err(Error::FrameTooLarge);
    }
    bytes.push(b'\n');
    Ok(bytes)
}
/// Bounded even if a peer never sends LF. EOF with a partial frame is a protocol failure.
pub async fn read_frame<R: AsyncBufRead + Unpin>(reader: &mut R) -> Result<Option<Frame>, Error> {
    let mut bytes = Vec::new();
    loop {
        let chunk = reader.fill_buf().await.map_err(|_| Error::Io)?;
        if chunk.is_empty() {
            return if bytes.is_empty() {
                Ok(None)
            } else {
                Err(Error::InvalidFrame)
            };
        }
        let newline = chunk.iter().position(|b| *b == b'\n');
        let take = newline.unwrap_or(chunk.len());
        if bytes.len() + take > MAX_FRAME_BYTES {
            return Err(Error::FrameTooLarge);
        }
        bytes.extend_from_slice(&chunk[..take]);
        reader.consume(take + usize::from(newline.is_some()));
        if newline.is_some() {
            let frame: Frame = serde_json::from_slice(&bytes).map_err(|_| Error::InvalidFrame)?;
            frame.validate()?;
            return Ok(Some(frame));
        }
    }
}

type Answer = oneshot::Sender<Result<Value, Error>>;
struct Pending {
    channel: String,
    answer: Answer,
}
#[derive(Default)]
struct State {
    next: u64,
    pending: HashMap<String, Pending>,
    closed: Option<Error>,
}
struct Inner {
    state: Mutex<State>,
    writer: tokio::sync::Mutex<Box<dyn AsyncWrite + Unpin + Send>>,
    closed: watch::Sender<Option<Error>>,
}
impl Inner {
    fn close(&self, reason: Error) {
        let mut state = self.state.lock().unwrap();
        if state.closed.is_some() {
            return;
        }
        state.closed = Some(reason);
        for (_, pending) in state.pending.drain() {
            let _ = pending.answer.send(Err(reason));
        }
        self.closed.send_replace(Some(reason));
    }
    fn check(&self) -> Result<(), Error> {
        self.state.lock().unwrap().closed.map_or(Ok(()), Err)
    }
}
/// Clones share one writer, pending map and monotonically increasing ids for this connection.
#[derive(Clone)]
pub struct Client {
    inner: Arc<Inner>,
}
/// Keep this alive for the whole child lifetime. Drop cancels the reader and every pending request.
/// The owner must turn `Client::closed()` into core shutdown; the library never exits the process.
pub struct Connection {
    inner: Arc<Inner>,
    reader: JoinHandle<()>,
}
impl Drop for Connection {
    fn drop(&mut self) {
        self.inner.close(Error::Closed);
        self.reader.abort();
    }
}
struct PendingGuard {
    inner: Arc<Inner>,
    id: String,
}
impl Drop for PendingGuard {
    fn drop(&mut self) {
        self.inner.state.lock().unwrap().pending.remove(&self.id);
    }
}
// Cancelling a partially written frame poisons the byte stream. Close it instead of writing a
// subsequent frame onto the incomplete one. Cancellation while waiting for the writer is harmless.
struct Writing {
    inner: Arc<Inner>,
    finished: bool,
}
impl Drop for Writing {
    fn drop(&mut self) {
        if !self.finished {
            self.inner.close(Error::Closed);
        }
    }
}
impl Client {
    pub fn connect<R, W>(reader: R, writer: W) -> (Self, mpsc::Receiver<Frame>, Connection)
    where
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
    {
        let (closed, _) = watch::channel(None);
        let inner = Arc::new(Inner {
            state: Mutex::new(State::default()),
            writer: tokio::sync::Mutex::new(Box::new(writer)),
            closed,
        });
        let (inbox, incoming) = mpsc::channel(INBOX_SIZE);
        let read_inner = inner.clone();
        let reader = tokio::spawn(async move {
            let mut reader = BufReader::new(reader);
            let mut closed = read_inner.closed.subscribe();
            loop {
                if closed.borrow().is_some() {
                    break;
                }
                let frame = tokio::select! {
                    _ = closed.changed() => break,
                    frame = read_frame(&mut reader) => match frame {
                        Ok(Some(frame)) => frame,
                        Ok(None) => { read_inner.close(Error::Closed); break; },
                        Err(error) => { read_inner.close(error); break; },
                    },
                };
                if frame.kind == Kind::Reply {
                    let id = frame.id.as_ref().unwrap(); // codec validated
                    let mut state = read_inner.state.lock().unwrap();
                    if state.pending.get(id).is_some_and(|p| {
                        Some(p.channel.as_str()) == raw_channel(&frame.payload).ok().as_deref()
                    }) {
                        let pending = state.pending.remove(id).unwrap();
                        let _ = pending.answer.send(frame.payload_value());
                    } // Unknown, late, duplicate and wrong-channel replies do not settle another call.
                } else if inbox.try_send(frame).is_err() {
                    read_inner.close(Error::Busy);
                    break;
                }
            }
        });
        (
            Self {
                inner: inner.clone(),
            },
            incoming,
            Connection { inner, reader },
        )
    }
    pub async fn closed(&self) -> Error {
        let mut closed = self.inner.closed.subscribe();
        loop {
            if let Some(reason) = *closed.borrow() {
                return reason;
            }
            if closed.changed().await.is_err() {
                return Error::Closed;
            }
        }
    }
    async fn write(&self, frame: &Frame) -> Result<(), Error> {
        let bytes = encode(frame)?;
        self.inner.check()?;
        let mut closed = self.inner.closed.subscribe();
        let mut writer = tokio::select! {
            _ = closed.changed() => return Err(Error::Closed),
            writer = self.inner.writer.lock() => writer,
        };
        self.inner.check()?;
        let mut writing = Writing {
            inner: self.inner.clone(),
            finished: false,
        };
        let result = tokio::select! {
            _ = closed.changed() => Err(Error::Closed),
            result = async { writer.write_all(&bytes).await?; writer.flush().await } => result.map_err(|_| Error::Io),
        };
        writing.finished = result.is_ok();
        if let Err(error) = result {
            self.inner.close(error);
        }
        result
    }
    /// One deadline covers acquiring the writer, writing/flushing and receiving the matching reply.
    /// Dropping this future removes its pending entry too. No automatic retries of secret operations.
    pub async fn request(&self, payload: Value, deadline: Duration) -> Result<Value, Error> {
        self.ask(payload, Some(deadline)).await
    }
    /// A request with its deadline, or with none: then main's answer, or the channel's end.
    async fn ask(&self, payload: Value, deadline: Option<Duration>) -> Result<Value, Error> {
        let expected = match channel(&payload)? {
            USER_TOKEN_QUERY => USER_TOKEN_MESSAGE,
            other => other,
        }
        .to_owned();
        let (answer, received) = oneshot::channel();
        let id = {
            let mut state = self.inner.state.lock().unwrap();
            if let Some(error) = state.closed {
                return Err(error);
            }
            if state.pending.len() >= MAX_PENDING {
                return Err(Error::Busy);
            }
            state.next = state.next.checked_add(1).ok_or(Error::Busy)?;
            let id = format!("core-{}", state.next);
            state.pending.insert(
                id.clone(),
                Pending {
                    channel: expected,
                    answer,
                },
            );
            id
        };
        let _pending = PendingGuard {
            inner: self.inner.clone(),
            id: id.clone(),
        };
        let frame = Frame::new(Kind::Request, Some(id), payload);
        let answered = async {
            self.write(&frame).await?;
            received.await.map_err(|_| Error::Closed)?
        };
        match deadline {
            Some(deadline) => timeout(deadline, answered).await.map_err(|_| Error::Timeout)?,
            None => answered.await,
        }
    }
    pub async fn notify(&self, payload: Value, deadline: Duration) -> Result<(), Error> {
        timeout(
            deadline,
            self.write(&Frame::new(Kind::Event, None, payload)),
        )
        .await
        .map_err(|_| Error::Timeout)?
    }
    /// Answer a request delivered by the incoming stream, keeping the peer's id.
    pub async fn reply(&self, id: String, payload: Value, deadline: Duration) -> Result<(), Error> {
        timeout(
            deadline,
            self.write(&Frame::new(Kind::Reply, Some(id), payload)),
        )
        .await
        .map_err(|_| Error::Timeout)?
    }
    /// Future R13 startup must await this successfully before binding/answering the HTTP listener.
    pub async fn publish_user_key(&self, token: &str) -> Result<(), Error> {
        if !hex64(token) {
            return Err(Error::InvalidFrame);
        }
        self.publish(json!({"type": USER_TOKEN_MESSAGE, "token": token})).await
    }
    /// The user's key with the relay's own key (ACH-421): main passes the relay key to the server it
    /// starts, over that server's stdin, and never adds it to its windows' requests, so only that
    /// server can ask main, through the core's relay, to seal or open secrets.
    ///
    /// Main's acknowledgement carries its browser bridge token (ACH-476), which is returned: only a
    /// key's shape, and neither of these two keys (every window sends the user's). A main from before
    /// sends none, and a malformed one counts as none.
    ///
    /// It waits for main's answer as long as the channel is open (ACH-490), as the TypeScript server
    /// waits for main's first stdin line (server/desktopChannel.ts readDesktopLines): no key and no
    /// token, no core, and nothing binds meanwhile; main's end ([`Error::Closed`]) ends the wait.
    /// Main bounds the start itself (electron/coreSidecar.ts startCoreSidecar's timeout).
    pub async fn publish_keys(&self, token: &str, relay_key: &str) -> Result<Option<String>, Error> {
        if !hex64(token) || !hex64(relay_key) || token == relay_key {
            return Err(Error::InvalidFrame);
        }
        let reply = self.ask(json!({"type": USER_TOKEN_MESSAGE, "token": token, "relayKey": relay_key}), None).await?;
        if reply.get("ok") != Some(&Value::Bool(true)) {
            return Err(Error::Refused);
        }
        Ok(reply.get("bridgeToken").and_then(Value::as_str).filter(|b| hex64(b) && *b != token && *b != relay_key).map(String::from))
    }
    async fn publish(&self, payload: Value) -> Result<(), Error> {
        // As publish_keys (ACH-490): main's answer, or the channel's end.
        let reply = self.ask(payload, None).await?;
        if reply.get("ok") == Some(&Value::Bool(true)) {
            Ok(())
        } else {
            Err(Error::Refused)
        }
    }
}

/// 64 lowercase hex digits: a key's shape.
fn hex64(key: &str) -> bool {
    key.len() == 64 && key.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

// ACH-328 owns the sealing contract; re-export it for existing channel consumers.
pub use crate::remote_store::{SealFuture, SealKind, Sealer};
#[derive(Clone)]
pub struct ChannelSealer {
    client: Client,
    timeout: Duration,
}
impl ChannelSealer {
    pub fn new(client: Client) -> Self {
        Self {
            client,
            timeout: SEAL_TIMEOUT,
        }
    }
    async fn ask(&self, op: &str, data: &str) -> Option<String> {
        // Main's safeStorage handler refuses inputs above 4096 JS UTF-16 code units.
        if data.encode_utf16().count() > 4096 {
            return None;
        }
        let reply = self
            .client
            .request(
                json!({"type": SECRET_MESSAGE, "op": op, "data": data}),
                self.timeout,
            )
            .await
            .ok()?;
        if reply.get("ok") != Some(&Value::Bool(true)) {
            return None;
        }
        reply
            .get("data")?
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
    }
}
impl Sealer for ChannelSealer {
    fn kind(&self) -> SealKind {
        SealKind::SafeStorage
    }
    fn seal<'a>(&'a self, text: &'a str) -> SealFuture<'a> {
        Box::pin(self.ask("seal", text))
    }
    fn open<'a>(&'a self, sealed: &'a str) -> SealFuture<'a> {
        Box::pin(self.ask("open", sealed))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{duplex, split, DuplexStream, ReadHalf, WriteHalf};
    type Peer = (BufReader<ReadHalf<DuplexStream>>, WriteHalf<DuplexStream>);
    fn pair(capacity: usize) -> (Client, mpsc::Receiver<Frame>, Connection, Peer) {
        let (core, peer) = duplex(capacity);
        let (read, write) = split(core);
        let (client, incoming, connection) = Client::connect(read, write);
        let (read, write) = split(peer);
        (client, incoming, connection, (BufReader::new(read), write))
    }
    async fn receive(peer: &mut Peer) -> Frame {
        timeout(Duration::from_secs(1), read_frame(&mut peer.0))
            .await
            .unwrap()
            .unwrap()
            .unwrap()
    }
    async fn answer(peer: &mut Peer, request: &Frame, payload: Value) {
        peer.1
            .write_all(&encode(&Frame::new(Kind::Reply, request.id.clone(), payload)).unwrap())
            .await
            .unwrap();
    }
    fn secret() -> Value {
        json!({"type": SECRET_MESSAGE, "op": "seal", "data": "private"})
    }
    fn oracle() -> Value {
        serde_json::from_str(include_str!("../testdata/desktop-channel/cases.json")).unwrap()
    }

    #[tokio::test]
    async fn ts_oracle_sealer_and_constants() {
        let fixtures = oracle();
        let constants = &fixtures["constants"];
        assert_eq!(constants["USER_TOKEN_MESSAGE"], USER_TOKEN_MESSAGE);
        assert_eq!(constants["SECRET_MESSAGE"], SECRET_MESSAGE);
        assert_eq!(constants["LAN_MESSAGE"], LAN_MESSAGE);
        assert_eq!(constants["RENDERER_ERROR_MESSAGE"], RENDERER_ERROR_MESSAGE);
        assert_eq!(
            constants["SEAL_TIMEOUT_MS"],
            SEAL_TIMEOUT.as_millis() as u64
        );
        assert_eq!(constants["LAN_TIMEOUT_MS"], LAN_TIMEOUT.as_millis() as u64);
        for case in fixtures["secrets"].as_array().unwrap() {
            let (client, _inbox, _connection, mut peer) = pair(4096);
            let sealer = ChannelSealer {
                client,
                timeout: if case["reply"].is_null() {
                    Duration::from_millis(30)
                } else {
                    Duration::from_secs(1)
                },
            };
            assert_eq!(sealer.kind(), SealKind::SafeStorage);
            assert_eq!(sealer.kind().as_str(), "safeStorage");
            let case = case.clone();
            let expected = case["result"].as_str().map(str::to_owned);
            let request = case["request"].clone();
            // Exercise the same trait object MachineStore accepts, not a parallel local seam.
            let sealer: Box<dyn crate::remote_store::Sealer> = Box::new(sealer);
            let call = tokio::spawn(async move {
                let data = request["data"].as_str().unwrap();
                match request["op"].as_str().unwrap() {
                    "seal" => sealer.seal(data).await,
                    "open" => sealer.open(data).await,
                    op => panic!("unexpected oracle operation {op}"),
                }
            });
            let request = receive(&mut peer).await;
            assert_eq!(request.payload_value().unwrap(), case["request"]);
            if !case["reply"].is_null() {
                answer(&mut peer, &request, case["reply"].clone()).await;
            }
            assert_eq!(call.await.unwrap(), expected, "{}", case["name"]);
        }
    }

    #[tokio::test]
    async fn ts_lan_payloads_and_renderer_events_round_trip() {
        let fixtures = oracle();
        let (client, mut inbox, _connection, mut peer) = pair(4096);
        for case in fixtures["relays"].as_array().unwrap() {
            let request = case["request"].clone();
            let c = client.clone();
            let call = tokio::spawn(async move { c.request(request, LAN_TIMEOUT).await });
            let frame = receive(&mut peer).await;
            assert_eq!(frame.payload_value().unwrap(), case["request"]);
            answer(&mut peer, &frame, case["reply"].clone()).await;
            assert_eq!(call.await.unwrap().unwrap(), case["reply"]);
        }
        for payload in fixtures["events"].as_array().unwrap() {
            let frame = Frame::new(Kind::Event, None, payload.clone());
            if payload["type"] == LAN_MESSAGE {
                client.notify(payload.clone(), LAN_TIMEOUT).await.unwrap();
                assert_eq!(receive(&mut peer).await, frame);
            } else {
                peer.1.write_all(&encode(&frame).unwrap()).await.unwrap();
                assert_eq!(inbox.recv().await.unwrap(), frame);
            }
        }
    }

    #[tokio::test]
    async fn raw_payload_keeps_ts_surrogates_without_poisoning_the_channel() {
        let fixtures = oracle();
        let (client, mut inbox, _connection, mut peer) = pair(4096);
        for wire in fixtures["rawFrames"].as_array().unwrap() {
            let wire = wire.as_str().unwrap();
            peer.1.write_all(wire.as_bytes()).await.unwrap();
            let frame = timeout(Duration::from_secs(1), inbox.recv())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(encode(&frame).unwrap(), wire.as_bytes());
            assert_eq!(frame.payload_value().unwrap_err(), Error::InvalidFrame);
            assert!(client.inner.check().is_ok());
        }
    }

    #[tokio::test]
    async fn codec_handles_fragments_multiple_lines_and_escaped_newlines() {
        let frame = Frame::new(
            Kind::Event,
            None,
            json!({"type": RENDERER_ERROR_MESSAGE, "error": {"message": "é\nquote\""}}),
        );
        let bytes = encode(&frame).unwrap();
        assert_eq!(bytes.iter().filter(|b| **b == b'\n').count(), 1);
        let (mut writer, reader) = duplex(1);
        let copy = bytes.clone();
        let task = tokio::spawn(async move {
            for byte in copy.iter().chain(copy.iter()) {
                writer.write_all(&[*byte]).await.unwrap();
            }
        });
        let mut reader = BufReader::with_capacity(1, reader);
        assert_eq!(read_frame(&mut reader).await.unwrap(), Some(frame.clone()));
        assert_eq!(read_frame(&mut reader).await.unwrap(), Some(frame));
        assert_eq!(read_frame(&mut reader).await.unwrap(), None);
        task.await.unwrap();
    }

    #[tokio::test]
    async fn codec_rejects_bad_version_shape_utf8_truncation_and_oversize() {
        for bytes in [
            b"\n".as_slice(),
            b"{oops}\n",
            b"\xff\n",
            b"{}",
            b"{}\n",
            b"{\"v\":2,\"kind\":\"event\",\"payload\":{\"type\":\"podcode:lan\"}}\n",
            b"{\"v\":1,\"kind\":\"request\",\"payload\":{\"type\":\"podcode:lan\"}}\n",
            b"{\"v\":1,\"kind\":\"event\",\"payload\":{\"type\":\"unknown\"}}\n",
        ] {
            assert_eq!(
                read_frame(&mut BufReader::new(bytes)).await.unwrap_err(),
                Error::InvalidFrame
            );
        }
        let oversized = vec![b' '; MAX_FRAME_BYTES + 1];
        assert_eq!(
            read_frame(&mut BufReader::new(oversized.as_slice()))
                .await
                .unwrap_err(),
            Error::FrameTooLarge
        );
        let mut frame = Frame::new(Kind::Event, None, secret());
        frame.payload = serde_json::value::to_raw_value(
            &json!({"type":SECRET_MESSAGE,"data":"x".repeat(MAX_FRAME_BYTES)}),
        )
        .unwrap();
        assert_eq!(encode(&frame).unwrap_err(), Error::FrameTooLarge);
        frame.payload =
            serde_json::value::to_raw_value(&json!({"type":SECRET_MESSAGE,"id":"ambiguous"}))
                .unwrap();
        assert_eq!(encode(&frame).unwrap_err(), Error::InvalidFrame);
    }

    #[tokio::test]
    async fn correlates_out_of_order_and_ignores_wrong_channel_unknown_duplicate_replies() {
        let (client, _inbox, _connection, mut peer) = pair(4096);
        let c = client.clone();
        let first = tokio::spawn(async move { c.request(secret(), Duration::from_secs(1)).await });
        let a = receive(&mut peer).await;
        let c = client.clone();
        let second = tokio::spawn(async move { c.request(secret(), Duration::from_secs(1)).await });
        let b = receive(&mut peer).await;
        assert_ne!(a.id, b.id);
        answer(&mut peer, &a, json!({"type": LAN_MESSAGE, "ok":true})).await;
        answer(
            &mut peer,
            &Frame::new(Kind::Request, Some("unknown".into()), secret()),
            json!({"type": SECRET_MESSAGE, "data":"wrong"}),
        )
        .await;
        answer(
            &mut peer,
            &b,
            json!({"type": SECRET_MESSAGE, "data":"second"}),
        )
        .await;
        assert_eq!(second.await.unwrap().unwrap()["data"], "second");
        answer(
            &mut peer,
            &b,
            json!({"type": SECRET_MESSAGE, "data":"duplicate"}),
        )
        .await;
        answer(
            &mut peer,
            &a,
            json!({"type": SECRET_MESSAGE, "data":"first"}),
        )
        .await;
        assert_eq!(first.await.unwrap().unwrap()["data"], "first");
        assert!(client.inner.state.lock().unwrap().pending.is_empty());
    }

    #[tokio::test]
    async fn timeouts_cancellation_and_late_replies_do_not_leak_pending_calls() {
        let (client, _inbox, _connection, mut peer) = pair(4096);
        let c = client.clone();
        let call =
            tokio::spawn(async move { c.request(secret(), Duration::from_millis(10)).await });
        let late = receive(&mut peer).await;
        assert_eq!(call.await.unwrap().unwrap_err(), Error::Timeout);
        assert!(client.inner.state.lock().unwrap().pending.is_empty());
        answer(&mut peer, &late, json!({"type": SECRET_MESSAGE, "ok":true})).await;
        let c = client.clone();
        let cancelled = tokio::spawn(async move { c.request(secret(), LAN_TIMEOUT).await });
        let _request = receive(&mut peer).await;
        cancelled.abort();
        let _ = cancelled.await;
        assert!(client.inner.state.lock().unwrap().pending.is_empty());
        assert!(client.inner.check().is_ok());
    }

    #[tokio::test]
    async fn eof_protocol_failure_and_owner_drop_fail_pending_requests() {
        for how in [0, 1, 2] {
            let (client, _inbox, connection, mut peer) = pair(4096);
            let c = client.clone();
            let call = tokio::spawn(async move { c.request(secret(), LAN_TIMEOUT).await });
            let _request = receive(&mut peer).await;
            if how == 0 {
                drop(peer);
            } else if how == 1 {
                peer.1.write_all(b"broken\n").await.unwrap();
            } else {
                drop(connection);
            }
            assert!(timeout(Duration::from_secs(1), call)
                .await
                .unwrap()
                .unwrap()
                .is_err());
            assert!(client.request(secret(), LAN_TIMEOUT).await.is_err());
            assert!(client.inner.state.lock().unwrap().pending.is_empty());
        }
    }

    #[tokio::test]
    async fn write_timeout_closes_partial_frame_and_releases_pending() {
        let (client, _inbox, _connection, _peer) = pair(1);
        assert_eq!(
            client
                .request(secret(), Duration::from_millis(10))
                .await
                .unwrap_err(),
            Error::Timeout
        );
        assert_eq!(client.closed().await, Error::Closed);
        assert!(client.inner.state.lock().unwrap().pending.is_empty());
    }

    #[tokio::test]
    async fn publish_key_waits_for_ack_and_key_queries_are_delivered() {
        let (client, mut incoming, _connection, mut peer) = pair(4096);
        assert_eq!(
            client.publish_user_key("short").await.unwrap_err(),
            Error::InvalidFrame
        );
        let c = client.clone();
        let task = tokio::spawn(async move { c.publish_user_key(&"a".repeat(64)).await });
        let key = receive(&mut peer).await;
        assert_eq!(key.payload_value().unwrap()["token"], "a".repeat(64));
        assert!(
            !task.is_finished(),
            "not ready until main installed the key"
        );
        answer(
            &mut peer,
            &key,
            json!({"type": USER_TOKEN_MESSAGE, "ok":true}),
        )
        .await;
        task.await.unwrap().unwrap();
        let query = Frame::new(
            Kind::Request,
            Some("main-1".into()),
            json!({"type": USER_TOKEN_QUERY}),
        );
        peer.1.write_all(&encode(&query).unwrap()).await.unwrap();
        assert_eq!(incoming.recv().await.unwrap(), query);
        client
            .reply(
                "main-1".into(),
                json!({"type": USER_TOKEN_MESSAGE,"token":"a".repeat(64)}),
                SEAL_TIMEOUT,
            )
            .await
            .unwrap();
        assert_eq!(receive(&mut peer).await.id.as_deref(), Some("main-1"));
    }

    #[tokio::test]
    async fn publish_keys_sends_the_relay_key_with_the_user_key_and_refuses_a_bad_or_shared_one() {
        let (client, _incoming, _connection, mut peer) = pair(4096);
        let (key, relay) = ("a".repeat(64), "b".repeat(64));
        for (token, relay_key) in [(key.as_str(), "short"), (key.as_str(), key.as_str()), ("short", relay.as_str()), (key.as_str(), &"B".repeat(64)[..])] {
            assert_eq!(client.publish_keys(token, relay_key).await.unwrap_err(), Error::InvalidFrame, "{token} {relay_key}");
        }
        let c = client.clone();
        let (k, r) = (key.clone(), relay.clone());
        let task = tokio::spawn(async move { c.publish_keys(&k, &r).await });
        let sent = receive(&mut peer).await;
        assert_eq!(sent.payload_value().unwrap(), json!({"type": USER_TOKEN_MESSAGE, "token": key, "relayKey": relay}));
        assert!(!task.is_finished(), "not ready until main took them");
        answer(&mut peer, &sent, json!({"type": USER_TOKEN_MESSAGE, "ok": true})).await;
        assert_eq!(task.await.unwrap().unwrap(), None, "a main from before ACH-476 hands no bridge token");
    }

    /// ACH-490: a main slow to answer is waited for past any seal deadline, as TypeScript waits for
    /// main's first stdin line; a main that goes away ends the wait with Closed, and nothing was taken.
    #[tokio::test]
    async fn publish_keys_waits_for_main_however_long_and_ends_with_the_channel() {
        let (key, relay, bridge) = ("a".repeat(64), "b".repeat(64), "c".repeat(64));
        // A slow main, and one that goes away without answering, side by side past the seal deadline.
        let (slow, _incoming, _connection, mut slow_main) = pair(4096);
        let (k, r) = (key.clone(), relay.clone());
        let waiting = tokio::spawn(async move { slow.publish_keys(&k, &r).await });
        let (gone, _incoming2, _connection2, gone_main) = pair(4096);
        let (k, r) = (key.clone(), relay.clone());
        let leaving = tokio::spawn(async move { gone.publish_keys(&k, &r).await });
        let sent = receive(&mut slow_main).await;
        tokio::time::sleep(SEAL_TIMEOUT + Duration::from_millis(500)).await;
        assert!(!waiting.is_finished(), "still waiting for main, past the seal deadline");
        assert!(!leaving.is_finished());
        answer(&mut slow_main, &sent, json!({"type": USER_TOKEN_MESSAGE, "ok": true, "bridgeToken": bridge})).await;
        assert_eq!(waiting.await.unwrap().unwrap(), Some(bridge), "a late answer still counts");
        drop(gone_main);
        assert_eq!(leaving.await.unwrap().unwrap_err(), Error::Closed, "main gone: no key, no core");
    }

    /// ACH-476: main's acknowledgement carries its browser bridge token; only a key's shape that is
    /// neither the user's key nor the relay key counts.
    #[tokio::test]
    async fn publish_keys_returns_main_s_bridge_token_from_its_acknowledgement() {
        let (key, relay, bridge) = ("a".repeat(64), "b".repeat(64), "c".repeat(64));
        for (given, kept) in [(json!(bridge), Some(bridge.clone())), (json!(key), None), (json!(relay), None), (json!("C".repeat(64)), None), (json!("c".repeat(63)), None), (json!(7), None), (Value::Null, None)] {
            let (client, _incoming, _connection, mut peer) = pair(4096);
            let (k, r) = (key.clone(), relay.clone());
            let task = tokio::spawn(async move { client.publish_keys(&k, &r).await });
            let sent = receive(&mut peer).await;
            answer(&mut peer, &sent, json!({"type": USER_TOKEN_MESSAGE, "ok": true, "bridgeToken": given})).await;
            assert_eq!(task.await.unwrap().unwrap(), kept, "{given}");
        }
    }

    #[tokio::test]
    async fn sealer_refuses_oversized_utf16_input_and_debug_does_not_expose_payloads() {
        let (client, _inbox, _connection, _peer) = pair(4096);
        let sealer = ChannelSealer::new(client);
        assert_eq!(sealer.seal(&"\u{1f600}".repeat(2049)).await, None);
        assert_eq!(
            format!(
                "{:?}",
                Frame::new(Kind::Request, Some("secret-id".into()), secret())
            ),
            "Frame { kind: Request, .. }"
        );
    }

    #[tokio::test]
    async fn request_limit_and_inbox_overflow_are_bounded() {
        let (client, _inbox, _connection, mut peer) = pair(65536);
        let mut calls = Vec::new();
        for _ in 0..MAX_PENDING {
            let c = client.clone();
            calls.push(tokio::spawn(async move {
                c.request(secret(), LAN_TIMEOUT).await
            }));
            receive(&mut peer).await;
        }
        assert_eq!(
            client.request(secret(), LAN_TIMEOUT).await.unwrap_err(),
            Error::Busy
        );
        for call in calls {
            call.abort();
            let _ = call.await;
        }
        for _ in 0..=INBOX_SIZE {
            peer.1
                .write_all(
                    &encode(&Frame::new(
                        Kind::Event,
                        None,
                        json!({"type":RENDERER_ERROR_MESSAGE,"error":null}),
                    ))
                    .unwrap(),
                )
                .await
                .unwrap();
        }
        assert_eq!(
            timeout(Duration::from_secs(1), client.closed())
                .await
                .unwrap(),
            Error::Busy
        );
    }
}
