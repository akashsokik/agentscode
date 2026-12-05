use super::attachments::{extension, sniff_image};
use super::*;
use serde_json::json;
use std::sync::LazyLock;
static ID: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"^[0-9]{8}-[0-9a-f]{8}$").unwrap());
static IMAGE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"^[0-9]{2}\.(png|jpg|gif|webp)$").unwrap());
#[derive(Clone, Debug)]
pub struct StepRoot {
    pub root: PathBuf,
    pub open: Value,
    pub project_id: Value,
}
/// R11 supplies workspace authorization and the existing Git service. No subprocesses here.
pub trait Host {
    fn root_of(&self, path: &Path) -> Option<StepRoot>;
    fn diff(&self, root: &Path, relative: &str) -> Result<String>;
    fn head(&self, root: &Path) -> (Option<String>, Option<String>);
}
pub struct Context<'a> {
    pub agent_id: &'a str,
    pub agent_name: &'a str,
    pub dir: &'a Path,
    pub cwd: &'a Path,
    pub home: Option<&'a Path>,
    pub fallback: Value,
    pub host: &'a dyn Host,
}
fn strv<'a>(v: &'a Value, key: &str) -> &'a str {
    v[key].as_str().unwrap_or("")
}
pub(crate) fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in path.components() {
        match c {
            std::path::Component::ParentDir => {
                out.pop();
            }
            std::path::Component::CurDir => {}
            _ => out.push(c),
        }
    }
    out
}
fn resolve(ctx: &Context<'_>, raw: &str) -> PathBuf {
    let p = if let Some(home) = ctx.home.filter(|_| raw == "~" || raw.starts_with("~/")) {
        home.join(raw.trim_start_matches('~').trim_start_matches('/'))
    } else {
        ctx.cwd.join(raw)
    };
    fs::canonicalize(&p).unwrap_or_else(|_| normalize(&p))
}
pub(crate) fn relative_path(root: &Path, path: &Path) -> PathBuf {
    let a = root.components().collect::<Vec<_>>();
    let b = path.components().collect::<Vec<_>>();
    let common = a.iter().zip(&b).take_while(|(a, b)| a == b).count();
    if common == 0 && path.is_absolute() {
        return path.into();
    }
    let mut out = PathBuf::new();
    for _ in common..a.len() {
        out.push("..");
    }
    for part in &b[common..] {
        out.push(part);
    }
    out
}
fn placed(ctx: &Context<'_>, raw: &str, kind: &str) -> Result<(PathBuf, String, StepRoot)> {
    if raw.is_empty() {
        return Err(Error::new(400, format!("a {kind} step needs a path.")));
    }
    let full = resolve(ctx, raw);
    let at = ctx.host.root_of(&full).ok_or_else(|| {
        Error::new(
            400,
            format!("{raw} is outside your projects and workspace."),
        )
    })?;
    let relative = relative_path(&at.root, &full);
    let rel = if relative.as_os_str().is_empty() {
        full.file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned()
    } else {
        relative.to_string_lossy().into_owned()
    };
    Ok((full, rel, at))
}
fn step(
    ctx: &Context<'_>,
    input: &Value,
    folder: &Path,
    index: usize,
) -> Result<(Value, Option<StepRoot>)> {
    let kind = strv(input, "kind");
    let mut step = json!({"kind":kind,"title":input["title"]});
    if let Some(body) = input.get("body") {
        step["body"] = body.clone();
    }
    let mut at = None;
    match kind {
        "note" => {
            if strv(input, "body").is_empty() {
                return Err(Error::new(400, "a note step needs a body."));
            }
        }
        "command" => {
            if strv(input, "command").is_empty() {
                return Err(Error::new(
                    400,
                    "a command step needs the command that ran.",
                ));
            }
            step["command"] = input["command"].clone();
            step["output"] = input.get("output").cloned().unwrap_or(json!(""));
        }
        "diagram" => {
            let source = strv(input, "source");
            if source.is_empty() {
                return Err(Error::new(400, "a diagram step needs Mermaid source."));
            }
            let re = regex::Regex::new(r"^```(?:mermaid)?\s*\n?|\n?```\s*$").unwrap();
            step["source"] = re.replace_all(source, "").to_string().into();
        }
        "image" => {
            let raw = strv(input, "path");
            if raw.is_empty() {
                return Err(Error::new(
                    400,
                    "an image step needs the path of an image file.",
                ));
            }
            let full = resolve(ctx, raw);
            let meta = fs::metadata(&full)
                .map_err(|_| Error::new(400, format!("{raw} does not exist.")))?;
            if !meta.is_file() {
                return Err(Error::new(400, format!("{raw} is not a file.")));
            }
            if meta.len() > 8 * 1024 * 1024 {
                return Err(Error::new(400, format!("{raw} is over 8 MB.")));
            }
            let bytes = fs::read(full)?;
            let media = sniff_image(&bytes).ok_or_else(|| {
                Error::new(400, format!("{raw} is not a png, jpeg, gif or webp image."))
            })?;
            let file = format!("{:02}.{}", index + 1, extension(media));
            fs::create_dir_all(folder.join("images"))?;
            fs::write(folder.join("images").join(&file), bytes)?;
            step["image"] = json!({"file":file,"mediaType":media});
        }
        "code" | "diff" => {
            let raw = strv(input, "path");
            let (full, rel, root) = placed(ctx, raw, kind)?;
            step["path"] = rel.clone().into();
            step["root"] = root.open.clone();
            if kind == "code" {
                let meta = fs::metadata(&full)
                    .map_err(|_| Error::new(400, format!("{raw} does not exist.")))?;
                if !meta.is_file() {
                    return Err(Error::new(400, format!("{raw} is not a file.")));
                }
                if meta.len() > 2 * 1024 * 1024 {
                    return Err(Error::new(
                        400,
                        format!("{raw} is too large to quote; use a diff or a note."),
                    ));
                }
                let text = String::from_utf8_lossy(&fs::read(&full)?).into_owned();
                if text.contains('\0') {
                    return Err(Error::new(400, format!("{raw} is a binary file.")));
                }
                let mut lines = text.split('\n').collect::<Vec<_>>();
                if lines.len() > 1 && lines.last() == Some(&"") {
                    lines.pop();
                }
                let start = input["start_line"].as_u64().unwrap_or(1) as usize;
                if start == 0 {
                    return Err(Error::new(400, "start_line must be positive."));
                }
                if start > lines.len() {
                    return Err(Error::new(
                        400,
                        format!(
                            "{raw} has {} lines, so it has no line {start}.",
                            lines.len()
                        ),
                    ));
                }
                let end = (input["end_line"].as_u64().unwrap_or(start as u64 + 39) as usize)
                    .min(lines.len());
                if end < start {
                    return Err(Error::new(
                        400,
                        format!("end_line {end} comes before start_line {start}."),
                    ));
                }
                let end = end.min(start + 199);
                step["startLine"] = json!(start);
                step["endLine"] = json!(end);
                step["excerpt"] = lines[start - 1..end].join("\n").into();
            } else {
                let diff = ctx
                    .host
                    .diff(&root.root, &rel)
                    .map_err(|e| Error::new(400, format!("could not diff {raw}: {}", e.message)))?;
                if trim(&diff).is_empty() {
                    return Err(Error::new(
                        400,
                        format!("{raw} has no uncommitted changes; use a code step to show it."),
                    ));
                }
                step["excerpt"] = if len(&diff) > 200_000 {
                    format!("{}\n... (diff cut short)", slice(&diff, 200_000))
                } else {
                    diff
                }
                .into();
            }
            at = Some(root);
        }
        _ => return Err(Error::new(400, "Unknown walkthrough step kind.")),
    }
    Ok((step, at))
}
/// Input is schema-validated by the tool layer; id is generated by that host from local date + 4 random bytes.
pub fn create(ctx: &Context<'_>, input: &Value, now: i64, id: &str) -> Result<Value> {
    if !ID.is_match(id) {
        return Err(Error::new(400, "Invalid walkthrough id."));
    }
    let folder = ctx.dir.join(id);
    fs::create_dir_all(&folder)?;
    let result = (|| {
        let mut steps = vec![];
        let mut errors = vec![];
        let mut first: Option<StepRoot> = None;
        let items = input["steps"]
            .as_array()
            .ok_or_else(|| Error::new(400, "Walkthrough steps must be a list."))?;
        for (i, input) in items.iter().enumerate() {
            match step(ctx, input, &folder, i) {
                Ok((made, at)) => {
                    if first.is_none() {
                        first = at;
                    }
                    steps.push(made);
                }
                Err(e) => errors.push(format!(
                    "Step {} ({}, \"{}\"): {}",
                    i + 1,
                    strv(input, "kind"),
                    strv(input, "title"),
                    e.message
                )),
            }
        }
        if !errors.is_empty() {
            return Err(Error::new(
                400,
                format!(
                    "Walkthrough not saved. Fix these and call create_walkthrough again:\n{}",
                    errors.join("\n")
                ),
            ));
        }
        let root = first
            .as_ref()
            .map(|f| f.root.as_path())
            .or_else(|| ctx.fallback["root"].as_str().map(Path::new));
        let (branch, commit) = root.map(|r| ctx.host.head(r)).unwrap_or((None, None));
        let w = json!({"id":id,"agentId":ctx.agent_id,"agentName":ctx.agent_name,"title":input["title"],"summary":input["summary"],"stepCount":steps.len(),"createdAt":now,"projectId":first.map(|f|f.project_id).unwrap_or(ctx.fallback["projectId"].clone()),"branch":branch.map(Value::String).unwrap_or(ctx.fallback["branch"].clone()),"commit":commit,"steps":steps});
        json_file(&folder.join("walkthrough.json"), &w, true, false)?;
        fs::write(folder.join("walkthrough.md"), markdown(&w))?;
        Ok(w)
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(folder);
    }
    result
}
pub fn summary(w: &Value) -> Value {
    let mut v = w.clone();
    if let Some(o) = v.as_object_mut() {
        o.shift_remove("steps");
    }
    v
}
pub fn read_walkthrough(dir: &Path, id: &str) -> Result<Value> {
    if !ID.is_match(id) {
        return Err(Error::new(404, "No such walkthrough."));
    }
    serde_json::from_str(&read(&dir.join(id).join("walkthrough.json")))
        .map_err(|_| Error::new(404, "No such walkthrough."))
}
pub fn list(dir: &Path) -> Vec<Value> {
    let mut out = vec![];
    if let Ok(names) = fs::read_dir(dir) {
        for name in names.flatten() {
            if let Ok(w) = read_walkthrough(dir, &name.file_name().to_string_lossy()) {
                out.push(summary(&w));
            }
        }
    }
    out.sort_by_key(|v| std::cmp::Reverse(v["createdAt"].as_i64().unwrap_or(0)));
    out
}
pub fn image(dir: &Path, id: &str, file: &str) -> Result<PathBuf> {
    let full = dir.join(id).join("images").join(file);
    if !ID.is_match(id) || !IMAGE.is_match(file) || !full.exists() {
        return Err(Error::new(404, "No such image."));
    }
    Ok(full)
}
pub fn delete(dir: &Path, id: &str) -> Result<()> {
    if !ID.is_match(id) || !dir.join(id).join("walkthrough.json").exists() {
        return Err(Error::new(404, "No such walkthrough."));
    }
    fs::remove_dir_all(dir.join(id))?;
    Ok(())
}
fn fence(text: &str, lang: &str) -> String {
    let ticks = if text.contains("```") { "````" } else { "```" };
    format!("{ticks}{lang}\n{text}\n{ticks}")
}
pub fn markdown(w: &Value) -> String {
    let mut place = vec![];
    for key in ["branch", "commit"] {
        if !strv(w, key).is_empty() {
            place.push(format!("{key} `{}`", strv(w, key)));
        }
    }
    let stamp = iso(w["createdAt"].as_i64().unwrap_or(0));
    let place = if place.is_empty() {
        String::new()
    } else {
        format!(", {}", place.join(", "))
    };
    let mut out = vec![
        format!("# {}", strv(w, "title")),
        String::new(),
        format!(
            "By {}, {}{place}.",
            strv(w, "agentName"),
            stamp[..16].replace('T', " ")
        ),
        String::new(),
        strv(w, "summary").into(),
    ];
    if let Some(steps) = w["steps"].as_array() {
        for (i, s) in steps.iter().enumerate() {
            out.extend([String::new(), format!("## {}. {}", i + 1, strv(s, "title"))]);
            if !strv(s, "body").is_empty() {
                out.extend([String::new(), strv(s, "body").into()]);
            }
            let extra = match strv(s, "kind") {
                "code" => vec![
                    format!(
                        "`{}` lines {}-{}",
                        strv(s, "path"),
                        s["startLine"],
                        s["endLine"]
                    ),
                    String::new(),
                    fence(
                        strv(s, "excerpt"),
                        Path::new(strv(s, "path"))
                            .extension()
                            .and_then(|s| s.to_str())
                            .unwrap_or(""),
                    ),
                ],
                "diff" => vec![
                    format!("`{}`", strv(s, "path")),
                    String::new(),
                    fence(strv(s, "excerpt"), "diff"),
                ],
                "command" => vec![fence(
                    &format!(
                        "$ {}{}",
                        strv(s, "command"),
                        if strv(s, "output").is_empty() {
                            String::new()
                        } else {
                            format!("\n{}", strv(s, "output"))
                        }
                    ),
                    "console",
                )],
                "diagram" => vec![fence(strv(s, "source"), "mermaid")],
                "image" => vec![format!(
                    "![{}](images/{})",
                    strv(s, "title"),
                    strv(&s["image"], "file")
                )],
                _ => vec![],
            };
            if !extra.is_empty() {
                out.push(String::new());
                out.extend(extra);
            }
        }
    }
    format!("{}\n", out.join("\n"))
}
