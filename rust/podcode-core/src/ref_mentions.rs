//! Where each note and decision id is cited (ACH-364): a port of server/refMentions.ts's counts and
//! citations, for the Notes tab under core=rust. Read only.
//!
//! What counts, as there: a chat entry the user typed (not one posted from a channel) or an agent
//! wrote; a channel post by the user or an agent; a message between agents with its handoff or
//! report (one older than state.json keeps is read from its copy in the recipient's chat). The same
//! author writing the same text twice counts once. Newest first, ties in the order TypeScript fills
//! its maps: messages, then each channel's posts, then each transcript by name, each entry where it
//! first cited something (a rewrite keeps its place; one that stops citing and starts again moves to
//! the end).
//!
//! TypeScript reads each transcript once and then only what was added; this reads them whole on each
//! call. The answer is the same.
//!
//! tests/refMentionsGolden.test.ts records what TypeScript answers on a fixture home; the tests below
//! replay it.
use crate::prompts::mentions::in_code;
use indexmap::IndexMap;
use serde_json::{json, Map, Value};
use std::{collections::{HashMap, HashSet}, path::Path};

fn upper(u: u16) -> bool { (b'A' as u16..=b'Z' as u16).contains(&u) }
fn digit(u: u16) -> bool { (b'0' as u16..=b'9' as u16).contains(&u) }
fn word(u: u16) -> bool { upper(u) || digit(u) || (b'a' as u16..=b'z' as u16).contains(&u) || u == b'_' as u16 }
fn is(u: u16, c: char) -> bool { u == c as u16 }
fn space(u: u16) -> bool { char::from_u32(u as u32).is_some_and(crate::js::is_space) }

/// shared/refs.ts inUrl: inside a URL or a domain-like token.
fn in_url(text: &[u16], index: usize) -> bool {
    let mut start = index;
    while start > 0 && !space(text[start - 1]) { start -= 1; }
    let token = String::from_utf16_lossy(&text[start..index]).to_ascii_lowercase();
    if token.contains("://") || token.starts_with("www.") || token.contains("](") {
        return true;
    }
    // /^[a-z][a-z0-9+.-]*:/i
    let mut chars = token.chars();
    match chars.next() {
        Some(c) if c.is_ascii_lowercase() => {}
        _ => return false,
    }
    for c in chars {
        if c == ':' { return true; }
        if !(c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '+' | '.' | '-')) { return false; }
    }
    false
}

/// shared/refs.ts findRefIds with every id known: the ids cited in plain text, in order.
pub fn find_ref_ids(text: &str) -> Vec<String> {
    let t: Vec<u16> = text.encode_utf16().collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < t.len() {
        // ([A-Z][A-Z0-9]{1,5})-([DN])([1-9]\d{0,5}), leftmost.
        let run = if upper(t[i]) { t[i + 1..].iter().take_while(|&&u| upper(u) || digit(u)).count() } else { 0 };
        let dash = i + 1 + run;
        let ok = (1..=5).contains(&run)
            && t.get(dash).is_some_and(|&u| is(u, '-'))
            && t.get(dash + 1).is_some_and(|&u| is(u, 'D') || is(u, 'N'))
            && t.get(dash + 2).is_some_and(|&u| digit(u) && !is(u, '0'));
        if !ok {
            i += 1;
            continue;
        }
        let digits = 1 + t[dash + 3..].iter().take(5).take_while(|&&u| digit(u)).count();
        let (start, end) = (i, dash + 2 + digits);
        i = end;
        if start > 0 && (word(t[start - 1]) || ['/', '.', '#', '@', '\\', '-'].iter().any(|&c| is(t[start - 1], c))) { continue; }
        if end < t.len() && (word(t[end]) || is(t[end], '-')) { continue; }
        // "ACH-D7.md" is a file name; "ACH-D7." ends a sentence.
        if end < t.len() && is(t[end], '.') && t.get(end + 1).is_some_and(|&u| word(u)) { continue; }
        if in_url(&t, start) || in_code(text, start) { continue; }
        out.push(String::from_utf16_lossy(&t[start..end]));
    }
    out
}

/// The distinct ids, in first order.
fn ids(text: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for id in find_ref_ids(text) {
        if !out.contains(&id) { out.push(id); }
    }
    out
}

/// refMentions.ts CANDIDATE: something shaped like an id somewhere in a line.
fn candidate(line: &str) -> bool {
    let b = line.as_bytes();
    (0..b.len()).any(|i| {
        if !b[i].is_ascii_uppercase() { return false; }
        let run = b[i + 1..].iter().take(5).take_while(|c| c.is_ascii_uppercase() || c.is_ascii_digit()).count();
        // [A-Z][A-Z0-9]{1,5}-[DN][1-9]: any length from 1 to the run's may end at the dash.
        (1..=run).any(|k| b.get(i + 1 + k) == Some(&b'-') && matches!(b.get(i + 2 + k), Some(b'D') | Some(b'N')) && matches!(b.get(i + 3 + k), Some(b'1'..=b'9')))
    })
}

/// One place that cites ids.
#[derive(Clone, Debug)]
struct Cited {
    ids: Vec<String>,
    ts: Value,
    author: String,
    /// The text, whitespace flattened: the same author's same text counts once.
    same: String,
    message_id: Option<String>,
    citation: Map<String, Value>,
}

fn flat(text: &str) -> String {
    let mut out = String::new();
    for word in text.split(crate::js::is_space).filter(|w| !w.is_empty()) {
        if !out.is_empty() { out.push(' '); }
        out.push_str(word);
    }
    out
}

fn text_of(v: &Value) -> &str { v.as_str().unwrap_or_default() }

/// refMentions.ts messageText: the message with its handoff or report.
fn message_text(m: &Value) -> String {
    let mut parts = vec![text_of(&m["text"]).to_owned()];
    if let Some(d) = m.get("delegation").filter(|d| d.is_object()) {
        parts.extend([text_of(&d["task"]).to_owned(), text_of(&d["acceptanceCriteria"]).to_owned(), text_of(&d["context"]).to_owned()]);
    }
    if let Some(r) = m.get("report").filter(|r| r.is_object()) {
        parts.extend([text_of(&r["summary"]).to_owned(), text_of(&r["evidence"]).to_owned()]);
    }
    parts.into_iter().filter(|p| !p.is_empty()).collect::<Vec<_>>().join("\n")
}

fn message_where(m: &Value) -> String {
    let what = if m.get("delegation").is_some_and(|d| d.is_object()) { ", handoff" } else if m.get("report").is_some_and(|r| r.is_object()) { ", report" } else { "" };
    format!("to {}{what}", text_of(&m["toName"]))
}

fn citation(pairs: &[(&str, Value)]) -> Map<String, Value> {
    pairs.iter().filter(|(_, v)| !v.is_null()).map(|(k, v)| ((*k).to_owned(), v.clone())).collect()
}

fn message_cited(m: &Value) -> Option<Cited> {
    let text = message_text(m);
    let ids = ids(&text);
    if ids.is_empty() { return None; }
    Some(Cited {
        ids,
        ts: m["ts"].clone(),
        author: text_of(&m["fromAgentId"]).to_owned(),
        same: flat(&text),
        message_id: m["id"].as_str().map(String::from),
        citation: citation(&[("source", json!("message")), ("agentId", m["fromAgentId"].clone()), ("who", m["fromName"].clone()), ("where", json!(message_where(m))), ("open", json!({ "kind": "comms", "conversationId": m["conversationId"] }))]),
    })
}

/// What a scan reads: the Store's messages and posts, the agents' names, and the transcripts.
pub struct Sources<'a> {
    pub messages: &'a [Value],
    /// Each channel's id, name (None when deleted) and posts, in the Store's order.
    pub posts: Vec<(String, Option<String>, &'a [Value])>,
    pub agent_names: HashMap<String, String>,
    pub transcripts: &'a Path,
}

/// One transcript's entries that cite, in TypeScript's map order (refMentions.ts readFile/readEntry).
fn read_transcript(path: &Path, agent_id: &str, names: &HashMap<String, String>) -> IndexMap<String, Cited> {
    let mut cited: IndexMap<String, Cited> = IndexMap::new();
    let mut kinds: HashMap<String, (String, bool)> = HashMap::new();
    let Ok(bytes) = std::fs::read(path) else { return cited };
    let text = String::from_utf8_lossy(&bytes);
    let mut lines: Vec<&str> = text.split('\n').collect();
    // The bytes after the last newline wait for the rest of their line.
    lines.pop();
    let name = names.get(agent_id).cloned().unwrap_or_else(|| "A removed agent".into());
    for line in lines {
        if line.is_empty() { continue; }
        // Most lines cite nothing: parse only those that could, and rewrites of an entry that did
        // (CANDIDATE, then LINE_ID). A skipped line's kind is not recorded either, as there.
        if !candidate(line) {
            // /^\{"id":"([^"\\]*)"/: the id up to the first quote, with no backslash before it.
            let head = line.strip_prefix("{\"id\":\"").and_then(|rest| rest.find(['"', '\\']).filter(|&end| rest[end..].starts_with('"')).map(|end| &rest[..end]));
            if !head.is_some_and(|id| cited.contains_key(id)) { continue; }
        }
        let entry: Value = match serde_json::from_str(line) { Ok(v) => v, Err(_) => continue };
        let Some(id) = entry["id"].as_str().map(String::from) else { continue };
        let known = kinds.get(&id).cloned();
        let Some(kind) = entry["kind"].as_str().map(String::from).or_else(|| known.as_ref().map(|k| k.0.clone())) else { continue };
        let from_channel = if entry.get("channel").is_some() { !matches!(entry["channel"], Value::Null | Value::Bool(false)) && entry["channel"] != json!("") && entry["channel"] != json!(0) } else { known.as_ref().is_some_and(|k| k.1) };
        kinds.insert(id.clone(), (kind.clone(), from_channel));
        // A line without text (a meta update) leaves what the entry cites as it was.
        if !entry["text"].is_string() && !entry["peer"].is_object() { continue; }
        let before_ts = cited.get(&id).map(|c| c.ts.clone());
        let ts = |v: &Value| if v.is_null() { before_ts.clone().unwrap_or(json!(0)) } else { v.clone() };
        let text = text_of(&entry["text"]);
        let found = match kind.as_str() {
            "user" if !from_channel => {
                let ids = ids(text);
                (!ids.is_empty()).then(|| Cited { ids, ts: ts(&entry["ts"]), author: "user".into(), same: flat(text), message_id: None, citation: citation(&[("source", json!("chat")), ("who", json!("You")), ("where", json!(format!("to {name}"))), ("open", json!({ "kind": "agent", "agentId": agent_id }))]) })
            }
            "agent" => {
                let ids = ids(text);
                (!ids.is_empty()).then(|| Cited { ids, ts: ts(&entry["ts"]), author: agent_id.into(), same: flat(text), message_id: None, citation: citation(&[("source", json!("chat")), ("agentId", json!(agent_id)), ("who", json!(name)), ("where", json!("in your chat")), ("open", json!({ "kind": "agent", "agentId": agent_id }))]) })
            }
            "peer" if entry["peer"].is_object() && entry["peer"]["channelId"].as_str().is_none_or(str::is_empty) => message_cited(&entry["peer"]),
            _ => None,
        };
        match found {
            // Map.set: a rewrite keeps the entry's place.
            Some(c) => { cited.insert(id, c); }
            None => { cited.shift_remove(&id); }
        }
    }
    cited
}

/// Every citation of any id, deduplicated, newest first (refMentions.ts all), with its key.
fn all(src: &Sources) -> Vec<(String, Cited)> {
    let mut out: Vec<(String, Cited)> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut add = |key: String, cited: Cited, seen: &mut HashSet<String>| {
        if seen.insert(format!("{}|{}", cited.author, cited.same)) { out.push((key, cited)); }
    };
    let mut live: HashSet<String> = HashSet::new();
    for m in src.messages {
        if let Some(id) = m["id"].as_str() { live.insert(id.to_owned()); }
        // A message in a channel shows there as a post; the post is the citation.
        if m["channelId"].as_str().is_some_and(|c| !c.is_empty()) { continue; }
        if let Some(c) = message_cited(m) { add(format!("message:{}", text_of(&m["id"])), c, &mut seen); }
    }
    for (channel_id, name, posts) in &src.posts {
        let name = name.clone().unwrap_or_else(|| "deleted-channel".into());
        for post in posts.iter() {
            if post["from"] == "system" || !matches!(post["kind"].as_str(), Some("post") | Some("reply")) { continue; }
            let text = text_of(&post["text"]);
            let ids = ids(text);
            if ids.is_empty() { continue; }
            let user = post["from"] == "user";
            let author = if user { "user".to_owned() } else { post["agentId"].as_str().map(String::from).unwrap_or_else(|| text_of(&post["fromName"]).to_owned()) };
            let agent = if post["from"] == "agent" { post["agentId"].clone() } else { Value::Null };
            let who = if user { json!("You") } else { post["fromName"].clone() };
            let c = Cited { ids, ts: post["ts"].clone(), author, same: flat(text), message_id: None, citation: citation(&[("source", json!("channel")), ("agentId", agent), ("who", who), ("where", json!(format!("in #{name}"))), ("open", json!({ "kind": "channel", "channelId": post["channelId"] }))]) };
            add(format!("post:{}:{}", text_of(&post["channelId"]), text_of(&post["id"])), c, &mut seen);
        }
        let _ = channel_id;
    }
    let mut names: Vec<String> = std::fs::read_dir(src.transcripts).map(|d| d.flatten().filter_map(|e| e.file_name().into_string().ok()).filter(|n| n.ends_with(".jsonl")).collect()).unwrap_or_default();
    names.sort();
    for file in names {
        let agent_id = &file[..file.len() - ".jsonl".len()];
        for (entry_id, cited) in read_transcript(&src.transcripts.join(&file), agent_id, &src.agent_names) {
            let key = match &cited.message_id {
                Some(m) => {
                    if live.contains(m) || seen.contains(&format!("message:{m}")) { continue; }
                    seen.insert(format!("message:{m}"));
                    format!("message:{m}")
                }
                None => format!("chat:{file}:{entry_id}"),
            };
            add(key, cited, &mut seen);
        }
    }
    // Newest first; Array.prototype.sort is stable.
    out.sort_by(|a, b| b.1.ts.as_f64().unwrap_or(0.0).partial_cmp(&a.1.ts.as_f64().unwrap_or(0.0)).unwrap_or(std::cmp::Ordering::Equal));
    out
}

/// counts: how many places cite each id.
pub fn counts(src: &Sources) -> Map<String, Value> {
    let mut counts: IndexMap<String, u64> = IndexMap::new();
    for (_, cited) in all(src) {
        for id in cited.ids { *counts.entry(id).or_default() += 1; }
    }
    counts.into_iter().map(|(k, v)| (k, json!(v))).collect()
}

/// citations: the places that cite one id, newest first, at most `limit`, and how many in all.
pub fn citations(src: &Sources, id: &str, limit: usize) -> (Vec<Value>, usize) {
    let all: Vec<(String, Cited)> = all(src).into_iter().filter(|(_, c)| c.ids.iter().any(|i| i == id)).collect();
    let rows = all
        .iter()
        .take(limit)
        .map(|(key, c)| {
            let mut row = Map::new();
            row.insert("key".into(), json!(key));
            row.insert("ts".into(), c.ts.clone());
            row.extend(c.citation.clone());
            Value::Object(row)
        })
        .collect();
    (rows, all.len())
}

#[cfg(test)]
#[path = "ref_mentions_tests.rs"]
mod tests;
