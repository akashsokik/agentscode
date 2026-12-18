//! The core runtime (ACH-339, R11-1): under `"core": "rust"` podcode-core is the core, not only
//! the front door. It holds the core files' single writer, the event hub and the core router; the
//! ACH-276 wiring slices plug the R11 libraries in as services. docs/rust-migration/R11.md says what
//! TypeScript still runs under core=rust and how each part reaches the core state.
//!
//! - runtime.rs: boots the Store, registers and starts the services, answers the core's lanes.
//! - router.rs: which process answers each request, and the core routes (503 until ported).
//! - hub.rs: the /ws event hub.
//! - dreams.rs: memory, the profile, dreams, walkthroughs and attachments (ACH-347).
//!
//! Under `"core": "ts"` (the default) none of this runs, and the front door is as before.
//! Declared in main.rs as `core_runtime` (a module named `core` would shadow the language's).
#![allow(dead_code)] // the wiring slices use what is not yet used here

pub mod dreams;
pub mod entries;
pub mod hub;
pub mod issues;
pub mod router;
pub mod runtime;
mod peer_writes;
pub mod comms;
pub mod comms_tools;
pub mod paired_mail;
pub mod issue_tools;
pub mod eyes_tools;
// ACH-535: the GitHub looking tools (gh_prs, gh_pr, gh_runs, gh_run, gh_issues) and app_screenshot.
pub mod gh_tools;
pub mod app_screenshot;
pub mod issue_merge;
// R9b-6 (ACH-426): the review_sandbox tool over /api/comms, on review_sandbox.rs's executor.
pub mod sandbox_tool;
// R11-7e (ACH-430): take_action restart's slot: arming, and the entry that follows it.
pub mod restart_arming;
// R11g (ACH-309): the notes and decisions writer.
pub mod refs;
pub mod refs_tools;
// R11-6 (ACH-345): the remaining core routes, the snapshot and the greeting; model discovery.
pub mod models;
pub mod routes;
pub mod lifecycle;
// R11-7d (ACH-411): the SuperAgent's commands, and what its Autonomy and hand-offs allow.
pub mod super_gate;
pub mod super_commands;
// ACH-429: ref_get and ref_search on the core's /api/comms.
pub mod ref_reads;
// R13b (ACH-445): /browser-bridge, main's tabs and the agents' browser tools.
pub mod browser_bridge;
pub mod browser_live;
pub mod super_undo;
pub mod user_routes;
// R11-5b (ACH-344): wake-ups live: the minute tick, check-backs, watches, the contract clock.
pub mod wakeups;
// ACH-361: a dream's model run on the agent's own engine.
pub mod dream_model;
pub mod dream_tools;
// The issues' updates feed (ACH-425): issueUpdates, ledUpdates, heldNotes and the SuperAgent's feed notes.
pub mod issue_feed;
// R11-15 (ACH-377): citations of notes and decisions, and the issue links routes.
pub mod ref_mentions;
pub mod issue_links;
pub mod merge_closes;
pub mod work_writer;
pub mod work_view;
pub mod turns;
pub mod turns_engine;
// ACH-396: the engine usage tracker and its routes.
pub mod usage_tracker;
mod engine_usage;
// ACH-452 (R13 gate g1): the socket tickets and the /ws handshake.
pub mod socket_auth;

pub use runtime::{services, Runtime};

/// What rust-core.lock's `owns` lists: the file families rust.json gives to Rust, and `"core"`
/// when this process is the core (`"core": "rust"`), which tells TypeScript not to write
/// state.json, super.json or issues.json (PLAN.md §4.5 rule 1).
pub fn lock_owns(switches: &crate::switches::Switches) -> Vec<String> {
    if switches.core != "rust" { return switches.rust_families(); }
    // Under core=rust every family is Rust's (family::enabled), in name order, and the core.
    let mut owns: Vec<String> = crate::family::all().iter().map(|f| f.name().to_string()).collect();
    owns.sort();
    owns.dedup();
    owns.push("core".into());
    owns
}

pub mod local_update;

#[cfg(test)] #[path = "../r14_ach555/leads.rs"] mod r14_ach555_leads; // ACH-555

// ACH-555: native restart entry wiring; the slot is a test stand-in.
#[cfg(test)]
#[path = "../r14_ach555/restart_wiring.rs"]
mod r14_ach555_restart_wiring;

#[cfg(test)]
#[path = "../r14_ach555/autonomy.rs"]
mod r14_ach555_autonomy;

// ACH-596: no route hand-back ends in a 503 now that no TypeScript server stands behind the core.
#[cfg(test)]
#[path = "no_handback_tests.rs"]
mod no_handback_tests;
