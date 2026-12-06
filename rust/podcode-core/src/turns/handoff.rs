//! Switching an agent's engine (server/engineSwitch.ts, ACH-154): the new session opens with a short
//! handoff, a summary of the old one built from PodCode's own transcript (no model call), bounded.

use crate::js::{self, length};
use serde_json::Value;

/// The handoff's whole size, in characters: about a page.
pub const HANDOFF_MAX: usize = 3000;
const ASKED_MAX: usize = 300;
const REPLIED_MAX: usize = 400;
const PEER_MAX: usize = 240;
const HELD_MAX: usize = 5;

/// An engine's name as the app shows it.
pub fn engine_label(engine: &str) -> &str {
    match engine {
        "claude" => "Claude Code",
        "codex" => "Codex",
        "orcacode" => "OrcaCode",
        "antigravity" => "Antigravity",
        other => other,
    }
}

/// `text.replace(/\s+/g, ' ').trim()`.
fn flat(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut space = false;
    for c in text.chars() {
        if js::is_space(c) {
            if !space {
                out.push(' ');
            }
            space = true;
        } else {
            out.push(c);
            space = false;
        }
    }
    js::trim(&out).to_string()
}

/// `text.slice(0, n)` in UTF-16 units, never splitting a character.
fn slice_units(text: &str, n: usize) -> &str {
    let mut units = 0;
    for (i, c) in text.char_indices() {
        units += c.len_utf16();
        if units > n {
            return &text[..i];
        }
    }
    text
}

/// engineSwitch.ts clip: one line, at most `max` characters, an ellipsis when cut.
pub fn clip(text: &str, max: usize) -> String {
    let f = flat(text);
    if length(&f) > max {
        format!("{}…", slice_units(&f, max - 1))
    } else {
        f
    }
}

/// The entries of the session that just ended: everything since its last fresh start.
pub fn last_session(entries: &[Value]) -> &[Value] {
    let start = entries.iter().rposition(|e| e.get("sessionStart").is_some_and(|v| !matches!(v, Value::Null | Value::Bool(false)) && v != "" && v != 0)).unwrap_or(0);
    &entries[start..]
}

/// An issue the agent holds, for the handoff.
pub struct Held {
    pub key: String,
    pub title: String,
    pub status: String,
}

/// The summary of the old session: where it had got to, the issues it holds, its branch, and its
/// last messages, newest kept first within HANDOFF_MAX, shown oldest first.
pub fn handoff_body(entries: &[Value], last_summary: Option<&str>, held: &[Held], branch: Option<&str>) -> String {
    let mut head: Vec<String> = Vec::new();
    if let Some(s) = last_summary.filter(|s| !js::trim(s).is_empty()) {
        head.push(format!("Where it had got to: {}", clip(s, 300)));
    }
    if !held.is_empty() {
        let shown: Vec<String> = held.iter().take(HELD_MAX).map(|g| format!("{} ({}) {}", g.key, g.status.replacen('_', " ", 1), clip(&g.title, 80))).collect();
        let more = if held.len() > HELD_MAX { format!("; and {} more", held.len() - HELD_MAX) } else { String::new() };
        head.push(format!("Issues you hold: {}{more}.", shown.join("; ")));
    }
    if let Some(b) = branch.filter(|b| !b.is_empty()) {
        head.push(format!("Your branch: {b}."));
    }
    let text = |e: &Value, k: &str| e.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    let mut lines: Vec<String> = Vec::new();
    for e in last_session(entries) {
        let kind = e.get("kind").and_then(Value::as_str);
        let t = text(e, "text");
        if kind == Some("user") && !js::trim(&t).is_empty() {
            lines.push(format!("- You were asked: {}", clip(&t, ASKED_MAX)));
        } else if kind == Some("agent") && !js::trim(&t).is_empty() {
            lines.push(format!("- You replied: {}", clip(&t, REPLIED_MAX)));
        } else if kind == Some("peer") && e.get("peer").is_some_and(|p| !p.is_null()) {
            let peer = &e["peer"];
            lines.push(format!("- {} wrote: {}", text(peer, "fromName"), clip(&text(peer, "text"), PEER_MAX)));
        }
    }
    let intro = if lines.is_empty() { "It had no messages." } else { "Its last messages, oldest first:" };
    head.push(intro.to_string());
    let fixed = head.join("\n");
    // The newest matter most: kept from the end back until the budget is spent.
    let mut kept: Vec<&String> = Vec::new();
    let mut used = length(&fixed);
    for line in lines.iter().rev() {
        if used + length(line) + 1 > HANDOFF_MAX - 200 {
            break;
        }
        kept.insert(0, line);
        used += length(line) + 1;
    }
    let dropped = lines.len() - kept.len();
    let mut out = vec![fixed];
    if dropped > 0 {
        out.push(format!("- ({dropped} earlier {} left out)", if dropped == 1 { "message" } else { "messages" }));
    }
    out.extend(kept.into_iter().cloned());
    out.join("\n")
}

/// The note the new session's first prompt opens with: a PodCode note, never an instruction.
pub fn handoff_note(from: &str, to: &str, body: &str) -> String {
    let lead = clip(&format!("PodCode note, not a new instruction from the user: your engine was switched, so this is a fresh session on {}. Your last session ran on {}, and its history is not available here; you are the same agent, with the same memory, standing instructions, projects, worktree, issues and channels. A summary of that session, from PodCode's transcript:", engine_label(to), engine_label(from)), 600);
    format!("{lead}\n{body}\nread_transcript with your own id shows more of it if you need it.\n\n---\n")
}

/// The transcript's one line for a switch.
pub fn switched_text(to: &str) -> String {
    format!("Switched to {}, new session.", engine_label(to))
}
