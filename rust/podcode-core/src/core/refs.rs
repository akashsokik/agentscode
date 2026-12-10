//! R11g (ACH-309): the project notes and decisions in the core. podcode-core is their one writer
//! under core=rust (`podcode_core::refs::writer`); TypeScript's manager does not start there, so it
//! writes none of them (ACH-355).
//!
//! At start it does what the manager's init did: records the project each code's folder belongs
//! to, then applies seed.json. The tool calls (note_add, decision_add, the lessons on reply and
//! report_result) reach the writer through the comms dispatch (ACH-342), which takes it from
//! [`RefsService::writer`]; after each add it calls [`added`].
use super::runtime::{Runtime, Service};
use podcode_core::core_routes::events::{Audience, ServerEvent};
use podcode_core::refs::writer::RefsWriter;
use std::sync::{Arc, OnceLock};

#[derive(Default)]
pub struct RefsService {
    writer: Arc<OnceLock<RefsWriter>>,
}

impl RefsService {
    /// The writer, once the core has started.
    pub fn writer(&self) -> Option<RefsWriter> { self.writer.get().cloned() }
}

impl Service for RefsService {
    fn name(&self) -> &'static str { "refs" }

    fn start(&self, core: Arc<Runtime>) {
        let writer = RefsWriter::new(core.data_dir.join("projects"));
        // The core has not served anything yet: the Store is free.
        let projects: Vec<(String, String, String)> = match core.store.try_lock() {
            Ok(store) => store
                .projects()
                .filter_map(|p| {
                    let text = |k: &str| p.get(k).and_then(|v| v.as_str()).unwrap_or_default().to_owned();
                    let code = text("code");
                    (!code.is_empty()).then(|| (code, text("name"), text("path")))
                })
                .collect(),
            Err(_) => {
                // A task already holds the Store (a flush): the folders are recorded at the next start.
                eprintln!("[refs] the Store was busy at start: project folders not recorded this time");
                vec![]
            }
        };
        match writer.start(&projects) {
            Some((added, skipped)) if !added.is_empty() || !skipped.is_empty() => {
                eprintln!("[refs] seed.json: {} added, {} skipped", added.len(), skipped.len());
            }
            Some(_) => {}
            None => eprintln!("[refs] seeding skipped: a write was already running"),
        }
        // The core routes record a new project's folder through the same writer (ACH-345).
        core.presentation.set_refs_writer(writer.clone());
        let _ = self.writer.set(writer);
    }
}

/// After an add (note_add, decision_add, a lesson): the Notes tab and the id chips read them again
/// (sawOwnRefs's broadcast).
pub fn added(core: &Runtime) {
    if let Ok(event) = ServerEvent::parse(serde_json::json!({ "type": "refs" })) {
        core.hub.broadcast(&event, None, Audience::All);
    }
}

#[cfg(test)]
#[path = "refs_tests.rs"]
mod tests;
