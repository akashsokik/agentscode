//! deliverSend's preparation (manager.ts): the user's message checked, its mentions resolved and
//! explained, the skills it invokes carried, and the prompt the engine gets built. It stops where
//! TypeScript calls startUserTask: the turn loop (ACH-272, its SendHost) starts the turn with
//! what this returns.
use super::mentions::{align_hints, find_mentions, mention_context, parse_hints, role_name, ContextLookup, FindOptions, MentionAgent, MentionIssue, MentionProject, MentionRef};
use super::skills::{is_ide_command, with_skills};
use crate::core_routes::skills::Command;
use crate::dreams::attachments::{Attachments, Resolved};
use crate::js::{is_space, js_string, length, trim};
use crate::turns::TurnError;
use serde_json::{json, Value};

/// The longest message, in UTF-16 units.
pub const MAX_MESSAGE: usize = 100_000;

/// A send as it came: the payload of the turn loop's send line. `None` is JavaScript's undefined.
#[derive(Clone, Debug, Default)]
pub struct RawSend {
    pub text: Option<Value>,
    pub images: Option<Value>,
    pub hints: Option<Value>,
    /// "local", or where a message from elsewhere came from: only a local one mentions paired Macs.
    pub origin: String,
}

/// What preparing a send reads from the core.
pub struct SendInputs<'a> {
    pub agent_id: &'a str,
    pub engine: &'a str,
    /// mentionLookup: this Mac's agents, projects and issues.
    pub agents: &'a [MentionAgent],
    pub projects: &'a [MentionProject],
    pub issues: &'a [MentionIssue],
    /// The paired Macs' agents and projects (Machines.paired, R12), when machines are on.
    pub paired: Option<(&'a [MentionAgent], &'a [MentionProject])>,
    pub attachments: &'a Attachments,
    /// commandsFor(engine, the agent's workspace, home); None when the workspace is missing.
    pub skills: &'a dyn Fn() -> Option<Vec<Command>>,
}

/// A message ready for startUserTask.
#[derive(Clone, Debug)]
pub struct PreparedSend {
    /// What the transcript shows.
    pub text: String,
    /// What the engine gets.
    pub prompt: String,
    /// `{summary, source: 'user'}`.
    pub task: Value,
    pub images: Vec<Resolved>,
    pub mentions: Vec<MentionRef>,
}

impl PreparedSend {
    /// The mentions as the transcript entry stores them.
    pub fn mentions_json(&self) -> Vec<Value> { self.mentions.iter().map(MentionRef::to_json).collect() }
}

/// describe.ts clip (shared/clip.ts with '...'): one line, at most `max` UTF-16 units; a cut that
/// would leave half a surrogate pair drops it.
pub fn clip(text: &str, max: usize) -> String {
    let mut flat = String::new();
    let mut gap = false;
    for c in text.chars() {
        if is_space(c) {
            gap = true;
        } else {
            if gap && !flat.is_empty() {
                flat.push(' ');
            }
            gap = false;
            flat.push(c);
        }
    }
    if length(&flat) <= max {
        return flat;
    }
    let keep = max.saturating_sub(1);
    let mut out = String::new();
    let mut used = 0;
    for c in flat.chars() {
        // A character that would cross the cut is dropped whole (a cut high surrogate).
        if used + c.len_utf16() > keep {
            break;
        }
        used += c.len_utf16();
        out.push(c);
    }
    format!("{out}...")
}

fn text_of(v: Option<&Value>) -> String {
    match v {
        None | Some(Value::Null) => String::new(),
        Some(v) => js_string(v),
    }
}

/// deliverSend, up to startUserTask.
pub fn prepare_send(inputs: &SendInputs, raw: &RawSend) -> Result<PreparedSend, TurnError> {
    let text = trim(&text_of(raw.text.as_ref())).to_owned();
    let images = inputs.attachments.resolve(inputs.agent_id, raw.images.as_ref().unwrap_or(&Value::Null)).map_err(|e| TurnError::new(e.status, e.message))?;
    if text.is_empty() && images.is_empty() {
        return Err(TurnError::new(400, "Message is empty."));
    }
    if length(&text) > MAX_MESSAGE {
        return Err(TurnError::new(400, "Message is too long."));
    }
    if is_ide_command(&text) {
        return Err(TurnError::new(400, "Use New session to clear the conversation."));
    }
    let pictures = if images.len() == 1 { "an image".to_owned() } else { format!("{} images", images.len()) };
    // A paired Mac's agents can be mentioned from here (picked from the @ picker); its projects only
    // say where those agents work. Mail from elsewhere keeps to this Mac's.
    let (paired_agents, paired_projects) = match inputs.paired {
        Some(paired) if raw.origin == "local" => paired,
        _ => (&[][..], &[][..]),
    };
    let agents: Vec<MentionAgent> = inputs.agents.iter().chain(paired_agents).cloned().collect();
    let projects: Vec<MentionProject> = inputs.projects.iter().chain(paired_projects).cloned().collect();
    let hints = align_hints(&text, &parse_hints(raw.hints.as_ref().unwrap_or(&Value::Null)));
    // Names are matched against this Mac's projects only; the note explains paired ones too.
    let mentions = find_mentions(&text, FindOptions { agents: &agents, projects: inputs.projects, channel: false, hints: &hints });
    let context = mention_context(&mentions, ContextLookup { agents: &agents, projects: &projects, issues: inputs.issues, role_name: Some(role_name), channel: false }, &text);
    let skilled = with_skills(inputs.engine, &text, inputs.skills);
    let base = if skilled.is_empty() { format!("(The user sent {pictures} with no text.)") } else { skilled };
    let prompt = if context.is_empty() { base } else { format!("{base}\n\n{context}") };
    let summary = if text.is_empty() { format!("Sent {pictures}") } else { clip(&text, 280) };
    Ok(PreparedSend { text, prompt, task: json!({ "summary": summary, "source": "user" }), images, mentions })
}
