//! The laptop side of remote access (R12e, ACH-374): the machines this PodCode is paired with, one
//! connection to each, their objects merged into this machine's state, and every request for one
//! of their objects passed on to the right machine. A port of server/machines.ts, server/lanClient.ts
//! and server/machineSecrets.ts (the sealer itself is desktop_channel's ChannelSealer).
//!
//! - route.rs: where a connection opens (lanClient.ts): the machine's address, or the desktop app's relay;
//! - core.rs: Machines and its connections: hello, the feed's events, the merged views, mail, pairing;
//! - forward.rs: the page's requests for a machine's objects, and the machine routes;
//! - protocol.rs: the remote API's shared names and the URL helpers.
//!
//! Library only for now: the "remote" family registers it once R12d (ACH-373) lands. The TypeScript
//! oracle is testdata/machines/oracle.mjs; its cases.json is replayed here byte for byte.

pub mod core;
pub mod forward;
pub mod protocol;
pub mod route;

#[cfg(test)]
mod replay_tests;
