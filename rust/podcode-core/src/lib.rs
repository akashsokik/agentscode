//! Reusable request-handler modules for PodCode's Rust front door (ACH-262).
//! The R1 sidecar router will mount these handlers after its API contract is agreed.
pub mod desktop_channel;
pub mod auth;
pub mod dreams;
pub mod files;
pub mod git;
pub mod statics;
pub mod remote_view;
// ACH-275: R11f library modules only. ACH-276 owns live core registration.
pub mod core_routes;
pub mod remote_store;
pub mod remote_routes;
// ACH-356: one rule for text others wrote, for the superwatch (main) and dreams (ACH-274).
pub mod untrusted;
