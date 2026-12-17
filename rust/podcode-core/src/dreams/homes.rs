use super::*;
use regex::Regex;
use std::sync::Arc;

pub const SOUL_LIMIT: usize = 8000;
pub const MEMORY_LIMIT: usize = 8000;
pub const MEMORY_TEXT_LIMIT: usize = 1000;
pub const MEMORY_WHY_LIMIT: usize = 500;
pub use super::secrets::looks_secret;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub id: String,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub why: Option<String>,
    pub created_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dream_id: Option<String>,
}
impl Entry {
    pub fn new(id: String, text: String, why: String, now: i64, dream_id: Option<&str>) -> Self {
        Self {
            id,
            text,
            why: nonempty(why),
            created_at: now.div_euclid(1000) * 1000,
            agent_id: None,
            from: None,
            dream_id: dream_id.filter(|s| !s.is_empty()).map(str::to_owned),
        }
    }
}
pub(crate) fn nonempty(s: String) -> Option<String> {
    (!s.is_empty()).then_some(s)
}
#[derive(Debug, Clone, Serialize)]
pub struct Change {
    pub entry: Entry,
    pub added: bool,
    pub entries: Vec<Entry>,
}

pub fn reserved_home_file(relative: &str) -> bool {
    let first = relative.split(['/', '\\']).next().unwrap_or("");
    Regex::new(r"(?i)^(?:soul\.md|memory\.md(?:\.tmp)?|soul\.proposed\.[^/\\]*|dreams?[.-][^/\\]*|dreaming\.[^/\\]*|\.dream[^/\\]*|\.prompt\.json|history)$").unwrap().is_match(first)
}
pub fn render_memory(name: &str, entries: &[Entry]) -> String {
    let mut text=format!("# What {name} remembers\n\nPodCode keeps this file. {name} adds entries with the remember tool and removes them with forget; you can edit or delete them in the app.\n");
    for e in entries {
        render_entry(&mut text, e, false);
    }
    text
}
pub(crate) fn render_entry(text: &mut String, e: &Entry, profile: bool) {
    text.push_str(&format!("\n## {} ({})", e.id, iso(e.created_at)));
    if profile {
        if let Some(id) = &e.agent_id {
            text.push_str(&format!(" [agent {id}]"));
        }
    }
    if let Some(id) = &e.dream_id {
        text.push_str(&format!(" [dream {id}]"));
    }
    text.push('\n');
    if e.text.starts_with(['#', '\\'])
        || e.text.starts_with("Why:")
        || (profile && e.text.starts_with("From:"))
    {
        text.push('\\');
    }
    text.push_str(&e.text);
    text.push('\n');
    if let Some(why) = &e.why {
        if !why.is_empty() {
            text.push_str(&format!("Why: {why}\n"));
        }
    }
    if profile {
        if let Some(from) = &e.from {
            if !from.is_empty() {
                text.push_str(&format!("From: {from}\n"));
            }
        }
    }
}
pub fn parse_memory(text: &str) -> Vec<Entry> {
    parse_entries(text, false)
}
pub(crate) fn parse_entries(text: &str, profile: bool) -> Vec<Entry> {
    let pattern = if profile {
        r"^## ([0-9a-f]{8}) \(([^)]+)\)((?: \[(?:agent|dream) [\w.-]+\])*)\s*$"
    } else {
        r"^## ([0-9a-f]{8}) \(([^)]+)\)(?: \[dream ([\w.-]+)\])?\s*$"
    };
    let re = Regex::new(&js_pattern(pattern)).unwrap();
    let tags = Regex::new(&js_pattern(r"\[(agent|dream) ([\w.-]+)\]")).unwrap();
    let mut out = Vec::new();
    let mut current: Option<(Entry, Vec<String>)> = None;
    fn close(current: &mut Option<(Entry, Vec<String>)>, out: &mut Vec<Entry>) {
        if let Some((mut e, lines)) = current.take() {
            if !lines.is_empty() {
                e.text = flat(&lines.join(" "));
                out.push(e);
            }
        }
    }
    for raw in text.split('\n') {
        if let Some(c) = re.captures(raw) {
            close(&mut current, &mut out);
            let mut e = Entry::new(c[1].into(), String::new(), String::new(), date(&c[2]), None);
            e.created_at = date(&c[2]);
            if profile {
                for t in tags.captures_iter(&c[3]) {
                    if &t[1] == "agent" {
                        e.agent_id = Some(t[2].into());
                    } else {
                        e.dream_id = Some(t[2].into());
                    }
                }
            } else {
                e.dream_id = c.get(3).map(|s| s.as_str().into());
            }
            current = Some((e, vec![]));
            continue;
        }
        if raw.starts_with('#') {
            close(&mut current, &mut out);
            continue;
        }
        let line = trim(raw);
        if line.is_empty() {
            continue;
        }
        if let Some((e, lines)) = &mut current {
            if let Some(why) = line.strip_prefix("Why:") {
                e.why = nonempty(flat(why));
            } else if profile && line.starts_with("From:") {
                e.from = nonempty(flat(&line[5..]));
            } else {
                lines.push(line.strip_prefix('\\').unwrap_or(line).into());
            }
        }
    }
    close(&mut current, &mut out);
    out
}
pub fn cap_memory(name: &str, entries: &[Entry]) -> (Vec<Entry>, usize) {
    let mut kept = entries.len();
    while kept > 0 && len(&render_memory(name, &entries[..kept])) > MEMORY_LIMIT {
        kept -= 1;
    }
    (entries[..kept].to_vec(), entries.len() - kept)
}
pub fn check_entry(text: &Value, why: &Value) -> Result<(String, String)> {
    let text = flat(&string(text));
    let why = flat(&string(why));
    if text.is_empty() {
        return Err(Error::new(400, "Say what to remember."));
    }
    if len(&text) > MEMORY_TEXT_LIMIT {
        return Err(Error::new(
            400,
            "Keep each memory under 1000 characters; save the gist and where to find the rest.",
        ));
    }
    if len(&why) > MEMORY_WHY_LIMIT {
        return Err(Error::new(400, "Keep the reason under 500 characters."));
    }
    if looks_secret(&text) || looks_secret(&why) {
        return Err(Error::new(400,"That looks like a password, key or token. Never store secrets in memory; note where the secret lives instead, such as process.env.NAME or a keychain item."));
    }
    Ok((text, why))
}

pub struct AgentHomes {
    pub root: PathBuf,
    pub runtime: Arc<dyn Runtime>,
}

/// A private, same-directory replacement. Dropping it leaves the live file alone.
pub struct PreparedSoul {
    file: tempfile::NamedTempFile,
    target: PathBuf,
    text: String,
}

impl PreparedSoul {
    pub fn commit(self) -> Result<String> {
        self.file.persist(&self.target).map_err(|e| e.error)?;
        crate::file_cache::shared().forget(&self.target);
        Ok(self.text)
    }
}

fn soul_text(text: &str) -> (String, String) {
    let text = slice(trim(text), SOUL_LIMIT);
    let contents = if text.is_empty() { String::new() } else { format!("{text}\n") };
    (text, contents)
}

impl AgentHomes {
    pub fn new(root: PathBuf, runtime: Arc<dyn Runtime>) -> Self {
        Self { root, runtime }
    }
    pub fn path(&self, id: &str) -> Result<PathBuf> {
        child(&self.root, id)
    }
    pub fn ensure(&self, agent: &Agent) -> Result<PathBuf> {
        let home = self.path(&agent.id)?;
        fs::create_dir_all(&home)?;
        let file = home.join("soul.md");
        if !file.exists() {
            let s = trim(&agent.instructions);
            fs::write(
                file,
                if s.is_empty() {
                    String::new()
                } else {
                    format!("{s}\n")
                },
            )?;
        }
        Ok(home)
    }
    pub fn workspace(&self, agent: &Agent) -> Result<PathBuf> {
        let dir = self.ensure(agent)?.join("workspace");
        fs::create_dir_all(&dir)?;
        Ok(dir)
    }
    /// soul.md's text, read again only when the file changed (ACH-570).
    pub fn soul_file(&self, agent: &Agent) -> Result<String> {
        let file = self.ensure(agent)?.join("soul.md");
        Ok(crate::file_cache::shared().read_or(&file, str::to_string, String::new).map(|text| text.as_ref().clone()).unwrap_or_default())
    }
    pub fn read_soul(&self, agent: &Agent) -> Result<String> {
        Ok(slice(trim(&self.soul_file(agent)?), SOUL_LIMIT))
    }
    pub fn write_soul(&self, agent: &Agent, text: &str) -> Result<String> {
        let (text, contents) = soul_text(text);
        let file = self.ensure(agent)?.join("soul.md");
        fs::write(&file, contents)?;
        // Written in place: the stamp may not move within one mtime tick.
        crate::file_cache::shared().forget(&file);
        Ok(text)
    }

    /// Validate and write instructions before a live access request, but publish
    /// them only after acceptance and revalidation of the agent under the lock.
    pub fn prepare_soul(&self, agent: &Agent, text: &str) -> Result<PreparedSoul> {
        use std::io::Write;
        let home = self.path(&agent.id)?;
        fs::create_dir_all(&home)?;
        // Follow an existing instructions link as write_soul does. Stage beside
        // the destination so publication neither replaces the link nor crosses devices.
        let path = home.join("soul.md");
        let target = if path.is_symlink() { path.canonicalize()? } else { path };
        match fs::metadata(&target) {
            Ok(meta) if meta.is_file() => { fs::OpenOptions::new().write(true).open(&target)?; }
            Ok(_) => return Err(Error::new(500, "Cannot update instructions: soul.md is not a regular file.")),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.into()),
        }
        let (text, contents) = soul_text(text);
        let mut file = tempfile::NamedTempFile::new_in(target.parent().unwrap_or(&home))?;
        file.write_all(contents.as_bytes())?;
        Ok(PreparedSoul { file, target, text })
    }

    /// memory.md's entries, parsed again only when the file changed (ACH-570).
    pub fn memory(&self, agent: &Agent) -> Result<Vec<Entry>> {
        let file = self.path(&agent.id)?.join("memory.md");
        Ok(crate::file_cache::shared().read_or(&file, parse_memory, Vec::new).map(|entries| entries.as_ref().clone()).unwrap_or_default())
    }
    pub fn memory_text(&self, agent: &Agent) -> Result<String> {
        Ok(read(&self.path(&agent.id)?.join("memory.md")))
    }
    pub fn restore_memory(&self, agent: &Agent, text: &str) -> Result<()> {
        let file = self.path(&agent.id)?.join("memory.md");
        if text.is_empty() {
            remove(&file)
        } else {
            self.ensure(agent)?;
            atomic(&file, text)
        }
    }
    pub fn seen(&self, agent: &Agent) -> Result<Value> {
        let v: Value = serde_json::from_str(&read(&self.path(&agent.id)?.join(".prompt.json")))
            .unwrap_or(Value::Null);
        Ok(if v.is_object() {
            v
        } else {
            serde_json::json!({})
        })
    }
    pub fn set_seen(&self, agent: &Agent, keys: &Value) -> Result<()> {
        json_file(
            &self.ensure(agent)?.join(".prompt.json"),
            keys,
            false,
            false,
        )
    }
    pub fn handoff(&self, agent: &Agent) -> Result<Option<Value>> {
        let v: Value = serde_json::from_str(&read(&self.path(&agent.id)?.join(".handoff.json")))
            .unwrap_or(Value::Null);
        let valid = |v: &Value| {
            v.as_str()
                .is_some_and(|s| ["claude", "codex", "orcacode", "antigravity"].contains(&s))
        };
        Ok(
            (valid(&v["from"]) && valid(&v["to"]) && v["body"].is_string())
                .then(|| serde_json::json!({"from":v["from"],"to":v["to"],"body":v["body"]})),
        )
    }
    pub fn set_handoff(&self, agent: &Agent, value: Option<&Value>) -> Result<()> {
        match value {
            None => remove(&self.path(&agent.id)?.join(".handoff.json")),
            Some(v) => json_file(&self.ensure(agent)?.join(".handoff.json"), v, false, false),
        }
    }
    pub fn remember(
        &self,
        agent: &Agent,
        text: &Value,
        why: &Value,
        dream_id: Option<&str>,
    ) -> Result<Change> {
        let (text, why) = check_entry(text, why)?;
        let mut entries = self.memory(agent)?;
        if let Some(entry) = entries.iter().find(|e| e.text == text) {
            return Ok(Change {
                entry: entry.clone(),
                added: false,
                entries,
            });
        }
        let entry = Entry::new(
            fresh(self.runtime.as_ref(), entries.iter().map(|e| e.id.clone())),
            text,
            why,
            self.runtime.now(),
            dream_id,
        );
        entries.push(entry.clone());
        self.write(agent, &entries, Some("Memory is full"))?;
        Ok(Change {
            entry,
            added: true,
            entries,
        })
    }
    pub fn update(
        &self,
        agent: &Agent,
        id: &str,
        text: &Value,
        why: Option<&Value>,
        dream_id: Option<&str>,
    ) -> Result<Change> {
        let mut entries = self.memory(agent)?;
        let i = entries
            .iter()
            .position(|e| e.id == id)
            .ok_or_else(|| Error::new(404, "That memory entry is gone."))?;
        let old = &entries[i];
        let (text, why) = check_entry(text, why.unwrap_or(&serde_json::to_value(&old.why)?))?;
        if entries.iter().any(|e| e.id != id && e.text == text) {
            return Err(Error::new(409, "Another memory entry already says that."));
        }
        let mut entry = old.clone();
        entry.text = text;
        entry.why = nonempty(why);
        if let Some(tag) = dream_id {
            entry.dream_id = nonempty(tag.into());
        }
        entries[i] = entry.clone();
        self.write(agent, &entries, Some("That would make memory too long"))?;
        Ok(Change {
            entry,
            added: false,
            entries,
        })
    }
    pub fn merge(
        &self,
        agent: &Agent,
        ids: &[String],
        text: &Value,
        why: &Value,
        dream_id: Option<&str>,
    ) -> Result<Change> {
        let (text, why) = check_entry(text, why)?;
        let entries = self.memory(agent)?;
        let ids: std::collections::HashSet<_> = ids.iter().collect();
        if ids.len() < 2 {
            return Err(Error::new(400, "Merge needs two or more entries."));
        }
        if ids.iter().any(|id| !entries.iter().any(|e| &&e.id == id)) {
            return Err(Error::new(404, "That memory entry is gone."));
        }
        if entries
            .iter()
            .any(|e| !ids.contains(&e.id) && e.text == text)
        {
            return Err(Error::new(409, "Another memory entry already says that."));
        }
        let keep = entries
            .iter()
            .find(|e| ids.contains(&e.id) && e.text == text);
        let added = keep.is_none();
        let (entry, next) = if let Some(keep) = keep {
            let mut e = keep.clone();
            if !why.is_empty() {
                e.why = Some(why);
            }
            if let Some(tag) = dream_id {
                e.dream_id = nonempty(tag.into());
            }
            let next = entries
                .iter()
                .filter(|v| v.id == keep.id || !ids.contains(&v.id))
                .map(|v| {
                    if v.id == keep.id {
                        e.clone()
                    } else {
                        v.clone()
                    }
                })
                .collect::<Vec<_>>();
            (e, next)
        } else {
            let e = Entry::new(
                fresh(self.runtime.as_ref(), entries.iter().map(|e| e.id.clone())),
                text,
                why,
                self.runtime.now(),
                dream_id,
            );
            let mut next = entries
                .into_iter()
                .filter(|e| !ids.contains(&e.id))
                .collect::<Vec<_>>();
            next.push(e.clone());
            (e, next)
        };
        self.write(agent, &next, Some("That would make memory too long"))?;
        Ok(Change {
            entry,
            added,
            entries: next,
        })
    }
    pub fn forget(&self, agent: &Agent, id: &str) -> Result<Change> {
        let mut entries = self.memory(agent)?;
        let i = entries
            .iter()
            .position(|e| e.id == trim(id))
            .ok_or_else(|| Error::new(404, "No memory entry with that id."))?;
        let entry = entries.remove(i);
        self.write(agent, &entries, None)?;
        Ok(Change {
            entry,
            added: false,
            entries,
        })
    }
    pub fn archive_root(&self) -> PathBuf {
        self.root
            .parent()
            .unwrap_or(Path::new("."))
            .join("archive/agents")
    }
    fn write(&self, agent: &Agent, entries: &[Entry], over: Option<&str>) -> Result<()> {
        let text = render_memory(&agent.name, entries);
        if let Some(over) = over {
            if len(&text) > MEMORY_LIMIT
                && len(&text) > len(&render_memory(&agent.name, &self.memory(agent)?))
            {
                return Err(Error::new(400,format!("{over} (about 8000 characters). Consolidate related entries into one with forget and remember, or forget ones that no longer matter, then try again.")));
            }
        }
        atomic(&self.ensure(agent)?.join("memory.md"), text)
    }
}
