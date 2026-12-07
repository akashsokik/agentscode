//! The send ids (ACH-228, ACH-D190) and each agent's send line, as server/manager.ts keeps them.
//!
//! The composer picks a message's id when Enter is pressed. The server uses it as the user entry's
//! own id, so a retried send (a timeout, a reconnect) is recognised and taken once. That happens in
//! three places:
//! - while the first send is under way, a retry gets its outcome;
//! - after that, the last 1000 ids taken answer;
//! - after a restart, the transcript's tail answers ([`entry_near_end`]).
//!
//! A send with an id checks the tail asynchronously, so the agent's later sends wait in line behind it
//! and keep their order. A send with no id and nothing in line goes at once.
//!
//! [`SendLines`] does no IO. The delivery itself, the tail check and telling the callers go through
//! [`SendHost`]. Calls come out in the order TypeScript makes them; testdata/turns/sends_oracle.mjs
//! records that order and sends_tests.rs replays it.

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom};
use std::path::Path;

use serde_json::Value;

use crate::js;

/// How many ids taken are remembered; older ones are found in the transcript's tail.
pub const TAKEN_KEPT: usize = 1000;
/// How much of a transcript's end [`entry_near_end`] reads by default.
pub const TAIL_BYTES: u64 = 1024 * 1024;

/// shared/sendId.ts: only a UUID string is taken as a send's id (any case); anything else is
/// ignored and the server picks the id itself.
pub fn send_id(raw: &Value) -> Option<&str> {
    let text = raw.as_str()?;
    let bytes = text.as_bytes();
    let ok = bytes.len() == 36
        && bytes.iter().enumerate().all(|(i, b)| if matches!(i, 8 | 13 | 18 | 23) { *b == b'-' } else { b.is_ascii_hexdigit() });
    ok.then_some(text)
}

/// Store.entryNearEnd: whether an entry with this id was written in the last `bytes` of the
/// transcript at `file`. A retried send lands within moments of the first, so the tail is enough.
/// A transcript that cannot be opened has no such entry; one that cannot be read is an error.
pub fn entry_near_end(file: &Path, id: &str, bytes: u64) -> io::Result<bool> {
    let Ok(mut f) = File::open(file) else { return Ok(false) };
    let size = f.metadata()?.len();
    let length = size.min(bytes);
    let mut tail = Vec::with_capacity(length as usize);
    if length > 0 {
        f.seek(SeekFrom::Start(size - length))?;
        f.by_ref().take(length).read_to_end(&mut tail)?;
    }
    let needle = format!("\"id\":{}", js::stringify(&Value::from(id)));
    Ok(String::from_utf8_lossy(&tail).contains(&needle))
}

/// The ids of sends taken lately, oldest out first. Taking one again does not refresh it (a JS Set).
#[derive(Debug, Default, Clone)]
pub struct Taken {
    order: VecDeque<String>,
    set: HashSet<String>,
}

impl Taken {
    pub fn has(&self, id: &str) -> bool {
        self.set.contains(id)
    }

    /// noteSend.
    pub fn note(&mut self, id: &str) {
        if self.set.insert(id.to_string()) {
            self.order.push_back(id.to_string());
            if self.set.len() > TAKEN_KEPT {
                if let Some(old) = self.order.pop_front() {
                    self.set.remove(&old);
                }
            }
        }
    }

    /// Forgets every id, as a restart does.
    pub fn clear(&mut self) {
        self.order.clear();
        self.set.clear();
    }

    pub fn len(&self) -> usize {
        self.order.len()
    }

    pub fn is_empty(&self) -> bool {
        self.order.is_empty()
    }

    pub fn first(&self) -> Option<&str> {
        self.order.front().map(String::as_str)
    }

    pub fn last(&self) -> Option<&str> {
        self.order.back().map(String::as_str)
    }
}

/// What the send line asks of the manager.
pub trait SendHost<P, E> {
    /// deliverSend: the message checked and its turn started, synchronously. `entry` is its id.
    fn deliver(&mut self, agent: &str, payload: P, entry: Option<&str>) -> Result<(), E>;
    /// Reads whether `entry` is near the end of the agent's transcript; the host answers with
    /// [`SendLines::tail_checked`] and this `run`.
    fn check_tail(&mut self, run: u64, agent: &str, entry: &str);
    /// A caller waiting on a send hears how it went.
    fn settled(&mut self, waiter: u64, outcome: Result<(), E>);
}

/// How a send went at once.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Sent<E> {
    /// Delivered at once (no id, nothing in line): how it went. The waiter is not told.
    Now(Result<(), E>),
    /// In line, or a retry of one under way: the waiter is told through [`SendHost::settled`].
    Waiting,
}

struct Run<P> {
    id: u64,
    entry: Option<String>,
    payload: Option<P>,
    waiters: Vec<u64>,
    checking: bool,
}

/// Each agent's sends in line, the sends under way by id, and the ids taken. See the module notes.
pub struct SendLines<P> {
    lines: BTreeMap<String, VecDeque<Run<P>>>,
    under_way: HashMap<String, u64>,
    taken: Taken,
    next: u64,
}

impl<P> Default for SendLines<P> {
    fn default() -> Self {
        SendLines { lines: BTreeMap::new(), under_way: HashMap::new(), taken: Taken::default(), next: 0 }
    }
}

impl<P> SendLines<P> {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn taken(&self) -> &Taken {
        &self.taken
    }

    pub fn taken_mut(&mut self) -> &mut Taken {
        &mut self.taken
    }

    /// How many agents have sends still being checked (pendingWork, idle).
    pub fn pending_agents(&self) -> usize {
        self.lines.len()
    }

    /// AgentManager.send's line, once the agent is known and not switching engines. `raw_send_id`
    /// is the composer's id as it came; `waiter` is told how it went unless it went at once.
    pub fn send<E: Clone>(&mut self, host: &mut dyn SendHost<P, E>, agent: &str, payload: P, raw_send_id: &Value, waiter: u64) -> Sent<E> {
        let entry = send_id(raw_send_id).map(str::to_string);
        if entry.is_none() && !self.lines.contains_key(agent) {
            return Sent::Now(host.deliver(agent, payload, None));
        }
        if let Some(run) = entry.as_ref().and_then(|e| self.under_way.get(e)).copied() {
            if let Some(r) = self.lines.values_mut().flat_map(|line| line.iter_mut()).find(|r| r.id == run) {
                r.waiters.push(waiter);
            }
            return Sent::Waiting;
        }
        self.next += 1;
        let id = self.next;
        if let Some(e) = &entry {
            self.under_way.insert(e.clone(), id);
        }
        let line = self.lines.entry(agent.to_string()).or_default();
        line.push_back(Run { id, entry, payload: Some(payload), waiters: vec![waiter], checking: false });
        if line.len() == 1 {
            self.start(host, agent);
        }
        Sent::Waiting
    }

    /// The transcript's tail answered for `run`: found means the first send went in.
    pub fn tail_checked<E: Clone>(&mut self, host: &mut dyn SendHost<P, E>, run: u64, found: Result<bool, E>) {
        let Some(agent) = self.lines.iter().find(|(_, line)| line.front().is_some_and(|r| r.id == run && r.checking)).map(|(a, _)| a.clone()) else {
            return;
        };
        if let Some(r) = self.lines.get_mut(&agent).and_then(VecDeque::front_mut) {
            r.checking = false;
        }
        match found {
            Ok(true) => self.finish(host, &agent, Ok(())),
            Ok(false) => self.deliver(host, &agent),
            Err(error) => self.finish(host, &agent, Err(error)),
        }
    }

    /// The run at the head of the agent's line begins: a send already taken is done; one with an id
    /// checks the transcript first; one without goes.
    fn start<E: Clone>(&mut self, host: &mut dyn SendHost<P, E>, agent: &str) {
        let Some(run) = self.lines.get_mut(agent).and_then(VecDeque::front_mut) else { return };
        match run.entry.clone() {
            Some(entry) if self.taken.has(&entry) => self.finish(host, agent, Ok(())),
            Some(entry) => {
                run.checking = true;
                let id = run.id;
                host.check_tail(id, agent, &entry);
            }
            None => self.deliver(host, agent),
        }
    }

    fn deliver<E: Clone>(&mut self, host: &mut dyn SendHost<P, E>, agent: &str) {
        let Some(run) = self.lines.get_mut(agent).and_then(VecDeque::front_mut) else { return };
        let Some(payload) = run.payload.take() else { return };
        let entry = run.entry.clone();
        let outcome = host.deliver(agent, payload, entry.as_deref());
        if let (Ok(()), Some(entry)) = (&outcome, &entry) {
            self.taken.note(entry);
        }
        self.finish(host, agent, outcome);
    }

    /// The head run settled: its callers hear, it is no longer under way, and the next one begins.
    fn finish<E: Clone>(&mut self, host: &mut dyn SendHost<P, E>, agent: &str, outcome: Result<(), E>) {
        let Some(line) = self.lines.get_mut(agent) else { return };
        let Some(run) = line.pop_front() else { return };
        let more = !line.is_empty();
        if !more {
            self.lines.remove(agent);
        }
        if let Some(entry) = &run.entry {
            if self.under_way.get(entry) == Some(&run.id) {
                self.under_way.remove(entry);
            }
        }
        for waiter in run.waiters {
            host.settled(waiter, outcome.clone());
        }
        if more {
            self.start(host, agent);
        }
    }
}
