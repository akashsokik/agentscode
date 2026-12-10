//! The route families this build has (family.rs `all()`), one module each.

pub mod machines;
pub mod paired_mail;
pub mod process;
pub mod terminals;
pub mod storage;
pub mod transcripts;
pub mod refs;
pub mod remote;
// ACH-420: a paired device's requests under core=rust, served by the core.
pub mod remote_device;
pub mod usage;
pub mod work;
// R11-16 (ACH-378): the browser bridge's reads under core=rust.
pub mod browser;
