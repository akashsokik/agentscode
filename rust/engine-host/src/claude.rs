//! The Claude adapter (ACH-282, R10 part B): Claude Code's CLI driven over its stream-json control
//! protocol, with no Node and no Agent SDK (rust/spikes/engine-cli/FINDINGS.md proved each part).
//! A port of server/agents/claude.ts's process side: one long-lived `claude` process per runner,
//! started with the Agent SDK's arguments in the SDK's order, a user message per turn, and its events
//! as runner hooks.
//!
//! PodCode's policy stays with the manager (runner-protocol.md, "Policy stays with the manager"):
//! every `can_use_tool` and `hook_callback` goes up as `control`, and the manager's answer comes back
//! as the CLI's `control_response`.

use crate::describe::{clip, result_summary, tool_activity, tool_detail, tool_result_text, tool_summary};
use crate::paths::tool_paths;
use crate::protocol::{Out, QuerySpec, TurnSpec, TurnUsage};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::{
    collections::HashMap,
    process::Stdio,
    sync::{Mutex, OnceLock},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, Command},
    sync::mpsc,
};

/// How a Claude process starts (the turn spec's `claude`; runner-protocol.md, "The turn spec").
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Start {
    pub permission_mode: Option<String>,
    pub allow_dangerously_skip_permissions: bool,
    pub tools: Option<Vec<String>>,
    pub disallowed_tools: Vec<String>,
    pub allowed_tools: Vec<String>,
    pub strict_mcp_config: bool,
    pub setting_sources: Option<Vec<String>>,
    pub additional_directories: Vec<String>,
    pub append_system_prompt: Option<String>,
    /// The `initialize` request's `hooks`, as the manager registered them (ids included).
    pub hooks: Option<Value>,
    /// `--settings`, e.g. `{"fastMode": true}`.
    pub settings: Option<Value>,
    /// `--max-budget-usd`: the drift test's cap (tests/drift/claude.test.ts); PodCode's agents have none.
    pub max_budget_usd: Option<f64>,
}

/// The supported claude CLI range (ACH-254's recommendation): below the minimum a turn fails; at or
/// above `ABOVE` it runs with a warning, since the control protocol is the SDK's, not a stable API.
/// Checked by tests/contract/claudeDrift.test.ts (opt-in) against the version installed.
pub const MIN_VERSION: (u64, u64, u64) = (2, 1, 300);
pub const ABOVE_VERSION: (u64, u64, u64) = (2, 2, 0);
pub const TESTED_VERSION: &str = "2.1.321";

/// claude.ts MODE: PodCode's autonomy as Claude Code's permission mode.
pub fn permission_mode(autonomy: &str) -> &'static str {
    match autonomy {
        "readonly" => "plan",
        "edits" => "acceptEdits",
        "full" => "bypassPermissions",
        _ => "default", // ask
    }
}

/// `--flag=value`, or `--flag value` when the value starts with "-" or is JSON-ish (the SDK's Uy).
fn pair(args: &mut Vec<String>, flag: &str, value: &str) {
    if value.len() > 1 && value.starts_with('-') {
        args.push(format!("{flag}={value}"));
    } else {
        args.push(flag.to_string());
        args.push(value.to_string());
    }
}

/// The Agent SDK's arguments (sdk.mjs ProcessTransport.initialize), in its order, for what PodCode
/// sets. `can_use_tool`: whether this process asks the manager (the SDK's canUseTool), which adds
/// `--permission-prompt-tool=stdio`.
pub fn claude_args(spec: &TurnSpec, start: &Start, query: Option<&QuerySpec>, can_use_tool: bool) -> Vec<String> {
    let mut args: Vec<String> = ["--output-format", "stream-json", "--verbose", "--input-format", "stream-json"].map(String::from).to_vec();
    if !spec.effort.is_empty() { args.push(format!("--effort={}", spec.effort)); }
    if let Some(turns) = query.and_then(|q| q.max_turns) { args.push(format!("--max-turns={turns}")); }
    if let Some(budget) = start.max_budget_usd { args.push(format!("--max-budget-usd={budget}")); }
    if !spec.model.is_empty() { args.push(format!("--model={}", spec.model)); }
    if can_use_tool { args.push("--permission-prompt-tool=stdio".into()); }
    if let Some(session) = spec.session_id.as_deref().filter(|s| !s.is_empty()) { args.push(format!("--resume={session}")); }
    if !start.allowed_tools.is_empty() { args.push(format!("--allowedTools={}", start.allowed_tools.join(","))); }
    if !start.disallowed_tools.is_empty() { args.push(format!("--disallowedTools={}", start.disallowed_tools.join(","))); }
    if let Some(tools) = &start.tools { args.push(format!("--tools={}", tools.join(","))); }
    if !spec.mcp_servers.is_empty() {
        let mut servers = Map::new();
        for server in &spec.mcp_servers {
            let mut entry = Map::new();
            entry.insert("command".into(), json!(server.command));
            entry.insert("args".into(), json!(server.args));
            entry.insert("env".into(), Value::Object(server.env.clone()));
            servers.insert(server.name.clone(), Value::Object(entry));
        }
        pair(&mut args, "--mcp-config", &json!({ "mcpServers": servers }).to_string());
    }
    if let Some(sources) = &start.setting_sources { args.push(format!("--setting-sources={}", sources.join(","))); }
    if start.strict_mcp_config { args.push("--strict-mcp-config".into()); }
    if let Some(mode) = start.permission_mode.as_deref().filter(|m| !m.is_empty()) { args.push(format!("--permission-mode={mode}")); }
    if start.allow_dangerously_skip_permissions { args.push("--allow-dangerously-skip-permissions".into()); }
    for dir in &start.additional_directories { args.push(format!("--add-dir={dir}")); }
    if query.map(|q| q.fork_session).unwrap_or(false) { args.push("--fork-session".into()); }
    if query.and_then(|q| q.persist_session) == Some(false) { args.push("--no-session-persistence".into()); }
    if let Some(settings) = &start.settings { pair(&mut args, "--settings", &settings.to_string()); }
    args
}

/// The `initialize` control request, as the SDK sends it: the hooks, then the system prompt.
pub fn initialize_request(start: &Start, query: Option<&QuerySpec>) -> Value {
    let mut request = Map::new();
    request.insert("subtype".into(), json!("initialize"));
    if let Some(hooks) = &start.hooks { request.insert("hooks".into(), hooks.clone()); }
    if let Some(system) = query.and_then(|q| q.system_prompt.clone()) { request.insert("systemPrompt".into(), json!([system])); }
    if let Some(append) = &start.append_system_prompt { request.insert("appendSystemPrompt".into(), json!(append)); }
    Value::Object(request)
}

/// The user message's content (claude.ts userContent): the text alone, or the images first, as
/// base64 image blocks read now, then the text. An image that cannot be read becomes a short note.
pub fn user_content(text: &str, images: &[crate::protocol::Image]) -> Value {
    if images.is_empty() { return json!(text); }
    let mut blocks = Vec::new();
    for image in images {
        match std::fs::read(&image.path) {
            Ok(bytes) => blocks.push(json!({ "type": "image", "source": { "type": "base64", "media_type": image.media_type, "data": base64(&bytes) } })),
            Err(_) => blocks.push(json!({ "type": "text", "text": "(An attached image could not be read.)" })),
        }
    }
    // The API refuses empty text blocks.
    if !text.trim().is_empty() { blocks.push(json!({ "type": "text", "text": text })); }
    Value::Array(blocks)
}

pub(crate) fn base64(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = (chunk[0] as u32) << 16 | (*chunk.get(1).unwrap_or(&0) as u32) << 8 | *chunk.get(2).unwrap_or(&0) as u32;
        out.push(TABLE[(n >> 18) as usize & 63] as char);
        out.push(TABLE[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 { TABLE[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if chunk.len() > 2 { TABLE[n as usize & 63] as char } else { '=' });
    }
    out
}

fn user_message(content: Value) -> String {
    json!({ "type": "user", "message": { "role": "user", "content": content }, "parent_tool_use_id": null }).to_string()
}

/// A turn's prompt, stamped with the client uuid the CLI echoes on the result that answers it (ACH-442).
fn turn_message(content: Value, uuid: &str) -> String {
    json!({ "type": "user", "message": { "role": "user", "content": content }, "parent_tool_use_id": null, "uuid": uuid }).to_string()
}

/// A fresh client uuid (v4 form), unique in this process: std's randomly keyed hashers and a counter.
fn client_uuid() -> String {
    use std::hash::{BuildHasher, Hasher};
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let half = |salt: u64| {
        let mut h = std::collections::hash_map::RandomState::new().build_hasher();
        h.write_u64(n);
        h.write_u64(salt);
        h.write_u128(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0));
        h.finish()
    };
    let bits = (u128::from(half(1)) << 64 | u128::from(half(2))) & !(0xf << 76) & !(0x3 << 62) | (0x4 << 76) | (0x2 << 62);
    let hex = format!("{bits:032x}");
    format!("{}-{}-{}-{}-{}", &hex[0..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..32])
}

/// claude.ts answersTurn (ACH-442): whether a result answers the running turn's prompt. The CLI echoes
/// the client uuids of the prompts a turn consumed, so a result naming others is another turn's (a
/// background task's notification, run as its own turn); with no echo (an older CLI), a notification's
/// turn still says so in its origin, and anything else ends the turn, as before.
fn answers_turn(message: &Value, prompt: Option<&str>) -> bool {
    let echoed: Vec<&str> = match message.get("user_message_uuids").and_then(Value::as_array) {
        Some(list) => list.iter().filter_map(Value::as_str).collect(),
        None => message.get("user_message_uuid").and_then(Value::as_str).into_iter().collect(),
    };
    match prompt {
        Some(prompt) if !echoed.is_empty() => echoed.contains(&prompt),
        _ => message.get("origin").and_then(|o| o.get("kind")).and_then(Value::as_str) != Some("task-notification"),
    }
}

/// claude.ts promptTokens: what the last request put in the context window.
pub fn prompt_tokens(usage: Option<&Value>) -> u64 {
    let Some(u) = usage else { return 0 };
    ["input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"].iter().map(|k| u.get(*k).and_then(Value::as_u64).unwrap_or(0)).sum()
}

/// claude.ts claudeTurnUsage: the turn's main-loop usage, or None when it is all zero.
pub fn claude_turn_usage(usage: Option<&Value>) -> Option<TurnUsage> {
    let u = usage?;
    let n = |k: &str| u.get(k).and_then(Value::as_u64).unwrap_or(0);
    let turn = TurnUsage { input_tokens: n("input_tokens"), output_tokens: n("output_tokens"), cache_read_tokens: n("cache_read_input_tokens"), cache_write_tokens: n("cache_creation_input_tokens") };
    (turn.total() > 0).then_some(turn)
}

/// claude.ts contextWindow: the window of the model that answered last, else of the one that read most.
pub fn context_window(model_usage: Option<&Value>, model: &str) -> Option<u64> {
    let usage = model_usage?.as_object()?;
    let read = |e: &Value| ["inputTokens", "cacheReadInputTokens", "cacheCreationInputTokens"].iter().map(|k| e.get(*k).and_then(Value::as_u64).unwrap_or(0)).sum::<u64>();
    // The first of the entries that read most, as a stable sort keeps them.
    let chosen = usage.get(model).or_else(|| {
        let mut best: Option<&Value> = None;
        for entry in usage.values() { if best.map(|b| read(entry) > read(b)).unwrap_or(true) { best = Some(entry); } }
        best
    })?;
    chosen.get("contextWindow").and_then(Value::as_f64).filter(|w| *w > 0.0).map(|w| w as u64)
}

/// A version's three numbers, from `claude --version` ("2.1.321 (Claude Code)").
pub fn parse_version(text: &str) -> Option<(u64, u64, u64)> {
    let word = text.split_whitespace().next()?;
    let mut parts = word.split(['.', '-', '+']).map(|p| p.parse::<u64>());
    Some((parts.next()?.ok()?, parts.next()?.ok()?, parts.next()?.ok()?))
}

/// What the range says of a version: Ok(None) inside, Ok(Some(warning)) above, Err below or unreadable.
pub fn judge_version(text: &str) -> Result<Option<String>, String> {
    let v = parse_version(text).ok_or_else(|| format!("Could not read the Claude Code version from `claude --version` ({}).", clip(text.trim(), 80)))?;
    let show = |(a, b, c): (u64, u64, u64)| format!("{a}.{b}.{c}");
    if v < MIN_VERSION {
        return Err(format!("Claude Code {} is older than PodCode supports ({} or later). Update it with `claude update`.", show(v), show(MIN_VERSION)));
    }
    Ok((v >= ABOVE_VERSION).then(|| format!("Claude Code {} is newer than the range PodCode's Rust host was checked against (below {}; tested {TESTED_VERSION}). Its control protocol may have changed.", show(v), show(ABOVE_VERSION))))
}

/// `claude --version`, judged once per binary for the host's life.
async fn check_version(bin: &str, out: &Out) -> Result<(), String> {
    static SEEN: OnceLock<Mutex<HashMap<String, Result<(), String>>>> = OnceLock::new();
    let seen = SEEN.get_or_init(Default::default);
    if let Some(known) = seen.lock().unwrap().get(bin) { return known.clone(); }
    let verdict = match tokio::time::timeout(Duration::from_secs(20), Command::new(bin).arg("--version").stdin(Stdio::null()).output()).await {
        Ok(Ok(output)) => judge_version(&String::from_utf8_lossy(&output.stdout)).map(|warning| {
            if let Some(warning) = warning { out.log("warn", warning); }
        }),
        Ok(Err(err)) => Err(format!("Claude Code could not start ({bin}): {err}")),
        Err(_) => Err("`claude --version` did not answer in 20 s.".to_string()),
    };
    seen.lock().unwrap().insert(bin.to_string(), verdict.clone());
    verdict
}

/// The environment the CLI gets: the manager's, with the SDK's own touches (CLAUDE_CODE_ENTRYPOINT
/// unless set; no NODE_OPTIONS or DEBUG).
fn command(spec: &TurnSpec, args: &[String]) -> Command {
    let mut cmd = Command::new(&spec.bin);
    cmd.args(args).current_dir(&spec.cwd).env_clear().envs(&spec.env);
    if !spec.env.contains_key("CLAUDE_CODE_ENTRYPOINT") { cmd.env("CLAUDE_CODE_ENTRYPOINT", "sdk-ts"); }
    cmd.env_remove("NODE_OPTIONS").env_remove("DEBUG");
    cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    cmd
}

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// Messages a session takes from the host loop.
pub enum Cmd {
    Turn(Box<TurnSpec>),
    Interrupt,
    Set(Value),
    ControlResult { id: String, response: Option<Value>, error: Option<String> },
    Commands { id: String },
    Close,
}

/// What a Claude process tells its session: a line, or the end of its output.
enum Event {
    Line(u64, String),
    End(u64),
}

/// The running process.
struct Proc {
    generation: u64,
    child: Child,
    stdin: Option<ChildStdin>,
    stderr: std::sync::Arc<Mutex<String>>,
}

fn spawn_readers(child: &mut Child, generation: u64, tx: mpsc::UnboundedSender<Event>) -> std::sync::Arc<Mutex<String>> {
    let stderr = std::sync::Arc::new(Mutex::new(String::new()));
    if let Some(stdout) = child.stdout.take() {
        tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await { if tx.send(Event::Line(generation, line)).is_err() { return; } }
            let _ = tx.send(Event::End(generation));
        });
    }
    if let Some(mut err) = child.stderr.take() {
        let tail = stderr.clone();
        tokio::spawn(async move {
            let mut buf = vec![0u8; 4096];
            while let Ok(n) = err.read(&mut buf).await {
                if n == 0 { break; }
                let mut t = tail.lock().unwrap();
                t.push_str(&String::from_utf8_lossy(&buf[..n]));
                if t.len() > 2000 { let cut = t.len() - 2000; let cut = (cut..t.len()).find(|i| t.is_char_boundary(*i)).unwrap_or(cut); t.drain(..cut); }
            }
        });
    }
    stderr
}

/// Ends a process as the SDK's close does: stdin closed, then TERM, then KILL.
fn retire(mut proc: Proc) -> tokio::task::JoinHandle<()> {
    drop(proc.stdin.take());
    tokio::spawn(async move {
        if tokio::time::timeout(Duration::from_secs(5), proc.child.wait()).await.is_ok() { return; }
        #[cfg(unix)]
        if let Some(pid) = proc.child.id() { crate::codex::signal(pid, crate::codex::SIGTERM); }
        if tokio::time::timeout(Duration::from_secs(4), proc.child.wait()).await.is_err() {
            crate::codex::kill_tree(&mut proc.child);
            let _ = proc.child.wait().await;
        }
    })
}

async fn write_line(stdin: &mut Option<ChildStdin>, line: &str) -> bool {
    let Some(pipe) = stdin.as_mut() else { return false };
    pipe.write_all(format!("{line}\n").as_bytes()).await.is_ok() && pipe.flush().await.is_ok()
}

/// How long a stopped turn may go unreported before the host ends it itself (claude.ts CLAUDE_STOP_FALLBACK_MS).
pub const STOP_FALLBACK: Duration = Duration::from_millis(8000);

/// One runner's Claude session: the long-lived process and the turn running in it.
struct Session {
    runner: String,
    out: Out,
    proc: Option<Proc>,
    generation: u64,
    events: mpsc::UnboundedSender<Event>,
    cwd: String,
    home: Option<String>,
    /// The initialize request still unanswered, and the user message waiting for it.
    init_pending: Option<String>,
    held: Vec<String>,
    next_request: u64,
    commands: Option<Value>,
    turn_active: bool,
    /// The running turn's prompt uuid, which its result echoes (ACH-442).
    turn_prompt: Option<String>,
    turn_started_at: i64,
    stopping: bool,
    stop_deadline: Option<Instant>,
    unreported_stop: bool,
    last_text: String,
    last_model: String,
    tools: HashMap<String, Value>,
    /// Processes being retired: the host waits for them before it exits, or the runtime's end would kill them.
    retiring: Vec<tokio::task::JoinHandle<()>>,
}

impl Session {
    fn hook(&self, t: &str, fields: Value) { self.out.hook(t, &self.runner, fields); }

    fn request_id(&mut self) -> String {
        self.next_request += 1;
        format!("podcode-{}", self.next_request)
    }

    async fn send(&mut self, line: String) {
        if self.init_pending.is_some() { self.held.push(line); return; }
        if let Some(proc) = self.proc.as_mut() { write_line(&mut proc.stdin, &line).await; }
    }

    async fn control(&mut self, request: Value) {
        let id = self.request_id();
        let line = json!({ "request_id": id, "type": "control_request", "request": request }).to_string();
        if let Some(proc) = self.proc.as_mut() { write_line(&mut proc.stdin, &line).await; }
    }

    fn end_turn(&mut self, result: Value) {
        self.turn_active = false;
        self.stopping = false;
        self.stop_deadline = None;
        self.hook("turnEnd", json!({ "result": result }));
    }

    async fn start(&mut self, spec: &TurnSpec) -> Result<(), String> {
        check_version(&spec.bin, &self.out).await?;
        let start = spec.claude.clone().unwrap_or_default();
        let args = claude_args(spec, &start, None, true);
        let mut child = command(spec, &args).spawn().map_err(|err| format!("Claude Code could not start ({}): {err}", spec.bin))?;
        self.generation += 1;
        let stderr = spawn_readers(&mut child, self.generation, self.events.clone());
        let pid = child.id().unwrap_or(0);
        let stdin = child.stdin.take();
        self.proc = Some(Proc { generation: self.generation, child, stdin, stderr });
        self.commands = None;
        self.cwd = spec.cwd.clone();
        self.home = spec.env.get("HOME").cloned().or_else(|| std::env::var("HOME").ok());
        // Claude's CLI lives across turns: its start-up services are its own (ACH-225).
        self.hook("processStarted", json!({ "pid": pid, "longLived": true }));
        let id = self.request_id();
        let line = json!({ "request_id": id, "type": "control_request", "request": initialize_request(&start, None) }).to_string();
        if let Some(proc) = self.proc.as_mut() { write_line(&mut proc.stdin, &line).await; }
        self.init_pending = Some(id);
        Ok(())
    }

    async fn turn(&mut self, spec: TurnSpec) {
        if self.turn_active {
            self.hook("turnEnd", json!({ "result": { "ok": false, "summary": "", "error": "A turn is already running for this agent (the manager queues sends)." } }));
            return;
        }
        if self.proc.is_none() {
            if let Err(error) = self.start(&spec).await {
                self.hook("turnEnd", json!({ "result": { "ok": false, "summary": "", "error": error }, "closing": true }));
                self.hook("closed", json!({ "error": error }));
                return;
            }
        }
        self.turn_active = true;
        self.turn_started_at = now_ms();
        self.last_text.clear();
        // Stamped, so this turn ends on the result that answers it and no other (ACH-442).
        let uuid = client_uuid();
        self.turn_prompt = Some(uuid.clone());
        self.send(turn_message(user_content(&spec.prompt, &spec.images), &uuid)).await;
    }

    async fn interrupt(&mut self) {
        if self.proc.is_none() || !self.turn_active { return; }
        self.stopping = true;
        self.control(json!({ "subtype": "interrupt" })).await;
        // If the CLI never reports the interrupted turn, unstick the desk anyway.
        self.stop_deadline = Some(Instant::now() + STOP_FALLBACK);
    }

    fn stop_fallback(&mut self) {
        self.stop_deadline = None;
        if !(self.stopping && self.turn_active) { return; }
        // Its result may still arrive, during the next turn: late_result then drops it (ACH-162).
        self.unreported_stop = true;
        self.end_turn(json!({ "ok": false, "stopped": true, "summary": "" }));
    }

    async fn set(&mut self, change: Value) {
        if self.proc.is_none() {
            if let Some(id) = change.get("id") { self.hook("set.result", json!({"id":id,"error":"Claude session closed."})); }
            return;
        }
        if let Some(model) = change.get("model").and_then(Value::as_str) {
            self.control(if model.is_empty() { json!({ "subtype": "set_model" }) } else { json!({ "subtype": "set_model", "model": model }) }).await;
        }
        if let Some(autonomy) = change.get("autonomy").and_then(Value::as_str) {
            let request = json!({ "subtype": "set_permission_mode", "mode": permission_mode(autonomy) });
            if let Some(id) = change.get("id").and_then(Value::as_str) {
                let line = json!({"request_id":format!("access-{id}"),"type":"control_request","request":request});
                if !write_line(&mut self.proc.as_mut().unwrap().stdin, &line.to_string()).await {
                    self.hook("set.result", json!({"id":id,"error":"Claude session closed."}));
                }
            } else {
                self.control(request).await;
            }
        }
        if let Some(effort) = change.get("effort").and_then(Value::as_str) {
            self.control(json!({ "subtype": "apply_flag_settings", "settings": { "effortLevel": if effort.is_empty() { Value::Null } else { json!(effort) } } })).await;
        }
        if let Some(tier) = change.get("serviceTier").and_then(Value::as_str) {
            self.control(json!({ "subtype": "apply_flag_settings", "settings": { "fastMode": tier == "fast" } })).await;
        }
    }

    /// Retire the process on purpose: no turnEnd (claude.ts close), nothing more reported from it.
    fn close(&mut self) {
        self.turn_active = false;
        self.stopping = false;
        self.stop_deadline = None;
        self.init_pending = None;
        self.held.clear();
        self.tools.clear();
        if let Some(proc) = self.proc.take() { self.retiring.push(retire(proc)); }
        self.retiring.retain(|r| !r.is_finished());
    }

    /// The process's output ended: if it was not retired on purpose, the turn ends and `closed` follows.
    async fn ended(&mut self, generation: u64) {
        let Some(proc) = self.proc.as_mut().filter(|p| p.generation == generation) else { return };
        let status = tokio::time::timeout(Duration::from_secs(2), proc.child.wait()).await.ok().and_then(|s| s.ok());
        let tail = proc.stderr.lock().unwrap().trim().to_string();
        let error = match status.and_then(|s| s.code()) {
            Some(0) => None,
            code => {
                let mut error = format!("Claude Code process exited with code {}", code.map(|c| c.to_string()).unwrap_or_else(|| "null".into()));
                if !tail.is_empty() && !error.contains(&tail) { error = format!("{error}\n{}", clip(&tail, 600)); }
                Some(error)
            }
        };
        if let Some(proc) = self.proc.take() { self.retiring.push(retire(proc)); }
        self.init_pending = None;
        self.held.clear();
        if self.turn_active {
            self.end_turn(json!({ "ok": false, "summary": "", "error": error.clone().unwrap_or_else(|| "Claude Code exited unexpectedly.".into()) }));
            // The manager drops its queue, as the in-process runner does when the CLI goes.
        }
        self.hook("closed", match &error { Some(e) => json!({ "error": e }), None => json!({}) });
    }

    async fn line(&mut self, line: &str) {
        let Ok(message) = serde_json::from_str::<Value>(line) else { return };
        match message.get("type").and_then(Value::as_str).unwrap_or("") {
            "control_response" => self.control_response(&message).await,
            "control_request" => self.control_request(&message).await,
            "control_cancel_request" => {
                if let Some(id) = message.get("request_id").and_then(Value::as_str) { self.hook("control.cancel", json!({ "id": id })); }
            }
            "system" => match message.get("subtype").and_then(Value::as_str) {
                Some("init") => if let Some(id) = message.get("session_id").and_then(Value::as_str) { self.hook("session", json!({ "id": id })); },
                Some("compact_boundary") => self.hook("entry", json!({ "entry": { "id": message.get("uuid").cloned().unwrap_or(Value::Null), "kind": "system", "text": "Context compacted." } })),
                Some("commands_changed") => if let Some(c) = message.get("commands") { self.commands = Some(c.clone()); },
                _ => {}
            },
            "assistant" => self.assistant(&message),
            "user" => self.user(&message),
            "result" => self.result(&message).await,
            _ => {} // keep_alive, stream events, anything newer: Other
        }
    }

    async fn control_response(&mut self, message: &Value) {
        let response = message.get("response").cloned().unwrap_or(Value::Null);
        let id = response.get("request_id").and_then(Value::as_str).unwrap_or("");
        if let Some(request) = id.strip_prefix("access-") {
            let result = if response["subtype"] == "success" {
                json!({"id":request,"ok":true})
            } else {
                json!({"id":request,"error":response["error"].as_str().unwrap_or("Claude rejected the permission change.")})
            };
            self.hook("set.result", result);
            return;
        }
        if self.init_pending.as_deref() == Some(id) {
            self.init_pending = None;
            if let Some(commands) = response.get("response").and_then(|r| r.get("commands")) { self.commands = Some(commands.clone()); }
            for line in std::mem::take(&mut self.held) {
                if let Some(proc) = self.proc.as_mut() { write_line(&mut proc.stdin, &line).await; }
            }
        }
        if response.get("subtype").and_then(Value::as_str) == Some("error") {
            self.out.log("warn", format!("claude control request {id} failed: {}", response.get("error").and_then(Value::as_str).unwrap_or("")));
        }
    }

    async fn control_request(&mut self, message: &Value) {
        let id = message.get("request_id").and_then(Value::as_str).unwrap_or("").to_string();
        let request = message.get("request").cloned().unwrap_or(Value::Null);
        match request.get("subtype").and_then(Value::as_str).unwrap_or("") {
            "can_use_tool" | "hook_callback" => self.hook("control", json!({ "id": id, "request": request })),
            // The SDK leaves these unanswered (another machine serves them, or no dialog handler).
            "request_user_dialog" | "remote_tool_call" | "remote_plumbing_call" | "remote_tools_probe" | "remote_tools_reannounce" => {}
            "elicitation" => self.answer(&id, Some(json!({ "action": "decline" })), None).await,
            other => self.answer(&id, None, Some(format!("Unsupported control request subtype: {other}"))).await,
        }
    }

    async fn answer(&mut self, id: &str, response: Option<Value>, error: Option<String>) {
        let body = match error {
            Some(error) => json!({ "subtype": "error", "request_id": id, "error": error }),
            None => json!({ "subtype": "success", "request_id": id, "response": response.unwrap_or_else(|| json!({})) }),
        };
        let line = json!({ "type": "control_response", "response": body }).to_string();
        if let Some(proc) = self.proc.as_mut() { write_line(&mut proc.stdin, &line).await; }
    }

    fn assistant(&mut self, message: &Value) {
        let empty = Vec::new();
        let blocks = message.pointer("/message/content").and_then(Value::as_array).unwrap_or(&empty);
        let cwd = self.cwd.clone();
        let home = self.home.clone();
        if message.get("parent_tool_use_id").map(|p| !p.is_null()).unwrap_or(false) {
            // Subagent traffic: only surface what it is doing.
            for block in blocks.iter().filter(|b| b.get("type").and_then(Value::as_str) == Some("tool_use")) {
                let name = block.get("name").and_then(Value::as_str).unwrap_or("");
                let input = block.get("input").and_then(Value::as_object).cloned().unwrap_or_default();
                self.hook("activity", json!({ "text": clip(&format!("Helper: {}", tool_activity(name, &input)), 44) }));
                self.hook("touched", json!({ "paths": tool_paths(name, &input, &cwd, home.as_deref()) }));
            }
            return;
        }
        // Main loop only: a subagent's prompt is not this session's context.
        if let Some(model) = message.pointer("/message/model").and_then(Value::as_str).filter(|m| !m.is_empty()) { self.last_model = model.to_string(); }
        let used = prompt_tokens(message.pointer("/message/usage"));
        if used > 0 { self.hook("context", json!({ "used": used })); }
        let uuid = message.get("uuid").and_then(Value::as_str).unwrap_or("").to_string();
        for (i, block) in blocks.iter().enumerate() {
            match block.get("type").and_then(Value::as_str) {
                Some("text") => {
                    let text = block.get("text").and_then(Value::as_str).unwrap_or("");
                    if text.trim().is_empty() { continue; }
                    self.last_text = text.to_string();
                    self.hook("entry", json!({ "entry": { "id": format!("{uuid}-{i}"), "kind": "agent", "text": text } }));
                }
                Some("tool_use") => {
                    let name = block.get("name").and_then(Value::as_str).unwrap_or("");
                    let id = block.get("id").and_then(Value::as_str).unwrap_or("").to_string();
                    let input = block.get("input").and_then(Value::as_object).cloned().unwrap_or_default();
                    let tool = json!({ "name": name, "summary": tool_summary(name, &input, Some(&cwd)), "detail": tool_detail(name, &input, Some(&cwd)), "status": "running" });
                    self.tools.insert(id.clone(), tool.clone());
                    self.hook("entry", json!({ "entry": { "id": id, "kind": "tool", "text": "", "tool": tool } }));
                    self.hook("activity", json!({ "text": tool_activity(name, &input) }));
                    self.hook("touched", json!({ "paths": tool_paths(name, &input, &cwd, home.as_deref()) }));
                }
                Some("thinking") => self.hook("activity", json!({ "text": "Thinking" })),
                _ => {}
            }
        }
    }

    fn user(&mut self, message: &Value) {
        if message.get("parent_tool_use_id").map(|p| !p.is_null()).unwrap_or(false) { return; }
        let Some(content) = message.pointer("/message/content").and_then(Value::as_array) else { return };
        for block in content.iter().filter(|b| b.get("type").and_then(Value::as_str) == Some("tool_result")) {
            let id = block.get("tool_use_id").and_then(Value::as_str).unwrap_or("");
            let Some(mut tool) = self.tools.remove(id) else { continue };
            let output = tool_result_text(block.get("content").unwrap_or(&Value::Null), 4000);
            let error = block.get("is_error").and_then(Value::as_bool).unwrap_or(false);
            let name = tool["name"].as_str().unwrap_or("").to_string();
            if !error {
                if let Some(summary) = result_summary(&name, &output).filter(|s| !s.is_empty()) { tool["summary"] = json!(summary); }
            }
            tool["status"] = json!(if error { "error" } else { "ok" });
            tool["output"] = json!(output);
            self.hook("entry", json!({ "entry": { "id": id, "kind": "tool", "text": "", "tool": tool } }));
        }
        self.hook("activity", json!({ "text": "Thinking" }));
    }

    async fn result(&mut self, message: &Value) {
        // Before the guard: a turn you stopped still reports the model's window.
        if let Some(window) = context_window(message.get("modelUsage"), &self.last_model) { self.hook("context", json!({ "window": window })); }
        if !self.turn_active { return; } // already reported (forced stop)
        if self.late_result(message) { return; }
        // A turn the CLI ran for something PodCode never sent (a background task's notification it queued
        // while the agent sat idle, run on resume before this prompt): not this turn's end (ACH-442).
        if !answers_turn(message, self.turn_prompt.as_deref()) { return; }
        let success = message.get("subtype").and_then(Value::as_str) == Some("success");
        let ok = success && !message.get("is_error").and_then(Value::as_bool).unwrap_or(false);
        let stopped = self.stopping;
        let result_text = message.get("result").and_then(Value::as_str).unwrap_or("").to_string();
        let error = (!ok).then(|| if success { result_text.clone() } else { result_error(message) });
        let summary = if ok && !result_text.is_empty() { result_text } else { self.last_text.clone() };
        let mut result = json!({ "ok": ok, "stopped": stopped, "summary": summary });
        if let Some(error) = error { result["error"] = json!(error); }
        if let Some(cost) = message.get("total_cost_usd").filter(|c| c.is_number()) { result["costUsd"] = cost.clone(); }
        if let Some(usage) = claude_turn_usage(message.get("usage")) { result["usage"] = usage.to_json(); }
        self.end_turn(result);
        self.last_text.clear();
    }

    /// Whether a result belongs to a turn the stop fallback already ended (claude.ts lateResult, ACH-162).
    fn late_result(&mut self, message: &Value) -> bool {
        if !self.unreported_stop { return false; }
        self.unreported_stop = false;
        match message.get("duration_ms").and_then(Value::as_f64) {
            Some(duration) => (now_ms() as f64) - duration < (self.turn_started_at - 1000) as f64,
            None => false,
        }
    }
}

/// A failed result's message: its errors, else its subtype.
fn result_error(message: &Value) -> String {
    let errors = message.get("errors").and_then(Value::as_array).map(|e| e.iter().filter_map(Value::as_str).collect::<Vec<_>>().join("\n")).unwrap_or_default();
    if errors.is_empty() { message.get("subtype").and_then(Value::as_str).unwrap_or("error").to_string() } else { errors }
}

/// A runner's session, until its commands end (the host closes it) or a Close arrives with none to follow.
pub async fn run_session(runner: String, out: Out, mut commands: mpsc::UnboundedReceiver<Cmd>) {
    let (events_tx, mut events) = mpsc::unbounded_channel();
    let mut s = Session {
        runner, out, proc: None, generation: 0, events: events_tx, cwd: String::new(), home: None, init_pending: None, held: Vec::new(), next_request: 0,
        commands: None, turn_active: false, turn_prompt: None, turn_started_at: 0, stopping: false, stop_deadline: None, unreported_stop: false, last_text: String::new(), last_model: String::new(), tools: HashMap::new(),
        retiring: Vec::new(),
    };
    loop {
        let deadline = s.stop_deadline;
        tokio::select! {
            command = commands.recv() => match command {
                Some(Cmd::Turn(spec)) => s.turn(*spec).await,
                Some(Cmd::Interrupt) => s.interrupt().await,
                Some(Cmd::Set(change)) => s.set(change).await,
                Some(Cmd::ControlResult { id, response, error }) => s.answer(&id, response, error).await,
                Some(Cmd::Commands { id }) => {
                    let commands = if s.proc.is_some() { s.commands.clone().unwrap_or_else(|| json!([])) } else { Value::Null };
                    s.hook("commands.result", json!({ "id": id, "commands": commands }));
                }
                Some(Cmd::Close) => s.close(),
                None => {
                    // The host is going: let each CLI end as a close does, before the runtime stops.
                    s.close();
                    let _ = tokio::time::timeout(Duration::from_secs(10), futures_join(std::mem::take(&mut s.retiring))).await;
                    break;
                }
            },
            Some(event) = events.recv() => match event {
                Event::Line(generation, line) => if s.proc.as_ref().map(|p| p.generation) == Some(generation) { s.line(&line).await; },
                Event::End(generation) => s.ended(generation).await,
            },
            _ = async { match deadline { Some(d) => tokio::time::sleep_until(d.into()).await, None => std::future::pending().await } } => s.stop_fallback(),
        }
    }
}

async fn futures_join(handles: Vec<tokio::task::JoinHandle<()>>) {
    for handle in handles { let _ = handle.await; }
}

// ---- one-shot queries: side answers, dreams, model listing ---------------------------------------

/// A query's commands: only a stop.
pub async fn run_query(id: String, query: QuerySpec, out: Out, mut cancel: mpsc::Receiver<()>) {
    let answer = |fields: Value| {
        let mut message = json!({ "t": "query.result", "id": id });
        if let (Value::Object(m), Value::Object(f)) = (&mut message, fields) { m.extend(f); }
        out.raw(message);
    };
    if let Err(error) = check_version(&query.turn.bin, &out).await { return answer(json!({ "ok": false, "error": error })); }
    let spec = &query.turn;
    let start = spec.claude.clone().unwrap_or_default();
    let guarded = query.only_tools.is_some();
    let mut start_for_init = start.clone();
    if guarded {
        // A hook, so it holds in every permission mode and before any allow rule of the user's.
        start_for_init.hooks = Some(json!({ "PreToolUse": [{ "hookCallbackIds": ["podcode_side_guard"] }] }));
    }
    let args = claude_args(spec, &start, Some(&query), guarded);
    let mut child = match command(spec, &args).spawn() {
        Ok(child) => child,
        Err(err) => return answer(json!({ "ok": false, "error": format!("Claude Code could not start ({}): {err}", spec.bin) })),
    };
    let (tx, mut events) = mpsc::unbounded_channel();
    let stderr = spawn_readers(&mut child, 1, tx);
    let mut stdin = child.stdin.take();
    let init = json!({ "request_id": "podcode-init", "type": "control_request", "request": initialize_request(&start_for_init, Some(&query)) }).to_string();
    write_line(&mut stdin, &init).await;
    let models = query.kind == "models";
    if !models {
        let message = if query.text_prompt {
            json!({ "type": "user", "session_id": "", "message": { "role": "user", "content": [{ "type": "text", "text": spec.prompt }] }, "parent_tool_use_id": null }).to_string()
        } else {
            user_message(json!(spec.prompt))
        };
        write_line(&mut stdin, &message).await;
    }
    let only = query.only_tools.clone().unwrap_or_default();
    let refusal = query.refusal.clone().unwrap_or_else(|| "Not allowed here.".into());
    let mut last = String::new();
    let mut stopped = false;
    let mut kill_at: Option<Instant> = None;
    let outcome: Value = loop {
        let deadline = kill_at;
        tokio::select! {
            _ = cancel.recv(), if !stopped => {
                stopped = true;
                write_line(&mut stdin, &json!({ "request_id": "podcode-stop", "type": "control_request", "request": { "subtype": "interrupt" } }).to_string()).await;
                kill_at = Some(Instant::now() + Duration::from_secs(5));
            }
            _ = async { match deadline { Some(d) => tokio::time::sleep_until(d.into()).await, None => std::future::pending().await } } => {
                break json!({ "ok": false, "error": "Stopped." });
            }
            event = events.recv() => match event {
                Some(Event::Line(_, line)) => {
                    let Ok(m) = serde_json::from_str::<Value>(&line) else { continue };
                    match m.get("type").and_then(Value::as_str).unwrap_or("") {
                        "control_response" if models => {
                            let r = m.get("response").cloned().unwrap_or(Value::Null);
                            if r.get("request_id").and_then(Value::as_str) == Some("podcode-init") {
                                break match r.get("subtype").and_then(Value::as_str) {
                                    Some("success") => json!({ "ok": true, "models": r.pointer("/response/models").cloned().unwrap_or_else(|| json!([])) }),
                                    _ => json!({ "ok": false, "error": r.get("error").cloned().unwrap_or_else(|| json!("initialize failed")) }),
                                };
                            }
                        }
                        "control_request" => {
                            let rid = m.get("request_id").and_then(Value::as_str).unwrap_or("").to_string();
                            let request = m.get("request").cloned().unwrap_or(Value::Null);
                            let response = match request.get("subtype").and_then(Value::as_str).unwrap_or("") {
                                "can_use_tool" => Some(json!({ "behavior": "deny", "message": refusal, "toolUseID": request.get("tool_use_id").cloned().unwrap_or(Value::Null) })),
                                "hook_callback" => {
                                    let input = request.get("input").cloned().unwrap_or(Value::Null);
                                    let tool = input.get("tool_name").and_then(Value::as_str).unwrap_or("");
                                    Some(if input.get("hook_event_name").and_then(Value::as_str) != Some("PreToolUse") || only.iter().any(|t| t == tool) { json!({}) }
                                         else { json!({ "hookSpecificOutput": { "hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": refusal } }) })
                                }
                                "request_user_dialog" => None,
                                _ => Some(json!({})),
                            };
                            if let Some(response) = response {
                                write_line(&mut stdin, &json!({ "type": "control_response", "response": { "subtype": "success", "request_id": rid, "response": response } }).to_string()).await;
                            }
                        }
                        "assistant" if m.get("parent_tool_use_id").map(Value::is_null).unwrap_or(true) => {
                            for block in m.pointer("/message/content").and_then(Value::as_array).into_iter().flatten() {
                                if let Some(text) = block.get("text").and_then(Value::as_str).filter(|t| !t.trim().is_empty() && block["type"] == "text") { last = text.to_string(); }
                            }
                        }
                        "result" => {
                            let success = m.get("subtype").and_then(Value::as_str) == Some("success");
                            let ok = success && !m.get("is_error").and_then(Value::as_bool).unwrap_or(false) && !stopped;
                            let result_text = m.get("result").and_then(Value::as_str).unwrap_or("").to_string();
                            let mut r = json!({ "ok": ok });
                            if ok { r["text"] = json!(if result_text.is_empty() { last.clone() } else { result_text }); }
                            else { r["error"] = json!(if stopped { "Stopped.".to_string() } else if success { result_text } else { result_error(&m) }); }
                            // Also for one that was stopped or failed: what it spent still counts.
                            if let Some(cost) = m.get("total_cost_usd").filter(|c| c.is_number()) { r["costUsd"] = cost.clone(); }
                            if let Some(usage) = claude_turn_usage(m.get("usage")) { r["usage"] = usage.to_json(); }
                            break r;
                        }
                        _ => {}
                    }
                }
                Some(Event::End(_)) | None => {
                    let status = child.wait().await.ok().and_then(|s| s.code());
                    let tail = stderr.lock().unwrap().trim().to_string();
                    let mut error = if stopped { "Stopped.".to_string() } else { format!("Claude Code process exited with code {}", status.map(|c| c.to_string()).unwrap_or_else(|| "null".into())) };
                    if !stopped && !tail.is_empty() { error = format!("{error}\n{}", clip(&tail, 600)); }
                    break json!({ "ok": false, "error": error, "ended": true });
                }
            }
        }
    };
    answer(outcome);
    let _ = retire(Proc { generation: 1, child, stdin, stderr }).await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::McpServer;

    /// ACH-442: a result ends the turn only when it answers the turn's own prompt.
    #[test]
    fn a_turn_ends_on_its_own_result_not_on_a_queued_notifications() {
        let ours = "11111111-1111-4111-8111-111111111111";
        let notification = json!({ "type": "result", "subtype": "success", "result": "", "origin": { "kind": "task-notification" }, "user_message_uuid": "n-1", "user_message_uuids": ["n-1"] });
        assert!(!answers_turn(&notification, Some(ours)), "the notification's own turn");
        let reply = json!({ "type": "result", "subtype": "success", "result": "Done.", "user_message_uuid": ours, "user_message_uuids": ["n-1", ours] });
        assert!(answers_turn(&reply, Some(ours)), "a turn that consumed the prompt, merged with the notification");
        assert!(answers_turn(&json!({ "type": "result", "user_message_uuid": ours }), Some(ours)), "the single echo");
        assert!(!answers_turn(&json!({ "type": "result", "user_message_uuid": "other" }), Some(ours)));
        // An older CLI echoes nothing: a notification still says so in its origin; anything else ends the turn.
        assert!(!answers_turn(&json!({ "type": "result", "origin": { "kind": "task-notification" } }), Some(ours)));
        assert!(answers_turn(&json!({ "type": "result", "subtype": "success" }), Some(ours)));
        assert!(answers_turn(&json!({ "type": "result", "origin": { "kind": "human" } }), Some(ours)));
    }

    #[test]
    fn a_turns_prompt_carries_a_fresh_v4_uuid() {
        let (a, b) = (client_uuid(), client_uuid());
        assert_ne!(a, b);
        for id in [&a, &b] {
            let parts: Vec<&str> = id.split('-').collect();
            assert_eq!(parts.iter().map(|p| p.len()).collect::<Vec<_>>(), [8, 4, 4, 4, 12], "{id}");
            assert!(id.chars().all(|c| c == '-' || c.is_ascii_hexdigit()), "{id}");
            assert!(parts[2].starts_with('4') && matches!(&parts[3][..1], "8" | "9" | "a" | "b"), "v4: {id}");
        }
        let line: Value = serde_json::from_str(&turn_message(json!("Please check the migration."), &a)).unwrap();
        assert_eq!(line["uuid"], json!(a));
        assert_eq!(line["message"]["content"], json!("Please check the migration."));
    }

    #[test]
    fn the_sdk_arguments_in_its_order() {
        let mut env = Map::new();
        env.insert("PODCODE_TOKEN".into(), json!("tok"));
        let spec = TurnSpec {
            bin: "claude".into(), effort: "high".into(), model: "opus".into(), session_id: Some("sess-1".into()),
            mcp_servers: vec![McpServer { name: "podcode".into(), command: "/n".into(), args: vec!["mcp.ts".into()], env, tool_timeout_sec: None }],
            ..Default::default()
        };
        let start = Start {
            permission_mode: Some("acceptEdits".into()), allowed_tools: vec!["mcp__podcode__reply".into()], strict_mcp_config: true,
            setting_sources: Some(vec!["user".into(), "project".into(), "local".into()]), additional_directories: vec!["/x".into()],
            settings: Some(json!({ "fastMode": true })), ..Default::default()
        };
        assert_eq!(claude_args(&spec, &start, None, true), [
            "--output-format", "stream-json", "--verbose", "--input-format", "stream-json", "--effort=high", "--model=opus",
            "--permission-prompt-tool=stdio", "--resume=sess-1", "--allowedTools=mcp__podcode__reply",
            "--mcp-config", r#"{"mcpServers":{"podcode":{"command":"/n","args":["mcp.ts"],"env":{"PODCODE_TOKEN":"tok"}}}}"#,
            "--setting-sources=user,project,local", "--strict-mcp-config", "--permission-mode=acceptEdits", "--add-dir=/x",
            "--settings", r#"{"fastMode":true}"#,
        ]);
        // A dream: no tools at all, one turn, nothing saved, no permission prompts.
        let dream = QuerySpec { kind: "turn".into(), max_turns: Some(1), persist_session: Some(false), ..Default::default() };
        let start = Start { tools: Some(vec![]), setting_sources: Some(vec![]), strict_mcp_config: true, ..Default::default() };
        assert_eq!(claude_args(&TurnSpec { effort: "low".into(), ..Default::default() }, &start, Some(&dream), false), [
            "--output-format", "stream-json", "--verbose", "--input-format", "stream-json", "--effort=low", "--max-turns=1",
            "--tools=", "--setting-sources=", "--strict-mcp-config", "--no-session-persistence",
        ]);
    }

    #[test]
    fn the_version_range() {
        assert_eq!(parse_version("2.1.321 (Claude Code)"), Some((2, 1, 321)));
        assert_eq!(judge_version("2.1.321 (Claude Code)"), Ok(None));
        assert!(judge_version("2.0.9 (Claude Code)").unwrap_err().contains("older than PodCode supports"));
        assert!(judge_version("99.0.0-podcode-stub (claude)").unwrap().unwrap().contains("newer than the range"), "above: a warning, never a refusal");
        assert!(judge_version("nonsense").is_err());
    }

    #[test]
    fn usage_window_and_content() {
        assert_eq!(prompt_tokens(Some(&json!({ "input_tokens": 3, "cache_read_input_tokens": 10, "cache_creation_input_tokens": null }))), 13);
        assert_eq!(claude_turn_usage(None), None);
        assert_eq!(claude_turn_usage(Some(&json!({ "input_tokens": 12, "output_tokens": 340, "cache_read_input_tokens": 40000, "cache_creation_input_tokens": null }))),
            Some(TurnUsage { input_tokens: 12, output_tokens: 340, cache_read_tokens: 40000, cache_write_tokens: 0 }));
        assert_eq!(claude_turn_usage(Some(&json!({ "input_tokens": 0, "output_tokens": 0 }))), None);
        let mu = json!({ "haiku": { "inputTokens": 5, "contextWindow": 100 }, "opus": { "inputTokens": 50, "contextWindow": 200000 } });
        assert_eq!(context_window(Some(&mu), "haiku"), Some(100));
        assert_eq!(context_window(Some(&mu), "other"), Some(200000), "else the one that read most");
        assert_eq!(base64(b"Man"), "TWFu");
        assert_eq!(base64(b"Ma"), "TWE=");
        assert_eq!(base64(b"M"), "TQ==");
        assert_eq!(user_content("hi", &[]), json!("hi"));
        let missing = crate::protocol::Image { path: "/nope/x.png".into(), media_type: "image/png".into() };
        assert_eq!(user_content(" ", std::slice::from_ref(&missing)), json!([{ "type": "text", "text": "(An attached image could not be read.)" }]));
    }

    #[test]
    fn permission_modes() {
        assert_eq!(["readonly", "ask", "edits", "full"].map(permission_mode), ["plan", "default", "acceptEdits", "bypassPermissions"]);
    }
}
