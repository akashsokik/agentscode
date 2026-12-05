#![allow(dead_code)] // the fields PodCode reads; this spike reads only some of them
//! Claude Code's `--output-format stream-json` events, typed. Only the fields PodCode's runner reads
//! (server/agents/claude.ts) are named; the rest stay in `serde_json::Value` or are ignored, and an
//! event of a type not listed here parses as `Other` rather than failing the stream.

use serde::Deserialize;
use serde_json::Value;

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Event {
    System(System),
    Assistant(Turn),
    User(Turn),
    Result(ResultEvent),
    /// `--include-partial-messages`: raw API stream events (text deltas).
    StreamEvent { event: Value, session_id: Option<String> },
    /// The answer to a control request this process sent (interrupt, set_permission_mode, ...).
    ControlResponse { response: Value },
    /// The CLI asking this process something (can_use_tool, hook_callback, mcp_message).
    ControlRequest { request_id: String, request: Value },
    #[serde(other)]
    Other,
}

#[derive(Debug, Deserialize)]
pub struct System {
    pub subtype: String,
    pub session_id: Option<String>,
    pub model: Option<String>,
    #[serde(default)]
    pub tools: Vec<String>,
    #[serde(default)]
    pub mcp_servers: Vec<McpServerStatus>,
    #[serde(rename = "permissionMode")]
    pub permission_mode: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct McpServerStatus {
    pub name: String,
    pub status: String,
}

#[derive(Debug, Deserialize)]
pub struct Turn {
    pub message: Message,
    pub session_id: Option<String>,
    pub parent_tool_use_id: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct Message {
    pub model: Option<String>,
    #[serde(default, deserialize_with = "content")]
    pub content: Vec<Block>,
    pub usage: Option<Usage>,
}

/// A user message's content may be a plain string; an assistant's is always blocks.
fn content<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Vec<Block>, D::Error> {
    let v = Value::deserialize(d)?;
    Ok(match v {
        Value::String(text) => vec![Block::Text { text }],
        Value::Array(items) => items.into_iter().map(|b| serde_json::from_value(b).unwrap_or(Block::Other)).collect(),
        _ => vec![],
    })
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Block {
    Text { text: String },
    Thinking { thinking: String },
    ToolUse { id: String, name: String, input: Value },
    ToolResult {
        tool_use_id: String,
        #[serde(default)]
        content: Value,
        #[serde(default)]
        is_error: bool,
    },
    #[serde(other)]
    Other,
}

#[derive(Debug, Deserialize, Clone, Default)]
pub struct Usage {
    #[serde(default)]
    pub input_tokens: u64,
    #[serde(default)]
    pub output_tokens: u64,
    #[serde(default)]
    pub cache_creation_input_tokens: u64,
    #[serde(default)]
    pub cache_read_input_tokens: u64,
}

#[derive(Debug, Deserialize)]
pub struct ResultEvent {
    pub subtype: String,
    #[serde(default)]
    pub is_error: bool,
    pub result: Option<String>,
    pub session_id: Option<String>,
    pub total_cost_usd: Option<f64>,
    pub usage: Option<Usage>,
    #[serde(rename = "modelUsage")]
    pub model_usage: Option<Value>,
    pub num_turns: Option<u64>,
    pub duration_ms: Option<u64>,
    pub terminal_reason: Option<String>,
}
