//! A dream's one model run under core=rust (ACH-361): server/dream.ts defaultDreamEngine. Each agent
//! dreams on its own engine and account, never another's:
//! - Claude: one turn through the Rust engine host, claudeDreamQuery's spec (no tools, none of the
//!   user's settings, nothing saved), as claudeHostDreamEngine sends it;
//! - Codex: `codex exec --json` in a read-only sandbox at low effort, the prompt on stdin;
//! - OrcaCode: `orcacode -p - --json --read-only --no-session --effort low`;
//! - Antigravity: refused (ACH-142).
//!
//! The CLIs are the ones the core found (presentation.engines). Dropping the run's future (the
//! dreamer's timeout or an abort) kills the child.

use super::models::ModelIo;
use super::runtime::Runtime;
use podcode_core::dreams::{
    self,
    dream::{Model, ModelRequest, ModelResult},
    Error,
};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    future::Future,
    path::Path,
    pin::Pin,
    process::Stdio,
    sync::{Arc, Mutex, Weak},
    time::Duration,
};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

const SYSTEM: &str = "You review coding sessions and reply with one JSON object only. You have no tools.";
pub const ANTIGRAVITY_NO_DREAMS: &str = "Antigravity agents do not dream yet: PodCode has no one-shot agy run for it, and it never sends a dream to another engine's account.";
/// The host query's own bound; the dreamer's timeout (5 minutes) ends it first.
const QUERY_TIMEOUT: Duration = Duration::from_secs(20 * 60);
/// shared/engines.ts ORCACODE_MODEL_SEP.
const ORCACODE_MODEL_SEP: &str = "::";

/// The agents' records as the Store last showed them, by id: engine and model.
pub type Records = Arc<Mutex<HashMap<String, Value>>>;

pub struct EngineModel {
    pub core: Weak<Runtime>,
    pub records: Records,
}

fn fail(message: impl Into<String>) -> Error {
    Error::new(500, message.into())
}

/// shared/engines.ts splitOrcacodeModel.
pub fn split_orcacode_model(value: &str) -> (Option<String>, String) {
    match value.find(ORCACODE_MODEL_SEP) {
        Some(at) if at > 0 => (Some(value[..at].to_string()), value[at + ORCACODE_MODEL_SEP.len()..].to_string()),
        _ => (None, value.to_string()),
    }
}

/// claudeDreamQuery: claudeDreamEngine's options as the engine host's query spec.
pub fn claude_dream_query(model: &str, prompt: &str, cwd: &Path, bin: &str, env: &HashMap<String, String>) -> Value {
    json!({
        "engine": "claude", "bin": bin, "cwd": cwd.to_string_lossy(), "prompt": prompt,
        "env": env,
        "model": model, "effort": "low",
        "kind": "turn", "maxTurns": 1, "persistSession": false, "systemPrompt": SYSTEM, "textPrompt": true,
        "claude": { "tools": [], "settingSources": [], "strictMcpConfig": true },
    })
}

/// The codex arguments (codexDreamEngine).
pub fn codex_args(model: &str) -> Vec<String> {
    let mut args: Vec<String> = ["exec", "--json", "--skip-git-repo-check", "-c", "sandbox_mode=\"read-only\"", "-c", "model_reasoning_effort=\"low\""].iter().map(|s| s.to_string()).collect();
    if !model.is_empty() {
        args.extend(["-m".to_string(), model.to_string()]);
    }
    args.push("-".into());
    args
}

/// The orcacode arguments (orcacodeDreamEngine).
pub fn orcacode_args(model: &str) -> Vec<String> {
    let (provider, model) = split_orcacode_model(model);
    let mut args: Vec<String> = ["-p", "-", "--json", "--read-only", "--no-session", "--effort", "low"].iter().map(|s| s.to_string()).collect();
    if let Some(p) = provider.filter(|p| !p.is_empty()) {
        args.extend(["--provider".to_string(), p]);
    }
    if !model.is_empty() {
        args.extend(["--model".to_string(), model]);
    }
    args
}

/// One stdout line of a codex run: its agent message, or its token count.
pub fn codex_line(line: &str, text: &mut String, tokens: &mut Option<u64>) {
    let Ok(event) = serde_json::from_str::<Value>(line) else { return };
    if event["type"] == "item.completed" && event["item"]["type"] == "agent_message" {
        if let Some(t) = event["item"]["text"].as_str().filter(|t| !t.is_empty()) {
            *text = t.to_string();
        }
    }
    if event["type"] == "turn.completed" && event["usage"].is_object() {
        let n = |k: &str| event["usage"][k].as_u64().unwrap_or(0);
        *tokens = Some(n("input_tokens") + n("output_tokens"));
    }
}

/// One stdout line of an orcacode run: its message, or its usage.
pub fn orcacode_line(line: &str, text: &mut String, tokens: &mut Option<u64>, cost: &mut Option<f64>) {
    let Ok(event) = serde_json::from_str::<Value>(line) else { return };
    if matches!(event["type"].as_str(), Some("result" | "assistant")) {
        if let Some(m) = event["message"].as_str().filter(|m| !podcode_core::js::trim(m).is_empty()) {
            *text = m.to_string();
        }
    }
    if event["type"] == "summary" && event["usage"].is_object() {
        let u = &event["usage"];
        let n = |k: &str| u[k].as_u64().unwrap_or(0);
        let sum = n("inputTokens") + n("outputTokens") + n("cacheReadTokens") + n("cacheCreateTokens");
        *tokens = (sum > 0).then_some(sum);
        *cost = u["cost"].as_f64();
    }
}

/// A CLI run with the prompt on stdin: its last message, or why not (stderr's last 2000 characters,
/// clipped to 300, or the exit code).
async fn cli(name: &str, bin: &str, args: &[String], cwd: &Path, prompt: &str, orcacode: bool) -> dreams::Result<ModelResult> {
    let mut command = tokio::process::Command::new(bin);
    command.args(args).current_dir(cwd).env("NO_COLOR", "1").stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    let mut child = command.spawn().map_err(|e| fail(e.to_string()))?;
    let mut stdin = child.stdin.take().expect("piped");
    let stdout = child.stdout.take().expect("piped");
    let mut stderr = child.stderr.take().expect("piped");
    let prompt = prompt.to_string();
    let writer = tokio::spawn(async move {
        let _ = stdin.write_all(prompt.as_bytes()).await;
    });
    let err_reader = tokio::spawn(async move {
        let mut all = Vec::new();
        let _ = stderr.read_to_end(&mut all).await;
        let text = String::from_utf8_lossy(&all).into_owned();
        let units: Vec<u16> = text.encode_utf16().collect();
        String::from_utf16_lossy(&units[units.len().saturating_sub(2000)..])
    });
    let (mut text, mut tokens, mut cost) = (String::new(), None, None);
    let mut lines = BufReader::new(stdout).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        if orcacode {
            orcacode_line(&line, &mut text, &mut tokens, &mut cost);
        } else {
            codex_line(&line, &mut text, &mut tokens);
        }
    }
    let status = child.wait().await.map_err(|e| fail(e.to_string()))?;
    let _ = writer.await;
    let stderr = err_reader.await.unwrap_or_default();
    if status.code() != Some(0) || text.is_empty() {
        let code = status.code().map(|c| c.to_string()).unwrap_or_else(|| "null".into());
        let why = if stderr.is_empty() { format!("{name} exited with code {code}") } else { stderr };
        return Err(fail(dreams::clip(&why, 300, "...")));
    }
    Ok(ModelResult { text, tokens, cost_usd: cost })
}

async fn claude(bin: Option<&str>, model: &str, prompt: &str, cwd: &Path) -> dreams::Result<ModelResult> {
    let bin = bin.ok_or_else(|| fail("The Claude Code CLI was not found on this machine."))?;
    let io = ModelIo::ambient();
    // Variables that are not UTF-8 are left out (std::env::vars would panic on them).
    let env: HashMap<String, String> = std::env::vars_os().filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?))).collect();
    let answer = io.query(claude_dream_query(model, prompt, cwd, bin, &env), QUERY_TIMEOUT).await.map_err(fail)?;
    if answer["ok"] != true {
        return Err(fail(answer["error"].as_str().map(String::from).unwrap_or_else(|| "Claude ended without a reply.".into())));
    }
    let u = &answer["usage"];
    let n = |k: &str| u[k].as_u64().unwrap_or(0);
    let sum = n("inputTokens") + n("outputTokens") + n("cacheReadTokens") + n("cacheWriteTokens");
    Ok(ModelResult { text: answer["text"].as_str().unwrap_or("").to_string(), tokens: (sum > 0).then_some(sum), cost_usd: answer["costUsd"].as_f64() })
}

impl Model for EngineModel {
    fn run<'a>(&'a self, request: ModelRequest<'a>) -> Pin<Box<dyn Future<Output = dreams::Result<ModelResult>> + Send + 'a>> {
        Box::pin(async move {
            let record = self.records.lock().unwrap().get(&request.agent.id).cloned().unwrap_or(Value::Null);
            let engine = record["engine"].as_str().unwrap_or("claude").to_string();
            let model = record["model"].as_str().unwrap_or("").to_string();
            let core = self.core.upgrade().ok_or_else(|| Error::new(503, "The core is stopping."))?;
            let engines = core.presentation.engines().await.clone();
            let bin = engines[engine.as_str()]["path"].as_str().map(String::from);
            match engine.as_str() {
                "codex" => cli("codex", bin.as_deref().ok_or_else(|| fail("The Codex CLI was not found on this machine."))?, &codex_args(&model), &request.cwd, &request.prompt, false).await,
                "orcacode" => cli("orcacode", bin.as_deref().ok_or_else(|| fail("The OrcaCode CLI was not found on this machine."))?, &orcacode_args(&model), &request.cwd, &request.prompt, true).await,
                "antigravity" => Err(fail(ANTIGRAVITY_NO_DREAMS)),
                _ => claude(bin.as_deref(), &model, &request.prompt, &request.cwd).await,
            }
        })
    }
}

#[cfg(test)]
#[path = "dream_model_tests.rs"]
mod tests;
