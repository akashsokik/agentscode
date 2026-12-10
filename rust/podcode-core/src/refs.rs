//! The project notes and decisions as server/projectRefs.ts and notesApi.ts read them (ACH-265).
//! The family's reads return None for unrepresentable JS string slices and uncertain inputs, for
//! the TS hand-back. Under core=rust the writer ([`writer`], ACH-309) is the only one that writes
//! them; it reads with [`parse_lossy`], which never hands back.
pub mod prompt;
pub mod writer;

use regex::Regex;
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::Path,
    sync::LazyLock,
};

// ECMAScript whitespace, deliberately not Rust/Unicode's (which includes U+0085).
const SPACE: &str = r"[\t\n\x0b\x0c\r \u{00a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]";
/// JavaScript's `.`: anything but a line terminator (Rust's excludes only `\n`).
const DOT: &str = r"[^\n\r\u{2028}\u{2029}]";
static WS: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!("{SPACE}+")).unwrap());
static HEADING: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r"^##{SPACE}+([A-Z][A-Z0-9]{{1,5}})-([DN])([0-9]{{1,6}}){SPACE}+([^{}]{DOT}*?){SPACE}*$",
        &SPACE[1..SPACE.len() - 1]
    ))
    .unwrap()
});
static FIELD: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(r"^-{SPACE}*((?i-u:decided by|author|added by|date|why|status|links)){SPACE}*:{SPACE}*({DOT}*?){SPACE}*$")).unwrap()
});
static REPLACED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(r"^(?i-u:(?:replaced|outdated) by){SPACE}+((?i-u:[a-z][a-z0-9]{{1,5}}-[dn][0-9]{{1,6}}))(?-u:\b)")).unwrap()
});
static ID: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^([A-Za-z][A-Za-z0-9]{1,5})-([DNdn])([0-9]{1,6})$").unwrap());

pub fn space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200a}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202f}'
                | '\u{205f}'
                | '\u{3000}'
                | '\u{feff}'
    )
}
pub fn trim(s: &str) -> &str {
    s.trim_matches(space)
}
fn flat(s: &str) -> String {
    WS.replace_all(trim(s), " ").into_owned()
}
fn slice(s: &str, start: usize, end: usize) -> Option<String> {
    String::from_utf16(
        &s.encode_utf16()
            .skip(start)
            .take(end.saturating_sub(start))
            .collect::<Vec<_>>(),
    )
    .ok()
}
/// `s.slice(0, end)` in UTF-16 units, a cut surrogate pair's first half written as U+FFFD (as
/// JavaScript encodes a lone surrogate to UTF-8).
pub fn slice_lossy(s: &str, end: usize) -> String {
    let mut out = String::new();
    let mut units = 0;
    for c in s.chars() {
        let n = c.len_utf16();
        if units + n > end {
            if units < end {
                out.push('\u{FFFD}');
            }
            break;
        }
        out.push(c);
        units += n;
    }
    out
}
fn len(s: &str) -> usize {
    s.encode_utf16().count()
}
pub fn is_code(s: &str) -> bool {
    (2..=6).contains(&s.len())
        && s.as_bytes()[0].is_ascii_uppercase()
        && s.bytes()
            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
}
pub fn id(raw: &str) -> Option<(String, String, char)> {
    let m = ID.captures(trim(raw))?;
    let n = m[3].parse::<u32>().ok().filter(|n| *n > 0)?;
    let code = m[1].to_ascii_uppercase();
    let kind = m[2].chars().next()?.to_ascii_uppercase();
    Some((format!("{code}-{kind}{n}"), code, kind))
}

#[derive(Clone, Debug, Serialize)]
pub struct Entry {
    pub id: String,
    pub code: String,
    pub kind: char,
    pub num: u32,
    pub title: String,
    pub by: String,
    pub date: String,
    pub why: String,
    pub status: String,
    #[serde(rename = "replacedBy", skip_serializing_if = "Option::is_none")]
    pub replaced_by: Option<String>,
    #[serde(rename = "addedBy", skip_serializing_if = "Option::is_none")]
    pub added_by: Option<String>,
    pub links: Vec<String>,
    pub body: String,
}
impl Entry {
    /// isCurrent: a decision in force, or a note nothing has outdated.
    pub fn current(&self) -> bool {
        self.replaced_by.is_none()
            && if self.kind == 'D' {
                self.status.eq_ignore_ascii_case("active")
            } else {
                self.status.is_empty()
            }
    }
    fn tool_status(&self) -> &str {
        if self.current() {
            if self.kind == 'D' {
                "active"
            } else {
                "note"
            }
        } else {
            &self.status
        }
    }
    pub fn tool_view(&self) -> Value {
        let mut v = if self.kind == 'D' {
            json!({"id":self.id,"title":self.title,"decision":self.body,"why":self.why,"decided_by":self.by})
        } else {
            json!({"id":self.id,"title":self.title,"body":self.body,"author":self.by})
        };
        if let Some(by) = &self.added_by {
            v["added_by"] = json!(by);
        }
        v["date"] = json!(self.date);
        v["status"] = json!(self.tool_status());
        v["links"] = json!(self.links);
        v
    }
    fn hay(&self) -> String {
        [
            &self.id,
            &self.title,
            &self.body,
            &self.why,
            &self.by,
            &self.status,
        ]
        .into_iter()
        .map(String::as_str)
        .chain(self.links.iter().map(String::as_str))
        .collect::<Vec<_>>()
        .join("\n")
        .to_lowercase()
    }
    fn summary(&self, replaces: &HashMap<String, String>, counts: &Value) -> Option<Value> {
        let clean: String = self
            .body
            .chars()
            .filter(|c| !"#*_`>".contains(*c))
            .collect();
        let mut gist = flat(&clean);
        if len(&gist) > 180 {
            gist = slice(&gist, 0, 177)?;
            if let Some(at) = gist.rfind(' ') {
                gist.truncate(at);
            }
            gist.push_str("...");
        }
        let mut v = json!({"id":self.id,"code":self.code,"kind":self.kind.to_string(),"num":self.num,"title":self.title,
            "state":if self.current() { if self.kind == 'N' { "note" } else { "active" } } else { "replaced" },"status":self.status});
        if let Some(by) = &self.replaced_by {
            v["replacedBy"] = json!(by);
        }
        if let Some(old) = replaces.get(&self.id) {
            v["replaces"] = json!(old);
        }
        v["by"] = json!(self.by);
        if let Some(by) = &self.added_by {
            v["addedBy"] = json!(by);
        }
        v["date"] = json!(self.date);
        v["gist"] = json!(gist);
        v["mentions"] = json!(counts[&self.id].as_u64().unwrap_or(0));
        Some(v)
    }
}

pub fn parse(text: &str, code: &str, kind: char) -> Option<Vec<Entry>> {
    // Defer unusual hand edits to TS instead of risking a different reading.
    if text.contains(['\u{2028}', '\u{2029}']) {
        return None;
    }
    parse_in(text, code, kind, false)
}

/// parseRefs as the writer reads it (ACH-309): never None. A title cut inside a surrogate pair
/// ends in U+FFFD, as JavaScript writes and hashes the lone half.
pub fn parse_lossy(text: &str, code: &str, kind: char) -> Vec<Entry> {
    parse_in(text, code, kind, true).unwrap_or_default()
}

fn parse_in(text: &str, code: &str, kind: char, lossy: bool) -> Option<Vec<Entry>> {
    let mut entries = Vec::new();
    let mut ids = HashSet::new();
    let mut entry: Option<Entry> = None;
    let mut fields = false;
    let mut body = Vec::new();
    fn close(
        entry: &mut Option<Entry>,
        body: &mut Vec<String>,
        entries: &mut Vec<Entry>,
        ids: &mut HashSet<String>,
    ) {
        if let Some(mut e) = entry.take() {
            e.body = trim(&body.join("\n")).to_owned();
            ids.insert(e.id.clone());
            entries.push(e);
        }
        body.clear();
    }
    let text = text.replace("\r\n", "\n").replace('\r', "\n");
    for raw in text.split('\n') {
        if raw.starts_with("##") && !raw.starts_with("###") {
            close(&mut entry, &mut body, &mut entries, &mut ids);
            let Some(m) = HEADING.captures(raw) else {
                continue;
            };
            let num = m[3].parse::<u32>().ok()?;
            let eid = format!("{}-{}{num}", &m[1], &m[2]);
            if &m[1] != code || !m[2].starts_with(kind) || num == 0 || ids.contains(&eid) {
                continue;
            }
            entry = Some(Entry {
                id: eid,
                code: code.into(),
                kind,
                num,
                title: if lossy { slice_lossy(&flat(&m[4]), 120) } else { slice(&flat(&m[4]), 0, 120)? },
                by: String::new(),
                date: String::new(),
                why: String::new(),
                status: if kind == 'D' {
                    "active".into()
                } else {
                    String::new()
                },
                replaced_by: None,
                added_by: None,
                links: Vec::new(),
                body: String::new(),
            });
            fields = true;
            continue;
        }
        if raw.starts_with('#') && !raw.starts_with("##") {
            close(&mut entry, &mut body, &mut entries, &mut ids);
            continue;
        }
        let Some(e) = entry.as_mut() else { continue };
        if fields {
            if trim(raw).is_empty()
                && body.is_empty()
                && e.by.is_empty()
                && e.date.is_empty()
                && e.why.is_empty()
                && e.links.is_empty()
            {
                continue;
            }
            if let Some(m) = FIELD.captures(trim(raw)) {
                let v = flat(&m[2]);
                match m[1].to_ascii_lowercase().as_str() {
                    "author" | "decided by" => e.by = v,
                    "added by" => {
                        if !v.is_empty() {
                            e.added_by = Some(v);
                        }
                    }
                    "date" => e.date = v,
                    "why" => e.why = v,
                    "links" => {
                        e.links = v
                            .split(',')
                            .map(trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_owned)
                            .collect()
                    }
                    "status" => {
                        if !v.is_empty() {
                            e.status = v.clone();
                        }
                        if let Some(m) = REPLACED.captures(&v) {
                            e.replaced_by = Some(m[1].to_ascii_uppercase());
                        }
                    }
                    _ => unreachable!(),
                }
                continue;
            }
            fields = false;
        }
        body.push(raw.strip_prefix('\\').unwrap_or(raw).to_owned());
    }
    close(&mut entry, &mut body, &mut entries, &mut ids);
    Some(entries)
}

pub struct Reader {
    pub entries: Vec<Entry>,
    pub projects: Vec<Value>,
    pub folder_codes: Vec<String>,
}
impl Reader {
    pub fn load(root: &Path, live: &[Value]) -> Option<Self> {
        let mut folder_codes: Vec<_> = fs::read_dir(root)
            .ok()
            .into_iter()
            .flatten()
            .filter_map(Result::ok)
            .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
            .filter_map(|e| e.file_name().into_string().ok())
            .filter(|s| is_code(s))
            .collect();
        folder_codes.sort();
        let mut codes: Vec<String> = live
            .iter()
            .filter_map(|p| p["code"].as_str())
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .collect();
        codes.push("ALL".into());
        codes.extend(folder_codes.clone());
        let mut seen = HashSet::new();
        codes.retain(|s| seen.insert(s.clone()));
        let mut entries = Vec::new();
        let mut projects = Vec::new();
        for code in codes {
            if !is_code(&code) {
                return None;
            }
            let mut items = Vec::new();
            for (kind, file) in [('D', "decisions.md"), ('N', "notes.md")] {
                // No cache: a hand edit or TS append is visible on the next call.
                let bytes = fs::read(root.join(&code).join(file)).unwrap_or_default();
                let text = std::str::from_utf8(&bytes).ok()?;
                items.extend(parse(text, &code, kind)?);
            }
            let live_project = live.iter().find(|p| p["code"] == code);
            let info: Value = fs::read(root.join(&code).join("project.json"))
                .ok()
                .and_then(|b| serde_json::from_slice(&b).ok())
                .unwrap_or(Value::Null);
            let name = live_project.map(|p| p["name"].clone()).unwrap_or_else(|| {
                if code == "ALL" {
                    json!("All projects")
                } else {
                    info.get("name")
                        .filter(|v| !v.is_null())
                        .cloned()
                        .unwrap_or(json!(code))
                }
            });
            let mut p = json!({"code":code,"name":name});
            if let Some(live) = live_project {
                p["projectId"] = live["id"].clone();
            }
            p["decisions"] = json!(items
                .iter()
                .filter(|e| e.kind == 'D' && e.current())
                .count());
            p["notes"] = json!(items
                .iter()
                .filter(|e| e.kind == 'N' && e.current())
                .count());
            p["replaced"] = json!(items.iter().filter(|e| !e.current()).count());
            projects.push(p);
            entries.extend(items);
        }
        Some(Self {
            entries,
            projects,
            folder_codes,
        })
    }
    pub fn get(&self, raw: &str) -> Option<&Entry> {
        let (id, _, _) = id(raw)?;
        self.entries.iter().find(|e| e.id == id)
    }
    fn replaces<'a>(&self, entries: impl Iterator<Item = &'a Entry>) -> HashMap<String, String> {
        entries
            .filter_map(|e| e.replaced_by.as_ref().map(|r| (r.clone(), e.id.clone())))
            .collect()
    }
    pub fn index(&self, counts: &Value) -> Option<Value> {
        let replaces = self.replaces(self.entries.iter());
        let order: HashMap<_, _> = self
            .projects
            .iter()
            .enumerate()
            .map(|(i, p)| (p["code"].as_str().unwrap(), i))
            .collect();
        let mut entries: Vec<_> = self.entries.iter().collect();
        entries.sort_by(|a, b| {
            order[a.code.as_str()]
                .cmp(&order[b.code.as_str()])
                .then(a.kind.cmp(&b.kind))
                .then(b.num.cmp(&a.num))
        });
        Some(
            json!({"projects":self.projects,"entries":entries.into_iter().map(|e|e.summary(&replaces,counts)).collect::<Option<Vec<_>>>()?}),
        )
    }
    pub fn detail(&self, raw: &str, counts: &Value, citations: &Value) -> Option<Value> {
        let e = self.get(raw)?;
        let replaces = self.replaces(
            self.entries
                .iter()
                .filter(|v| v.code == e.code && v.kind == 'D'),
        );
        let mut v = e.summary(&replaces, counts)?;
        let mut commits = Vec::new();
        let mut related = Vec::new();
        let mut other = Vec::new();
        for raw in &e.links {
            let s = trim(raw);
            if s.is_empty() {
                continue;
            }
            if (7..=40).contains(&s.len())
                && s.bytes()
                    .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
                && s.bytes().any(|c| c.is_ascii_digit())
                && (s.len() == 40 || s.bytes().any(|c| (b'a'..=b'f').contains(&c)))
            {
                commits.push(s.to_owned());
            } else if id(s).is_some_and(|(id, _, _)| id == s.to_ascii_uppercase()) {
                related.push(s.to_ascii_uppercase());
            } else {
                other.push(s.to_owned());
            }
        }
        v["body"] = json!(e.body);
        v["why"] = json!(e.why);
        v["links"] = json!(e.links);
        v["commits"] = json!(commits);
        v["related"] = json!(related);
        v["otherLinks"] = json!(other);
        v["citations"] = citations.clone();
        Some(v)
    }
    pub fn tool_search(&self, query: &str, code: Option<&str>) -> Option<Value> {
        let words = words(query, usize::MAX);
        if words.is_empty() {
            return None;
        }
        let mut entries: Vec<_> = self
            .entries
            .iter()
            .filter(|e| {
                code.map_or_else(|| self.folder_codes.contains(&e.code), |c| e.code == c)
                    && words.iter().all(|w| e.hay().contains(w))
            })
            .collect();
        if entries.iter().any(|e| !sortable_date(&e.date)) {
            return None;
        }
        // TS enumerates folder codes, D then N, before its stable date/number sort.
        entries.sort_by(|a, b| a.code.cmp(&b.code).then(a.kind.cmp(&b.kind)));
        entries.sort_by(|a, b| b.date.cmp(&a.date).then(b.num.cmp(&a.num)));
        Some(json!({"results":entries.into_iter().take(20).map(|e| {
            let s=flat(&e.body); let snippet=if len(&s)>200 { format!("{}...",slice(&s,0,199)?) } else {s};
            Some(json!({"id":e.id,"title":e.title,"status":e.tool_status(),"date":e.date,"snippet":snippet}))
        }).collect::<Option<Vec<_>>>()?}))
    }
    pub fn search(&self, query: &str, code: Option<&str>, counts: &Value) -> Option<Value> {
        let words = words(query, 12);
        if words.is_empty() {
            return Some(json!({"hits":[]}));
        }
        if code.is_some_and(|c| !is_code(c)) {
            return None;
        }
        let replaces = self.replaces(self.entries.iter());
        let mut hits = Vec::new();
        for e in &self.entries {
            if code.is_some_and(|c| c != e.code) || !words.iter().all(|w| e.hay().contains(w)) {
                continue;
            }
            if !sortable_date(&e.date) {
                return None;
            }
            let (field, line, rank) = if words.iter().any(|w| e.title.to_lowercase().contains(w)) {
                ("title", None, 0)
            } else if let Some(line) = source_line(&e.body, &words)? {
                ("body", Some(line), 1)
            } else if let Some(line) = source_line(&e.why, &words)? {
                ("why", Some(line), 1)
            } else {
                ("other", None, 2)
            };
            let mut hit = json!({"entry":e.summary(&replaces,counts)?,"field":field});
            if let Some(line) = line {
                hit["line"] = json!(line);
            }
            hits.push((rank, e, hit));
        }
        hits.sort_by(|a, b| {
            a.0.cmp(&b.0)
                .then(b.1.date.cmp(&a.1.date))
                .then(b.1.num.cmp(&a.1.num))
        });
        Some(json!({"hits":hits.into_iter().take(60).map(|(_,_,v)|v).collect::<Vec<_>>()}))
    }
}
fn words(s: &str, limit: usize) -> Vec<String> {
    flat(&s.to_lowercase())
        .split(' ')
        .filter(|s| !s.is_empty())
        .take(limit)
        .map(str::to_owned)
        .collect()
}
fn sortable_date(s: &str) -> bool {
    s.is_empty()
        || (s.len() == 10
            && s.bytes().enumerate().all(|(i, c)| {
                if i == 4 || i == 7 {
                    c == b'-'
                } else {
                    c.is_ascii_digit()
                }
            }))
}
fn source_line(text: &str, words: &[String]) -> Option<Option<String>> {
    let lower = text.to_lowercase();
    // JS indexes its lowercase copy in UTF-16. Case expansion can change offsets; hand it back.
    if len(&lower) != len(text) {
        return None;
    }
    let Some(at) = words
        .iter()
        .filter_map(|w| lower.find(w).map(|i| len(&lower[..i])))
        .min()
    else {
        return Some(None);
    };
    let units: Vec<_> = text.encode_utf16().collect();
    let line_start = units[..at]
        .iter()
        .rposition(|c| *c == 10)
        .map_or(0, |i| i + 1);
    let line_end = units[at..]
        .iter()
        .position(|c| *c == 10)
        .map_or(units.len(), |i| at + i);
    let (mut start, mut end) = (line_start, line_end);
    if end - start > 90 {
        start = line_start.max(at.saturating_sub(30));
        end = line_end.min(start + 90);
        if start > line_start {
            if let Some(space) = units[start..]
                .iter()
                .position(|c| *c == 32)
                .map(|i| start + i)
                .filter(|i| *i < at)
            {
                start = space + 1;
            }
        }
        if end < line_end {
            if let Some(space) = units[..=end]
                .iter()
                .rposition(|c| *c == 32)
                .filter(|i| *i > at)
            {
                end = space;
            }
        }
    }
    Some(Some(format!(
        "{}{}{}",
        if start > line_start { "..." } else { "" },
        flat(&slice(text, start, end)?),
        if end < line_end { "..." } else { "" }
    )))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reads_the_typescript_parser_fixtures() {
        let fixtures: Value =
            serde_json::from_str(include_str!("../../../tests/fixtures/refs-parity.json")).unwrap();
        for case in fixtures.as_array().unwrap() {
            let entries = parse(
                case["text"].as_str().unwrap(),
                case["code"].as_str().unwrap(),
                case["kind"].as_str().unwrap().chars().next().unwrap(),
            )
            .unwrap();
            assert_eq!(
                serde_json::to_value(&entries).unwrap(),
                case["entries"],
                "{}",
                case["name"]
            );
        }
    }
    #[test]
    fn ids_and_unsafe_js_slices() {
        assert_eq!(id("  acm-d0007 ").unwrap().0, "ACM-D7");
        for bad in ["A-D7", "ACM-D0", "ACM-X1", "../ACM-D7", "ACM-D1234567"] {
            assert!(id(bad).is_none());
        }
        assert!(parse(&format!("## ACM-D1 {}𐐀", "a".repeat(119)), "ACM", 'D').is_none());
        assert!(parse("## ACM-D1 x\u{2028}y", "ACM", 'D').is_none());
    }
}
