//! One agent's turn queue (ACH-272), as server/agents/scoped.ts's ScopedRunner keeps it: a single
//! FIFO for user and peer work alike. The provider gets one turn at a time, in one working folder,
//! and callbacks from a provider that has been retired are ignored.
//!
//! The runner does no IO. Whatever TypeScript does through its options (resolve the working folder,
//! create, send to and dispose of a provider, the hooks) goes through [`ScopedHost`], called
//! synchronously. Work that TypeScript does in promise callbacks runs here as jobs on one FIFO, in the
//! order the microtasks would run. Each public call drains that FIFO before it returns, so hooks,
//! cancellations and settled handles reach the host in TypeScript's order. testdata/turns/scoped_oracle.mjs
//! records that order and scoped_tests.rs replays it.
//!
//! A provider is named by its generation, the number the runner hands to [`ScopedHost::create`]. The
//! host passes that generation back with each of the provider's callbacks, and with
//! [`ScopedRunner::disposed`] once a disposal the host reported as [`Disposal::Later`] ends.

use std::collections::{BTreeMap, VecDeque};

use serde_json::{Map, Value};

use crate::js;

/// What `send` throws once the queue is closed.
pub const QUEUE_CLOSED: &str = "This execution queue is closed.";
/// What a provider's approval gets once its turn is over.
pub const EXECUTION_EXPIRED: &str = "Execution expired.";
const CLOSE_FAILED: &str = "The previous provider could not be closed.";
const STOPPED_BY_USER: &str = "Stopped by the user.";
const STOPPED_FOR_INSTRUCTION: &str = "Stopped for a new instruction.";
const SESSION_CLOSED: &str = "The session closed before queued work could run.";

/// One piece of work: RunnerInput's text, the task it belongs to and the images it carries.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct Input {
    pub text: String,
    pub task: Option<Value>,
    pub images: Option<Vec<Value>>,
}

/// A thrown error: `message` is what a turn's result shows, `shown` what `String(error)` gives.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Failure {
    pub message: String,
    pub shown: String,
}

impl Failure {
    /// A plain `Error`: String(error) is "Error: <message>".
    pub fn new(message: impl Into<String>) -> Self {
        let message = message.into();
        Failure { shown: format!("Error: {message}"), message }
    }
}

/// What resolving the working folder gave.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Resolve {
    /// The folder, at once.
    Ready(String),
    /// It threw.
    Failed(Failure),
    /// A promise: the host answers later with [`ScopedRunner::resolved`] and the token it was given.
    Later,
}

/// What disposing of a provider gave.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Disposal {
    /// It is gone (a disposal that settled at once, or a runner with only `close()`).
    Done,
    /// It threw, or its disposal rejected at once.
    Failed(Failure),
    /// Still going: the host calls [`ScopedRunner::disposed`] with the provider's generation.
    Later,
}

/// A provider callback that is passed through to the hooks only while it may be heard.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Hook {
    /// While the provider is the current one: session, turnStart, processStarted, context.
    Session,
    TurnStart,
    ProcessStarted,
    Context,
    /// While it is current and its turn is running: entry, activity, touched, approval. An approval
    /// that does not pass is answered `{ allow: false, message: EXECUTION_EXPIRED }`.
    Entry,
    Activity,
    Touched,
    Approval,
}

/// A pending resolution, given to [`ScopedHost::resolve`] and handed back to [`ScopedRunner::resolved`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Token(u64);

/// Everything the runner asks of the world, in the order TypeScript asks it.
pub trait ScopedHost {
    /// The working folder for the next turn (options.resolve).
    fn resolve(&mut self, token: Token) -> Resolve;
    /// Starts a provider in `cwd` (options.create); its callbacks carry `generation`.
    fn create(&mut self, generation: u64, cwd: &str) -> Result<(), Failure>;
    /// Gives the provider its turn (child.send).
    fn send(&mut self, generation: u64, input: &Input) -> Result<(), Failure>;
    /// Disposes of the provider (child.dispose, else child.close).
    fn dispose(&mut self, generation: u64) -> Disposal;
    /// Expires external credentials, before teardown waits (options.retired).
    fn retired(&mut self);
    /// Work that will not run (options.cancelled).
    fn cancelled(&mut self, task: Option<&Value>, error: &str);
    fn turn_start(&mut self, task: Option<&Value>);
    fn turn_end(&mut self, result: Map<String, Value>);
    fn ready(&mut self);
    /// An error entry for the transcript; the host gives it its id.
    fn error_entry(&mut self, text: &str);
    fn closed(&mut self, error: Option<&str>);
    /// A handle from interrupt, retire_if_idle or dispose settled: retire_if_idle's answer, or
    /// nothing, or the error it rejected with.
    fn settled(&mut self, handle: u64, outcome: Result<Option<bool>, Failure>);
}

#[derive(Debug, Clone, PartialEq)]
enum Val {
    Undefined,
    Bool(bool),
    Cwd(String),
}

type Outcome = Result<Val, Failure>;

enum Slot {
    Pending(Vec<Reaction>),
    Settled(Outcome),
}

/// What runs when a promise settles: each is one `.then`, `.catch` or `await` in scoped.ts.
enum Reaction {
    /// The caller's interest in a public handle.
    Notify(u64),
    /// pump(): `execution.then(ctx => start, error => fail)`.
    Resolved { exec: u64, input: u64 },
    /// cancelCurrent(): `this.resolution?.catch(() => undefined)`.
    CatchUndefined { out: u64 },
    /// One element of cancelCurrent's Promise.all.
    AllElement { all: u64 },
    /// `Promise.all(...).then(() => undefined)`.
    ThenUndefined { out: u64 },
    /// start(): the switch's `closing.then(...)`.
    Switched { closing: u64, input: u64 },
    /// retireChild(): `closing.then(...)`.
    RetireClosed { closing: u64, out: u64 },
    /// cancelCurrent(): after `await closing`.
    CancelResumed { closing: u64, input: Option<u64>, ended: bool, reason: &'static str, out: u64 },
    /// interrupt(): after `await this.cancelCurrent(...)`.
    InterruptResumed { out: u64 },
    /// retireIfIdle() and dispose(): `await ...; return value`.
    Resumed { out: u64, value: Val },
    /// close() and ready(): `.catch(error => entry(...))`.
    ReportError,
}

struct Queued {
    id: u64,
    input: Input,
}

/// The runner. See the module notes.
#[derive(Default)]
pub struct ScopedRunner {
    queue: VecDeque<Queued>,
    /// The live provider's generation.
    child: Option<u64>,
    key: String,
    generation: u64,
    retire_before_next_turn: bool,
    retire_after_turn: bool,
    current: Option<Queued>,
    ended: bool,
    preparing: bool,
    closed: bool,
    draining: Option<u64>,
    resolution: Option<u64>,
    next: u64,
    slots: BTreeMap<u64, Slot>,
    /// Promise.all results still waiting: how many elements are left.
    alls: BTreeMap<u64, usize>,
    /// Disposals the host finishes later, by generation.
    disposals: BTreeMap<u64, u64>,
    jobs: VecDeque<(Reaction, Outcome)>,
}

fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|x| x != 0.0 && !x.is_nan()),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

fn failed(error: &str) -> Map<String, Value> {
    let mut out = Map::new();
    js::set(&mut out, "ok", Value::Bool(false));
    js::set(&mut out, "summary", Value::from(""));
    js::set(&mut out, "error", Value::from(error));
    out
}

fn stopped(reason: &str) -> Map<String, Value> {
    let mut out = Map::new();
    js::set(&mut out, "ok", Value::Bool(false));
    js::set(&mut out, "stopped", Value::Bool(true));
    js::set(&mut out, "summary", Value::from(""));
    js::set(&mut out, "error", Value::from(reason));
    out
}

impl ScopedRunner {
    pub fn new() -> Self {
        Self::default()
    }

    /// Takes sends until it is closed.
    pub fn accepting(&self) -> bool {
        !self.closed
    }

    pub fn busy(&self) -> bool {
        self.current.is_some() || self.preparing || self.draining.is_some() || !self.queue.is_empty()
    }

    /// Identity of the input a lead may interrupt. A queued prompt or an
    /// outgoing provider that is still draining must never stand in for it.
    pub fn redirectable_input(&self) -> Option<u64> {
        if self.closed || self.ended || self.draining.is_some() || self.current_task().is_some_and(|t| t["source"] == "user") {
            return None;
        }
        self.current_id()
    }

    /// User messages waiting behind the current turn.
    pub fn queued_user_tasks(&self) -> usize {
        self.queue.iter().filter(|q| q.input.task.as_ref().and_then(|t| t.get("source")).and_then(Value::as_str) == Some("user")).count()
    }

    /// The live provider, to forward setModel, setEffort, setServiceTier and commands to.
    pub fn child(&self) -> Option<u64> {
        self.child
    }

    /// The provider a side question may go to: only beside a turn really running in it.
    pub fn side(&self) -> Option<u64> {
        if self.closed || self.current.is_none() || self.preparing || self.draining.is_some() || self.ended {
            return None;
        }
        self.child
    }

    /// setAutonomy: "full" needs a new provider process, so the provider retires before the next
    /// turn and nothing is forwarded; anything else goes to the live provider, if there is one.
    pub fn set_autonomy(&mut self, value: &str) -> Option<u64> {
        if value == "full" {
            self.retire_before_next_turn = true;
            return None;
        }
        self.child
    }

    /// Whether a provider's callback reaches the hooks.
    pub fn passes(&self, generation: u64, hook: Hook) -> bool {
        let live = self.live(generation);
        match hook {
            Hook::Session | Hook::TurnStart | Hook::ProcessStarted | Hook::Context => live,
            Hook::Entry | Hook::Activity | Hook::Touched | Hook::Approval => live && self.current.is_some() && !self.ended,
        }
    }

    pub fn send(&mut self, host: &mut dyn ScopedHost, input: Input) -> Result<(), Failure> {
        if self.closed {
            return Err(Failure::new(QUEUE_CLOSED));
        }
        let id = self.id();
        self.queue.push_back(Queued { id, input });
        self.pump(host);
        self.drain(host);
        Ok(())
    }

    /// Ends the running turn; `keep_queue` (a lead's or the SuperAgent's stop, ACH-149) lets queued
    /// work run. `handle` settles once it is over.
    pub fn interrupt(&mut self, host: &mut dyn ScopedHost, keep_queue: bool, handle: u64) {
        let p = self.interrupt_inner(host, keep_queue);
        self.notify(host, p, handle);
    }

    /// Releases only an idle provider, not the queue: sends arriving during teardown wait.
    /// `handle` settles with whether it did.
    pub fn retire_if_idle(&mut self, host: &mut dyn ScopedHost, handle: u64) {
        let p = if self.closed || self.busy() || self.child.is_none() {
            self.slot(Slot::Settled(Ok(Val::Bool(false))))
        } else {
            let retiring = self.retire_child(host);
            let out = self.pending();
            self.react(retiring, Reaction::Resumed { out, value: Val::Bool(true) });
            out
        };
        self.notify(host, p, handle);
    }

    pub fn dispose(&mut self, host: &mut dyn ScopedHost, handle: u64) {
        let p = self.dispose_inner(host);
        self.notify(host, p, handle);
    }

    /// dispose(), with a failure to close told as an error entry.
    pub fn close(&mut self, host: &mut dyn ScopedHost) {
        let p = self.dispose_inner(host);
        self.react(p, Reaction::ReportError);
        self.drain(host);
    }

    /// The working folder for `token` resolved, or failed.
    pub fn resolved(&mut self, host: &mut dyn ScopedHost, token: Token, result: Result<String, Failure>) {
        self.settle(token.0, result.map(Val::Cwd));
        self.drain(host);
    }

    /// A disposal that was [`Disposal::Later`] ended.
    pub fn disposed(&mut self, host: &mut dyn ScopedHost, generation: u64, result: Result<(), Failure>) {
        if let Some(p) = self.disposals.remove(&generation) {
            self.settle(p, result.map(|()| Val::Undefined));
        }
        self.drain(host);
    }

    /// The provider's turnEnd. A failed request retires the provider at ready, so a heavyweight
    /// provider is not left warm for minutes.
    pub fn turn_end(&mut self, host: &mut dyn ScopedHost, generation: u64, result: Map<String, Value>) {
        if !self.live(generation) || self.current.is_none() || self.ended {
            return;
        }
        self.retire_after_turn = !truthy(result.get("ok")) && !truthy(result.get("stopped"));
        self.finish(host, result);
        self.drain(host);
    }

    /// The provider's ready: the next turn may go.
    pub fn ready(&mut self, host: &mut dyn ScopedHost, generation: u64) {
        if !self.live(generation) {
            return;
        }
        self.current = None;
        self.preparing = false;
        if self.retire_after_turn {
            self.retire_after_turn = false;
            let p = self.retire_child(host);
            self.react(p, Reaction::ReportError);
        } else {
            self.pump(host);
        }
        self.drain(host);
    }

    /// The provider closed on its own: what waits is cancelled, the turn ends, the queue closes.
    pub fn child_closed(&mut self, host: &mut dyn ScopedHost, generation: u64, error: Option<&str>) {
        if !self.live(generation) {
            return;
        }
        self.child = None;
        self.key.clear();
        self.generation += 1;
        host.retired();
        let reason = error.unwrap_or(SESSION_CLOSED).to_string();
        self.cancel_queue(host, &format!("The session closed: {reason}"));
        if self.current.is_some() && !self.ended {
            self.finish(host, failed(&reason));
        }
        self.current = None;
        self.preparing = false;
        self.closed = true;
        host.closed(error);
        self.drain(host);
    }

    // ---- scoped.ts, method by method ------------------------------------------------------------

    fn live(&self, generation: u64) -> bool {
        generation == self.generation && !self.closed
    }

    fn current_id(&self) -> Option<u64> {
        self.current.as_ref().map(|q| q.id)
    }

    fn current_task(&self) -> Option<&Value> {
        self.current.as_ref().and_then(|q| q.input.task.as_ref())
    }

    fn cancel_queue(&mut self, host: &mut dyn ScopedHost, error: &str) {
        for queued in std::mem::take(&mut self.queue) {
            host.cancelled(queued.input.task.as_ref(), error);
        }
    }

    fn pump(&mut self, host: &mut dyn ScopedHost) {
        if self.closed || self.current.is_some() || self.preparing || self.draining.is_some() {
            return;
        }
        let Some(queued) = self.queue.pop_front() else {
            host.ready();
            return;
        };
        let input = queued.id;
        self.current = Some(queued);
        self.ended = false;
        self.preparing = true;
        let token = self.id();
        match host.resolve(Token(token)) {
            Resolve::Ready(cwd) => self.start(host, input, cwd),
            Resolve::Failed(failure) => self.fail(host, input, failure),
            Resolve::Later => {
                self.slots.insert(token, Slot::Pending(Vec::new()));
                self.resolution = Some(token);
                self.react(token, Reaction::Resolved { exec: token, input });
            }
        }
    }

    fn start(&mut self, host: &mut dyn ScopedHost, input: u64, cwd: String) {
        if self.current_id() != Some(input) || self.closed {
            return;
        }
        if self.child.is_some() && (self.key != cwd || self.retire_before_next_turn) {
            self.retire_before_next_turn = false;
            let closing = self.detach(host);
            self.draining = Some(closing);
            self.react(closing, Reaction::Switched { closing, input });
            return;
        }
        let generation = match self.child {
            Some(generation) => generation,
            None => {
                self.retire_before_next_turn = false;
                self.generation += 1;
                let generation = self.generation;
                if let Err(failure) = host.create(generation, &cwd) {
                    return self.fail(host, input, failure);
                }
                self.child = Some(generation);
                self.key = cwd;
                generation
            }
        };
        self.preparing = false;
        let sent = match &self.current {
            Some(queued) => host.send(generation, &queued.input),
            None => Ok(()),
        };
        if let Err(failure) = sent {
            self.fail(host, input, failure);
        }
    }

    fn finish(&mut self, host: &mut dyn ScopedHost, mut result: Map<String, Value>) {
        if self.current.is_none() || self.ended {
            return;
        }
        self.ended = true;
        js::set(&mut result, "pending", Value::from(self.queued_user_tasks()));
        host.turn_end(result);
    }

    fn fail(&mut self, host: &mut dyn ScopedHost, input: u64, failure: Failure) {
        if self.current_id() != Some(input) {
            return;
        }
        self.preparing = false;
        host.turn_start(self.current_task());
        self.finish(host, failed(&failure.message));
        self.current = None;
        self.pump(host);
    }

    fn retire_child(&mut self, host: &mut dyn ScopedHost) -> u64 {
        self.retire_before_next_turn = false;
        let closing = self.detach(host);
        self.draining = Some(closing);
        let out = self.pending();
        self.react(closing, Reaction::RetireClosed { closing, out });
        out
    }

    fn detach(&mut self, host: &mut dyn ScopedHost) -> u64 {
        let child = self.child.take();
        self.key.clear();
        self.generation += 1;
        host.retired();
        let p = self.id();
        let slot = match child.map(|generation| (generation, host.dispose(generation))) {
            None | Some((_, Disposal::Done)) => Slot::Settled(Ok(Val::Undefined)),
            Some((_, Disposal::Failed(failure))) => Slot::Settled(Err(failure)),
            Some((generation, Disposal::Later)) => {
                self.disposals.insert(generation, p);
                Slot::Pending(Vec::new())
            }
        };
        self.slots.insert(p, slot);
        p
    }

    fn cancel_current(&mut self, host: &mut dyn ScopedHost, reason: &'static str) -> u64 {
        let input = self.current_id();
        let ended = self.ended;
        if input.is_some() && self.preparing && !ended {
            let task = self.current_task().cloned();
            host.turn_start(task.as_ref());
        }
        let previous = self.draining;
        let detached = self.detach(host);
        let caught = self.resolution.map(|r| {
            let out = self.pending();
            self.react(r, Reaction::CatchUndefined { out });
            out
        });
        let all = self.pending();
        self.alls.insert(all, 3);
        for element in [previous, Some(detached), caught] {
            match element {
                Some(p) => self.react(p, Reaction::AllElement { all }),
                // Promise.resolve(null or undefined) is already fulfilled.
                None => self.jobs.push_back((Reaction::AllElement { all }, Ok(Val::Undefined))),
            }
        }
        let closing = self.pending();
        self.react(all, Reaction::ThenUndefined { out: closing });
        self.draining = Some(closing);
        self.preparing = false;
        let out = self.pending();
        self.react(closing, Reaction::CancelResumed { closing, input, ended, reason, out });
        out
    }

    fn interrupt_inner(&mut self, host: &mut dyn ScopedHost, keep_queue: bool) -> u64 {
        if !keep_queue {
            self.cancel_queue(host, STOPPED_BY_USER);
        }
        let cancelling = self.cancel_current(host, if keep_queue { STOPPED_FOR_INSTRUCTION } else { STOPPED_BY_USER });
        let out = self.pending();
        self.react(cancelling, Reaction::InterruptResumed { out });
        out
    }

    fn dispose_inner(&mut self, host: &mut dyn ScopedHost) -> u64 {
        self.closed = true;
        let interrupting = self.interrupt_inner(host, false);
        let out = self.pending();
        self.react(interrupting, Reaction::Resumed { out, value: Val::Undefined });
        out
    }

    /// One job: the body of the callback TypeScript would run.
    fn run(&mut self, host: &mut dyn ScopedHost, reaction: Reaction, outcome: Outcome) {
        match reaction {
            Reaction::Notify(handle) => host.settled(handle, outcome.map(|v| match v {
                Val::Bool(b) => Some(b),
                _ => None,
            })),
            Reaction::Resolved { exec, input } => {
                if self.resolution == Some(exec) {
                    self.resolution = None;
                }
                if self.draining.is_none() {
                    match outcome {
                        Ok(Val::Cwd(cwd)) => self.start(host, input, cwd),
                        Ok(_) => self.start(host, input, String::new()),
                        Err(failure) => self.fail(host, input, failure),
                    }
                }
            }
            Reaction::CatchUndefined { out } => self.settle(out, Ok(Val::Undefined)),
            Reaction::AllElement { all } => match outcome {
                Ok(_) => {
                    if let Some(left) = self.alls.get_mut(&all) {
                        *left -= 1;
                        if *left == 0 {
                            self.alls.remove(&all);
                            self.settle(all, Ok(Val::Undefined));
                        }
                    }
                }
                Err(failure) => {
                    self.alls.remove(&all);
                    self.settle(all, Err(failure));
                }
            },
            Reaction::ThenUndefined { out } => self.settle(out, outcome.map(|_| Val::Undefined)),
            Reaction::Switched { closing, input } => match outcome {
                Ok(_) => {
                    let owns = self.draining == Some(closing);
                    if owns {
                        self.draining = None;
                    }
                    // Resolve again after teardown: the filesystem may have changed.
                    if owns && self.current_id() == Some(input) && !self.closed {
                        if let Some(queued) = self.current.take() {
                            self.preparing = false;
                            self.queue.push_front(queued);
                            self.pump(host);
                        }
                    }
                }
                Err(failure) => {
                    self.closed = true;
                    self.cancel_queue(host, CLOSE_FAILED);
                    self.fail(host, input, failure);
                }
            },
            Reaction::RetireClosed { closing, out } => match outcome {
                Ok(_) => {
                    // A stop or dispose that took the gate meanwhile owns it now.
                    if self.draining == Some(closing) {
                        self.draining = None;
                        self.pump(host);
                    }
                    self.settle(out, Ok(Val::Undefined));
                }
                Err(failure) => {
                    // The failed disposal stays the gate: never overlap a replacement with a
                    // provider whose exit could not be confirmed.
                    self.closed = true;
                    self.cancel_queue(host, CLOSE_FAILED);
                    self.settle(out, Err(failure));
                }
            },
            Reaction::CancelResumed { closing, input, ended, reason, out } => match outcome {
                Ok(_) => {
                    if input.is_some() && !ended && self.current_id() == input && !self.closed {
                        self.finish(host, stopped(reason));
                    }
                    if self.draining == Some(closing) {
                        self.draining = None;
                    }
                    if self.current_id() == input {
                        self.current = None;
                    }
                    self.settle(out, Ok(Val::Undefined));
                }
                Err(failure) => {
                    // A failed stop is not a confirmed exit: the rejected gate stays for every later
                    // dispose, and the queue refuses work even with the provider detached.
                    self.closed = true;
                    self.cancel_queue(host, CLOSE_FAILED);
                    if input.is_some() && !ended && self.current_id() == input {
                        self.finish(host, failed(&failure.message));
                    }
                    if self.current_id() == input {
                        self.current = None;
                    }
                    self.settle(out, Err(failure));
                }
            },
            Reaction::InterruptResumed { out } => match outcome {
                Ok(_) => {
                    self.pump(host);
                    self.settle(out, Ok(Val::Undefined));
                }
                Err(failure) => self.settle(out, Err(failure)),
            },
            Reaction::Resumed { out, value } => self.settle(out, outcome.map(|_| value)),
            Reaction::ReportError => {
                if let Err(failure) = outcome {
                    host.error_entry(&format!("The previous provider could not be closed: {}", failure.shown));
                }
            }
        }
    }

    // ---- the promises ---------------------------------------------------------------------------

    fn id(&mut self) -> u64 {
        self.next += 1;
        self.next
    }

    fn slot(&mut self, slot: Slot) -> u64 {
        let p = self.id();
        self.slots.insert(p, slot);
        p
    }

    fn pending(&mut self) -> u64 {
        self.slot(Slot::Pending(Vec::new()))
    }

    /// `.then` on `p`: queued at once if it has settled.
    fn react(&mut self, p: u64, reaction: Reaction) {
        match self.slots.get_mut(&p) {
            Some(Slot::Pending(reactions)) => reactions.push(reaction),
            Some(Slot::Settled(outcome)) => {
                let outcome = outcome.clone();
                self.jobs.push_back((reaction, outcome));
            }
            // Only the draining and resolution gates are reacted to after their call, and drain() keeps
            // both. Dropping the reaction would leave a handle that never settles, so say so loudly.
            None => panic!("ScopedRunner: a reaction on promise {p}, which was already forgotten"),
        }
    }

    /// Settles `p` once; its reactions are queued in the order they were added.
    fn settle(&mut self, p: u64, outcome: Outcome) {
        // A promise settles once; Promise.all's result may be settled again by a later element.
        let Some(slot @ Slot::Pending(_)) = self.slots.get_mut(&p) else { return };
        let Slot::Pending(reactions) = std::mem::replace(slot, Slot::Settled(outcome.clone())) else { return };
        for reaction in reactions {
            self.jobs.push_back((reaction, outcome.clone()));
        }
    }

    fn notify(&mut self, host: &mut dyn ScopedHost, p: u64, handle: u64) {
        self.react(p, Reaction::Notify(handle));
        self.drain(host);
    }

    /// Runs every queued job, then forgets settled promises nothing can reach.
    fn drain(&mut self, host: &mut dyn ScopedHost) {
        while let Some((reaction, outcome)) = self.jobs.pop_front() {
            self.run(host, reaction, outcome);
        }
        let keep = [self.draining, self.resolution];
        self.slots.retain(|p, slot| matches!(slot, Slot::Pending(_)) || keep.contains(&Some(*p)));
    }
}
