//! R5c (ACH-304): the engine usage reads, `GET /api/usage/:engine/read` for claude, codex and
//! antigravity. Stateless: each request is one read (usage_read.rs), answered as
//! `{"windows": [...]}` or `{"error": "...", "unavailable": bool}`. TypeScript keeps the tracker (the
//! cache, the limits turns note, one read in flight per engine) and asks this route instead of reading
//! itself while rust.json gives "usage" to Rust; when nothing here answers, it reads in-process.
//! Under core=rust the tracker is the core's (core/usage_tracker.rs, ACH-396), on the same reads.
//!
//! The route is TypeScript's own way in: the front door proves the local Host and the user key first
//! (family.rs `Context::authorized`). Any other engine or method is not this family's and goes to
//! TypeScript unchanged. An engine whose executable Rust cannot find is handed back too (`Err(req)`):
//! TypeScript found it at start-up, perhaps on another PATH, so it reads that one itself.

use crate::family::{AxumFamily, Context, Family, Reply};
use crate::usage_read::{binary_of, find_binary, read, ReadOptions};
use axum::{
    extract::{Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use hyper::{body::Incoming, Method, Request};
use serde_json::json;
use std::sync::Arc;

/// The engines with a reader (server/usage.ts UsageTracker's fetchers).
const ENGINES: [&str; 3] = ["claude", "codex", "antigravity"];

/// The usage routes as an axum router, with the hand-back for an engine Rust cannot find.
pub struct Usage {
    routes: AxumFamily,
}

/// The family, reading where this run says: an accepted contract run's stand-ins, or the real tools.
pub fn family() -> Usage {
    Usage { routes: AxumFamily { name: "usage", owns, router: router(ReadOptions::this_run()) } }
}

impl Family for Usage {
    fn name(&self) -> &'static str {
        self.routes.name()
    }
    fn owns(&self, req: &Request<Incoming>) -> bool {
        self.routes.owns(req)
    }
    fn handle<'a>(&'a self, req: Request<Incoming>, ctx: &'a Context) -> Reply<'a> {
        // Under core=rust nothing is behind the family to find the engine on another PATH: the read
        // answers itself, as the core's own tracker reads it (ACH-596).
        if ctx.core().is_none() && hand_back(engine_of(req.uri().path()).unwrap_or_default(), find_binary) {
            return Box::pin(async move { Err(req) });
        }
        self.routes.handle(req, ctx)
    }
}

/// Whether the engine's read needs an executable that `find` does not find here.
pub(crate) fn hand_back(engine: &str, find: impl Fn(&str) -> Option<std::path::PathBuf>) -> bool {
    binary_of(engine).is_some_and(|name| find(name).is_none())
}

pub(crate) fn engine_of(path: &str) -> Option<&str> {
    let engine = path.strip_prefix("/api/usage/")?.strip_suffix("/read")?;
    ENGINES.contains(&engine).then_some(engine)
}

fn owns(req: &Request<Incoming>) -> bool {
    req.method() == Method::GET && engine_of(req.uri().path()).is_some()
}

pub(crate) fn router(options: ReadOptions) -> Router {
    Router::new().route("/api/usage/{engine}/read", get(answer)).with_state(Arc::new(options))
}

async fn answer(State(options): State<Arc<ReadOptions>>, Path(engine): Path<String>) -> Response {
    match read(&engine, &options).await {
        Some(Ok(windows)) => Json(json!({ "windows": windows })).into_response(),
        Some(Err(error)) => Json(json!({ "error": error.message, "unavailable": error.unavailable })).into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

#[cfg(test)]
#[path = "usage_tests.rs"]
mod tests;
