//! The core state (R11a, ACH-270): the Store, Mailbox and Channels as a library behind host
//! callback traits, ported from server/store.ts and server/comms. Nothing here is wired to a route
//! yet: the core switches on together under `"core": "rust"` (ACH-276).
//!
//! - jsjson.rs: JSON written as JavaScript's `JSON.stringify` writes it (byte-identical files), and
//!   `undefined` for a key that keeps its place.
//! - js.rs: what the ported code relies on from JavaScript (trim, truthiness, UTF-16 lengths).
//! - store.rs: state.json and the channel post files, with the command API that replaces the
//!   TypeScript Store's public fields (PLAN.md §2.5, C1).
//! - texts.rs: the texts mail is delivered with, issue keys and stale-mail checks.
//! - mailbox.rs: agent-to-agent mail behind the `Delivery` host trait; its commands and the events
//!   each produces are listed at its top.
//! - channels.rs: channels behind the `ChannelHost` trait (the Mailbox's host as well), with the
//!   same table of commands and events.
//!
//! Each is checked against a golden table the TypeScript writes (tests/storeGolden.test.ts,
//! tests/mailTexts.test.ts, tests/mailboxGolden.test.ts, tests/channelsGolden.test.ts): the same
//! input, the same bytes out.
#![allow(dead_code)]

pub mod channels;
pub mod js;
pub mod jsjson;
pub mod mailbox;
pub mod store;
pub mod texts;
