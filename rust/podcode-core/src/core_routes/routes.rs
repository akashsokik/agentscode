//! Transport-neutral controllers for the remaining core API. ACH-276 must authenticate requests
//! before dispatch and bind Host to the single-writer core modules. This module starts no server.
use super::ApiError;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::{future::Future, pin::Pin};

/// Missing JavaScript arguments are different from explicit JSON null.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", content = "value", rename_all = "camelCase")]
pub enum Argument {
    Missing,
    Value(Value),
    Bytes(Vec<u8>),
}
impl From<Value> for Argument {
    fn from(v: Value) -> Self {
        Self::Value(v)
    }
}
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    pub method: String,
    pub path: String,
    #[serde(default)]
    pub query: Map<String, Value>,
    #[serde(default)]
    pub headers: Map<String, Value>,
    #[serde(default, deserialize_with = "present")]
    pub body: Option<Value>,
    #[serde(default)]
    pub raw_body: Option<Vec<u8>>,
}
fn present<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Value>, D::Error> {
    Value::deserialize(d).map(Some)
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Call {
    pub service: String,
    pub operation: String,
    pub args: Vec<Argument>,
    pub background: bool,
}
#[derive(Clone, Debug, PartialEq)]
pub enum Output {
    Json,
    Empty,
    Fixed(Value),
    Markdown,
    StoredImage,
    BrowserTabs,
    ProjectBrief,
}
#[derive(Clone, Debug, PartialEq)]
pub struct Plan {
    pub calls: Vec<Call>,
    pub status: u16,
    pub output: Output,
}
pub type HostResult<'a> = Pin<Box<dyn Future<Output = Result<Value, ApiError>> + Send + 'a>>;
/// background calls admit synchronously, then return without waiting for completion (dreamNow).
/// The host reports later completion failures to its log, as the TS controller does.
pub trait Host {
    fn call(&mut self, call: Call) -> HostResult<'_>;
}
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Response {
    pub status: u16,
    pub kind: &'static str,
    pub body: Value,
}
pub async fn execute(host: &mut impl Host, plan: Plan) -> Result<Response, ApiError> {
    let mut results = Vec::new();
    for call in plan.calls {
        results.push(host.call(call).await?);
    }
    let result = results.last().cloned().unwrap_or(Value::Null);
    let (kind, body) = match plan.output {
        Output::Json => ("json", result),
        Output::Empty => ("empty", Value::Null),
        Output::Fixed(v) => ("json", v),
        Output::Markdown => ("markdown", result),
        Output::StoredImage => ("storedImage", result),
        Output::ProjectBrief => (
            "json",
            json!({"project":{"id":result["id"],"name":result["name"],"path":result["path"]}}),
        ),
        Output::BrowserTabs => ("json", remote_browser_tabs(&results[0], &result["agents"])),
    };
    Ok(Response {
        status: plan.status,
        kind,
        body,
    })
}
#[derive(Clone, Copy)]
enum Select {
    Param(&'static str),
    Body,
    Field(&'static str),
    Fresh,
    Header(&'static str),
    Raw,
}
struct Route {
    method: &'static str,
    path: &'static str,
    service: &'static str,
    operation: &'static str,
    args: &'static [Select],
    status: u16,
    output: &'static str,
}
use Select::*;
macro_rules! route {($m:literal,$p:literal,$op:literal,[$($arg:expr),*],$status:literal,$out:literal)=>{Route{method:$m,path:$p,service:"manager",operation:$op,args:&[$($arg),*],status:$status,output:$out}};}
// Families already ported (files/git/refs/prs/work/usage/terminals/process) keep their own routes.
// Entries and produced/walkthrough methods remain delegated to their existing read services.
static ROUTES: &[Route] = &[
    Route {
        method: "GET",
        path: "/api/state",
        service: "view",
        operation: "snapshot",
        args: &[],
        status: 200,
        output: "json",
    },
    route!("POST", "/api/agents", "create", [Body], 201, "json"),
    route!(
        "PATCH",
        "/api/agents/:id",
        "update",
        [Param("id"), Body],
        200,
        "json"
    ),
    route!(
        "GET",
        "/api/archive/agents",
        "archivedAgents",
        [],
        200,
        "json"
    ),
    route!(
        "POST",
        "/api/agents/:id/attachments",
        "saveAttachment",
        [Param("id"), Raw, Header("x-file-name")],
        201,
        "json"
    ),
    route!(
        "GET",
        "/api/agents/:id/attachments/:file",
        "attachmentFile",
        [Param("id"), Param("file")],
        200,
        "image"
    ),
    route!(
        "GET",
        "/api/agents/:id/browser-shots/:file",
        "browserShot",
        [Param("id"), Param("file")],
        200,
        "image"
    ),
    route!(
        "GET",
        "/api/agents/:id/produced",
        "produced",
        [Param("id"), Fresh],
        200,
        "json"
    ),
    route!(
        "GET",
        "/api/agents/:id/walkthroughs",
        "walkthroughs",
        [Param("id")],
        200,
        "json"
    ),
    route!(
        "GET",
        "/api/agents/:id/walkthroughs/:wid",
        "walkthrough",
        [Param("id"), Param("wid")],
        200,
        "json"
    ),
    route!(
        "GET",
        "/api/agents/:id/walkthroughs/:wid/markdown",
        "walkthroughMarkdown",
        [Param("id"), Param("wid")],
        200,
        "markdown"
    ),
    route!(
        "GET",
        "/api/agents/:id/walkthroughs/:wid/images/:file",
        "walkthroughImage",
        [Param("id"), Param("wid"), Param("file")],
        200,
        "image"
    ),
    route!(
        "DELETE",
        "/api/agents/:id/walkthroughs/:wid",
        "deleteWalkthrough",
        [Param("id"), Param("wid")],
        204,
        "empty"
    ),
    route!(
        "POST",
        "/api/agents/:id/stop",
        "stop",
        [Param("id")],
        200,
        "ok"
    ),
    route!(
        "POST",
        "/api/agents/:id/seen",
        "seen",
        [Param("id")],
        200,
        "ok"
    ),
    route!(
        "POST",
        "/api/agents/:id/new-session",
        "newSession",
        [Param("id")],
        200,
        "ok"
    ),
    route!(
        "GET",
        "/api/agents/:id/memory",
        "memory",
        [Param("id")],
        200,
        "json"
    ),
    route!(
        "PATCH",
        "/api/agents/:id/memory/:entryId",
        "updateMemory",
        [Param("id"), Param("entryId"), Body],
        200,
        "json"
    ),
    route!(
        "DELETE",
        "/api/agents/:id/memory/:entryId",
        "forgetMemory",
        [Param("id"), Param("entryId")],
        204,
        "empty"
    ),
    route!(
        "GET",
        "/api/agents/:id/dreams",
        "dreams",
        [Param("id")],
        200,
        "json"
    ),
    route!(
        "POST",
        "/api/agents/:id/dream",
        "dreamNow",
        [Param("id")],
        202,
        "background"
    ),
    route!(
        "POST",
        "/api/agents/:id/dreams/:dreamId/undo",
        "undoDream",
        [Param("id"), Param("dreamId")],
        200,
        "json"
    ),
    route!(
        "POST",
        "/api/agents/:id/soul-proposal",
        "decideSoul",
        [Param("id"), Field("action")],
        200,
        "ok"
    ),
    route!("GET", "/api/profile", "profileView", [], 200, "json"),
    route!("POST", "/api/profile", "addProfile", [Body], 200, "json"),
    route!(
        "PATCH",
        "/api/profile/:entryId",
        "updateProfile",
        [Param("entryId"), Body],
        200,
        "json"
    ),
    route!(
        "DELETE",
        "/api/profile/:entryId",
        "forgetProfile",
        [Param("entryId")],
        200,
        "json"
    ),
    route!(
        "POST",
        "/api/profile/proposals/:proposalId",
        "decideProfile",
        [Param("proposalId"), Field("action")],
        200,
        "json"
    ),
    route!("GET", "/api/super", "flushSuper", [], 200, "json"),
    route!("POST", "/api/super", "createSuper", [Body], 200, "json"),
    route!(
        "POST",
        "/api/super/asks/:askId",
        "answerSuper",
        [Param("askId"), Body],
        200,
        "json"
    ),
    route!("POST", "/api/super/issues", "addIssue", [Body], 200, "json"),
    route!(
        "PATCH",
        "/api/super/issues/:issueId",
        "updateIssue",
        [Param("issueId"), Body],
        200,
        "json"
    ),
    route!(
        "DELETE",
        "/api/super/issues/:issueId",
        "removeIssue",
        [Param("issueId")],
        200,
        "json"
    ),
    route!(
        "POST",
        "/api/super/issues/:issueId/move",
        "moveIssue",
        [Param("issueId"), Field("to")],
        200,
        "json"
    ),
    Route {
        method: "GET",
        path: "/api/issues/:issueId/decisions",
        service: "manager.issueLinks",
        operation: "decisions",
        args: &[Param("issueId")],
        status: 200,
        output: "json",
    },
    Route {
        method: "GET",
        path: "/api/refs/:id/issues",
        service: "manager.issueLinks",
        operation: "issuesForDecision",
        args: &[Param("id")],
        status: 200,
        output: "json",
    },
    route!(
        "POST",
        "/api/super/routines",
        "addRoutine",
        [Body],
        200,
        "json"
    ),
    route!(
        "PATCH",
        "/api/super/routines/:routineId",
        "updateRoutine",
        [Param("routineId"), Body],
        200,
        "json"
    ),
    route!(
        "DELETE",
        "/api/super/routines/:routineId",
        "removeRoutine",
        [Param("routineId")],
        200,
        "json"
    ),
    route!(
        "POST",
        "/api/super/log/:actionId/undo",
        "undoSuper",
        [Param("actionId")],
        200,
        "json"
    ),
    route!("GET", "/api/dream-stats", "dreamStats", [], 200, "json"),
    route!(
        "GET",
        "/api/agents/:id/commands",
        "commands",
        [Param("id")],
        200,
        "json"
    ),
    route!(
        "POST",
        "/api/approvals/:id",
        "resolveApproval",
        [Param("id"), Body],
        200,
        "ok"
    ),
    route!(
        "POST",
        "/api/conversations/:id/stop",
        "stopConversation",
        [Param("id")],
        200,
        "json"
    ),
    route!(
        "POST",
        "/api/channels",
        "createChannel",
        [Body],
        201,
        "json"
    ),
    route!(
        "PATCH",
        "/api/channels/:id",
        "updateChannel",
        [Param("id"), Body],
        200,
        "json"
    ),
    route!(
        "DELETE",
        "/api/channels/:id",
        "removeChannel",
        [Param("id")],
        204,
        "empty"
    ),
    route!(
        "GET",
        "/api/channels/:id/posts",
        "channelPosts",
        [Param("id")],
        200,
        "json"
    ),
    route!(
        "POST",
        "/api/channels/:id/posts",
        "postToChannel",
        [
            Param("id"),
            Field("text"),
            Field("mentions"),
            Field("threadId"),
            Field("images"),
            Field("mentionHints"),
            Field("sendId")
        ],
        201,
        "json"
    ),
    route!(
        "POST",
        "/api/channels/:id/attachments",
        "saveChannelAttachment",
        [Param("id"), Raw, Header("x-file-name")],
        201,
        "json"
    ),
    route!(
        "GET",
        "/api/channels/:id/attachments/:file",
        "channelAttachmentFile",
        [Param("id"), Param("file")],
        200,
        "image"
    ),
    route!(
        "POST",
        "/api/channels/:id/seen",
        "channelSeen",
        [Param("id")],
        200,
        "ok"
    ),
    route!("POST", "/api/projects", "addProject", [Body], 201, "json"),
    route!(
        "PATCH",
        "/api/projects/:id",
        "renameProject",
        [Param("id"), Body],
        200,
        "json"
    ),
    route!(
        "POST",
        "/api/models/refresh",
        "refreshModels",
        [],
        200,
        "json"
    ),
    route!(
        "PATCH",
        "/api/settings",
        "updateSettings",
        [Body],
        200,
        "json"
    ),
];
fn query<'a>(r: &'a Request, key: &str) -> &'a str {
    r.query.get(key).and_then(Value::as_str).unwrap_or("")
}
fn field(r: &Request, key: &str) -> Argument {
    r.body
        .as_ref()
        .and_then(|b| b.get(key))
        .cloned()
        .map(Argument::Value)
        .unwrap_or(Argument::Missing)
}
fn arg(value: impl Into<Value>) -> Argument {
    Argument::Value(value.into())
}
fn call(service: &str, operation: &str, args: Vec<Argument>) -> Call {
    Call {
        service: service.into(),
        operation: operation.into(),
        args,
        background: false,
    }
}
fn plan(operation: &str, args: Vec<Argument>, status: u16, output: Output) -> Plan {
    Plan {
        calls: vec![call("manager", operation, args)],
        status,
        output,
    }
}
fn params(pattern: &str, path: &str) -> Result<Option<Map<String, Value>>, ApiError> {
    let path = path.strip_suffix('/').unwrap_or(path);
    let segments: Vec<_> = path.split('/').collect();
    let expected: Vec<_> = pattern.split('/').collect();
    if segments.len() != expected.len() {
        return Ok(None);
    }
    let mut result = Map::new();
    // Match static segments before decoding: an unrelated malformed URL is left to its owner.
    for (p, s) in expected.iter().zip(&segments) {
        if !p.starts_with(':') && p != s {
            return Ok(None);
        }
    }
    for (p, s) in expected.iter().zip(segments) {
        if let Some(name) = p.strip_prefix(':') {
            if s.is_empty() {
                return Ok(None);
            }
            result.insert(name.into(), json!(decode(s)?));
        }
    }
    Ok(Some(result))
}
fn decode(s: &str) -> Result<String, ApiError> {
    let malformed = || ApiError::bad_request(&format!("Failed to decode param '{s}'"));
    let mut out = vec![];
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let h = |b: u8| (b as char).to_digit(16);
            let Some(a) = bytes.get(i + 1).and_then(|b| h(*b)) else {
                return Err(malformed());
            };
            let Some(b) = bytes.get(i + 2).and_then(|b| h(*b)) else {
                return Err(malformed());
            };
            out.push((a * 16 + b) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| malformed())
}
fn uuid(v: &Value) -> Option<&str> {
    let s = v.as_str()?;
    if s.len() != 36 {
        return None;
    }
    if s.bytes().enumerate().all(|(i, b)| {
        if [8, 13, 18, 23].contains(&i) {
            b == b'-'
        } else {
            b.is_ascii_hexdigit()
        }
    }) {
        Some(s)
    } else {
        None
    }
}
/// None means another family owns the route. No implicit 404 and no mutation on validation errors.
/// Routes the TypeScript server still mounted for old clients, dropped at R14 (ACH-579, PLAN sections
/// 6.2 and 7): the super/goals names for the issue routes and the notes alias of the decision's
/// issues. The frozen route manifest (tests/contract/routes.json) and the TypeScript recordings keep
/// them; podcode-core answers neither, and treats them as unknown routes (404).
pub const DROPPED_AT_R14: &[(&str, &str)] = &[
    ("POST", "/api/super/goals"),
    ("PATCH", "/api/super/goals/:issueId"),
    ("DELETE", "/api/super/goals/:issueId"),
    ("POST", "/api/super/goals/:issueId/move"),
    ("GET", "/api/notes/:id/issues"),
];

/// Whether `method` and `path` (a request's path, or a route pattern) name a route dropped at R14.
pub fn dropped_at_r14(method: &str, path: &str) -> bool {
    let method = if method == "HEAD" { "GET" } else { method };
    let parts: Vec<&str> = path.split('?').next().unwrap_or("").trim_end_matches('/').split('/').collect();
    DROPPED_AT_R14.iter().any(|(m, pattern)| {
        let want: Vec<&str> = pattern.split('/').collect();
        *m == method && want.len() == parts.len() && want.iter().zip(&parts).all(|(w, p)| (w.starts_with(':') && !p.is_empty()) || w == p)
    })
}

pub fn route(r: &Request) -> Result<Option<Plan>, ApiError> {
    let method = if r.method.eq_ignore_ascii_case("HEAD") {
        "GET"
    } else {
        r.method.as_str()
    };
    for row in ROUTES {
        if !method.eq_ignore_ascii_case(row.method) {
            continue;
        }
        let Some(p) = params(row.path, &r.path)? else {
            continue;
        };
        let args = row
            .args
            .iter()
            .map(|s| match s {
                Param(k) => arg(p[*k].clone()),
                Body => arg(r.body.clone().filter(|v| !v.is_null()).unwrap_or(json!({}))),
                Field(k) => field(r, k),
                Fresh => arg(query(r, "fresh") == "1"),
                Header(k) => r
                    .headers
                    .get(*k)
                    .cloned()
                    .map(Argument::Value)
                    .unwrap_or(Argument::Missing),
                Raw => r.raw_body.clone().map(Argument::Bytes).unwrap_or_else(|| {
                    r.body
                        .clone()
                        .map(Argument::Value)
                        .unwrap_or(Argument::Missing)
                }),
            })
            .collect();
        let mut c = call(row.service, row.operation, args);
        c.background = row.output == "background";
        let output = match row.output {
            "ok" | "background" => Output::Fixed(json!({"ok":true})),
            "empty" => Output::Empty,
            "markdown" => Output::Markdown,
            "image" => Output::StoredImage,
            _ => Output::Json,
        };
        return Ok(Some(Plan {
            calls: vec![c],
            status: row.status,
            output,
        }));
    }
    macro_rules! matched {
        ($m:literal,$p:literal,$body:expr) => {
            if method.eq_ignore_ascii_case($m) {
                if let Some(p) = params($p, &r.path)? {
                    return ($body)(p).map(Some);
                }
            }
        };
    }
    matched!("DELETE", "/api/agents/:id", |p: Map<String, Value>| {
        let cleanup = query(r, "worktree");
        let cleanup = if cleanup.is_empty() { "keep" } else { cleanup };
        if !["keep", "remove", "discard"].contains(&cleanup) {
            return Err(ApiError::bad_request("Unknown worktree option."));
        }
        Ok(plan(
            "remove",
            vec![arg(p["id"].clone()), arg(cleanup)],
            204,
            Output::Empty,
        ))
    });
    matched!("GET", "/api/agents/:id/entries", |p: Map<String, Value>| {
        let from = query(r, "from");
        let mut args = vec![arg(p["id"].clone())];
        if !from.is_empty() {
            args.push(arg(from));
        }
        Ok(plan(
            if from.is_empty() {
                "entries"
            } else {
                "entriesFrom"
            },
            args,
            200,
            Output::Json,
        ))
    });
    matched!("POST", "/api/agents/:id/messages", |p: Map<
        String,
        Value,
    >| {
        let args = vec![
            arg(p["id"].clone()),
            field(r, "text"),
            field(r, "images"),
            field(r, "mentionHints"),
            arg("local"),
            field(r, "sendId"),
        ];
        let mut result = json!({"ok":true});
        if let Some(id) = r.body.as_ref().and_then(|b| b.get("sendId")).and_then(uuid) {
            result["id"] = json!(id);
        }
        Ok(plan("send", args, 202, Output::Fixed(result)))
    });
    matched!("POST", "/api/comms", |_: Map<String, Value>| {
        let token = r
            .headers
            .get("authorization")
            .and_then(Value::as_str)
            .and_then(|a| a.strip_prefix("Bearer "))
            .unwrap_or("");
        Ok(plan(
            "commsCall",
            vec![arg(token), field(r, "tool"), field(r, "args")],
            200,
            Output::Json,
        ))
    });
    matched!("PATCH", "/api/projects/:id/lead", |p: Map<
        String,
        Value,
    >| Ok(plan(
        "setProjectLead",
        vec![
            arg(p["id"].clone()),
            field(r, "leadId"),
            arg(json!({"kind":"user"}))
        ],
        200,
        Output::Json
    )));
    matched!("DELETE", "/api/projects/:id", |p: Map<String, Value>| Ok(
        Plan {
            calls: vec![
                call("manager", "removeProject", vec![arg(p["id"].clone())]),
                call("terminals", "closeProject", vec![arg(p["id"].clone())])
            ],
            status: 204,
            output: Output::Empty
        }
    ));
    for action in ["retry", "release", "cancel"] {
        if method.eq_ignore_ascii_case("POST") {
            if let Some(p) = params(&format!("/api/super/issues/:issueId/{action}"), &r.path)? {
                return Ok(Some(plan(
                    "issueAction",
                    vec![arg(p["issueId"].clone()), arg(action)],
                    200,
                    Output::Json,
                )));
            }
        }
    }
    matched!("GET", "/api/browser/tabs", |_: Map<String, Value>| Ok(
        Plan {
            calls: vec![
                call("manager.browser", "tabList", vec![]),
                call("manager", "snapshot", vec![])
            ],
            status: 200,
            output: Output::BrowserTabs
        }
    ));
    matched!("POST", "/api/front/check", |_: Map<String, Value>| Ok(
        match field(r, "projectId") {
            Argument::Missing => Plan {
                calls: vec![],
                status: 200,
                output: Output::Fixed(json!({}))
            },
            Argument::Value(v) => plan(
                "project",
                vec![arg(js_string(&v))],
                200,
                Output::ProjectBrief
            ),
            _ => unreachable!(),
        }
    ));
    Ok(None)
}
pub(super) fn js_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Array(v) => v
            .iter()
            .map(|v| {
                if v.is_null() {
                    String::new()
                } else {
                    js_string(v)
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".into(),
        v => v.to_string(),
    }
}
pub fn remote_browser_tabs(tabs: &Value, agents: &Value) -> Value {
    let tabs: Vec<_> = tabs
        .as_array()
        .into_iter()
        .flatten()
        .filter(|t| {
            t["agentId"].as_str().is_some_and(|id| {
                !id.is_empty()
                    && agents
                        .as_array()
                        .into_iter()
                        .flatten()
                        .find(|a| a["id"] == id)
                        .is_some_and(|a| a["role"] != "super")
            })
        })
        .map(|t| {
            let mut t = t.clone();
            if let Some(o) = t.as_object_mut() {
                o.remove("takenBy");
            }
            t
        })
        .collect();
    json!(tabs)
}
