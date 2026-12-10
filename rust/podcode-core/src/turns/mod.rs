//! R11c (ACH-272): the manager's turn loop in Rust, library-first behind core=ts. Nothing routes here
//! until R11 turns the core over (ACH-276).
//!
//! - queues.rs: queued-prompts.json, each agent's prompts waiting behind its turn (ACH-106, ACH-232).
//! - handoff.rs: the summary a switched engine's new session opens with (ACH-154).
//! - whereabouts.rs: which codebase an agent's tool calls touch.
//! - worktrees.rs: an agent's own git worktree, made and removed.
//! - scoped.rs: one agent's turn queue (ScopedRunner), as a state machine that does no IO.
//! - sends.rs: the send ids (ACH-228) and each agent's send line.
//! - glue.rs: the manager's glue around each runner: hooks, turn end, approvals, stop, new session,
//!   mid-turn mail and the idle close (ACH-357).
//!
//! Proof, as for the SuperStore: TypeScript's own modules run on each case in testdata/turns, and the
//! Rust tests replay them byte for byte.

pub mod claude_policy;
pub mod glue;
pub mod handoff;
pub mod queues;
pub mod scoped;
pub mod sends;
pub mod whereabouts;
pub mod worktrees;

/// An HttpError as TypeScript throws it: the status the route answers and its words.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TurnError {
    pub status: u16,
    pub message: String,
}

impl TurnError {
    pub fn new(status: u16, message: impl Into<String>) -> Self {
        TurnError { status, message: message.into() }
    }
}

impl std::fmt::Display for TurnError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} ({})", self.message, self.status)
    }
}

impl std::error::Error for TurnError {}

#[cfg(test)]
mod b_tests;
#[cfg(test)]
mod glue_tests;
#[cfg(test)]
mod scoped_tests;
#[cfg(test)]
mod sends_tests;
