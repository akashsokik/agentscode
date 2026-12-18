//! The Work family (ACH-264, R5a). Its switch is "work" in rust.json. It answers nothing itself: the
//! core's own GET /api/work (core/work_view.rs, ACH-457) builds the view from the core's Store and is
//! the only writer of the Work files, and its router answers before any family. The family's own
//! build, which asked a TypeScript server for its inputs over a bridge, went with that server
//! (ACH-581).

use crate::family::{Context, Family, Reply};
use hyper::{body::Incoming, Method, Request};

pub struct WorkFamily;

impl Family for WorkFamily {
    fn name(&self) -> &'static str {
        "work"
    }

    fn owns(&self, req: &Request<Incoming>) -> bool {
        req.method() == Method::GET && req.uri().path() == "/api/work"
    }

    fn handle<'a>(&'a self, req: Request<Incoming>, _ctx: &'a Context) -> Reply<'a> {
        Box::pin(async move { Err(req) })
    }
}
