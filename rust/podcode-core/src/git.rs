//! Read-only workspace Git status and unified diff handlers (server/workspace.ts).
use super::files::ApiError;
use serde_json::{json, Value};
use std::{collections::BTreeMap, path::Path, process::Command};
const MAX_DIFF_CHARS: usize = 400_000;
fn output(root: &Path, args: &[&str]) -> Result<std::process::Output, ApiError> {
    Command::new("git")
        .args([
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "core.untrackedCache=false",
            "-c",
            "diff.submodule=short",
            "-c",
            "status.submoduleSummary=false",
        ])
        .args(args)
        .current_dir(root)
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
        .env_remove("GIT_COMMON_DIR")
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .map_err(|e| ApiError::new(400, e.to_string()))
}
fn text(o: std::process::Output) -> String {
    String::from_utf8_lossy(&o.stdout).into_owned()
}
fn status_z(raw: &str) -> Vec<(String, String, Option<String>)> {
    let p: Vec<&str> = raw.split('\0').collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < p.len() {
        let s = p[i];
        i += 1;
        if s.is_empty() {
            continue;
        }
        let code = s.get(..2).unwrap_or("").trim().to_string();
        if s.starts_with('R') || s.starts_with('C') {
            let from = p.get(i).filter(|x| !x.is_empty()).map(|x| x.to_string());
            if from.is_some() {
                i += 1;
            }
            out.push((code, s.get(3..).unwrap_or("").to_string(), from));
        } else {
            out.push((code, s.get(3..).unwrap_or("").to_string(), None));
        }
    }
    out
}
pub fn git_status(root: &Path, base: Option<&str>) -> Value {
    let top = match output(root, &["rev-parse", "--show-toplevel"]) {
        Ok(o) if o.status.success() => text(o).trim().to_owned(),
        _ => {
            return json!({"root":root,"isRepo":false,"branch":null,"files":[],"added":0,"removed":0,"commits":null})
        }
    };
    let branch = output(root, &["symbolic-ref", "--quiet", "--short", "HEAD"])
        .ok()
        .filter(|o| o.status.success())
        .map(text)
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    let status = output(
        root,
        &[
            "status",
            "--porcelain",
            "-z",
            "--untracked-files=all",
            "--",
            ".",
        ],
    )
    .map(text)
    .unwrap_or_default();
    let num = output(
        root,
        &[
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--numstat",
            "-z",
            "HEAD",
            "--",
            ".",
        ],
    )
    .map(text)
    .unwrap_or_default();
    let commits = base
        .and_then(|b| output(root, &["rev-list", "--count", &format!("{b}..HEAD")]).ok())
        .filter(|o| o.status.success())
        .and_then(|o| text(o).trim().parse::<u64>().ok());
    let root_real = std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let top_path = Path::new(&top);
    let prefix = top_path
        .strip_prefix(&root_real)
        .map(|p| p.to_string_lossy().replace(std::path::MAIN_SEPARATOR, "/"))
        .unwrap_or_default();
    let rel = |p: &str| {
        if prefix.is_empty() {
            p.to_string()
        } else {
            p.strip_prefix(&(prefix.clone() + "/"))
                .unwrap_or(p)
                .to_string()
        }
    };
    let mut stats = BTreeMap::new();
    let parts: Vec<&str> = num.split('\0').collect();
    let mut i = 0;
    while i < parts.len() {
        let item = parts[i];
        i += 1;
        let c: Vec<&str> = item.split('\t').collect();
        if c.len() < 3 {
            continue;
        }
        let (added, removed) = (
            c[0].parse::<u64>().unwrap_or(0),
            c[1].parse::<u64>().unwrap_or(0),
        );
        let mut file = c[2].to_string();
        if file.is_empty() {
            i = (i + 2).min(parts.len());
            file = parts.get(i - 1).copied().unwrap_or("").to_string();
        }
        stats.insert(file, (added, removed));
    }
    let files: Vec<Value> = status_z(&status)
        .into_iter()
        .take(500)
        .map(|(code, p, from)| {
            let (a, r) = stats.get(&p).copied().unwrap_or((0, 0));
            json!({"path":rel(&p),"status":code,"added":a,"removed":r,"from":from.map(|x|rel(&x))})
        })
        .collect();
    let added: u64 = files.iter().map(|f| f["added"].as_u64().unwrap_or(0)).sum();
    let removed: u64 = files
        .iter()
        .map(|f| f["removed"].as_u64().unwrap_or(0))
        .sum();
    json!({"root":root,"isRepo":true,"branch":branch,"files":files,"added":added,"removed":removed,"commits":commits})
}
pub fn git_diff(root: &Path, rel: &str) -> Result<Value, ApiError> {
    if rel.is_empty() || rel.contains('\0') {
        return Err(ApiError::new(400, "Choose a file."));
    }
    let base = std::fs::canonicalize(root)
        .map_err(|_| ApiError::new(404, "That file no longer exists."))?;
    let full = base.join(rel);
    if !full.starts_with(&base) {
        return Err(ApiError::new(403, "That path is outside the workspace."));
    }
    let status = text(output(
        root,
        &[
            "status",
            "--porcelain",
            "-z",
            "--untracked-files=all",
            "--",
            rel,
        ],
    )?);
    let code = status_z(&status)
        .first()
        .map(|x| x.0.clone())
        .unwrap_or_default();
    let out = if code == "??" {
        output(
            root,
            &[
                "diff",
                "--no-ext-diff",
                "--no-textconv",
                "--patch",
                "--no-index",
                "--",
                "/dev/null",
                rel,
            ],
        )?
    } else {
        let o = output(
            root,
            &[
                "diff",
                "--no-ext-diff",
                "--no-textconv",
                "--patch",
                "HEAD",
                "--",
                rel,
            ],
        )?;
        if !o.status.success() {
            return Err(ApiError::new(400, "Could not diff that file."));
        }
        o
    };
    let mut diff = text(out);
    if diff.len() > MAX_DIFF_CHARS {
        let mut boundary = MAX_DIFF_CHARS;
        while !diff.is_char_boundary(boundary) {
            boundary -= 1;
        }
        diff = format!("{}\n... (diff truncated)", &diff[..boundary]);
    }
    Ok(json!({"path":rel,"status":code,"diff":diff}))
}
