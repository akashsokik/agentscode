use super::*;
use super::{
    apply::write_history,
    digest::{array, text},
    dream::{dream, Model, Options, DREAM_TIMEOUT_MS},
    homes::{AgentHomes, Entry, SOUL_LIMIT},
    profile::ProfileStore,
    records::*,
};
use serde_json::json;
use std::{
    collections::HashMap,
    io::Write,
    sync::{Arc, Mutex},
    time::{Duration, UNIX_EPOCH},
};
use tokio::sync::watch;
pub const DREAM_GAP_MS: i64 = 3_600_000;
pub const DREAM_MIN_TURNS: u64 = 3;
pub const LOCK_STALE_MS: i64 = 600_000;
#[derive(Clone)]
pub struct Snapshot {
    pub agent: Agent,
    pub dreaming: bool,
    /// Changes whenever the Store replaces/removes this agent instance.
    pub generation: u64,
}
/// R11 bridges the Store and events here. Synchronous mutations must run on one owner executor;
/// model futures may yield, but memory/profile apply, undo and accept cannot interleave.
pub trait Host: Send + Sync {
    fn homes(&self) -> &AgentHomes;
    fn model(&self) -> &dyn Model;
    fn agent(&self, id: &str) -> Option<Snapshot>;
    fn entries(&self, id: &str) -> Vec<Value>;
    fn busy(&self, id: &str) -> bool;
    fn broadcast(&self, event: Value);
    fn note(&self, id: &str, text: &str);
    fn memory_changed(&self, agent: &Agent, entries: Vec<Entry>);
    fn soul_changed(&self, agent: &Agent, soul: String);
    fn profile(&self) -> Option<&ProfileStore> {
        None
    }
    fn profile_changed(&self) {}
    fn dreamed(&self, _agent: &Agent, _record: &Value) {}
}
type Running = Arc<Mutex<HashMap<String, watch::Sender<bool>>>>;
/// A dream now whose lock is held: dropping it releases the lock.
pub struct Begun {
    snapshot: Snapshot,
    guard: Guard,
    rx: watch::Receiver<bool>,
}
struct Guard {
    running: Running,
    id: String,
    lock: PathBuf,
    body: String,
}
impl Drop for Guard {
    fn drop(&mut self) {
        self.running.lock().unwrap().remove(&self.id);
        if read(&self.lock) == self.body {
            let _ = remove(&self.lock);
        }
    }
}
pub struct Dreamer<H: Host> {
    pub host: Arc<H>,
    running: Running,
    pub timeout: Duration,
}
impl<H: Host> Dreamer<H> {
    pub fn new(host: Arc<H>) -> Self {
        Self {
            host,
            running: Arc::new(Mutex::new(HashMap::new())),
            timeout: Duration::from_millis(DREAM_TIMEOUT_MS),
        }
    }
    fn now(&self) -> i64 {
        self.host.homes().runtime.now()
    }
    fn file(&self, a: &Agent, name: &str) -> Result<PathBuf> {
        Ok(self.host.homes().path(&a.id)?.join(name))
    }
    pub fn state(&self, a: &Agent) -> Result<Value> {
        let raw: Value =
            serde_json::from_str(&read(&self.file(a, ".dream.json")?)).unwrap_or(Value::Null);
        let mut s = json!({"turnsSince":0});
        if let Some(o) = raw.as_object() {
            for (k, v) in o {
                s[k] = v.clone();
            }
        }
        Ok(s)
    }
    fn save_state(&self, a: &Agent, s: &Value) -> Result<()> {
        self.host.homes().ensure(a)?;
        json_file(&self.file(a, ".dream.json")?, s, false, false)
    }
    pub fn turn_ended(&self, a: &Agent) -> Result<()> {
        let mut s = self.state(a)?;
        s["turnsSince"] = json!(s["turnsSince"].as_u64().unwrap_or(0) + 1);
        self.save_state(a, &s)
    }
    fn locked(&self, a: &Agent) -> bool {
        self.file(a, ".dream.lock")
            .ok()
            .and_then(|p| fs::metadata(p).ok())
            .and_then(|m| m.modified().ok())
            .and_then(|at| at.duration_since(UNIX_EPOCH).ok())
            .is_some_and(|at| self.now() - (at.as_millis() as i64) < LOCK_STALE_MS)
    }
    pub fn blocked(&self, snapshot: &Snapshot, manual: bool) -> Result<Option<String>> {
        let a = &snapshot.agent;
        if !snapshot.dreaming {
            return Ok(Some(format!("Dreaming is off for {}.", a.name)));
        }
        if self.host.busy(&a.id) {
            return Ok(Some(format!(
                "{} is busy. Dream when the turn is over.",
                a.name
            )));
        }
        if self.running.lock().unwrap().contains_key(&a.id) || self.locked(a) {
            return Ok(Some(format!("{} is already dreaming.", a.name)));
        }
        if manual {
            return Ok(None);
        }
        let s = self.state(a)?;
        if s["lastDreamAt"]
            .as_i64()
            .is_some_and(|at| self.now() - at < DREAM_GAP_MS)
        {
            return Ok(Some("dreamed less than an hour ago".into()));
        }
        if s["turnsSince"].as_u64().unwrap_or(0) < DREAM_MIN_TURNS {
            return Ok(Some("fewer than 3 turns since the last dream".into()));
        }
        Ok(None)
    }
    fn lock(&self, a: &Agent) -> Result<Option<(Guard, watch::Receiver<bool>)>> {
        self.host.homes().ensure(a)?;
        let file = self.file(a, ".dream.lock")?;
        let body = format!("{}\n", json!({"pid":std::process::id(),"at":self.now()}));
        for _ in 0..2 {
            match fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&file)
            {
                Ok(mut f) => {
                    f.write_all(body.as_bytes())?;
                    let (tx, rx) = watch::channel(false);
                    self.running.lock().unwrap().insert(a.id.clone(), tx);
                    return Ok(Some((
                        Guard {
                            running: self.running.clone(),
                            id: a.id.clone(),
                            lock: file,
                            body,
                        },
                        rx,
                    )));
                }
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists && !self.locked(a) => {
                    remove(&file)?;
                }
                Err(_) => return Ok(None),
            }
        }
        Ok(None)
    }
    pub fn abort(&self, id: Option<&str>) {
        for (key, tx) in self.running.lock().unwrap().iter() {
            if id.is_none_or(|id| id == key) {
                let _ = tx.send(true);
            }
        }
    }
    pub async fn maybe(&self, id: &str, reason: &str) -> Result<Option<Value>> {
        let Some(a) = self.host.agent(id) else {
            return Ok(None);
        };
        if self.blocked(&a, false)?.is_some() {
            return Ok(None);
        }
        let Some((guard, rx)) = self.lock(&a.agent)? else {
            return Ok(None);
        };
        self.run(a, reason, guard, rx).await
    }
    pub async fn dream_now(&self, id: &str) -> Result<Option<Value>> {
        let begun = self.begin_now(id)?;
        self.run_begun(begun).await
    }
    /// manager.ts dreamNow's synchronous part: 404, the gate's 409, or the lock taken, so a second
    /// dream now is refused at once (ACH-361). Run it with [`Dreamer::run_begun`].
    pub fn begin_now(&self, id: &str) -> Result<Begun> {
        let a = self
            .host
            .agent(id)
            .ok_or_else(|| Error::new(404, "No agent with that id."))?;
        if let Some(reason) = self.blocked(&a, true)? {
            return Err(Error::new(409, reason));
        }
        let (guard, rx) = self
            .lock(&a.agent)?
            .ok_or_else(|| Error::new(409, format!("{} is already dreaming.", a.agent.name)))?;
        Ok(Begun { snapshot: a, guard, rx })
    }
    /// The dream [`Dreamer::begin_now`] took the lock for.
    pub async fn run_begun(&self, begun: Begun) -> Result<Option<Value>> {
        self.run(begun.snapshot, "manual", begun.guard, begun.rx).await
    }
    async fn run(
        &self,
        snapshot: Snapshot,
        reason: &str,
        _guard: Guard,
        mut cancel: watch::Receiver<bool>,
    ) -> Result<Option<Value>> {
        let a = &snapshot.agent;
        let homes = self.host.homes();
        let state = self.state(a)?;
        let entries = self.host.entries(&a.id);
        let alive = || {
            self.host
                .agent(&a.id)
                .is_some_and(|v| v.generation == snapshot.generation && v.dreaming)
        };
        let options = Options {
            homes,
            agent: a,
            entries: &entries,
            model: self.host.model(),
            reason,
            state: &state,
            still_there: &alive,
            profile: self.host.profile(),
            timeout: self.timeout,
        };
        let result = tokio::select! {biased; _=cancel.changed()=>return Ok(None),result=dream(&options)=>result?};
        let Some(outcome) = result else {
            return Ok(None);
        };
        if *cancel.borrow() || !alive() {
            return Ok(None);
        }
        let mut stored = outcome.record.clone();
        stored["memoryHash"] = outcome.memory_hash.into();
        save_record(homes, a, &stored)?;
        let mut file = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(self.file(a, "dreams.md")?)?;
        file.write_all(render_dream(&outcome.record).as_bytes())?;
        let latest = self.state(a)?;
        let next = if outcome.record["status"] == "failed" {
            let mut s = latest.clone();
            s["lastDreamAt"] = outcome.record["at"].clone();
            s
        } else {
            let mut s = json!({"lastDreamAt":outcome.record["at"],"turnsSince":latest["turnsSince"].as_u64().unwrap_or(0).saturating_sub(state["turnsSince"].as_u64().unwrap_or(0))});
            if let Some(id) = outcome.digest.get("lastEntryId") {
                s["lastEntryId"] = id.clone();
            }
            let consolidate = outcome
                .applied
                .as_ref()
                .map(|a| a.consolidate)
                .unwrap_or(latest["consolidate"].as_bool() == Some(true));
            if consolidate {
                s["consolidate"] = true.into();
            }
            if latest["rejectedSoul"].is_object()
                && latest["rejectedSoul"]["text"] != state["rejectedSoul"]["text"]
            {
                s["rejectedSoul"] = latest["rejectedSoul"].clone();
            }
            s
        };
        self.save_state(a, &next)?;
        self.host.note(&a.id, &dream_line(&outcome.record));
        if outcome
            .applied
            .as_ref()
            .is_some_and(|a| a.ops.iter().any(|o| o["result"] == "applied"))
        {
            self.host.memory_changed(a, homes.memory(a)?);
        }
        if changed_profile(&outcome.record) {
            self.host.profile_changed();
        }
        if let Some(p) = outcome.proposal {
            self.host
                .broadcast(json!({"type":"soulProposal","agentId":a.id,"proposal":p}));
        }
        self.host
            .broadcast(json!({"type":"dream","agentId":a.id,"dream":outcome.record}));
        self.host.dreamed(a, &outcome.record);
        Ok(Some(outcome.record))
    }
    pub fn list(&self, a: &Agent) -> Result<Vec<Value>> {
        Ok(read_records(self.host.homes(), a)?
            .into_iter()
            .rev()
            .take(100)
            .map(public_record)
            .collect())
    }
    pub fn proposal(&self, a: &Agent) -> Result<Option<Value>> {
        pending_proposal(self.host.homes(), a)
    }
    pub fn soul_edited(&self, a: &Agent) -> Result<()> {
        if let Some(p) = self.proposal(a)? {
            self.host
                .broadcast(json!({"type":"soulProposal","agentId":a.id,"proposal":p}));
        }
        Ok(())
    }
    pub fn note_revert(&self, a: &Agent, entry: &Entry, how: &str) -> Result<()> {
        if let Some(id) = &entry.dream_id {
            self.host.homes().ensure(a)?;
            append(
                &self.file(a, "dream-reverts.jsonl")?,
                &json!({"entryId":entry.id,"dreamId":id,"at":self.now(),"how":how}),
            )?;
        }
        Ok(())
    }
    pub fn undo(&self, a: &Agent, id: &str) -> Result<Value> {
        let homes = self.host.homes();
        let records = read_records(homes, a)?;
        let index = records
            .iter()
            .position(|r| r["id"] == id)
            .ok_or_else(|| Error::new(404, "No dream with that id."))?;
        let record = &records[index];
        if self.running.lock().unwrap().contains_key(&a.id) {
            return Err(Error::new(
                409,
                format!("{} is dreaming. Try again when it is done.", a.name),
            ));
        }
        if record["undoneAt"].as_i64().unwrap_or(0) != 0 {
            return Err(Error::new(409, "This dream was already undone."));
        }
        let memory = changed_memory(record);
        let profile = changed_profile(record) && self.host.profile().is_some();
        if !memory && !profile {
            return Err(Error::new(
                409,
                "This dream did not change memory, so there is nothing to undo.",
            ));
        }
        let backup = if memory {
            if records[index + 1..].iter().any(changed_memory) {
                return Err(Error::new(
                    409,
                    "A later dream changed memory since. Undo that one first.",
                ));
            }
            if !text(record, "memoryHash").is_empty()
                && text(record, "memoryHash") != hash(&homes.memory_text(a)?)
            {
                return Err(Error::new(409,"Memory changed since this dream; undoing it would discard those changes. Edit the entries instead."));
            }
            let path = child(
                &homes.path(&a.id)?.join("history"),
                &format!("memory-{id}.md"),
            )?;
            Some(
                fs::read_to_string(path)
                    .map_err(|_| Error::new(409, "The backup from before this dream is gone."))?,
            )
        } else {
            None
        };
        if let Some(backup) = backup {
            homes.restore_memory(a, &backup)?;
        }
        if profile {
            let store = self.host.profile().unwrap();
            let current = store.entries();
            for op in array(&record["profile"]) {
                let written = flat(text(op, "text"));
                if op["result"] == "applied"
                    && !text(op, "entryId").is_empty()
                    && current.iter().any(|e| {
                        e.id == text(op, "entryId")
                            && e.dream_id.as_deref() == Some(id)
                            && e.text == written
                    })
                {
                    store.forget(text(op, "entryId"))?;
                }
            }
            store.drop_from_dream(id)?;
            self.host.profile_changed();
        }
        let mut done = record.clone();
        done["undoneAt"] = json!(self.now());
        save_record(homes, a, &done)?;
        for op in array(&record["ops"]) {
            if op["result"] == "applied" && !text(op, "entryId").is_empty() {
                append(
                    &self.file(a, "dream-reverts.jsonl")?,
                    &json!({"entryId":op["entryId"],"dreamId":id,"at":done["undoneAt"],"how":"undone"}),
                )?;
            }
        }
        self.host.note(
            &a.id,
            &if memory {
                format!(
                    "Undid the last dream: memory is back to how it was before it{}.",
                    if profile {
                        ", and what it added about you is gone"
                    } else {
                        ""
                    }
                )
            } else {
                "Undid the dream: what it added about you is gone.".into()
            },
        );
        if memory {
            self.host.memory_changed(a, homes.memory(a)?);
        }
        let result = public_record(done);
        self.host
            .broadcast(json!({"type":"dream","agentId":a.id,"dream":result}));
        Ok(result)
    }
    pub fn decide(&self, a: &Agent, accept: bool) -> Result<()> {
        let homes = self.host.homes();
        let p = pending_proposal(homes, a)?
            .ok_or_else(|| Error::new(404, "No soul proposal is waiting."))?;
        if accept && p["stale"] == true {
            return Err(Error::new(409,"soul.md changed since this was proposed; accepting it would discard those edits. Reject it, or make the change in soul.md yourself."));
        }
        if accept && len(text(&p, "current")) > SOUL_LIMIT {
            return Err(Error::new(409,"soul.md is over 8000 characters; accepting would cut everything past that. Reject it, or make the change in soul.md yourself."));
        }
        if accept {
            write_history(
                homes,
                a,
                &format!(
                    "soul-{}.md",
                    new_dream_id(homes.runtime.as_ref(), self.now())
                ),
                &homes.soul_file(a)?,
            )?;
            let soul = homes.write_soul(a, text(&p, "text"))?;
            self.host.soul_changed(a, soul);
        } else {
            let mut s = self.state(a)?;
            s["rejectedSoul"] = json!({"text":p["text"],"reason":"the user rejected it"});
            self.save_state(a, &s)?;
        }
        clear_proposal(homes, a)?;
        self.host
            .broadcast(json!({"type":"soulProposal","agentId":a.id,"proposal":null}));
        if let Some(mut r) = read_records(homes, a)?
            .into_iter()
            .find(|r| r["id"] == p["dreamId"])
        {
            let status = if accept { "accepted" } else { "rejected" };
            r["soul"] = json!({"status":status,"why":r["soul"].get("why").cloned().unwrap_or(p["why"].clone())});
            save_record(homes, a, &r)?;
            let when = chrono::DateTime::from_timestamp_millis(r["at"].as_i64().unwrap_or(0))
                .unwrap()
                .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
            fs::OpenOptions::new()
                .append(true)
                .create(true)
                .open(self.file(a, "dreams.md")?)?
                .write_all(
                    format!("Soul proposal from the dream at {when}: {status}.\n\n").as_bytes(),
                )?;
            self.host
                .broadcast(json!({"type":"dream","agentId":a.id,"dream":public_record(r)}));
        }
        self.host.note(
            &a.id,
            if accept {
                "Accepted the soul.md change a dream proposed."
            } else {
                "Rejected the soul.md change a dream proposed."
            },
        );
        Ok(())
    }
    pub fn toggled(&self, a: &Agent, on: bool) -> Result<()> {
        self.host.homes().ensure(a)?;
        append(
            &self.file(a, "dreaming.jsonl")?,
            &json!({"at":self.now(),"on":on}),
        )
    }
    pub fn sessions(&self, a: &Agent, on: bool) -> Result<Vec<Value>> {
        let mut toggles = read_jsonl(&self.file(a, "dreaming.jsonl")?);
        toggles.sort_by_key(|v| v["at"].as_i64().unwrap_or(0));
        let first = read_records(self.host.homes(), a)?
            .iter()
            .find(|r| r["status"] != "failed")
            .and_then(|r| r["at"].as_i64());
        Ok(session_counts(&self.host.entries(&a.id))
            .into_iter()
            .filter(|s| {
                let enabled = toggles
                    .iter()
                    .rfind(|t| t["at"].as_i64().unwrap_or(0) <= s["end"].as_i64().unwrap_or(0))
                    .and_then(|t| t["on"].as_bool())
                    .unwrap_or(true);
                if on {
                    enabled && first.is_some_and(|f| f < s["start"].as_i64().unwrap_or(0))
                } else {
                    !enabled
                }
            })
            .collect())
    }
    pub fn stats(&self, a: &Agent) -> Result<Value> {
        Ok(stats(
            &read_records(self.host.homes(), a)?,
            &read_reverts(self.host.homes(), a)?,
            &self.sessions(a, true)?,
        ))
    }
    pub fn group_stats(&self, agents: &[Agent], on: bool) -> Result<Value> {
        let mut records = vec![];
        let mut reverts = vec![];
        let mut sessions = vec![];
        for a in agents {
            sessions.extend(self.sessions(a, on)?);
            if on {
                records.extend(read_records(self.host.homes(), a)?);
                reverts.extend(read_reverts(self.host.homes(), a)?);
            }
        }
        Ok(stats(&records, &reverts, &sessions))
    }
}
