//! The runner protocol's messages (docs/rust-migration/runner-protocol.md): what the manager sends,
//! and the writer every runner reports through. Unknown messages and fields are ignored.

use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use tokio::sync::mpsc;

pub const PROTOCOL: u32 = 1;

#[derive(Debug, Deserialize)]
#[serde(tag = "t")]
#[allow(dead_code)] // approval.result, mail and set are read by the Claude and OrcaCode adapters (R10 parts B, C)
pub enum Inbound {
    #[serde(rename = "hello")]
    Hello { protocol: u32 },
    #[serde(rename = "turn")]
    Turn { runner: String, turn: Box<TurnSpec> },
    #[serde(rename = "interrupt")]
    Interrupt { runner: String },
    #[serde(rename = "approval.result")]
    ApprovalResult { runner: String, id: String, decision: Value },
    #[serde(rename = "mail")]
    Mail { runner: String, text: String },
    #[serde(rename = "set")]
    Set { runner: String },
    #[serde(rename = "close")]
    Close { runner: String },
    #[serde(other)]
    Other,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TurnSpec {
    pub engine: String,
    pub bin: String,
    pub cwd: String,
    /// The engine process's whole environment, built by the manager.
    pub env: BTreeMap<String, String>,
    pub prompt: String,
    pub images: Vec<Image>,
    pub session_id: Option<String>,
    pub autonomy: String,
    pub model: String,
    pub effort: String,
    pub service_tier: String,
    pub writable_roots: Vec<String>,
    pub mcp_servers: Vec<McpServer>,
    pub previous_thread_usage: Option<ThreadUsage>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Image {
    pub path: String,
    pub media_type: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct McpServer {
    pub name: String,
    pub command: String,
    pub args: Vec<String>,
    /// In the order given (serde_json preserve_order).
    pub env: serde_json::Map<String, Value>,
    pub tool_timeout_sec: Option<u64>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TurnUsage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
}

impl TurnUsage {
    pub fn total(&self) -> u64 {
        self.input_tokens + self.cache_read_tokens + self.cache_write_tokens + self.output_tokens
    }
    /// What was spent since `earlier`, or None if any count went down (shared/turnUsage.ts usageSince).
    pub fn since(&self, earlier: &TurnUsage) -> Option<TurnUsage> {
        Some(TurnUsage {
            input_tokens: self.input_tokens.checked_sub(earlier.input_tokens)?,
            output_tokens: self.output_tokens.checked_sub(earlier.output_tokens)?,
            cache_read_tokens: self.cache_read_tokens.checked_sub(earlier.cache_read_tokens)?,
            cache_write_tokens: self.cache_write_tokens.checked_sub(earlier.cache_write_tokens)?,
        })
    }
    pub fn to_json(self) -> Value {
        json!({ "inputTokens": self.input_tokens, "outputTokens": self.output_tokens, "cacheReadTokens": self.cache_read_tokens, "cacheWriteTokens": self.cache_write_tokens })
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct ThreadUsage {
    pub thread: String,
    pub usage: TurnUsage,
}

/// Where a runner's hooks go: one writer for the host's stdout, each message one line.
#[derive(Clone)]
pub struct Out {
    tx: mpsc::UnboundedSender<String>,
}

impl Out {
    pub fn new(tx: mpsc::UnboundedSender<String>) -> Self {
        Out { tx }
    }
    /// Sends `{"t": t, "runner": runner, ...fields}`.
    pub fn hook(&self, t: &str, runner: &str, fields: Value) {
        let mut message = serde_json::Map::new();
        message.insert("t".into(), json!(t));
        message.insert("runner".into(), json!(runner));
        if let Value::Object(more) = fields {
            message.extend(more);
        }
        let _ = self.tx.send(Value::Object(message).to_string());
    }
    pub fn raw(&self, message: Value) {
        let _ = self.tx.send(message.to_string());
    }
    pub fn log(&self, level: &str, text: impl Into<String>) {
        self.raw(json!({ "t": "log", "level": level, "text": text.into() }));
    }
}
