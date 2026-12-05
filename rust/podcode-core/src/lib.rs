//! Reusable request-handler modules for PodCode's Rust front door (ACH-262).
//! The R1 sidecar router will mount these handlers after its API contract is agreed.
pub mod auth;
pub mod files;
pub mod git;
pub mod statics;
// R11b (ACH-271): the SuperAgent's store, library-first behind core=ts until R11 (ACH-276).
pub mod superstore;
