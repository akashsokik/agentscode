//! The process tracker on tokio (ACH-284, R10 part D): a port of server/processTracker.ts.
//!
//! When an agent's turn ends, processes that turn started under its engine CLI and left running are
//! stopped: TERM, then KILL after a grace to those still the same process. Never the CLI, its direct
//! children (MCP servers, shells), anything there before the turn or started by a long-lived CLI in its
//! first moments (its services, often behind npx, uvx or `sh -c`; ACH-216, ACH-225), PodCode's own
//! processes, an approved restart job, or a Claude Code background task (a shell still running at the
//! turn's end with its stdout in a file, ACH-233), which is watched and stopped when its CLI exits or
//! after an hour with no new output.
//!
//! One process-table read is shared by every tracker (the shared sampler, every 2 s), off the request
//! path: `ps` (`powershell` on Windows) and `lsof` (or /proc on Linux) run as tokio children. The
//! platform half (reading, signalling, the clock, waiting, logging) is injectable, so the tests run the
//! TypeScript tests' cases on a fake table as well as on real processes.

use futures::future::{BoxFuture, FutureExt, Shared};
use regex::Regex;
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex, OnceLock, Weak},
    time::Duration,
};

/// A row of the process table. `identity` tells a process from a later one with the same pid (its
/// start time and command); the command stands in when the reader has none.
#[derive(Debug, Clone, PartialEq)]
pub struct Proc {
    pub pid: u32,
    pub ppid: u32,
    pub command: String,
    pub identity: Option<String>,
}

impl Proc {
    pub fn new(pid: u32, ppid: u32, command: &str) -> Proc {
        Proc { pid, ppid, command: command.into(), identity: None }
    }
    fn identity(&self) -> String {
        self.identity.clone().unwrap_or_else(|| self.command.clone())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Sig {
    Term,
    Kill,
}

impl Sig {
    fn name(self) -> &'static str {
        match self { Sig::Term => "SIGTERM", Sig::Kill => "SIGKILL" }
    }
}

/// Where a process's stdout goes.
#[derive(Debug, Clone, PartialEq)]
pub enum Stdout {
    /// A regular file: a Claude Code background task's output.
    File(String),
    /// Anything else (a pipe, a terminal).
    Other,
    /// Cannot be told (Windows).
    Unknown,
}

type Fut<T> = BoxFuture<'static, T>;
pub type Reader = Arc<dyn Fn() -> Fut<Result<Vec<Proc>, String>> + Send + Sync>;
pub type Signaller = Arc<dyn Fn(u32, Sig) -> Result<(), String> + Send + Sync>;
pub type StdoutReader = Arc<dyn Fn(u32) -> Fut<Stdout> + Send + Sync>;

/// How often spared background tasks are checked (ACH-233).
pub const BACKGROUND_WATCH_MS: u64 = 30_000;
/// A spared background task with no new output for this long is stopped (ACH-233).
pub const BACKGROUND_IDLE_MS: i64 = 60 * 60_000;
/// How long after a long-lived CLI starts its new descendants count as its own services (ACH-216).
pub const STARTUP_MS: i64 = 15_000;

/// The tracker's platform half and timings; `Options::default()` is the real machine.
#[derive(Clone)]
pub struct Options {
    pub read: Reader,
    pub signal: Signaller,
    pub stdout_of: StdoutReader,
    pub wait: Arc<dyn Fn(u64) -> Fut<()> + Send + Sync>,
    pub now: Arc<dyn Fn() -> i64 + Send + Sync>,
    pub log: Arc<dyn Fn(String) + Send + Sync>,
    pub grace_ms: u64,
    pub sample_ms: u64,
    pub startup_ms: i64,
    pub watch_ms: u64,
    pub idle_ms: i64,
    /// PodCode's comms MCP entry (server/comms/mcp.js): never signalled, from any install.
    pub comms_entry: Option<String>,
}

impl Default for Options {
    fn default() -> Self {
        Options {
            read: machine_reader(),
            signal: Arc::new(send_signal),
            stdout_of: Arc::new(|pid| stdout_file(pid).boxed()),
            wait: Arc::new(|ms| tokio::time::sleep(Duration::from_millis(ms)).boxed()),
            now: Arc::new(now_ms),
            log: Arc::new(|m| eprintln!("[process-tracker] {m}")),
            grace_ms: 750,
            sample_ms: 2000,
            startup_ms: STARTUP_MS,
            watch_ms: BACKGROUND_WATCH_MS,
            idle_ms: BACKGROUND_IDLE_MS,
            comms_entry: None,
        }
    }
}

/// The machine's process table, one reader for every tracker, so the sampler reads it once.
fn machine_reader() -> Reader {
    static R: OnceLock<Reader> = OnceLock::new();
    R.get_or_init(|| Arc::new(|| read_processes().boxed())).clone()
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

#[derive(Debug, Clone)]
struct Descendant {
    depth: u32,
    identity: String,
}

#[derive(Debug, Clone)]
struct Target {
    pid: u32,
    identity: String,
}

/// A Claude Code background task the cleanup spared (ACH-233).
struct Background {
    identity: String,
    cli: u32,
    cli_identity: String,
    output: Option<String>,
    since: i64,
    members: HashMap<u32, String>,
}

#[derive(Default)]
struct State {
    root: Option<u32>,
    host: Option<u32>,
    root_identity: Option<String>,
    baseline_missing: bool,
    observed: HashMap<u32, Descendant>,
    baseline: HashMap<u32, String>,
    started_at: i64,
    long_lived: bool,
    turn_active: bool,
    background: HashMap<u32, Background>,
    watching: bool,
    /// Samples recorded so far: tests wait on it rather than on time.
    samples: u64,
}

impl State {
    // Only discover new descendants under the engine host's own CLI. Already sampled
    // orphans still have to match their individual identities at cleanup.
    fn owns_root(&mut self, live: &[Proc], root: u32) -> bool {
        let Some(host) = self.host else { return true };
        let Some(cli) = live.iter().find(|p| p.pid == root && p.ppid == host) else { return false };
        self.root_identity.get_or_insert_with(|| cli.identity()) == &cli.identity()
    }
}

type Ending = Shared<Fut<Result<Vec<u32>, String>>>;

pub struct Inner {
    options: Options,
    state: Mutex<State>,
    ending: Mutex<Option<Ending>>,
    checking: Mutex<Option<Shared<Fut<()>>>>,
}

/// One agent's tracker. Cheap to clone.
#[derive(Clone)]
pub struct Tracker(Arc<Inner>);

impl Tracker {
    pub fn new(options: Options) -> Tracker {
        Tracker(Arc::new(Inner { options, state: Mutex::new(State::default()), ending: Mutex::new(None), checking: Mutex::new(None) }))
    }

    fn log(&self, message: String) {
        (self.0.options.log)(message);
    }

    pub async fn read_for_sampler(&self) -> Result<Vec<Proc>, String> {
        (self.0.options.read)().await
    }

    fn report_read_error(&self, error: &str) {
        self.log(format!("could not inspect child processes: {error}"));
    }

    /// The engine CLI of this agent's session. `long_lived`: it lives across turns (Claude's).
    pub fn process_started(&self, pid: u32, long_lived: bool) {
        self.process_started_by(pid, long_lived, None);
    }

    /// The native manager knows which podcode-engines child reported this CLI.
    pub fn process_started_by(&self, pid: u32, long_lived: bool, host: Option<u32>) {
        if pid <= 1 || pid > i32::MAX as u32 { return; }
        let now = (self.0.options.now)();
        let mut s = self.0.state.lock().unwrap();
        // A new CLI: what the last one left in the baseline is gone with it.
        if Some(pid) != s.root || s.host != host { s.baseline.clear(); }
        s.root = Some(pid);
        s.host = host;
        s.root_identity = None;
        s.baseline_missing = false;
        s.long_lived = long_lived;
        s.started_at = if long_lived { now } else { i64::MIN };
        let active = s.turn_active;
        drop(s);
        if active { sampler::activate(self, self.0.options.sample_ms); }
    }

    /// Waits for the last turn's cleanup, then takes this turn's baseline. Never fails.
    pub async fn begin_turn(&self) {
        let ending = self.0.ending.lock().unwrap().clone();
        if let Some(ending) = ending { let _ = ending.await; }
        let root = {
            let mut s = self.0.state.lock().unwrap();
            s.turn_active = true;
            s.observed.clear();
            s.root
        };
        // A fresh CLI will start the sampler in process_started_by. A reused
        // session needs a baseline first, or its existing services could be stopped.
        let Some(root) = root else { return };
        let live = (self.0.options.read)().await;
        let mut s = self.0.state.lock().unwrap();
        if !s.turn_active || s.root != Some(root) { return; }
        match live {
            Ok(live) if s.owns_root(&live, root) => {
                s.baseline_missing = false;
                for (pid, d) in descendants(&live, root) { s.baseline.insert(pid, d.identity); }
                drop(s);
                sampler::activate(self, self.0.options.sample_ms);
            }
            result => {
                // Skip this turn's cleanup and try the baseline again next turn.
                s.baseline_missing = true;
                drop(s);
                if let Err(error) = result { self.report_read_error(&error); }
            }
        }
    }

    /// Whether a descendant belongs to the CLI: there before the turn, or from its start-up.
    fn own_service(&self, s: &mut State, pid: u32, d: &Descendant) -> bool {
        if s.baseline.get(&pid) == Some(&d.identity) { return true; }
        let now = (self.0.options.now)();
        if s.started_at != i64::MIN && now - s.started_at < self.0.options.startup_ms {
            s.baseline.insert(pid, d.identity.clone());
            return true;
        }
        false
    }

    /// Ends the turn: the pids it stopped. A second call while one runs gets the same result.
    pub fn end_turn(&self) -> Ending {
        let mut ending = self.0.ending.lock().unwrap();
        if let Some(running) = ending.as_ref() { return running.clone(); }
        let me = self.clone();
        let fut: Fut<Result<Vec<u32>, String>> = async move {
            let result = me.finish_turn().await;
            *me.0.ending.lock().unwrap() = None;
            result
        }.boxed();
        let shared = fut.shared();
        *ending = Some(shared.clone());
        // Driven to its end even if nobody awaits it.
        tokio::spawn(shared.clone());
        shared
    }

    async fn finish_turn(&self) -> Result<Vec<u32>, String> {
        let root = {
            let mut s = self.0.state.lock().unwrap();
            s.turn_active = false;
            s.root
        };
        sampler::deactivate(self);
        sampler::sample_all().await;
        let mut observed_at_end = self.0.state.lock().unwrap().observed.clone();
        let Some(root) = root else {
            self.0.state.lock().unwrap().observed.clear();
            return Ok(Vec::new());
        };
        let live = (self.0.options.read)().await?;
        let (leftovers, long_lived) = {
            let mut s = self.0.state.lock().unwrap();
            if !s.baseline_missing && s.owns_root(&live, root) {
                for (pid, d) in descendants(&live, root) {
                    if d.depth > 1 && !self.own_service(&mut s, pid, &d) { observed_at_end.insert(pid, d); }
                }
            }
            let by_pid: HashMap<u32, &Proc> = live.iter().map(|p| (p.pid, p)).collect();
            let mut leftovers: Vec<Target> = observed_at_end.iter().filter(|(pid, d)| {
                let Some(current) = by_pid.get(pid) else { return false };
                d.depth > 1 && current.identity() == d.identity && s.baseline.get(pid) != Some(&d.identity) && !self.protected(&current.command)
            }).map(|(pid, d)| Target { pid: *pid, identity: d.identity.clone() }).collect();
            leftovers.sort_by_key(|t| t.pid);
            (leftovers, s.long_lived)
        };
        // Claude Code's background tasks keep running past the turn and report later (ACH-233).
        let spared = if long_lived { self.background_tasks(&live, root, &leftovers).await } else { HashMap::new() };
        let targets: Vec<Target> = leftovers.into_iter().filter(|t| !spared.contains_key(&t.pid)).collect();
        if !spared.is_empty() {
            let tasks = spared.values().collect::<HashSet<_>>().len();
            let mut pids: Vec<u32> = spared.keys().copied().collect();
            pids.sort();
            self.log(format!("left {} of {} running ({}): they stop when the CLI exits or after {} min without output",
                plural(spared.len(), "process", "processes"), plural(tasks, "background task", "background tasks"),
                pids.iter().map(|p| p.to_string()).collect::<Vec<_>>().join(", "), (self.0.options.idle_ms as f64 / 60_000.0).round()));
        }
        let forced = self.stop(&targets).await?;
        if !targets.is_empty() {
            self.log(format!("stopped {} leftover process{}{}", targets.len(), if targets.len() == 1 { "" } else { "es" }, if forced > 0 { format!(" ({forced} required SIGKILL)") } else { String::new() }));
        }
        {
            let mut s = self.0.state.lock().unwrap();
            if !s.turn_active { s.observed.clear(); }
        }
        Ok(targets.iter().map(|t| t.pid).collect())
    }

    /// TERM, then KILL after the grace to those still the same process; how many needed KILL.
    async fn stop(&self, targets: &[Target]) -> Result<usize, String> {
        if targets.is_empty() { return Ok(0); }
        // One that cannot be signalled (EPERM: another user's) is logged and left; the rest still go.
        let send = |pid: u32, sig: Sig| {
            if let Err(error) = (self.0.options.signal)(pid, sig) { self.log(format!("could not send {} to {pid}: {error}", sig.name())); }
        };
        for t in targets { send(t.pid, Sig::Term); }
        (self.0.options.wait)(self.0.options.grace_ms).await;
        let after: HashMap<u32, String> = (self.0.options.read)().await?.into_iter().map(|p| (p.pid, p.identity())).collect();
        let forced: Vec<&Target> = targets.iter().filter(|t| after.get(&t.pid) == Some(&t.identity)).collect();
        for t in &forced { send(t.pid, Sig::Kill); }
        Ok(forced.len())
    }

    /// The leftovers that belong to a Claude Code background task (ACH-233), each with its task's shell.
    async fn background_tasks(&self, live: &[Proc], root: u32, leftovers: &[Target]) -> HashMap<u32, u32> {
        let by_pid: HashMap<u32, &Proc> = live.iter().map(|p| (p.pid, p)).collect();
        let mut shell_of: HashMap<u32, u32> = HashMap::new();
        for t in leftovers {
            let mut p = by_pid.get(&t.pid).copied();
            let mut hops = 0;
            while let Some(cur) = p { if cur.ppid == root || hops >= 64 { break; } p = by_pid.get(&cur.ppid).copied(); hops += 1; }
            if let Some(cur) = p { if cur.ppid == root && is_shell(&cur.command) { shell_of.insert(t.pid, cur.pid); } }
        }
        let mut shells: Vec<u32> = shell_of.values().copied().collect::<HashSet<_>>().into_iter().collect();
        shells.sort();
        let mut outputs: HashMap<u32, Stdout> = HashMap::new();
        for shell in &shells { outputs.insert(*shell, (self.0.options.stdout_of)(*shell).await); }
        let spared: HashMap<u32, u32> = shell_of.into_iter().filter(|(_, shell)| outputs.get(shell) != Some(&Stdout::Other)).collect();
        let now = (self.0.options.now)();
        let root_identity = by_pid.get(&root).map(|p| p.identity()).unwrap_or_default();
        let start_watch = {
            let mut s = self.0.state.lock().unwrap();
            for shell in spared.values().copied().collect::<HashSet<_>>() {
                let shell_identity = by_pid.get(&shell).map(|p| p.identity()).unwrap_or_default();
                let members = subtree(live, shell);
                if let Some(known) = s.background.get_mut(&shell).filter(|k| k.identity == shell_identity) {
                    known.members.extend(members);
                    continue;
                }
                let output = match outputs.get(&shell) { Some(Stdout::File(f)) => Some(f.clone()), _ => None };
                s.background.insert(shell, Background { identity: shell_identity, cli: root, cli_identity: root_identity.clone(), output, since: now, members });
            }
            let start = !s.background.is_empty() && !s.watching;
            if start { s.watching = true; }
            start
        };
        if start_watch {
            // Closing a runner drops its worker before the CLI necessarily exits.
            // Keep cleanup alive until the last spared task leaves the watch list.
            let tracker = self.clone();
            let every = self.0.options.watch_ms;
            tokio::spawn(async move {
                let mut ticker = tokio::time::interval(Duration::from_millis(every));
                ticker.tick().await;
                loop {
                    ticker.tick().await;
                    tracker.check_background().await;
                    let mut s = tracker.0.state.lock().unwrap();
                    if s.background.is_empty() { s.watching = false; return; }
                }
            });
        }
        spared
    }

    /// The spared background tasks (ACH-233): one whose CLI exited is stopped, its whole tree; one
    /// quiet for the idle backstop too. A task that ended is forgotten. Never fails.
    pub fn check_background(&self) -> Shared<Fut<()>> {
        let mut checking = self.0.checking.lock().unwrap();
        if let Some(running) = checking.as_ref() { return running.clone(); }
        let me = self.clone();
        let fut: Fut<()> = async move {
            if let Err(error) = me.check_background_once().await { me.report_read_error(&error); }
            *me.0.checking.lock().unwrap() = None;
        }.boxed();
        let shared = fut.shared();
        *checking = Some(shared.clone());
        shared
    }

    async fn check_background_once(&self) -> Result<(), String> {
        if self.0.state.lock().unwrap().background.is_empty() { return Ok(()); }
        let live = (self.0.options.read)().await?;
        let by_pid: HashMap<u32, &Proc> = live.iter().map(|p| (p.pid, p)).collect();
        let same = |pid: u32, id: &str| by_pid.get(&pid).map(|p| p.identity() == id).unwrap_or(false);
        let mut exited: Vec<Target> = Vec::new();
        let mut quiet: Vec<Target> = Vec::new();
        let mut watch_outputs: Vec<(u32, String, i64, Vec<Target>)> = Vec::new();
        {
            let mut s = self.0.state.lock().unwrap();
            let shells: Vec<u32> = s.background.keys().copied().collect();
            for shell in shells {
                let task = s.background.get_mut(&shell).unwrap();
                // Its tree as last seen and as it is now: a worker started since is in it too.
                task.members.retain(|pid, id| same(*pid, id));
                if same(shell, &task.identity) { task.members.extend(subtree(&live, shell)); }
                let mut tree: Vec<Target> = task.members.iter().filter(|(pid, _)| !self.protected(by_pid.get(pid).map(|p| p.command.as_str()).unwrap_or(""))).map(|(pid, id)| Target { pid: *pid, identity: id.clone() }).collect();
                tree.sort_by_key(|t| t.pid);
                if !same(task.cli, &task.cli_identity) { exited.extend(tree); s.background.remove(&shell); continue; }
                if !same(shell, &task.identity) { s.background.remove(&shell); continue; }
                if let Some(output) = task.output.clone() { watch_outputs.push((shell, output, task.since, tree)); }
            }
        }
        let now = (self.0.options.now)();
        for (shell, output, since, tree) in watch_outputs {
            let written = tokio::fs::metadata(&output).await.ok().and_then(|m| m.modified().ok()).and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as i64).unwrap_or(0);
            if now - since.max(written) >= self.0.options.idle_ms {
                quiet.extend(tree);
                self.0.state.lock().unwrap().background.remove(&shell);
            }
        }
        let forced = self.stop(&exited).await?;
        if !exited.is_empty() { self.log(format!("stopped {} of background tasks: their CLI exited{}", plural(exited.len(), "process", "processes"), if forced > 0 { format!(" ({forced} required SIGKILL)") } else { String::new() })); }
        let forced = self.stop(&quiet).await?;
        if !quiet.is_empty() { self.log(format!("stopped {} of a background task with no output for {} min{}", plural(quiet.len(), "process", "processes"), (self.0.options.idle_ms as f64 / 60_000.0).round(), if forced > 0 { format!(" ({forced} required SIGKILL)") } else { String::new() })); }
        Ok(())
    }

    /// How many shared samples this tracker has recorded (tests wait for the next one).
    pub fn samples(&self) -> u64 {
        self.0.state.lock().unwrap().samples
    }

    /// Called only by the shared sampler.
    fn record(&self, processes: &[Proc]) {
        let mut s = self.0.state.lock().unwrap();
        s.samples += 1;
        let (true, Some(root)) = (s.turn_active, s.root) else { return };
        if s.baseline_missing || !s.owns_root(processes, root) { return; }
        for (pid, d) in descendants(processes, root) {
            if d.depth > 1 && !self.own_service(&mut s, pid, &d) { s.observed.insert(pid, d); }
        }
    }

    fn protected(&self, command: &str) -> bool {
        protected_process(command, self.0.options.comms_entry.as_deref())
    }
}

/// One process-table read shared by every active tracker, every `ms` (the shortest asked for). It
/// runs on a thread of its own with its own runtime, off every request path, for the host's life.
mod sampler {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    struct Shared {
        active: Mutex<Vec<Weak<Inner>>>,
        ms: AtomicU64,
        wake: tokio::sync::Notify,
    }

    fn shared() -> &'static Shared {
        static S: OnceLock<Shared> = OnceLock::new();
        S.get_or_init(|| {
            std::thread::Builder::new().name("process-sampler".into()).spawn(|| {
                let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().expect("the sampler's runtime");
                runtime.block_on(async {
                    let s = shared();
                    loop {
                        if live().is_empty() { s.wake.notified().await; continue; }
                        sample_all().await;
                        tokio::select! {
                            _ = tokio::time::sleep(Duration::from_millis(s.ms.load(Ordering::Relaxed))) => {}
                            _ = s.wake.notified() => {}
                        }
                    }
                });
            }).expect("the sampler's thread");
            Shared { active: Mutex::new(Vec::new()), ms: AtomicU64::new(2000), wake: tokio::sync::Notify::new() }
        })
    }

    fn live() -> Vec<Tracker> {
        shared().active.lock().unwrap().iter().filter_map(|w| w.upgrade()).map(Tracker).collect()
    }

    fn lock() -> &'static tokio::sync::Mutex<()> {
        static L: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
        L.get_or_init(|| tokio::sync::Mutex::new(()))
    }

    pub fn activate(tracker: &Tracker, ms: u64) {
        let s = shared();
        let mut active = s.active.lock().unwrap();
        active.retain(|w| w.strong_count() > 0 && !std::ptr::eq(w.as_ptr(), Arc::as_ptr(&tracker.0)));
        if active.is_empty() { s.ms.store(ms, Ordering::Relaxed); } else { s.ms.fetch_min(ms, Ordering::Relaxed); }
        active.push(Arc::downgrade(&tracker.0));
        drop(active);
        // A sample now, as startSharedSampler takes one at once.
        s.wake.notify_one();
    }

    pub fn deactivate(tracker: &Tracker) {
        let s = shared();
        let mut active = s.active.lock().unwrap();
        active.retain(|w| w.strong_count() > 0 && !std::ptr::eq(w.as_ptr(), Arc::as_ptr(&tracker.0)));
        if active.is_empty() { s.ms.store(2000, Ordering::Relaxed); }
    }

    /// One read per reader for every active tracker (all of them share the machine's); one at a time.
    pub async fn sample_all() {
        let _one_at_a_time = lock().lock().await;
        let mut groups: Vec<(usize, Vec<Tracker>)> = Vec::new();
        for t in live() {
            let key = Arc::as_ptr(&t.0.options.read) as *const () as usize;
            match groups.iter_mut().find(|(k, _)| *k == key) { Some((_, g)) => g.push(t), None => groups.push((key, vec![t])) }
        }
        for (_, readers) in groups {
            match readers[0].read_for_sampler().await {
                Ok(processes) => for t in &readers { t.record(&processes); },
                Err(error) => for t in &readers { t.report_read_error(&error); },
            }
        }
    }
}

fn descendants(processes: &[Proc], root: u32) -> Vec<(u32, Descendant)> {
    let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
    let by_pid: HashMap<u32, &Proc> = processes.iter().map(|p| (p.pid, p)).collect();
    for p in processes { children.entry(p.ppid).or_default().push(p.pid); }
    let mut found: Vec<(u32, Descendant)> = Vec::new();
    let mut seen: HashSet<u32> = HashSet::new();
    fn visit(pid: u32, depth: u32, children: &HashMap<u32, Vec<u32>>, by_pid: &HashMap<u32, &Proc>, seen: &mut HashSet<u32>, found: &mut Vec<(u32, Descendant)>) {
        for child in children.get(&pid).into_iter().flatten() {
            if !seen.insert(*child) { continue; }
            found.push((*child, Descendant { depth, identity: by_pid.get(child).map(|p| p.identity()).unwrap_or_default() }));
            visit(*child, depth + 1, children, by_pid, seen, found);
        }
    }
    visit(root, 1, &children, &by_pid, &mut seen, &mut found);
    found
}

/// A process and everything under it, by pid and identity.
fn subtree(processes: &[Proc], top: u32) -> HashMap<u32, String> {
    let mut found: HashMap<u32, String> = processes.iter().filter(|p| p.pid == top).map(|p| (top, p.identity())).collect();
    for (pid, d) in descendants(processes, top) { found.insert(pid, d.identity); }
    found
}

fn plural(n: usize, one: &str, many: &str) -> String {
    format!("{n} {}", if n == 1 { one } else { many })
}

/// A shell, as Claude Code runs each Bash call in (zsh, bash, sh; Git Bash, PowerShell or cmd on Windows).
pub fn is_shell(command: &str) -> bool {
    static SHELL: OnceLock<Regex> = OnceLock::new();
    let shell = SHELL.get_or_init(|| Regex::new(r"(?i)^-?(?:ba|z|da|k|fi|tc|c)?sh(?:\.exe)?$|^(?:pwsh|powershell|cmd)(?:\.exe)?$").unwrap());
    let program = command.split_whitespace().next().unwrap_or("");
    shell.is_match(program.rsplit(['/', '\\']).next().unwrap_or(""))
}

/// PodCode's own processes and approved restart jobs: never signalled.
pub fn protected_process(command: &str, comms_entry: Option<&str>) -> bool {
    static RESTART: OnceLock<Regex> = OnceLock::new();
    static MCP: OnceLock<Regex> = OnceLock::new();
    static NATIVE: OnceLock<Regex> = OnceLock::new();
    static APP: OnceLock<Regex> = OnceLock::new();
    if RESTART.get_or_init(|| Regex::new(r"(?i)com\.podcode\.restart\.\S*").unwrap()).is_match(command) { return true; }
    let normalized = command.replace('\\', "/").to_lowercase();
    comms_entry.map(|e| normalized.contains(&e.replace('\\', "/").to_lowercase())).unwrap_or(false)
        || MCP.get_or_init(|| Regex::new(r"(?:^|/)server/comms/mcp\.(?:js|ts)(?:\s|$)").unwrap()).is_match(&normalized)
        || NATIVE.get_or_init(|| Regex::new(r#"(?:^|[\s/"])podcode-(?:core|engines|mcp)(?:\.exe)?(?:["\s]|$)"#).unwrap()).is_match(&normalized)
        || APP.get_or_init(|| Regex::new(r"(?i)(?:^|[\s/])podcode(?:\.exe|\.app(?:/contents/macos/\S+)?)(?:\s|$)").unwrap()).is_match(command)
}

/// TERM or KILL to one process; a process already gone is not an error.
pub fn send_signal(pid: u32, sig: Sig) -> Result<(), String> {
    #[cfg(unix)]
    {
        let n = match sig { Sig::Term => libc::SIGTERM, Sig::Kill => libc::SIGKILL };
        if unsafe { libc::kill(pid as i32, n) } == 0 { return Ok(()); }
        let err = std::io::Error::last_os_error();
        if err.raw_os_error() == Some(libc::ESRCH) { Ok(()) } else { Err(err.to_string()) }
    }
    #[cfg(not(unix))]
    {
        let _ = sig;
        let status = std::process::Command::new("taskkill").args(["/PID", &pid.to_string(), "/F"]).status().map_err(|e| e.to_string())?;
        if status.success() { Ok(()) } else { Err(format!("taskkill exited {status}")) }
    }
}

async fn run(program: &str, args: &[&str], c_locale: bool) -> Result<String, String> {
    let mut command = tokio::process::Command::new(program);
    command.args(args).stdin(std::process::Stdio::null()).kill_on_drop(true);
    // In the C locale, whatever the server's (ACH-242): lstart follows LC_TIME.
    if c_locale { command.env("LC_ALL", "C").env("LANG", "C"); }
    let output = tokio::time::timeout(Duration::from_secs(3), command.output()).await.map_err(|_| format!("{program} did not answer in 3 s"))?.map_err(|e| e.to_string())?;
    if !output.status.success() { return Err(format!("{program} exited {}", output.status)); }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

/// The machine's process table: `ps` (in the C locale), or PowerShell on Windows. Off the request path.
pub async fn read_processes() -> Result<Vec<Proc>, String> {
    if cfg!(windows) {
        let text = run("powershell.exe", &["-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine,CreationDate | ConvertTo-Json -Compress"], false).await?;
        let rows: serde_json::Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
        let rows = match rows { serde_json::Value::Array(a) => a, other => vec![other] };
        return Ok(rows.iter().filter_map(|r| {
            let s = |k: &str| r.get(k).and_then(|v| v.as_str()).unwrap_or("").to_string();
            let pid = r.get("ProcessId")?.as_u64()? as u32;
            let ppid = r.get("ParentProcessId")?.as_u64()? as u32;
            (pid > 0 && ppid > 0).then(|| Proc { pid, ppid, command: format!("{} {}", s("Name"), s("CommandLine")), identity: Some(format!("{}:{}:{}", s("CreationDate"), s("Name"), s("CommandLine"))) })
        }).collect());
    }
    let text = run("ps", &["-axo", "pid=,ppid=,lstart=,command="], true).await?;
    parse_ps(&text)
}

/// `ps -axo pid=,ppid=,lstart=,command=` in the C locale; a table it cannot read is an error.
pub fn parse_ps(text: &str) -> Result<Vec<Proc>, String> {
    static ROW: OnceLock<Regex> = OnceLock::new();
    static SPACES: OnceLock<Regex> = OnceLock::new();
    let row = ROW.get_or_init(|| Regex::new(r"^\s*(\d+)\s+(\d+)\s+(\w+\s+\w+\s+\d+\s+[\d:]+\s+\d+)\s+(.*)$").unwrap());
    let spaces = SPACES.get_or_init(|| Regex::new(r"\s+").unwrap());
    let rows: Vec<Proc> = text.lines().filter_map(|line| {
        let m = row.captures(line)?;
        Some(Proc { pid: m[1].parse().ok()?, ppid: m[2].parse().ok()?, identity: Some(format!("{}:{}", spaces.replace_all(&m[3], " "), &m[4])), command: m[4].to_string() })
    }).collect();
    if rows.is_empty() && !text.trim().is_empty() {
        return Err(format!("could not read ps output (first line: {})", text.lines().next().unwrap_or("").chars().take(120).collect::<String>()));
    }
    Ok(rows)
}

/// Where a process's stdout goes (ACH-233): /proc on Linux, lsof elsewhere; Windows cannot tell.
pub async fn stdout_file(pid: u32) -> Stdout {
    if cfg!(windows) { return Stdout::Unknown; }
    let target = if cfg!(target_os = "linux") {
        match tokio::fs::read_link(format!("/proc/{pid}/fd/1")).await { Ok(t) => t.to_string_lossy().into_owned(), Err(_) => return Stdout::Other }
    } else {
        match run("lsof", &["-a", "-p", &pid.to_string(), "-d", "1", "-Fn"], false).await {
            Ok(text) => match text.lines().find(|l| l.starts_with('n')) { Some(l) => l[1..].to_string(), None => return Stdout::Other },
            Err(_) => return Stdout::Unknown,
        }
    };
    match tokio::fs::metadata(&target).await {
        Ok(m) if m.is_file() => Stdout::File(target),
        _ => Stdout::Other,
    }
}

/// An engine CLI in a process group of its own (a job object on Windows), so its whole tree can be
/// ended at once when its runner is retired; the tracker's per-turn cleanup is finer.
pub fn spawn_grouped(command: tokio::process::Command) -> std::io::Result<Box<dyn process_wrap::tokio::ChildWrapper>> {
    use process_wrap::tokio::*;
    let mut wrapped = CommandWrap::from(command);
    #[cfg(unix)]
    wrapped.wrap(ProcessGroup::leader());
    #[cfg(windows)]
    wrapped.wrap(JobObject);
    wrapped.wrap(KillOnDrop);
    wrapped.spawn()
}

#[cfg(test)]
#[path = "tracker_tests.rs"]
mod tests;
