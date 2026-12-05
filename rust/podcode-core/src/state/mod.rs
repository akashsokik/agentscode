//! The core state (R11a, ACH-270): the Store, Mailbox and Channels as a library behind a host
//! callback trait, ported from server/store.ts and server/comms. Nothing here is wired to a route
//! yet: the core switches on together under `"core": "rust"` (ACH-276).
//!
//! - jsjson.rs: JSON written as JavaScript's `JSON.stringify` writes it (byte-identical files).
//! - store.rs: state.json and the channel post files, with the command API that replaces the
//!   TypeScript Store's public fields (PLAN.md §2.5, C1).
#![allow(dead_code)]

pub mod jsjson;
pub mod store;
