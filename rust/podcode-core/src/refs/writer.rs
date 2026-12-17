//! The one writer of the project notes and decisions under core=rust (ACH-309, R11g): a port of
//! server/projectRefs.ts's `ProjectRefs` writes, byte for byte (tests/refsWriterOracle.test.ts
//! records what TypeScript writes; `writer_tests.rs` replays it).
//!
//! Files, under `<data dir>/projects/<CODE>/`: `notes.md`, `decisions.md`, `.ids.json` (the
//! highest number each kind ever gave), `project.json`; and `<data dir>/projects/.seeded.json`.
//!
//! **One writer.** TypeScript made every add one synchronous run (read, assign, write). Here every
//! write holds [`RefsWriter`]'s lock from the read to the rename, so two adds never interleave and
//! no id is given twice. A lesson's note is checked and given its id before its message is sent,
//! and written after ([`RefsWriter::prepare_note`]): the [`PreparedNote`] holds the lock across
//! that gap, so nothing else can take the id, and dropping it writes nothing.
//!
//! **Lock order.** A prepared note holds this lock while its message is sent, which takes the
//! Store. So never wait for this lock while holding the Store: read what you need from the Store,
//! let it go, then add.
use super::{flat, id as parse_id, is_code, len, parse_lossy, slice_lossy, trim, Entry, HEADING, FIELD};
use crate::dreams::homes::looks_secret;
use regex::Regex;
use serde_json::{Map, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::{Arc, LazyLock},
};
use tokio::sync::{Mutex, OwnedMutexGuard};

pub const ALL_CODE: &str = "ALL";
pub const REF_TITLE_LIMIT: usize = 120;
pub const REF_BODY_LIMIT: usize = 4000;
pub const REF_WHY_LIMIT: usize = 1000;
pub const REF_BY_LIMIT: usize = 80;
pub const REF_LINK_LIMIT: usize = 300;
pub const REF_LINKS_MAX: usize = 10;
/// What "added by" says on entries from seed.json.
pub const SEED_AUTHOR: &str = "seed file";
const COUNTERS: &str = ".ids.json";
const PROJECT_INFO: &str = "project.json";
const SEED: &str = "seed.json";
const SEEDED: &str = ".seeded.json";

static ADDED_BY: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!("(?i-u:added){}*(?i-u:by)", super::SPACE)).unwrap());
static DATE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}$").unwrap());
static STATUS_FIELD: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!(r"^-{0}*(?i-u:status){0}*:", super::SPACE)).unwrap());

/// An HttpError as projectRefs.ts throws it: the status and the words the caller sees.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RefError {
    pub status: u16,
    pub message: String,
}
impl RefError {
    fn new(status: u16, message: impl Into<String>) -> Self { Self { status, message: message.into() } }
}
impl std::fmt::Display for RefError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { f.write_str(&self.message) }
}
type Result<T> = std::result::Result<T, RefError>;
fn bad(message: impl Into<String>) -> RefError { RefError::new(400, message) }

/// note_add's input. `None` is JavaScript's undefined; addedBy is the caller's identity, set by the
/// server, never taken from tool input.
#[derive(Clone, Debug, Default)]
pub struct NoteInput {
    pub title: Option<Value>,
    pub body: Option<Value>,
    pub author: Option<Value>,
    pub added_by: String,
    pub links: Option<Value>,
    pub date: Option<Value>,
    /// A note in the same project this one corrects.
    pub replaces: Option<Value>,
}

/// decision_add's input, as [`NoteInput`].
#[derive(Clone, Debug, Default)]
pub struct DecisionInput {
    pub title: Option<Value>,
    pub decision: Option<Value>,
    pub why: Option<Value>,
    pub decided_by: Option<Value>,
    pub added_by: String,
    pub replaces: Option<Value>,
    pub links: Option<Value>,
    pub date: Option<Value>,
}

/// `String(value)` for what tools send (JSON), undefined and null as ''.
fn text_of(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(v) => js_string(v),
    }
}
fn js_string(v: &Value) -> String {
    match v {
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.as_f64().map(js_number).unwrap_or_default(),
        Value::String(s) => s.clone(),
        Value::Array(items) => items.iter().map(|i| if i.is_null() { String::new() } else { js_string(i) }).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}
/// A whole number as JavaScript prints it; others in Rust's shortest form (close enough for the
/// odd hand-edited value, never reached by a tool's input).
fn js_number(x: f64) -> String {
    if x.fract() == 0.0 && x.abs() < 1e21 { format!("{}", x as i128) } else { format!("{x}") }
}
/// `JSON.stringify(s)` for a string.
fn quote(s: &str) -> String {
    let mut out = String::from("\"");
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{8}' => out.push_str("\\b"),
            '\u{c}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}
/// `JSON.stringify(value, null, indent)`; objects in JavaScript's key order.
fn stringify(value: &Value, indent: Option<usize>, depth: usize, out: &mut String) {
    let pad = |out: &mut String, d: usize| if let Some(n) = indent { out.push('\n'); out.push_str(&" ".repeat(n * d)); };
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => out.push_str(&n.as_f64().filter(|x| x.is_finite()).map(js_number).unwrap_or_else(|| "null".into())),
        Value::String(s) => out.push_str(&quote(s)),
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 { out.push(','); }
                pad(out, depth + 1);
                stringify(item, indent, depth + 1, out);
            }
            if !items.is_empty() { pad(out, depth); }
            out.push(']');
        }
        Value::Object(map) => {
            out.push('{');
            for (i, (key, item)) in js_order(map).into_iter().enumerate() {
                if i > 0 { out.push(','); }
                pad(out, depth + 1);
                out.push_str(&quote(key));
                out.push_str(if indent.is_some() { ": " } else { ":" });
                stringify(item, indent, depth + 1, out);
            }
            if !map.is_empty() { pad(out, depth); }
            out.push('}');
        }
    }
}
/// An object's keys as JavaScript orders them: array indices first, ascending, then the rest in
/// insertion order.
fn js_order(map: &Map<String, Value>) -> Vec<(&String, &Value)> {
    let index = |k: &str| -> Option<u32> {
        (k == "0" || (!k.starts_with('0') && !k.is_empty() && k.bytes().all(|b| b.is_ascii_digit()))).then(|| k.parse::<u32>().ok()).flatten().filter(|n| *n < u32::MAX)
    };
    let mut indices: Vec<_> = map.iter().filter_map(|(k, v)| index(k).map(|n| (n, k, v))).collect();
    indices.sort_by_key(|(n, _, _)| *n);
    indices.into_iter().map(|(_, k, v)| (k, v)).chain(map.iter().filter(|(k, _)| index(k).is_none())).collect()
}
fn pretty(value: &Value) -> String {
    let mut out = String::new();
    stringify(value, Some(2), 0, &mut out);
    out.push('\n');
    out
}

/// `[ \t]+$` with the m flag removed: trailing spaces and tabs before each line terminator.
fn strip_line_ends(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut line = String::new();
    for c in text.chars() {
        if matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}') {
            out.push_str(line.trim_end_matches([' ', '\t']));
            out.push(c);
            line.clear();
        } else {
            line.push(c);
        }
    }
    out.push_str(line.trim_end_matches([' ', '\t']));
    out
}

fn check_text(value: Option<&Value>, limit: usize, what: &str, required: bool, multiline: bool) -> Result<String> {
    let raw = text_of(value);
    let text = if multiline { trim(&strip_line_ends(&raw.replace("\r\n", "\n").replace('\r', "\n"))).to_owned() } else { flat(&raw) };
    if required && text.is_empty() {
        return Err(bad(format!("Give {what}.")));
    }
    if len(&text) > limit {
        return Err(bad(format!("Keep {what} under {limit} characters.")));
    }
    if looks_secret(&text) {
        return Err(bad("That looks like a password, key or token. Never store secrets in project notes; note where the secret lives instead."));
    }
    Ok(text)
}

fn check_links(value: Option<&Value>) -> Result<Vec<String>> {
    let list: Vec<&Value> = match value {
        None | Some(Value::Null) => return Ok(vec![]),
        Some(Value::Array(items)) => items.iter().collect(),
        Some(v) => vec![v],
    };
    if list.len() > REF_LINKS_MAX {
        return Err(bad(format!("Give at most {REF_LINKS_MAX} links.")));
    }
    let mut links = Vec::new();
    for link in list {
        // A comma separates links on the links line, so it cannot be inside one.
        let link = flat(&check_text(Some(link), REF_LINK_LIMIT, "each link", false, false)?.replace(',', " "));
        if !link.is_empty() {
            links.push(link);
        }
    }
    Ok(links)
}

/// Today's date, UTC, as `new Date().toISOString().slice(0, 10)`.
pub fn today() -> String { chrono::Utc::now().format("%Y-%m-%d").to_string() }

fn check_date(date: Option<&Value>) -> Result<String> {
    let Some(date) = date else { return Ok(today()) };
    let text = js_string(date);
    if !DATE.is_match(&text) {
        return Err(bad("A date is YYYY-MM-DD."));
    }
    Ok(text)
}

/// Who decided or wrote something: a name, never text posing as the server's "added by".
fn check_by(value: Option<&Value>, what: &str) -> Result<String> {
    let by = check_text(value, REF_BY_LIMIT, what, true, false)?;
    if ADDED_BY.is_match(&by) {
        return Err(bad(format!("Give just a name for {what}; \"added by\" is recorded by PodCode.")));
    }
    Ok(by)
}

fn not_a_code(code: &str) -> RefError { bad(format!("Not a project code: {}.", quote(code))) }

/// `replaces` as addNote and addDecision read it: undefined, null and '' are none.
fn replaces_of(value: Option<&Value>) -> Option<String> {
    match value {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if s.is_empty() => None,
        Some(v) => Some(js_string(v)),
    }
}

/// A checked entry, waiting for its id.
#[derive(Clone, Debug)]
struct Draft {
    kind: char,
    title: String,
    by: String,
    date: String,
    why: String,
    links: Vec<String>,
    body: String,
    added_by: String,
}
impl Draft {
    fn entry(&self, code: &str, num: u64) -> Entry {
        Entry {
            id: format!("{code}-{}{num}", self.kind),
            code: code.into(),
            kind: self.kind,
            num: u32::try_from(num).unwrap_or(u32::MAX),
            title: self.title.clone(),
            by: self.by.clone(),
            date: self.date.clone(),
            why: self.why.clone(),
            status: if self.kind == 'D' { "active".into() } else { String::new() },
            replaced_by: None,
            added_by: Some(self.added_by.clone()),
            links: self.links.clone(),
            body: self.body.clone(),
        }
    }
}

fn note_draft(code: &str, input: &NoteInput) -> Result<Draft> {
    let title = check_text(input.title.as_ref(), REF_TITLE_LIMIT, "a title", true, false)?;
    let body = check_text(input.body.as_ref(), REF_BODY_LIMIT, "the note", true, true)?;
    let by = check_by(input.author.as_ref(), "the author")?;
    let links = check_links(input.links.as_ref())?;
    let date = check_date(input.date.as_ref())?;
    let added_by = check_text(Some(&Value::String(input.added_by.clone())), REF_BY_LIMIT, "who added it", true, false)?;
    if !is_code(code) {
        return Err(not_a_code(code));
    }
    Ok(Draft { kind: 'N', title, by, date, why: String::new(), links, body, added_by })
}

fn decision_draft(input: &DecisionInput) -> Result<Draft> {
    let title = check_text(input.title.as_ref(), REF_TITLE_LIMIT, "a title", true, false)?;
    let body = check_text(input.decision.as_ref(), REF_BODY_LIMIT, "the decision", true, true)?;
    let why = check_text(input.why.as_ref(), REF_WHY_LIMIT, "why", false, false)?;
    let by = check_by(input.decided_by.as_ref(), "who decided")?;
    let links = check_links(input.links.as_ref())?;
    let date = check_date(input.date.as_ref())?;
    let added_by = check_text(Some(&Value::String(input.added_by.clone())), REF_BY_LIMIT, "who added it", true, false)?;
    Ok(Draft { kind: 'D', title, by, date, why, links, body, added_by })
}

/// One entry as Markdown, ending in a newline; parse reads it back (renderRef).
pub fn render_ref(entry: &Entry) -> String {
    let mut lines = vec![format!("## {}  {}", entry.id, entry.title)];
    lines.push(format!("- {}: {}", if entry.kind == 'D' { "decided by" } else { "author" }, entry.by));
    lines.push(format!("- date: {}", entry.date));
    if let Some(added) = entry.added_by.as_deref().filter(|a| !a.is_empty()) {
        lines.push(format!("- added by: {added}"));
    }
    if entry.kind == 'D' {
        lines.push(format!("- why: {}", entry.why));
        lines.push(format!("- status: {}", entry.status));
    } else {
        if !entry.why.is_empty() {
            lines.push(format!("- why: {}", entry.why));
        }
        // A note has a status only once a newer one outdates it.
        if !entry.status.is_empty() {
            lines.push(format!("- status: {}", entry.status));
        }
    }
    lines.push(format!("- links:{}", if entry.links.is_empty() { String::new() } else { format!(" {}", entry.links.join(", ")) }));
    for line in lines.iter_mut().skip(1) {
        *line = line.trim_end_matches(super::space).to_owned();
    }
    if !entry.body.is_empty() {
        lines.push(String::new());
        // A body line that could read as a heading is escaped with a backslash.
        lines.extend(entry.body.split('\n').map(|line| if line.starts_with(['#', '\\']) { format!("\\{line}") } else { line.to_owned() }));
    }
    format!("{}\n", lines.join("\n"))
}

fn header(code: &str, kind: char) -> String {
    let (what, tool) = if kind == 'D' { ("Decisions", "decision_add") } else { ("Notes", "note_add") };
    format!("# {what} ({code})\n\nPodCode keeps this file. Agents add entries with {tool}; ids are assigned by PodCode and never reused. You can edit it by hand: keep each entry's \"## {code}-{kind}<n>  Title\" heading.\n")
}

/// The id a heading names, its number read as JavaScript's Number() does ("007" is 7).
fn heading_id(line: &str) -> Option<String> {
    let m = HEADING.captures(line)?;
    Some(format!("{}-{}{}", &m[1], &m[2], m[3].parse::<u64>().ok()?))
}

/// Set the status line of one block ("replaced by ..." or "outdated by ..."), adding the line if
/// there is none (markReplaced).
fn mark_replaced(text: &str, old_id: &str, status: &str) -> String {
    let mut lines: Vec<String> = text.split('\n').map(str::to_owned).collect();
    let Some(start) = lines.iter().position(|line| heading_id(line).as_deref() == Some(old_id)) else {
        return text.to_owned();
    };
    let end = lines.iter().enumerate().position(|(i, line)| i > start && line.starts_with('#')).unwrap_or(lines.len());
    let mut last_field = start;
    for i in start + 1..end {
        let trimmed = trim(&lines[i]);
        if trimmed.is_empty() && last_field == start {
            continue;
        }
        if !FIELD.is_match(trimmed) {
            break;
        }
        last_field = i;
        if STATUS_FIELD.is_match(trimmed) {
            lines[i] = format!("- status: {status}");
            return lines.join("\n");
        }
    }
    lines.insert(last_field + 1, format!("- status: {status}"));
    lines.join("\n")
}

/// Write a file whole: `<file>.tmp`, then a rename.
fn write_atomic(file: &Path, text: &str) -> std::io::Result<()> {
    let mut tmp = file.as_os_str().to_owned();
    tmp.push(".tmp");
    fs::write(&tmp, text)?;
    fs::rename(&tmp, file)?;
    // The app's own write shows at once, even within the same mtime tick (ACH-570).
    crate::file_cache::shared().forget(file);
    Ok(())
}

fn io(err: std::io::Error) -> RefError { RefError::new(500, err.to_string()) }

/// A file as `fs.readFileSync(file, 'utf8')` reads it, '' when it cannot.
fn read_text(file: &Path) -> String {
    fs::read(file).map(|bytes| String::from_utf8_lossy(&bytes).into_owned()).unwrap_or_default()
}

/// The refs files of one data dir, read and written without the lock: [`RefsWriter`] holds the
/// lock around every write.
#[derive(Clone, Debug)]
pub struct RefFiles {
    pub root: PathBuf,
}

impl RefFiles {
    pub fn new(root: impl Into<PathBuf>) -> Self { Self { root: root.into() } }

    pub fn dir(&self, code: &str) -> Result<PathBuf> {
        if !is_code(code) {
            return Err(not_a_code(code));
        }
        Ok(self.root.join(code))
    }

    fn file(&self, code: &str, kind: char) -> Result<PathBuf> {
        Ok(self.dir(code)?.join(if kind == 'D' { "decisions.md" } else { "notes.md" }))
    }

    /// Every entry of one kind in one project, in file order; [] when there is no file.
    pub fn entries(&self, code: &str, kind: char) -> Vec<Entry> {
        match self.file(code, kind) {
            // Parsed again only when the file changed (ACH-570); the path names the code and the kind.
            Ok(file) => crate::file_cache::shared().read_or(&file, |text| parse_lossy(text, code, kind), Vec::new).map(|entries| entries.as_ref().clone()).unwrap_or_default(),
            Err(_) => vec![],
        }
    }

    /// The codes that have a folder, ALL included when it has one, sorted.
    pub fn codes(&self) -> Vec<String> {
        let Ok(dir) = fs::read_dir(&self.root) else { return vec![] };
        let mut codes: Vec<String> = dir
            .flatten()
            .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
            .filter_map(|e| e.file_name().into_string().ok())
            .filter(|name| is_code(name))
            .collect();
        codes.sort();
        codes
    }

    /// The project a code's folder was made for, if it recorded one (an object).
    pub fn project_info(&self, code: &str) -> Option<Value> {
        let file = self.dir(code).ok()?.join(PROJECT_INFO);
        let raw: Value = serde_json::from_str(&fs::read_to_string(file).ok()?).ok()?;
        // `raw && typeof raw === 'object'`: an array passes too.
        (raw.is_object() || raw.is_array()).then_some(raw)
    }

    /// The user's own codes from `<root>/codes.json`, by lower-case folder or project name (preferredCodes).
    pub fn preferred_codes(&self) -> Map<String, Value> {
        let mut out = Map::new();
        let Ok(Value::Object(raw)) = serde_json::from_str::<Value>(&read_text(&self.root.join("codes.json"))) else { return out };
        for (name, code) in raw {
            if let Some(code) = code.as_str().map(str::to_uppercase).filter(|c| is_code(c)) {
                out.insert(name.to_lowercase(), Value::String(code));
            }
        }
        out
    }

    /// recordProject: the project a code's folder was made for, in `project.json`.
    pub fn record_project(&self, code: &str, name: &str, path: &str) -> Result<()> {
        let dir = self.dir(code)?;
        fs::create_dir_all(&dir).map_err(io)?;
        let mut info = Map::new();
        info.insert("name".into(), Value::String(name.into()));
        info.insert("path".into(), Value::String(path.into()));
        write_atomic(&dir.join(PROJECT_INFO), &pretty(&Value::Object(info))).map_err(io)
    }

    /// `.ids.json`'s whole positive numbers, D then N, as counters() reads them.
    fn counters(&self, code: &str) -> Vec<(char, u64)> {
        let Ok(dir) = self.dir(code) else { return vec![] };
        let raw: Value = serde_json::from_str(&read_text(&dir.join(COUNTERS))).unwrap_or(Value::Null);
        ['D', 'N']
            .into_iter()
            .filter_map(|kind| {
                let n = raw.get(kind.to_string())?.as_f64()?;
                // Number.isInteger(n) && n > 0, within what an id can hold.
                (n.fract() == 0.0 && n > 0.0 && n <= 9_007_199_254_740_991.0).then_some((kind, n as u64))
            })
            .collect()
    }

    /// The next number for a kind: past the counter and past every id-shaped heading in the file,
    /// including malformed blocks the parser skips, so no number is ever given twice.
    fn next_number(&self, code: &str, kind: char, text: &str) -> u64 {
        let mut top = self.counters(code).into_iter().find(|(k, _)| *k == kind).map(|(_, n)| n).unwrap_or(0);
        // `^##\s+CODE-K(\d{1,6})(?!\d)` with the g and m flags: a line starts after any terminator.
        let prefix = format!("{code}-{kind}");
        let starts = std::iter::once(0).chain(text.char_indices().filter(|(_, c)| matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}')).map(|(i, c)| i + c.len_utf8()));
        for at in starts {
            let rest = &text[at..];
            let Some(rest) = rest.strip_prefix("##") else { continue };
            let after = rest.trim_start_matches(super::space);
            if after.len() == rest.len() {
                continue;
            }
            let Some(digits) = after.strip_prefix(prefix.as_str()) else { continue };
            let run = digits.bytes().take_while(u8::is_ascii_digit).count();
            if (1..=6).contains(&run) {
                top = top.max(digits[..run].parse().unwrap_or(0));
            }
        }
        top + 1
    }

    /// Append a new entry, and mark the one it replaces; the caller holds the lock (append).
    fn append(&self, code: &str, draft: &Draft, replaces: Option<&str>) -> Result<Entry> {
        let kind = draft.kind;
        let dir = self.dir(code)?;
        fs::create_dir_all(&dir).map_err(io)?;
        let file = self.file(code, kind)?;
        let mut text = read_text(&file);
        let what = if kind == 'D' { "decision" } else { "note" };
        let mut target = None;
        if let Some(replaces) = replaces {
            // A decision replaces a decision, a note outdates a note, always in the same project.
            let Some((rid, rcode, rkind)) = parse_id(replaces) else {
                return Err(bad(format!("replaces takes a {what} id such as {code}-{kind}7.")));
            };
            if rkind != kind {
                return Err(bad(format!("{rid} is a {}; a {what} can only replace a {what}.", if rkind == 'D' { "decision" } else { "note" })));
            }
            if rcode != code {
                return Err(bad(format!("{rid} belongs to {rcode}; a {what} can only replace one in the same project.")));
            }
            let Some(found) = parse_lossy(&text, code, kind).into_iter().find(|e| e.id == rid) else {
                return Err(RefError::new(404, format!("There is no {what} {rid}.")));
            };
            if !found.current() {
                return Err(RefError::new(409, format!("{rid} is already {}.", found.status)));
            }
            target = Some(found);
        }
        let num = self.next_number(code, kind, &text);
        let entry = draft.entry(code, num);
        if let Some(target) = target {
            text = mark_replaced(&text, &target.id, &format!("{} by {}", if kind == 'D' { "replaced" } else { "outdated" }, entry.id));
        }
        if trim(&text).is_empty() {
            text = header(code, kind);
        }
        let text = format!("{}\n\n{}", text.trim_end_matches('\n'), render_ref(&entry));
        // The counter first: a crash between the two writes leaves a gap, never a reused id.
        let mut counters = Map::new();
        for (k, n) in self.counters(code) {
            counters.insert(k.to_string(), Value::from(n));
        }
        counters.insert(kind.to_string(), Value::from(num));
        let mut json = String::new();
        stringify(&Value::Object(counters), None, 0, &mut json);
        write_atomic(&dir.join(COUNTERS), &format!("{json}\n")).map_err(io)?;
        write_atomic(&file, &text).map_err(io)?;
        Ok(entry)
    }

    /// addNote, without the lock.
    pub(crate) fn add_note(&self, code: &str, input: &NoteInput) -> Result<Entry> {
        let draft = note_draft(code, input)?;
        self.append(code, &draft, replaces_of(input.replaces.as_ref()).as_deref())
    }

    /// addDecision, without the lock.
    pub(crate) fn add_decision(&self, code: &str, input: &DecisionInput) -> Result<Entry> {
        let draft = decision_draft(input)?;
        self.append(code, &draft, replaces_of(input.replaces.as_ref()).as_deref())
    }

    /// seed, without the lock: apply `<root>/seed.json` once. Each entry, by its key, is added the
    /// first time and never again (.seeded.json records the key and the id it got). An entry whose
    /// title is already in its project is recorded and not added again. A bad entry is skipped.
    pub(crate) fn seed(&self) -> (Vec<Entry>, Vec<String>) {
        let file = self.root.join(SEED);
        let raw: Value = match fs::read(&file) {
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return (vec![], vec![]),
            Err(err) => {
                eprintln!("[refs] could not read {}: {err}", file.display());
                return (vec![], vec![]);
            }
            Ok(bytes) => match serde_json::from_str(&String::from_utf8_lossy(&bytes)) {
                Ok(raw) => raw,
                Err(err) => {
                    eprintln!("[refs] could not read {}: {err}", file.display());
                    return (vec![], vec![]);
                }
            },
        };
        let list = match &raw {
            Value::Array(items) => items.clone(),
            Value::Object(o) => o.get("entries").and_then(Value::as_array).cloned().unwrap_or_default(),
            _ => vec![],
        };
        let seeded_file = self.root.join(SEEDED);
        let mut seeded = match serde_json::from_str::<Value>(&read_text(&seeded_file)) {
            Ok(Value::Object(o)) => o,
            _ => Map::new(),
        };
        let save = |seeded: &Map<String, Value>| {
            if let Err(err) = write_atomic(&seeded_file, &pretty(&Value::Object(seeded.clone()))) {
                eprintln!("[refs] could not write {}: {err}", seeded_file.display());
            }
        };
        let (mut added, mut skipped) = (vec![], vec![]);
        for item in &list {
            let field = |name: &str| item.as_object().and_then(|o| o.get(name)).filter(|v| !v.is_null());
            let key = field("key").map(js_string).unwrap_or_default();
            if key.is_empty() || seeded.contains_key(&key) {
                continue;
            }
            let result = (|| -> Result<Option<Entry>> {
                let code = text_of(field("project")).to_uppercase();
                if !is_code(&code) {
                    return Err(bad(format!("bad project {}", field("project").map(|p| serde_json::to_string(p).unwrap_or_default()).unwrap_or_else(|| "undefined".into()))));
                }
                let kind = if field("type").and_then(Value::as_str) == Some("note") { 'N' } else { 'D' };
                let title = flat(&text_of(field("title")));
                if let Some(same) = self.entries(&code, kind).into_iter().find(|e| e.title == title) {
                    seeded.insert(key.clone(), Value::String(same.id));
                    save(&seeded);
                    return Ok(None);
                }
                let title_value = field("title").cloned();
                let or_title = |name: &str| field(name).cloned().or_else(|| title_value.clone());
                let entry = if kind == 'D' {
                    let replaces = field("replaces").filter(|v| truthy(v)).map(|r| {
                        let rk = js_string(r);
                        seeded.get(&rk).cloned().unwrap_or_else(|| r.clone())
                    });
                    self.add_decision(&code, &DecisionInput {
                        title: title_value.clone(),
                        decision: or_title("decision"),
                        why: Some(field("why").cloned().unwrap_or(Value::String(String::new()))),
                        decided_by: Some(field("decided_by").cloned().unwrap_or(Value::String("You".into()))),
                        added_by: SEED_AUTHOR.into(),
                        replaces,
                        links: item.get("links").cloned(),
                        date: item.get("date").cloned(),
                    })?
                } else {
                    self.add_note(&code, &NoteInput {
                        title: title_value.clone(),
                        body: or_title("body"),
                        author: Some(field("author").cloned().unwrap_or(Value::String("You".into()))),
                        added_by: SEED_AUTHOR.into(),
                        links: item.get("links").cloned(),
                        date: item.get("date").cloned(),
                        replaces: None,
                    })?
                };
                Ok(Some(entry))
            })();
            match result {
                Ok(None) => continue,
                Ok(Some(entry)) => {
                    seeded.insert(key, Value::String(entry.id.clone()));
                    added.push(entry);
                }
                Err(err) => {
                    eprintln!("[refs] seed {key} skipped: {}", err.message);
                    skipped.push(key);
                    continue;
                }
            }
            save(&seeded);
        }
        (added, skipped)
    }
}

/// JavaScript truthiness of a JSON value.
fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|x| x != 0.0 && !x.is_nan()),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

/// The one writer of the refs files: every write holds its lock from the read to the rename.
#[derive(Clone)]
pub struct RefsWriter {
    files: RefFiles,
    lock: Arc<Mutex<()>>,
}

/// A lesson's note, checked and given its id, not written yet. It holds the writer's lock, so no
/// other add can take its id; [`PreparedNote::commit`] writes it, dropping it writes nothing.
pub struct PreparedNote {
    pub id: String,
    code: String,
    draft: Draft,
    files: RefFiles,
    _guard: OwnedMutexGuard<()>,
}

impl PreparedNote {
    /// Writes the note under the id it was given. Refuses only when a hand edit took that id
    /// meanwhile, rather than write a note under an id nobody was told.
    pub fn commit(self) -> Result<Entry> {
        let text = read_text(&self.files.file(&self.code, 'N')?);
        if format!("{}-N{}", self.code, self.files.next_number(&self.code, 'N', &text)) != self.id {
            return Err(RefError::new(500, format!("{} was taken before the note was written.", self.id)));
        }
        self.files.append(&self.code, &self.draft, None)
    }
}

impl RefsWriter {
    /// The writer for `<data dir>/projects`.
    pub fn new(root: impl Into<PathBuf>) -> Self { Self { files: RefFiles::new(root), lock: Arc::new(Mutex::new(())) } }

    /// The files, for reads (each write replaces a file whole, so a read never sees half of one).
    pub fn files(&self) -> &RefFiles { &self.files }

    pub async fn add_note(&self, code: &str, input: &NoteInput) -> Result<Entry> {
        let _guard = self.lock.lock().await;
        self.files.add_note(code, input)
    }

    pub async fn add_decision(&self, code: &str, input: &DecisionInput) -> Result<Entry> {
        let _guard = self.lock.lock().await;
        self.files.add_decision(code, input)
    }

    /// prepareNote: check a note and tell the id it will get, writing nothing. For a note that may
    /// only exist once something else succeeded (a lesson, once its message is sent).
    pub async fn prepare_note(&self, code: &str, input: &NoteInput) -> Result<PreparedNote> {
        let draft = note_draft(code, input)?;
        let guard = self.lock.clone().lock_owned().await;
        let text = read_text(&self.files.file(code, 'N')?);
        let id = format!("{code}-N{}", self.files.next_number(code, 'N', &text));
        Ok(PreparedNote { id, code: code.into(), draft, files: self.files.clone(), _guard: guard })
    }

    pub async fn record_project(&self, code: &str, name: &str, path: &str) -> Result<()> {
        let _guard = self.lock.lock().await;
        self.files.record_project(code, name, path)
    }

    /// Applies seed.json (seed): the entries added, and the keys skipped.
    pub async fn seed(&self) -> (Vec<Entry>, Vec<String>) {
        let _guard = self.lock.lock().await;
        self.files.seed()
    }

    /// What the manager's start does with the refs (init): record the project each code's folder
    /// belongs to where none is recorded yet (`(code, name, path)` in Store order), then apply
    /// seed.json. For the core's start, before it serves: None when a write is already running.
    pub fn start(&self, projects: &[(String, String, String)]) -> Option<(Vec<Entry>, Vec<String>)> {
        let _guard = self.lock.try_lock().ok()?;
        for (code, name, path) in projects {
            if self.files.project_info(code).is_none() {
                if let Err(err) = self.files.record_project(code, name, path) {
                    eprintln!("[refs] could not record {code}: {err}");
                }
            }
        }
        Some(self.files.seed())
    }
}

/// deriveCode: a permanent code for a project. The user's choice in codes.json (by folder or name),
/// the code of a folder made for the same path before, or one derived from its name; never ALL and
/// never one taken. Err when every candidate is taken.
pub fn derive_code(name: &str, path: &str, taken: &std::collections::HashSet<String>, files: Option<&RefFiles>) -> std::result::Result<String, String> {
    let free = |code: &str| is_code(code) && code != ALL_CODE && !taken.contains(code);
    let preferred = files.map(RefFiles::preferred_codes).unwrap_or_default();
    let pick = |key: &str| preferred.get(key).and_then(Value::as_str).map(str::to_owned);
    let folder = Path::new(path).file_name().map(|f| f.to_string_lossy().to_lowercase()).unwrap_or_default();
    if let Some(known) = pick(&folder).or_else(|| pick(&name.to_lowercase())).filter(|k| free(k)) {
        return Ok(known);
    }
    let folders = files.map(RefFiles::codes).unwrap_or_default();
    let info_path = |code: &str| files.and_then(|f| f.project_info(code)).and_then(|i| i.get("path").and_then(Value::as_str).map(str::to_owned));
    if let Some(mine) = folders.iter().find(|c| free(c) && info_path(c).as_deref() == Some(path)) {
        return Ok(mine.clone());
    }
    let blocked = |code: &str| !free(code) || (folders.iter().any(|c| c == code) && info_path(code).as_deref() != Some(path));
    // name.replace(/([a-z])([A-Z])/g, '$1 $2').toUpperCase().split(/[^A-Z0-9]+/), words starting with a letter.
    let mut spaced = String::new();
    let mut prev: Option<char> = None;
    for c in name.chars() {
        if prev.is_some_and(|p| p.is_ascii_lowercase()) && c.is_ascii_uppercase() { spaced.push(' '); }
        spaced.push(c);
        prev = Some(c);
    }
    let upper = spaced.to_uppercase();
    let words: Vec<&str> = upper.split(|c: char| !(c.is_ascii_uppercase() || c.is_ascii_digit())).filter(|w| w.starts_with(|c: char| c.is_ascii_uppercase())).collect();
    let letters: String = words.concat();
    let pad = |s: String| format!("{s:X<3}");
    let mut candidates: Vec<String> = Vec::new();
    if words.len() >= 3 { candidates.push(words[..3].iter().map(|w| &w[..1]).collect()); }
    if words.len() == 2 { candidates.push(pad(format!("{}{}", &words[0][..1], &words[1][..words[1].len().min(2)]))); }
    if letters.len() >= 3 { candidates.push(letters[..3].to_owned()); }
    let base: String = if letters.is_empty() { "PRJ".into() } else { candidates.first().cloned().unwrap_or_else(|| pad(letters.clone()))[..3].to_owned() };
    candidates.push(base.clone());
    for i in 2..letters.len() { candidates.push(format!("{}{}", &base[..2], &letters[i..i + 1])); }
    if let Some(code) = candidates.into_iter().find(|c| !blocked(c)) { return Ok(code); }
    (2..1000).map(|n| format!("{base}{n}")).find(|c| !blocked(c)).ok_or_else(|| "No free project code.".into())
}

/// A lesson's title, from its text: the first sentence, cut at 100 (prepareLesson).
pub fn lesson_title(text: &str) -> String {
    let flat = trim(&super::WS.replace_all(text, " ")).to_owned();
    // split(/(?<=[.!?])\s/)[0]: up to the first space after a full stop, ! or ?.
    let bytes = flat.as_bytes();
    let first = (1..bytes.len()).find(|&i| bytes[i] == b' ' && matches!(bytes[i - 1], b'.' | b'!' | b'?')).map_or(flat.as_str(), |i| &flat[..i]);
    if len(first) > 100 {
        format!("{}...", slice_lossy(first, 97).trim_end_matches(super::space))
    } else {
        first.to_owned()
    }
}

#[cfg(test)]
#[path = "writer_tests.rs"]
mod tests;
