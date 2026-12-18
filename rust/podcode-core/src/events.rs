//! A family's hooks into `/ws`. `/ws` carries events from server to client only; the core's hub
//! (core/hub.rs) serves it and asks the hooks it was given (the machines family's, set_hooks) to:
//! - patch the fields the family owns in the first `snapshot` frame;
//! - patch later frames (`patch_event`);
//! - merge the family's own events into the stream.
//!
//! The client sees one stream.

use serde_json::Value;
use tokio::sync::broadcast;

pub trait EventHooks: Send + Sync {
    /// Patches the first `snapshot` frame's owned fields in place; true when it changed anything.
    fn patch_snapshot(&self, snapshot: &mut Value) -> bool;
    /// Events of this process's own, as JSON text frames, merged into every /ws stream.
    fn subscribe(&self) -> Option<broadcast::Receiver<String>>;
    /// Patches a later frame in place (not the first snapshot, nor this family's own events); true
    /// when it changed anything.
    fn patch_event(&self, _event: &mut Value) -> bool {
        false
    }
    /// Whether [`EventHooks::patch_event`] may change an event of this type; false lets the caller skip
    /// copying the event for it (ACH-499: the core hub copied every event it sent). True by default.
    fn patches_event(&self, _kind: &str) -> bool {
        true
    }
    /// Frames of this process's own for one window, sent right after its first snapshot (R12e2,
    /// ACH-376: each paired machine's browser tabs, as app.ts sends them to a window that connects).
    fn after_snapshot(&self) -> Vec<String> {
        Vec::new()
    }
}
