//! ACH-254 spike: run the claude and codex CLIs from Rust and read their streams as typed events.
//!
//!   engine-cli-spike stub-mcp                      a stdio MCP server with one tool, `echo` (logs calls to $STUB_LOG)
//!   engine-cli-spike claude tool|permission|hook|resume <id>|cancel
//!   engine-cli-spike codex  tool|resume <id>|cancel
//!
//! Scratch only: $SPIKE_DIR holds the project folder, the MCP config and every log. Each run prints
//! one JSON report line; the raw event stream goes to $SPIKE_DIR/<engine>-<scenario>.jsonl.

mod claude;
mod codex;

use serde_json::{json, Value};
use std::{path::PathBuf, process::Stdio, time::Instant};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, Command},
    time::{timeout, Duration},
};

fn spike_dir() -> PathBuf {
    PathBuf::from(std::env::var("SPIKE_DIR").expect("set SPIKE_DIR to a scratch folder"))
}

fn self_exe() -> String {
    std::env::current_exe().unwrap().to_string_lossy().into_owned()
}

// ---- the stub MCP server ------------------------------------------------------------------------

async fn stub_mcp() {
    let log = std::env::var("STUB_LOG").ok();
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    let mut out = tokio::io::stdout();
    while let Ok(Some(line)) = lines.next_line().await {
        let Ok(msg) = serde_json::from_str::<Value>(&line) else { continue };
        let id = msg.get("id").cloned();
        let reply = match msg.get("method").and_then(Value::as_str) {
            Some("initialize") => Some(json!({"protocolVersion": msg["params"]["protocolVersion"].as_str().unwrap_or("2024-11-05"), "capabilities": {"tools": {}}, "serverInfo": {"name": "spike-stub", "version": "0.0.1"}})),
            Some("tools/list") => Some(json!({"tools": [{"name": "echo", "description": "Returns the given text unchanged.", "inputSchema": {"type": "object", "properties": {"text": {"type": "string"}}, "required": ["text"]}}]})),
            Some("tools/call") => {
                let text = msg["params"]["arguments"]["text"].as_str().unwrap_or("").to_string();
                if let Some(file) = &log {
                    let mut f = tokio::fs::OpenOptions::new().create(true).append(true).open(file).await.unwrap();
                    f.write_all(format!("{}\n", json!({"tool": "echo", "text": text})).as_bytes()).await.unwrap();
                }
                Some(json!({"content": [{"type": "text", "text": format!("echo: {text}")}]}))
            }
            _ => None,
        };
        let Some(id) = id else { continue };
        let body = match reply {
            Some(result) => json!({"jsonrpc": "2.0", "id": id, "result": result}),
            None => json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32601, "message": "method not found"}}),
        };
        out.write_all(format!("{body}\n").as_bytes()).await.unwrap();
        out.flush().await.unwrap();
    }
}

// ---- shared ---------------------------------------------------------------------------------------

struct Run {
    child: Child,
    stdin: Option<ChildStdin>,
    lines: tokio::io::Lines<BufReader<tokio::process::ChildStdout>>,
    raw: tokio::fs::File,
    started: Instant,
}

async fn launch(program: &str, args: &[String], log: &str) -> Run {
    let dir = spike_dir();
    let mut child = Command::new(program)
        .args(args)
        .current_dir(dir.join("project"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::from(std::fs::File::create(dir.join(format!("{log}.stderr"))).unwrap()))
        .kill_on_drop(true)
        .spawn()
        .unwrap_or_else(|e| panic!("cannot start {program}: {e}"));
    let stdin = child.stdin.take();
    let lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let raw = tokio::fs::File::create(dir.join(format!("{log}.jsonl"))).await.unwrap();
    Run { child, stdin, lines, raw, started: Instant::now() }
}

impl Run {
    async fn next_line(&mut self, within: Duration) -> Option<String> {
        let line = timeout(within, self.lines.next_line()).await.ok()?.ok()??;
        self.raw.write_all(format!("{line}\n").as_bytes()).await.ok();
        Some(line)
    }
    async fn send(&mut self, value: Value) {
        if let Some(stdin) = self.stdin.as_mut() {
            stdin.write_all(format!("{value}\n").as_bytes()).await.unwrap();
            stdin.flush().await.unwrap();
        }
    }
    fn ms(&self) -> u128 { self.started.elapsed().as_millis() }
}

fn stub_calls() -> Vec<Value> {
    std::fs::read_to_string(spike_dir().join("stub-calls.jsonl")).unwrap_or_default().lines().filter_map(|l| serde_json::from_str(l).ok()).collect()
}

// ---- claude ----------------------------------------------------------------------------------------

fn claude_args(extra: &[&str]) -> Vec<String> {
    let dir = spike_dir();
    let mcp = json!({"mcpServers": {"stub": {"command": self_exe(), "args": ["stub-mcp"], "env": {"STUB_LOG": dir.join("stub-calls.jsonl")}}}});
    let mcp_file = dir.join("claude-mcp.json");
    std::fs::write(&mcp_file, mcp.to_string()).unwrap();
    let mut args: Vec<String> = [
        "-p", "--output-format", "stream-json", "--input-format", "stream-json", "--verbose",
        "--model", "haiku", "--max-budget-usd", "0.25",
        // Only this run's settings: the user's own hooks, plugins and MCP servers stay out.
        "--setting-sources", "project", "--strict-mcp-config", "--mcp-config",
    ].iter().map(|s| s.to_string()).collect();
    args.push(mcp_file.to_string_lossy().into_owned());
    args.extend(extra.iter().map(|s| s.to_string()));
    args
}

fn user(text: &str) -> Value {
    json!({"type": "user", "message": {"role": "user", "content": text}})
}

/// Reads events until the result; answers can_use_tool requests (allow) and sends an interrupt when asked.
async fn claude_turn(run: &mut Run, interrupt_after_first_text: bool) -> Value {
    let mut report = json!({"events": 0, "parsed": 0, "unparsed": [], "tool_uses": [], "tool_results": [], "permission_requests": [], "texts": []});
    let mut interrupted_at: Option<u128> = None;
    while let Some(line) = run.next_line(Duration::from_secs(120)).await {
        report["events"] = json!(report["events"].as_u64().unwrap() + 1);
        let event: claude::Event = match serde_json::from_str(&line) {
            Ok(e) => { report["parsed"] = json!(report["parsed"].as_u64().unwrap() + 1); e }
            Err(err) => { report["unparsed"].as_array_mut().unwrap().push(json!(format!("{err}: {}", &line[..line.len().min(120)]))); continue }
        };
        match event {
            claude::Event::System(s) if s.subtype == "init" => {
                report["session_id"] = json!(s.session_id);
                report["model"] = json!(s.model);
                report["permission_mode"] = json!(s.permission_mode);
                report["mcp_servers"] = json!(s.mcp_servers.iter().map(|m| format!("{}={}", m.name, m.status)).collect::<Vec<_>>());
                report["stub_tool_listed"] = json!(s.tools.iter().any(|t| t == "mcp__stub__echo"));
            }
            claude::Event::Assistant(t) => {
                if let Some(u) = &t.message.usage { report["last_message_usage"] = json!({"input": u.input_tokens, "output": u.output_tokens, "cache_read": u.cache_read_input_tokens, "cache_write": u.cache_creation_input_tokens}); }
                for b in t.message.content {
                    match b {
                        claude::Block::ToolUse { name, input, .. } => report["tool_uses"].as_array_mut().unwrap().push(json!({"name": name, "input": input})),
                        claude::Block::Text { text } => {
                            report["texts"].as_array_mut().unwrap().push(json!(text));
                            if interrupt_after_first_text && interrupted_at.is_none() {
                                run.send(json!({"type": "control_request", "request_id": "spike-interrupt-1", "request": {"subtype": "interrupt"}})).await;
                                interrupted_at = Some(run.ms());
                                report["interrupt_sent_ms"] = json!(interrupted_at);
                            }
                        }
                        _ => {}
                    }
                }
            }
            claude::Event::User(t) => {
                for b in t.message.content {
                    if let claude::Block::ToolResult { content, is_error, .. } = b {
                        report["tool_results"].as_array_mut().unwrap().push(json!({"content": content, "is_error": is_error}));
                    }
                }
            }
            claude::Event::ControlRequest { request_id, request } => {
                // The SDK's canUseTool: the CLI asks over stdio (--permission-prompt-tool stdio).
                // The SDK's hooks: registered with `initialize`, called back here (PodCode's PreToolUse guard).
                if request["subtype"] == "hook_callback" {
                    report["hook_callbacks"] = json!(report["hook_callbacks"].as_u64().unwrap_or(0) + 1);
                    report["hook_input_tool"] = request["input"]["tool_name"].clone();
                    run.send(json!({"type": "control_response", "response": {"subtype": "success", "request_id": request_id, "response": {"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": "Blocked by the spike's PreToolUse hook."}}}})).await;
                }
                if request["subtype"] == "can_use_tool" {
                    report["permission_requests"].as_array_mut().unwrap().push(json!({"tool": request["tool_name"], "input": request["input"]}));
                    run.send(json!({"type": "control_response", "response": {"subtype": "success", "request_id": request_id, "response": {"behavior": "allow", "updatedInput": request["input"]}}})).await;
                }
            }
            claude::Event::ControlResponse { response } => { report["control_response"] = response; }
            claude::Event::Result(r) => {
                report["result"] = json!({
                    "subtype": r.subtype, "is_error": r.is_error, "text": r.result, "session_id": r.session_id,
                    "total_cost_usd": r.total_cost_usd, "num_turns": r.num_turns, "duration_ms": r.duration_ms,
                    "terminal_reason": r.terminal_reason, "has_model_usage": r.model_usage.is_some(),
                    "usage": r.usage.map(|u| json!({"input": u.input_tokens, "output": u.output_tokens, "cache_read": u.cache_read_input_tokens, "cache_write": u.cache_creation_input_tokens})),
                });
                if let Some(at) = interrupted_at { report["result_after_interrupt_ms"] = json!(run.ms() - at); }
                break;
            }
            _ => {}
        }
    }
    report
}

async fn claude(scenario: &str, arg: Option<String>) -> Value {
    let (extra, prompt): (Vec<String>, String) = match scenario {
        // The tool pre-approved: the stub's call and result round-trip.
        "tool" => (vec!["--allowedTools".into(), "mcp__stub__echo".into()], "Call the echo tool with the text SPIKE-254, then reply with only what it returned.".into()),
        // No pre-approval: the CLI asks this process (the SDK's canUseTool), and this process allows it.
        "permission" => (vec!["--permission-prompt-tool".into(), "stdio".into()], "Call the echo tool with the text ASK-254, then reply with only what it returned.".into()),
        // A PreToolUse hook over the control protocol denies the call: the stub never runs.
        "hook" => (vec!["--allowedTools".into(), "mcp__stub__echo".into()], "Call the echo tool with the text HOOK-254. If it is blocked, reply with only the word BLOCKED.".into()),
        "resume" => (vec!["--resume".into(), arg.clone().expect("resume needs a session id")], "What exact text did you pass to the echo tool earlier? Reply with only that text.".into()),
        "cancel" => (vec![], "Write the numbers from 1 to 400, one per line, with a short word after each.".into()),
        other => panic!("unknown scenario {other}"),
    };
    let refs: Vec<&str> = extra.iter().map(String::as_str).collect();
    let mut run = launch("claude", &claude_args(&refs), &format!("claude-{scenario}")).await;
    if scenario == "hook" {
        run.send(json!({"type": "control_request", "request_id": "spike-init-1", "request": {"subtype": "initialize", "hooks": {"PreToolUse": [{"matcher": "mcp__stub__echo", "hookCallbackIds": ["hook_0"]}]}}})).await;
    }
    run.send(user(&prompt)).await;
    let mut report = claude_turn(&mut run, scenario == "cancel").await;
    // stdin closed: the CLI ends once the turn is over.
    drop(run.stdin.take());
    let status = timeout(Duration::from_secs(20), run.child.wait()).await;
    report["exit"] = json!(format!("{status:?}"));
    report["wall_ms"] = json!(run.ms());
    report["stub_calls"] = json!(stub_calls());
    json!({"engine": "claude", "scenario": scenario, "report": report})
}

// ---- codex ----------------------------------------------------------------------------------------

fn codex_args(resume: Option<&str>) -> Vec<String> {
    let dir = spike_dir();
    let mut args: Vec<String> = vec!["exec".into()];
    if resume.is_some() { args.push("resume".into()); }
    let stub_env = format!("mcp_servers.stub.env={{STUB_LOG=\"{}\"}}", dir.join("stub-calls.jsonl").display());
    args.extend([
        "--json", "--skip-git-repo-check",
        // Not the user's ~/.codex/config.toml (its MCP servers, profiles); the login is still used.
        "--ignore-user-config",
        "-c", "approval_policy=\"never\"",
        "-c", "sandbox_mode=\"read-only\"",
    ].iter().map(|s| s.to_string()));
    args.push("-c".into());
    args.push(format!("mcp_servers.stub.command=\"{}\"", self_exe()));
    args.push("-c".into());
    args.push("mcp_servers.stub.args=[\"stub-mcp\"]".into());
    args.push("-c".into());
    args.push(stub_env);
    // codex 0.167 asks before any MCP tool call; for this run only, the stub's tool needs no approval.
    args.push("-c".into());
    args.push("mcp_servers.stub.default_tools_approval_mode=\"approve\"".into());
    if let Some(id) = resume { args.push(id.to_string()); }
    args.push("-".into());
    args
}

async fn codex(scenario: &str, arg: Option<String>) -> Value {
    let prompt = match scenario {
        "tool" => "Call the echo tool from the stub MCP server with the text SPIKE-254, then reply with only what it returned.",
        "resume" => "What exact text did you pass to the echo tool earlier? Reply with only that text.",
        "cancel" => "Write the numbers from 1 to 400, one per line, with a short word after each.",
        other => panic!("unknown scenario {other}"),
    };
    let args = codex_args(if scenario == "resume" { Some(arg.as_deref().expect("resume needs a thread id")) } else { None });
    let mut run = launch("codex", &args, &format!("codex-{scenario}")).await;
    if let Some(mut stdin) = run.stdin.take() {
        stdin.write_all(prompt.as_bytes()).await.unwrap();
        drop(stdin);
    }
    let mut report = json!({"events": 0, "parsed": 0, "unparsed": [], "items": [], "texts": []});
    let mut cancelled_at: Option<u128> = None;
    while let Some(line) = run.next_line(Duration::from_secs(180)).await {
        report["events"] = json!(report["events"].as_u64().unwrap() + 1);
        let event: codex::Event = match serde_json::from_str(&line) {
            Ok(e) => { report["parsed"] = json!(report["parsed"].as_u64().unwrap() + 1); e }
            Err(err) => { report["unparsed"].as_array_mut().unwrap().push(json!(format!("{err}: {}", &line[..line.len().min(120)]))); continue }
        };
        match event {
            codex::Event::ThreadStarted { thread_id } => report["thread_id"] = json!(thread_id),
            // exec has no stdin control channel: cancelling is ending the process (SIGINT), here 3 s
            // into the turn, mid-generation (exec reports only completed items, so there is no
            // earlier event to cancel on).
            codex::Event::TurnStarted if scenario == "cancel" && cancelled_at.is_none() => {
                tokio::time::sleep(Duration::from_secs(3)).await;
                #[cfg(unix)]
                if let Some(pid) = run.child.id() { unsafe { libc_kill(pid as i32, 2); } }
                cancelled_at = Some(run.ms());
                report["sigint_sent_ms"] = json!(cancelled_at);
            }
            codex::Event::ItemStarted { item } | codex::Event::ItemCompleted { item } | codex::Event::ItemUpdated { item } => match item {
                codex::Item::McpToolCall { server, tool, arguments, result, error, status, .. } => report["items"].as_array_mut().unwrap().push(json!({"mcp": format!("{server}.{tool}"), "arguments": arguments, "result": result, "error": error, "status": status})),
                codex::Item::AgentMessage { text, .. } => report["texts"].as_array_mut().unwrap().push(json!(text)),
                codex::Item::CommandExecution { command, status, .. } => report["items"].as_array_mut().unwrap().push(json!({"command": command, "status": status})),
                _ => {}
            },
            codex::Event::TurnCompleted { usage } => report["usage"] = json!({"input": usage.input_tokens, "cached_input": usage.cached_input_tokens, "output": usage.output_tokens, "reasoning_output": usage.reasoning_output_tokens}),
            codex::Event::TurnFailed { error } => report["turn_failed"] = error,
            codex::Event::Error { message } => report["error"] = json!(message),
            _ => {}
        }
    }
    let status = timeout(Duration::from_secs(20), run.child.wait()).await;
    report["exit"] = json!(format!("{status:?}"));
    if let Some(at) = cancelled_at { report["exit_after_sigint_ms"] = json!(run.ms() - at); }
    report["wall_ms"] = json!(run.ms());
    report["stub_calls"] = json!(stub_calls());
    json!({"engine": "codex", "scenario": scenario, "report": report})
}

#[cfg(unix)]
extern "C" {
    #[link_name = "kill"]
    fn libc_kill(pid: i32, sig: i32) -> i32;
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let out = match args.first().map(String::as_str) {
        Some("stub-mcp") => return stub_mcp().await,
        Some("claude") => claude(args.get(1).map(String::as_str).unwrap_or("tool"), args.get(2).cloned()).await,
        Some("codex") => codex(args.get(1).map(String::as_str).unwrap_or("tool"), args.get(2).cloned()).await,
        _ => {
            eprintln!("usage: engine-cli-spike stub-mcp | claude tool|permission|resume <id>|cancel | codex tool|resume <id>|cancel");
            std::process::exit(2);
        }
    };
    println!("{out}");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claude_events_parse_and_unknown_types_do_not_fail_the_stream() {
        let init: claude::Event = serde_json::from_str(r#"{"type":"system","subtype":"init","session_id":"s1","model":"claude-haiku-5-5","tools":["mcp__stub__echo"],"mcp_servers":[{"name":"stub","status":"connected"}],"permissionMode":"default"}"#).unwrap();
        assert!(matches!(init, claude::Event::System(s) if s.session_id.as_deref() == Some("s1") && s.mcp_servers[0].status == "connected"));
        let tool: claude::Event = serde_json::from_str(r#"{"type":"assistant","session_id":"s1","parent_tool_use_id":null,"message":{"model":"m","content":[{"type":"text","text":"hi"},{"type":"tool_use","id":"t1","name":"mcp__stub__echo","input":{"text":"X"}}],"usage":{"input_tokens":2,"output_tokens":8,"cache_read_input_tokens":10}}}"#).unwrap();
        let claude::Event::Assistant(t) = tool else { panic!() };
        assert!(matches!(&t.message.content[1], claude::Block::ToolUse { name, .. } if name == "mcp__stub__echo"));
        assert_eq!(t.message.usage.unwrap().cache_read_input_tokens, 10);
        let user: claude::Event = serde_json::from_str(r#"{"type":"user","message":{"role":"user","content":"plain text prompt"}}"#).unwrap();
        assert!(matches!(user, claude::Event::User(t) if matches!(&t.message.content[0], claude::Block::Text { text } if text == "plain text prompt")));
        let result: claude::Event = serde_json::from_str(r#"{"type":"result","subtype":"error_during_execution","is_error":true,"session_id":"s1","total_cost_usd":0.0001,"usage":{"input_tokens":1,"output_tokens":1},"terminal_reason":"aborted_streaming"}"#).unwrap();
        assert!(matches!(result, claude::Event::Result(r) if r.terminal_reason.as_deref() == Some("aborted_streaming") && r.total_cost_usd == Some(0.0001)));
        let future: claude::Event = serde_json::from_str(r#"{"type":"rate_limit_event","whatever":1}"#).unwrap();
        assert!(matches!(future, claude::Event::Other));
    }

    #[test]
    fn codex_events_parse() {
        let call: codex::Event = serde_json::from_str(r#"{"type":"item.completed","item":{"id":"item_1","type":"mcp_tool_call","server":"stub","tool":"echo","arguments":{"text":"X"},"result":{"content":[{"type":"text","text":"echo: X"}]},"error":null,"status":"completed"}}"#).unwrap();
        assert!(matches!(call, codex::Event::ItemCompleted { item: codex::Item::McpToolCall { ref tool, ref status, .. } } if tool == "echo" && status == "completed"));
        let done: codex::Event = serde_json::from_str(r#"{"type":"turn.completed","usage":{"input_tokens":90,"cached_input_tokens":60,"output_tokens":9,"reasoning_output_tokens":0}}"#).unwrap();
        assert!(matches!(done, codex::Event::TurnCompleted { usage } if usage.cached_input_tokens == 60));
        let future: codex::Event = serde_json::from_str(r#"{"type":"item.completed","item":{"id":"i","type":"web_search","query":"q"}}"#).unwrap();
        assert!(matches!(future, codex::Event::ItemCompleted { item: codex::Item::Other }));
    }
}
