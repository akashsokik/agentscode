//! The pure readers of server/work.ts and shared/work.ts that the Work view's first Rust slice needs,
//! each held to TypeScript by tests/fixtures/work/work-golden.json (tests.rs): `parseWorktrees`,
//! `parseDecorations`, `namesInMergeSubject`, `isReadOnlyGit`, and JavaScript's own trim, `\s` and
//! object key order where the TypeScript leans on them.

use serde_json::{json, Map, Value};
use std::path::{Component, Path, PathBuf};

/// JavaScript's whitespace (`\s` and String.prototype.trim): not Rust's `is_whitespace`, which adds
/// U+0085 and leaves out U+FEFF.
pub fn js_space(c: char) -> bool {
    matches!(c, '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

pub fn js_trim(s: &str) -> &str {
    s.trim_matches(js_space)
}

/// One entry of `git worktree list --porcelain -z` (server/work.ts `WorktreeEntry`). A field git wrote
/// bare (`HEAD`, `branch`) reads as an empty string, as `slice` gives in TypeScript.
#[derive(Debug, Clone, PartialEq)]
pub struct Worktree {
    pub path: String,
    pub head: Option<String>,
    pub branch: Option<String>,
    pub locked: bool,
    pub prunable: bool,
}

#[cfg(test)]
impl Worktree {
    pub fn to_json(&self) -> Value {
        json!({ "path": self.path, "head": self.head, "branch": self.branch, "locked": self.locked, "prunable": self.prunable })
    }
}

/// `parseWorktrees`: NUL-separated fields and entries when the text has a NUL, else lines and blank lines.
pub fn parse_worktrees(text: &str) -> Vec<Worktree> {
    let z = text.contains('\0');
    let blocks: Vec<&str> = if z { text.split("\0\0").collect() } else { split_blank_lines(text) };
    let mut out = Vec::new();
    for block in blocks {
        let lines: Vec<&str> = block.split(if z { '\0' } else { '\n' }).filter(|l| !l.is_empty()).collect();
        let Some(at) = lines.iter().find(|l| l.starts_with("worktree ")) else { continue };
        let get = |key: &str| lines.iter().find(|l| **l == key || (l.starts_with(key) && l[key.len()..].starts_with(' '))).copied();
        out.push(Worktree {
            path: at["worktree ".len()..].to_string(),
            head: get("HEAD").map(|l| l.get(5..).unwrap_or("").to_string()),
            branch: get("branch").map(|l| {
                let rest = l.get(7..).unwrap_or("");
                rest.strip_prefix("refs/heads/").unwrap_or(rest).to_string()
            }),
            locked: get("locked").is_some(),
            prunable: get("prunable").is_some(),
        });
    }
    out
}

/// `text.split(/\n\n+/)`.
fn split_blank_lines(text: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut start = 0;
    let bytes = text.as_bytes();
    let mut i = 0;
    while i + 1 < bytes.len() {
        if bytes[i] == b'\n' && bytes[i + 1] == b'\n' {
            out.push(&text[start..i]);
            let mut j = i + 2;
            while j < bytes.len() && bytes[j] == b'\n' {
                j += 1;
            }
            start = j;
            i = j;
        } else {
            i += 1;
        }
    }
    out.push(&text[start..]);
    out
}

/// `parseDecorations` (shared/work.ts): the pills from `%D` with `--decorate=full`, locals first (each
/// taking its same-named remote copy), then remotes on their own, then tags; and whether HEAD is here.
pub fn parse_decorations(text: &str) -> (Vec<Value>, bool) {
    let mut head = false;
    let mut locals: Vec<(String, Option<String>)> = Vec::new();
    let mut remotes: Vec<String> = Vec::new();
    let mut tags: Vec<String> = Vec::new();
    for raw in text.split(',').map(js_trim).filter(|s| !s.is_empty()) {
        let mut r = raw;
        if r == "HEAD" {
            head = true;
            continue;
        }
        if let Some(rest) = r.strip_prefix("HEAD -> ") {
            head = true;
            r = rest;
        }
        if let Some(tag) = r.strip_prefix("tag: ") {
            tags.push(tag.strip_prefix("refs/tags/").unwrap_or(tag).to_string());
            continue;
        }
        if let Some(local) = r.strip_prefix("refs/heads/") {
            locals.push((local.to_string(), None));
            continue;
        }
        if let Some(remote) = r.strip_prefix("refs/remotes/") {
            if !r.ends_with("/HEAD") {
                remotes.push(remote.to_string());
            }
        }
    }
    let mut loose = Vec::new();
    for remote in remotes {
        let branch = remote.find('/').map(|i| &remote[i + 1..]).unwrap_or(&remote).to_string();
        match locals.iter_mut().find(|(name, r)| *name == branch && r.is_none()) {
            Some(local) => local.1 = Some(remote),
            None => loose.push(remote),
        }
    }
    let mut refs: Vec<Value> = locals
        .into_iter()
        .map(|(name, remote)| match remote {
            Some(remote) => json!({ "kind": "local", "name": name, "remote": remote }),
            None => json!({ "kind": "local", "name": name }),
        })
        .collect();
    refs.extend(loose.into_iter().map(|name| json!({ "kind": "remote", "name": name })));
    refs.extend(tags.into_iter().map(|name| json!({ "kind": "tag", "name": name })));
    (refs, head)
}

/// `namesInMergeSubject`: `/^Merge\s+\S+\s+\(([^)]{1,80})\)/`, its names split on commas and "and",
/// kept when they match `/^[\w .-]{1,24}$/`.
pub fn names_in_merge_subject(subject: &str) -> Vec<String> {
    let Some(inner) = merge_parenthesis(subject) else { return Vec::new() };
    split_names(inner)
        .into_iter()
        .map(js_trim)
        .filter(|s| (1..=24).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b' ' | b'.' | b'-')))
        .map(str::to_string)
        .collect()
}

/// The text inside the parentheses, when the subject has that shape. `[^)]{1,80}` counts UTF-16
/// units and must end right at the first `)`.
fn merge_parenthesis(subject: &str) -> Option<&str> {
    let rest = subject.strip_prefix("Merge")?;
    let after_space = rest.trim_start_matches(js_space);
    if after_space.len() == rest.len() {
        return None;
    }
    let word_end = after_space.find(js_space)?;
    if word_end == 0 {
        return None;
    }
    let rest = &after_space[word_end..];
    let rest = rest.trim_start_matches(js_space).strip_prefix('(')?;
    let close = rest.find(')')?;
    let inner = &rest[..close];
    let units: usize = inner.chars().map(char::len_utf16).sum();
    (1..=80).contains(&units).then_some(inner)
}

/// `split(/\s*,\s*|\s+and\s+/)`, scanning left to right as the regex does.
fn split_names(text: &str) -> Vec<&str> {
    let chars: Vec<(usize, char)> = text.char_indices().collect();
    let end_of = |i: usize| chars.get(i).map(|(at, _)| *at).unwrap_or(text.len());
    let spaces_from = |mut i: usize| {
        while i < chars.len() && js_space(chars[i].1) {
            i += 1;
        }
        i
    };
    let mut out = Vec::new();
    let (mut piece, mut p) = (0, 0);
    while p < chars.len() {
        // \s*,\s*
        let s = spaces_from(p);
        if s < chars.len() && chars[s].1 == ',' {
            let e = spaces_from(s + 1);
            out.push(&text[end_of(piece)..end_of(p)]);
            piece = e;
            p = e;
            continue;
        }
        // \s+and\s+
        if s > p && text[end_of(s)..].starts_with("and") {
            let after = s + 3;
            let e = spaces_from(after);
            if e > after {
                out.push(&text[end_of(piece)..end_of(p)]);
                piece = e;
                p = e;
                continue;
            }
        }
        p += 1;
    }
    out.push(&text[end_of(piece)..]);
    out
}

/// `isReadOnlyGit` (server/work.ts): the commands the view may run, each one that only reads.
pub fn is_read_only_git(args: &[&str]) -> bool {
    let Some(&command) = args.first() else { return false };
    let has = |flag: &str| args.contains(&flag);
    let at = |i: usize| args.get(i).copied();
    let allowed = match command {
        "reflog" => at(1) == Some("show"),
        "worktree" => at(1) == Some("list") && has("--porcelain"),
        "rev-list" | "log" | "rev-parse" | "for-each-ref" => true,
        "status" => has("--porcelain"),
        "ls-files" => args.len() == 3 && at(1) == Some("--stage") && at(2) == Some("-z"),
        "merge-base" => {
            at(1) == Some("--is-ancestor")
                || (at(1) == Some("--octopus") && args.len() >= 4 && args[2..].iter().all(|h| h.len() == 40 && h.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))))
                || (args.len() == 3 && !args[1].starts_with('-') && !args[2].starts_with('-'))
        }
        "diff" => has("--no-ext-diff") && has("--no-textconv") && ["--quiet", "--name-only", "--numstat", "--patch"].iter().any(|f| has(f)),
        "show" => has("--no-ext-diff") && has("--no-textconv") && has("--format=") && ["--numstat", "--patch"].iter().any(|f| has(f)),
        "symbolic-ref" => has("--short") && args[1..].iter().filter(|a| !a.starts_with('-')).count() == 1,
        _ => false,
    };
    allowed && !args.iter().any(|a| *a == "-o" || writes_as_side_effect(a))
}

/// `/^--(output|write|exec|ext-diff|textconv)\b/`.
fn writes_as_side_effect(arg: &str) -> bool {
    let Some(rest) = arg.strip_prefix("--") else { return false };
    ["output", "write", "exec", "ext-diff", "textconv"].iter().any(|word| {
        rest.strip_prefix(word).is_some_and(|after| !after.bytes().next().is_some_and(|b| b.is_ascii_alphanumeric() || b == b'_'))
    })
}

/// `realPathThroughParents` (server/dataDir.ts): the real path, or the real path of the nearest
/// parent that exists with the rest appended. `path` is absolute (git gives absolute paths).
pub fn real_or_self(path: &Path) -> PathBuf {
    let abs = normalize(path);
    if let Ok(real) = std::fs::canonicalize(&abs) {
        return real;
    }
    match (abs.parent(), abs.file_name()) {
        (Some(parent), Some(name)) => real_or_self(parent).join(name),
        _ => abs,
    }
}

/// `path.resolve`'s lexical part for an absolute path: `.` dropped, `..` taking off a name.
pub fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// A JavaScript object's own key order: array-index keys first, ascending, then the rest as inserted.
pub fn js_object(entries: Vec<(String, Value)>) -> Map<String, Value> {
    let index = |k: &str| (k == "0" || (!k.starts_with('0') && !k.is_empty() && k.len() <= 10 && k.bytes().all(|b| b.is_ascii_digit()))).then(|| k.parse::<u64>().ok()).flatten().filter(|n| *n < u32::MAX as u64);
    let (mut numeric, named): (Vec<_>, Vec<_>) = entries.into_iter().partition(|(k, _)| index(k).is_some());
    numeric.sort_by_key(|(k, _)| index(k));
    numeric.into_iter().chain(named).collect()
}

/// A number as JSON.stringify writes it: whole numbers without a fraction, others shortest (ryu and
/// JavaScript agree on the digits; they differ only in where exponents start, past 1e16 for a whole
/// number, which i64 covers here, and below 1e-6, which no time reaches).
pub fn js_number(n: f64) -> Value {
    if n.is_finite() && n.fract() == 0.0 && n.abs() < 9.0e18 {
        json!(n as i64)
    } else {
        serde_json::Number::from_f64(n).map(Value::Number).unwrap_or(Value::Null)
    }
}
