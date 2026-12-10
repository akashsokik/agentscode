//! ACH-375 (R12f): under `"core": "rust"` the core's mail reaches a paired Mac's agents through the
//! machines TypeScript keeps until R13 (server/index.ts), over its run-key bridge
//! (server/corePairedMail.ts): `GET /api/internal/paired-mail` (pairedMail.paired() and which
//! machines take mail) and `POST /api/internal/paired-mail/send` (pairedMail.send, its refusal as
//! manager.ts pairedError gives it). The checks, the conversation and this Mac's copy are the core's
//! (core/paired_mail.rs). The machines family sets this as the core's comms hooks at boot.

use crate::core_runtime::comms::{CommsHooks, HookFuture, Pairing};
use crate::proxy;
use crate::state::jsjson;
use crate::state::mailbox::MailError;
use bytes::Bytes;
use http_body_util::{BodyExt, Full, Limited};
use hyper::{header, Method, Request, StatusCode};
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::Duration;

/// The run key, read when asked (the user's key may come after boot).
pub type Key = Arc<dyn Fn() -> Option<String> + Send + Sync>;

pub struct PairedBridge {
    pub upstream: u16,
    pub key: Key,
}

const STATE: &str = "/api/internal/paired-mail";
const SEND: &str = "/api/internal/paired-mail/send";

impl PairedBridge {
    /// TypeScript's answer: its status and JSON, or None when it could not be asked.
    async fn ask(&self, method: Method, path: &str, body: Option<String>) -> Option<(StatusCode, Value)> {
        let key = (self.key)()?;
        let mut request = Request::builder().method(method).uri(path)
            .header(header::HOST, format!("127.0.0.1:{}", self.upstream))
            .header("x-podcode-user", key);
        if body.is_some() { request = request.header(header::CONTENT_TYPE, "application/json"); }
        let request = request.body(Full::new(Bytes::from(body.unwrap_or_default()))).ok()?;
        tokio::time::timeout(Duration::from_secs(30), async {
            let mut sender = proxy::connect::<Full<Bytes>>(self.upstream).await.ok()?;
            let response = sender.send_request(request).await.ok()?;
            let status = response.status();
            let bytes = Limited::new(response.into_body(), 16 * 1024 * 1024).collect().await.ok()?.to_bytes();
            Some((status, serde_json::from_slice::<Value>(&bytes).unwrap_or(Value::Null)))
        })
        .await
        .ok()
        .flatten()
    }
}

fn list(v: &Value, key: &str) -> Vec<Value> { v.get(key).and_then(Value::as_array).cloned().unwrap_or_default() }

impl CommsHooks for PairedBridge {
    /// Nothing paired when TypeScript cannot say: no paired agent is listed or reached.
    fn pairing(&self) -> HookFuture<'_, Pairing> {
        Box::pin(async {
            match self.ask(Method::GET, STATE, None).await {
                Some((StatusCode::OK, v)) => Pairing {
                    agents: list(&v, "agents"),
                    projects: list(&v, "projects"),
                    can_message: list(&v, "canMessage").into_iter().filter_map(|m| m.as_str().map(str::to_string)).collect(),
                },
                _ => Pairing::default(),
            }
        })
    }

    fn send_paired<'a>(&'a self, machine: &'a str, body: &'a Value) -> HookFuture<'a, Result<Value, MailError>> {
        Box::pin(async move {
            let request = jsjson::to_string(&json!({ "machineId": machine, "body": body }));
            match self.ask(Method::POST, SEND, Some(request)).await {
                Some((status, v)) if status.is_success() => Ok(v),
                Some((status, v)) => Err(MailError {
                    status: status.as_u16(),
                    message: v.get("error").and_then(Value::as_str).unwrap_or("The other machine could not take that.").to_string(),
                }),
                None => Err(MailError { status: 503, message: "The paired machines cannot be reached right now. Try again shortly.".into() }),
            }
        })
    }
}

#[cfg(test)]
#[path = "paired_mail_tests.rs"]
mod tests;
