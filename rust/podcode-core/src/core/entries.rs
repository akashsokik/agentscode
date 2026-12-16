//! manager.ts addEntry, once for the whole core (ACH-384): mail, dreams and the agents' lifecycle all
//! write their transcript entries here, on [`Store::append_entry`].

use super::runtime::Runtime;
use crate::state::store::Store;
use crate::state::{js, jsjson};
use podcode_core::core_routes::events::{Audience, ServerEvent};
use serde_json::{json, Value};

pub(super) fn prepare(agent_id: &str, draft: Value, now: f64) -> Value {
    let mut entry = draft;
    js::set(&mut entry, "agentId", json!(agent_id));
    let ts = jsjson::get(&entry, "ts").filter(|t| !t.is_null()).cloned().unwrap_or_else(|| crate::wakeups::js_number(now));
    js::set(&mut entry, "ts", ts);
    entry
}

/// `{ ...draft, agentId, ts: draft.ts ?? Date.now() }`: the entry written to the agent's transcript
/// and sent as the `entry` event; a key the draft already has keeps its place. Called under the
/// Store lock, as every core write is. A failed write sends no event (TypeScript's appendEntry
/// throws before the broadcast); the caller decides whether to log it or pass it on.
pub fn add_entry(core: &Runtime, store: &Store, agent_id: &str, draft: Value, now: f64) -> std::io::Result<Value> {
    let entry = prepare(agent_id, draft, now);
    if entry["kind"] == "peer" {
        core.store.append_peer(store, &entry)?;
    } else {
        store.append_entry(&entry)?;
    }
    match ServerEvent::parse(json!({ "type": "entry", "entry": entry })) {
        Ok(event) => core.hub.broadcast(&event, None, Audience::All),
        Err(why) => eprintln!("podcode-core: entry event not sent: {why}"),
    }
    Ok(entry)
}

/// Now, as Date.now() gives it.
pub fn now() -> f64 { std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0) }
