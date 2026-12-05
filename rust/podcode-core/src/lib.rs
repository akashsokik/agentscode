//! Reusable request-handler modules for PodCode's Rust front door (ACH-262).
//! The R1 sidecar router will mount these handlers after its API contract is agreed.
pub mod auth;
pub mod files;
pub mod git;
pub mod statics;
pub mod desktop_channel;
