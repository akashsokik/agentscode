//! Reusable request-handler modules for PodCode's Rust front door (ACH-262).
//! The R1 sidecar router will mount these handlers after its API contract is agreed.
pub mod desktop_channel;
pub mod auth;
pub mod dreams;
pub mod files;
pub mod file_cache;
pub mod git;
pub mod statics;
pub mod statics_core;
pub mod remote_view;
// ACH-275: R11f library modules only. ACH-276 owns live core registration.
pub mod core_routes;
pub mod remote_store;
pub mod remote_routes;
// R12d (ACH-373): the remote listener's edge, library-first behind the "remote" family.
pub mod remote_edge;
pub mod remote_forward;
// R12d (ACH-373): Settings > Remote access and its Local Network check, for the "remote" family.
pub mod remote_control;
pub mod remote_local_network;
// R11b (ACH-271): the SuperAgent's store, library-first behind core=ts until R11 (ACH-276).
pub mod superstore;
// ACH-356: one rule for text others wrote, for the superwatch (main) and dreams (ACH-274).
pub mod untrusted;
// R6 (ACH-265) reads, and the single writer of the notes and decisions under core=rust (ACH-309).
pub mod refs;
// JSON as JavaScript reads and writes it, for files TypeScript and Rust both write (ACH-272).
pub mod js;
/// localeCompare, as Node sorts (ACH-402).
pub mod collate;
// R11c (ACH-272): the manager's turn loop, library-first behind core=ts until R11 (ACH-276).
pub mod turns;
pub mod tool_names;
/// server/agents/describe.ts's port, the same source the engine host compiles (engine-host/src/
/// describe.rs): compiled into both crates, so it may use only serde_json (ACH-392).
#[path = "../../engine-host/src/describe.rs"]
pub mod describe;
pub mod localtime;
// R11c2 (ACH-335): a user message prepared for its turn (mentions, skills, images).
pub mod prompts;
// R12e (ACH-374): the paired machines' client side and the LAN relays, library-first until the "remote" family.
pub mod machines;
// ACH-345: what a new or changed agent must be (looks, projects, engines, effort, roles).
pub mod agent_rules;
// ACH-364: where each note and decision id is cited (refMentions.ts counts and citations).
pub mod ref_mentions;
// R12f (ACH-375): the browser streams' state machine, for R13 to wire in.
pub mod browser_streams;
