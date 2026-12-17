//! The Store (ACH-270, R11a): a port of server/store.ts's state.json and channel posts.
//!
//! state.json holds agents, projects, settings, agent-to-agent mail (messages and conversations),
//! the SuperAgent's pending events and channels; each channel's posts are an append-only JSONL file.
//! Records stay JSON values in their own key order, so fields this build does not know survive a
//! load and a save, and what is written is byte-identical to the TypeScript Store's (jsjson.rs).
//! Transcripts are read by R4 (transcripts.rs); under core=rust the core appends to them here
//! ([`Store::append_entry`], ACH-342), as the TypeScript Store's appendEntry.
//!
//! # The command API
//!
//! The TypeScript Store is a set of public fields that Mailbox, Channels and the manager write
//! directly (PLAN.md §2.5, C1). Here every write is a method, and each mutation returns the events it
//! produces, which the caller broadcasts (C2):
//!
//! | Method | Replaces (TypeScript) | Events |
//! | --- | --- | --- |
//! | [`Store::open`] | `new Store(dir).load()` | none |
//! | [`Store::snapshot`], [`Store::flush`] | `snapshot()`, `flush()` (and `save()`'s write) | none |
//! | [`Store::save_post`] | `savePost(post)` | none (Channels broadcasts the post) |
//! | [`Store::delete_posts`] | `deletePosts(id)` | none |
//! | [`Store::save`] | `save()` (the 150 ms write) | none: the host flushes a dirty Store |
//! | `messages_mut`, `conversations_mut`, `channel_mut`, `set_channel`, `remove_channel`, `set_posts` | the public fields Mailbox and Channels write | none here: for Mailbox and Channels only (`pub(super)`), which emit the events |
//!
//! Reads (`agent`, `agents`, `project`, `projects`, `settings`, `messages`, `conversations`,
//! `channel`, `channels`, `posts`, `find_post`, `message_index`, `conversation_index`) are open.
//!
//! Mailbox's and Channels' own commands (message and conversation writes, channel changes) are
//! listed in mailbox.rs and channels.rs, beside the TypeScript sites they replace.

use super::jsjson;
use indexmap::IndexMap;
use serde_json::{json, Map, Value};
use std::sync::Arc;
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
};

/// Posts kept in memory per channel; the JSONL file keeps everything.
pub const MAX_POSTS: usize = 1000;
/// Older messages are dropped from state.json; transcripts keep their own copy.
pub const MAX_MESSAGES: usize = 2000;
/// What an agent with no usable project choice is saved with in the old projectId field.
pub const NO_PROJECT_LEGACY: &str = "no-project";

const ASK_FIRST_KEYS: [&str; 4] = ["deleteData", "outsideAccounts", "removeUserAgents", "forcePush"];
const SUPER_AUTONOMY: [&str; 3] = ["ask", "standard", "full"];

/// shared/types.ts DEFAULT_SETTINGS, in its key order.
pub fn default_settings() -> Map<String, Value> {
    let v = json!({
        "messageLimit": 12, "awareness": "all", "shareActivity": true, "autoTeamContext": true, "browserEval": false,
        "superWake": true, "superMaxWakesPerHour": 6, "wakeCapZeroIsUnlimited": true, "superQuietFrom": "22:00",
        "superQuietTo": "08:00", "superNotify": true, "superDailyBudgetUsd": 10, "superMaxCreatesPerDay": 25,
        "superAutonomy": "full", "superAskFirst": { "deleteData": true, "outsideAccounts": true, "removeUserAgents": true, "forcePush": true },
        "superPaused": false,
    });
    match v { Value::Object(m) => m, _ => unreachable!() }
}

/// [`Store::turn_parts`]: the agents, and what is read beside them.
pub struct TurnParts<'a> {
    pub agents: &'a mut IndexMap<String, Value>,
    pub messages: &'a [Value],
    /// The conversations, for manager.ts userWork (a message's conversation the user began, ACH-472).
    pub conversations: &'a [Value],
    pub settings: &'a Map<String, Value>,
    pub data_dir: &'a Path,
    pub dirty: &'a mut bool,
}

/// [`Store::append_entry`] in the data dir `data_dir`.
pub fn append_entry_in(data_dir: &Path, entry: &Value) -> io::Result<()> {
    let (path, line) = transcript_line(data_dir, entry)?;
    open_transcript(&path)?.write_all(line.as_bytes())
}

pub(crate) fn transcript_line(data_dir: &Path, entry: &Value) -> io::Result<(PathBuf, String)> {
    let agent = entry.get("agentId").and_then(Value::as_str).unwrap_or("");
    if agent.is_empty() || agent == "." || agent == ".." || agent.contains(['/', '\\', '\0']) {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, format!("not an agent id: {agent:?}")));
    }
    let dir = data_dir.join("transcripts");
    let mut line = jsjson::to_string(entry);
    line.push('\n');
    Ok((dir.join(format!("{agent}.jsonl")), line))
}

pub(crate) fn open_transcript(path: &Path) -> io::Result<fs::File> {
    // Store::open creates the directory. Recreate it only if it disappeared.
    let open = || fs::OpenOptions::new().create(true).append(true).open(path);
    match open() {
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            fs::create_dir_all(path.parent().expect("transcript directory"))?;
            open()
        }
        result => result,
    }
}

pub struct Store {
    data_dir: PathBuf,
    agents: IndexMap<String, Value>,
    projects: IndexMap<String, Value>,
    settings: Map<String, Value>,
    mail_index: MailIndex,
    messages: Vec<Value>,
    conversations: Vec<Value>,
    conversation_ids: HashMap<String,usize>,
    super_pending: Vec<Value>,
    channels: IndexMap<String, Value>,
    /// Recent posts per channel, oldest first, in the order the channels were read or made.
    posts: IndexMap<String, Vec<Value>>,
    /// A change not written yet (save()); flush() writes it.
    dirty: bool,
    /// How many times state.json was written, for tests of who flushes when.
    flushes: u64,
    /// Writes state.json, one at a time and newest last, and keeps the buffer each is built in (ACH-477).
    writer: Arc<StateWriter>,
}

/// Mail is appended between trims. Delivery updates change status and metadata only,
/// never the message or conversation ids. Keep these lookups out of the saved JSON.
#[derive(Default)]
struct MailIndex {
    by_id: HashMap<String, usize>,
    counts: HashMap<String, usize>,
    recipients: HashMap<String, Vec<usize>>,
    timestamps: Vec<f64>,
}

impl MailIndex {
    fn append(&mut self, index: usize, message: &Value) {
        self.timestamps.push(message.get("ts").and_then(Value::as_f64).unwrap_or(f64::INFINITY));
        if let Some(id) = id_of(message) {
            // Preserve the old first-match lookup even for a malformed file with duplicate ids.
            self.by_id.entry(id).or_insert(index);
        }
        if let Some(to) = super::js::str_of(message, "toAgentId") {
            self.recipients.entry(to.to_owned()).or_default().push(index);
        }
        if let Some(id) = message.get("conversationId").and_then(Value::as_str) {
            *self.counts.entry(id.to_owned()).or_default() += 1;
        }
    }

    fn rebuild(&mut self, messages: &[Value]) {
        self.by_id.clear();
        self.counts.clear();
        self.recipients.clear();
        self.timestamps.clear();
        for (index, message) in messages.iter().enumerate() {
            self.append(index, message);
        }
    }
}

/// state.json's writer (ACH-477). The Store builds the file's bytes under its lock; the write and
/// rename can then run after the lock is let go (`Runtime::flush`, on a blocking thread), as the
/// TypeScript Store writes off its event loop (store.ts writeLater, ACH-237).
/// - One write at a time, and each carries the generation it was built at: a write older than one
///   already on disk is dropped, so an older state never lands over a newer one.
/// - The bytes go to a temporary file that is renamed over state.json, so a crash leaves the old
///   file or the new one, never a torn one.
/// - The buffer the bytes were built in comes back here and is reused by the next flush (ACH-437):
///   a fresh multi-MB String each flush (every 150 ms while dirty) left its freed block resident on
///   macOS (MALLOC_LARGE empty).
#[derive(Default)]
pub struct StateWriter {
    /// Generations and the spare buffer: held only briefly, so a build never waits on the disk.
    state: std::sync::Mutex<WriterState>,
    /// The newest generation on disk; held across a write, so writes go one at a time.
    disk: std::sync::Mutex<u64>,
    /// Writes built and not yet finished, and the signal that one finished (ACH-477): a flush
    /// that finds the Store clean waits for them, so a quit never exits mid-write.
    in_flight: std::sync::atomic::AtomicUsize,
    finished: tokio::sync::Notify,
    /// Tests: runs inside each write, before the bytes go to disk.
    #[cfg(test)]
    pub(crate) during_write: std::sync::Mutex<Option<WriteHook>>,
    /// Tests: runs between the temporary file's write and its rename over state.json.
    #[cfg(test)]
    pub(crate) before_rename: std::sync::Mutex<Option<RenameHook>>,
}

/// Tests: a hook inside a write, and one at its rename (the temporary file, then state.json).
#[cfg(test)]
pub(crate) type WriteHook = Box<dyn Fn() + Send>;
#[cfg(test)]
pub(crate) type RenameHook = Box<dyn Fn(&Path, &Path) + Send>;

#[derive(Default)]
struct WriterState {
    /// The last generation built.
    built: u64,
    /// The buffer a finished write handed back, for the next build.
    spare: Option<String>,
}

impl StateWriter {
    /// Waits until every write built so far has finished (landed, been dropped as older, or failed).
    pub async fn settled(&self) {
        use std::sync::atomic::Ordering;
        loop {
            let finished = self.finished.notified();
            tokio::pin!(finished);
            finished.as_mut().enable();
            if self.in_flight.load(Ordering::SeqCst) == 0 { return; }
            finished.await;
        }
    }

    /// Writes built and not yet finished.
    pub fn in_flight(&self) -> usize { self.in_flight.load(std::sync::atomic::Ordering::SeqCst) }
}

/// One state.json write, built under the Store's lock: [`StateWrite::write`] does the disk part.
/// Until it is written or dropped it counts as in flight ([`StateWriter::settled`]).
pub struct StateWrite {
    writer: Arc<StateWriter>,
    generation: u64,
    body: String,
    data_dir: PathBuf,
}

impl StateWrite {
    /// Writes the bytes (temporary file, then rename) unless a newer write is already on disk; the
    /// buffer goes back to the writer either way.
    pub fn write(mut self) -> io::Result<()> {
        let body = std::mem::take(&mut self.body);
        let writer = self.writer.clone();
        let result = {
            let mut written = writer.disk.lock().unwrap_or_else(|e| e.into_inner());
            if self.generation <= *written {
                Ok(())
            } else {
                #[cfg(test)]
                if let Some(hook) = writer.during_write.lock().unwrap().as_ref() { hook(); }
                let file = self.data_dir.join("state.json");
                let result = fs::create_dir_all(&self.data_dir).and_then(|()| {
                    let tmp = file.with_extension("json.tmp");
                    fs::write(&tmp, body.as_bytes())?;
                    #[cfg(test)]
                    if let Some(hook) = writer.before_rename.lock().unwrap().as_ref() { hook(&tmp, &file); }
                    fs::rename(tmp, &file)
                });
                if result.is_ok() { *written = self.generation; }
                result
            }
        };
        writer.state.lock().unwrap_or_else(|e| e.into_inner()).spare = Some(body);
        result
    }
}

impl Drop for StateWrite {
    fn drop(&mut self) {
        self.writer.in_flight.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
        self.writer.finished.notify_waiters();
    }
}

fn id_of(v: &Value) -> Option<String> {
    v.get("id").and_then(Value::as_str).map(String::from)
}

/// JavaScript's `x ?? []` for a list field: anything but an array reads as none.
fn list(v: Option<&Value>) -> Vec<Value> {
    v.and_then(Value::as_array).cloned().unwrap_or_default()
}

impl Store {
    /// The data dir's state.json and channel posts, read as `load()` reads them. A state.json that
    /// cannot be parsed is copied aside (`state.json.corrupt-<ms>`) and the Store starts empty.
    pub fn open(data_dir: &Path) -> io::Result<Store> {
        let mut store = Store {
            data_dir: data_dir.to_path_buf(), agents: IndexMap::new(), projects: IndexMap::new(), settings: default_settings(),
            mail_index: MailIndex::default(), messages: Vec::new(), conversations: Vec::new(), conversation_ids: HashMap::new(), super_pending: Vec::new(), channels: IndexMap::new(), posts: IndexMap::new(),
            dirty: false, flushes: 0, writer: Default::default(),
        };
        fs::create_dir_all(data_dir.join("transcripts"))?;
        fs::create_dir_all(store.channels_dir())?;
        // An async save cut off by a quit leaves its temporary file; state.json itself is whole.
        let _ = fs::remove_file(store.state_file().with_extension("json.tmp-async"));
        let Ok(text) = fs::read_to_string(store.state_file()) else { return Ok(store) };
        match serde_json::from_str::<Value>(&text) {
            Ok(raw) => store.load(&raw),
            Err(err) => {
                let ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
                let backup = format!("{}.corrupt-{ms}", store.state_file().display());
                fs::copy(store.state_file(), &backup)?;
                eprintln!("[store] could not parse {}; moved a copy to {backup}: {err}", store.state_file().display());
            }
        }
        Ok(store)
    }

    fn state_file(&self) -> PathBuf { self.data_dir.join("state.json") }
    fn channels_dir(&self) -> PathBuf { self.data_dir.join("channels") }
    fn posts_path(&self, channel_id: &str) -> PathBuf { self.channels_dir().join(format!("{channel_id}.jsonl")) }

    fn load(&mut self, raw: &Value) {
        for p in list(raw.get("projects")) {
            if let Some(id) = id_of(&p) { self.projects.insert(id, p); }
        }
        // Projects first, so a damaged project choice can fall back to a project that exists.
        for a in list(raw.get("agents")) {
            let mut a = a;
            if let Some(map) = a.as_object_mut() { migrate_agent_projects(map, |id| self.projects.contains_key(id)); }
            if let Some(id) = id_of(&a) { self.agents.insert(id, a); }
        }
        let raw_settings = raw.get("settings");
        if let Some(Value::Object(given)) = raw_settings {
            for (k, v) in given { self.settings.insert(k.clone(), v.clone()); }
        }
        // Before ACH-153, 0 wake-ups an hour meant none at all; an older file's 0 keeps that meaning, once.
        let present = raw_settings.map(|s| !s.is_null()).unwrap_or(false);
        if present && raw_settings.and_then(|s| s.get("wakeCapZeroIsUnlimited")) != Some(&Value::Bool(true)) && raw_settings.and_then(|s| s.get("superMaxWakesPerHour")).and_then(Value::as_f64) == Some(0.0) {
            self.settings.insert("superWake".into(), Value::Bool(false));
        }
        self.settings.insert("wakeCapZeroIsUnlimited".into(), Value::Bool(true));
        // cleanAutonomy (ALL-D9), then superPaused made a boolean.
        let level = self.settings.get("superAutonomy").and_then(Value::as_str).filter(|l| SUPER_AUTONOMY.contains(l)).unwrap_or("full").to_string();
        let given = self.settings.get("superAskFirst").and_then(Value::as_object).cloned().unwrap_or_default();
        let mut ask = Map::new();
        for k in ASK_FIRST_KEYS { ask.insert(k.into(), given.get(k).filter(|v| v.is_boolean()).cloned().unwrap_or(Value::Bool(true))); }
        self.settings.insert("superAutonomy".into(), Value::String(level));
        self.settings.insert("superAskFirst".into(), Value::Object(ask));
        let paused = self.settings.get("superPaused") == Some(&Value::Bool(true));
        self.settings.insert("superPaused".into(), Value::Bool(paused));
        self.messages = raw.get("messages").filter(|v| !v.is_null()).map(|v| list(Some(v))).unwrap_or_default();
        self.mail_index.rebuild(&self.messages);
        self.conversations = raw.get("conversations").filter(|v| !v.is_null()).map(|v| list(Some(v))).unwrap_or_default();
        self.reindex_conversations();
        let pending: Vec<Value> = list(raw.get("superPending")).into_iter().filter(|e| {
            e.get("agentId").map(Value::is_string).unwrap_or(false) && e.get("key").map(Value::is_string).unwrap_or(false)
                && e.get("text").map(Value::is_string).unwrap_or(false) && e.get("at").map(Value::is_number).unwrap_or(false)
        }).collect();
        self.super_pending = pending[pending.len().saturating_sub(100)..].to_vec();
        for c in list(raw.get("channels")) {
            if let Some(id) = id_of(&c) {
                let posts = self.read_posts(&id);
                self.channels.insert(id.clone(), c);
                self.posts.insert(id, posts);
            }
        }
    }

    /// The state as written to state.json, compact: messages past the newest MAX_MESSAGES go, with
    /// the conversations left empty by that (not one newer than the oldest kept message).
    pub fn snapshot(&mut self) -> String {
        self.trim_messages();
        let mut out = String::new();
        self.write_snapshot(&mut out);
        out
    }

    /// Drops the messages past the newest MAX_MESSAGES, with the conversations that leaves empty.
    fn trim_messages(&mut self) {
        if self.messages.len() > MAX_MESSAGES {
            self.messages = self.messages.split_off(self.messages.len() - MAX_MESSAGES);
            self.mail_index.rebuild(&self.messages);
            let oldest = self.messages.first().and_then(|m| m.get("ts")).and_then(Value::as_f64).unwrap_or(0.0);
            self.conversations.retain(|c| {
                c.get("id").and_then(Value::as_str).map(|id| self.mail_index.counts.contains_key(id)).unwrap_or(false)
                    || c.get("createdAt").and_then(Value::as_f64).map(|t| t >= oldest).unwrap_or(false)
            });
            self.reindex_conversations();
        }
    }

    /// state.json's bytes appended to `out`, written from the Store's own data (ACH-437: no copy of
    /// it is built first). The same bytes as `jsjson::to_string` of the whole object, key for key:
    /// version, agents (each with its legacy projectId), projects, settings, messages, conversations,
    /// superPending, channels.
    fn write_snapshot(&self, out: &mut String) {
        out.push_str("{\"version\":1,\"agents\":[");
        for (i, a) in self.agents.values().enumerate() {
            if i > 0 { out.push(','); }
            match a.as_object() {
                Some(map) => {
                    // An agent is small: its own copy carries the legacy projectId where the TS Store puts it.
                    let mut copy = map.clone();
                    copy.insert("projectId".into(), legacy_project_id(map.get("projectIds")));
                    jsjson::write_into(&Value::Object(copy), out);
                }
                None => jsjson::write_into(a, out),
            }
        }
        out.push_str("],\"projects\":");
        jsjson::write_list(self.projects.values(), out);
        out.push_str(",\"settings\":");
        jsjson::write_into(&Value::Object(self.settings.clone()), out);
        out.push_str(",\"messages\":");
        jsjson::write_list(&self.messages, out);
        out.push_str(",\"conversations\":");
        jsjson::write_list(&self.conversations, out);
        out.push_str(",\"superPending\":");
        jsjson::write_list(&self.super_pending, out);
        out.push_str(",\"channels\":");
        jsjson::write_list(self.channels.values(), out);
        out.push('}');
    }

    /// Writes state.json now (to a temporary file, then renamed over it), here and under the
    /// caller's lock: for the rare saves that must be on disk before they answer (a stop, settings).
    /// The 150 ms save goes through [`Store::begin_flush`] instead.
    pub fn flush(&mut self) -> io::Result<()> {
        self.begin_flush().write()
    }

    /// The Store as state.json's bytes, now, for a write after the lock is let go (ACH-477): the
    /// snapshot is in flight until it is written or dropped. See [`Store::dirty`].
    pub fn begin_flush(&mut self) -> StateWrite {
        self.dirty = false;
        self.flushes += 1;
        self.trim_messages();
        let (generation, spare) = {
            let mut state = self.writer.state.lock().unwrap_or_else(|e| e.into_inner());
            state.built += 1;
            (state.built, state.spare.take())
        };
        self.writer.in_flight.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        // One buffer, kept: cleared, not freed, so each flush reuses the same block (ACH-437). A second
        // flush while one is still writing builds in a new one; one of them is kept afterwards.
        let mut body = spare.unwrap_or_default();
        body.clear();
        self.write_snapshot(&mut body);
        StateWrite { writer: self.writer.clone(), generation, body, data_dir: self.data_dir.clone() }
    }

    /// The writer, for tests that look inside a write.
    #[cfg(test)]
    pub(crate) fn writer(&self) -> &Arc<StateWriter> { &self.writer }

    /// state.json's writer, to wait on its writes in flight after the Store's lock is let go.
    pub fn state_writer(&self) -> Arc<StateWriter> { self.writer.clone() }

    /// A change to save (`save()`: the TypeScript Store writes 150 ms after the last one). The host
    /// writes a dirty Store with flush(); Mailbox and Channels flush themselves where the TypeScript
    /// flushes (a stop, a recover, a shutdown).
    pub fn save(&mut self) { self.dirty = true; }

    /// The SuperAgent's updates waiting to go (superPending), as superwatch.ts `note` keeps them: the
    /// same key replaces its older event, the last 100 kept. Saved; waking the SuperAgent is the turn loop's.
    pub fn note_super(&mut self, event: Value) {
        let key = event.get("key").cloned();
        self.super_pending.retain(|e| e.get("key") != key.as_ref());
        self.super_pending.push(event);
        let keep = self.super_pending.len().saturating_sub(100);
        self.super_pending.drain(..keep);
        self.save();
    }
    /// The SuperAgent's updates waiting to go, for its watcher (ACH-344).
    pub fn super_pending(&self) -> &[Value] { &self.super_pending }
    /// What the watcher keeps waiting after its work (superwatch.ts pendingChanged), saved.
    pub fn set_super_pending(&mut self, events: Vec<Value>) {
        self.super_pending = events;
        self.save();
    }
    pub fn dirty(&self) -> bool {
        if self.dirty { return true; }
        // A failed or abandoned snapshot needs a retry even if its caller is gone.
        // Only the Store can build new writes. Once none are in flight the disk
        // lock is free, and a newer successful generation supersedes all older ones.
        if self.writer.in_flight() != 0 { return false; }
        let built = self.writer.state.lock().unwrap_or_else(|e| e.into_inner()).built;
        let written = *self.writer.disk.lock().unwrap_or_else(|e| e.into_inner());
        built > written
    }
    pub fn flushes(&self) -> u64 { self.flushes }

    /// Mail, for Mailbox and Channels: they change messages and conversations in place, and say so
    /// through their host (the Delivery's `changed` and `conversation_changed`).
    pub(super) fn push_message(&mut self, message: Value) {
        self.mail_index.append(self.messages.len(), &message);
        self.messages.push(message);
    }

    /// Only delivery fields may change in place. Append through push_message.
    pub(super) fn messages_mut(&mut self) -> &mut [Value] { &mut self.messages }

    /// Index the immutable recipient, then check current status so retries, holds and
    /// delivery changes never need to synchronize a second mutable queue.
    pub(super) fn queued_indices(&self, id: &str) -> impl Iterator<Item = usize> + '_ {
        self.mail_index.recipients.get(id).into_iter().flatten().copied()
            .filter(|&i| super::js::is(&self.messages[i], "status", "queued"))
    }

    /// The old reverse scan stops at the first expired message, even when it is
    /// for someone else (or the clock jumped). Preserve that global cutoff.
    pub(super) fn recent_for(&self, id: &str, since: f64) -> impl Iterator<Item = usize> + '_ {
        let first = self.mail_index.timestamps.iter().rposition(|&t| t < since).map_or(0, |i| i + 1);
        self.mail_index.recipients.get(id).into_iter().flatten().rev().copied().take_while(move |&i| i >= first)
    }

    pub fn pending_mail(&self, id: &str) -> usize { self.queued_indices(id).count() }

    pub(super) fn conversation_size(&self, id: &str) -> usize {
        self.mail_index.counts.get(id).copied().unwrap_or(0)
    }
    /// Only change metadata in place. IDs and positions back the conversation index.
    pub(super) fn conversations_mut(&mut self) -> &mut [Value] { &mut self.conversations }

    fn reindex_conversations(&mut self) {
        self.conversation_ids.clear();
        for (i,c) in self.conversations.iter().enumerate() {
            if let Some(id) = id_of(c) {
                self.conversation_ids.entry(id).or_insert(i);
            }
        }
    }

    pub(super) fn push_conversation(&mut self, row: Value) {
        if let Some(id) = id_of(&row) {
            self.conversation_ids.entry(id).or_insert(self.conversations.len());
        }
        self.conversations.push(row);
    }
    pub fn message_index(&self, id: &str) -> Option<usize> { self.mail_index.by_id.get(id).copied() }
    pub fn conversation_index(&self, id: &str) -> Option<usize> { self.conversation_ids.get(id).copied() }
    pub fn projects(&self) -> impl Iterator<Item = &Value> { self.projects.values() }
    pub fn has_agent(&self, id: &str) -> bool { self.agents.contains_key(id) }

    pub fn agent(&self, id: &str) -> Option<&Value> { self.agents.get(id) }
    /// An agent to change in place (manager.ts writes its fields directly); the caller saves
    /// (ACH-342; ACH-347: a soul proposal accepted sets its instructions).
    pub fn agent_mut(&mut self, id: &str) -> Option<&mut Value> { self.agents.get_mut(id) }

    /// `appendEntry(entry)`: one line, as JSON.stringify writes it, at the end of the agent's
    /// transcripts/<agentId>.jsonl (append-only, PLAN.md §4.5). The caller broadcasts the `entry`
    /// event, as manager.ts addEntry does (core::entries::add_entry does both,
    /// ACH-384). An id that could name another folder is refused (ACH-342). It changes nothing the Store
    /// holds, so a shared borrow will do (ACH-345 calls it so).
    pub fn append_entry(&self, entry: &Value) -> io::Result<()> {
        append_entry_in(&self.data_dir, entry)
    }

    /// The agents to change in place, beside what the turn loop reads while it changes them (ACH-346):
    /// the glue holds an agent and calls its host, which reads the messages and the settings, saves
    /// and appends to transcripts. Apart, so neither borrow waits on the other.
    pub fn turn_parts(&mut self) -> TurnParts<'_> {
        TurnParts { agents: &mut self.agents, messages: &self.messages, conversations: &self.conversations, settings: &self.settings, data_dir: &self.data_dir, dirty: &mut self.dirty }
    }
    pub fn data_dir(&self) -> &Path { &self.data_dir }

    pub fn agents(&self) -> impl Iterator<Item = &Value> { self.agents.values() }
    pub fn project(&self, id: &str) -> Option<&Value> { self.projects.get(id) }
    pub fn settings(&self) -> &Map<String, Value> { &self.settings }
    pub fn messages(&self) -> &[Value] { &self.messages }
    pub fn conversations(&self) -> &[Value] { &self.conversations }
    pub fn channel(&self, id: &str) -> Option<&Value> { self.channels.get(id) }
    pub fn channels(&self) -> impl Iterator<Item = &Value> { self.channels.values() }
    pub fn posts(&self, channel_id: &str) -> &[Value] { self.posts.get(channel_id).map(Vec::as_slice).unwrap_or(&[]) }

    /// Channels, for Channels: it changes them in place and broadcasts each change.
    pub(super) fn channel_mut(&mut self, id: &str) -> Option<&mut Value> { self.channels.get_mut(id) }
    /// Adds a channel (last) or replaces it in its place.
    pub(super) fn set_channel(&mut self, channel: Value) {
        let id = channel.get("id").and_then(Value::as_str).unwrap_or("").to_string();
        self.channels.insert(id, channel);
    }
    pub(super) fn remove_channel(&mut self, id: &str) { self.channels.shift_remove(id); }
    /// A channel's posts in memory, replaced (a new channel starts with none).
    pub(super) fn set_posts(&mut self, channel_id: &str, posts: Vec<Value>) { self.posts.insert(channel_id.into(), posts); }
    /// Every channel's posts in memory, in order.
    pub fn post_lists(&self) -> impl Iterator<Item = &Vec<Value>> { self.posts.values() }
    /// The same, with each channel's id.
    pub fn posts_by_channel(&self) -> impl Iterator<Item = (&String, &Vec<Value>)> { self.posts.iter() }
    /// A post by id, the newest copy, from whichever channel has it.
    pub fn find_post(&self, id: &str) -> Option<&Value> {
        self.posts.values().find_map(|list| list.iter().rev().find(|p| p.get("id").and_then(Value::as_str) == Some(id)))
    }

    /// Adds or updates a post in memory and appends it to its channel's JSONL (a later line with the
    /// same id wins on the next read).
    pub fn save_post(&mut self, post: Value) -> io::Result<()> {
        let channel = post.get("channelId").and_then(Value::as_str).unwrap_or("").to_string();
        let id = id_of(&post);
        let line = format!("{}\n", jsjson::to_string(&post));
        let posts = self.posts.entry(channel.clone()).or_default();
        match posts.iter().position(|p| id_of(p) == id) {
            Some(i) => posts[i] = post,
            None => posts.push(post),
        }
        if posts.len() > MAX_POSTS { *posts = with_thread_roots(posts, MAX_POSTS); }
        fs::create_dir_all(self.channels_dir())?;
        fs::OpenOptions::new().create(true).append(true).open(self.posts_path(&channel))?.write_all(line.as_bytes())
    }

    pub fn delete_posts(&mut self, channel_id: &str) -> io::Result<()> {
        self.posts.shift_remove(channel_id);
        match fs::remove_file(self.posts_path(channel_id)) { Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e), _ => Ok(()) }
    }

    /// A channel's JSONL, last line per id winning, old reply chains given their thread root (and the
    /// migrated posts appended), then the newest MAX_POSTS with the roots their threads need.
    fn read_posts(&self, channel_id: &str) -> Vec<Value> {
        let file = self.posts_path(channel_id);
        let Ok(content) = fs::read_to_string(&file) else { return Vec::new() };
        let mut by_id: IndexMap<String, Value> = IndexMap::new();
        for line in content.split('\n') {
            if line.is_empty() { continue; }
            // A torn final line after a crash is skipped.
            if let Ok(post) = serde_json::from_str::<Value>(line) {
                if let Some(id) = id_of(&post) { by_id.insert(id, post); }
            }
        }
        // Resolve legacy chains before trimming, while every historical parent is available.
        let ids: Vec<String> = by_id.keys().cloned().collect();
        let mut migrated = Vec::new();
        for id in ids {
            let post = &by_id[&id];
            let has_thread = post.get("threadId").and_then(Value::as_str).map(|s| !s.is_empty()).unwrap_or(false);
            let reply = post.get("inReplyTo").and_then(Value::as_str).map(|s| !s.is_empty()).unwrap_or(false);
            if has_thread || !reply || post.get("kind").and_then(Value::as_str) == Some("event") { continue; }
            if let Some(root) = thread_root(|key| by_id.get(key), &id, channel_id).map(str::to_owned) {
                if let Some(map) = by_id.get_mut(&id).and_then(Value::as_object_mut) { map.insert("threadId".into(), Value::String(root)); }
                migrated.push(by_id[&id].clone());
            }
        }
        if !migrated.is_empty() {
            let separator = if content.ends_with('\n') { "" } else { "\n" };
            let lines: String = migrated.iter().map(|p| format!("{}\n", jsjson::to_string(p))).collect();
            if let Ok(mut f) = fs::OpenOptions::new().append(true).open(&file) { let _ = f.write_all(format!("{separator}{lines}").as_bytes()); }
        }
        with_thread_roots(&by_id.into_values().collect::<Vec<_>>(), MAX_POSTS)
    }
}

/// store.ts legacyProjectId: the start folder, or null only for an agent on every project.
fn legacy_project_id(project_ids: Option<&Value>) -> Value {
    match project_ids {
        Some(Value::Null) => Value::Null,
        Some(Value::Array(ids)) => ids.first().cloned().unwrap_or_else(|| Value::String(NO_PROJECT_LEGACY.into())),
        _ => Value::String(NO_PROJECT_LEGACY.into()),
    }
}

/// store.ts migrateAgentProjects: an agent's project choice as stored, at the narrowest safe scope;
/// the old projectId key is dropped (save writes it back from projectIds).
pub fn migrate_agent_projects(raw: &mut Map<String, Value>, project_exists: impl Fn(&str) -> bool) {
    let stored = raw.get("projectIds").cloned();
    let legacy = raw.get("projectId").cloned();
    let readable = match &stored {
        Some(Value::Null) => true,
        Some(Value::Array(ids)) => ids.iter().all(|id| id.as_str().map(|s| !s.is_empty()).unwrap_or(false)),
        _ => false,
    };
    let ids = if readable {
        match stored.unwrap() {
            Value::Array(ids) => {
                let mut seen = Vec::<Value>::new();
                for id in ids { if !seen.contains(&id) { seen.push(id); } }
                Value::Array(seen)
            }
            other => other,
        }
    } else if stored.is_none() && legacy == Some(Value::Null) {
        Value::Null
    } else if stored.is_none() && legacy.as_ref().and_then(Value::as_str).map(|s| !s.is_empty() && s != NO_PROJECT_LEGACY).unwrap_or(false) {
        json!([legacy.clone().unwrap()])
    } else {
        // shared/agentProjects.ts normalizeProjectIds(undefined, legacy)
        let normalized: Option<Vec<String>> = match &legacy {
            Some(Value::String(s)) if !s.is_empty() => Some(vec![s.clone()]),
            Some(Value::Array(items)) => {
                let mut ids: Vec<String> = Vec::new();
                for item in items { if let Some(s) = item.as_str().filter(|s| !s.is_empty()) { if !ids.iter().any(|i| i == s) { ids.push(s.into()); } } }
                (!ids.is_empty()).then_some(ids)
            }
            _ => None,
        };
        let keep = normalized.filter(|ids| ids.len() == 1 && ids[0] != NO_PROJECT_LEGACY && project_exists(&ids[0]));
        let name = raw.get("name").or_else(|| raw.get("id")).and_then(Value::as_str).unwrap_or("").to_string();
        eprintln!("[store] {name}'s projects could not be read; it now has {}.", if keep.is_some() { "its old project only" } else { "no projects until you pick some in its settings" });
        json!(keep.unwrap_or_default())
    };
    raw.insert("projectIds".into(), ids);
    raw.shift_remove("projectId");
}

/// comms/threads.ts threadRoot: old reply chains as well as explicit thread ids, never across channels.
pub fn thread_root<'a>(lookup: impl Fn(&str) -> Option<&'a Value>, id: &'a str, channel_id: &str) -> Option<&'a str> {
    let mut seen = HashSet::new();
    let mut current = id;
    while seen.insert(current) {
        let post = lookup(current)?;
        if post.get("channelId").and_then(Value::as_str) != Some(channel_id) || post.get("kind").and_then(Value::as_str) == Some("event") { return None; }
        // `threadId ?? inReplyTo`: an empty threadId is present, so it ends the chain.
        let parent = match post.get("threadId") {
            Some(t) if !t.is_null() => t.as_str(),
            _ => post.get("inReplyTo").and_then(Value::as_str),
        };
        match parent.filter(|p| !p.is_empty()) { None => return Some(current), Some(p) => current = p }
    }
    None
}

/// comms/threads.ts withThreadRoots: the newest `limit` posts, in first-seen order, with the older
/// roots their threads need.
pub fn with_thread_roots(posts: &[Value], limit: usize) -> Vec<Value> {
    // slice(-limit): -0 is 0, so a limit of 0 keeps them all.
    let recent = if limit == 0 { posts } else { &posts[posts.len().saturating_sub(limit)..] };
    fn key(p: &Value) -> Option<&str> { p.get("id").and_then(Value::as_str) }
    let mut ids: HashSet<&str> = recent.iter().filter_map(key).collect();
    let by_id: HashMap<&str, &Value> = posts.iter().filter_map(|p| key(p).map(|id| (id, p))).collect();
    for post in recent {
        let (Some(id), Some(channel)) = (key(post), post.get("channelId").and_then(Value::as_str)) else { continue };
        if let Some(root) = thread_root(|key| by_id.get(key).copied(), id, channel) {
            ids.insert(root);
        }
    }
    posts.iter().filter(|p| key(p).is_some_and(|id| ids.contains(id))).cloned().collect()
}

// ACH-345: the core routes' writes (projects, settings), additive (ACH-N236).
impl Store {
    /// A project to change in place (refreshProjects' exists and isGit, a rename).
    pub fn project_mut(&mut self, id: &str) -> Option<&mut Value> { self.projects.get_mut(id) }
    /// Adds a project, or replaces one with the same id where it stands.
    pub fn set_project(&mut self, project: Value) {
        if let Some(id) = project.get("id").and_then(Value::as_str).map(String::from) { self.projects.insert(id, project); }
    }
    /// Removes a project, keeping the others' order.
    pub fn remove_project(&mut self, id: &str) -> Option<Value> { self.projects.shift_remove(id) }
    /// Adds an agent, or replaces one with the same id where it stands.
    pub fn set_agent(&mut self, agent: Value) {
        if let Some(id) = agent.get("id").and_then(Value::as_str).map(String::from) { self.agents.insert(id, agent); }
    }
    /// Removes an agent, keeping the others' order.
    pub fn remove_agent(&mut self, id: &str) -> Option<Value> { self.agents.shift_remove(id) }
    /// The settings, whole (PATCH /api/settings validated them).
    pub fn replace_settings(&mut self, settings: Map<String, Value>) { self.settings = settings; }
}

#[cfg(test)]
#[path = "store_tests.rs"]
mod tests;
