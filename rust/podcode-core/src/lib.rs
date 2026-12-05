//! Reusable request-handler modules for PodCode's Rust front door (ACH-262).
//! The R1 sidecar router will mount these handlers after its API contract is agreed.
pub mod auth;
pub mod files;
pub mod git;
pub mod statics;
// JSON as JavaScript reads and writes it, for files TypeScript and Rust both write (ACH-272).
pub mod js;
// R11c (ACH-272): the manager's turn loop, library-first behind core=ts until R11 (ACH-276).
pub mod turns;
