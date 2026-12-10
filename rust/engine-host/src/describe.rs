//! A port of server/agents/describe.ts (and the comms-name helpers in shared/commsTools.ts): raw tool
//! calls as short human text for transcript rows, activity lines and approval cards. It must read
//! exactly as the TypeScript does, so tests compare it with tests/fixtures/engines/describe-golden.json,
//! which the TypeScript functions produce (tests/engineDescribe.test.ts).
//!
//! JavaScript semantics kept on purpose: lengths and cuts count UTF-16 code units (`String.length`),
//! `\s+` collapses whitespace, and JSON goes out in the input's own key order.
//!
//! podcode-core compiles this same file (`podcode_core::describe`, for the Claude policy's approval
//! cards, ACH-392), so it may use only serde_json and std.

#![allow(dead_code)] // toolActivity, toolDetail and approvalTitle serve the Claude adapter (R10 part B)

use regex::Regex;
use serde_json::{json, Value};
use std::sync::OnceLock;

pub const COMMS_SERVER: &str = "podcode";
pub const LEGACY_COMMS_SERVER: &str = "agentscode";

type Input = serde_json::Map<String, Value>;

fn s<'a>(input: &'a Input, key: &str) -> &'a str {
    input.get(key).and_then(Value::as_str).unwrap_or("")
}

fn str_of(v: Option<&Value>) -> &str {
    v.and_then(Value::as_str).unwrap_or("")
}

/// JavaScript's notion of whitespace for `\s` and `trim()`.
fn js_space(c: char) -> bool {
    c.is_whitespace() || c == '\u{feff}'
}

/// `text.replace(/\s+/g, ' ').trim()`
fn flatten(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut in_space = false;
    for c in text.chars() {
        if js_space(c) {
            if !in_space {
                out.push(' ');
                in_space = true;
            }
        } else {
            out.push(c);
            in_space = false;
        }
    }
    out.trim_matches(js_space).to_string()
}

pub(crate) fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

/// `text.slice(0, n)` by UTF-16 code units (a cut through a surrogate pair drops the half).
pub(crate) fn utf16_prefix(text: &str, n: usize) -> String {
    let units: Vec<u16> = text.encode_utf16().take(n).collect();
    String::from_utf16_lossy(&units).trim_end_matches('\u{fffd}').to_string()
}

pub fn clip(text: &str, max: usize) -> String {
    let flat = flatten(text);
    if utf16_len(&flat) > max {
        format!("{}...", utf16_prefix(&flat, max.saturating_sub(1)))
    } else {
        flat
    }
}

pub fn relativize(text: &str, cwd: Option<&str>) -> String {
    match cwd {
        None | Some("") | Some("/") => text.to_string(),
        Some(cwd) => text.split(&format!("{cwd}/")).collect::<Vec<_>>().join("").split(cwd).collect::<Vec<_>>().join("."),
    }
}

/// Node's `path.basename`, or the text itself when that is empty.
fn base(p: &str) -> String {
    let trimmed = p.trim_end_matches('/');
    let name = trimmed.rsplit('/').next().unwrap_or("");
    if name.is_empty() { p.to_string() } else { name.to_string() }
}

fn file_path_of(input: &Input) -> &str {
    let p = s(input, "file_path");
    if !p.is_empty() { return p; }
    let p = s(input, "path");
    if !p.is_empty() { return p; }
    s(input, "notebook_path")
}

fn json(input: &Input) -> String {
    serde_json::to_string(input).unwrap_or_default()
}

fn json_pretty(input: &Input) -> String {
    serde_json::to_string_pretty(input).unwrap_or_default()
}

// ---- comms names (shared/commsTools.ts) --------------------------------------------------------------

pub fn is_comms_server(server: &str) -> bool {
    server == COMMS_SERVER || server == LEGACY_COMMS_SERVER
}

/// The bare tool name of a team tool call ("send_message"), or None for any other tool.
pub fn comms_tool(name: &str) -> Option<&str> {
    for server in [COMMS_SERVER, LEGACY_COMMS_SERVER] {
        if let Some(rest) = name.strip_prefix(&format!("mcp__{server}__")) { return Some(rest); }
        if let Some(rest) = name.strip_prefix(&format!("{server}.")) { return Some(rest); }
    }
    None
}

pub fn current_comms_name(name: &str) -> String {
    match comms_tool(name) {
        Some(tool) => format!("mcp__{COMMS_SERVER}__{tool}"),
        None => name.to_string(),
    }
}

// ---- describe.ts --------------------------------------------------------------------------------------

pub fn tool_activity(name: &str, input: &Input) -> String {
    match name {
        "Read" => format!("Reading {}", base(file_path_of(input))),
        "Edit" | "MultiEdit" | "NotebookEdit" => format!("Editing {}", base(file_path_of(input))),
        "Write" => format!("Writing {}", base(file_path_of(input))),
        "Bash" => {
            if !s(input, "description").is_empty() { clip(s(input, "description"), 40) } else { format!("Running {}", clip(s(input, "command"), 32)) }
        }
        "Grep" => format!("Searching \"{}\"", clip(s(input, "pattern"), 24)),
        "Glob" => format!("Looking for {}", clip(s(input, "pattern"), 28)),
        "WebFetch" => "Reading the web".into(),
        "WebSearch" => "Searching the web".into(),
        "Task" | "Agent" => format!("Delegating: {}", clip(s(input, "description"), 30)),
        "TodoWrite" => "Updating the plan".into(),
        "AskUserQuestion" => "Has a question".into(),
        "ExitPlanMode" => "Plan ready".into(),
        _ => format!("Using {}", name.strip_prefix("mcp__").unwrap_or(name).replace("__", " ")),
    }
}

pub fn browser_summary(op: &str, input: &Input) -> String {
    match op {
        "open" => {
            let url = s(input, "url");
            let url = url.strip_prefix("https://").or_else(|| url.strip_prefix("http://")).unwrap_or(url);
            clip(url, 120)
        }
        "click" => s(input, "ref").to_string(),
        "type" => {
            let submit = input.get("submit").map(truthy).unwrap_or(false);
            clip(&format!("{} \"{}\"{}", s(input, "ref"), s(input, "text"), if submit { " and Enter" } else { "" }), 120)
        }
        "press" => s(input, "key").to_string(),
        "eval" => clip(s(input, "expression"), 120),
        _ => s(input, "tab_id").to_string(),
    }
}

/// JavaScript truthiness of a JSON value.
fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().map(|f| f != 0.0 && !f.is_nan()).unwrap_or(true),
        Value::String(text) => !text.is_empty(),
        _ => true,
    }
}

pub fn tool_summary(raw: &str, input: &Input, cwd: Option<&str>) -> String {
    let name = current_comms_name(raw);
    if let Some(op) = comms_tool(&name).and_then(|t| t.strip_prefix("browser_")) {
        if !op.is_empty() && op.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
            return browser_summary(op, input);
        }
    }
    let comms = |tool: &str| format!("mcp__{COMMS_SERVER}__{tool}");
    match name.as_str() {
        "Bash" => clip(&relativize(s(input, "command"), cwd), 160),
        "Read" | "Edit" | "MultiEdit" | "Write" | "NotebookEdit" => relativize(file_path_of(input), cwd),
        "Grep" => {
            let in_path = if input.get("path").map(truthy).unwrap_or(false) { format!("  in {}", relativize(s(input, "path"), cwd)) } else { String::new() };
            format!("{}{}", s(input, "pattern"), in_path)
        }
        "Glob" => s(input, "pattern").to_string(),
        "WebFetch" => s(input, "url").to_string(),
        "WebSearch" => s(input, "query").to_string(),
        "Task" | "Agent" => s(input, "description").to_string(),
        "TodoWrite" => {
            let todos = input.get("todos").and_then(Value::as_array).cloned().unwrap_or_default();
            let done = todos.iter().filter(|t| t.get("status").and_then(Value::as_str) == Some("completed")).count();
            format!("{done}/{} steps done", todos.len())
        }
        n if n == comms("post_to_channel") => clip(&format!("{}: {}", s(input, "channel"), flatten_spaces(s(input, "text"))), 160),
        n if n == comms("read_channel") => s(input, "channel").to_string(),
        n if n == comms("remember") => clip(&format!("Remembered: {}", s(input, "text")), 160),
        n if n == comms("forget") => {
            let what = if s(input, "text").is_empty() { s(input, "id") } else { s(input, "text") };
            clip(&format!("Forgot: {what}"), 160)
        }
        n if n == comms("note_add") => clip(&format!("Note for {}: {}", s(input, "project"), s(input, "title")), 160),
        n if n == comms("decision_add") => {
            let replaces = if input.get("replaces").map(truthy).unwrap_or(false) { format!(" (replaces {})", s(input, "replaces")) } else { String::new() };
            clip(&format!("Decision for {}: {}{replaces}", s(input, "project"), s(input, "title")), 160)
        }
        n if n == comms("ref_get") => s(input, "id").to_string(),
        n if n == comms("ref_search") => {
            let project = if input.get("project").map(truthy).unwrap_or(false) { format!(" in {}", s(input, "project")) } else { String::new() };
            clip(&format!("{}{project}", s(input, "query")), 160)
        }
        _ => clip(&json(input), 160),
    }
}

/// `text.replace(/\s+/g, ' ')` without the trim.
fn flatten_spaces(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut in_space = false;
    for c in text.chars() {
        if js_space(c) {
            if !in_space { out.push(' '); }
            in_space = true;
        } else {
            out.push(c);
            in_space = false;
        }
    }
    out
}

fn diff_lines(old: &str, new: &str) -> String {
    old.split('\n').map(|l| format!("- {l}")).chain(new.split('\n').map(|l| format!("+ {l}"))).collect::<Vec<_>>().join("\n")
}

pub fn tool_detail(name: &str, input: &Input, cwd: Option<&str>) -> String {
    match name {
        "Bash" => {
            let mut parts = vec![relativize(s(input, "command"), cwd)];
            if !s(input, "description").is_empty() { parts.push(format!("# {}", s(input, "description"))); }
            parts.into_iter().filter(|p| !p.is_empty()).collect::<Vec<_>>().join("\n")
        }
        "Edit" => diff_lines(s(input, "old_string"), s(input, "new_string")),
        "MultiEdit" => {
            let edits = input.get("edits").and_then(Value::as_array).cloned().unwrap_or_default();
            edits.iter().map(|e| diff_lines(str_of(e.get("old_string")), str_of(e.get("new_string")))).collect::<Vec<_>>().join("\n...\n")
        }
        "Write" => {
            let lines: Vec<&str> = s(input, "content").split('\n').collect();
            let head = lines.iter().take(40).cloned().collect::<Vec<_>>().join("\n");
            if lines.len() > 40 { format!("{head}\n... ({} more lines)", lines.len() - 40) } else { head }
        }
        "TodoWrite" => {
            let todos = input.get("todos").and_then(Value::as_array).cloned().unwrap_or_default();
            todos.iter().map(|t| {
                let mark = match t.get("status").and_then(Value::as_str) { Some("completed") => "[x]", Some("in_progress") => "[>]", _ => "[ ]" };
                format!("{mark} {}", str_of(t.get("content")))
            }).collect::<Vec<_>>().join("\n")
        }
        "Task" | "Agent" => s(input, "prompt").to_string(),
        _ => json_pretty(input),
    }
}

/// `new URL(text).host`, for http(s) addresses; None where `new URL` would throw.
fn url_host(text: &str) -> Option<String> {
    let (scheme, rest) = text.split_once("://")?;
    if scheme.is_empty() || !scheme.chars().all(|c| c.is_ascii_alphanumeric() || "+-.".contains(c)) { return None; }
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host = authority.rsplit('@').next().unwrap_or("");
    if host.is_empty() { return None; }
    Some(host.to_ascii_lowercase())
}

pub fn approval_title(name: &str, input: &Input, cwd: Option<&str>) -> String {
    match name {
        "Bash" => {
            let command = relativize(s(input, "command"), cwd).trim_matches(js_space).to_string();
            if utf16_len(&command) <= 40 || s(input, "description").is_empty() {
                format!("Run {}?", clip(&command, 40))
            } else {
                format!("{}?", clip(s(input, "description"), 44))
            }
        }
        "Edit" | "MultiEdit" | "NotebookEdit" => format!("Edit {}?", base(file_path_of(input))),
        "Write" => format!("Write {}?", base(file_path_of(input))),
        "WebFetch" => match url_host(s(input, "url")) { Some(host) => format!("Fetch {host}?"), None => "Fetch a web page?".into() },
        "WebSearch" => format!("Search the web for \"{}\"?", clip(s(input, "query"), 32)),
        _ => format!("Use {}?", name.strip_prefix("mcp__").unwrap_or(name).replace("__", " ")),
    }
}

pub fn result_summary(name: &str, output: &str) -> Option<String> {
    if current_comms_name(name) != format!("mcp__{COMMS_SERVER}__forget") { return None; }
    let parsed: Value = serde_json::from_str(output).ok()?;
    let text = parsed.get("forgot")?.get("text")?.as_str()?;
    Some(clip(&format!("Forgot: {text}"), 160))
}

pub fn mcp_summary(server: &str, tool: &str, args: &Input, output: &str) -> String {
    let name = current_comms_name(&format!("mcp__{server}__{tool}"));
    if is_comms_server(server) {
        if let Some(op) = tool.strip_prefix("browser_") { return browser_summary(op, args); }
    }
    if !is_comms_server(server) || (tool != "remember" && tool != "forget") { return format!("{server}.{tool}"); }
    let summary = result_summary(&name, output).unwrap_or_else(|| tool_summary(&name, args, None));
    let bare = summary.strip_prefix("Remembered:").or_else(|| summary.strip_prefix("Forgot:"));
    if bare.map(|rest| rest.trim_matches(js_space).is_empty()).unwrap_or(false) { format!("{server}.{tool}") } else { summary }
}

pub fn tool_result_text(content: &Value, max: usize) -> String {
    let text = match content {
        Value::String(text) => text.clone(),
        Value::Array(blocks) => blocks.iter().map(|b| match b.get("type").and_then(Value::as_str) {
            Some("text") => str_of(b.get("text")).to_string(),
            Some("image") => "[image]".to_string(),
            _ => String::new(),
        }).collect::<Vec<_>>().join("\n"),
        _ => String::new(),
    };
    let len = utf16_len(&text);
    if len > max { format!("{}\n... ({} more characters)", utf16_prefix(&text, max), len - max) } else { text }
}


/// antigravity.ts normalizeAntigravityTool: agy's tool names and inputs as PodCode names them. Here
/// (not agy.rs) so the core's approval policy reads agy's requests with the same mapping (ACH-346).
pub fn normalize_agy_tool(name: &str, input: &Input) -> (String, Input) {
    static MCP: OnceLock<Regex> = OnceLock::new();
    let mcp = MCP.get_or_init(|| Regex::new(r"^mcp_([^_]+)_(.+)$").unwrap());
    if let Some(c) = mcp.captures(name) { return (format!("mcp__{}__{}", &c[1], &c[2]), input.clone()); }
    let pick = |pairs: &[(&str, &str)]| -> Input { pairs.iter().map(|(to, from)| ((*to).to_string(), json!(s(input, from)))).collect() };
    match name {
        "read_file" => ("Read".into(), pick(&[("file_path", "Path")])),
        "write_file" => ("Write".into(), pick(&[("file_path", "Path"), ("content", "Content")])),
        "edit_file" => ("Edit".into(), pick(&[("file_path", "Path"), ("old_string", "Target"), ("new_string", "Replacement")])),
        "run_command" => ("Bash".into(), pick(&[("command", "CommandLine")])),
        "search_web" => ("WebSearch".into(), pick(&[("query", "query")])),
        "invoke_subagent" => {
            let mut out = Input::new();
            out.insert("description".into(), json!(if s(input, "TypeName").is_empty() { "subagent" } else { s(input, "TypeName") }));
            out.insert("prompt".into(), json!(s(input, "Prompt")));
            ("Agent".into(), out)
        }
        other => (other.to_string(), input.clone()),
    }
}


/// OrcaCode's inputs: the named fields set on `input` in order.
fn orca_obj(input: &mut Input, pairs: &[(&str, Value)]) {
    for (k, v) in pairs { input.insert((*k).into(), v.clone()); }
}

/// orcacode.ts normalizeTool (here, not orcacode.rs, so the core's approval policy maps OrcaCode's
/// requests the same way, ACH-416): OrcaCode's tools under Claude Code's names, inputs renamed to match.
pub fn normalize_orcacode_tool(name: &str, input: &Input) -> (String, Input) {
    let mut out = Input::new();
    let named = |n: &str| n.to_string();
    match name {
        "shell" => { orca_obj(&mut out, &[("command", json!(s(input, "command")))]); (named("Bash"), out) }
        "read_file" => { orca_obj(&mut out, &[("file_path", json!(s(input, "path")))]); (named("Read"), out) }
        "write_file" => { orca_obj(&mut out, &[("file_path", json!(s(input, "path"))), ("content", json!(s(input, "content")))]); (named("Write"), out) }
        "edit_file" | "multi_edit" | "apply_patch" => {
            let edits: Vec<Input> = input.get("edits").and_then(Value::as_array).map(|a| a.iter().map(|e| e.as_object().cloned().unwrap_or_default()).collect()).unwrap_or_default();
            if !edits.is_empty() {
                let path = if !s(input, "path").is_empty() { s(input, "path").to_string() } else { s(&edits[0], "path").to_string() };
                let mapped: Vec<Value> = edits.iter().map(|e| json!({ "old_string": s(e, "old"), "new_string": if !s(e, "new").is_empty() { s(e, "new") } else { s(e, "content") } })).collect();
                orca_obj(&mut out, &[("file_path", json!(path)), ("edits", json!(mapped))]);
                return (named("MultiEdit"), out);
            }
            if name == "apply_patch" {
                let patch = if !s(input, "patch").is_empty() { s(input, "patch") } else { s(input, "input") };
                orca_obj(&mut out, &[("file_path", json!(s(input, "path"))), ("old_string", json!("")), ("new_string", json!(patch))]);
                return (named("Edit"), out);
            }
            orca_obj(&mut out, &[("file_path", json!(s(input, "path"))), ("old_string", json!(s(input, "old"))), ("new_string", json!(s(input, "new")))]);
            (named("Edit"), out)
        }
        "grep" => { orca_obj(&mut out, &[("pattern", json!(s(input, "query")))]); if let Some(p) = input.get("path") { out.insert("path".into(), p.clone()); } (named("Grep"), out) }
        "glob" => { orca_obj(&mut out, &[("pattern", json!(s(input, "pattern")))]); if let Some(p) = input.get("path") { out.insert("path".into(), p.clone()); } (named("Glob"), out) }
        "web_fetch" => { orca_obj(&mut out, &[("url", json!(s(input, "url")))]); (named("WebFetch"), out) }
        "web_search" => { orca_obj(&mut out, &[("query", json!(s(input, "query")))]); (named("WebSearch"), out) }
        "subagent" => {
            let description = [s(input, "description"), s(input, "task"), s(input, "name")].into_iter().find(|v| !v.is_empty()).unwrap_or("");
            let prompt = if !s(input, "prompt").is_empty() { s(input, "prompt") } else { s(input, "task") };
            orca_obj(&mut out, &[("description", json!(description)), ("prompt", json!(prompt))]);
            (named("Agent"), out)
        }
        other => (other.to_string(), input.clone()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn golden() -> Value {
        let file = concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fixtures/engines/describe-golden.json");
        serde_json::from_str(&std::fs::read_to_string(file).expect("the golden table (tests/engineDescribe.test.ts writes it)")).unwrap()
    }

    #[test]
    fn matches_the_typescript_golden_table() {
        let g = golden();
        let cwd = g["cwd"].as_str();
        let mut failures = Vec::new();
        for case in g["tools"].as_array().unwrap() {
            let name = case["name"].as_str().unwrap();
            let input = case["input"].as_object().unwrap();
            for (key, got) in [
                ("activity", tool_activity(name, input)),
                ("summary", tool_summary(name, input, cwd)),
                ("detail", tool_detail(name, input, cwd)),
                ("approvalTitle", approval_title(name, input, cwd)),
            ] {
                if case[key].as_str() != Some(got.as_str()) { failures.push(format!("{name}.{key}: want {:?}, got {got:?}", case[key])); }
            }
        }
        for case in g["mcp"].as_array().unwrap() {
            let got = mcp_summary(case["server"].as_str().unwrap(), case["tool"].as_str().unwrap(), case["args"].as_object().unwrap(), case["output"].as_str().unwrap());
            if case["summary"].as_str() != Some(got.as_str()) { failures.push(format!("mcp {}.{}: want {:?}, got {got:?}", case["server"], case["tool"], case["summary"])); }
        }
        for case in g["resultText"].as_array().unwrap() {
            let got = tool_result_text(&case["content"], 4000);
            if case["text"].as_str() != Some(got.as_str()) { failures.push(format!("resultText {:?}: got {got:?}", case["content"])); }
        }
        for case in g["clip"].as_array().unwrap() {
            let got = clip(case["text"].as_str().unwrap(), case["max"].as_u64().unwrap() as usize);
            if case["clipped"].as_str() != Some(got.as_str()) { failures.push(format!("clip {:?}: want {:?}, got {got:?}", case["text"], case["clipped"])); }
        }
        assert!(failures.is_empty(), "{} differences from describe.ts:\n{}", failures.len(), failures.join("\n"));
    }
}
