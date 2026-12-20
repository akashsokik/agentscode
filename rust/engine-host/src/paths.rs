//! A port of the path helpers in server/whereabouts.ts: which folders a shell command works in, as
//! absolute paths, with Node's `path.resolve` semantics for the platform (engine_host::nodepath).

use regex::Regex;
use std::sync::OnceLock;

/// `path.resolve(cwd, p)`, as the platform's own `path` resolves it (ACH-602): absolute, with `.` and
/// `..` folded and no trailing separator. On Windows a drive stays a drive (`C:\\repo\\src`), never `/C:\\...`.
pub use engine_host::nodepath::resolve;

fn unquote(token: &str) -> String {
    let b = token.as_bytes();
    if b.len() >= 2 && (b[0] == b'"' || b[0] == b'\'') && b[b.len() - 1] == b[0] { token[1..token.len() - 1].to_string() } else { token.to_string() }
}

pub fn expand_home(p: &str, home: Option<&str>) -> String {
    match home {
        Some(home) if p == "~" || p.starts_with("~/") => format!("{home}{}", &p[1..]),
        _ => p.to_string(),
    }
}

const TOKEN: &str = r#"("[^"]+"|'[^']+'|[^\s;&|]+)"#;

/// The folders a shell command says it works in: a leading `cd <dir>`, and any `git -C <dir>`.
pub fn command_paths(command: &str, cwd: &str, home: Option<&str>) -> Vec<String> {
    static CD: OnceLock<Regex> = OnceLock::new();
    static GIT_C: OnceLock<Regex> = OnceLock::new();
    let cd = CD.get_or_init(|| Regex::new(&format!(r"^\s*cd\s+{TOKEN}")).unwrap());
    let git_c = GIT_C.get_or_init(|| Regex::new(&format!(r"\bgit\s+-C\s+{TOKEN}")).unwrap());
    let mut found = Vec::new();
    if let Some(c) = cd.captures(command) { found.push(unquote(&c[1])); }
    for c in git_c.captures_iter(command) { found.push(unquote(&c[1])); }
    found.iter().map(|p| resolve(cwd, &expand_home(p, home))).collect()
}

/// whereabouts.ts toolPaths: the paths a tool call names (its file or folder) and, for a shell
/// command, the folders it works in.
pub fn tool_paths(name: &str, input: &serde_json::Map<String, serde_json::Value>, cwd: &str, home: Option<&str>) -> Vec<String> {
    let s = |k: &str| input.get(k).and_then(|v| v.as_str()).unwrap_or("");
    let file = [s("file_path"), s("notebook_path"), s("path")].into_iter().find(|f| !f.is_empty());
    let mut found: Vec<String> = file.map(|f| vec![resolve(cwd, &expand_home(f, home))]).unwrap_or_default();
    if matches!(name, "Bash" | "Shell" | "bash" | "shell") { found.extend(command_paths(s("command"), cwd, home)); }
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(not(windows))]
    #[test]
    fn tool_paths_like_whereabouts() {
        let input = |v: serde_json::Value| v.as_object().unwrap().clone();
        assert_eq!(tool_paths("Read", &input(serde_json::json!({ "file_path": "~/a.ts" })), "/w", Some("/h")), vec!["/h/a.ts"]);
        assert_eq!(tool_paths("Bash", &input(serde_json::json!({ "command": "cd sub && ls" })), "/w", None), vec!["/w/sub"]);
        assert!(tool_paths("WebSearch", &input(serde_json::json!({ "query": "x" })), "/w", None).is_empty());
    }

    #[cfg(not(windows))]
    #[test]
    fn resolve_like_node() {
        assert_eq!(resolve("/a/b", "c/../d"), "/a/b/d");
        assert_eq!(resolve("/a/b", "/x/./y/"), "/x/y");
        assert_eq!(resolve("/a", ".."), "/");
    }

    /// ACH-602: a touched path on Windows keeps its drive; it was "/C:\\..." under POSIX rules.
    #[cfg(windows)]
    #[test]
    fn a_windows_path_keeps_its_drive() {
        let input = |v: serde_json::Value| v.as_object().unwrap().clone();
        assert_eq!(tool_paths("Read", &input(serde_json::json!({ "file_path": r"C:\repo\src\a.ts" })), r"C:\work", None), vec![r"C:\repo\src\a.ts"]);
        assert_eq!(tool_paths("Edit", &input(serde_json::json!({ "file_path": r"src\a.ts" })), r"C:\repo", None), vec![r"C:\repo\src\a.ts"]);
        assert_eq!(command_paths(r"cd sub && git -C ..\other status", r"C:\repo", None), vec![r"C:\repo\sub", r"C:\other"]);
    }

    #[cfg(not(windows))]
    #[test]
    fn a_leading_cd_and_git_dash_c() {
        assert_eq!(command_paths("cd ~/w/p && git -C '../q r' status && git -C /abs log", "/home/u/x", Some("/home/u")), vec!["/home/u/w/p", "/home/u/q r", "/abs"]);
        assert!(command_paths("npm test", "/x", None).is_empty());
    }
}
