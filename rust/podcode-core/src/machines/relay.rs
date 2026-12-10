//! A page's socket to a machine's terminal or agent browser tab (machines.ts `attachTerminal`,
//! `attachBrowser`, `holdUntilOpen`, `relayFrames`): relayed frame for frame to the machine's own
//! /ws/terminal/:id or /ws/browser/:tabId. Frames are forwarded one at a time with an await on each
//! send, so a slow page or a slow LAN holds the other side back instead of growing memory.
//!
//! What the page sends before the machine's side opens waits, up to a cap; more closes the page's
//! socket with 1009. The machine going away or being removed closes the page's socket with 4404.

use super::client::{ws_connect, WsRefusal};
use super::core::{slice_units, Conn, Machines};
use super::protocol::encode_uri_component;
use crate::remote_routes::host_for;
use crate::remote_view::{friendly_machine_name, split_remote_id};
use futures_util::{SinkExt, StreamExt};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio_tungstenite::tungstenite::protocol::{frame::coding::CloseCode, CloseFrame};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::WebSocketStream;

/// Keystrokes held before a terminal opens (machines.ts RELAY_HIGH_WATER).
pub const TERMINAL_HOLD: usize = 1024 * 1024;
/// A browser view's input held before its stream opens (shared/remoteBrowser.ts STREAM.maxPayload).
pub const BROWSER_HOLD: usize = 64 * 1024;

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Terminal,
    Browser,
}

fn close(code: u16, reason: &str) -> Message {
    Message::Close(Some(CloseFrame { code: CloseCode::from(code), reason: slice_units(reason, 100).into() }))
}

async fn close_page<S: AsyncRead + AsyncWrite + Unpin>(page: &mut futures_util::stream::SplitSink<WebSocketStream<S>, Message>, code: u16, reason: &str) {
    let _ = page.send(close(code, reason)).await;
    let _ = page.close().await;
}

/// The close code passed on to the page when the machine's side closes with `code`.
fn passed(kind: Kind, code: u16) -> u16 {
    let ok = code == 1000 || (3000..=4999).contains(&code) || (kind == Kind::Browser && code == 1001);
    if ok { code } else { 1011 }
}

/// The page's close code for a refused upgrade of the machine's side.
fn refused(kind: Kind, status: u16) -> (u16, &'static str) {
    match (kind, status) {
        (Kind::Terminal, _) => (4404, "That terminal is not reachable."),
        (Kind::Browser, 403) => (4403, "That tab does not show on other machines."),
        (Kind::Browser, 429) => (4429, "Too many views of that machine\u{2019}s tabs are open."),
        (Kind::Browser, 503) => (4503, "That machine\u{2019}s browser is not running."),
        (Kind::Browser, _) => (4404, "That tab is not reachable."),
    }
}

/// Relay a page's terminal socket to the machine's terminal, byte for byte.
pub async fn attach_terminal<S>(machines: Arc<Machines>, id: String, page: WebSocketStream<S>)
where
    S: AsyncRead + AsyncWrite + Unpin + Send,
{
    attach(machines, &id, page, Kind::Terminal).await
}

/// Relay a page's view of a machine's agent tab (ACH-96), where the machine's hello lists `browser`.
pub async fn attach_browser<S>(machines: Arc<Machines>, id: String, page: WebSocketStream<S>)
where
    S: AsyncRead + AsyncWrite + Unpin + Send,
{
    attach(machines, &id, page, Kind::Browser).await
}

async fn attach<S>(machines: Arc<Machines>, id: &str, page: WebSocketStream<S>, kind: Kind)
where
    S: AsyncRead + AsyncWrite + Unpin + Send,
{
    let (mut page_out, mut page_in) = page.split();
    let unreachable = if kind == Kind::Terminal { "That terminal is not reachable." } else { "That machine is not reachable." };
    let split = split_remote_id(id);
    let conn: Option<Conn> = split.as_ref().and_then(|(m, _)| machines.get(m)).filter(|c| c.state() == "connected");
    let (Some((_, inner)), Some(conn)) = (split, conn) else {
        return close_page(&mut page_out, 4404, unreachable).await;
    };
    if kind == Kind::Browser && !conn.has_capability("browser") {
        let message = format!("{} runs an older PodCode that cannot show its browser here.", friendly_machine_name(&conn.name()));
        return close_page(&mut page_out, 4409, &message).await;
    }
    let Some(token) = machines.token(&conn).await else {
        return close_page(&mut page_out, 4404, unreachable).await;
    };
    let Ok(target) = machines.target(Some(&conn.id), &conn.host, conn.port).await else {
        return close_page(&mut page_out, 4404, unreachable).await;
    };
    let (path, max, hold) = match kind {
        Kind::Terminal => (format!("/ws/terminal/{}", encode_uri_component(&inner)), 4 * 1024 * 1024, TERMINAL_HOLD),
        // Frames: one JPEG of at most 1600x1200 each.
        Kind::Browser => (format!("/ws/browser/{}", encode_uri_component(&inner)), 8 * 1024 * 1024, BROWSER_HOLD),
    };
    let host = host_for(&conn.host, conn.port);
    let timeout = Duration::from_millis(machines.timings.connect_timeout_ms);
    let (relay, mut gone) = machines.add_relay(&conn);
    let opening = ws_connect(&target, &host, &path, &token, timeout, max);
    tokio::pin!(opening);

    // What the page sends before the machine's side opens waits, in order, up to `hold` bytes.
    let mut pending: Vec<Message> = vec![];
    let mut held = 0usize;
    let opened = loop {
        tokio::select! {
            result = &mut opening => break result,
            message = page_in.next() => match message {
                Some(Ok(m @ (Message::Text(_) | Message::Binary(_)))) => {
                    held += m.len();
                    if held > hold {
                        close_page(&mut page_out, 1009, "Too much input before the terminal opened.").await;
                        return machines.drop_relay(&conn, relay);
                    }
                    pending.push(m);
                }
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => return machines.drop_relay(&conn, relay),
                Some(Ok(_)) => {}
            },
            Some((code, reason)) = gone.recv() => {
                close_page(&mut page_out, code, &reason).await;
                return machines.drop_relay(&conn, relay);
            }
        }
    };
    let upstream = match opened {
        Ok(upstream) => upstream,
        Err(WsRefusal::Status(status)) => {
            if status == 401 {
                machines.revoke(&conn).await;
            }
            let (code, reason) = refused(kind, status);
            close_page(&mut page_out, code, reason).await;
            return machines.drop_relay(&conn, relay);
        }
        Err(WsRefusal::Failed(_)) => {
            let reason = if kind == Kind::Terminal { "The machine closed the terminal." } else { "That machine closed the tab\u{2019}s stream." };
            close_page(&mut page_out, 1011, reason).await;
            return machines.drop_relay(&conn, relay);
        }
    };
    let (mut up_out, mut up_in) = upstream.split();
    for message in pending {
        if up_out.send(message).await.is_err() {
            break;
        }
    }
    loop {
        tokio::select! {
            message = page_in.next() => match message {
                Some(Ok(m @ (Message::Text(_) | Message::Binary(_)))) => {
                    if up_out.send(m).await.is_err() {
                        // Its side's own error or close comes next from up_in.
                        continue;
                    }
                }
                Some(Ok(Message::Close(frame))) => {
                    // The page left: a browser stream is closed politely, a terminal at once.
                    if kind == Kind::Browser {
                        let code = frame.map(|f| u16::from(f.code)).unwrap_or(1005);
                        let _ = up_out.send(close(if code == 1000 { 1000 } else { 1001 }, "")).await;
                    }
                    break;
                }
                Some(Err(_)) | None => break,
                Some(Ok(_)) => {}
            },
            message = up_in.next() => match message {
                Some(Ok(m @ (Message::Text(_) | Message::Binary(_)))) => {
                    if page_out.send(m).await.is_err() {
                        break;
                    }
                }
                Some(Ok(Message::Close(frame))) => {
                    let (code, reason) = frame.map(|f| (u16::from(f.code), f.reason.to_string())).unwrap_or((1005, String::new()));
                    close_page(&mut page_out, passed(kind, code), &reason).await;
                    break;
                }
                Some(Err(_)) => {
                    let reason = if kind == Kind::Terminal { "The machine closed the terminal." } else { "That machine closed the tab\u{2019}s stream." };
                    close_page(&mut page_out, 1011, reason).await;
                    break;
                }
                // Gone without a close frame (1006).
                None => {
                    close_page(&mut page_out, 1011, "").await;
                    break;
                }
                Some(Ok(_)) => {}
            },
            Some((code, reason)) = gone.recv() => {
                close_page(&mut page_out, code, &reason).await;
                break;
            }
        }
    }
    machines.drop_relay(&conn, relay);
}
