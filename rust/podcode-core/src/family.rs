//! Route families (docs/rust-migration/PLAN.md sections 4.1 and 4.6): each later slice (R3 files,
//! R4 transcripts, ...) moves a family of routes into Rust as one `Family`. The front door asks the
//! families rust.json gives to Rust, in order, whether a request is theirs; the first that owns it
//! answers, and anything no Rust family owns goes to the TypeScript server unchanged.
//!
//! A family lives in its own module (src/families/<name>.rs) and is listed in `all()`. It never
//! touches the proxy or main.rs.

use crate::proxy::Body;
use hyper::{body::Incoming, Request, Response};
use std::{future::Future, path::PathBuf, pin::Pin, sync::Arc};

/// What a family handler is given besides the request.
#[allow(dead_code)] // read by the families that land later (R3 on)
pub struct Context {
    /// The data dir (its rust.json, the files the family owns while switched to Rust).
    pub data_dir: PathBuf,
    /// The TypeScript server's port, for a family that must still ask it something.
    pub upstream: u16,
}

pub type Reply<'a> = Pin<Box<dyn Future<Output = Response<Body>> + Send + 'a>>;

pub trait Family: Send + Sync {
    /// Its name in rust.json's "families" (say "files"); it answers only while that says "rust".
    fn name(&self) -> &'static str;
    /// Whether the request is this family's, from its method and path (cheap: called per request).
    fn owns(&self, req: &Request<Incoming>) -> bool;
    /// Answers a request it owns. Its guards (localOnly, userOnly) are its own to apply (R3, auth.rs).
    fn handle<'a>(&'a self, req: Request<Incoming>, ctx: &'a Context) -> Reply<'a>;
}

/// Every family this build has; R1 has none. A slice adds its own here.
pub fn all() -> Vec<Arc<dyn Family>> {
    Vec::new()
}

/// The families rust.json switches to Rust, in `all()` order.
pub fn enabled(switches: &crate::switches::Switches) -> Vec<Arc<dyn Family>> {
    let on = switches.rust_families();
    all().into_iter().filter(|f| on.iter().any(|name| name == f.name())).collect()
}
