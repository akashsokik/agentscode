//! The OrcaCode adapter (ACH-283, R10 part C): a port of server/agents/orcacode.ts's process side.
//! Each turn is one headless `orcacode --json` process, `--resume <session>` after the first. The
//! prompt and the MCP config (it holds the comms token) go in a private 0600 folder, never argv, and
//! the folder goes with the turn. In ask and read-only modes OrcaCode asks over stdin; each
//! `approval_request` goes up as `control` and the manager's decision comes back (PodCode's policy
//! stays with the manager, runner-protocol.md).

use crate::codex::{signal, turn_key, Stop, SIGTERM};
use crate::describe::{clip, tool_activity, tool_detail, tool_summary, utf16_len, utf16_prefix};
use crate::paths::tool_paths;
use crate::protocol::{Out, TurnSpec, TurnUsage};
use regex::Regex;
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::{collections::BTreeMap, process::Stdio, sync::OnceLock, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::Command,
    sync::mpsc,
};

type Input = Map<String, Value>;

/// What a running OrcaCode or agy turn takes from the host loop.
pub enum TurnCmd {
    Stop(Stop),
    Control { id: String, response: Option<Value>, error: Option<String> },
}

/// OrcaCode's part of the turn spec.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Start {
    /// Model invocations per turn (orcacode.ts ORCACODE_MAX_STEPS).
    pub max_steps: u32,
    /// Context windows the manager learned from `--list-models`, by `provider::model` and by model.
    pub windows: BTreeMap<String, u64>,
}

pub const MIN_VERSION: &str = "0.10.0";
const NO_ADD_DIR: &str = "This OrcaCode cannot work in more than one project: its file tools only reach the folder it runs in. Give the agent one project, or once an OrcaCode with --add-dir is out, run `orcacode update` and restart PodCode.";
const NOT_INSTALLED: &str = "The OrcaCode CLI was not found on this machine. Install it with `curl -fsSL https://orcapods.ai/orcacode.sh | sh`.";
const MODEL_SEP: &str = "::";

fn mode_flags(autonomy: &str) -> &'static [&'static str] {
    match autonomy {
        "readonly" => &["--read-only", "--approvals", "stdio"],
        "edits" => &["--auto"],
        "full" => &["--yolo"],
        _ => &["--approvals", "stdio"], // ask
    }
}

/// shared/engines.ts splitOrcacodeModel: `provider::model`, or a bare model.
pub fn split_model(value: &str) -> (Option<&str>, &str) {
    match value.find(MODEL_SEP) {
        Some(at) if at > 0 => (Some(&value[..at]), &value[at + MODEL_SEP.len()..]),
        _ => (None, value),
    }
}

/// orcacode.ts orcacodeArgs, in its order.
pub fn orcacode_args(spec: &TurnSpec, max_steps: u32, prompt: &str, mcp: Option<&str>, images: &[String]) -> Vec<String> {
    let mut args: Vec<String> = vec!["--json".into(), "--prompt-file".into(), prompt.into(), "--max-steps".into(), max_steps.to_string()];
    args.extend(mode_flags(&spec.autonomy).iter().map(|s| s.to_string()));
    for dir in &spec.directories { args.extend(["--add-dir".into(), dir.clone()]); }
    if let Some(mcp) = mcp { args.extend(["--mcp-config".into(), mcp.into()]); }
    for image in images { args.extend(["--image".into(), image.clone()]); }
    let (provider, model) = split_model(&spec.model);
    if let Some(provider) = provider { args.extend(["--provider".into(), provider.into()]); }
    if !model.is_empty() { args.extend(["--model".into(), model.into()]); }
    if !spec.effort.is_empty() { args.extend(["--effort".into(), spec.effort.clone()]); }
    if let Some(session) = spec.session_id.as_deref().filter(|s| !s.is_empty()) { args.extend(["--resume".into(), session.into()]); }
    args
}

/// The comms server in --mcp-config's shape: `{ name: { command, args, env } }`.
pub fn mcp_config(spec: &TurnSpec) -> Option<String> {
    let mut servers = Map::new();
    for server in &spec.mcp_servers {
        servers.insert(server.name.clone(), json!({ "command": server.command, "args": server.args, "env": Value::Object(server.env.clone()) }));
    }
    (!servers.is_empty()).then(|| Value::Object(servers).to_string())
}

/// orcacode.ts orcacodeUsage: OrcaCode's camelCase totals; junk counts as 0.
pub fn orcacode_usage(usage: Option<&Value>) -> Option<TurnUsage> {
    let u = usage?.as_object()?;
    let n = |k: &str| u.get(k).and_then(Value::as_f64).filter(|v| v.is_finite() && *v > 0.0).map(|v| v as u64).unwrap_or(0);
    Some(TurnUsage { input_tokens: n("inputTokens"), output_tokens: n("outputTokens"), cache_read_tokens: n("cacheReadTokens"), cache_write_tokens: n("cacheCreateTokens") })
}

/// JavaScript truthiness, for the fields orcacode.ts tests with `if (x)`.
pub fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().map(|f| f != 0.0 && !f.is_nan()).unwrap_or(true),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

fn s<'a>(input: &'a Input, key: &str) -> &'a str {
    input.get(key).and_then(Value::as_str).unwrap_or("")
}

fn obj(input: &mut Input, pairs: &[(&str, Value)]) {
    for (k, v) in pairs { input.insert((*k).into(), v.clone()); }
}

/// orcacode.ts normalizeTool: OrcaCode's tools under Claude Code's names, inputs renamed to match.
pub fn normalize_tool(name: &str, input: &Input) -> (String, Input) {
    let mut out = Input::new();
    let named = |n: &str| n.to_string();
    match name {
        "shell" => { obj(&mut out, &[("command", json!(s(input, "command")))]); (named("Bash"), out) }
        "read_file" => { obj(&mut out, &[("file_path", json!(s(input, "path")))]); (named("Read"), out) }
        "write_file" => { obj(&mut out, &[("file_path", json!(s(input, "path"))), ("content", json!(s(input, "content")))]); (named("Write"), out) }
        "edit_file" | "multi_edit" | "apply_patch" => {
            let edits: Vec<Input> = input.get("edits").and_then(Value::as_array).map(|a| a.iter().map(|e| e.as_object().cloned().unwrap_or_default()).collect()).unwrap_or_default();
            if !edits.is_empty() {
                let path = if !s(input, "path").is_empty() { s(input, "path").to_string() } else { s(&edits[0], "path").to_string() };
                let mapped: Vec<Value> = edits.iter().map(|e| json!({ "old_string": s(e, "old"), "new_string": if !s(e, "new").is_empty() { s(e, "new") } else { s(e, "content") } })).collect();
                obj(&mut out, &[("file_path", json!(path)), ("edits", json!(mapped))]);
                return (named("MultiEdit"), out);
            }
            if name == "apply_patch" {
                let patch = if !s(input, "patch").is_empty() { s(input, "patch") } else { s(input, "input") };
                obj(&mut out, &[("file_path", json!(s(input, "path"))), ("old_string", json!("")), ("new_string", json!(patch))]);
                return (named("Edit"), out);
            }
            obj(&mut out, &[("file_path", json!(s(input, "path"))), ("old_string", json!(s(input, "old"))), ("new_string", json!(s(input, "new")))]);
            (named("Edit"), out)
        }
        "grep" => { obj(&mut out, &[("pattern", json!(s(input, "query")))]); if let Some(p) = input.get("path") { out.insert("path".into(), p.clone()); } (named("Grep"), out) }
        "glob" => { obj(&mut out, &[("pattern", json!(s(input, "pattern")))]); if let Some(p) = input.get("path") { out.insert("path".into(), p.clone()); } (named("Glob"), out) }
        "web_fetch" => { obj(&mut out, &[("url", json!(s(input, "url")))]); (named("WebFetch"), out) }
        "web_search" => { obj(&mut out, &[("query", json!(s(input, "query")))]); (named("WebSearch"), out) }
        "subagent" => {
            let description = [s(input, "description"), s(input, "task"), s(input, "name")].into_iter().find(|v| !v.is_empty()).unwrap_or("");
            let prompt = if !s(input, "prompt").is_empty() { s(input, "prompt") } else { s(input, "task") };
            obj(&mut out, &[("description", json!(description)), ("prompt", json!(prompt))]);
            (named("Agent"), out)
        }
        other => (other.to_string(), input.clone()),
    }
}

/// orcacode.ts outputText: a string as is, anything else as 2-space JSON; 4000 UTF-16 units at most.
pub fn output_text(output: Option<&Value>) -> String {
    let text = match output {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(other) => serde_json::to_string_pretty(other).unwrap_or_default(),
    };
    if utf16_len(&text) > 4000 { format!("{}\n...", utf16_prefix(&text, 4000)) } else { text }
}

/// orcacode.ts friendlyError.
pub fn friendly_error(message: &str) -> String {
    static FLAG: OnceLock<Regex> = OnceLock::new();
    static AUTH: OnceLock<Regex> = OnceLock::new();
    let flag = FLAG.get_or_init(|| Regex::new(r"unknown flag: (--?[\w-]+)").unwrap());
    let auth = AUTH.get_or_init(|| Regex::new(r"(?i)\b401\b|unauthori[sz]ed|api key|not (signed|logged) in|login|refresh token").unwrap());
    if let Some(c) = flag.captures(message) {
        if &c[1] == "--add-dir" { return NO_ADD_DIR.into(); }
        return format!("This OrcaCode does not know {}. PodCode needs OrcaCode {MIN_VERSION} or newer: run `orcacode update`, then restart PodCode.", &c[1]);
    }
    if auth.is_match(message) {
        return format!("OrcaCode could not authenticate with its model provider. Run `orcacode` in a terminal and check /provider or /settings, then send the message again. ({})", clip(message, 200));
    }
    message.to_string()
}

/// A private folder for the turn's files, removed when dropped.
struct TempDir(std::path::PathBuf);

impl TempDir {
    fn new() -> std::io::Result<TempDir> {
        let dir = std::env::temp_dir().join(format!("podcode-orcacode-{}{}", turn_key(), turn_key()));
        std::fs::create_dir(&dir)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700))?;
        }
        Ok(TempDir(dir))
    }
    fn write(&self, name: &str, text: &str) -> std::io::Result<String> {
        let path = self.0.join(name);
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        use std::io::Write;
        options.open(&path)?.write_all(text.as_bytes())?;
        Ok(path.to_string_lossy().into_owned())
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

struct Turn<'a> {
    runner: &'a str,
    out: &'a Out,
    cwd: &'a str,
    home: Option<String>,
    key: String,
    windows: &'a BTreeMap<String, u64>,
    calls: std::collections::HashMap<String, (String, Input)>,
    summary: Option<Value>,
    last_message: String,
    last_error: String,
}

impl Turn<'_> {
    fn hook(&self, t: &str, fields: Value) { self.out.hook(t, self.runner, fields); }

    fn tool_entry(&self, id: &str, tool: &(String, Input), status: &str, output: Option<String>) {
        let mut t = json!({ "name": tool.0, "summary": tool_summary(&tool.0, &tool.1, Some(self.cwd)), "detail": tool_detail(&tool.0, &tool.1, Some(self.cwd)) });
        if let Some(output) = output { t["output"] = json!(output); }
        t["status"] = json!(status);
        self.hook("entry", json!({ "entry": { "id": format!("{}-{id}", self.key), "kind": "tool", "text": "", "tool": t } }));
    }

    /// One event; an approval request comes back to the caller to send up.
    fn line(&mut self, line: &str) -> Option<Value> {
        let event: Value = serde_json::from_str(line).ok()?;
        let e = event.as_object()?;
        let empty = Input::new();
        let input_of = |e: &Input| e.get("input").and_then(Value::as_object).cloned().unwrap_or_default();
        match s(e, "type") {
            "metadata" => {
                let session = s(e, "sessionId");
                if !session.is_empty() { self.hook("session", json!({ "id": session })); }
                // models.ts orcacodeContextWindow: by provider::model, else by model.
                let (model, provider) = (s(e, "model"), s(e, "provider"));
                let window = (!provider.is_empty()).then(|| self.windows.get(&format!("{provider}{MODEL_SEP}{model}"))).flatten().or_else(|| self.windows.get(model));
                if let Some(window) = window { self.hook("context", json!({ "window": window })); }
            }
            "reasoning_delta" => self.hook("activity", json!({ "text": "Thinking" })),
            "assistant" => {
                let text = s(e, "message");
                if !text.trim().is_empty() {
                    self.last_message = text.to_string();
                    self.hook("entry", json!({ "entry": { "id": format!("{}-{}", self.key, turn_key()), "kind": "agent", "text": text } }));
                }
            }
            "tool_call" => {
                let id = if s(e, "tool_call_id").is_empty() { format!("{}{}", turn_key(), turn_key()) } else { s(e, "tool_call_id").to_string() };
                let tool = normalize_tool(s(e, "tool_name"), &input_of(e));
                self.tool_entry(&id, &tool, "running", None);
                self.hook("activity", json!({ "text": clip(&tool_activity(&tool.0, &tool.1), 44) }));
                self.hook("touched", json!({ "paths": tool_paths(&tool.0, &tool.1, self.cwd, self.home.as_deref()) }));
                self.calls.insert(id, tool);
            }
            "tool_result" => {
                let id = s(e, "tool_call_id").to_string();
                let tool = self.calls.get(&id).cloned().unwrap_or_else(|| normalize_tool(s(e, "tool_name"), &empty));
                let error = e.get("is_error").map(truthy).unwrap_or(false);
                let id = if id.is_empty() { format!("{}{}", turn_key(), turn_key()) } else { id };
                self.tool_entry(&id, &tool, if error { "error" } else { "ok" }, Some(output_text(e.get("output"))));
            }
            "usage" => {
                if let Some(u) = orcacode_usage(e.get("usage")) {
                    self.hook("context", json!({ "used": u.input_tokens + u.cache_read_tokens + u.cache_write_tokens }));
                }
            }
            "result" => {
                let text = s(e, "message");
                if !text.trim().is_empty() { self.last_message = text.to_string(); }
            }
            "error" => {
                self.last_error = if s(e, "message").is_empty() { "OrcaCode reported an error.".into() } else { s(e, "message").to_string() };
            }
            "approval_request" => return (!s(e, "id").is_empty()).then(|| event.clone()),
            "summary" => {
                let session = s(e, "sessionId").to_string();
                self.summary = Some(event.clone());
                // A session other than the one it resumed (the manager compares with the agent's).
                if !session.is_empty() { self.hook("session", json!({ "id": session, "ifChanged": true })); }
            }
            _ => {}
        }
        None
    }
}

/// Runs one OrcaCode turn to its end and reports `turnEnd`.
pub async fn run_turn(runner: String, spec: TurnSpec, out: Out, mut commands: mpsc::UnboundedReceiver<TurnCmd>) {
    let end = |result: Value| out.hook("turnEnd", &runner, json!({ "result": result }));
    if spec.bin.is_empty() {
        return end(json!({ "ok": false, "summary": "", "error": NOT_INSTALLED }));
    }
    let start = spec.orcacode.clone().unwrap_or_default();
    let max_steps = if start.max_steps == 0 { 400 } else { start.max_steps };
    // The prompt and the MCP config (it holds the comms token) go in a private folder, not argv.
    let files = match TempDir::new() {
        Ok(dir) => dir,
        Err(err) => return end(json!({ "ok": false, "summary": "", "error": format!("PodCode could not write the turn's files: {err}") })),
    };
    let prompt = files.write("prompt.md", &spec.prompt);
    let mcp = mcp_config(&spec).map(|config| files.write("mcp.json", &config));
    let (prompt, mcp) = match (prompt, mcp.transpose()) {
        (Ok(p), Ok(m)) => (p, m),
        (Err(err), _) | (_, Err(err)) => return end(json!({ "ok": false, "summary": "", "error": format!("PodCode could not write the turn's files: {err}") })),
    };
    let images: Vec<String> = spec.images.iter().map(|i| i.path.clone()).filter(|p| std::path::Path::new(p).exists()).collect();
    let args = orcacode_args(&spec, max_steps, &prompt, mcp.as_deref(), &images);
    let asks = args.iter().any(|a| a == "stdio");
    let mut command = Command::new(&spec.bin);
    command.args(&args).current_dir(&spec.cwd).env_clear().envs(&spec.env)
        .stdin(if asks { Stdio::piped() } else { Stdio::null() }).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(err) => return end(json!({ "ok": false, "summary": "", "error": friendly_error(&err.to_string()) })),
    };
    out.hook("processStarted", &runner, json!({ "pid": child.id().unwrap_or(0), "longLived": false }));
    out.hook("activity", &runner, json!({ "text": "Thinking" }));
    let mut stdin = child.stdin.take();
    let mut lines = BufReader::new(child.stdout.take().expect("stdout piped")).lines();
    let mut stderr = child.stderr.take().expect("stderr piped");
    let stderr_all = tokio::spawn(async move {
        let mut all = Vec::new();
        let _ = stderr.read_to_end(&mut all).await;
        String::from_utf8_lossy(&all).into_owned()
    });
    let home = spec.env.get("HOME").cloned().or_else(|| std::env::var("HOME").ok());
    let mut turn = Turn { runner: &runner, out: &out, cwd: &spec.cwd, home, key: turn_key(), windows: &start.windows, calls: Default::default(), summary: None, last_message: String::new(), last_error: String::new() };
    let mut stopping = false;
    let mut kill_at: Option<tokio::time::Instant> = None;
    let mut asked: std::collections::HashSet<String> = Default::default();
    loop {
        let deadline = kill_at.unwrap_or_else(|| tokio::time::Instant::now() + Duration::from_secs(86_400 * 365));
        tokio::select! {
            line = lines.next_line() => match line {
                Ok(Some(line)) => {
                    if let Some(request) = turn.line(&line) {
                        if stopping { continue; }
                        let id = request["id"].as_str().unwrap_or("").to_string();
                        asked.insert(id.clone());
                        out.hook("control", &runner, json!({ "id": id, "request": request }));
                    }
                }
                _ => break,
            },
            Some(command) = commands.recv() => match command {
                TurnCmd::Stop(how) if !stopping => {
                    stopping = true;
                    // Open approvals are withdrawn (the manager aborts them; orcacode.ts approvals.abort()).
                    for id in asked.drain() { out.hook("control.cancel", &runner, json!({ "id": id })); }
                    if let Some(pid) = child.id() { signal(pid, if how == Stop::Close { SIGTERM } else { 2 }); }
                    kill_at = Some(tokio::time::Instant::now() + Duration::from_secs(4));
                }
                TurnCmd::Stop(_) => {}
                TurnCmd::Control { id, response, error } => {
                    if !asked.remove(&id) { continue; }
                    let decision = response.as_ref().and_then(|r| r.get("decision")).and_then(Value::as_str).filter(|_| error.is_none()).unwrap_or("deny");
                    if let Some(pipe) = stdin.as_mut() {
                        let _ = pipe.write_all(format!("{}\n", json!({ "type": "approval", "id": id, "decision": decision })).as_bytes()).await;
                        let _ = pipe.flush().await;
                    }
                }
            },
            _ = tokio::time::sleep_until(deadline), if kill_at.is_some() => {
                let _ = child.start_kill();
                kill_at = None;
            }
        }
    }
    drop(stdin);
    let status = child.wait().await.ok();
    for id in asked.drain() { out.hook("control.cancel", &runner, json!({ "id": id })); }
    let stderr_text = stderr_all.await.unwrap_or_default();
    let summary_status = turn.summary.as_ref().and_then(|s| s.get("status")).and_then(Value::as_str).unwrap_or("").to_string();
    let result = if stopping || summary_status == "cancelled" {
        json!({ "ok": false, "stopped": true, "summary": "" })
    } else {
        let usage = orcacode_usage(turn.summary.as_ref().and_then(|s| s.get("usage")));
        let cost = turn.summary.as_ref().and_then(|s| s.pointer("/usage/cost")).filter(|c| c.is_number()).cloned();
        let mut r = Map::new();
        let code = status.and_then(|s| s.code());
        if code == Some(0) && summary_status == "success" {
            r.insert("ok".into(), json!(true));
            r.insert("summary".into(), json!(turn.last_message));
        } else {
            let head: String = stderr_text.chars().take(600).collect();
            let tail_start = stderr_text.len().saturating_sub(3000);
            let tail = &stderr_text[stderr_text.char_indices().map(|(i, _)| i).find(|&i| i >= tail_start).unwrap_or(stderr_text.len())..];
            let skip = Regex::new(r"(?i)^\s*(warning|mcp|skills?|plugin)").unwrap();
            let relevant: Vec<&str> = tail.split('\n').filter(|l| !l.trim().is_empty() && !skip.is_match(l)).collect();
            let relevant = clip(&relevant[relevant.len().saturating_sub(4)..].join("\n"), 600);
            let unknown = Regex::new(r"(?:error: )?unknown flag: \S+").unwrap().find(&head).map(|m| m.as_str().to_string());
            let detail = if summary_status == "max_steps" {
                format!("OrcaCode stopped after {max_steps} model steps without finishing. Send a message to let it continue.")
            } else if !turn.last_error.is_empty() { turn.last_error.clone() }
            else if let Some(flag) = unknown { flag }
            else if !relevant.is_empty() { relevant }
            else {
                match code {
                    None => "orcacode exited with a signal".into(),
                    Some(0) => "OrcaCode exited without reporting a result.".into(),
                    Some(c) => format!("orcacode exited with code {c}"),
                }
            };
            r.insert("ok".into(), json!(false));
            r.insert("summary".into(), json!(turn.last_message));
            r.insert("error".into(), json!(friendly_error(&detail)));
        }
        if let Some(usage) = usage {
            r.insert("tokens".into(), json!(usage.total()));
            r.insert("usage".into(), usage.to_json());
        }
        if let Some(cost) = cost { r.insert("costUsd".into(), cost); }
        Value::Object(r)
    };
    drop(files); // the prompt and the token go with the turn
    end(result);
}

/// A listing run (ACH-283, `query` kind "run"; models.ts runWithError and runWithoutStdin): the CLI
/// with the given arguments and stdin closed, so one that would wait on it (a signed-out agy) reads
/// end-of-file at once. `ok` only on exit 0 within the time.
pub async fn run_listing(id: String, spec: crate::protocol::QuerySpec, out: Out) {
    let answer = |fields: Value| {
        let mut message = json!({ "t": "query.result", "id": id });
        if let (Value::Object(m), Value::Object(f)) = (&mut message, fields) { m.extend(f); }
        out.raw(message);
    };
    let mut command = Command::new(&spec.turn.bin);
    command.args(&spec.args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    if !spec.turn.cwd.is_empty() { command.current_dir(&spec.turn.cwd); }
    if !spec.turn.env.is_empty() { command.env_clear().envs(&spec.turn.env); }
    let child = match command.spawn() {
        Ok(child) => child,
        Err(err) => return answer(json!({ "ok": false, "error": err.to_string(), "stdout": "", "stderr": "" })),
    };
    let limit = Duration::from_millis(spec.timeout_ms.unwrap_or(30_000));
    match tokio::time::timeout(limit, child.wait_with_output()).await {
        Ok(Ok(output)) => {
            let cap = |b: &[u8]| String::from_utf8_lossy(&b[..b.len().min(16 * 1024 * 1024)]).into_owned();
            answer(json!({ "ok": output.status.success(), "code": output.status.code(), "stdout": cap(&output.stdout), "stderr": cap(&output.stderr) }))
        }
        Ok(Err(err)) => answer(json!({ "ok": false, "error": err.to_string(), "stdout": "", "stderr": "" })),
        Err(_) => answer(json!({ "ok": false, "error": "timed out", "stdout": "", "stderr": "" })),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn args_as_orcacode_ts_builds_them() {
        let spec = TurnSpec { autonomy: "ask".into(), model: "anthropic::claude-x".into(), effort: "high".into(), session_id: Some("s1".into()), directories: vec!["/p2".into()], ..Default::default() };
        assert_eq!(orcacode_args(&spec, 400, "/t/prompt.md", Some("/t/mcp.json"), &["/a.png".into()]), [
            "--json", "--prompt-file", "/t/prompt.md", "--max-steps", "400", "--approvals", "stdio", "--add-dir", "/p2",
            "--mcp-config", "/t/mcp.json", "--image", "/a.png", "--provider", "anthropic", "--model", "claude-x", "--effort", "high", "--resume", "s1",
        ]);
        let full = TurnSpec { autonomy: "full".into(), ..Default::default() };
        assert_eq!(orcacode_args(&full, 400, "/p", None, &[]), ["--json", "--prompt-file", "/p", "--max-steps", "400", "--yolo"]);
    }

    #[test]
    fn tools_usage_and_errors() {
        let input = |v: Value| v.as_object().unwrap().clone();
        assert_eq!(normalize_tool("shell", &input(json!({ "command": "ls" }))), ("Bash".to_string(), input(json!({ "command": "ls" }))));
        assert_eq!(normalize_tool("multi_edit", &input(json!({ "path": "a.ts", "edits": [{ "old": "x", "new": "y" }] }))).0, "MultiEdit");
        assert_eq!(normalize_tool("mcp__podcode__reply", &input(json!({ "a": 1 }))).0, "mcp__podcode__reply");
        assert_eq!(orcacode_usage(Some(&json!({ "inputTokens": -1, "outputTokens": "x", "cacheCreateTokens": 3 }))), Some(TurnUsage { cache_write_tokens: 3, ..Default::default() }));
        assert_eq!(output_text(Some(&json!({ "a": 1 }))), "{\n  \"a\": 1\n}");
        assert!(friendly_error("error: unknown flag: --add-dir").starts_with("This OrcaCode cannot work"));
        assert!(friendly_error("unknown flag: --json").contains("needs OrcaCode 0.10.0"));
        assert_eq!(split_model("p::m/x"), (Some("p"), "m/x"));
        assert_eq!(split_model("::m"), (None, "::m"));
    }
}
