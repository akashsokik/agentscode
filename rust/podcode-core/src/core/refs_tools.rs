//! ACH-383: the project notes tools on the core's /api/comms dispatch, under core=rust: note_add,
//! decision_add, and the lessons given with reply and report_result (manager.ts commsTool,
//! prepareLesson, recordCode and sawOwnRefs).
//!
//! The one writer is ACH-309's [`RefsWriter`], which the refs service hands the core at start. A
//! lesson's note is checked and numbered before its message is sent and written only after: the
//! [`PreparedNote`] holds the writer's lock across that gap, so no other add can take its id, and
//! dropping it (the send was refused) writes nothing.
//!
//! Locking: the Store's lock is never held while waiting for the writer's (ACH-309's order).

use super::comms::CommsHooks;
use super::runtime::Runtime;
use crate::state::mailbox::MailError;
use crate::state::store::Store;
use crate::state::{js, jsjson};
use podcode_core::dreams::homes::AgentHomes;
use podcode_core::refs::prompt::{refs_text, saw_own_refs as seen_after, ProjectLabel, Reader};
use podcode_core::refs::writer::{lesson_title, DecisionInput, NoteInput, PreparedNote, RefError, RefsWriter};
use serde_json::{json, Map, Value};
use std::sync::Arc;

#[path = "decision_hints.rs"]
mod decision_hints;
pub use decision_hints::decision_hint;

type Args = Map<String, Value>;

/// server/projectRefs.ts's limits.
const TITLE_LIMIT: usize = 120;
const BODY_LIMIT: usize = 4000;
const WHY_LIMIT: usize = 1000;
const BY_LIMIT: usize = 80;
const LINK_LIMIT: usize = 300;
const LINKS_MAX: usize = 10;
const PROJECT_LIMIT: usize = 200;
const ALL_CODE: &str = "ALL";

fn fail<T>(status: u16, message: impl Into<String>) -> Result<T, MailError> { Err(MailError { status, message: message.into() }) }

fn from_ref(e: RefError) -> MailError { MailError { status: e.status, message: e.message } }

// ---- zod 4's issues for the two inputs (server/comms/tools.ts noteAddInput, decisionAddInput) ----

/// zod's name for a JSON value's type.
pub(crate) fn type_name(v: &Value) -> &'static str {
    match v {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

/// A length check's issue, as zod words it for the value's own kind (a string's characters, counted
/// in code points, or an array's items). zod runs the checks on a value of the wrong type too, when
/// it has a length.
pub(crate) fn size_issues(path: &str, v: &Value, min: Option<usize>, max: Option<usize>, out: &mut Vec<String>) {
    let (n, origin, unit) = match v {
        Value::String(s) => (s.chars().count(), "string", "characters"),
        Value::Array(a) => (a.len(), "array", "items"),
        _ => return,
    };
    if let Some(min) = min.filter(|m| n < *m) { out.push(format!("{path}: Too small: expected {origin} to have >={min} {unit}")); }
    if let Some(max) = max.filter(|m| n > *m) { out.push(format!("{path}: Too big: expected {origin} to have <={max} {unit}")); }
}

/// `z.string().trim().min(min).max(max)` (optional when `optional`): the trimmed text, or its issues.
pub(crate) fn text(path: &str, v: Option<&Value>, optional: bool, min: usize, max: usize, out: &mut Vec<String>) -> Option<String> {
    match v {
        None if optional => None,
        None => { out.push(format!("{path}: Invalid input: expected string, received undefined")); None }
        Some(Value::String(s)) => {
            let trimmed = Value::String(js::trim(s).to_string());
            let before = out.len();
            size_issues(path, &trimmed, Some(min), Some(max), out);
            (out.len() == before).then(|| trimmed.as_str().unwrap_or_default().to_string())
        }
        Some(other) => {
            out.push(format!("{path}: Invalid input: expected string, received {}", type_name(other)));
            size_issues(path, other, Some(min), Some(max), out);
            None
        }
    }
}

/// refLinks: an optional array of up to 10 trimmed strings of 1 to 300. An array too long gets that
/// one issue, its items none.
fn links(v: Option<&Value>, out: &mut Vec<String>) -> Option<Vec<String>> {
    match v {
        None => None,
        Some(Value::Array(items)) if items.len() > LINKS_MAX => { size_issues("links", &Value::Array(items.clone()), None, Some(LINKS_MAX), out); None }
        Some(Value::Array(items)) => {
            let before = out.len();
            let texts: Vec<Option<String>> = items.iter().enumerate().map(|(i, item)| text(&format!("links.{i}"), Some(item), false, 1, LINK_LIMIT, out)).collect();
            (out.len() == before).then(|| texts.into_iter().flatten().collect())
        }
        Some(other) => {
            out.push(format!("links: Invalid input: expected array, received {}", type_name(other)));
            size_issues("links", other, None, Some(LINKS_MAX), out);
            None
        }
    }
}

/// The message manager.ts gives with a refused input: its lead, then zod's first three issues.
fn refused<T>(lead: &str, issues: &[String]) -> Result<T, MailError> {
    fail(400, format!("{lead} {}", issues.iter().take(3).cloned().collect::<Vec<_>>().join("; ")))
}

fn link_values(links: Option<Vec<String>>) -> Option<Value> { links.map(|l| json!(l)) }

// ---- the agent's codes, its refs text, and where an entry goes -----------------------------------

/// What the refs tools read of an agent (agentCodes and refsText's reader), taken under the Store's lock.
#[derive(Clone)]
pub struct Reading {
    agent: Value,
    projects: Vec<ProjectLabel>,
    reader: Reader,
    own: Vec<String>,
}

fn agent_codes(store: &Store, agent: &Value) -> Vec<String> {
    // agentCodes: the codes of the projects it chose, the start folder's first.
    match jsjson::get(agent, "projectIds") {
        Some(Value::Array(ids)) => ids.iter().filter_map(Value::as_str).filter_map(|id| store.project(id))
            .filter_map(|p| jsjson::get(p, "code").filter(|c| js::truthy(Some(c))).map(|c| js::string(Some(c)))).collect(),
        _ => Vec::new(),
    }
}

impl Reading {
    pub fn of(store: &Store, agent: &Value) -> Reading {
        let projects: Vec<ProjectLabel> = store.projects()
            .filter(|p| js::truthy(jsjson::get(p, "code")))
            .map(|p| ProjectLabel { code: js::string(jsjson::get(p, "code")), name: p.get("name").cloned() })
            .collect();
        let own = agent_codes(store, agent);
        let reader = if js::is(agent, "role", "super") {
            Reader::Super
        } else if matches!(agent.get("projectIds"), Some(Value::Null)) {
            Reader::Everywhere
        } else {
            Reader::Projects(own.clone())
        };
        Reading { agent: agent.clone(), projects, reader, own }
    }

    /// refsText: the notes and decisions this agent is given now.
    fn text(&self, writer: &RefsWriter) -> String { refs_text(writer.files(), &self.projects, &self.reader) }

    /// recordCode: the project named, else the agent's start folder's; one on every project must name it.
    fn record_code(&self, store: &Store, codes: &[String], project: Option<&str>) -> Result<String, MailError> {
        if let Some(project) = project { return ref_code(store, codes, project); }
        match self.own.first() {
            Some(own) => Ok(own.clone()),
            None => {
                let why = if matches!(self.agent.get("projectIds"), Some(Value::Null)) { "You work across every project" } else { "You have no projects right now" };
                fail(400, format!("Name the project: a code such as ACH, a project name, or ALL. {why}, so there is no default."))
            }
        }
    }
}

/// The codes with a notes folder (one may outlive its project): the writer's, else the hooks'.
pub fn known_codes(core: &Runtime, hooks: &dyn CommsHooks) -> Vec<String> {
    match core.presentation.refs_writer() {
        Some(writer) => writer.files().codes(),
        None => hooks.ref_codes(),
    }
}

/// manager.ts refCode: a project code, id or name (or ALL) as its code; 404 for none.
pub fn ref_code(store: &Store, codes: &[String], reference: &str) -> Result<String, MailError> {
    let key = js::trim(reference);
    let upper = key.to_uppercase();
    if upper == ALL_CODE { return Ok(upper); }
    let lower = key.to_lowercase();
    let projects: Vec<&Value> = store.projects().collect();
    let field = |p: &Value, k: &str| js::string(jsjson::get(p, k));
    let project = projects.iter().find(|p| js::is(p, "code", &upper))
        .or_else(|| projects.iter().find(|p| js::is(p, "id", key)))
        .or_else(|| projects.iter().find(|p| field(p, "name").to_lowercase() == lower));
    if let Some(code) = project.and_then(|p| jsjson::get(p, "code")).filter(|c| js::truthy(Some(c))) { return Ok(js::string(Some(code))); }
    if podcode_core::refs::is_code(&upper) && codes.contains(&upper) { return Ok(upper); }
    let listed: Vec<String> = projects.iter().filter(|p| js::truthy(jsjson::get(p, "code"))).map(|p| format!("{} ({})", field(p, "code"), field(p, "name"))).collect();
    let such = if listed.is_empty() { String::new() } else { format!(" such as {}", listed.join(", ")) };
    fail(404, format!("No project \"{key}\". Use a project code{such}, a project name, or ALL."))
}

/// sawOwnRefs: the Notes tab and the id chips read the entries again; if the agent's session was up
/// to date with its notes, it need not be told of its own add. A home that cannot be written is
/// logged: the entry is already saved.
fn saw_own(core: &Runtime, writer: &RefsWriter, reading: &Reading, before: &str) {
    super::refs::added(core);
    let homes = AgentHomes::new(core.data_dir.join("agents"), Arc::new(super::dreams::SystemClock));
    let agent = podcode_core::dreams::Agent {
        id: js::string(jsjson::get(&reading.agent, "id")),
        name: js::string(jsjson::get(&reading.agent, "name")),
        instructions: js::string(jsjson::get(&reading.agent, "instructions")),
    };
    let result = homes.seen(&agent).and_then(|seen| match seen_after(&seen, before, || reading.text(writer)) {
        Some(next) => homes.set_seen(&agent, &next),
        None => Ok(()),
    });
    if let Err(err) = result { eprintln!("[refs] {}'s notes key could not be saved: {err}", agent.name); }
}

fn writer_of(core: &Runtime) -> Result<RefsWriter, MailError> {
    core.presentation.refs_writer().ok_or_else(|| MailError { status: 503, message: "Project notes are not live in the Rust core yet: the core has not started them.".into() })
}

// ---- note_add and decision_add ---------------------------------------------------------------------

/// manager.ts commsTool's note_add and decision_add: the entry as the tools show it, and which one it
/// replaced or outdated.
pub async fn add(core: &Runtime, hooks: &dyn CommsHooks, agent: &Value, tool: &str, args: &Args) -> Result<Value, MailError> {
    let writer = writer_of(core)?;
    let reading = Reading::of(&*core.store.lock().await, agent);
    let before = reading.text(&writer);
    let mut issues = Vec::new();
    let project = text("project", args.get("project"), true, 1, PROJECT_LIMIT, &mut issues);
    let title = text("title", args.get("title"), false, 1, TITLE_LIMIT, &mut issues);
    let added_by = js::string(jsjson::get(agent, "name"));
    let codes = known_codes(core, hooks);
    let entry = if tool == "note_add" {
        let body = text("body", args.get("body"), false, 1, BODY_LIMIT, &mut issues);
        let replaces = text("replaces", args.get("replaces"), true, 3, 20, &mut issues);
        let links = links(args.get("links"), &mut issues);
        if !issues.is_empty() { return refused("Give a project (code, name or ALL), a title and a body within the limits.", &issues); }
        let code = reading.record_code(&*core.store.lock().await, &codes, project.as_deref())?;
        let input = NoteInput {
            title: title.map(Value::String), body: body.map(Value::String), author: Some(json!(added_by)), added_by: added_by.clone(),
            replaces: replaces.map(Value::String), links: link_values(links), date: None,
        };
        writer.add_note(&code, &input).await.map_err(from_ref)?
    } else {
        let decision = text("decision", args.get("decision"), false, 1, BODY_LIMIT, &mut issues);
        let why = text("why", args.get("why"), false, 1, WHY_LIMIT, &mut issues);
        let decided_by = text("decided_by", args.get("decided_by"), false, 1, BY_LIMIT, &mut issues);
        let replaces = text("replaces", args.get("replaces"), true, 3, 20, &mut issues);
        let links = links(args.get("links"), &mut issues);
        if !issues.is_empty() { return refused("Give a project (code, name or ALL), a title, the decision, why and who decided, within the limits.", &issues); }
        let code = reading.record_code(&*core.store.lock().await, &codes, project.as_deref())?;
        let input = DecisionInput {
            title: title.map(Value::String), decision: decision.map(Value::String), why: why.map(Value::String), decided_by: decided_by.map(Value::String),
            added_by: added_by.clone(), replaces: replaces.map(Value::String), links: link_values(links), date: None,
        };
        writer.add_decision(&code, &input).await.map_err(from_ref)?
    };
    saw_own(core, &writer, &reading, &before);
    let mut out = json!({ "added": entry.tool_view() });
    // `String(args.replaces).toUpperCase()`: as given, untrimmed.
    if let Some(replaces) = args.get("replaces").filter(|r| js::truthy(Some(r))) {
        let key = if entry.kind == 'D' { "replaced" } else { "outdated" };
        js::set(&mut out, key, json!(js::string(Some(replaces)).to_uppercase()));
    }
    Ok(out)
}

// ---- lessons ---------------------------------------------------------------------------------------

/// A lesson's note, checked and numbered, written by [`Lesson::commit`] once its message is sent.
pub struct Lesson {
    pub id: String,
    note: PreparedNote,
    writer: RefsWriter,
    reading: Reading,
}

/// prepareLesson: in the task's project, else the agent's start folder's, else ALL; its title is the
/// lesson's first sentence. Checked here (size, secrets), given its id, not written.
pub async fn prepare_lesson(core: &Runtime, agent_id: &str, text: &str, task_project: Option<String>, links: Vec<String>) -> Result<Lesson, MailError> {
    let writer = writer_of(core)?;
    let reading = {
        let store = core.store.lock().await;
        let Some(agent) = store.agent(agent_id).cloned() else { return fail(404, "No agent with that id.") };
        Reading::of(&store, &agent)
    };
    let code = task_project.or_else(|| reading.own.first().cloned()).unwrap_or_else(|| ALL_CODE.to_string());
    let name = js::string(jsjson::get(&reading.agent, "name"));
    let input = NoteInput {
        title: Some(json!(format!("Lesson: {}", lesson_title(text)))), body: Some(json!(text)), author: Some(json!(name)), added_by: name,
        links: Some(json!(links)), date: None, replaces: None,
    };
    let note = writer.prepare_note(&code, &input).await.map_err(from_ref)?;
    Ok(Lesson { id: note.id.clone(), note, writer, reading })
}

impl Lesson {
    /// Writes the note now that its message is out; an error is the message for `lessonError`.
    pub fn commit(self, core: &Runtime) -> Option<String> {
        let Lesson { id, note, writer, reading } = self;
        let before = reading.text(&writer);
        match note.commit() {
            Ok(_) => {
                saw_own(core, &writer, &reading, &before);
                None
            }
            Err(err) => {
                eprintln!("[refs] {}'s lesson {id} could not be saved: {}", js::string(jsjson::get(&reading.agent, "name")), err.message);
                Some(format!("The message was sent, but the lesson could not be saved: {}", err.message))
            }
        }
    }
}

#[cfg(test)]
#[path = "refs_tools_tests.rs"]
mod tests;
