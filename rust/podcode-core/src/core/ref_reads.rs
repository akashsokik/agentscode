//! ACH-429: ref_get and ref_search on the core's /api/comms under core=rust, manager.ts commsTool's.
//! Until now they went to the refs family (R6, ACH-265), which hands TypeScript what it cannot answer;
//! under core=rust the core takes /api/comms, so they answered 503. The answers are the family's
//! reader's (refs.rs tool_view and tool_search, held to TypeScript there); the refusals are TS's.

use super::comms::{Comms, CommsService, CommsTool};
use super::runtime::{Runtime, Service};
use crate::state::js;
use crate::state::mailbox::MailError;
use serde_json::Value;
use std::sync::Arc;

fn fail<T>(status: u16, message: impl Into<String>) -> Result<T, MailError> {
    Err(MailError { status, message: message.into() })
}

/// A trimmed string argument of `min..=max` UTF-16 units (zod's trim().min().max()).
fn text(args: &Value, key: &str, min: usize, max: usize) -> Option<Option<String>> {
    match args.get(key) {
        None => Some(None),
        Some(Value::String(s)) => {
            let t = js::trim(s).to_string();
            (min..=max).contains(&js::len(&t)).then_some(Some(t))
        }
        Some(_) => None,
    }
}

/// manager.ts ref_get: the entry, or 404 for none (a malformed id is simply not there).
async fn ref_get(core: &Runtime, args: &Value) -> Result<Value, MailError> {
    let Some(Some(id)) = text(args, "id", 3, 20) else { return fail(400, "Give an id such as ACH-D7.") };
    let live: Vec<Value> = core.store.lock().await.projects().cloned().collect();
    let root = core.data_dir.join("projects");
    let key = id.clone();
    let found = tokio::task::spawn_blocking(move || {
        let reader = crate::families::refs::load_reader(&root, &live, Some(&key))?;
        reader.get(&key).map(|e| e.tool_view())
    })
    .await
    .ok()
    .flatten();
    found.map_or_else(|| fail(404, format!("There is no note or decision {}.", id.to_uppercase())), Ok)
}

/// manager.ts ref_search: what matches, in one project (its code, id or name, or ALL) or all of them.
async fn ref_search(core: &Runtime, comms: &Comms, args: &Value) -> Result<Value, MailError> {
    let (Some(Some(query)), Some(project)) = (text(args, "query", 1, 200), text(args, "project", 1, 200)) else {
        return fail(400, "Give a query of up to 200 characters, and optionally a project code, name or ALL.");
    };
    let (live, code) = {
        let store = core.store.lock().await;
        let code = match &project {
            Some(p) => Some(super::refs_tools::ref_code(&store, &super::refs_tools::known_codes(core, comms.hooks().as_ref()), p)?),
            None => None,
        };
        (store.projects().cloned().collect::<Vec<Value>>(), code)
    };
    let root = core.data_dir.join("projects");
    let found = tokio::task::spawn_blocking(move || crate::families::refs::load_reader(&root, &live, None)?.tool_search(&query, code.as_deref()))
        .await
        .ok()
        .flatten();
    found.map_or_else(|| fail(503, "The notes could not be read."), Ok)
}

struct Tool {
    name: &'static str,
    comms: Arc<Comms>,
}

impl CommsTool for Tool {
    fn call<'a>(&'a self, core: &'a Runtime, _caller: &'a Value, args: &'a Value) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Value, MailError>> + Send + 'a>> {
        Box::pin(async move {
            match self.name {
                "ref_get" => ref_get(core, args).await,
                _ => ref_search(core, &self.comms, args).await,
            }
        })
    }
}

/// The service: once mail is up, ref_get and ref_search are on the dispatch.
pub struct RefReadsService {
    comms: Arc<CommsService>,
}

impl RefReadsService {
    pub fn new(comms: Arc<CommsService>) -> RefReadsService {
        RefReadsService { comms }
    }
}

impl Service for RefReadsService {
    fn name(&self) -> &'static str {
        "ref reads"
    }
    fn start(&self, _core: Arc<Runtime>) {
        let Some(comms) = self.comms.comms() else { return };
        for name in ["ref_get", "ref_search"] {
            comms.register_tool(name, Arc::new(Tool { name, comms: comms.clone() }));
        }
    }
}

#[cfg(test)]
#[path = "ref_reads_tests.rs"]
mod tests;
