//! The Antigravity adapter (ACH-283, R10 part C): a port of server/agents/antigravity.ts's process
//! side. Each turn is one `agy acp` process, ACP (JSON-RPC) over stdio. It starts or resumes the
//! session, sets mode, model and thinking level, prompts, and exits. A stop sends `session/cancel`
//! first (agy runs commands in their own process group, and only a cancel stops them), then TERM,
//! then KILL after 4 s. Each `session/request_permission` goes up as `control`; PodCode's policy
//! answers it (runner-protocol.md, "Policy stays with the manager").

use crate::codex::{signal, turn_key, Stop, SIGTERM};
use crate::describe::{clip, tool_activity, tool_detail, tool_summary, utf16_len, utf16_prefix};
use crate::orcacode::TurnCmd;
use crate::paths::tool_paths;
use crate::protocol::{Out, TurnSpec, TurnUsage};
use regex::Regex;
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::{
    collections::{HashMap, HashSet},
    process::Stdio,
    sync::OnceLock,
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, Command},
    sync::mpsc,
    time::Instant,
};

type Json = Map<String, Value>;

/// Antigravity's part of the turn spec.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Start {
    /// agy's ACP mode for the agent's autonomy (antigravity.ts ANTIGRAVITY_MODES).
    pub mode: String,
    /// `thought_level`, when the agent's effort is one of agy's.
    pub thought_level: Option<String>,
    /// The prompt for a new session (instructions first); the turn spec's `prompt` is a resumed one's.
    pub fresh_prompt: String,
    pub start_ms: Option<u64>,
    pub cancel_ms: Option<u64>,
    pub watchdog_ms: Option<u64>,
}

/// agy's own tools that start work outside PodCode's turns: calling one ends the turn.
const BLOCKED_TOOLS: [&str; 2] = ["schedule", "swarm"];
/// agy's code for a session it does not have.
const SESSION_NOT_FOUND: i64 = -32002;
/// A request agy did not answer in time (never one agy sends).
const TIMED_OUT: i64 = -1;

pub const NOT_INSTALLED: &str = "The Antigravity CLI (agy) was not found on this machine. Install it from https://antigravity.google/docs/cli, then restart PodCode.";
const NOT_SIGNED_IN: &str = "Antigravity is not signed in. Run `agy` in a terminal once and sign in with Google, then send the message again.";
const NO_ANSWER: &str = "agy did not answer (see google-antigravity/antigravity-cli#318); update it with `agy update`.";

fn s<'a>(m: &'a Json, key: &str) -> &'a str {
    m.get(key).and_then(Value::as_str).unwrap_or("")
}

/// antigravity.ts antigravityFriendlyError: a sign-in problem says what to do.
pub fn friendly_error(message: &str) -> String {
    static AUTH: OnceLock<Regex> = OnceLock::new();
    let auth = AUTH.get_or_init(|| Regex::new(r"(?i)auth(entication)? required|unauthori[sz]ed|unauthenticated|\b401\b|not (signed|logged) in|sign ?in|log ?in required|please log ?in").unwrap());
    if auth.is_match(message) { format!("{NOT_SIGNED_IN} ({})", clip(message, 200)) } else { message.to_string() }
}

/// antigravity.ts antigravityUsage: agy's counts, as they are.
pub fn agy_usage(usage: Option<&Value>) -> Option<TurnUsage> {
    let u = usage?.as_object()?;
    let n = |k: &str| u.get(k).and_then(Value::as_f64).filter(|v| v.is_finite() && *v > 0.0).map(|v| v as u64).unwrap_or(0);
    Some(TurnUsage { input_tokens: n("inputTokens"), output_tokens: n("outputTokens"), cache_read_tokens: n("cachedReadTokens"), cache_write_tokens: n("cachedWriteTokens") })
}

pub use crate::describe::normalize_agy_tool as normalize_tool;

/// antigravity.ts toolOutput.
fn tool_output(update: &Json) -> Option<String> {
    let text: Vec<String> = update.get("content").and_then(Value::as_array).into_iter().flatten().filter_map(|c| {
        let inner = c.get("content").and_then(|v| v.get("text")).and_then(Value::as_str).unwrap_or("");
        let t = if inner.is_empty() { c.get("text").and_then(Value::as_str).unwrap_or("") } else { inner };
        (!t.is_empty()).then(|| t.to_string())
    }).collect();
    let text = text.join("\n");
    let raw = if !text.is_empty() { text } else {
        match update.get("rawOutput") {
            Some(Value::String(s)) => s.clone(),
            None | Some(Value::Null) => String::new(),
            Some(other) => serde_json::to_string_pretty(other).unwrap_or_default(),
        }
    };
    if raw.is_empty() { return None; }
    Some(if utf16_len(&raw) > 4000 { format!("{}\n...", utf16_prefix(&raw, 4000)) } else { raw })
}

/// `agy acp`, in its sandbox for a read-only agent (antigravity.ts antigravityArgs).
fn acp_args(autonomy: &str) -> Vec<&'static str> {
    if autonomy == "readonly" { vec!["acp", "--sandbox"] } else { vec!["acp"] }
}

/// The comms server in ACP's mcpServers shape: env as a list of name and value.
fn acp_mcp_servers(spec: &TurnSpec) -> Value {
    Value::Array(spec.mcp_servers.iter().map(|m| json!({
        "name": m.name, "command": m.command, "args": m.args,
        "env": m.env.iter().map(|(k, v)| json!({ "name": k, "value": v.as_str().map(String::from).unwrap_or_else(|| v.to_string()) })).collect::<Vec<_>>(),
    })).collect())
}

#[derive(Debug)]
struct RpcError {
    message: String,
    code: Option<i64>,
}

enum Line {
    Response { id: u64, result: Result<Value, RpcError> },
    Notify { method: String, params: Json },
    Request { id: Value, method: String, params: Json },
}

fn parse(line: &str) -> Option<Line> {
    let m: Json = serde_json::from_str(line).ok()?;
    let method = s(&m, "method").to_string();
    let params = m.get("params").and_then(Value::as_object).cloned().unwrap_or_default();
    if !method.is_empty() {
        return Some(match m.get("id") {
            Some(id) if !id.is_null() => Line::Request { id: id.clone(), method, params },
            _ => Line::Notify { method, params },
        });
    }
    let id = m.get("id")?.as_u64()?;
    if let Some(err) = m.get("error").and_then(Value::as_object) {
        let data = match err.get("data") { Some(Value::String(d)) => d.clone(), None | Some(Value::Null) => String::new(), Some(d) => d.to_string() };
        let message = [s(err, "message").to_string(), data].into_iter().filter(|p| !p.is_empty()).collect::<Vec<_>>().join(": ");
        let message = if message.is_empty() { "agy reported an error.".into() } else { message };
        return Some(Line::Response { id, result: Err(RpcError { message, code: err.get("code").and_then(Value::as_i64) }) });
    }
    Some(Line::Response { id, result: Ok(m.get("result").cloned().unwrap_or_else(|| json!({}))) })
}

/// One `agy acp` turn: the process, its peer state, and the turn's transcript state.
struct Acp<'a> {
    runner: &'a str,
    out: &'a Out,
    cwd: String,
    home: Option<String>,
    child: Child,
    stdin: Option<ChildStdin>,
    lines: mpsc::UnboundedReceiver<Option<String>>,
    commands: mpsc::UnboundedReceiver<TurnCmd>,
    next: u64,
    responses: HashMap<u64, Result<Value, RpcError>>,
    session: Option<String>,
    stopping: bool,
    blocked: String,
    /// agy's permission requests out to the manager: their JSON-RPC ids, and the options offered.
    asks: HashMap<String, (Value, Vec<Json>)>,
    watchdog_ms: u64,
    cancel_ms: u64,
    watchdog: Option<Instant>,
    kill_at: Option<Instant>,
    term_sent: bool,
    exited: bool,
    calls: HashMap<String, (String, Json)>,
    key: String,
    segment: String,
    segment_id: String,
    last_message: String,
    /// The prompt is out: the no-progress clock runs (antigravity.ts armWatchdog).
    prompting: bool,
}

impl Acp<'_> {
    fn hook(&self, t: &str, fields: Value) { self.out.hook(t, self.runner, fields); }

    async fn write(&mut self, message: Value) {
        if let Some(pipe) = self.stdin.as_mut() {
            let _ = pipe.write_all(format!("{message}\n").as_bytes()).await;
            let _ = pipe.flush().await;
        }
    }

    /// A request, pumping everything else until its answer (or its timeout, or the process's end).
    async fn request(&mut self, method: &str, params: Value, timeout_ms: Option<u64>) -> Result<Value, RpcError> {
        self.next += 1;
        let id = self.next;
        self.write(json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params })).await;
        let until = timeout_ms.map(|ms| Instant::now() + Duration::from_millis(ms));
        loop {
            if let Some(result) = self.responses.remove(&id) { return result; }
            if self.exited { return Err(RpcError { message: "agy exited".into(), code: None }); }
            if until.map(|u| Instant::now() >= u).unwrap_or(false) {
                return Err(RpcError { message: format!("agy did not answer {method}."), code: Some(TIMED_OUT) });
            }
            self.pump(until).await;
        }
    }

    /// One step: a line, a command, or a timer.
    async fn pump(&mut self, until: Option<Instant>) {
        let far = Instant::now() + Duration::from_secs(86_400 * 365);
        let wake = [until, self.watchdog, self.kill_at].into_iter().flatten().min().unwrap_or(far);
        tokio::select! {
            line = self.lines.recv() => match line {
                Some(Some(line)) => self.line(&line).await,
                _ => self.exited = true,
            },
            Some(command) = self.commands.recv() => match command {
                TurnCmd::Stop(how) => {
                    if !self.stopping {
                        self.stopping = true;
                        self.cancel(how == Stop::Close).await;
                    }
                }
                TurnCmd::Control { id, response, error } => self.answer(&id, response, error).await,
            },
            _ = tokio::time::sleep_until(wake) => {
                let now = Instant::now();
                if self.kill_at.map(|k| now >= k).unwrap_or(false) { self.kill(); }
                if self.watchdog.map(|w| now >= w).unwrap_or(false) {
                    self.watchdog = None;
                    if self.blocked.is_empty() && !self.stopping {
                        let minutes = (self.watchdog_ms as f64 / 60_000.0).round() as u64;
                        self.blocked = format!("Antigravity made no progress for {} min, so PodCode cancelled the turn. Send a message to try again.", if minutes == 0 { "<1".into() } else { minutes.to_string() });
                        self.cancel(false).await;
                    }
                }
            }
        }
    }

    /// TERM now (or after the cancel grace), KILL 4 s later.
    fn kill(&mut self) {
        if !self.term_sent {
            self.term_sent = true;
            if let Some(pid) = self.child.id() { signal(pid, SIGTERM); }
            self.kill_at = Some(Instant::now() + Duration::from_secs(4));
        } else {
            crate::codex::kill_tree(&mut self.child);
            self.kill_at = None;
        }
    }

    fn arm_watchdog(&mut self) {
        self.watchdog = (self.asks.is_empty() && !self.exited).then(|| Instant::now() + Duration::from_millis(self.watchdog_ms));
    }

    /// antigravity.ts cancel: open permission requests answered cancelled, the prompt cancelled, and
    /// the process ended if it lingers. `close`: the manager retires the runner (TERM, as dispose).
    async fn cancel(&mut self, close: bool) {
        self.watchdog = None;
        for (id, (rpc_id, _)) in std::mem::take(&mut self.asks) {
            self.hook("control.cancel", json!({ "id": id }));
            self.write(json!({ "jsonrpc": "2.0", "id": rpc_id, "result": { "outcome": { "outcome": "cancelled" } } })).await;
        }
        if let Some(session) = self.session.clone() {
            self.write(json!({ "jsonrpc": "2.0", "method": "session/cancel", "params": { "sessionId": session } })).await;
        }
        if self.kill_at.is_none() {
            let grace = if self.session.is_some() && !close { self.cancel_ms } else { 0 };
            self.kill_at = Some(Instant::now() + Duration::from_millis(grace));
        }
    }

    async fn line(&mut self, line: &str) {
        match parse(line) {
            Some(Line::Response { id, result }) => { self.responses.insert(id, result); }
            Some(Line::Notify { method, params }) => self.notify(&method, &params).await,
            Some(Line::Request { id, method, params }) => {
                if method != "session/request_permission" {
                    self.write(json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32601, "message": format!("PodCode does not offer {method}.") } })).await;
                    return;
                }
                if self.stopping {
                    self.write(json!({ "jsonrpc": "2.0", "id": id, "result": { "outcome": { "outcome": "cancelled" } } })).await;
                    return;
                }
                let options: Vec<Json> = params.get("options").and_then(Value::as_array).map(|a| a.iter().filter_map(|o| o.as_object().cloned()).collect()).unwrap_or_default();
                let key = format!("{}-{}", self.key, match &id { Value::String(s) => s.clone(), other => other.to_string() });
                self.asks.insert(key.clone(), (id, options));
                // The user's time does not count against the no-progress clock.
                self.watchdog = None;
                self.hook("control", json!({ "id": key, "request": params }));
            }
            None => {}
        }
    }

    /// The manager's decision: `{ "kind": "allow_once" | "allow_always" | "reject_once" }`.
    async fn answer(&mut self, key: &str, response: Option<Value>, error: Option<String>) {
        let Some((rpc_id, options)) = self.asks.remove(key) else { return };
        let kind = response.as_ref().and_then(|r| r.get("kind")).and_then(Value::as_str).filter(|_| error.is_none()).unwrap_or("reject_once").to_string();
        let option_of = |k: &str| options.iter().find(|o| s(o, "kind") == k).map(|o| s(o, "optionId").to_string()).filter(|id| !id.is_empty());
        let option = option_of(&kind)
            .or_else(|| (kind == "allow_always").then(|| option_of("allow_once")).flatten())
            .or_else(|| (kind == "reject_once").then(|| option_of("reject_always")).flatten());
        let outcome = match option { Some(id) => json!({ "outcome": "selected", "optionId": id }), None => json!({ "outcome": "cancelled" }) };
        self.write(json!({ "jsonrpc": "2.0", "id": rpc_id, "result": { "outcome": outcome } })).await;
        if !self.stopping && self.blocked.is_empty() && self.prompting && self.asks.is_empty() { self.arm_watchdog(); }
    }

    fn flush(&mut self) {
        if !self.segment.trim().is_empty() { self.last_message = std::mem::take(&mut self.segment); }
        self.segment.clear();
        self.segment_id.clear();
    }

    fn tool_entry(&self, id: &str, tool: &(String, Json), status: &str, output: Option<String>) {
        let mut t = json!({ "name": tool.0, "summary": tool_summary(&tool.0, &tool.1, Some(&self.cwd)), "detail": tool_detail(&tool.0, &tool.1, Some(&self.cwd)) });
        if let Some(output) = output { t["output"] = json!(output); }
        t["status"] = json!(status);
        self.hook("entry", json!({ "entry": { "id": format!("{}-{id}", self.key), "kind": "tool", "text": "", "tool": t } }));
    }

    async fn notify(&mut self, method: &str, params: &Json) {
        if method != "session/update" { return; }
        if self.watchdog.is_some() { self.arm_watchdog(); }
        let update = params.get("update").and_then(Value::as_object).cloned().unwrap_or_default();
        match s(&update, "sessionUpdate") {
            "agent_message_chunk" => {
                let text = update.get("content").and_then(|c| c.get("text")).and_then(Value::as_str).unwrap_or("");
                if text.is_empty() { return; }
                if self.segment_id.is_empty() { self.segment_id = format!("{}-{}", self.key, turn_key()); }
                self.segment.push_str(text);
                self.hook("entry", json!({ "entry": { "id": self.segment_id, "kind": "agent", "text": self.segment } }));
                self.hook("activity", json!({ "text": "Writing" }));
            }
            "agent_thought_chunk" => self.hook("activity", json!({ "text": "Thinking" })),
            "tool_call" | "tool_call_update" => {
                let id = if s(&update, "toolCallId").is_empty() { format!("{}{}", turn_key(), turn_key()) } else { s(&update, "toolCallId").to_string() };
                let raw = s(&update, "name").to_string();
                let tool = match self.calls.get(&id) {
                    Some(known) => known.clone(),
                    None => {
                        let input = update.get("rawInput").or_else(|| update.get("args")).and_then(Value::as_object).cloned().unwrap_or_default();
                        let tool = normalize_tool(&raw, &input);
                        self.flush();
                        self.calls.insert(id.clone(), tool.clone());
                        if BLOCKED_TOOLS.contains(&raw.as_str()) { self.block(&raw).await; }
                        self.hook("activity", json!({ "text": clip(&tool_activity(&tool.0, &tool.1), 44) }));
                        let mut paths = tool_paths(&tool.0, &tool.1, &self.cwd, self.home.as_deref());
                        for l in update.get("locations").and_then(Value::as_array).into_iter().flatten() {
                            // An absolute location, by the platform's rules (ACH-602): on Windows `C:\\...` is one, and
                            // it is resolved as the tool's own paths are, so the same file is listed once.
                            if let Some(p) = l.get("path").and_then(Value::as_str).filter(|p| engine_host::nodepath::is_absolute(p)) {
                                paths.push(if cfg!(windows) { engine_host::nodepath::resolve(&self.cwd, p) } else { p.to_string() });
                            }
                        }
                        let mut seen = HashSet::new();
                        paths.retain(|p| seen.insert(p.clone()));
                        if !paths.is_empty() { self.hook("touched", json!({ "paths": paths })); }
                        tool
                    }
                };
                let status = s(&update, "status");
                let (row, output) = match status {
                    "completed" => ("ok", tool_output(&update)),
                    "failed" => ("error", tool_output(&update)),
                    _ => ("running", None),
                };
                self.tool_entry(&id, &tool, row, output);
            }
            "usage_update" => {
                let used = update.get("used").and_then(Value::as_f64).filter(|v| *v > 0.0);
                let size = update.get("size").and_then(Value::as_f64).filter(|v| *v > 0.0);
                let mut reading = Json::new();
                if let Some(u) = used { reading.insert("used".into(), json!(u as u64)); }
                if let Some(w) = size { reading.insert("window".into(), json!(w as u64)); }
                if !reading.is_empty() { self.hook("context", Value::Object(reading)); }
            }
            _ => {}
        }
    }

    /// agy started one of its own background tools: end the turn and say why.
    async fn block(&mut self, tool: &str) {
        if !self.blocked.is_empty() { return; }
        self.blocked = format!("Antigravity called its own {tool} tool, which runs work outside PodCode's turns, so PodCode ended the turn. Ask for the work directly; PodCode schedules and staffs it.");
        self.cancel(false).await;
    }
}

/// Runs one agy turn to its end and reports `turnEnd`.
pub async fn run_turn(runner: String, spec: TurnSpec, out: Out, commands: mpsc::UnboundedReceiver<TurnCmd>) {
    let end = |result: Value| out.hook("turnEnd", &runner, json!({ "result": result }));
    if spec.bin.is_empty() { return end(json!({ "ok": false, "summary": "", "error": NOT_INSTALLED })); }
    let start = spec.antigravity.clone().unwrap_or_default();
    let args = acp_args(&spec.autonomy);
    let mut command = Command::new(&spec.bin);
    command.args(&args).current_dir(&spec.cwd).env_clear().envs(&spec.env).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(err) => return end(json!({ "ok": false, "summary": "", "error": friendly_error(&err.to_string()) })),
    };
    out.hook("processStarted", &runner, json!({ "pid": child.id().unwrap_or(0), "longLived": false }));
    let stdin = child.stdin.take();
    let (tx, lines) = mpsc::unbounded_channel();
    let stdout = child.stdout.take().expect("stdout piped");
    tokio::spawn(async move {
        let mut reader = BufReader::new(stdout).lines();
        while let Ok(Some(line)) = reader.next_line().await { if tx.send(Some(line)).is_err() { return; } }
        let _ = tx.send(None);
    });
    let mut stderr = child.stderr.take().expect("stderr piped");
    let mut stderr_all = tokio::spawn(async move {
        let mut all = Vec::new();
        let _ = stderr.read_to_end(&mut all).await;
        String::from_utf8_lossy(&all).into_owned()
    });
    out.hook("activity", &runner, json!({ "text": "Thinking" }));
    let mut acp = Acp {
        runner: &runner, out: &out, cwd: spec.cwd.clone(), home: spec.env.get("HOME").cloned().or_else(|| std::env::var("HOME").ok()),
        child, stdin, lines, commands, next: 0, responses: HashMap::new(), session: None, stopping: false, blocked: String::new(),
        asks: HashMap::new(), watchdog_ms: start.watchdog_ms.unwrap_or(600_000), cancel_ms: start.cancel_ms.unwrap_or(10_000),
        watchdog: None, kill_at: None, term_sent: false, exited: false, calls: HashMap::new(), key: turn_key(),
        segment: String::new(), segment_id: String::new(), last_message: String::new(), prompting: false,
    };
    let start_ms = start.start_ms.unwrap_or(60_000);
    let result = match turn(&mut acp, &spec, &start, start_ms).await {
        Ok(result) => result,
        Err(err) => {
            let message = if err.code == Some(TIMED_OUT) { NO_ANSWER.to_string() } else if acp.exited { exit_reason(&mut acp, &mut stderr_all).await } else { err.message };
            if acp.stopping && acp.blocked.is_empty() { json!({ "ok": false, "stopped": true, "summary": "" }) }
            else { json!({ "ok": false, "summary": acp.last_message, "error": if acp.blocked.is_empty() { friendly_error(&message) } else { acp.blocked.clone() } }) }
        }
    };
    acp.watchdog = None;
    acp.flush();
    let mut result = result;
    if !acp.blocked.is_empty() && result.get("error").is_none() {
        result["ok"] = json!(false);
        result["stopped"] = json!(false);
        result["error"] = json!(acp.blocked.clone());
    }
    end(result);
    // The process ends with the turn; a cancel already sent stops whatever agy still runs.
    drop(acp.stdin.take());
    if !acp.exited && acp.kill_at.is_none() { acp.kill_at = Some(Instant::now()); }
    while !acp.exited { acp.pump(None).await; }
    let _ = acp.child.wait().await;
}

/// Why the process went (antigravity.ts failAll): its stderr's last relevant lines, else its exit.
async fn exit_reason(acp: &mut Acp<'_>, stderr: &mut tokio::task::JoinHandle<String>) -> String {
    let status = tokio::time::timeout(Duration::from_secs(2), acp.child.wait()).await.ok().and_then(|s| s.ok());
    let text = tokio::time::timeout(Duration::from_secs(2), stderr).await.ok().and_then(|r| r.ok()).unwrap_or_default();
    let tail_start = text.len().saturating_sub(3000);
    let tail = &text[text.char_indices().map(|(i, _)| i).find(|&i| i >= tail_start).unwrap_or(text.len())..];
    let skip = Regex::new(r"(?i)^\s*(warning|info|debug)").unwrap();
    let relevant: Vec<&str> = tail.split('\n').filter(|l| !l.trim().is_empty() && !skip.is_match(l)).collect();
    let relevant = clip(&relevant[relevant.len().saturating_sub(4)..].join("\n"), 600);
    if !relevant.is_empty() { return relevant; }
    match status.and_then(|s| s.code()) {
        Some(code) => format!("agy exited with code {code}"),
        None => "agy exited with signal SIGTERM".into(),
    }
}

/// antigravity.ts turn: start or resume the session, set its options, prompt.
async fn turn(acp: &mut Acp<'_>, spec: &TurnSpec, start: &Start, start_ms: u64) -> Result<Value, RpcError> {
    acp.request("initialize", json!({ "protocolVersion": 1, "clientCapabilities": { "fs": { "readTextFile": false, "writeTextFile": false }, "terminal": false } }), Some(start_ms)).await?;
    let mut place = json!({ "cwd": spec.cwd, "mcpServers": acp_mcp_servers(spec) });
    if !spec.directories.is_empty() { place["additionalDirectories"] = json!(spec.directories); }
    let mut fresh = spec.session_id.as_deref().map(str::is_empty).unwrap_or(true);
    let mut note = false;
    if let Some(session) = spec.session_id.as_deref().filter(|s| !s.is_empty()) {
        let mut params = json!({ "sessionId": session });
        params.as_object_mut().unwrap().extend(place.as_object().unwrap().clone());
        match acp.request("session/resume", params, Some(start_ms)).await {
            Ok(_) => acp.session = Some(session.to_string()),
            // Only "no such session" starts over; anything else (not signed in, a hang) fails the turn.
            Err(err) if !acp.stopping && err.code == Some(SESSION_NOT_FOUND) => { fresh = true; note = true; }
            Err(err) => return Err(err),
        }
    }
    if fresh {
        let made = acp.request("session/new", place, Some(start_ms)).await?;
        let id = made.get("sessionId").and_then(Value::as_str).unwrap_or("").to_string();
        if id.is_empty() { return Err(RpcError { message: "agy started no session.".into(), code: None }); }
        acp.session = Some(id.clone());
        acp.hook("session", json!({ "id": id }));
        if note { acp.hook("entry", json!({ "entry": { "id": format!("{}-resume", acp.key), "kind": "system", "text": "Antigravity no longer has the last session, so this turn starts a new one." } })); }
    }
    if acp.stopping { return Err(RpcError { message: "stopped".into(), code: None }); }
    let session = acp.session.clone().unwrap_or_default();
    // Every session sets its mode before the first prompt, and a refusal fails the turn.
    acp.request("session/set_config_option", json!({ "sessionId": session, "configId": "mode", "value": start.mode }), Some(start_ms)).await?;
    if !spec.model.is_empty() { acp.request("session/set_config_option", json!({ "sessionId": session, "configId": "model", "value": spec.model }), Some(start_ms)).await?; }
    if let Some(level) = &start.thought_level { acp.request("session/set_config_option", json!({ "sessionId": session, "configId": "thought_level", "value": level }), Some(start_ms)).await?; }
    if acp.stopping { return Err(RpcError { message: "stopped".into(), code: None }); }
    let body = if fresh { &start.fresh_prompt } else { &spec.prompt };
    let mut prompt = vec![json!({ "type": "text", "text": body })];
    for image in &spec.images {
        if let Ok(bytes) = std::fs::read(&image.path) { prompt.push(json!({ "type": "image", "mimeType": image.media_type, "data": crate::claude::base64(&bytes) })); }
    }
    acp.prompting = true;
    acp.arm_watchdog();
    let result = acp.request("session/prompt", json!({ "sessionId": session, "prompt": prompt }), None).await;
    acp.prompting = false;
    acp.watchdog = None;
    let result = result?;
    let usage = agy_usage(result.get("usage"));
    let stop = result.get("stopReason").and_then(Value::as_str).unwrap_or("").to_string();
    acp.flush();
    let mut r = if !acp.blocked.is_empty() {
        json!({ "ok": false, "summary": acp.last_message, "error": acp.blocked })
    } else if acp.stopping || stop == "cancelled" {
        json!({ "ok": false, "stopped": true, "summary": "" })
    } else if stop == "end_turn" {
        json!({ "ok": true, "summary": acp.last_message })
    } else {
        let why = match stop.as_str() {
            "max_tokens" => "Antigravity hit its output limit before finishing. Send a message to let it continue.".to_string(),
            "max_turn_requests" => "Antigravity stopped after its most model requests in one turn. Send a message to let it continue.".to_string(),
            "refusal" => "Antigravity refused this request.".to_string(),
            other => format!("Antigravity ended the turn ({}).", if other.is_empty() { "no reason given" } else { other }),
        };
        json!({ "ok": false, "summary": acp.last_message, "error": why })
    };
    if let Some(usage) = usage {
        r["usage"] = usage.to_json();
        r["tokens"] = json!(usage.total());
    }
    Ok(r)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tools_usage_errors() {
        let input = |v: Value| v.as_object().unwrap().clone();
        assert_eq!(normalize_tool("mcp_podcode_list_agents", &input(json!({}))).0, "mcp__podcode__list_agents");
        assert_eq!(normalize_tool("run_command", &input(json!({ "CommandLine": "ls" }))), ("Bash".to_string(), input(json!({ "command": "ls" }))));
        assert_eq!(normalize_tool("invoke_subagent", &input(json!({}))).1["description"], "subagent");
        assert_eq!(agy_usage(Some(&json!({ "inputTokens": 5, "cachedReadTokens": 7 }))), Some(TurnUsage { input_tokens: 5, cache_read_tokens: 7, ..Default::default() }));
        assert!(friendly_error("Authentication required").starts_with("Antigravity is not signed in."));
        assert_eq!(friendly_error("boom"), "boom");
    }

    /// ACH-560: antigravity.test.ts "agy's pieces", with its original inputs and expected values.
    #[test]
    fn ach560_pieces_match_the_typescript_adapter() {
        let input = |v: Value| v.as_object().unwrap().clone();
        let tool = |name: &str, v: Value| {
            let (name, input) = normalize_tool(name, &input(v));
            (name, Value::Object(input))
        };
        assert_eq!(tool("read_file", json!({ "Path": "/a.ts", "StartLine": 1 })), ("Read".into(), json!({ "file_path": "/a.ts" })));
        assert_eq!(tool("run_command", json!({ "CommandLine": "npm test" })), ("Bash".into(), json!({ "command": "npm test" })));
        assert_eq!(tool("edit_file", json!({ "Path": "/a.ts", "Target": "x", "Replacement": "y" })), ("Edit".into(), json!({ "file_path": "/a.ts", "old_string": "x", "new_string": "y" })));
        assert_eq!(tool("write_file", json!({ "Path": "/a.ts", "Content": "z" })), ("Write".into(), json!({ "file_path": "/a.ts", "content": "z" })));
        assert_eq!(tool("search_web", json!({ "query": "q" })), ("WebSearch".into(), json!({ "query": "q" })));
        assert_eq!(tool("invoke_subagent", json!({ "Prompt": "p", "TypeName": "researcher" })), ("Agent".into(), json!({ "description": "researcher", "prompt": "p" })));
        assert_eq!(tool("mcp_podcode_list_agents", json!({})).0, "mcp__podcode__list_agents");
        assert_eq!(tool("manage_task", json!({})).0, "manage_task");
        // The cancelled turn's recorded usage: 2230 + 243 + 13243 = 15716, agy's own total.
        let usage = agy_usage(Some(&json!({ "inputTokens": 2230, "outputTokens": 243, "cachedReadTokens": 13243, "cachedWriteTokens": 0, "thoughtTokens": 138, "totalTokens": 15716 }))).unwrap();
        assert_eq!(usage, TurnUsage { input_tokens: 2230, output_tokens: 243, cache_read_tokens: 13243, cache_write_tokens: 0 });
        assert_eq!(usage.input_tokens + usage.output_tokens + usage.cache_read_tokens, 15716);
        assert_eq!(agy_usage(Some(&json!("nope"))), None);
        assert_eq!(friendly_error("model overloaded"), "model overloaded");
        assert!(friendly_error("401 Unauthorized").starts_with(NOT_SIGNED_IN));
        assert_eq!(acp_args("ask"), ["acp"]);
        assert_eq!(acp_args("readonly"), ["acp", "--sandbox"]);
        let spec = |v: Value| serde_json::from_value::<TurnSpec>(v).unwrap();
        assert_eq!(acp_mcp_servers(&spec(json!({}))), json!([]));
        let servers = acp_mcp_servers(&spec(json!({ "mcpServers": [{ "name": "podcode", "command": "podcode-mcp", "args": [], "env": { "PODCODE_TOKEN": "tok-9", "PODCODE_READONLY": true, "PODCODE_SUPER": 1 } }] })));
        let env = servers[0]["env"].as_array().unwrap();
        assert!(!env.is_empty());
        assert!(env.iter().all(|e| e["name"].is_string() && e["value"].is_string()), "{env:?}");
    }

    #[test]
    fn rpc_lines() {
        assert!(matches!(parse(r#"{"jsonrpc":"2.0","id":3,"result":{"a":1}}"#), Some(Line::Response { id: 3, result: Ok(_) })));
        match parse(r#"{"jsonrpc":"2.0","id":4,"error":{"code":-32002,"message":"nope","data":"x"}}"#) {
            Some(Line::Response { result: Err(e), .. }) => { assert_eq!(e.code, Some(-32002)); assert_eq!(e.message, "nope: x"); }
            _ => panic!("an error response"),
        }
        assert!(matches!(parse(r#"{"jsonrpc":"2.0","id":"r1","method":"session/request_permission","params":{}}"#), Some(Line::Request { .. })));
        assert!(matches!(parse(r#"{"jsonrpc":"2.0","method":"session/update","params":{}}"#), Some(Line::Notify { .. })));
    }
}
