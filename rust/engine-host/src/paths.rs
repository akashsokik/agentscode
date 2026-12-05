//! A port of the path helpers in server/whereabouts.ts: which folders a shell command works in, as
//! absolute paths, with Node's `path.resolve` semantics.

use regex::Regex;
use std::sync::OnceLock;

/// `path.resolve(cwd, p)` for POSIX paths: absolute, with `.` and `..` folded and no trailing slash.
pub fn resolve(cwd: &str, p: &str) -> String {
    let joined = if p.starts_with('/') { p.to_string() } else { format!("{cwd}/{p}") };
    let mut parts: Vec<&str> = Vec::new();
    for part in joined.split('/') {
        match part {
            "" | "." => {}
            ".." => { parts.pop(); }
            other => parts.push(other),
        }
    }
    format!("/{}", parts.join("/"))
}

fn unquote(token: &str) -> String {
    let b = token.as_bytes();
    if b.len() >= 2 && (b[0] == b'"' || b[0] == b'\'') && b[b.len() - 1] == b[0] { token[1..token.len() - 1].to_string() } else { token.to_string() }
}

fn expand_home(p: &str, home: Option<&str>) -> String {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_like_node() {
        assert_eq!(resolve("/a/b", "c/../d"), "/a/b/d");
        assert_eq!(resolve("/a/b", "/x/./y/"), "/x/y");
        assert_eq!(resolve("/a", ".."), "/");
    }

    #[test]
    fn a_leading_cd_and_git_dash_c() {
        assert_eq!(command_paths("cd ~/w/p && git -C '../q r' status && git -C /abs log", "/home/u/x", Some("/home/u")), vec!["/home/u/w/p", "/home/u/q r", "/abs"]);
        assert!(command_paths("npm test", "/x", None).is_empty());
    }
}
