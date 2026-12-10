//! Where an agent is working (server/whereabouts.ts): which codebase its tool calls touch. Paths are
//! resolved as Node's POSIX `path` resolves them, and commands read with the same patterns.

use regex::Regex;
use serde_json::{Map, Value};
use std::sync::OnceLock;

/// A folder an agent can work in: a project's checkout, or an agent's worktree of one.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Place {
    pub root: String,
    pub project_id: String,
    pub branch: Option<String>,
    pub agent_id: Option<String>,
}

/// `path.posix.normalize` of an absolute path, without a trailing slash (as `path.resolve` gives it).
fn normalize_abs(p: &str) -> String {
    let mut parts: Vec<&str> = Vec::new();
    for part in p.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            other => parts.push(other),
        }
    }
    format!("/{}", parts.join("/"))
}

/// `path.resolve(cwd, p)`: `p` when absolute, else `cwd` joined with it; normalised.
pub fn resolve(cwd: &str, p: &str) -> String {
    if p.starts_with('/') {
        normalize_abs(p)
    } else if p.is_empty() {
        normalize_abs(cwd)
    } else {
        normalize_abs(&format!("{cwd}/{p}"))
    }
}

/// `path.join(a, b)`, for joining a home folder.
fn join(a: &str, b: &str) -> String {
    let joined = if a.is_empty() { b.to_string() } else if b.is_empty() { a.to_string() } else { format!("{a}/{b}") };
    if joined.is_empty() {
        return ".".into();
    }
    let absolute = joined.starts_with('/');
    let trailing = joined.ends_with('/');
    let mut parts: Vec<&str> = Vec::new();
    for part in joined.split('/') {
        match part {
            "" | "." => {}
            ".." if parts.last().is_some_and(|p| *p != "..") => {
                parts.pop();
            }
            ".." if absolute => {}
            other => parts.push(other),
        }
    }
    let mut out = parts.join("/");
    if absolute {
        out = format!("/{out}");
    }
    if out.is_empty() {
        out = ".".into();
    }
    if trailing && !out.ends_with('/') {
        out.push('/');
    }
    out
}

/// `path.relative(from, to)` for absolute paths.
fn relative(from: &str, to: &str) -> String {
    let (f, t) = (normalize_abs(from), normalize_abs(to));
    if f == t {
        return String::new();
    }
    let fp: Vec<&str> = f.split('/').filter(|s| !s.is_empty()).collect();
    let tp: Vec<&str> = t.split('/').filter(|s| !s.is_empty()).collect();
    let common = fp.iter().zip(&tp).take_while(|(a, b)| a == b).count();
    let mut out: Vec<&str> = vec![".."; fp.len() - common];
    out.extend(&tp[common..]);
    out.join("/")
}

fn expand_home(p: &str, home: Option<&str>) -> String {
    match home.filter(|h| !h.is_empty()) {
        Some(h) if p == "~" || p.starts_with("~/") => join(h, &p[1..]),
        _ => p.to_string(),
    }
}

/// `token.replace(/^(['"])(.*)\1$/, '$2')`: quotes taken off when they match and nothing between
/// them breaks a line (JavaScript's `.` stops at one).
fn unquote(token: &str) -> String {
    let mut chars = token.chars();
    match (chars.next(), chars.next_back()) {
        (Some(q @ ('"' | '\'')), Some(last)) if last == q && token.len() >= 2 => {
            let inner = &token[1..token.len() - 1];
            if inner.contains(['\n', '\r', '\u{2028}', '\u{2029}']) {
                token.to_string()
            } else {
                inner.to_string()
            }
        }
        _ => token.to_string(),
    }
}

/// JavaScript's `\s`, as a regex class body.
pub(crate) const SPACE: &str = r"\t\n\x0B\x0C\r \x{A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}";

fn token() -> String {
    format!(r#"("[^"]+"|'[^']+'|[^{SPACE};&|]+)"#)
}

fn leading_cd() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(&format!(r"\A[{SPACE}]*cd[{SPACE}]+{}", token())).expect("pattern"))
}

fn git_c() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    // JavaScript's \b is ASCII.
    RE.get_or_init(|| Regex::new(&format!(r"(?-u:\b)git[{SPACE}]+-C[{SPACE}]+{}", token())).expect("pattern"))
}

/// The folders a shell command says it works in: a leading `cd <dir>`, and any `git -C <dir>`.
pub fn command_paths(command: &str, cwd: &str, home: Option<&str>) -> Vec<String> {
    let mut found: Vec<String> = Vec::new();
    if let Some(m) = leading_cd().captures(command) {
        found.push(unquote(&m[1]));
    }
    for m in git_c().captures_iter(command) {
        found.push(unquote(&m[1]));
    }
    found.iter().map(|p| resolve(cwd, &expand_home(p, home))).collect()
}

/// The paths one tool call points at, absolute.
pub fn tool_paths(name: &str, input: &Map<String, Value>, cwd: &str, home: Option<&str>) -> Vec<String> {
    let s = |k: &str| input.get(k).and_then(Value::as_str).unwrap_or("");
    let file = [s("file_path"), s("notebook_path"), s("path")].into_iter().find(|f| !f.is_empty()).unwrap_or("");
    let mut found = if file.is_empty() { Vec::new() } else { vec![resolve(cwd, &expand_home(file, home))] };
    if matches!(name, "Bash" | "Shell" | "bash" | "shell") {
        found.extend(command_paths(s("command"), cwd, home));
    }
    found
}

fn inside(child: &str, parent: &str) -> bool {
    if child == parent {
        return true;
    }
    let rel = relative(parent, child);
    !rel.is_empty() && !rel.starts_with("..") && !rel.starts_with('/')
}

/// The place holding a path: the deepest one, so a worktree inside a project's folder wins.
pub fn locate<'a>(target: &str, places: &'a [Place]) -> Option<&'a Place> {
    let mut best: Option<&Place> = None;
    for place in places {
        if inside(target, &place.root) && best.is_none_or(|b| crate::js::length(&place.root) > crate::js::length(&b.root)) {
            best = Some(place);
        }
    }
    best
}
