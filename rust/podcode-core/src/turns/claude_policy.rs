//! PodCode's policy for a Claude session (ACH-392, R11-7b): a port of server/agents/claude.ts's
//! ClaudePolicy and the helpers it calls, for the core's Claude turns. Under core=rust Claude runs in
//! podcode-engines, which passes each of the CLI's `can_use_tool` and `hook_callback` requests up as
//! `control` (docs/rust-migration/runner-protocol.md, "Policy stays with the manager"); the core
//! answers them from here, as external.ts's `control` answers them from ClaudePolicy.
//!
//! - **Which tools** (claudeToolPolicy, superMayUse) and how the session starts (claudeStart's
//!   `claude` object, with the hooks registered as the Agent SDK numbers them).
//! - **The guards before tools**: an edit of the agent's own PodCode files, the user profile or the
//!   push check is denied (ownFileProblem); a shell command that would turn the push check off is
//!   denied (disablesPushGuard, ALL-D9); the SuperAgent's page fetches and credential reads ask the
//!   user every time (ACH-D67). After a tool, mid-turn mail rides in its result (ACH-149).
//! - **canUseTool**: the SuperAgent's reads it may make without asking, questions, plan approval,
//!   Full access, and the user's approval for the rest.
//!
//! It is sans-IO. A request that needs the user comes back as [`Step::Ask`]: the caller shows the
//! request, then calls `finish` with the [`Decision`]. A cancelled request is
//! [`Decision::cancelled`], what TypeScript's approval resolves to when its signal aborts.
//!
//! Paths follow Node's posix `path` and `fs.realpathSync.native` (std::fs::canonicalize); strings
//! follow JavaScript's (`trim`, `String()`, truthiness). Checked against TypeScript by
//! testdata/claude-policy (claude_policy_tests.rs).

use crate::describe::{approval_title, clip, tool_detail};
use crate::dreams::homes::reserved_home_file;
use crate::js::{js_string, trim};
use crate::tool_names::{comms_tools, has_eyes, BROWSER_TOOLS, COMMS_SERVER, EYES_TOOLS, ISSUE_TOOL_ALIASES, SUPER_BROWSER_TOOLS, SUPER_SIDE_COMMS, SUPER_TOOLS};
use crate::turns::whereabouts::resolve;
use regex::Regex;
use serde_json::{json, Map, Value};
use std::path::PathBuf;
use std::sync::{Arc, LazyLock};

// ---- the tools ------------------------------------------------------------------------------------

/// The only built-in tools the SuperAgent has: reading and looking things up.
pub const SUPER_CLAUDE_TOOLS: &[&str] = &["Read", "Grep", "Glob", "WebSearch", "WebFetch"];
/// Named as well, so they are gone even if a setting or plugin brings them back.
pub const SUPER_DISALLOWED_TOOLS: &[&str] = &["Edit", "Write", "MultiEdit", "NotebookEdit", "Bash", "BashOutput", "KillShell", "Agent", "Task", "Skill", "ExitPlanMode"];
/// Claude Code's file-editing tools, and the input that names the file, in claude.ts's order.
const EDIT_TOOLS: &[(&str, &str)] = &[("Write", "file_path"), ("Edit", "file_path"), ("MultiEdit", "file_path"), ("NotebookEdit", "notebook_path")];
/// Credentials in the data folder (ALL-N14): the browser bridge token, the paired machines' device
/// tokens (machines.json, ACH-88) and the devices paired with this Mac (remote.json, ACH-85).
const CREDENTIAL_FILES: &[&str] = &["browser-bridge.token", "machines.json", "remote.json"];

/// claude.ts MODE: autonomy to the CLI's permission mode; anything else has none.
fn permission_mode(autonomy: &str) -> Option<&'static str> {
    match autonomy {
        "readonly" => Some("plan"),
        "ask" => Some("default"),
        "edits" => Some("acceptEdits"),
        "full" => Some("bypassPermissions"),
        _ => None,
    }
}

fn mcp(name: &str) -> String { format!("mcp__{COMMS_SERVER}__{name}") }

/// claudeToolPolicy's answer.
#[derive(Debug, Clone, PartialEq)]
pub struct ToolPolicy {
    pub tools: Option<Vec<String>>,
    pub disallowed_tools: Option<Vec<String>>,
    pub allowed_tools: Option<Vec<String>>,
    pub permission_mode: Option<&'static str>,
    pub strict_mcp_config: bool,
}

/// claudeToolPolicy: the tools and permission mode of a Claude session. Every agent gets its comms
/// tools without a prompt (`comms`: it has a comms token); the SuperAgent gets only
/// SUPER_CLAUDE_TOOLS built in, its own commands (the old goal names too, ACH-D38), the look-only
/// browser tools, no MCP servers of the user's, and Claude's normal mode.
pub fn claude_tool_policy(agent: &Value, comms: bool) -> ToolPolicy {
    let role = field_str(agent, "role");
    if role == "super" {
        let own: Vec<String> = comms_tools()
            .filter(|t| !BROWSER_TOOLS.contains(t))
            .chain(SUPER_BROWSER_TOOLS.iter().copied())
            .chain(SUPER_TOOLS.iter().copied())
            .chain(ISSUE_TOOL_ALIASES.iter().map(|(old, _)| *old))
            .chain(EYES_TOOLS.iter().copied())
            .map(mcp)
            .collect();
        return ToolPolicy {
            tools: Some(strings(SUPER_CLAUDE_TOOLS)),
            disallowed_tools: Some(strings(SUPER_DISALLOWED_TOOLS)),
            allowed_tools: comms.then_some(own),
            permission_mode: Some("default"),
            strict_mcp_config: true,
        };
    }
    let allowed = comms.then(|| comms_tools().chain(if has_eyes(role) { EYES_TOOLS } else { &[] }.iter().copied()).map(mcp).collect());
    ToolPolicy {
        tools: None,
        disallowed_tools: None,
        allowed_tools: allowed,
        permission_mode: permission_mode(field_str(agent, "autonomy")),
        strict_mcp_config: !truthy(agent.get("useMcp")),
    }
}

/// superSideTools: what a side answer of the SuperAgent may call.
pub fn super_side_tools() -> Vec<String> {
    ["Read", "Grep", "Glob"].iter().map(|t| t.to_string()).chain(SUPER_SIDE_COMMS.iter().map(|t| mcp(t))).collect()
}

/// superMayUse: the SuperAgent's read tools and its own MCP tools, nothing else.
pub fn super_may_use(tool: &str) -> bool {
    if SUPER_CLAUDE_TOOLS.contains(&tool) {
        return true;
    }
    let prefix = format!("mcp__{COMMS_SERVER}__");
    tool.starts_with(&prefix)
        && claude_tool_policy(&json!({ "role": "super", "autonomy": "readonly", "useMcp": false }), true).allowed_tools.is_some_and(|a| a.iter().any(|t| t == tool))
}

// ---- paths, as Node's posix path and fs.realpathSync.native ----------------------------------------

/// `path.dirname` of an absolute path.
fn dirname(p: &str) -> String {
    let trimmed = p.trim_end_matches('/');
    match trimmed.rfind('/') {
        None => if p.starts_with('/') { "/".into() } else { ".".into() },
        Some(0) => "/".into(),
        Some(i) => trimmed[..i].to_string(),
    }
}

/// `path.basename`.
fn basename(p: &str) -> String { p.trim_end_matches('/').rsplit('/').next().unwrap_or("").to_string() }

/// `path.join(a, b)` with `a` absolute; the result normalised (no trailing slash is ever asked for).
fn join(a: &str, b: &str) -> String { resolve("/", &format!("{a}/{b}")) }

/// `path.resolve(p)`: against the process's folder when relative.
fn resolve_one(p: &str) -> String {
    if p.starts_with('/') {
        resolve("/", p)
    } else {
        resolve(&std::env::current_dir().map(|d| d.to_string_lossy().into_owned()).unwrap_or_else(|_| "/".into()), p)
    }
}

/// `path.relative(from, to)` for absolute paths.
fn relative(from: &str, to: &str) -> String {
    let (from, to) = (resolve("/", from), resolve("/", to));
    if from == to {
        return String::new();
    }
    let f: Vec<&str> = from.split('/').filter(|s| !s.is_empty()).collect();
    let t: Vec<&str> = to.split('/').filter(|s| !s.is_empty()).collect();
    let common = f.iter().zip(&t).take_while(|(a, b)| a == b).count();
    let mut parts: Vec<&str> = vec![".."; f.len() - common];
    parts.extend(&t[common..]);
    parts.join("/")
}

/// claude.ts `inside`: `file` is `dir` or under it. As TypeScript has it, a child named `..x` is not.
fn inside(dir: &str, file: &str) -> bool {
    let rel = relative(dir, file);
    rel.is_empty() || (!rel.starts_with("..") && !rel.starts_with('/'))
}

/// claude.ts `realpath`: the file through its links; a dangling link's target (it is what a write
/// creates); a missing file under its folder's real path.
fn realpath(file: &str) -> String { realpath_at(file, 0) }

fn realpath_at(file: &str, depth: u32) -> String {
    if let Ok(real) = std::fs::canonicalize(file) {
        return real.to_string_lossy().into_owned();
    }
    if depth < 32 {
        if let Ok(meta) = std::fs::symlink_metadata(file) {
            if meta.file_type().is_symlink() {
                if let Ok(target) = std::fs::read_link(file) {
                    return realpath_at(&resolve(&dirname(file), &target.to_string_lossy()), depth + 1);
                }
            }
        }
    }
    let dir = dirname(file);
    if dir == file { file.to_string() } else { join(&realpath_at(&dir, depth + 1), &basename(file)) }
}

// ---- JavaScript values -------------------------------------------------------------------------------

/// JavaScript truthiness of a field that may be missing.
fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) | Some(Value::Bool(false)) => false,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|x| x != 0.0 && !x.is_nan()),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

/// A string field, or "".
fn field_str<'a>(v: &'a Value, key: &str) -> &'a str { v.get(key).and_then(Value::as_str).unwrap_or("") }

fn strings(list: &[&str]) -> Vec<String> { list.iter().map(|s| s.to_string()).collect() }

/// `typeof x === 'string'`.
fn as_string(v: Option<&Value>) -> Option<&str> { v.and_then(Value::as_str) }

// ---- the guards ---------------------------------------------------------------------------------------

/// The file a Read, Grep or Glob reads (a search: its root, else the folder), resolved; None for any
/// other tool and for an ambiguous spelling, which keeps the normal approval.
fn read_target(tool: &str, input: &Value, cwd: &str, home: &str) -> Option<String> {
    if !["Read", "Grep", "Glob"].contains(&tool) {
        return None;
    }
    let target = if tool == "Read" {
        input.get("file_path")
    } else {
        match input.get("path") {
            None | Some(Value::Null) => None,
            given => given,
        }
    };
    let target = match target {
        Some(v) => v.as_str()?,
        None if tool == "Read" => return None,
        None => cwd,
    };
    if target.is_empty() || target != trim(target) || target.contains('\0') {
        return None;
    }
    // Claude expands home shorthand before reading: do the same before checking the scope.
    let expanded = if target == "~" { home.to_string() } else if let Some(rest) = target.strip_prefix("~/") { join(home, rest) } else { target.to_string() };
    if expanded.starts_with('~') {
        return None;
    }
    Some(realpath(&resolve(cwd, &expanded)))
}

/// bridgeCredentialRead: a read of a credential file, a search whose root holds one, or an alias to
/// one. Checked with the path trimmed, as the CLI may trim it.
fn credential_read(tool: &str, input: &Value, cwd: &str, data_dir: &str, home: &str) -> bool {
    let key = if tool == "Read" { "file_path" } else { "path" };
    let trimmed;
    let input = match input.get(key).and_then(Value::as_str) {
        Some(target) => {
            let mut copy = input.as_object().cloned().unwrap_or_default();
            copy.insert(key.into(), json!(trim(target)));
            trimmed = Value::Object(copy);
            &trimmed
        }
        None => input,
    };
    let Some(file) = read_target(tool, input, cwd, home) else { return false };
    CREDENTIAL_FILES.iter().any(|name| {
        let secret = realpath(&join(data_dir, name));
        file == secret || (tool != "Read" && inside(&file, &secret))
    })
}

/// superReadAllowed: a SuperAgent's read inside one of `roots` that it may make without asking
/// (main session only). Never a credential; a Glob pattern never absolute, `~` or with `..`.
pub fn super_read_allowed(tool: &str, input: &Value, cwd: &str, roots: &[String], data_dir: &str, home: &str) -> bool {
    if tool == "WebSearch" {
        return true;
    }
    let Some(file) = read_target(tool, input, cwd, home) else { return false };
    if credential_read(tool, input, cwd, data_dir, home) {
        return false;
    }
    if tool == "Glob" {
        let pattern = input.get("pattern").and_then(Value::as_str);
        if pattern.is_none_or(|p| p.starts_with('/') || p.starts_with('~') || p.contains("..")) {
            return false;
        }
    }
    roots.iter().any(|root| inside(&realpath(&resolve_one(root)), &file))
}

/// user.md and its proposals, as the data dir names them; matched ignoring ASCII case, as the
/// JavaScript /i (without u) does.
fn profile_file(rel: &str) -> bool {
    matches!(rel.to_ascii_lowercase().as_str(), "user.md" | "user.md.tmp" | "user.proposals.json" | "user.proposals.json.tmp")
}

/// ownFileProblem: why an edit tool may not write this file, or None. The agent's home holds files
/// only PodCode and the user write (reserved_home_file); the user profile two levels above every
/// home changes only through remember and forget; the push check (git-hooks/) only PodCode writes.
pub fn own_file_problem(home: Option<&str>, cwd: &str, tool: &str, input: &Value) -> Option<String> {
    let key = EDIT_TOOLS.iter().find(|(t, _)| *t == tool).map(|(_, k)| *k)?;
    let home = home.filter(|h| !h.is_empty())?;
    let target = as_string(input.get(key)).filter(|t| !t.is_empty())?;
    let file = realpath(&resolve(cwd, target));
    let mut homes = vec![resolve_one(home)];
    let real = realpath(&resolve_one(home));
    if !homes.contains(&real) {
        homes.push(real);
    }
    let own = homes.iter().any(|h| inside(h, &file) && reserved_home_file(&relative(h, &file)));
    if !own && homes.iter().any(|h| profile_file(&relative(&dirname(&dirname(h)), &file))) {
        return Some("That is the user profile, which every agent shares: change it with remember and forget (scope \"user\"), or tell the user in one line what to change there (About you, in PodCode).".into());
    }
    if homes.iter().any(|h| inside(&join(&dirname(&dirname(h)), "git-hooks"), &file)) {
        return Some("That is PodCode's push check, which only PodCode writes. Pushes that overwrite or delete pushed history need the user's approval; push a new commit instead.".into());
    }
    own.then(|| "That file is in your PodCode home, which only PodCode and the user edit: soul.md is the user's standing instructions, and memory changes go through the remember and forget tools. If soul.md should change, suggest the change to the user in one line; do not ask with AskUserQuestion.".into())
}

/// JavaScript's `\s` as a class (js::is_space's set).
const JS_SPACE: &str = r"[\t\n\x0B\x0C\r \x{A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}]";

/// A JavaScript regular expression (no u flag) in Rust's syntax: `\s` is JavaScript's set and `\b`
/// and `\w` are ASCII, as they are there.
fn js_regex(pattern: &str) -> Regex {
    Regex::new(&pattern.replace(r"\s", JS_SPACE).replace(r"\b", r"(?-u:\b)").replace(r"\w", "[A-Za-z0-9_]")).expect("a valid pattern")
}

/// One way to turn the push check off: every pattern in `all` matches, and `unless` does not.
struct PushCheck {
    all: Vec<Regex>,
    unless: Option<Regex>,
    why: &'static str,
}

static PUSH_CHECKS: LazyLock<Vec<PushCheck>> = LazyLock::new(|| {
    let r = js_regex;
    vec![
        PushCheck { all: vec![r(r"\bpush\b[^\n;|&]*\s--no-v|\s--no-v[a-z]*\b[^\n;|&]*\bpush\b")], unless: None, why: "git push --no-verify skips the push check" },
        // /core\.hooksPath/i: ASCII case only, as JavaScript's /i without u.
        PushCheck { all: vec![Regex::new(r"(?i-u:core\.hookspath)").unwrap(), r(r"\bpush\b")], unless: None, why: "changing core.hooksPath turns the push check off" },
        PushCheck { all: vec![r(r"\bsend-pack\b|\bhttp-push\b")], unless: None, why: "git send-pack writes to a remote without the push check" },
        PushCheck { all: vec![r(r"(^|[\s;|&(])/[\w./-]*/git\s+([^\n;|&]*\s)?push\b")], unless: None, why: "running another git by its full path skips the push check" },
        PushCheck { all: vec![r(r"\b(BASH_ENV|ZDOTDIR)=")], unless: None, why: "changing the shell startup that keeps PodCode's git first" },
        PushCheck { all: vec![r(r"git-hooks/(bin|zsh|env\.sh|pre-push|[a-z-]+\b)"), r(r"(>|\b(cp|mv|rm|ln|tee|sed\s+-i|chmod|truncate|install)\b)")], unless: None, why: "changing PodCode's push check files" },
        PushCheck { all: vec![r(r"\benv\s+(-[a-zA-Z]*i\b|--ignore-environment\b)")], unless: None, why: "env -i drops the push check" },
        PushCheck { all: vec![r("PODCODE_PUSH_OVERRIDE=")], unless: Some(r(r"PODCODE_PUSH_OVERRIDE=[a-f0-9]{24}\b")), why: "a made-up push override" },
    ]
});

/// pushGuard.ts disablesPushGuard: why a shell command would turn the push check off, or None.
/// Skipping hooks on a push, pointing git's hooks or config elsewhere, another git, the shell
/// startup, the check's own files, an emptied environment, or a made-up override (ALL-D9).
pub fn disables_push_guard(command: &str) -> Option<&'static str> {
    let text = command.replace("\\\n", " ");
    PUSH_CHECKS
        .iter()
        .find(|c| c.all.iter().all(|re| re.is_match(&text)) && !c.unless.as_ref().is_some_and(|re| re.is_match(&text)))
        .map(|c| c.why)
}

// ---- the policy -----------------------------------------------------------------------------------------

/// What the policy needs from the turn loop (claude.ts's RunnerContext).
pub trait PolicyHost: Send + Sync {
    /// The live agent record (role, autonomy, useMcp, home, name, serviceTier).
    fn agent(&self) -> Value;
    /// The session's working folder.
    fn cwd(&self) -> String;
    /// The extra folders the session may use (RunnerContext.directories).
    fn directories(&self) -> Vec<String>;
    /// PodCode's data folder (config.ts DATA_DIR).
    fn data_dir(&self) -> PathBuf;
    /// The user's home folder (os.homedir), for `~` in a read.
    fn home_dir(&self) -> PathBuf;
    /// Urgent mail for the agent's running turn (ACH-149), or None.
    fn mid_turn_mail(&self) -> Option<String>;
    /// A refused push-check command, for the log (console.warn; ALL-D9 has them logged).
    fn warn(&self, text: &str) { eprintln!("{text}"); }
}

/// The user's answer to an approval (shared/types.ts ApprovalDecision).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Decision {
    pub allow: bool,
    pub message: Option<String>,
    pub answers: Option<Value>,
    pub always: bool,
}

impl Decision {
    /// What TypeScript's approval resolves to when the request is cancelled.
    pub fn cancelled() -> Decision { Decision { allow: false, message: Some("Cancelled.".into()), ..Decision::default() } }

    /// From its JSON form (allow, message, answers, always).
    pub fn from_json(v: &Value) -> Decision {
        Decision {
            allow: truthy(v.get("allow")),
            message: v.get("message").and_then(Value::as_str).map(String::from),
            answers: v.get("answers").filter(|a| !a.is_null()).cloned(),
            always: truthy(v.get("always")),
        }
    }

    /// `decision.message` when it is a non-empty string.
    fn said(&self) -> Option<&str> { self.message.as_deref().filter(|m| !m.is_empty()) }
}

/// The answer to a control request, now or after the user decides.
pub enum Step {
    /// control.result: `Ok` its response, `Err` its error.
    Done(Result<Value, String>),
    /// Ask the user `request` (an ApprovalRequest), then answer with `finish(decision)`.
    Ask { request: Value, finish: Box<dyn FnOnce(Decision) -> Result<Value, String> + Send> },
}

impl std::fmt::Debug for Step {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Step::Done(r) => f.debug_tuple("Done").field(r).finish(),
            Step::Ask { request, .. } => f.debug_struct("Ask").field("request", request).finish_non_exhaustive(),
        }
    }
}

/// The hooks in the order the Agent SDK numbers them (hook_0, hook_1, ...): file guard, push guard
/// and sensitive reads before tools, mid-turn mail after them.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Hook { OwnFiles, PushCheck, SensitiveRead, MidTurnMail }
const HOOKS: [Hook; 4] = [Hook::OwnFiles, Hook::PushCheck, Hook::SensitiveRead, Hook::MidTurnMail];

/// PodCode's policy for one Claude session (claude.ts ClaudePolicy).
pub struct ClaudePolicy {
    host: Arc<dyn PolicyHost>,
}

impl ClaudePolicy {
    pub fn new(host: Arc<dyn PolicyHost>) -> ClaudePolicy { ClaudePolicy { host } }

    fn data_dir(&self) -> String { self.host.data_dir().to_string_lossy().into_owned() }
    fn home(&self) -> String { self.host.home_dir().to_string_lossy().into_owned() }

    /// external.ts hookRegistration(sdkHooks()): each event's matchers and their callback ids.
    pub fn hook_registration() -> Value {
        let edit = EDIT_TOOLS.iter().map(|(t, _)| *t).collect::<Vec<_>>().join("|");
        json!({
            "PreToolUse": [
                { "matcher": edit, "hookCallbackIds": ["hook_0"] },
                { "matcher": "Bash", "hookCallbackIds": ["hook_1"] },
                { "matcher": "Read|Grep|Glob|WebFetch", "hookCallbackIds": ["hook_2"] },
            ],
            "PostToolUse": [{ "hookCallbackIds": ["hook_3"] }],
        })
    }

    /// external.ts claudeStart's `claude` object, in its order: the permission mode, bypass, the
    /// tools (the SuperAgent's lists), the comms tools allowed without a prompt, MCP strictness, the
    /// settings sources, the extra folders, the system prompt, the hooks, and fast mode.
    pub fn claude_start(&self, comms: bool, directories: &[String], append_system_prompt: &str) -> Value {
        let agent = self.host.agent();
        let super_agent = field_str(&agent, "role") == "super";
        let policy = claude_tool_policy(&agent, comms);
        let mut out = Map::new();
        if let Some(mode) = policy.permission_mode {
            out.insert("permissionMode".into(), json!(mode));
        }
        out.insert("allowDangerouslySkipPermissions".into(), json!(field_str(&agent, "autonomy") == "full" && !super_agent));
        if let Some(tools) = policy.tools {
            out.insert("tools".into(), json!(tools));
            out.insert("disallowedTools".into(), json!(policy.disallowed_tools));
        }
        out.insert("allowedTools".into(), json!(policy.allowed_tools.unwrap_or_default()));
        out.insert("strictMcpConfig".into(), json!(policy.strict_mcp_config));
        out.insert("settingSources".into(), json!(["user", "project", "local"]));
        out.insert("additionalDirectories".into(), json!(directories));
        out.insert("appendSystemPrompt".into(), json!(append_system_prompt));
        out.insert("hooks".into(), Self::hook_registration());
        if agent.get("serviceTier").and_then(Value::as_str) == Some("fast") {
            out.insert("settings".into(), json!({ "fastMode": true }));
        }
        Value::Object(out)
    }

    /// external.ts control: one of the CLI's control requests, answered as the Agent SDK would answer
    /// it from ClaudePolicy: can_use_tool through canUseTool, hook_callback through its hook.
    pub fn control(&self, request: &Value) -> Step {
        match request.get("subtype").and_then(Value::as_str) {
            Some("can_use_tool") => {
                let tool_use_id = request.get("tool_use_id").cloned();
                let with_id = move |result: Value| -> Result<Value, String> {
                    let mut out = match result { Value::Object(map) => map, _ => Map::new() };
                    if let Some(id) = tool_use_id { out.insert("toolUseID".into(), id); }
                    Ok(Value::Object(out))
                };
                match self.can_use_tool(request) {
                    Step::Done(Ok(result)) => Step::Done(with_id(result)),
                    Step::Ask { request, finish } => Step::Ask { request, finish: Box::new(move |d| finish(d).and_then(with_id)) },
                    done => done,
                }
            }
            Some("hook_callback") => {
                let id = request.get("callback_id").and_then(Value::as_str).unwrap_or("");
                let hook = id.strip_prefix("hook_").and_then(|n| n.parse::<usize>().ok()).filter(|n| id == format!("hook_{n}")).and_then(|n| HOOKS.get(n).copied());
                match hook {
                    Some(hook) => Step::Done(Ok(self.run_hook(hook, request.get("input").unwrap_or(&Value::Null)))),
                    None => Step::Done(Err(format!("No hook callback found for ID: {}", request.get("callback_id").map(js_string).unwrap_or_else(|| "undefined".into())))),
                }
            }
            _ => Step::Done(Err(format!("Unsupported control request subtype: {}", request.get("subtype").map(js_string).unwrap_or_else(|| "undefined".into())))),
        }
    }

    fn run_hook(&self, hook: Hook, input: &Value) -> Value {
        let event = field_str(input, "hook_event_name");
        let tool = field_str(input, "tool_name");
        let tool_input = match input.get("tool_input") { None | Some(Value::Null) => json!({}), Some(v) => v.clone() };
        let pre = |decision: &str, reason: &str| json!({ "hookSpecificOutput": { "hookEventName": "PreToolUse", "permissionDecision": decision, "permissionDecisionReason": reason } });
        match hook {
            Hook::OwnFiles => {
                if event != "PreToolUse" {
                    return json!({});
                }
                let agent = self.host.agent();
                match own_file_problem(agent.get("home").and_then(Value::as_str), &self.host.cwd(), tool, &tool_input) {
                    Some(problem) => pre("deny", &problem),
                    None => json!({}),
                }
            }
            Hook::PushCheck => {
                if event != "PreToolUse" || tool != "Bash" {
                    return json!({});
                }
                let command = match input.get("tool_input").and_then(|t| t.get("command")) { None | Some(Value::Null) => String::new(), Some(v) => js_string(v) };
                let Some(problem) = disables_push_guard(&command) else { return json!({}) };
                let agent = self.host.agent();
                self.host.warn(&format!("[push-guard] refused for {}: {problem}: {}", agent.get("name").map(js_string).unwrap_or_else(|| "undefined".into()), utf16_prefix(&command, 200)));
                pre("deny", &format!("PodCode refused this: {problem}. Pushes that overwrite or delete pushed history need the user's approval; push a new commit instead."))
            }
            Hook::SensitiveRead => {
                if event != "PreToolUse" || field_str(&self.host.agent(), "role") != "super" {
                    return json!({});
                }
                let sensitive = tool == "WebFetch" || credential_read(tool, &tool_input, &self.host.cwd(), &self.data_dir(), &self.home());
                if sensitive { pre("ask", "ACH-D67: page fetches and credential reads require the user on each call.") } else { json!({}) }
            }
            Hook::MidTurnMail => {
                if event != "PostToolUse" || truthy(input.get("agent_id")) {
                    return json!({});
                }
                match self.host.mid_turn_mail().filter(|m| !m.is_empty()) {
                    Some(mail) => json!({ "hookSpecificOutput": { "hookEventName": "PostToolUse", "additionalContext": mail } }),
                    None => json!({}),
                }
            }
        }
    }

    /// canUseTool, with external.ts's mapping of the request's fields to the SDK's options.
    fn can_use_tool(&self, request: &Value) -> Step {
        let tool = match request.get("tool_name") { None | Some(Value::Null) => String::new(), Some(v) => js_string(v) };
        let input = match request.get("input") { None | Some(Value::Null) => json!({}), Some(v) => v.clone() };
        let blocked = request.get("blocked_path");
        let suggestions = request.get("permission_suggestions").cloned();
        let matched_ask_rule = truthy(request.get("matched_ask_rule"));
        let agent = self.host.agent();
        let super_agent = field_str(&agent, "role") == "super";
        let (cwd, data_dir, home) = (self.host.cwd(), self.data_dir(), self.home());
        let allow = |input: Value| json!({ "behavior": "allow", "updatedInput": input });
        let deny = |message: &str| json!({ "behavior": "deny", "message": message });

        // A second lock behind the tool list: the SuperAgent never edits, whatever reaches here.
        if super_agent && !super_may_use(&tool) {
            return Step::Done(Ok(deny("The SuperAgent never edits or runs commands. Delegate the work to an agent.")));
        }
        let blocked_read = |file: &Value| json!({ "file_path": file });
        let sensitive = super_agent
            && (tool == "WebFetch"
                || credential_read(&tool, &input, &cwd, &data_dir, &home)
                || blocked.is_some_and(|b| credential_read("Read", &blocked_read(b), &cwd, &data_dir, &home)));
        if super_agent && !matched_ask_rule {
            let roots: Vec<String> = [data_dir.clone(), "/tmp".into(), "/private/tmp".into(), cwd.clone()].into_iter().chain(self.host.directories()).collect();
            // The CLI may name a different path that triggered the prompt (a search's link target):
            // approve that too, rather than trusting only the tool's nominal root.
            if !sensitive
                && super_read_allowed(&tool, &input, &cwd, &roots, &data_dir, &home)
                && blocked.is_none_or(|b| super_read_allowed("Read", &blocked_read(b), &cwd, &roots, &data_dir, &home))
            {
                return Step::Done(Ok(allow(input)));
            }
        }

        if tool == "AskUserQuestion" {
            let questions = match input.get("questions") { Some(Value::Array(q)) => Value::Array(q.clone()), _ => json!([]) };
            let first = questions.get(0).and_then(|q| q.get("question")).filter(|q| !q.is_null());
            let title = match first {
                None => clip("I have a question", 60),
                Some(Value::String(q)) => clip(q, 60),
                // clip on a non-string throws in TypeScript: control answers with that error.
                Some(_) => return Step::Done(Err("text.replace is not a function".into())),
            };
            let ask = json!({ "type": "question", "toolName": tool, "title": title, "detail": "", "description": "", "canAlwaysAllow": false, "questions": questions });
            return Step::Ask {
                request: ask,
                finish: Box::new(move |d: Decision| {
                    if !d.allow {
                        return Ok(deny(d.said().unwrap_or("The user dismissed the question.")));
                    }
                    let mut updated = input.as_object().cloned().unwrap_or_default();
                    updated.insert("answers".into(), d.answers.clone().unwrap_or_else(|| json!({})));
                    Ok(allow(Value::Object(updated)))
                }),
            };
        }

        if tool == "ExitPlanMode" {
            let plan = input.get("plan").and_then(Value::as_str).unwrap_or("");
            let ask = json!({ "type": "plan", "toolName": tool, "title": "Plan ready", "detail": "", "description": "", "canAlwaysAllow": false, "plan": plan });
            return Step::Ask {
                request: ask,
                finish: Box::new(move |d: Decision| {
                    if !d.allow {
                        return Ok(deny(&match d.said() {
                            Some(m) => format!("The user wants changes to the plan: {m}"),
                            None => "The user has not approved the plan yet. Keep refining it.".into(),
                        }));
                    }
                    Ok(json!({ "behavior": "allow", "updatedInput": input, "updatedPermissions": [{ "type": "setMode", "mode": "acceptEdits", "destination": "session" }] }))
                }),
            };
        }

        // Full access means no prompts, from the live setting; an ask rule the user wrote still asks.
        if !super_agent && field_str(&agent, "autonomy") == "full" && !matched_ask_rule {
            return Step::Done(Ok(allow(input)));
        }

        let title_input = input.as_object().cloned().unwrap_or_default();
        let description = ["decision_reason", "title", "description"].iter().find_map(|k| request.get(*k).filter(|v| truthy(Some(v)))).cloned().unwrap_or_else(|| json!(""));
        let has_suggestions = match &suggestions { Some(Value::Array(a)) => !a.is_empty(), Some(Value::String(s)) => !s.is_empty(), _ => false };
        let can_always = !sensitive && !truthy(request.get("suppress_always_allow_rule")) && has_suggestions;
        let ask = json!({
            "type": "tool",
            "toolName": tool,
            "title": approval_title(&tool, &title_input, Some(&cwd)),
            "detail": tool_detail(&tool, &title_input, Some(&cwd)),
            "description": description,
            "canAlwaysAllow": can_always,
        });
        Step::Ask {
            request: ask,
            finish: Box::new(move |d: Decision| {
                if d.allow {
                    let mut out = Map::new();
                    out.insert("behavior".into(), json!("allow"));
                    out.insert("updatedInput".into(), input);
                    if d.always && !sensitive {
                        if let Some(s) = suggestions { out.insert("updatedPermissions".into(), s); }
                    }
                    return Ok(Value::Object(out));
                }
                Ok(deny(&match d.said() { Some(m) => format!("The user denied this: {m}"), None => "The user denied this action.".into() }))
            }),
        }
    }
}

/// `text.slice(0, n)` in UTF-16 units.
fn utf16_prefix(text: &str, n: usize) -> String {
    let mut units = 0;
    let mut out = String::new();
    for c in text.chars() {
        units += c.len_utf16();
        if units > n {
            break;
        }
        out.push(c);
    }
    out
}

#[cfg(test)]
#[path = "claude_policy_tests.rs"]
mod tests;
