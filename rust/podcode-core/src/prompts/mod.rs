//! R11c2 (ACH-335): preparing a user's message for its turn, library-first behind core=ts.
//!
//! - mentions.rs: shared/mentions.ts, agents, projects, files and issue keys a message mentions,
//!   and the note that tells the agent who and what they are. The channels use it too.
//! - skills.rs: the /name skills a message invokes and the IDE's own commands.
//! - send.rs: manager.ts deliverSend up to startUserTask, which the turn loop (ACH-272) runs.
//!
//! Proof: tests/promptPrepOracle.test.ts records what TypeScript gives, through the real
//! deliverSend and the pure functions, and `tests.rs` replays it byte for byte.

// R11-7a (ACH-391): runner.ts's instructions and context sections, and the seen-sections step.
pub mod instructions;
pub mod leads;
pub mod mentions;
pub mod send;
pub mod skills;

#[cfg(test)]
mod tests;
