//! Read-only engine skill discovery. Every root and the cache clock are explicit host inputs.
use super::js_trim;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Component, Path, PathBuf},
};
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Frontmatter {
    pub data: Map<String, Value>,
    pub body: String,
}
pub fn parse_frontmatter(text: &str) -> Frontmatter {
    let empty = || Frontmatter {
        data: Map::new(),
        body: text.into(),
    };
    let Some(rest) = text
        .strip_prefix("---\r\n")
        .or_else(|| text.strip_prefix("---\n"))
    else {
        return empty();
    };
    let mut split = None;
    if let Some((at, _)) = rest.match_indices("\n---").next() {
        let tail = &rest[at + 4..];
        let tail = tail.strip_prefix('\r').unwrap_or(tail);
        // The closing line's optional newline is followed immediately by the body.
        split = Some((
            rest[..at].strip_suffix('\r').unwrap_or(&rest[..at]),
            tail.strip_prefix('\n').unwrap_or(tail),
        ));
    }
    let Some((header, body)) = split else {
        return empty();
    };
    let lines: Vec<_> = header
        .split('\n')
        .map(|l| l.strip_suffix('\r').unwrap_or(l))
        .collect();
    let mut data = Map::new();
    let mut i = 0;
    while i < lines.len() {
        if let Some((key, raw)) = lines[i].split_once(':') {
            if !key.is_empty()
                && key
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
            {
                let mut value = js_trim(raw).to_string();
                if [">", "|", ">+", ">-", "|+", "|-"].contains(&value.as_str()) {
                    let mut block = Vec::new();
                    while i + 1 < lines.len() {
                        let next = lines[i + 1];
                        let trim = js_trim(next);
                        if trim.is_empty()
                            || next.len()
                                != next
                                    .trim_start_matches(|c: char| {
                                        super::js_trim(&c.to_string()).is_empty()
                                    })
                                    .len()
                        {
                            i += 1;
                            block.push(trim);
                        } else {
                            break;
                        }
                    }
                    value = js_trim(&block.join(" ")).into();
                }
                if value.len() >= 2
                    && ((value.starts_with('"') && value.ends_with('"'))
                        || (value.starts_with('\'') && value.ends_with('\'')))
                {
                    value = value[1..value.len() - 1].into();
                }
                data.insert(key.into(), Value::String(value));
            }
        }
        i += 1;
    }
    Frontmatter {
        data,
        body: body.into(),
    }
}
fn text(path: &Path) -> Option<String> {
    fs::read(path)
        .ok()
        .map(|b| String::from_utf8_lossy(&b).into_owned())
}
fn value<'a>(data: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    data.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
}
fn first_line(body: &str) -> String {
    let line = body
        .split('\n')
        .map(|l| js_trim(l.trim_start_matches('#')))
        .find(|l| !l.is_empty())
        .unwrap_or("");
    let units: Vec<_> = line.encode_utf16().collect();
    if units.len() > 160 {
        format!("{}…", String::from_utf16_lossy(&units[..159]))
    } else {
        line.into()
    }
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Command {
    pub name: String,
    pub description: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub argument_hint: Option<String>,
    pub path: PathBuf,
    pub scope: String,
    pub source: String,
}
fn entries(path: &Path) -> Vec<fs::DirEntry> {
    let mut rows: Vec<_> = fs::read_dir(path)
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
        .collect();
    rows.sort_by_key(|e| e.file_name());
    rows
}
fn command(file: PathBuf, name: String, scope: &str, source: &str, front: Frontmatter) -> Command {
    Command {
        name,
        description: value(&front.data, "description")
            .map(String::from)
            .unwrap_or_else(|| first_line(&front.body)),
        argument_hint: value(&front.data, "argument-hint").map(String::from),
        path: file,
        scope: scope.into(),
        source: source.into(),
    }
}
fn skills_in(
    dir: &Path,
    scope: &str,
    source: &str,
    prefix: &str,
    recursive: bool,
    depth: usize,
    out: &mut Vec<Command>,
) {
    for entry in entries(dir) {
        let name = entry.file_name().to_string_lossy().into_owned();
        let full = entry.path();
        if name.starts_with('_') || !full.is_dir() {
            continue;
        }
        let file = full.join("SKILL.md");
        if let Some(body) = text(&file) {
            let front = parse_frontmatter(&body);
            if value(&front.data, "user-invocable") == Some("false") {
                continue;
            }
            let name = if recursive {
                value(&front.data, "name").unwrap_or(&name)
            } else {
                &name
            };
            out.push(command(
                file,
                format!("{prefix}{name}"),
                scope,
                source,
                front,
            ));
        } else if recursive && depth < 3 {
            skills_in(&full, scope, source, prefix, recursive, depth + 1, out);
        }
    }
}
fn commands_in(
    dir: &Path,
    scope: &str,
    source: &str,
    prefix: &str,
    names: &[String],
    out: &mut Vec<Command>,
) {
    for entry in entries(dir) {
        let name = entry.file_name().to_string_lossy().into_owned();
        let full = entry.path();
        if name.starts_with('_') {
            continue;
        }
        if full.is_dir() {
            if names.len() < 3 {
                let mut names = names.to_vec();
                names.push(name);
                commands_in(&full, scope, source, prefix, &names, out);
            }
            continue;
        }
        let Some(stem) = name.strip_suffix(".md") else {
            continue;
        };
        let Some(body) = text(&full) else { continue };
        let front = parse_frontmatter(&body);
        if value(&front.data, "user-invocable") == Some("false") {
            continue;
        }
        let mut names = names.to_vec();
        names.push(stem.into());
        out.push(command(
            full,
            format!("{prefix}{}", names.join(":")),
            scope,
            source,
            front,
        ));
    }
}
fn read_json(file: &Path) -> Value {
    text(file)
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or(Value::Null)
}
fn lexical_absolute(path: &Path) -> PathBuf {
    let path = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir().unwrap_or_default().join(path)
    };
    let mut out = PathBuf::new();
    for c in path.components() {
        match c {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            c => out.push(c.as_os_str()),
        }
    }
    out
}
pub fn discover(engine: &str, cwd: &Path, home: &Path) -> Vec<Command> {
    let mut out = vec![];
    match engine {
        "antigravity" => {}
        "claude" => {
            for (root, scope) in [(cwd, "project"), (home, "user")] {
                skills_in(
                    &root.join(".claude/skills"),
                    scope,
                    "claude",
                    "",
                    false,
                    0,
                    &mut out,
                );
                commands_in(
                    &root.join(".claude/commands"),
                    scope,
                    "claude",
                    "",
                    &[],
                    &mut out,
                );
            }
            let installed = read_json(&home.join(".claude/plugins/installed_plugins.json"));
            let mut enabled = Map::new();
            for file in [
                home.join(".claude/settings.json"),
                cwd.join(".claude/settings.json"),
                cwd.join(".claude/settings.local.json"),
            ] {
                if let Some(v) = read_json(&file)["enabledPlugins"].as_object() {
                    enabled.extend(v.clone());
                }
            }
            if let Some(plugins) = installed["plugins"].as_object() {
                for (key, installs) in plugins {
                    if enabled.get(key) != Some(&Value::Bool(true)) {
                        continue;
                    }
                    let Some(installs) = installs.as_array() else {
                        continue;
                    };
                    let install = installs
                        .iter()
                        .find(|i| !matches!(i["scope"].as_str(), Some("project" | "local")))
                        .or_else(|| {
                            installs.iter().find(|i| {
                                i["projectPath"].as_str().is_some_and(|p| {
                                    !p.is_empty()
                                        && lexical_absolute(Path::new(p)) == lexical_absolute(cwd)
                                })
                            })
                        });
                    if let Some(path) = install
                        .and_then(|i| i["installPath"].as_str())
                        .filter(|p| !p.is_empty())
                    {
                        let dir = Path::new(path);
                        if dir.is_dir() {
                            let name = key.split('@').next().unwrap_or("");
                            let prefix = format!("{name}:");
                            skills_in(
                                &dir.join("skills"),
                                "plugin",
                                name,
                                &prefix,
                                false,
                                0,
                                &mut out,
                            );
                            commands_in(
                                &dir.join("commands"),
                                "plugin",
                                name,
                                &prefix,
                                &[],
                                &mut out,
                            );
                        }
                    }
                }
            }
        }
        "orcacode" => {
            for (root, scope, dirs) in [
                (
                    cwd,
                    "project",
                    vec![
                        ".orca/skills",
                        "skills",
                        ".claude/skills",
                        ".agents/skills",
                        ".codex/skills",
                    ],
                ),
                (
                    home,
                    "user",
                    vec![
                        ".config/orcacode/skills",
                        ".claude/skills",
                        ".agents/skills",
                        ".codex/skills",
                    ],
                ),
            ] {
                for dir in dirs {
                    skills_in(&root.join(dir), scope, "orcacode", "", false, 0, &mut out);
                }
            }
        }
        _ => {
            for (root, scope) in [(cwd, "project"), (home, "user")] {
                for (dir, source) in [(".codex/skills", "codex"), (".agents/skills", "agents")] {
                    skills_in(&root.join(dir), scope, source, "", true, 0, &mut out);
                }
            }
        }
    }
    let mut names = HashSet::new();
    out.retain(|c| names.insert(c.name.clone()));
    out
}
pub fn command_body(command: &Command) -> String {
    parse_frontmatter(&text(&command.path).unwrap_or_default()).body
}
#[derive(Default)]
pub struct Cache {
    entries: HashMap<(String, PathBuf, PathBuf), (i64, Vec<Command>)>,
}
impl Cache {
    pub fn commands(&mut self, engine: &str, cwd: &Path, home: &Path, now_ms: i64) -> Vec<Command> {
        let key = (engine.into(), cwd.into(), home.into());
        if let Some((at, commands)) = self.entries.get(&key) {
            if now_ms.saturating_sub(*at) < 10_000 {
                return commands.clone();
            }
        }
        let commands = discover(engine, cwd, home);
        self.entries.insert(key, (now_ms, commands.clone()));
        commands
    }
}
