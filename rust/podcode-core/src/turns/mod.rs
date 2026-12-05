//! R11c (ACH-272): the manager's turn loop in Rust, library-first behind core=ts. Nothing routes here
//! until R11 turns the core over (ACH-276).
//!
//! - queues.rs: queued-prompts.json, each agent's prompts waiting behind its turn (ACH-106, ACH-232).
//!
//! Proof, as for the SuperStore: TypeScript's own modules run on each case in testdata/turns, and the
//! Rust tests replay them byte for byte.

pub mod queues;
