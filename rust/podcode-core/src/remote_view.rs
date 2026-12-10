//! How a paired machine's objects look on this one, how its agents' mail is framed, and the LAN
//! messages between the server and the desktop app (R12c, ACH-330). Library only: nothing is
//! registered on a route yet. A port of:
//!
//! - server/machineView.ts: namespaced ids (`<machineId>--<id>`), the remote* views, stripPrefix;
//! - shared/machines.ts (remoteId, splitRemoteId) and shared/machineName.ts (friendlyMachineName);
//! - server/remoteServer.ts: remoteMessageInput (a device's agent's message, checked as strictly as
//!   zod checks it), frameRemoteMessage and conversationCapRefusal (ACH-105, ACH-D128, ACH-D134);
//! - server/lanProtocol.ts: LanMachine, LanRequest and LanReply.
//!
//! Byte parity: testdata/remote-view/cases.json is TypeScript's own output (oracle.mjs), and the
//! tests below must produce the same JSON text, with no exception: where the 120-unit cut of a
//! sender's name would split an emoji, both sides drop it whole (sliceUnits in shared/clip.ts, ACH-337).

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::sync::LazyLock;

// ---- ids ----------------------------------------------------------------------------------------

/** A machine's id for one of its own objects: `<machineId>--<id>`. */
pub fn remote_id(machine_id: &str, id: &str) -> String {
    format!("{machine_id}--{id}")
}

/// The machine and the other machine's own id, or None for a local id (shared/machines.ts).
pub fn split_remote_id(id: &str) -> Option<(String, String)> {
    static NAMESPACED: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?s)^(mach_[0-9a-f]{8})--(.+)$").unwrap());
    NAMESPACED
        .captures(id)
        .map(|c| (c[1].to_string(), c[2].to_string()))
}

/// JavaScript's `${value}` for the values an id field can hold.
fn js_string(value: Option<&Value>) -> String {
    match value {
        None => "undefined".to_string(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Null) => "null".to_string(),
        Some(other) => other.to_string(),
    }
}

/// Fields that always hold the id of an agent, project or conversation of the same machine.
const ID_FIELDS: [&str; 6] = [
    "agentId",
    "projectId",
    "fromAgentId",
    "toAgentId",
    "conversationId",
    "startedBy",
];
const ID_LIST_FIELDS: [&str; 2] = ["agentIds", "projectIds"];
/// Request body fields that name an object by id (machineView.ts BODY_ID_FIELDS).
pub const BODY_ID_FIELDS: [&str; 10] = [
    "id",
    "ids",
    "agentId",
    "agentIds",
    "projectId",
    "projectIds",
    "from",
    "fromAgentId",
    "toAgentId",
    "conversationId",
];

/// A non-empty string id, namespaced; anything else as it is.
fn ns(value: &Value, machine_id: &str) -> Value {
    match value {
        Value::String(s) if !s.is_empty() => Value::String(remote_id(machine_id, s)),
        other => other.clone(),
    }
}

/// Namespace every id field (ID_FIELDS, ID_LIST_FIELDS, laneOwners' values), at any depth.
pub fn namespace_ids(value: &Value, machine_id: &str) -> Value {
    match value {
        Value::Array(items) => {
            Value::Array(items.iter().map(|v| namespace_ids(v, machine_id)).collect())
        }
        Value::Object(map) => {
            let mut out = Map::new();
            for (key, inner) in map {
                let next = if ID_FIELDS.contains(&key.as_str()) {
                    ns(inner, machine_id)
                } else if ID_LIST_FIELDS.contains(&key.as_str()) && inner.is_array() {
                    Value::Array(
                        inner
                            .as_array()
                            .unwrap()
                            .iter()
                            .map(|v| ns(v, machine_id))
                            .collect(),
                    )
                } else if key == "laneOwners" && inner.is_object() {
                    Value::Object(
                        inner
                            .as_object()
                            .unwrap()
                            .iter()
                            .map(|(k, id)| (k.clone(), ns(id, machine_id)))
                            .collect(),
                    )
                } else {
                    namespace_ids(inner, machine_id)
                };
                out.insert(key.clone(), next);
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

/// `{ ...namespaceIds(value), id: remoteId(machine, value.id), [extra...] }`: a key that is already
/// there keeps its place, a new one goes last (serde_json keeps insertion order).
fn spread(value: &Value, machine_id: &str, extra: &[(&str, Value)]) -> Value {
    let mut out = match namespace_ids(value, machine_id) {
        Value::Object(map) => map,
        _ => Map::new(),
    };
    let id = remote_id(machine_id, &js_string(value.get("id")));
    out.insert("id".to_string(), Value::String(id));
    for (key, v) in extra {
        out.insert((*key).to_string(), v.clone());
    }
    Value::Object(out)
}

/// An agent of a paired machine, as this one lists it, tagged with its machine (`{ id, name }`).
pub fn remote_agent(agent: &Value, machine: &Value) -> Value {
    spread(
        agent,
        &js_string(machine.get("id")),
        &[("machine", machine.clone())],
    )
}
/// A project of a paired machine, tagged with its machine.
pub fn remote_project(project: &Value, machine: &Value) -> Value {
    spread(
        project,
        &js_string(machine.get("id")),
        &[("machine", machine.clone())],
    )
}
/// A terminal of a paired machine, tagged with its machine.
pub fn remote_terminal(terminal: &Value, machine: &Value) -> Value {
    spread(
        terminal,
        &js_string(machine.get("id")),
        &[("machine", machine.clone())],
    )
}
/// A paired machine's agent browser tab (ACH-96): its id and its agent's namespaced; who took it
/// over there is not this machine's to know (`takenBy` dropped).
pub fn remote_browser_tab(tab: &Value, machine_id: &str) -> Value {
    let mut out = tab.as_object().cloned().unwrap_or_default();
    out.shift_remove("takenBy");
    out.insert(
        "id".to_string(),
        Value::String(remote_id(machine_id, &js_string(tab.get("id")))),
    );
    let agent = match tab.get("agentId") {
        Some(Value::String(s)) if !s.is_empty() => Value::String(remote_id(machine_id, s)),
        Some(Value::Bool(true)) => Value::String(remote_id(machine_id, "true")),
        Some(Value::Number(n)) if n.as_f64() != Some(0.0) => {
            Value::String(remote_id(machine_id, &n.to_string()))
        }
        Some(v @ (Value::Array(_) | Value::Object(_))) => {
            Value::String(remote_id(machine_id, &js_string(Some(v))))
        }
        _ => Value::Null,
    };
    out.insert("agentId".to_string(), agent);
    Value::Object(out)
}
pub fn remote_approval(approval: &Value, machine_id: &str) -> Value {
    spread(approval, machine_id, &[])
}
pub fn remote_conversation(conversation: &Value, machine_id: &str) -> Value {
    spread(conversation, machine_id, &[])
}
pub fn remote_entry(entry: &Value, machine_id: &str) -> Value {
    namespace_ids(entry, machine_id)
}
pub fn remote_message(message: &Value, machine_id: &str) -> Value {
    namespace_ids(message, machine_id)
}

/// Remove this machine's prefix from id fields (BODY_ID_FIELDS) at any depth of a request body.
pub fn strip_prefix(value: &Value, machine_id: &str) -> Value {
    let prefix = format!("{machine_id}--");
    let strip = |v: &Value| match v {
        Value::String(s) if s.starts_with(&prefix) => Value::String(s[prefix.len()..].to_string()),
        other => other.clone(),
    };
    fn walk(v: &Value, strip: &dyn Fn(&Value) -> Value) -> Value {
        match v {
            Value::Array(items) => Value::Array(items.iter().map(|i| walk(i, strip)).collect()),
            Value::Object(map) => Value::Object(
                map.iter()
                    .map(|(key, inner)| {
                        let next = if BODY_ID_FIELDS.contains(&key.as_str()) {
                            match inner {
                                Value::Array(items) => {
                                    Value::Array(items.iter().map(strip).collect())
                                }
                                other => strip(other),
                            }
                        } else {
                            walk(inner, strip)
                        };
                        (key.clone(), next)
                    })
                    .collect(),
            ),
            other => other.clone(),
        }
    }
    walk(value, &strip)
}

// ---- JavaScript string rules ---------------------------------------------------------------------

/// JavaScript's WhiteSpace and LineTerminator (what `trim()` and `\s` mean): not U+0085, but U+FEFF.
fn js_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\u{0B}' | '\u{0C}' | ' ' | '\u{A0}' | '\u{FEFF}' | '\u{1680}' | '\u{2000}'
            ..='\u{200A}'
                | '\u{202F}'
                | '\u{205F}'
                | '\u{3000}'
                | '\n'
                | '\r'
                | '\u{2028}'
                | '\u{2029}'
    )
}
fn js_trim(s: &str) -> &str {
    s.trim_matches(js_space)
}
/// A string's length as JavaScript counts it: UTF-16 code units.
#[cfg(test)]
fn js_len(s: &str) -> usize {
    s.encode_utf16().count()
}
/// `s.slice(0, units)` by UTF-16 units, backing off one unit rather than splitting a surrogate pair.
fn js_slice(s: &str, units: usize) -> String {
    let mut out = String::new();
    let mut used = 0;
    for c in s.chars() {
        let n = c.len_utf16();
        if used + n > units {
            break;
        }
        out.push(c);
        used += n;
    }
    out
}

/// What a paired machine is called on screen (ACH-D135): "Office-Mac-mini.local" shows as "Office
/// Mac mini" (".local" dropped, hyphens to spaces), keeping a " (address)" suffix. Display only.
pub fn friendly_machine_name(name: &str) -> String {
    // JavaScript's `.` (no line terminators) and `\s`, spelled out for the Rust regex.
    static HOST: LazyLock<Regex> = LazyLock::new(|| {
        let dot = r"[^\n\r\u{2028}\u{2029}]";
        let ws = r"[\t\x0B\x0C \u{A0}\u{FEFF}\u{1680}\u{2000}-\u{200A}\u{202F}\u{205F}\u{3000}\n\r\u{2028}\u{2029}]";
        Regex::new(&format!(r"^({dot}*?)(?i:\.local)({ws}*\([^()]*\))?$")).unwrap()
    });
    let raw = js_trim(name);
    let Some(host) = HOST.captures(raw) else {
        return raw.to_string();
    };
    let mut friendly = String::new();
    let mut pending_space = false;
    for c in host[1].chars() {
        // replace(/-+/g, ' ') then replace(/\s+/g, ' '): every run of hyphens or spaces is one space.
        if c == '-' || js_space(c) {
            pending_space = true;
        } else {
            if pending_space {
                friendly.push(' ');
            }
            pending_space = false;
            friendly.push(c);
        }
    }
    if pending_space {
        friendly.push(' ');
    }
    let friendly = js_trim(&friendly).to_string();
    if friendly.is_empty() {
        return raw.to_string();
    }
    match host.get(2) {
        Some(suffix) if !suffix.as_str().is_empty() => {
            format!("{friendly} {}", js_trim(suffix.as_str()))
        }
        _ => friendly,
    }
}

// ---- a device's agent's message (remoteServer.ts remoteMessageInput) -----------------------------

/// The 400 text the route sends for any message that fails the check.
pub const MESSAGE_REFUSAL: &str = "Send a message id, the sending and receiving agents, 1 to 10,000 characters of text and whether it expects a reply, within the tool limits.";

/// A string field: `trim` as zod's `.trim()`, then its length checked as zod 4 counts it: in
/// Unicode code points, not UTF-16 units (zod/v4/core/checks.js, $ZodCheckMaxLength).
fn string_field(value: Option<&Value>, trim: bool, min: usize, max: usize) -> Option<String> {
    let s = value?.as_str()?;
    let s = if trim { js_trim(s) } else { s };
    let n = s.chars().count();
    (n >= min && n <= max).then(|| s.to_string())
}
/// An object with only `allowed` keys (zod `.strict()`).
fn strict_object<'a>(value: &'a Value, allowed: &[&str]) -> Option<&'a Map<String, Value>> {
    let map = value.as_object()?;
    map.keys()
        .all(|k| allowed.contains(&k.as_str()))
        .then_some(map)
}
fn one_of(value: Option<&Value>, options: &[&str]) -> Option<String> {
    let s = value?.as_str()?;
    options.contains(&s).then(|| s.to_string())
}

/// Checks a message as zod's remoteMessageInput does and returns zod's output: keys in the
/// schema's order, trimmed where the schema trims. None when zod would refuse it.
pub fn parse_remote_message(input: &Value) -> Option<Value> {
    const TOP: [&str; 10] = [
        "id",
        "fromAgentId",
        "fromName",
        "toAgentId",
        "text",
        "expectsReply",
        "replyTo",
        "delegation",
        "report",
        "",
    ];
    static ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_-]{1,100}$").unwrap());
    let map = strict_object(input, &TOP[..9])?;
    let mut out = Map::new();
    let id = map.get("id")?.as_str()?;
    if !ID.is_match(id) {
        return None;
    }
    out.insert("id".into(), Value::String(id.into()));
    out.insert(
        "fromAgentId".into(),
        Value::String(string_field(map.get("fromAgentId"), false, 1, 100)?),
    );
    out.insert(
        "fromName".into(),
        Value::String(string_field(map.get("fromName"), true, 1, 80)?),
    );
    out.insert(
        "toAgentId".into(),
        Value::String(string_field(map.get("toAgentId"), false, 1, 100)?),
    );
    out.insert(
        "text".into(),
        Value::String(string_field(map.get("text"), true, 1, 10_000)?),
    );
    out.insert(
        "expectsReply".into(),
        Value::Bool(map.get("expectsReply")?.as_bool()?),
    );
    if map.contains_key("replyTo") {
        out.insert(
            "replyTo".into(),
            Value::String(string_field(map.get("replyTo"), false, 1, 100)?),
        );
    }
    if let Some(d) = map.get("delegation") {
        let d = strict_object(
            d,
            &[
                "kind",
                "task",
                "acceptanceCriteria",
                "context",
                "project",
                "issue",
            ],
        )?;
        let mut o = Map::new();
        o.insert(
            "kind".into(),
            Value::String(one_of(
                d.get("kind"),
                &["implementation", "testing", "validation", "review"],
            )?),
        );
        o.insert(
            "task".into(),
            Value::String(string_field(d.get("task"), true, 1, 1000)?),
        );
        o.insert(
            "acceptanceCriteria".into(),
            Value::String(string_field(d.get("acceptanceCriteria"), true, 1, 3000)?),
        );
        if d.contains_key("context") {
            o.insert(
                "context".into(),
                Value::String(string_field(d.get("context"), true, 0, 3000)?),
            );
        }
        if d.contains_key("project") {
            o.insert(
                "project".into(),
                Value::String(string_field(d.get("project"), false, 0, 200)?),
            );
        }
        if let Some(issue) = d.get("issue") {
            let i = strict_object(issue, &["id", "key", "title"])?;
            let mut io = Map::new();
            io.insert(
                "id".into(),
                Value::String(string_field(i.get("id"), false, 0, 100)?),
            );
            io.insert(
                "key".into(),
                Value::String(string_field(i.get("key"), false, 0, 40)?),
            );
            io.insert(
                "title".into(),
                Value::String(string_field(i.get("title"), false, 0, 500)?),
            );
            o.insert("issue".into(), Value::Object(io));
        }
        out.insert("delegation".into(), Value::Object(o));
    }
    if let Some(r) = map.get("report") {
        let r = strict_object(r, &["outcome", "summary", "evidence", "lesson"])?;
        let mut o = Map::new();
        o.insert(
            "outcome".into(),
            Value::String(one_of(
                r.get("outcome"),
                &["passed", "failed", "blocked", "done"],
            )?),
        );
        o.insert(
            "summary".into(),
            Value::String(string_field(r.get("summary"), true, 1, 2000)?),
        );
        o.insert(
            "evidence".into(),
            Value::String(string_field(r.get("evidence"), true, 1, 5000)?),
        );
        if let Some(lesson) = r.get("lesson") {
            let l = strict_object(lesson, &["id", "text"])?;
            let mut lo = Map::new();
            lo.insert(
                "id".into(),
                Value::String(string_field(l.get("id"), false, 0, 40)?),
            );
            lo.insert(
                "text".into(),
                Value::String(string_field(l.get("text"), false, 0, 1000)?),
            );
            o.insert("lesson".into(), Value::Object(lo));
        }
        out.insert("report".into(), Value::Object(o));
    }
    Some(Value::Object(out))
}

/// One of this machine's agents, as framing needs it.
#[derive(Debug, Clone, Deserialize)]
pub struct LocalAgent {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub role: Option<String>,
}

/// The message as this machine keeps it (remoteServer.ts frameRemoteMessage), from a checked one
/// (parse_remote_message): `{ ok: true, message }`, or the SuperAgent refusal as
/// `{ ok: false, status: 403, code, message }`.
pub fn frame_remote_message(input: &Value, agents: &[LocalAgent], device_name: &str) -> Value {
    let mut rest = input.as_object().cloned().unwrap_or_default();
    let delegation = rest.shift_remove("delegation");
    let to = rest
        .get("toAgentId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if agents
        .iter()
        .any(|a| a.id == to && a.role.as_deref() == Some("super"))
    {
        return serde_json::json!({ "ok": false, "status": 403, "code": "super-not-allowed", "message": "The SuperAgent takes messages only from agents on its own machine." });
    }
    let from_name = rest
        .get("fromName")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let lower = from_name.to_lowercase();
    let clash = agents.iter().any(|a| a.name.to_lowercase() == lower);
    let from_name = if clash {
        js_slice(
            &format!("{from_name} ({})", friendly_machine_name(device_name)),
            120,
        )
    } else {
        from_name
    };
    rest.insert("fromName".into(), Value::String(from_name));
    if let Some(Value::Object(d)) = delegation {
        let mut o = Map::new();
        for key in ["kind", "task", "acceptanceCriteria"] {
            o.insert(key.into(), d.get(key).cloned().unwrap_or(Value::Null));
        }
        if let Some(Value::String(c)) = d.get("context") {
            if !c.is_empty() {
                o.insert("context".into(), Value::String(c.clone()));
            }
        }
        rest.insert("delegation".into(), Value::Object(o));
    }
    serde_json::json!({ "ok": true, "message": Value::Object(rest) })
}

/// The cap on new conversations from one device (ACH-105): None when one more may start, else the
/// seconds to wait and the refusal text. `recent` is already cut to the window.
pub fn conversation_cap_refusal(
    recent: &[f64],
    now: f64,
    max: usize,
    window_ms: f64,
) -> Option<(i64, String)> {
    if recent.len() < max {
        return None;
    }
    let wait = (((recent[0] + window_ms - now) / 1000.0).ceil() as i64).max(1);
    // Math.round: halves go up.
    let minutes = ((window_ms / 60_000.0 + 0.5).floor() as i64).max(1);
    let every = if minutes == 1 {
        "minute".to_string()
    } else {
        format!("{minutes} minutes")
    };
    Some((
        wait,
        format!("Too many new conversations from that machine's agents: at most {max} every {every}. Answers still go through. Try again in {wait} s."),
    ))
}

// ---- LAN messages (server/lanProtocol.ts) --------------------------------------------------------

/// The `type` every LAN message carries.
pub const LAN_MESSAGE: &str = "podcode:lan";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
enum LanType {
    #[serde(rename = "podcode:lan")]
    Lan,
}

/// A paired machine as the desktop app checks relays against.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LanMachine {
    pub id: String,
    pub host: String,
    pub port: u16,
    /// false once the machine refused this device (revoked): no relay to it is allowed.
    pub active: bool,
}

/// What the server asks the desktop app for.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "lowercase")]
pub enum LanOp {
    /// A relay to a paired machine, or for pairing with a link's address (`machine_id` None).
    Relay {
        id: String,
        #[serde(rename = "machineId")]
        machine_id: Option<String>,
        host: String,
        port: u16,
    },
    /// Close the pairing relay to this address.
    Done { host: String, port: u16 },
    /// The paired machines now.
    Machines { machines: Vec<LanMachine> },
    /// The Local Network check, run in the desktop app.
    Probe { id: String, fresh: bool },
}

/// A LAN request: `{ type: "podcode:lan", op, ... }`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LanRequest {
    #[serde(rename = "type")]
    kind: LanType,
    #[serde(flatten)]
    pub op: LanOp,
}

impl LanRequest {
    pub fn new(op: LanOp) -> Self {
        LanRequest {
            kind: LanType::Lan,
            op,
        }
    }
    pub fn decode(value: &Value) -> Result<Self, serde_json::Error> {
        Self::deserialize(value)
    }
    pub fn encode(&self) -> Value {
        serde_json::to_value(self).expect("a LAN request always encodes")
    }
}

/// The desktop app's answer to a request with an id.
#[derive(Debug, Clone, PartialEq)]
pub enum LanReply {
    /// `secret`: the relay's 32 bytes (base64url), which every connection to `port` must send first.
    Ok {
        id: String,
        port: Option<u16>,
        secret: Option<String>,
        status: Option<Value>,
    },
    /// `code`: the errno of a failed first connection, when there was one.
    Err {
        id: String,
        error: String,
        code: Option<String>,
    },
}

#[derive(Serialize, Deserialize)]
struct LanReplyOk {
    #[serde(rename = "type")]
    kind: LanType,
    id: String,
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    port: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    secret: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    status: Option<Value>,
}
#[derive(Serialize, Deserialize)]
struct LanReplyErr {
    #[serde(rename = "type")]
    kind: LanType,
    id: String,
    ok: bool,
    error: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    code: Option<String>,
}

impl LanReply {
    pub fn decode(value: &Value) -> Result<Self, String> {
        match value.get("ok") {
            Some(Value::Bool(true)) => {
                let r = LanReplyOk::deserialize(value).map_err(|e| e.to_string())?;
                Ok(LanReply::Ok {
                    id: r.id,
                    port: r.port,
                    secret: r.secret,
                    status: r.status,
                })
            }
            Some(Value::Bool(false)) => {
                let r = LanReplyErr::deserialize(value).map_err(|e| e.to_string())?;
                Ok(LanReply::Err {
                    id: r.id,
                    error: r.error,
                    code: r.code,
                })
            }
            _ => Err("a LAN reply needs ok: true or false".to_string()),
        }
    }
    pub fn encode(&self) -> Value {
        match self {
            LanReply::Ok {
                id,
                port,
                secret,
                status,
            } => serde_json::to_value(LanReplyOk {
                kind: LanType::Lan,
                id: id.clone(),
                ok: true,
                port: *port,
                secret: secret.clone(),
                status: status.clone(),
            }),
            LanReply::Err { id, error, code } => serde_json::to_value(LanReplyErr {
                kind: LanType::Lan,
                id: id.clone(),
                ok: false,
                error: error.clone(),
                code: code.clone(),
            }),
        }
        .expect("a LAN reply always encodes")
    }
}

#[cfg(test)]
mod tests {
    //! testdata/remote-view/cases.json is TypeScript's own output (oracle.mjs, which runs the real
    //! server/machineView.ts, shared/machines.ts, shared/machineName.ts and server/remoteServer.ts).
    use super::*;

    fn cases() -> Value {
        serde_json::from_str(include_str!("../testdata/remote-view/cases.json")).unwrap()
    }
    fn text(v: &Value) -> String {
        serde_json::to_string(v).unwrap()
    }

    #[test]
    fn body_id_fields_match_typescript() {
        let c = cases();
        let ts: Vec<&str> = c["bodyIdFields"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap())
            .collect();
        assert_eq!(ts, BODY_ID_FIELDS.to_vec());
    }

    #[test]
    fn namespacing_matches_typescript_byte_for_byte() {
        let c = cases();
        let all = c["namespace"].as_array().unwrap();
        assert!(all.len() >= 30);
        for case in all {
            let f = case["fn"].as_str().unwrap();
            let a = case["args"].as_array().unwrap();
            let s = |i: usize| a[i].as_str().unwrap_or_default().to_string();
            let got: Option<String> = match f {
                "namespaceIds" => Some(text(&namespace_ids(&a[0], &s(1)))),
                "remoteAgent" => Some(text(&remote_agent(&a[0], &a[1]))),
                "remoteProject" => Some(text(&remote_project(&a[0], &a[1]))),
                "remoteTerminal" => Some(text(&remote_terminal(&a[0], &a[1]))),
                "remoteBrowserTab" => Some(text(&remote_browser_tab(&a[0], &s(1)))),
                "remoteApproval" => Some(text(&remote_approval(&a[0], &s(1)))),
                "remoteConversation" => Some(text(&remote_conversation(&a[0], &s(1)))),
                "remoteEntry" => Some(text(&remote_entry(&a[0], &s(1)))),
                "remoteMessage" => Some(text(&remote_message(&a[0], &s(1)))),
                "stripPrefix" => Some(text(&strip_prefix(&a[0], &s(1)))),
                "remoteId" => Some(text(&Value::String(remote_id(&s(0), &s(1))))),
                "splitRemoteId" => Some(match a[0].as_str().and_then(split_remote_id) {
                    Some((machine_id, id)) => {
                        text(&serde_json::json!({ "machineId": machine_id, "id": id }))
                    }
                    None => "null".to_string(),
                }),
                "friendlyMachineName" => Some(text(&Value::String(friendly_machine_name(&s(0))))),
                other => panic!("no Rust port for {other}"),
            };
            assert_eq!(
                got.as_deref(),
                case["out"].as_str(),
                "{f} {}",
                text(&case["args"])
            );
        }
    }

    #[test]
    fn message_checks_match_zod() {
        let c = cases();
        let all = c["validate"].as_array().unwrap();
        assert!(all.iter().any(|v| v["ok"] == true) && all.iter().any(|v| v["ok"] == false));
        for case in all {
            let got = parse_remote_message(&case["input"]).map(|v| text(&v));
            assert_eq!(
                got.as_deref(),
                case["out"].as_str(),
                "input {}",
                text(&case["input"])
            );
        }
    }

    #[test]
    fn framing_matches_typescript() {
        let c = cases();
        let all = c["frame"].as_array().unwrap();
        assert!(
            all.iter().any(|f| f["device"]
                .as_str()
                .is_some_and(|d| d.starts_with(&"n".repeat(114)) && d.contains('\u{1F600}'))),
            "the emoji-at-the-cut case is there"
        );
        for case in all {
            let agents: Vec<LocalAgent> = serde_json::from_value(case["agents"].clone()).unwrap();
            let parsed =
                parse_remote_message(&case["input"]).expect("framing cases are valid messages");
            let got = text(&frame_remote_message(
                &parsed,
                &agents,
                case["device"].as_str().unwrap(),
            ));
            assert_eq!(
                Some(got.as_str()),
                case["out"].as_str(),
                "device {}",
                case["device"]
            );
        }
    }

    #[test]
    fn conversation_cap_matches_typescript() {
        let c = cases();
        for case in c["cap"].as_array().unwrap() {
            let recent: Vec<f64> = case["recent"]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| v.as_f64().unwrap())
                .collect();
            let cap = &case["cap"];
            let got = conversation_cap_refusal(
                &recent,
                case["now"].as_f64().unwrap(),
                cap["max"].as_u64().unwrap() as usize,
                cap["windowMs"].as_f64().unwrap(),
            );
            let got = match got {
                Some((wait, message)) => {
                    text(&serde_json::json!({ "wait": wait, "message": message }))
                }
                None => "null".to_string(),
            };
            assert_eq!(Some(got.as_str()), case["out"].as_str(), "{}", text(case));
        }
    }

    #[test]
    fn lan_messages_round_trip_and_refuse_others() {
        let c = cases();
        for request in c["lan"]["requests"].as_array().unwrap() {
            let decoded = LanRequest::decode(request).unwrap_or_else(|e| panic!("{e}: {request}"));
            assert_eq!(&decoded.encode(), request);
        }
        for reply in c["lan"]["replies"].as_array().unwrap() {
            let decoded = LanReply::decode(reply).unwrap_or_else(|e| panic!("{e}: {reply}"));
            assert_eq!(&decoded.encode(), reply);
        }
        for bad in c["lan"]["invalid"].as_array().unwrap() {
            let refused = if bad.get("op").is_some() {
                LanRequest::decode(bad).is_err()
            } else {
                LanReply::decode(bad).is_err()
            };
            assert!(refused, "accepted {bad}");
        }
        let probe = LanRequest::new(LanOp::Probe {
            id: "p".into(),
            fresh: false,
        });
        assert_eq!(
            probe.encode(),
            serde_json::json!({ "type": LAN_MESSAGE, "op": "probe", "id": "p", "fresh": false })
        );
    }

    #[test]
    fn slicing_never_splits_a_surrogate_pair() {
        let emoji = "\u{1F600}";
        assert_eq!(js_slice(&format!("ab{emoji}"), 3), "ab");
        assert_eq!(js_slice(&format!("ab{emoji}"), 4), format!("ab{emoji}"));
        assert_eq!(js_len(emoji), 2);
        assert_eq!(js_trim("\u{FEFF} x \u{85}"), "x \u{85}");
    }
}
