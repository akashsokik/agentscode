//! server/refMentions.ts and shared/refs.ts findRefIds (ACH-377): where each note and decision id is
//! cited, in the user's and agents' words: chats, channel posts and messages between agents. Read
//! only. Transcripts are read once, then only the bytes added since; each entry's ids are replaced,
//! never added to.
//!
//! JavaScript's rules hold throughout: indexes are UTF-16 units, `\s` and `trim` are JavaScript's,
//! and every Map keeps its insertion order, so citations come out in TypeScript's order.
use crate::state::js::{collapse_spaces, string as js_string, trim as js_trim, truthy as js_truthy};
use crate::state::texts::issue_keys_in;
use indexmap::IndexMap;
use serde_json::{json, Map, Value};
use sha1::{Digest, Sha1};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

// ---- the ids in a text ----------------------------------------------------------------------------

// shared/refs.ts findRefIds is podcode_core::ref_mentions::find_ref_ids (ACH-364): one port for both.
use podcode_core::ref_mentions::find_ref_ids;

fn upper(c: u16) -> bool { (b'A' as u16..=b'Z' as u16).contains(&c) }
fn digit(c: u16) -> bool { (b'0' as u16..=b'9' as u16).contains(&c) }

/// The ids, each once, in order.
pub fn ids(text: &str) -> Vec<String> {
    let mut seen = HashSet::new();
    find_ref_ids(text).into_iter().filter(|id| seen.insert(id.clone())).collect()
}

/// hashText: sha1 of the text with its whitespace collapsed and trimmed, the first 16 hex digits.
pub fn hash_text(text: &str) -> String {
    let digest = Sha1::digest(js_trim(&collapse_spaces(text)).as_bytes());
    digest.iter().map(|b| format!("{b:02x}")).collect::<String>()[..16].to_string()
}

fn s<'a>(v: &'a Value, key: &str) -> Option<&'a str> { v.get(key).and_then(Value::as_str) }
/// JavaScript truthiness of a field.
fn truthy(v: &Value, key: &str) -> bool { js_truthy(v.get(key)) }

/// messageText: an agent's words with its handoff or report.
pub fn message_text(message: &Value) -> String {
    let mut parts: Vec<Value> = vec![message.get("text").cloned().unwrap_or(Value::Null)];
    if truthy(message, "delegation") {
        let d = &message["delegation"];
        parts.push(d.get("task").cloned().unwrap_or(Value::Null));
        parts.push(d.get("acceptanceCriteria").cloned().unwrap_or(Value::Null));
        parts.push(match d.get("context") { Some(Value::Null) | None => json!(""), Some(v) => v.clone() });
    }
    if truthy(message, "report") {
        let r = &message["report"];
        parts.push(r.get("summary").cloned().unwrap_or(Value::Null));
        parts.push(r.get("evidence").cloned().unwrap_or(Value::Null));
    }
    parts.iter().filter(|v| js_truthy(Some(v))).map(|v| js_string(Some(v))).collect::<Vec<_>>().join("\n")
}

/// "to Rhea", "to Rhea, handoff", "to Rhea, report".
fn message_where(message: &Value) -> String {
    let what = if truthy(message, "delegation") { ", handoff" } else if truthy(message, "report") { ", report" } else { "" };
    format!("to {}{what}", js_string(message.get("toName")))
}

// ---- the index -----------------------------------------------------------------------------------

/// One entry, message or post that cites at least one id.
#[derive(Clone, Debug)]
pub struct Cited {
    pub ids: Vec<String>,
    pub issue_keys: Vec<String>,
    pub reply_to: Option<String>,
    pub ts: Value,
    pub author: String,
    pub hash: String,
    /// The citation without key and ts, its fields in TypeScript's order.
    pub citation: Map<String, Value>,
    pub message_id: Option<String>,
}

impl Cited {
    fn at(&self) -> f64 { self.ts.as_f64().unwrap_or(0.0) }
}

#[derive(Default)]
struct FileState {
    offset: u64,
    partial: String,
    cited: IndexMap<String, Cited>,
    kinds: HashMap<String, (String, bool)>,
}

/// A branch commit from the issue links' branch scan (RefCommit).
#[derive(Clone, Debug)]
pub struct RefCommit {
    pub project_id: String,
    pub hash: String,
    pub branch: String,
    pub text: String,
    pub author: String,
    pub at: f64,
    pub issue_keys: Vec<String>,
}

/// What the index reads from the Store, taken under its lock (agents' names, project codes, the
/// messages, and the channels with their posts, in the Store's order).
#[derive(Default, Clone)]
pub struct Sources {
    pub agent_names: HashMap<String, String>,
    pub project_codes: Vec<String>,
    pub messages: Vec<Value>,
    /// (channel id as the Store keys it, the channel's name if it still exists, its posts).
    pub posts: Vec<(String, Option<String>, Vec<Value>)>,
}

/// The issue an index is narrowed to.
pub struct IssueRef<'a> {
    pub key: &'a str,
    pub project_id: Option<&'a str>,
    pub delegation_id: Option<&'a str>,
}

pub struct RefMentions {
    dir: PathBuf,
    files: IndexMap<String, FileState>,
    commits: HashMap<String, Vec<RefCommit>>,
    /// How many times the evidence was built (tests: once per request, ACH-377).
    pub builds: usize,
}

/// Something shaped like an id somewhere in a line (/[A-Z][A-Z0-9]{1,5}-[DN][1-9]/), before parsing.
fn candidate(line: &str) -> bool {
    let w: Vec<u16> = line.encode_utf16().collect();
    (0..w.len()).any(|i| {
        if !upper(w[i]) { return false; }
        // /[A-Z][A-Z0-9]{1,5}-[DN][1-9]/ anywhere: some k in 1..=5 with the rest matching.
        (1..=5).any(|k| {
            i + k + 3 < w.len() + 1
                && (1..=k).all(|n| w.get(i + n).is_some_and(|&c| upper(c) || digit(c)))
                && w.get(i + k + 1) == Some(&(b'-' as u16))
                && w.get(i + k + 2).is_some_and(|&c| c == b'D' as u16 || c == b'N' as u16)
                && w.get(i + k + 3).is_some_and(|&c| (b'1' as u16..=b'9' as u16).contains(&c))
        })
    })
}

/// LINE_ID: the entry id a transcript line starts with (/^\{"id":"([^"\\]*)"/).
fn line_id(line: &str) -> Option<&str> {
    let rest = line.strip_prefix("{\"id\":\"")?;
    let end = rest.find(['"', '\\'])?;
    (rest.as_bytes()[end] == b'"').then(|| &rest[..end])
}

impl RefMentions {
    pub fn new(transcripts: PathBuf) -> RefMentions {
        RefMentions { dir: transcripts, files: IndexMap::new(), commits: HashMap::new(), builds: 0 }
    }

    /// Read what was added to every transcript since the last call.
    fn refresh(&mut self, src: &Sources) {
        let mut names: Vec<String> = std::fs::read_dir(&self.dir)
            .map(|d| d.flatten().filter_map(|e| e.file_name().into_string().ok()).filter(|n| n.ends_with(".jsonl")).collect())
            .unwrap_or_default();
        // readdirSync's order is the system's; read_dir gives the same.
        names.dedup();
        let live: HashSet<&String> = names.iter().collect();
        self.files.retain(|name, _| live.contains(name));
        for name in &names { self.read_file(src, name); }
    }

    fn read_file(&mut self, src: &Sources, name: &str) {
        let file = self.dir.join(name);
        let Ok(size) = std::fs::metadata(&file).map(|m| m.len()) else { return };
        // Smaller than what was read: rewritten, so read it again from the start (in its place).
        if self.files.get(name).is_none_or(|s| size < s.offset) { self.files.insert(name.to_string(), FileState::default()); }
        let state = self.files.get_mut(name).unwrap();
        if size == state.offset { return; }
        let Ok(bytes) = read_from(&file, state.offset, size) else { return };
        state.offset += bytes.len() as u64;
        let text = format!("{}{}", state.partial, String::from_utf8_lossy(&bytes));
        let mut lines: Vec<&str> = text.split('\n').collect();
        state.partial = lines.pop().unwrap_or("").to_string();
        let agent_id = &name[..name.len() - ".jsonl".len()];
        for line in lines {
            if line.is_empty() { continue; }
            // Most lines cite nothing: parse only those that could, and rewrites of an entry that did.
            if !candidate(line) && !line_id(line).is_some_and(|id| state.cited.contains_key(id)) { continue; }
            let Ok(entry) = serde_json::from_str::<Value>(line) else { continue };
            let Some(id) = s(&entry, "id").map(str::to_string) else { continue };
            read_entry(src, state, agent_id, &id, &entry);
        }
    }

}

/// issueKeys: the keys in a text, with ALL and the projects' codes.
fn issue_keys(src: &Sources, text: &str) -> Vec<String> {
    let mut codes = vec!["ALL".to_string()];
    codes.extend(src.project_codes.iter().cloned());
    issue_keys_in(text, Some(&codes))
}

fn agent_name(src: &Sources, agent_id: &str) -> String {
    src.agent_names.get(agent_id).cloned().unwrap_or_else(|| "A removed agent".into())
}

fn read_entry(src: &Sources, state: &mut FileState, agent_id: &str, id: &str, entry: &Value) {
        let known = state.kinds.get(id).cloned();
        let kind = match entry.get("kind") {
            Some(Value::Null) | None => known.as_ref().map(|k| k.0.clone()),
            Some(k) => Some(js_string(Some(k))),
        };
        let Some(kind) = kind.filter(|k| !k.is_empty()) else { return };
        let from_channel = match entry.get("channel") {
            None => known.as_ref().map(|k| k.1).unwrap_or(false),
            Some(v) => js_truthy(Some(v)),
        };
        state.kinds.insert(id.to_string(), (kind.clone(), from_channel));
        let text = entry.get("text").and_then(Value::as_str);
        let peer = entry.get("peer").filter(|p| js_truthy(Some(p)));
        if text.is_none() && peer.is_none() { return; }
        let before_ts = state.cited.get(id).map(|c| c.ts.clone());
        let ts = || entry.get("ts").filter(|t| !t.is_null()).cloned().or(before_ts.clone()).unwrap_or(json!(0));
        let words = text.unwrap_or("");
        let mut cited: Option<Cited> = None;
        if kind == "user" && !from_channel {
            let found = ids(words);
            if !found.is_empty() {
                let mut c = Map::new();
                c.insert("source".into(), json!("chat"));
                c.insert("who".into(), json!("You"));
                c.insert("where".into(), json!(format!("to {}", agent_name(src, agent_id))));
                c.insert("open".into(), json!({ "kind": "agent", "agentId": agent_id }));
                cited = Some(Cited { ids: found, issue_keys: vec![], reply_to: None, ts: ts(), author: "user".into(), hash: hash_text(words), citation: c, message_id: None });
            }
        } else if kind == "agent" {
            let found = ids(words);
            if !found.is_empty() {
                let mut c = Map::new();
                c.insert("source".into(), json!("chat"));
                c.insert("agentId".into(), json!(agent_id));
                c.insert("who".into(), json!(agent_name(src, agent_id)));
                c.insert("where".into(), json!("in your chat"));
                c.insert("open".into(), json!({ "kind": "agent", "agentId": agent_id }));
                cited = Some(Cited { ids: found, issue_keys: vec![], reply_to: None, ts: ts(), author: agent_id.into(), hash: hash_text(words), citation: c, message_id: None });
            }
        } else if kind == "peer" {
            if let Some(message) = peer.filter(|m| !truthy(m, "channelId")) {
                let text = message_text(message);
                let found = ids(&text);
                if !found.is_empty() {
                    cited = Some(Cited { ids: found, issue_keys: vec![], reply_to: None, ts: message.get("ts").cloned().unwrap_or(Value::Null), author: js_string(message.get("fromAgentId")), hash: hash_text(&text), citation: message_citation(message), message_id: s(message, "id").map(str::to_string) });
                }
            }
        }
        match cited {
            Some(mut c) => {
                c.issue_keys = issue_keys(src, &peer.map(message_text).unwrap_or_else(|| words.to_string()));
                if let Some(r) = peer.and_then(|p| s(p, "replyTo")).filter(|r| !r.is_empty()) { c.reply_to = Some(r.to_string()); }
                state.cited.insert(id.to_string(), c);
            }
            None => { state.cited.shift_remove(id); }
        }
    }

/// One request's evidence: every citation of any id in all()'s order, before it is bound to an issue
/// and deduplicated. Building it is the costly part (each text's ids, issue keys and hash), and it
/// does not depend on the issue, so a request builds it once and binds it per issue (ACH-377).
pub struct Evidence {
    items: Vec<(String, Cited)>,
}

impl RefMentions {
    /// The evidence now: the transcripts read up to date, then the messages, the channel posts and the
    /// chat entries, as all() visits them.
    pub fn evidence(&mut self, src: &Sources) -> Evidence {
        self.builds += 1;
        self.refresh(src);
        let mut items: Vec<(String, Cited)> = Vec::new();
        let mut live_messages: HashSet<String> = HashSet::new();
        for message in &src.messages {
            live_messages.insert(js_string(message.get("id")));
            // A message in a channel shows there as a post; the post is the citation.
            if truthy(message, "channelId") { continue; }
            let text = message_text(message);
            let found = ids(&text);
            if found.is_empty() { continue; }
            let cited = Cited {
                ids: found,
                issue_keys: issue_keys(src, &text),
                reply_to: s(message, "replyTo").map(str::to_string),
                ts: message.get("ts").cloned().unwrap_or(Value::Null),
                author: js_string(message.get("fromAgentId")),
                hash: hash_text(&text),
                citation: message_citation(message),
                message_id: s(message, "id").map(str::to_string),
            };
            items.push((format!("message:{}", js_string(message.get("id"))), cited));
        }
        for (_, name, posts) in &src.posts {
            let channel = name.clone().unwrap_or_else(|| "deleted-channel".into());
            for post in posts {
                if let Some(item) = self.post_citation(src, post, &channel) { items.push(item); }
            }
        }
        // A message's copy in a chat counts once, and not at all while the message itself is live.
        let mut copied: HashSet<String> = HashSet::new();
        for (name, state) in &self.files {
            for (entry_id, cited) in &state.cited {
                if let Some(mid) = &cited.message_id {
                    if live_messages.contains(mid) || !copied.insert(mid.clone()) { continue; }
                }
                let key = match &cited.message_id { Some(mid) => format!("message:{mid}"), None => format!("chat:{name}:{entry_id}") };
                items.push((key, cited.clone()));
            }
        }
        Evidence { items }
    }

    /// all(): the evidence narrowed to `issue` when given (bound before deduplication: identical
    /// reports for different handoffs have different targets), each author's same text once, newest
    /// first.
    fn bound<'a>(evidence: &'a Evidence, issue: Option<&IssueRef>) -> Vec<&'a (String, Cited)> {
        let mut seen: HashSet<String> = HashSet::new();
        let mut out: Vec<&(String, Cited)> = Vec::new();
        for item in &evidence.items {
            let cited = &item.1;
            if let Some(issue) = issue {
                let bound = issue.delegation_id.filter(|d| !d.is_empty()).is_some_and(|d| cited.message_id.as_deref() == Some(d) || cited.reply_to.as_deref() == Some(d));
                if !cited.issue_keys.iter().any(|k| k == issue.key) && !bound { continue; }
            }
            if !seen.insert(format!("{}|{}", cited.author, cited.hash)) { continue; }
            out.push(item);
        }
        out.sort_by(|a, b| b.1.at().partial_cmp(&a.1.at()).unwrap_or(std::cmp::Ordering::Equal));
        out
    }

    fn post_citation(&self, src: &Sources, post: &Value, channel: &str) -> Option<(String, Cited)> {
        let from = s(post, "from").unwrap_or("");
        let kind = s(post, "kind").unwrap_or("");
        if from == "system" || (kind != "post" && kind != "reply") { return None; }
        let text = js_string(post.get("text"));
        let found = ids(&text);
        if found.is_empty() { return None; }
        let author = if from == "user" { "user".to_string() } else {
            match post.get("agentId") { Some(Value::Null) | None => js_string(post.get("fromName")), Some(v) => js_string(Some(v)) }
        };
        let mut c = Map::new();
        c.insert("source".into(), json!("channel"));
        // agentId: undefined is left out, as JSON.stringify leaves it out.
        if from == "agent" { if let Some(a) = post.get("agentId").filter(|a| !a.is_null()) { c.insert("agentId".into(), a.clone()); } }
        c.insert("who".into(), if from == "user" { json!("You") } else { post.get("fromName").cloned().unwrap_or(Value::Null) });
        c.insert("where".into(), json!(format!("in #{channel}")));
        c.insert("open".into(), json!({ "kind": "channel", "channelId": post.get("channelId").cloned().unwrap_or(Value::Null) }));
        let key = format!("post:{}:{}", js_string(post.get("channelId")), js_string(post.get("id")));
        Some((key, Cited { ids: found, issue_keys: issue_keys(src, &text), reply_to: None, ts: post.get("ts").cloned().unwrap_or(Value::Null), author, hash: hash_text(&text), citation: c, message_id: None }))
    }

    #[cfg(test)]
    pub(super) fn indexed_commits(&self, project: &str) -> &[RefCommit] {
        &self.commits[project]
    }

    /// Replace one project's commit sources after a successful fresh branch scan.
    pub fn set_commits(&mut self, project_id: &str, commits: Vec<RefCommit>) {
        self.commits.insert(project_id.to_string(), commits.into_iter().filter(|c| c.project_id == project_id).collect());
    }

    /// issueDecisions: the decisions in an issue's handoffs, reports, chats and branch commits.
    pub fn issue_decisions(&mut self, src: &Sources, issue: &IssueRef) -> Vec<(String, Vec<Map<String, Value>>)> {
        let evidence = self.evidence(src);
        self.issue_decisions_in(&evidence, issue)
    }

    /// issueDecisions over a request's evidence, built once for every issue it asks about.
    pub fn issue_decisions_in(&self, evidence: &Evidence, issue: &IssueRef) -> Vec<(String, Vec<Map<String, Value>>)> {
        let mut links: IndexMap<String, Vec<Map<String, Value>>> = IndexMap::new();
        let mut add = |found: &[String], citation: Map<String, Value>| {
            for id in found.iter().filter(|id| decision_id(id)) {
                let sources = links.entry(id.clone()).or_default();
                if !sources.iter().any(|c| c.get("key") == citation.get("key")) { sources.push(citation.clone()); }
            }
        };
        for (key, cited) in Self::bound(evidence, Some(issue)) {
            let mut c = Map::new();
            c.insert("key".into(), json!(key));
            c.insert("ts".into(), cited.ts.clone());
            c.extend(cited.citation.clone());
            add(&cited.ids, c);
        }
        // A reverse lookup visits every issue. Borrow the branch history so
        // unrelated commits and their message bodies are never copied.
        for commit in self.commits.get(issue.project_id.unwrap_or("")).into_iter().flatten() {
            if !commit.issue_keys.iter().any(|k| k == issue.key) { continue; }
            let mut c = Map::new();
            c.insert("key".into(), json!(format!("commit:{}:{}", commit.project_id, commit.hash)));
            c.insert("ts".into(), js_number(commit.at));
            c.insert("source".into(), json!("commit"));
            c.insert("who".into(), json!(commit.author));
            c.insert("projectId".into(), json!(commit.project_id));
            c.insert("hash".into(), json!(commit.hash));
            c.insert("branch".into(), json!(commit.branch));
            c.insert("subject".into(), json!(js_trim(commit.text.split('\n').next().unwrap_or(""))));
            add(&ids(&commit.text), c);
        }
        let mut out: Vec<(String, Vec<Map<String, Value>>)> = links.into_iter().collect();
        // localeCompare over these ids (upper-case letters, digits, a hyphen) is byte order.
        out.sort_by(|a, b| a.0.cmp(&b.0));
        for (_, citations) in &mut out {
            citations.sort_by(|a, b| {
                let t = |c: &Map<String, Value>| c.get("ts").and_then(Value::as_f64).unwrap_or(0.0);
                t(b).partial_cmp(&t(a)).unwrap_or(std::cmp::Ordering::Equal)
            });
        }
        out
    }
}

fn message_citation(message: &Value) -> Map<String, Value> {
    let mut c = Map::new();
    c.insert("source".into(), json!("message"));
    c.insert("agentId".into(), message.get("fromAgentId").cloned().unwrap_or(Value::Null));
    c.insert("who".into(), message.get("fromName").cloned().unwrap_or(Value::Null));
    c.insert("where".into(), json!(message_where(message)));
    c.insert("open".into(), json!({ "kind": "comms", "conversationId": message.get("conversationId").cloned().unwrap_or(Value::Null) }));
    c
}

/// /-D[1-9]\d*$/: a decision's id.
pub fn decision_id(id: &str) -> bool {
    let Some(at) = id.rfind("-D") else { return false };
    let n = &id[at + 2..];
    n.bytes().next().is_some_and(|b| (b'1'..=b'9').contains(&b)) && n.bytes().all(|b| b.is_ascii_digit())
}

/// A number as JavaScript prints it: an integer stays an integer.
pub fn js_number(n: f64) -> Value {
    if n.fract() == 0.0 && n.abs() < 9.007_199_254_740_992e15 { json!(n as i64) } else { json!(n) }
}

fn read_from(file: &Path, from: u64, to: u64) -> std::io::Result<Vec<u8>> {
    use std::io::{Read, Seek, SeekFrom};
    let mut f = std::fs::File::open(file)?;
    f.seek(SeekFrom::Start(from))?;
    let mut buf = vec![0u8; (to - from) as usize];
    let mut read = 0;
    while read < buf.len() {
        let n = f.read(&mut buf[read..])?;
        if n == 0 { break; }
        read += n;
    }
    buf.truncate(read);
    Ok(buf)
}
