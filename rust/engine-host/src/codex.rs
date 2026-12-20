//! The Codex adapter: a port of server/agents/codex.ts. Each turn is one `codex exec --json` process
//! (`exec resume <thread>` after the first). Its JSONL events become runner hooks, and its thread
//! totals become this turn's usage.

use crate::describe::{clip, mcp_summary, tool_result_text};
use crate::paths::command_paths;
use crate::protocol::{Out, TurnSpec, TurnUsage};
use regex::Regex;
use serde_json::{json, Map, Value};
use std::{path::Path, process::Stdio, sync::OnceLock, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::Command,
    sync::mpsc,
};

fn sandbox(autonomy: &str) -> &'static str {
    match autonomy {
        "readonly" => "read-only",
        "full" => "danger-full-access",
        _ => "workspace-write", // ask, edits
    }
}

/// A TOML basic string, as JSON.stringify writes it (codex parses `-c` values as TOML).
fn quote(s: &str) -> String {
    serde_json::to_string(s).unwrap_or_default()
}

/// codex.ts codexArgs: the prompt goes over stdin ("-"); images one `--image=<file>` each, with a flag
/// after them so none swallows the session id or "-".
pub fn codex_args(spec: &TurnSpec, images: &[String]) -> Vec<String> {
    let sandbox = sandbox(&spec.autonomy);
    let mut options: Vec<String> = vec!["--json".into()];
    options.extend(images.iter().map(|p| format!("--image={p}")));
    options.extend(["--skip-git-repo-check".into(), "-c".into(), format!("sandbox_mode=\"{sandbox}\"")]);
    for server in &spec.mcp_servers {
        let env = server.env.iter().map(|(k, v)| format!("{k}={}", quote(v.as_str().unwrap_or("")))).collect::<Vec<_>>().join(",");
        let args = server.args.iter().map(|a| quote(a)).collect::<Vec<_>>().join(",");
        let timeout = server.tool_timeout_sec.map(|t| format!(",tool_timeout_sec={t}")).unwrap_or_default();
        // Under approval_policy "never" codex refuses MCP calls unless the server's tools need no approval (ACH-254).
        options.push("-c".into());
        options.push(format!("mcp_servers.{}={{command={},args=[{args}],env={{{env}}},enabled=true{timeout},default_tools_approval_mode=\"approve\"}}", server.name, quote(&server.command)));
    }
    if !spec.writable_roots.is_empty() && sandbox == "workspace-write" {
        let roots = spec.writable_roots.iter().map(|r| quote(r)).collect::<Vec<_>>().join(",");
        options.extend(["-c".into(), format!("sandbox_workspace_write.writable_roots=[{roots}]")]);
    }
    if !spec.model.is_empty() { options.extend(["-m".into(), spec.model.clone()]); }
    if !spec.effort.is_empty() { options.extend(["-c".into(), format!("model_reasoning_effort=\"{}\"", spec.effort)]); }
    if !spec.service_tier.is_empty() { options.extend(["-c".into(), format!("service_tier={}", quote(&spec.service_tier))]); }
    match spec.session_id.as_deref().filter(|s| !s.is_empty()) {
        Some(session) => [vec!["exec".into(), "resume".into()], options, vec![session.to_string(), "-".into()]].concat(),
        None => [vec!["exec".into()], options, vec!["-".into()]].concat(),
    }
}

fn friendly_error(message: &str) -> String {
    static AUTH: OnceLock<Regex> = OnceLock::new();
    let auth = AUTH.get_or_init(|| Regex::new(r"(?i)\b401\b|unauthori[sz]ed|refresh token|sign(ed)? in again|not logged in|log(ged)? in again").unwrap());
    if auth.is_match(message) {
        "Codex is not signed in, or its login expired. Run `codex login` in a terminal, then send the message again.".into()
    } else {
        message.to_string()
    }
}

/// `bash -lc 'npm test'` -> `npm test`
pub fn unwrap_shell(command: &str) -> String {
    static SHELL: OnceLock<Regex> = OnceLock::new();
    let re = SHELL.get_or_init(|| Regex::new(r#"(?s)^(?:/\S*/)?(?:ba|z)?sh\s+-l?c\s+(['"])(.*)(['"])$"#).unwrap());
    match re.captures(command) {
        Some(c) if c[1] == c[3] => c[2].to_string(),
        _ => command.to_string(),
    }
}

/// The thread's running totals from `turn.completed` (codex.ts codexTotals): its input count includes
/// cached input, so the cached part is taken out.
pub fn codex_totals(usage: Option<&Value>) -> TurnUsage {
    let count = |key: &str| usage.and_then(|u| u.get(key)).and_then(Value::as_f64).filter(|n| n.is_finite() && *n > 0.0).map(|n| n as u64).unwrap_or(0);
    let cache_read = count("cached_input_tokens");
    TurnUsage { input_tokens: count("input_tokens").saturating_sub(cache_read), output_tokens: count("output_tokens"), cache_read_tokens: cache_read, cache_write_tokens: count("cache_write_input_tokens") }
}

/// One turn's usage from the thread totals after it (codex.ts codexTurnUsage): (usage, threadUsage).
pub fn codex_turn_usage(totals: TurnUsage, thread: Option<&str>, fresh: bool, previous: Option<&crate::protocol::ThreadUsage>) -> (Option<TurnUsage>, Option<Value>) {
    let Some(thread) = thread else { return (if fresh { Some(totals) } else { None }, None) };
    let thread_usage = json!({ "thread": thread, "usage": totals.to_json() });
    if fresh { return (Some(totals), Some(thread_usage)); }
    match previous.filter(|p| p.thread == thread) {
        None => (None, Some(thread_usage)),
        Some(previous) => (Some(totals.since(&previous.usage).unwrap_or(totals)), Some(thread_usage)),
    }
}

/// A short random key per turn, so item ids from different turns never collide (codex.ts turnKey).
pub(crate) fn turn_key() -> String {
    use std::hash::{BuildHasher, Hasher};
    let mut h = std::collections::hash_map::RandomState::new().build_hasher();
    h.write_u128(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0));
    format!("{:08x}", h.finish() as u32)
}

struct Turn<'a> {
    runner: &'a str,
    out: &'a Out,
    cwd: &'a str,
    key: String,
    thread: Option<String>,
    completed: Option<TurnUsage>,
    last_message: String,
    last_error: String,
    seen_warnings: Vec<String>,
}

impl Turn<'_> {
    fn hook(&self, t: &str, fields: Value) {
        self.out.hook(t, self.runner, fields);
    }

    fn line(&mut self, line: &str) {
        let Ok(event) = serde_json::from_str::<Value>(line) else { return };
        match event.get("type").and_then(Value::as_str).unwrap_or("") {
            "thread.started" => {
                if let Some(id) = event.get("thread_id").and_then(Value::as_str) {
                    self.thread = Some(id.to_string());
                    self.hook("session", json!({ "id": id }));
                }
            }
            t @ ("item.started" | "item.updated" | "item.completed") => {
                let item = event.get("item").cloned().unwrap_or(json!({}));
                self.item(&item, t == "item.completed");
            }
            "turn.completed" => {
                if self.completed.is_none() { self.completed = Some(codex_totals(event.get("usage"))); }
            }
            "turn.failed" => {
                self.last_error = event.get("error").and_then(|e| e.get("message")).and_then(Value::as_str).unwrap_or("Codex turn failed").to_string();
            }
            "error" => {
                let message = event.get("message").and_then(Value::as_str).unwrap_or("");
                if message.to_ascii_lowercase().starts_with("reconnecting") { self.hook("activity", json!({ "text": clip(message, 44) })); } else { self.last_error = message.to_string(); }
            }
            _ => {}
        }
    }

    fn item(&mut self, item: &Value, completed: bool) {
        let id = format!("{}-{}", self.key, item.get("id").and_then(Value::as_str).map(str::to_string).unwrap_or_else(turn_key));
        let status = |ok: bool| if !completed { "running" } else if ok { "ok" } else { "error" };
        let str_of = |k: &str| item.get(k).and_then(Value::as_str).unwrap_or("").to_string();
        let tool_entry = |id: &str, tool: Value| json!({ "entry": { "id": id, "kind": "tool", "text": "", "tool": tool } });
        let clip_output = |output: &str| if output.encode_utf16().count() > 4000 { format!("{}\n...", String::from_utf16_lossy(&output.encode_utf16().take(4000).collect::<Vec<_>>())) } else { output.to_string() };
        match item.get("type").and_then(Value::as_str).unwrap_or("") {
            "agent_message" => {
                let text = str_of("text");
                if completed && !text.trim().is_empty() {
                    self.last_message = text.clone();
                    self.hook("entry", json!({ "entry": { "id": id, "kind": "agent", "text": text } }));
                }
            }
            "reasoning" => {
                static HEADING: OnceLock<Regex> = OnceLock::new();
                let re = HEADING.get_or_init(|| Regex::new(r"\*\*(.+?)\*\*").unwrap());
                let text = str_of("text");
                let heading = re.captures(&text).map(|c| clip(&c[1], 44)).unwrap_or_else(|| "Thinking".into());
                self.hook("activity", json!({ "text": heading }));
            }
            "command_execution" => {
                let command = unwrap_shell(&str_of("command"));
                let exit = item.get("exit_code");
                let ok = exit.and_then(Value::as_i64) == Some(0) || (exit.map(Value::is_null).unwrap_or(true) && str_of("status") == "completed");
                self.hook("entry", tool_entry(&id, json!({ "name": "Shell", "summary": clip(&command, 160), "detail": command, "output": clip_output(&str_of("aggregated_output")), "status": status(ok) })));
                if !completed {
                    self.hook("activity", json!({ "text": format!("Running {}", clip(&command, 32)) }));
                    let home = std::env::var("HOME").ok();
                    self.hook("touched", json!({ "paths": command_paths(&command, self.cwd, home.as_deref()) }));
                }
            }
            "file_change" => {
                let changes = item.get("changes").and_then(Value::as_array).cloned().unwrap_or_default();
                let path_of = |c: &Value| c.get("path").and_then(Value::as_str).unwrap_or("").to_string();
                let first = changes.first().map(path_of).unwrap_or_default();
                // Array.join writes a missing path as "", a template literal as "undefined" (codex.ts).
                let summary = changes.iter().map(|c| c.get("path").and_then(Value::as_str).unwrap_or("").to_string()).collect::<Vec<_>>().join(", ");
                let detail = changes.iter().map(|c| format!("{}  {}", c.get("kind").and_then(Value::as_str).unwrap_or("update"), c.get("path").and_then(Value::as_str).unwrap_or("undefined"))).collect::<Vec<_>>().join("\n");
                self.hook("entry", tool_entry(&id, json!({ "name": "Edit", "summary": summary, "detail": detail, "status": status(str_of("status") != "failed") })));
                let base = Path::new(&first).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
                self.hook("activity", json!({ "text": format!("Editing {base}") }));
                let paths: Vec<String> = changes.iter().filter_map(|c| c.get("path").and_then(Value::as_str)).filter(|p| !p.is_empty()).map(|p| crate::paths::resolve(self.cwd, p)).collect();
                self.hook("touched", json!({ "paths": paths }));
            }
            "mcp_tool_call" => {
                let server = item.get("server").and_then(Value::as_str).unwrap_or("mcp");
                let tool = item.get("tool").and_then(Value::as_str).unwrap_or("tool");
                let name = format!("{server}.{tool}");
                let args = item.get("arguments").and_then(Value::as_object).cloned().unwrap_or_default();
                let output = tool_result_text(item.get("result").and_then(|r| r.get("content")).unwrap_or(&Value::Null), 4000);
                let mut call = Map::new();
                call.insert("name".into(), json!(name));
                call.insert("summary".into(), json!(mcp_summary(server, tool, &args, &output)));
                call.insert("status".into(), json!(status(str_of("status") != "failed")));
                if !output.is_empty() { call.insert("output".into(), json!(clip_output(&output))); }
                self.hook("entry", tool_entry(&id, Value::Object(call)));
                self.hook("activity", json!({ "text": format!("Using {}", clip(&name, 36)) }));
            }
            "web_search" => {
                self.hook("entry", tool_entry(&id, json!({ "name": "WebSearch", "summary": str_of("query"), "status": status(true) })));
                self.hook("activity", json!({ "text": "Searching the web" }));
            }
            "todo_list" => {
                let items = item.get("items").and_then(Value::as_array).cloned().unwrap_or_default();
                let done = items.iter().filter(|t| t.get("completed").and_then(Value::as_bool).unwrap_or(false)).count();
                let detail = items.iter().map(|t| format!("{} {}", if t.get("completed").and_then(Value::as_bool).unwrap_or(false) { "[x]" } else { "[ ]" }, t.get("text").and_then(Value::as_str).unwrap_or(""))).collect::<Vec<_>>().join("\n");
                self.hook("entry", tool_entry(&format!("{}-plan", self.key), json!({ "name": "Plan", "summary": format!("{done}/{} steps done", items.len()), "detail": detail, "status": "ok" })));
            }
            "error" => {
                let message = str_of("message");
                if completed && !message.is_empty() && !self.seen_warnings.contains(&message) {
                    self.seen_warnings.push(message.clone());
                    self.hook("entry", json!({ "entry": { "id": id, "kind": "system", "text": clip(&message, 300) } }));
                }
            }
            _ => {}
        }
    }
}

/// How the manager stops a turn: an interrupt (SIGINT, codex.ts interrupt) or closing the runner
/// (SIGTERM, codex.ts dispose). Either way SIGKILL follows after 4 s, and the turn ends stopped.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Stop {
    Interrupt,
    Close,
}

/// Runs one turn to its end and reports `turnEnd`. `stop` asks it to stop (see Stop).
pub async fn run_turn(runner: String, spec: TurnSpec, out: Out, mut interrupt: mpsc::Receiver<Stop>) {
    let end = |result: Value| out.hook("turnEnd", &runner, json!({ "result": result }));
    if spec.bin.is_empty() {
        end(json!({ "ok": false, "summary": "", "error": "The Codex CLI was not found on this machine. Install it with `npm i -g @openai/codex`." }));
        return;
    }
    // Codex reads the files when the turn starts; one that is gone would fail the whole turn.
    let images: Vec<String> = spec.images.iter().map(|i| i.path.clone()).filter(|p| Path::new(p).exists()).collect();
    let args = codex_args(&spec, &images);
    let mut command = Command::new(&spec.bin);
    command.args(&args).current_dir(&spec.cwd).env_clear().envs(&spec.env).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(err) => {
            end(json!({ "ok": false, "summary": "", "error": friendly_error(&err.to_string()) }));
            return;
        }
    };
    out.hook("processStarted", &runner, json!({ "pid": child.id().unwrap_or(0), "longLived": false }));
    out.hook("activity", &runner, json!({ "text": "Thinking" }));
    if let Some(mut stdin) = child.stdin.take() {
        let prompt = spec.prompt.clone();
        tokio::spawn(async move {
            let _ = stdin.write_all(prompt.as_bytes()).await;
            let _ = stdin.shutdown().await;
        });
    }
    let mut lines = BufReader::new(child.stdout.take().expect("stdout piped")).lines();
    let mut stderr = child.stderr.take().expect("stderr piped");
    let stderr_tail = tokio::spawn(async move {
        let mut all = Vec::new();
        let _ = stderr.read_to_end(&mut all).await;
        let text = String::from_utf8_lossy(&all).into_owned();
        let start = text.len().saturating_sub(3000);
        text[text.char_indices().map(|(i, _)| i).find(|&i| i >= start).unwrap_or(text.len())..].to_string()
    });
    let fresh = spec.session_id.as_deref().map(str::is_empty).unwrap_or(true);
    let mut turn = Turn { runner: &runner, out: &out, cwd: &spec.cwd, key: turn_key(), thread: spec.session_id.clone().filter(|s| !s.is_empty()), completed: None, last_message: String::new(), last_error: String::new(), seen_warnings: Vec::new() };
    let mut stopping = false;
    let mut kill_at: Option<tokio::time::Instant> = None;
    loop {
        let deadline = kill_at.unwrap_or_else(|| tokio::time::Instant::now() + Duration::from_secs(86_400 * 365));
        tokio::select! {
            line = lines.next_line() => match line {
                Ok(Some(line)) => turn.line(&line),
                _ => break,
            },
            Some(how) = interrupt.recv(), if !stopping => {
                stopping = true;
                if let Some(pid) = child.id() { signal(pid, if how == Stop::Close { SIGTERM } else { SIGINT }); }
                kill_at = Some(tokio::time::Instant::now() + Duration::from_secs(4));
            }
            _ = tokio::time::sleep_until(deadline), if kill_at.is_some() => {
                kill_tree(&mut child);
                kill_at = None;
            }
        }
    }
    let status = child.wait().await.ok();
    let tail = stderr_tail.await.unwrap_or_default();
    let result = if stopping {
        json!({ "ok": false, "stopped": true, "summary": "" })
    } else if status.map(|s| s.success()).unwrap_or(false) && turn.completed.is_some() && turn.last_error.is_empty() {
        let (usage, thread_usage) = codex_turn_usage(turn.completed.unwrap(), turn.thread.as_deref(), fresh, spec.previous_thread_usage.as_ref());
        let mut r = Map::new();
        r.insert("ok".into(), json!(true));
        r.insert("summary".into(), json!(turn.last_message));
        if let Some(usage) = usage {
            r.insert("tokens".into(), json!(usage.total()));
            r.insert("usage".into(), usage.to_json());
        }
        if let Some(thread_usage) = thread_usage { r.insert("threadUsage".into(), thread_usage); }
        Value::Object(r)
    } else {
        let relevant: Vec<&str> = tail.split('\n').filter(|l| !l.trim().is_empty() && !l.contains("rmcp::transport") && !l.contains("codex_models_manager")).collect();
        let relevant = clip(&relevant[relevant.len().saturating_sub(4)..].join("\n"), 600);
        let detail = if !turn.last_error.is_empty() { turn.last_error.clone() } else if !relevant.is_empty() { relevant } else {
            match status.and_then(|s| s.code()) {
                Some(0) => "Codex exited without reporting turn completion.".into(),
                Some(code) => format!("codex exited with code {code}"),
                None => "codex exited with a signal".into(),
            }
        };
        json!({ "ok": false, "summary": "", "error": friendly_error(&detail) })
    };
    end(result);
}

const SIGINT: i32 = 2;
pub(crate) const SIGTERM: i32 = 15;

#[cfg(unix)]
pub(crate) fn signal(pid: u32, sig: i32) {
    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    unsafe { kill(pid as i32, sig); }
}

#[cfg(not(unix))]
pub(crate) fn signal(_pid: u32, _sig: i32) {}

/// Ends an engine CLI that would not stop. On Windows, every process under it too: a CLI started
/// through a `.cmd` shim is cmd.exe with node.exe under it, TerminateProcess ends cmd.exe alone, and
/// node.exe kept the CLI's stdout open, so the turn never ended (ACH-601). The tree goes first, while
/// cmd.exe is still there to name it. On Unix, the CLI alone, as before.
pub(crate) fn kill_tree(child: &mut tokio::process::Child) {
    #[cfg(windows)]
    if let Some(pid) = child.id() {
        let _ = std::process::Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    let _ = child.start_kill();
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{McpServer, ThreadUsage};

    fn spec() -> TurnSpec {
        TurnSpec { engine: "codex".into(), autonomy: "edits".into(), ..Default::default() }
    }

    /// ACH-560: agentHome.test.ts "Codex with no project can write to every project in workspace-write mode".
    #[test]
    fn ach560_no_project_codex_writes_to_every_project() {
        let mut s = spec();
        s.writable_roots = vec!["/work/web".into(), "/work/api".into()];
        assert!(codex_args(&s, &[]).contains(&r#"sandbox_workspace_write.writable_roots=["/work/web","/work/api"]"#.to_string()));
        s.autonomy = "full".into();
        assert!(!codex_args(&s, &[]).iter().any(|a| a.contains("writable_roots")), "full access has no sandbox to widen");
        assert!(!codex_args(&spec(), &[]).iter().any(|a| a.contains("writable_roots")), "a project agent is unchanged");
    }

    #[test]
    fn args_for_a_new_thread_and_a_resumed_one() {
        let mut s = spec();
        s.model = "gpt-6".into();
        s.effort = "high".into();
        s.service_tier = "priority".into();
        s.writable_roots = vec!["/r/.git".into()];
        let mut env = Map::new();
        env.insert("PODCODE_TOKEN".into(), json!("t\"k"));
        s.mcp_servers = vec![McpServer { name: "podcode".into(), command: "/bin/node".into(), args: vec!["mcp.js".into()], env, tool_timeout_sec: Some(340) }];
        assert_eq!(codex_args(&s, &["/i/a.png".into()]), vec![
            "exec", "--json", "--image=/i/a.png", "--skip-git-repo-check", "-c", "sandbox_mode=\"workspace-write\"",
            "-c", r#"mcp_servers.podcode={command="/bin/node",args=["mcp.js"],env={PODCODE_TOKEN="t\"k"},enabled=true,tool_timeout_sec=340,default_tools_approval_mode="approve"}"#,
            "-c", r#"sandbox_workspace_write.writable_roots=["/r/.git"]"#,
            "-m", "gpt-6", "-c", "model_reasoning_effort=\"high\"", "-c", "service_tier=\"priority\"", "-",
        ]);
        s.session_id = Some("th-1".into());
        s.autonomy = "full".into();
        let resumed = codex_args(&s, &[]);
        assert_eq!(&resumed[..2], &["exec", "resume"]);
        assert_eq!(&resumed[resumed.len() - 2..], &["th-1", "-"]);
        assert!(resumed.contains(&"sandbox_mode=\"danger-full-access\"".to_string()));
        assert!(!resumed.iter().any(|a| a.starts_with("sandbox_workspace_write")), "writable roots only with workspace-write");
    }

    #[test]
    fn usage_distinguishes_a_fresh_thread_missing_baseline_and_counter_reset() {
        let usage = |input_tokens, output_tokens, cache_read_tokens| TurnUsage { input_tokens, output_tokens, cache_read_tokens, cache_write_tokens: 0 };
        let totals = json!({"input_tokens":29072, "cached_input_tokens":7168, "cache_write_input_tokens":0, "output_tokens":164, "reasoning_output_tokens":0});
        assert_eq!(codex_totals(Some(&totals)), usage(21904,164,7168));
        assert_eq!(codex_totals(None), usage(0,0,0));
        let first = usage(100,10,1000);
        let later = usage(150,25,3000);
        let start = ThreadUsage { thread:"t1".into(), usage:first };
        let last = ThreadUsage { thread:"t1".into(), usage:later };
        let stored = |u: TurnUsage| Some(json!({"thread":"t1", "usage":u.to_json()}));
        assert_eq!(codex_turn_usage(first,Some("t1"),true,None), (Some(first),stored(first)));
        assert_eq!(codex_turn_usage(first,Some("t2"),true,Some(&last)).0, Some(first));
        assert_eq!(codex_turn_usage(later,Some("t1"),false,Some(&start)).0, Some(usage(50,15,2000)));
        assert_eq!(codex_turn_usage(later,Some("t1"),false,None), (None,stored(later)));
        let other = ThreadUsage { thread:"t0".into(), usage:first };
        assert_eq!(codex_turn_usage(later,Some("t1"),false,Some(&other)), (None,stored(later)));
        assert_eq!(codex_turn_usage(first,Some("t1"),false,Some(&last)).0, Some(first));
    }

    #[test]
    fn shell_unwrapping_totals_and_turn_usage() {
        assert_eq!(unwrap_shell("bash -lc 'npm test'"), "npm test");
        assert_eq!(unwrap_shell("/bin/zsh -c \"ls -la\""), "ls -la");
        assert_eq!(unwrap_shell("bash -lc 'mixed\""), "bash -lc 'mixed\"");
        let totals = codex_totals(Some(&json!({ "input_tokens": 100, "cached_input_tokens": 60, "output_tokens": 9 })));
        assert_eq!(totals, TurnUsage { input_tokens: 40, output_tokens: 9, cache_read_tokens: 60, cache_write_tokens: 0 });
        let (usage, thread) = codex_turn_usage(totals, Some("t1"), true, None);
        assert_eq!(usage, Some(totals));
        assert_eq!(thread.unwrap()["thread"], "t1");
        let earlier = ThreadUsage { thread: "t1".into(), usage: TurnUsage { input_tokens: 10, output_tokens: 1, cache_read_tokens: 20, cache_write_tokens: 0 } };
        assert_eq!(codex_turn_usage(totals, Some("t1"), false, Some(&earlier)).0, Some(TurnUsage { input_tokens: 30, output_tokens: 8, cache_read_tokens: 40, cache_write_tokens: 0 }));
        assert_eq!(codex_turn_usage(totals, Some("t2"), false, Some(&earlier)).0, None, "another thread's totals give no figure");
        assert!(friendly_error("HTTP 401 Unauthorized").contains("codex login"));
    }
}
