//! Read-only workspace Git status and unified diff handlers (server/workspace.ts).
use super::files::ApiError;
use serde_json::{json, Value};
use std::{collections::BTreeMap, path::Path, process::Command};
const MAX_DIFF_CHARS: usize = 400_000;
fn command(root: &Path) -> Command {
    let mut cmd = Command::new("git");
    cmd.args([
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
    .current_dir(root)
    .env_remove("GIT_DIR")
    .env_remove("GIT_WORK_TREE")
    .env_remove("GIT_INDEX_FILE")
    .env_remove("GIT_COMMON_DIR")
    .env("GIT_TERMINAL_PROMPT", "0")
    .env("GIT_OPTIONAL_LOCKS", "0")
    .env("GIT_LITERAL_PATHSPECS", "1");
    cmd
}
fn run(mut cmd: Command) -> Result<std::process::Output, ApiError> {
    // Bound both time and output, matching readGit. File-backed stdout/stderr cannot deadlock pipes.
    use std::{
        io::Read,
        process::Stdio,
        time::{Duration, Instant},
    };
    let out = tempfile::tempfile().map_err(|e| ApiError::new(400, e.to_string()))?;
    let err = tempfile::tempfile().map_err(|e| ApiError::new(400, e.to_string()))?;
    cmd.stdout(Stdio::from(
        out.try_clone()
            .map_err(|e| ApiError::new(400, e.to_string()))?,
    ));
    cmd.stderr(Stdio::from(
        err.try_clone()
            .map_err(|e| ApiError::new(400, e.to_string()))?,
    ));
    let mut child = cmd.spawn().map_err(|e| ApiError::new(400, e.to_string()))?;
    let started = Instant::now();
    let status = loop {
        if let Some(status) = child
            .try_wait()
            .map_err(|e| ApiError::new(400, e.to_string()))?
        {
            break status;
        }
        if started.elapsed() > Duration::from_secs(15)
            || out
                .metadata()
                .map(|m| m.len() > 8 * 1024 * 1024)
                .unwrap_or(true)
        {
            let _ = child.kill();
            let _ = child.wait();
            return Err(ApiError::new(400, "Git read exceeded its limit."));
        }
        std::thread::sleep(Duration::from_millis(5));
    };
    use std::io::{Seek, SeekFrom};
    let mut stdout = Vec::new();
    let mut stderr = Vec::new();
    let mut out = out;
    let mut err = err;
    out.seek(SeekFrom::Start(0))
        .map_err(|e| ApiError::new(400, e.to_string()))?;
    err.seek(SeekFrom::Start(0))
        .map_err(|e| ApiError::new(400, e.to_string()))?;
    out.take(8 * 1024 * 1024)
        .read_to_end(&mut stdout)
        .map_err(|e| ApiError::new(400, e.to_string()))?;
    err.take(8 * 1024 * 1024)
        .read_to_end(&mut stderr)
        .map_err(|e| ApiError::new(400, e.to_string()))?;
    Ok(std::process::Output {
        status,
        stdout,
        stderr,
    })
}
fn output(root: &Path, args: &[&str]) -> Result<std::process::Output, ApiError> {
    let mut cmd = command(root);
    if matches!(args.first(), Some(&"status" | &"diff")) {
        let mut config = command(root);
        config.args([
            "config",
            "--includes",
            "--null",
            "--name-only",
            "--get-regexp",
            "^filter\\.",
        ]);
        let filters = run(config)?;
        if !filters.status.success() && filters.status.code() != Some(1) {
            return Err(ApiError::new(400, "Could not inspect Git filters."));
        }
        for name in String::from_utf8_lossy(&filters.stdout)
            .split('\0')
            .filter(|s| !s.is_empty())
        {
            if let Some((driver, _)) = name.rsplit_once('.') {
                for suffix in ["clean=", "process=", "required=false"] {
                    cmd.arg("-c").arg(format!("{driver}.{suffix}"));
                }
            }
        }
        cmd.arg(args[0])
            .arg("--ignore-submodules=dirty")
            .args(&args[1..]);
    } else {
        cmd.args(args);
    }
    run(cmd)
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
    let commits = base.map(|b| {
        output(root, &["rev-list", "--count", &format!("{b}..HEAD")])
            .ok()
            .and_then(|o| text(o).trim().parse::<u64>().ok())
            .unwrap_or(0)
    });
    let top_path = Path::new(&top);
    // The root's folder inside the repository, as git itself says it. Comparing the canonical root
    // with --show-toplevel never matched on Windows, where canonicalize gives `\\?\C:\...` and git
    // `C:/...`, so a subfolder's paths stayed relative to the repository (ACH-601).
    let prefix = output(root, &["rev-parse", "--show-prefix"])
        .ok()
        .filter(|o| o.status.success())
        .map(text)
        .map(|s| s.trim().trim_end_matches('/').to_owned())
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
        let mut file = c[2..].join("\t");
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
            let (a, r) = stats.get(&p).copied().unwrap_or_else(|| {
                (
                    if code == "??" {
                        count_lines(&top_path.join(&p))
                    } else {
                        0
                    },
                    0,
                )
            });
            let mut file = json!({"path":rel(&p),"status":code,"added":a,"removed":r});
            if let Some(from) = from {
                file["from"] = json!(rel(&from));
            }
            file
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
    let full = super::files::absolute(&base.join(rel));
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
    if diff.encode_utf16().count() > MAX_DIFF_CHARS {
        let units: Vec<u16> = diff.encode_utf16().take(MAX_DIFF_CHARS).collect();
        if units.last().is_some_and(|u| (0xd800..=0xdbff).contains(u)) {
            return Err(ApiError::new(
                400,
                "Diff ends in a partial UTF-16 character.",
            ));
        }
        diff = format!("{}\n... (diff truncated)", String::from_utf16_lossy(&units));
    }
    Ok(json!({"path":rel,"status":code,"diff":diff}))
}

fn count_lines(file: &Path) -> u64 {
    if !std::fs::metadata(file)
        .map(|m| m.is_file() && m.len() <= 1024 * 1024)
        .unwrap_or(false)
    {
        return 0;
    }
    let Ok(text) = std::fs::read(file) else {
        return 0;
    };
    if text.contains(&0) || text.is_empty() {
        return 0;
    }
    text.iter().filter(|b| **b == b'\n').count() as u64 + u64::from(text.last() != Some(&b'\n'))
}

// ACH-536: the original changesStatus.test.ts private-parser vector.
#[cfg(test)]
#[test]
fn r14_e3c_porcelain_vector() {
    assert_eq!(
        status_z("R  new.ts\0old.ts\0 M a b.ts\0?? c.ts\0"),
        vec![
            ("R".into(), "new.ts".into(), Some("old.ts".into())),
            ("M".into(), "a b.ts".into(), None),
            ("??".into(), "c.ts".into(), None),
        ]
    );
}
