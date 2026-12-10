//! Model catalog transformations from server/models.ts. Discovery IO is supplied by the engine
//! host; these functions never start a CLI or read a real provider configuration.
use super::js_trim;
use serde_json::{json, Value};
pub const ENGINES: [&str; 4] = ["claude", "codex", "orcacode", "antigravity"];
const EFFORTS: [&str; 7] = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
const AGY: [&str; 4] = ["low", "medium", "high", "xhigh"];
fn text<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(Value::as_str)
}
fn nonempty<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    text(v, key).filter(|s| !s.is_empty())
}
fn strings(v: &Value) -> Vec<Value> {
    v.as_array()
        .map(|a| a.iter().filter(|v| v.is_string()).cloned().collect())
        .unwrap_or_default()
}
fn number(n: f64) -> Value {
    if n.fract() == 0.0 && (0.0..=9_007_199_254_740_991.0).contains(&n) {
        json!(n as u64)
    } else {
        json!(n)
    }
}
pub fn empty(engine: &str) -> Value {
    let models: Vec<_> = if engine == "claude" {
        [("opus","Opus"),("sonnet","Sonnet"),("haiku","Haiku"),("fable","Fable")].into_iter().map(|(value,label)| json!({"value":value,"label":label,"description":format!("Latest {label}"),"efforts":[]})).collect()
    } else {
        vec![]
    };
    json!({"defaultLabel":"CLI default","defaultEffort":null,"models":models,"efforts":[],"discovered":false})
}
pub fn union_efforts(models: &[Value]) -> Vec<Value> {
    let mut result = Vec::new();
    for model in models {
        for effort in strings(&model["efforts"]) {
            if !result.contains(&effort) {
                result.push(effort);
            }
        }
    }
    result.sort_by_key(|v| {
        EFFORTS
            .iter()
            .position(|e| Some(*e) == v.as_str())
            .unwrap_or(EFFORTS.len())
    });
    result
}
pub fn codex_tiers(row: &Value) -> Value {
    let tiers: Vec<_> = row["service_tiers"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|t| {
            let id = nonempty(t, "id").filter(|s| *s != "default")?;
            let mut tier = json!({"id":id,"name":nonempty(t,"name").unwrap_or(id)});
            if let Some(description) = nonempty(t, "description") {
                tier["description"] = json!(description);
            }
            Some(tier)
        })
        .collect();
    if tiers.is_empty() {
        json!({})
    } else {
        json!({"serviceTiers":tiers})
    }
}
pub fn codex(catalog: &[Value], configured: Option<&str>, effort: Option<&str>) -> Value {
    let mut rows: Vec<_> = catalog
        .iter()
        .filter(|m| nonempty(m, "slug").is_some() && text(m, "visibility") != Some("hide"))
        .collect();
    rows.sort_by(|a, b| {
        a["priority"]
            .as_f64()
            .unwrap_or(99.0)
            .total_cmp(&b["priority"].as_f64().unwrap_or(99.0))
    });
    let models: Vec<_> = rows.into_iter().map(|m| {
        let slug = text(m,"slug").unwrap();
        let levels: Vec<_> = m["supported_reasoning_levels"].as_array().into_iter().flatten().filter_map(|l| nonempty(l,"effort").map(|s| json!(s))).collect();
        let mut out = json!({"value":slug,"label":text(m,"display_name").unwrap_or(slug),"description":text(m,"description").unwrap_or(""),"efforts":levels});
        out.as_object_mut().unwrap().extend(codex_tiers(m).as_object().unwrap().clone()); out
    }).collect();
    let label = configured
        .filter(|s| !s.is_empty())
        .map(|c| {
            models
                .iter()
                .find(|m| text(m, "value") == Some(c))
                .and_then(|m| text(m, "label"))
                .unwrap_or(c)
        })
        .unwrap_or("Codex default");
    json!({"defaultLabel":label,"defaultEffort":effort,"models":models,"efforts":union_efforts(&models),"discovered":!models.is_empty()})
}
fn account_label(description: &str) -> &str {
    // The first whitespace + one non-whitespace character + whitespace separator.
    let chars: Vec<_> = description.char_indices().collect();
    for i in 0..chars.len() {
        if !chars[i].1.is_whitespace() {
            continue;
        }
        let mut j = i;
        while j < chars.len() && chars[j].1.is_whitespace() {
            j += 1;
        }
        if j + 1 < chars.len() && chars[j].1.len_utf16() == 1 && chars[j + 1].1.is_whitespace() {
            return &description[..chars[i].0];
        }
    }
    description
}
pub fn claude(list: &[Value], settings: &Value) -> Value {
    let default = list.iter().find(|m| text(m, "value") == Some("default"));
    let models: Vec<_> = list.iter().filter(|m| text(m,"value") != Some("default")).map(|m| {
        let mut row=json!({"value":m["value"],"label":m["displayName"],"description":m["description"],"efforts":m.get("supportedEffortLevels").filter(|v| !v.is_null()).cloned().unwrap_or(json!([]))});
        if m["supportsFastMode"].as_bool()==Some(true){row["serviceTiers"]=json!([{"id":"fast","name":"Fast","description":"Faster output at a higher price"}]);} row
    }).collect();
    let pinned = nonempty(settings, "model");
    let account = default
        .and_then(|d| text(d, "description"))
        .map(account_label)
        .filter(|s| !s.is_empty())
        .or_else(|| default.and_then(|d| nonempty(d, "resolvedModel")))
        .unwrap_or("account default");
    let label = pinned
        .map(|p| {
            models
                .iter()
                .find(|m| text(m, "value") == Some(p))
                .and_then(|m| text(m, "label"))
                .unwrap_or(p)
        })
        .unwrap_or(account);
    json!({"defaultLabel":label,"defaultEffort":text(settings,"effortLevel"),"models":models,"efforts":union_efforts(&models),"discovered":true})
}
pub fn parse_orca_lines(input: &str) -> Vec<Value> {
    input
        .split('\n')
        .filter_map(|line| {
            let words: Vec<_> = js_trim(line).split_whitespace().collect();
            if words.len() == 1 {
                return Some(json!({"id":words[0]}));
            }
            if words.len() != 3 || !words[2].eq_ignore_ascii_case("ctx") {
                return None;
            }
            let size = words[1];
            let (raw, mult) = if size.ends_with(['k', 'K']) {
                (&size[..size.len() - 1], 1000.0)
            } else if size.ends_with(['m', 'M']) {
                (&size[..size.len() - 1], 1_000_000.0)
            } else {
                (size, 1.0)
            };
            let parts: Vec<_> = raw.split('.').collect();
            if parts.len() > 2
                || parts
                    .iter()
                    .any(|p| p.is_empty() || !p.bytes().all(|b| b.is_ascii_digit()))
            {
                return None;
            }
            Some(json!({"id":words[0],"window":number(raw.parse::<f64>().ok()?*mult)}))
        })
        .collect()
}
pub fn antigravity_options(input: &str) -> Vec<Value> {
    let mut models: Vec<Value> = vec![];
    for line in input.split('\n') {
        let line = js_trim(line);
        let Some(at) = line.find(char::is_whitespace) else {
            continue;
        };
        let (id, tail) = line.split_at(at);
        let gap = tail
            .chars()
            .take_while(|c| c.is_whitespace())
            .collect::<String>();
        if !gap.contains('\t') && gap.chars().count() < 2 {
            continue;
        }
        let name = js_trim(tail);
        if name.is_empty() {
            continue;
        }
        let level = AGY.iter().find(|level| id.ends_with(&format!("-{level}")));
        let base = level.map(|l| &id[..id.len() - l.len() - 1]).unwrap_or(id);
        let index = if let Some(i) = models.iter().position(|m| text(m, "value") == Some(base)) {
            i
        } else {
            let label = if name.ends_with(')') {
                name.rfind('(')
                    .filter(|i| !name[*i..name.len() - 1].contains(')'))
                    .map(|i| js_trim(&name[..i]))
                    .unwrap_or(name)
            } else {
                name
            };
            models.push(json!({"value":base,"label":label,"description":"","efforts":[]}));
            models.len() - 1
        };
        if let Some(level) = level {
            let efforts = models[index]["efforts"].as_array_mut().unwrap();
            if !efforts.contains(&json!(level)) {
                efforts.push(json!(level));
            }
        }
    }
    for model in &mut models {
        let efforts = model["efforts"].as_array_mut().unwrap();
        efforts.sort_by_key(|v| AGY.iter().position(|e| Some(*e) == v.as_str()).unwrap());
        let n = efforts.len();
        if n > 1 {
            model["description"] = json!(format!("{n} effort levels"));
        }
    }
    models
}
pub fn antigravity(listed: Option<&str>) -> Value {
    let models = listed.map(antigravity_options).unwrap_or_default();
    if models.is_empty() {
        return empty("antigravity");
    }
    json!({"defaultLabel":if models.len()==1{text(&models[0],"label").unwrap()}else{"CLI default"},"defaultEffort":null,"models":models,"efforts":union_efforts(&models),"discovered":true})
}
pub fn listing_problem(stderr: &str) -> &'static str {
    let s = stderr.to_lowercase();
    let code = ["401", "403"].iter().any(|code| {
        s.match_indices(code).any(|(i, _)| {
            let word = |c: char| c.is_ascii_alphanumeric() || c == '_';
            !s[..i].chars().next_back().is_some_and(word)
                && !s[i + 3..].chars().next().is_some_and(word)
        })
    });
    if code
        || [
            "unauthorized",
            "unauthorised",
            "authentication",
            "api key",
            "x-api-key",
        ]
        .iter()
        .any(|x| s.contains(x))
    {
        "key rejected"
    } else if [
        "connection refused",
        "connect error",
        "dns",
        "timed out",
        "timeout",
    ]
    .iter()
    .any(|x| s.contains(x))
    {
        "not reachable"
    } else {
        "could not list models"
    }
}
pub fn orca_providers(input: Option<&str>) -> Option<Value> {
    let value: Value = serde_json::from_str(input?).ok()?;
    let rows = value.get("providers")?.as_array()?;
    let providers:Vec<_>=rows.iter().filter_map(|p|{let id=nonempty(p,"label")?;Some(json!({"id":id,"name":nonempty(p,"name").unwrap_or(id),"configured":p["configured"]==true,"model":nonempty(p,"model")}))}).collect();
    Some(json!({"active":text(&value,"active"),"providers":providers}))
}
pub fn orca_catalog(input: Option<&str>, provider: &Value) -> Option<Value> {
    let value: Value = serde_json::from_str(input?).ok()?;
    let rows = value.get("models")?.as_array()?;
    let mut options = vec![];
    let mut windows = vec![];
    for row in rows {
        let Some(id) = nonempty(row, "id") else {
            continue;
        };
        let value = format!("{}::{id}", text(provider, "id")?);
        let window = row["contextWindow"].as_f64().filter(|n| *n > 0.0);
        if let Some(n) = window {
            windows.push(json!([value, number(n)]));
        }
        let label = nonempty(row, "name").unwrap_or(id);
        let mut hints = vec![];
        if label != id {
            hints.push(id.to_string());
        }
        if let Some(n) = window {
            hints.push(format!("{}k context", (n / 1000.0).round()));
        }
        let efforts = if row["efforts"].is_array() {
            strings(&row["efforts"])
        } else {
            vec![json!("low"), json!("medium"), json!("high")]
        };
        options.push(json!({"value":value,"label":label,"description":hints.join(" · "),"efforts":efforts,"group":provider["name"]}));
    }
    Some(json!({"options":options,"windows":windows}))
}

/// Completion-driven model state: each available engine refresh updates independently. The engine
/// host starts all probes concurrently, feeds completions here, and waits for them before replying.
pub struct Catalogs {
    pub models: Value,
}
impl Default for Catalogs {
    fn default() -> Self {
        Self {
            models: Value::Object(ENGINES.into_iter().map(|e| (e.into(), empty(e))).collect()),
        }
    }
}
impl Catalogs {
    pub fn pending(&self, engines: &Value) -> Vec<&'static str> {
        ENGINES
            .into_iter()
            .filter(|e| engines[*e]["available"] == true)
            .collect()
    }
    pub fn complete(&mut self, engine: &str, result: Result<Value, String>) -> Option<Value> {
        if !ENGINES.contains(&engine) {
            return None;
        }
        let found = result.ok()?;
        self.models[engine] = found;
        Some(json!({"type":"models","models":self.models}))
    }
}

/// Orca 0.11+ catalogs and 0.10 fallback, including the window updates kept by the engine host.
pub fn orca(
    provider_text: Option<&str>,
    catalogs: &Value,
    legacy: Option<&str>,
    settings: &Value,
) -> (Value, Vec<Value>) {
    let mut windows = Vec::new();
    if let Some(listed) = orca_providers(provider_text) {
        let providers = listed["providers"].as_array().unwrap();
        let mut models = Vec::new();
        let mut summaries = Vec::new();
        for p in providers {
            let id = text(p, "id").unwrap();
            let mut summary = json!({"id":id,"name":p["name"],"configured":p["configured"]});
            if p["configured"] == true {
                let reply = &catalogs[id];
                if let Some(catalog) = orca_catalog(reply["stdout"].as_str(), p) {
                    models.extend(catalog["options"].as_array().unwrap().clone());
                    windows.extend(catalog["windows"].as_array().unwrap().clone());
                } else {
                    summary["problem"] =
                        json!(listing_problem(reply["stderr"].as_str().unwrap_or("")));
                }
            }
            summaries.push(summary);
        }
        let label = providers
            .iter()
            .find(|p| p["id"] == listed["active"])
            .map(|p| {
                format!(
                    "{}{}",
                    text(p, "name").unwrap(),
                    text(p, "model")
                        .map(|m| format!(" · {m}"))
                        .unwrap_or_default()
                )
            })
            .unwrap_or("OrcaCode default".into());
        (
            json!({"defaultLabel":label,"defaultEffort":null,"models":models,"efforts":union_efforts(&models),"discovered":!models.is_empty(),"providers":summaries}),
            windows,
        )
    } else {
        let entries = parse_orca_lines(legacy.unwrap_or(""));
        let models:Vec<_>=entries.iter().map(|m|{let size=m["window"].as_f64().filter(|n|*n!=0.0);if size.is_some(){windows.push(json!([m["id"],m["window"]]));}json!({"value":m["id"],"label":m["id"],"description":size.map(|n|format!("{}k context",(n/1000.0).round())).unwrap_or_default(),"efforts":["low","medium","high"]})}).collect();
        let label = nonempty(settings, "provider")
            .and_then(|p| settings["models"][p].as_str())
            .unwrap_or("OrcaCode default");
        (
            json!({"defaultLabel":label,"defaultEffort":null,"models":models,"efforts":if models.is_empty(){vec![]}else{vec!["low","medium","high"]},"discovered":!models.is_empty()}),
            windows,
        )
    }
}

use std::{
    collections::HashMap,
    future::Future,
    path::{Path, PathBuf},
    pin::Pin,
};
#[derive(Clone, Debug, PartialEq)]
pub struct Probe {
    pub bin: String,
    pub args: Vec<String>,
    pub timeout_ms: u64,
    pub max_stdout_bytes: usize,
    pub stdin_null: bool,
}
#[derive(Clone, Debug, Default)]
pub struct ProbeReply {
    /// None on non-zero exit, timeout or failure to start. Never expose stderr.
    pub stdout: Option<String>,
    pub stderr: String,
}
#[derive(Clone, Debug, PartialEq)]
pub struct ClaudeProbe {
    pub bin: Option<String>,
    pub cwd: PathBuf,
    pub timeout_ms: u64,
    pub setting_sources: Vec<String>,
    pub strict_mcp_config: bool,
    pub permission_mode: &'static str,
}
/// ACH-282's one-shot engine-host query, as discoverClaudeModels sends it.
/// The caller supplies the already scrubbed process environment; it is never logged.
pub fn claude_host_query(probe: &ClaudeProbe, env: &HashMap<String, String>) -> Value {
    json!({"engine":"claude", "bin":probe.bin, "cwd":probe.cwd, "env":env,
        "kind":"models", "claude":{"settingSources":probe.setting_sources,
        "strictMcpConfig":probe.strict_mcp_config,"permissionMode":probe.permission_mode}})
}

/// A refused or malformed host reply must not replace the last known catalog.
pub fn claude_host_models(answer: &Value) -> Result<Vec<Value>, String> {
    if answer["ok"] == true {
        if let Some(rows) = answer["models"].as_array() { return Ok(rows.clone()); }
    }
    Err(match answer.get("error").filter(|v| !v.is_null()) {
        Some(Value::String(s)) => s.clone(),
        Some(v) => super::routes::js_string(v),
        None => "Claude Code listed no models.".into(),
    })
}
pub type ProbeFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;
/// The engine layer implements IO: no ambient PATH, HOME, credentials, hooks, or prompt turn here.
/// Claude probes use an idle prompt stream, call supportedModels and always close, even on error.
pub trait DiscoveryIo {
    fn read(&self, path: &Path) -> Option<String>;
    fn run(&self, probe: Probe) -> ProbeFuture<'_, ProbeReply>;
    fn claude(&self, probe: ClaudeProbe) -> ProbeFuture<'_, Result<Vec<Value>, String>>;
}
#[derive(Clone, Debug)]
pub struct Discovery {
    pub catalog: Value,
    pub windows: Vec<Value>,
}
fn json_file(io: &impl DiscoveryIo, path: &Path) -> Value {
    io.read(path)
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or(Value::Null)
}
fn probe(bin: &str, args: &[&str], stdin_null: bool) -> Probe {
    Probe {
        bin: bin.into(),
        args: args.iter().map(|s| (*s).into()).collect(),
        timeout_ms: 30_000,
        max_stdout_bytes: if stdin_null {
            1024 * 1024
        } else {
            16 * 1024 * 1024
        },
        stdin_null,
    }
}
fn json_catalog(raw: Option<&str>) -> Result<Option<Vec<Value>>, String> {
    let Some(raw) = raw else { return Ok(None) };
    let Ok(v) = serde_json::from_str::<Value>(raw) else {
        return Ok(None);
    };
    if v.is_null() {
        return Ok(None);
    }
    v.as_array()
        .or_else(|| v["models"].as_array())
        .cloned()
        .map(Some)
        .ok_or_else(|| "Codex catalog is not an array.".into())
}
/// Top-level TOML strings before the first table; mirrors the CLI config reader, not full TOML.
pub fn codex_config_value(input: &str, key: &str) -> Option<String> {
    let mut end = input.len();
    let mut offset = 0;
    for line in input.split_inclusive('\n') {
        if js_trim(line).starts_with('[') {
            end = offset;
            break;
        }
        offset += line.len();
    }
    let input = &input[..end];
    let mut offset = 0;
    for line in input.split_inclusive('\n') {
        let start =
            input[offset..].trim_start_matches(|c: char| js_trim(&c.to_string()).is_empty());
        if let Some(rest) = start.strip_prefix(key) {
            let rest = rest.trim_start_matches(|c: char| js_trim(&c.to_string()).is_empty());
            if let Some(rest) = rest.strip_prefix('=') {
                let rest = rest.trim_start_matches(|c: char| js_trim(&c.to_string()).is_empty());
                if let Some(rest) = rest.strip_prefix('"') {
                    if let Some(end) = rest.find('"') {
                        return Some(rest[..end].into());
                    }
                }
            }
        }
        offset += line.len();
    }
    None
}
pub fn orca_config_dir(home: &Path, env: &HashMap<String, String>) -> PathBuf {
    if let Some(dir) = env
        .get("ORCA_CONFIG_DIR")
        .filter(|s| !js_trim(s).is_empty())
    {
        return PathBuf::from(dir);
    }
    if let Some(dir) = env
        .get("XDG_CONFIG_HOME")
        .filter(|s| !js_trim(s).is_empty())
    {
        return Path::new(dir).join("orcacode");
    }
    home.join(".config/orcacode")
}
pub async fn discover(
    io: &impl DiscoveryIo,
    engine: &str,
    bin: Option<&str>,
    home: &Path,
    env: &HashMap<String, String>,
) -> Result<Discovery, String> {
    if engine != "claude" && bin.is_none() {
        return Ok(Discovery {
            catalog: empty(engine),
            windows: vec![],
        });
    }
    let mut windows = vec![];
    let catalog = match engine {
        "claude" => {
            let list = io
                .claude(ClaudeProbe {
                    bin: bin.map(String::from),
                    cwd: home.into(),
                    timeout_ms: 45_000,
                    setting_sources: vec![],
                    strict_mcp_config: true,
                    permission_mode: "default",
                })
                .await?;
            claude(&list, &json_file(io, &home.join(".claude/settings.json")))
        }
        "codex" => {
            let dir = env
                .get("CODEX_HOME")
                .map(PathBuf::from)
                .unwrap_or_else(|| home.join(".codex"));
            let reply = io
                .run(probe(bin.unwrap(), &["debug", "models"], false))
                .await;
            let rows = match json_catalog(reply.stdout.as_deref())? {
                Some(rows) => rows,
                None => json_catalog(io.read(&dir.join("models_cache.json")).as_deref())?
                    .unwrap_or_default(),
            };
            let config = io.read(&dir.join("config.toml")).unwrap_or_default();
            codex(
                &rows,
                codex_config_value(&config, "model").as_deref(),
                codex_config_value(&config, "model_reasoning_effort").as_deref(),
            )
        }
        "antigravity" => antigravity(
            io.run(probe(bin.unwrap(), &["models"], true))
                .await
                .stdout
                .as_deref(),
        ),
        "orcacode" => {
            let providers = io
                .run(probe(bin.unwrap(), &["--list-providers", "--json"], false))
                .await
                .stdout;
            let mut catalogs = serde_json::Map::new();
            let mut legacy = None;
            if let Some(listed) = orca_providers(providers.as_deref()) {
                let jobs = listed["providers"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter(|p| p["configured"] == true)
                    .map(|p| {
                        let id = p["id"].as_str().unwrap().to_string();
                        let request = probe(
                            bin.unwrap(),
                            &["--provider", &id, "--list-models", "--json"],
                            false,
                        );
                        async move {
                            let reply = io.run(request).await;
                            (id, json!({"stdout":reply.stdout,"stderr":reply.stderr}))
                        }
                    });
                catalogs.extend(futures_util::future::join_all(jobs).await);
            } else {
                legacy = io
                    .run(probe(bin.unwrap(), &["--list-models"], false))
                    .await
                    .stdout;
            }
            let (catalog, found) = orca(
                providers.as_deref(),
                &Value::Object(catalogs),
                legacy.as_deref(),
                &if orca_providers(providers.as_deref()).is_none() {
                    json_file(io, &orca_config_dir(home, env).join("config.json"))
                } else {
                    Value::Null
                },
            );
            windows = found;
            catalog
        }
        _ => return Err("Unknown engine.".into()),
    };
    Ok(Discovery { catalog, windows })
}
#[derive(Default)]
pub struct ContextWindows(HashMap<String, Value>);
impl ContextWindows {
    pub fn apply(&mut self, windows: &[Value]) {
        for row in windows {
            if let (Some(id), Some(size)) = (row[0].as_str(), row.get(1)) {
                self.0.insert(id.into(), size.clone());
            }
        }
    }
    /// orcacodeWindowEntries: every window by its key (`provider::model` or model), for the turn spec.
    pub fn entries(&self) -> serde_json::Map<String, Value> {
        let mut keys: Vec<&String> = self.0.keys().collect();
        keys.sort();
        keys.into_iter().map(|k| (k.clone(), self.0[k].clone())).collect()
    }
    pub fn get(&self, model: &str, provider: Option<&str>) -> Option<&Value> {
        provider
            .filter(|p| !p.is_empty())
            .and_then(|p| self.0.get(&format!("{p}::{model}")))
            .or_else(|| self.0.get(model))
    }
}
