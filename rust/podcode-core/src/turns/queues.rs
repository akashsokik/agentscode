//! Each agent's prompts waiting behind its turn, on disk so a restart keeps them (server/promptQueues.ts,
//! ACH-106): queued-prompts.json, compact JSON, mode 0600, written whole through a temporary file.
//!
//! A prompt is `queued` when sent to the runner, `running` from its turn's start, and gone once that
//! turn ends or the runner cancels it. Saving (ACH-232) is debounced: a change is written about
//! `delay` later, one write at a time, and changes made meanwhile go in the next one. `flush` writes
//! now; `freeze` (PodCode closing) flushes, and nothing changes after.

use crate::js;
use serde_json::{Map, Value};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

/// The log the store writes its own lines to (never the user's prompts).
pub type Log = Arc<dyn Fn(&str) + Send + Sync>;

struct State {
    /// Each agent's prompts, in the order agents first had one (a JavaScript Map's order).
    agents: Map<String, Value>,
    frozen: bool,
    /// The debounce timer, by its number; None when no write is waiting.
    timer: Option<u64>,
    timers: u64,
    writing: bool,
    dirty: bool,
    generation: u64,
}

struct Shared {
    file: PathBuf,
    log: Log,
    delay: Duration,
    now: Arc<dyn Fn() -> f64 + Send + Sync>,
    state: Mutex<State>,
    settled: Condvar,
}

/// queued-prompts.json for every agent.
#[derive(Clone)]
pub struct PromptQueues {
    shared: Arc<Shared>,
}

/// A queue entry as promptQueues.ts isPending checks it.
fn is_pending(value: &Value) -> bool {
    let Some(p) = value.as_object() else { return false };
    js::string(p.get("entryId")).is_some()
        && js::string(p.get("prompt")).is_some()
        && p.get("task").is_some_and(|t| t.is_object() || t.is_array())
        && p.get("images").is_some_and(Value::is_array)
        && matches!(js::string(p.get("state")), Some("queued" | "running"))
}

fn entry_id(p: &Value) -> Option<&str> {
    js::string(p.get("entryId"))
}

fn list(agents: &Map<String, Value>, agent_id: &str) -> Vec<Value> {
    agents.get(agent_id).and_then(Value::as_array).cloned().unwrap_or_default()
}

/// The file's text: `JSON.stringify({ version: 1, agents })`.
fn body(agents: &Map<String, Value>) -> String {
    let mut out = Map::new();
    js::set(&mut out, "version", Value::from(1));
    js::set(&mut out, "agents", Value::Object(agents.clone()));
    js::stringify(&Value::Object(out))
}

/// Written readable by this user only: the user's own words.
fn write_private(path: &Path, text: &str) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        let mut f = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(path)?;
        // A stale temporary may be world-readable. Tighten the opened file
        // before writing any of the user's prompt, including on a partial write.
        f.set_permissions(std::fs::Permissions::from_mode(0o600))?;
        f.write_all(text.as_bytes())
    }
    #[cfg(not(unix))]
    {
        std::fs::write(path, text)
    }
}

fn sibling(file: &Path, suffix: &str) -> PathBuf {
    file.with_file_name(format!("{}{suffix}", file.file_name().and_then(|n| n.to_str()).unwrap_or("queued-prompts.json")))
}

fn base(file: &Path) -> String {
    file.file_name().and_then(|n| n.to_str()).unwrap_or("").to_string()
}

impl PromptQueues {
    /// `now` is `Date.now()` for the name of a file set aside; `delay` the debounce (250 ms in the app).
    pub fn new(file: impl Into<PathBuf>, log: Log, delay: Duration, now: Arc<dyn Fn() -> f64 + Send + Sync>) -> Self {
        let state = State { agents: Map::new(), frozen: false, timer: None, timers: 0, writing: false, dirty: false, generation: 0 };
        PromptQueues { shared: Arc::new(Shared { file: file.into(), log, delay, now, state: Mutex::new(state), settled: Condvar::new() }) }
    }

    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.shared.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn file(&self) -> &Path {
        &self.shared.file
    }

    /// The file left by the last run. Missing: empty. Unreadable: moved aside (`.corrupt-<time>`),
    /// said in the log without quoting it, and the queues start empty.
    pub fn load(&self) -> Map<String, Value> {
        let mut s = self.state();
        s.agents = Map::new();
        let Ok(bytes) = std::fs::read(&self.shared.file) else { return s.agents.clone() };
        let text = String::from_utf8_lossy(&bytes);
        let why = match js::parse(&text) {
            None => Some("not valid JSON"),
            Some(data) => match data.get("agents").filter(|a| a.is_object() || a.is_array()) {
                Some(agents) if data.is_object() => {
                    let entries: Vec<(String, Value)> = match agents {
                        Value::Object(m) => js::ordered(m).into_iter().map(|(k, v)| (k.clone(), v.clone())).collect(),
                        Value::Array(items) => items.iter().enumerate().map(|(i, v)| (i.to_string(), v.clone())).collect(),
                        _ => Vec::new(),
                    };
                    for (agent_id, list) in entries {
                        let Some(items) = list.as_array() else { continue };
                        let kept: Vec<Value> = items.iter().filter(|p| is_pending(p)).cloned().collect();
                        if !kept.is_empty() {
                            js::set(&mut s.agents, &agent_id, Value::Array(kept));
                        }
                    }
                    None
                }
                _ => Some("not a queue file"),
            },
        };
        if let Some(why) = why {
            let aside = sibling(&self.shared.file, &format!(".corrupt-{}", js::number_string((self.shared.now)())));
            let _ = std::fs::rename(&self.shared.file, aside);
            (self.shared.log)(&format!("[queues] {} could not be read ({why}); moved aside, starting with empty queues.", base(&self.shared.file)));
            s.agents = Map::new();
        }
        s.agents.clone()
    }

    /// What every agent has waiting, as a copy.
    pub fn snapshot(&self) -> Map<String, Value> {
        self.state().agents.clone()
    }

    /// PodCode is closing: what is in memory goes to disk now, and nothing changes after.
    pub fn freeze(&self) {
        let mut s = self.state();
        s.frozen = true;
        self.flush_locked(&mut s);
    }

    pub fn add(&self, agent_id: &str, prompt: Value) {
        let mut s = self.state();
        if s.frozen {
            return;
        }
        let id = entry_id(&prompt).map(str::to_string);
        let mut items: Vec<Value> = list(&s.agents, agent_id).into_iter().filter(|p| entry_id(p).map(str::to_string) != id).collect();
        items.push(prompt);
        js::set(&mut s.agents, agent_id, Value::Array(items));
        self.save(&mut s);
    }

    /// Its turn started: from now on a restart cuts it rather than running it again.
    pub fn started(&self, agent_id: &str, entry: &str) {
        let mut s = self.state();
        if s.frozen {
            return;
        }
        let mut items = list(&s.agents, agent_id);
        let Some(p) = items.iter_mut().find(|p| entry_id(p) == Some(entry)) else { return };
        if js::string(p.get("state")) == Some("running") {
            return;
        }
        if let Some(m) = p.as_object_mut() {
            js::set(m, "state", Value::from("running"));
        }
        js::set(&mut s.agents, agent_id, Value::Array(items));
        self.save(&mut s);
    }

    /// The agent's turn ended: its running prompt is done.
    pub fn ended(&self, agent_id: &str) {
        let mut s = self.state();
        if s.frozen {
            return;
        }
        let items = list(&s.agents, agent_id);
        if !items.iter().any(|p| js::string(p.get("state")) == Some("running")) {
            return;
        }
        let kept = items.into_iter().filter(|p| js::string(p.get("state")) != Some("running")).collect();
        self.set_in(&mut s, agent_id, kept);
    }

    /// The runner dropped it (stopped by the user, or its session closed).
    pub fn cancelled(&self, agent_id: &str, entry: &str) {
        let mut s = self.state();
        if s.frozen {
            return;
        }
        let items = list(&s.agents, agent_id);
        if !items.iter().any(|p| entry_id(p) == Some(entry)) {
            return;
        }
        let kept = items.into_iter().filter(|p| entry_id(p) != Some(entry)).collect();
        self.set_in(&mut s, agent_id, kept);
    }

    /// Whether this prompt is one the next start would replay.
    pub fn has(&self, agent_id: &str, entry: Option<&str>) -> bool {
        let Some(entry) = entry.filter(|e| !e.is_empty()) else { return false };
        list(&self.state().agents, agent_id).iter().any(|p| entry_id(p) == Some(entry))
    }

    /// Replaces an agent's list, as the start settles it. Not held back when frozen, as in TypeScript.
    pub fn set(&self, agent_id: &str, items: Vec<Value>) {
        let mut s = self.state();
        self.set_in(&mut s, agent_id, items);
    }

    fn set_in(&self, s: &mut State, agent_id: &str, items: Vec<Value>) {
        if items.is_empty() {
            js::remove(&mut s.agents, agent_id);
        } else {
            js::set(&mut s.agents, agent_id, Value::Array(items));
        }
        self.save(s);
    }

    pub fn clear(&self, agent_id: &str) {
        let mut s = self.state();
        if s.frozen || !s.agents.contains_key(agent_id) {
            return;
        }
        js::remove(&mut s.agents, agent_id);
        self.save(&mut s);
    }

    /// A change to write about `delay` from now; a write under way picks it up when it ends.
    fn save(&self, s: &mut State) {
        s.dirty = true;
        if s.timer.is_some() || s.writing {
            return;
        }
        self.schedule(s);
    }

    fn schedule(&self, s: &mut State) {
        s.timers += 1;
        let token = s.timers;
        s.timer = Some(token);
        let me = self.clone();
        let delay = self.shared.delay;
        std::thread::spawn(move || {
            std::thread::sleep(delay);
            if let Some((text, generation)) = me.start_write(token) {
                me.finish_write(&text, generation);
            }
        });
    }

    // Consume the timer and claim the write together. Otherwise wait_idle can
    // observe neither a timer nor a writer while the snapshot is still dirty.
    fn start_write(&self, token: u64) -> Option<(String, u64)> {
        let mut s = self.state();
        if s.timer != Some(token) {
            return None;
        }
        s.timer = None;
        s.dirty = false;
        s.generation += 1;
        s.writing = true;
        Some((body(&s.agents), s.generation))
    }

    fn finish_write(&self, text: &str, generation: u64) {
        let tmp = sibling(&self.shared.file, ".tmp-async");
        let wrote = self.shared.file.parent().map_or(Ok(()), std::fs::create_dir_all).and_then(|()| write_private(&tmp, text));
        let mut s = self.state();
        match wrote {
            // A flush since this write began wrote newer content: never this older one over it.
            // Checked and renamed under the lock, so no flush comes in between.
            Ok(()) if generation != s.generation => {
                let _ = std::fs::remove_file(&tmp);
            }
            Ok(()) => {
                if let Err(err) = std::fs::rename(&tmp, &self.shared.file) {
                    (self.shared.log)(&format!("[queues] could not save {}: {err}", base(&self.shared.file)));
                }
            }
            Err(err) => (self.shared.log)(&format!("[queues] could not save {}: {err}", base(&self.shared.file))),
        }
        s.writing = false;
        if s.dirty && s.timer.is_none() && !s.frozen {
            self.schedule(&mut s);
        }
        self.shared.settled.notify_all();
    }

    /// Writes what is in memory now, synchronously (closing, a test, or a caller that must see it on disk).
    pub fn flush(&self) {
        self.flush_locked(&mut self.state());
    }

    fn flush_locked(&self, s: &mut State) {
        if s.timer.take().is_some() {
            self.shared.settled.notify_all();
        }
        if !s.dirty && !s.writing {
            return;
        }
        s.dirty = false;
        s.generation += 1;
        let tmp = sibling(&self.shared.file, ".tmp");
        let text = body(&s.agents);
        let wrote = self.shared.file.parent().map_or(Ok(()), std::fs::create_dir_all).and_then(|()| write_private(&tmp, &text)).and_then(|()| std::fs::rename(&tmp, &self.shared.file));
        if let Err(err) = wrote {
            (self.shared.log)(&format!("[queues] could not save {}: {err}", base(&self.shared.file)));
        }
    }

    /// Whether a write is waiting or under way.
    pub fn pending(&self) -> bool {
        let s = self.state();
        s.timer.is_some() || s.writing
    }

    /// Blocks until no write is waiting or under way (tests and contract mode's idle).
    pub fn wait_idle(&self) {
        let mut s = self.state();
        while s.timer.is_some() || s.writing {
            s = self.shared.settled.wait_timeout(s, self.shared.delay + Duration::from_millis(5)).map(|(g, _)| g).unwrap_or_else(|e| e.into_inner().0);
        }
    }
}

#[cfg(test)]
#[path = "queues_tests.rs"]
mod tests;
