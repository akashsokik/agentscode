//! The page's requests for a machine's objects (machines.ts `router`, `handle`, `targets`, `forward`,
//! `translate`, `busy`) and the machine routes (`registerRoutes`). A request names its target by a
//! route parameter, `agent`, `project` or `ids` in the query, or a top-level id field of its body; a
//! machine's object goes to that machine on a remote route and is refused on any other. Everything
//! else is `Outcome::Next`: this machine's own routes.
//!
//! Requests arrive as they came (method, raw target, headers, body), and the body is read the way
//! app.ts's `express.json({ limit: '2mb' })` reads it before any route. A body that parser would
//! refuse is `Next` too: TypeScript answers it with the same 400 it gives today.

use super::core::{parse_json, slice_units, CallOptions, Conn, MachineError, Machines};
use super::protocol::*;
use crate::js::{js_string, stringify};
use crate::remote_routes::{decode_uri_component, pathname, LOCAL_ONLY_ROUTES, REMOTE_ROUTES};
use crate::remote_view::{namespace_ids, remote_agent, remote_conversation, remote_id, remote_project, remote_terminal, split_remote_id, strip_prefix, BODY_ID_FIELDS};
use serde_json::{json, Map, Value};

/// A request as the front door received it. Header names lower case.
#[derive(Debug, Clone, Default)]
pub struct Request {
    pub method: String,
    pub target: String,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl Request {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str())
    }
}

/// An answer: status, content type, the headers passed on with it, and the body.
#[derive(Debug, Clone, PartialEq)]
pub struct Reply {
    pub status: u16,
    pub content_type: Option<String>,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl Reply {
    /// `res.status(status).json(value)`.
    pub fn json(status: u16, value: &Value) -> Reply {
        Reply { status, content_type: Some("application/json; charset=utf-8".into()), headers: vec![], body: stringify(value).into_bytes() }
    }
    fn error(error: &MachineError) -> Reply {
        Reply::json(error.status, &error.body())
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum Outcome {
    /// Not a machine's: this machine's own routes answer it.
    Next,
    Reply(Reply),
}

const RAW_UPLOADS: [&str; 2] = ["POST /api/agents/:id/attachments", "POST /api/channels/:id/attachments"];
/// Query keys that hold the id of the request's target (`?agent=`, `?project=`, `?ids=a,b`).
const QUERY_ID_KEYS: [&str; 3] = ["agent", "project", "ids"];
/// Routes whose body may name the machine as `machineId` (ACH-92, ACH-93).
const MACHINE_ID_ROUTES: [&str; 3] = ["POST /api/agents", "POST /api/projects", "POST /api/models/refresh"];
const JSON_LIMIT: usize = 2 * 1024 * 1024;
const RAW_LIMIT: usize = 4 * 1024 * 1024;

/// Routes a machine has only from ACH-92 on, by the capability its hello lists.
fn route_capability(key: &str) -> Option<&'static str> {
    Some(match key {
        "POST /api/agents" => "agents:create",
        "DELETE /api/agents/:id" => "agents:delete",
        "POST /api/projects" => "projects:add",
        "GET /api/remote/folders" => "folders",
        "PATCH /api/projects/:id" | "DELETE /api/projects/:id" => "projects:edit",
        "DELETE /api/agents/:id/walkthroughs/:wid" => "walkthroughs:delete",
        "POST /api/work/cleanup" => "work:cleanup",
        "POST /api/models/refresh" => "models:refresh",
        "GET /api/archive/agents" => "archive",
        "GET /api/github/prs" | "GET /api/github/prs/detail" | "GET /api/usage/:engine" | "POST /api/usage/:engine/refresh" => {
            if key.contains("usage") { "usage" } else { "prs" }
        }
        _ => return None,
    })
}

/// The capability a request needs: by its route, and for an agent PATCH beyond the model picker's fields, `agents:edit`.
pub fn needed_capability(key: &str, body: Option<&Value>) -> Option<&'static str> {
    if key == "PATCH /api/agents/:id" {
        let fields: Vec<&String> = body.and_then(Value::as_object).map(|o| o.keys().collect()).unwrap_or_default();
        return fields.iter().any(|f| !REMOTE_SUPER_FIELDS.contains(&f.as_str())).then_some("agents:edit");
    }
    route_capability(key)
}

/// `req.body` after app.ts's express.json: None when it does not read the body (`undefined`), or
/// Err when it refuses it (TypeScript answers that 400 or 413).
fn json_body(req: &Request) -> Result<Option<Value>, ()> {
    let has_body = req.header("transfer-encoding").is_some() || req.header("content-length").is_some_and(|l| !crate::js::to_number(Some(&json!(l))).is_nan());
    let media = req.header("content-type").map(|t| t.split(';').next().unwrap_or("").trim().to_ascii_lowercase());
    if !has_body || media.as_deref() != Some("application/json") {
        return Ok(None);
    }
    if req.body.len() > JSON_LIMIT {
        return Err(());
    }
    if req.body.is_empty() {
        return Ok(Some(json!({})));
    }
    let text = std::str::from_utf8(&req.body).map_err(|_| ())?;
    if !matches!(crate::js::trim(text).chars().next(), Some('{') | Some('[')) {
        return Err(());
    }
    crate::js::parse(text).map(Some).ok_or(())
}

/// A route's `:params` against a pathname as Express matches with app.ts's settings (case
/// sensitive, one trailing slash allowed, each parameter one non-empty segment), decoded.
/// Err when a parameter does not decode (Express answers 400 there).
fn route_params(pattern: &str, path: &str) -> Option<Result<Vec<(String, String)>, ()>> {
    let path = path.strip_suffix('/').unwrap_or(path);
    let want: Vec<&str> = pattern.split('/').collect();
    let got: Vec<&str> = path.split('/').collect();
    if want.len() != got.len() {
        return None;
    }
    let mut raw = vec![];
    for (w, g) in want.iter().zip(&got) {
        if let Some(name) = w.strip_prefix(':') {
            if g.is_empty() {
                return None;
            }
            raw.push((name.to_string(), *g));
        } else if w != g {
            return None;
        }
    }
    Some(raw.into_iter().map(|(n, v)| decode_uri_component(v).map(|d| (n, d)).ok_or(())).collect())
}

/// Express's method match: HEAD reaches GET routes.
fn method_matches(route: &str, method: &str) -> bool {
    route == method || (method == "HEAD" && route == "GET")
}

fn is_plain_object(body: Option<&Value>) -> Option<&Map<String, Value>> {
    body.and_then(Value::as_object)
}

/// Strings, first occurrence only and only when single: Express's `typeof req.query[key] === 'string'`.
fn query_string<'a>(query: &'a [(String, String)], key: &str) -> Result<Option<&'a str>, ()> {
    let mut found = query.iter().filter(|(k, _)| k == key);
    match (found.next(), found.next()) {
        (None, _) => Ok(None),
        (Some((_, v)), None) => Ok(Some(v)),
        _ => Err(()),
    }
}

impl Machines {
    /// One request through the machine routes, then the router in front of this machine's own routes.
    pub async fn serve(&self, req: &Request) -> Outcome {
        let Some(path) = pathname(&req.target) else { return Outcome::Next };
        let path = path.to_string();
        let Ok(body) = json_body(req) else { return Outcome::Next };
        if path.starts_with("/api/machines") {
            if let Some(reply) = self.machine_route(req, &path, body.as_ref()).await {
                return Outcome::Reply(reply);
            }
            return Outcome::Next;
        }
        let routes = REMOTE_ROUTES.iter().map(|k| (*k, true)).chain(LOCAL_ONLY_ROUTES.iter().map(|(k, _)| (*k, false)));
        for (key, remote) in routes {
            let (method, route) = key.split_once(' ').expect("a route key");
            if !route.starts_with("/api/") || route.starts_with("/api/machines") || route.starts_with("/api/remote") || !matches!(method, "GET" | "POST" | "PATCH" | "DELETE") {
                continue;
            }
            if !method_matches(method, &req.method) {
                continue;
            }
            let Some(params) = route_params(route, &path) else { continue };
            // A parameter that does not decode: Express's 400, from this machine's own server.
            let Ok(params) = params else { return Outcome::Next };
            if let Outcome::Reply(reply) = self.handle(req, key, remote, &params, body.as_ref()).await {
                return Outcome::Reply(reply);
            }
        }
        Outcome::Next
    }

    /// Every id a request names its target with: route parameters, the query's id keys, and the
    /// body's top-level id fields (strings or lists). Nested ids never choose the machine.
    fn targets(req: &Request, params: &[(String, String)], body: Option<&Value>) -> Vec<String> {
        let mut ids: Vec<String> = params.iter().map(|(_, v)| v.clone()).collect();
        if let Some((_, query)) = url_parts(&req.target) {
            for (key, value) in query {
                if QUERY_ID_KEYS.contains(&key.as_str()) {
                    if key == "ids" {
                        ids.extend(value.split(',').map(str::to_owned));
                    } else {
                        ids.push(value);
                    }
                }
            }
        }
        if let Some(body) = is_plain_object(body) {
            for field in BODY_ID_FIELDS {
                match body.get(field) {
                    Some(Value::String(s)) => ids.push(s.clone()),
                    Some(Value::Array(list)) => ids.extend(list.iter().filter_map(Value::as_str).map(str::to_owned)),
                    _ => {}
                }
            }
        }
        ids
    }

    async fn handle(&self, req: &Request, key: &str, remote: bool, params: &[(String, String)], body: Option<&Value>) -> Outcome {
        if key == "GET /api/terminals/busy" {
            return self.busy(req).await;
        }
        let refuse = |status, code, message: &str| Outcome::Reply(Reply::error(&MachineError::new(status, code, message)));
        let ids = Self::targets(req, params, body);
        let mut machine_ids: Vec<String> = vec![];
        for id in &ids {
            if let Some((machine, _)) = split_remote_id(id).filter(|(m, _)| !m.is_empty()) {
                if !machine_ids.contains(&machine) {
                    machine_ids.push(machine);
                }
            }
        }
        // A new agent or project names its machine (ACH-92): it goes there or is refused, never on to
        // this machine's own route; every id it names must be that machine's.
        if let Some(object) = is_plain_object(body).filter(|_| MACHINE_ID_ROUTES.contains(&key)) {
            if let Some(named) = object.get("machineId") {
                let Some(named) = named.as_str().filter(|n| !n.is_empty()) else {
                    return refuse(400, REMOTE_NOT_ALLOWED, "machineId names a paired machine.");
                };
                if !ids.iter().all(|id| split_remote_id(id).is_some_and(|(m, _)| m == named)) {
                    return refuse(400, REMOTE_NOT_ALLOWED, "Those ids belong to different machines.");
                }
                if !machine_ids.iter().any(|m| m == named) {
                    machine_ids.push(named.to_string());
                }
            }
        }
        match machine_ids.len() {
            0 => return Outcome::Next,
            1 => {}
            _ => return refuse(400, REMOTE_NOT_ALLOWED, "Those ids belong to different machines."),
        }
        let Some(conn) = self.get(&machine_ids[0]) else {
            return refuse(404, "machine-gone", "That machine is no longer paired here.");
        };
        if !remote {
            let name = crate::remote_view::friendly_machine_name(&conn.name());
            return refuse(403, REMOTE_NOT_ALLOWED, &format!("That can't be done from here on {name}'s agents and projects. Use PodCode on {name}."));
        }
        if let Some(blocked) = self.unavailable(&conn).or_else(|| self.lacks(&conn, key, body)) {
            return Outcome::Reply(Reply::error(&blocked));
        }
        Outcome::Reply(self.forward(&conn, req, key, None, body).await)
    }

    /// Pass a request on to the machine; `target` replaces its path and query (a route of this machine's own).
    async fn forward(&self, conn: &Conn, req: &Request, key: &str, target: Option<String>, body: Option<&Value>) -> Reply {
        let Some(token) = self.token(conn).await else {
            return Reply::error(&MachineError::new(502, "machine-unreachable", "This machine's key cannot be opened here."));
        };
        let prefix = format!("{}--", conn.id);
        let strip = |s: &str| s.strip_prefix(prefix.as_str()).unwrap_or(s).to_string();
        let path = match target {
            Some(target) => target,
            None => {
                let (url_path, query) = url_parts(&req.target).unwrap_or_default();
                let pathname = url_path.split('/').map(|segment| encode_uri_component(&strip(&decode_uri_component(segment).unwrap_or_else(|| segment.to_string())))).collect::<Vec<_>>().join("/");
                // Only the query's id keys lose the prefix; a path, a branch name or search text never does.
                let query: Vec<(String, String)> = query
                    .into_iter()
                    .map(|(k, v)| {
                        let v = match k.as_str() {
                            "ids" => v.split(',').map(strip).collect::<Vec<_>>().join(","),
                            "agent" | "project" => strip(&v),
                            _ => v,
                        };
                        (k, v)
                    })
                    .collect();
                if query.is_empty() { pathname } else { format!("{pathname}?{}", search_string(&query)) }
            }
        };
        let mut options = CallOptions { method: req.method.clone(), path, token: Some(token), body: None, content_type: None, file_name: None, timeout_ms: self.timings.request_timeout_ms, keep_alive: true };
        if RAW_UPLOADS.contains(&key) {
            // A body app.ts's JSON parser already read stays read: express.raw then gives nothing.
            let read = body.is_some();
            options.body = Some(if read || req.body.len() > RAW_LIMIT { vec![] } else { req.body.clone() });
            options.content_type = Some(req.header("content-type").unwrap_or("application/octet-stream").to_string());
            options.file_name = req.header("x-file-name").map(|n| slice_units(n, 200));
        } else if req.method != "GET" && req.method != "HEAD" {
            if let Some(body) = body {
                let body = if MACHINE_ID_ROUTES.contains(&key) { without_machine_id(body) } else { body.clone() };
                options.body = Some(stringify(&strip_prefix(&body, &conn.id)).into_bytes());
                options.content_type = Some("application/json".into());
            }
        }
        let answer = match self.caller().call(super::core::Dest { id: Some(conn.id.clone()), host: conn.host.clone(), port: conn.port }, options).await {
            Ok(answer) => answer,
            Err(err) => {
                let name = conn.name();
                let (state, message) = self.classify(&err, &conn.host, conn.port, Some(&name)).await;
                return Reply::error(&MachineError::new(502, if state == "local-network-blocked" { "local-network-blocked" } else { "machine-unreachable" }, message));
            }
        };
        if answer.status == 401 {
            self.revoke(conn).await;
            let message = conn.lock().message.clone().unwrap_or_else(|| "The other machine refused this device.".into());
            return Reply::error(&MachineError::new(502, "machine-revoked", message));
        }
        let kind = answer.header("content-type").unwrap_or("").to_string();
        if kind.contains("application/json") {
            let data = parse_json(&answer.body).unwrap_or(Value::Null);
            return Reply::json(answer.status, &self.translate(key, data, conn));
        }
        let headers = ["cache-control", "x-content-type-options"].iter().filter_map(|name| answer.header(name).map(|v| (name.to_string(), v.to_string()))).collect();
        Reply { status: answer.status, content_type: (!kind.is_empty()).then_some(kind), headers, body: answer.body }
    }

    /// A machine's answer with its ids namespaced as the page knows them.
    fn translate(&self, key: &str, data: Value, conn: &Conn) -> Value {
        if !data.is_object() && !data.is_array() {
            return data;
        }
        let m = &conn.id;
        let reference = conn.reference();
        if key == "GET /api/github/prs" {
            if let Some(prs) = data.get("pullRequests").and_then(Value::as_array) {
                let prs: Vec<Value> = prs
                    .iter()
                    .map(|pr| {
                        let mut out = match namespace_ids(pr, m) {
                            Value::Object(o) => o,
                            _ => Map::new(),
                        };
                        let projects: Vec<Value> = pr.get("projects").and_then(Value::as_array).cloned().unwrap_or_default().iter().map(|p| {
                            let mut p = p.as_object().cloned().unwrap_or_default();
                            let id = p.get("id").map(js_string).unwrap_or_else(|| "undefined".into());
                            p.insert("id".into(), json!(remote_id(m, &id)));
                            Value::Object(p)
                        }).collect();
                        out.insert("projects".into(), Value::Array(projects));
                        Value::Object(out)
                    })
                    .collect();
                let mut page = data.as_object().cloned().unwrap_or_default();
                page.insert("pullRequests".into(), Value::Array(prs));
                return Value::Object(page);
            }
        }
        if key == "GET /api/archive/agents" {
            if let Some(list) = data.as_array() {
                return Value::Array(list.iter().map(|entry| {
                    let mut out = match namespace_ids(entry, m) {
                        Value::Object(o) => o,
                        _ => Map::new(),
                    };
                    let id = entry.get("id").map(js_string).unwrap_or_else(|| "undefined".into());
                    out.insert("id".into(), json!(remote_id(m, &id)));
                    out.insert("machine".into(), reference.clone());
                    Value::Object(out)
                }).collect());
            }
        }
        if data.get("id").is_some_and(Value::is_string) {
            match key {
                "PATCH /api/agents/:id" | "POST /api/agents" => return remote_agent(&data, &reference),
                "POST /api/projects" | "PATCH /api/projects/:id" => return remote_project(&data, &reference),
                "POST /api/terminals" => return remote_terminal(&data, &reference),
                "POST /api/conversations/:id/stop" => return remote_conversation(&data, m),
                _ => {}
            }
        }
        namespace_ids(&data, m)
    }

    /// GET /api/terminals/busy with ids of this machine and of machines: each asked, the answers merged.
    async fn busy(&self, req: &Request) -> Outcome {
        let ids_param = url_parts(&req.target).and_then(|(_, q)| q.into_iter().find(|(k, _)| k == "ids").map(|(_, v)| v)).unwrap_or_default();
        let ids: Vec<&str> = ids_param.split(',').filter(|s| !s.is_empty()).take(64).collect();
        let mut groups: Vec<(String, Vec<String>)> = vec![];
        let mut local = vec![];
        for id in ids {
            match split_remote_id(id) {
                None => local.push(id.to_string()),
                Some((machine, inner)) => match groups.iter_mut().find(|(m, _)| *m == machine) {
                    Some((_, list)) => list.push(inner),
                    None => groups.push((machine, vec![inner])),
                },
            }
        }
        if groups.is_empty() {
            return Outcome::Next;
        }
        // This machine's own part unknown now: none of its terminals listed as busy.
        let mut result = self.local().busy(local).await.unwrap_or_default();
        for (machine, list) in groups {
            let Some(conn) = self.get(&machine).filter(|c| c.state() == "connected") else { continue };
            let Some(token) = self.token(&conn).await else { continue };
            let path = format!("/api/terminals/busy?ids={}", encode_uri_component(&list.join(",")));
            let options = CallOptions { method: "GET".into(), path, token: Some(token), body: None, content_type: None, file_name: None, timeout_ms: self.timings.request_timeout_ms, keep_alive: true };
            // Unknown: not listed as busy.
            let Ok(answer) = self.caller().call(super::core::Dest { id: Some(conn.id.clone()), host: conn.host.clone(), port: conn.port }, options).await else { continue };
            let data = if answer.status == 200 { parse_json(&answer.body) } else { None };
            if let Some(Value::Object(data)) = data {
                for (id, program) in crate::js::ordered(&data) {
                    if let Value::String(program) = program {
                        result.insert(format!("{machine}--{id}"), json!(program));
                    }
                }
            }
        }
        Outcome::Reply(Reply::json(200, &Value::Object(result)))
    }

    /// The machine routes (machines.ts registerRoutes); None for a path none of them has.
    async fn machine_route(&self, req: &Request, path: &str, body: Option<&Value>) -> Option<Reply> {
        let answer = |result: Result<(u16, Value), MachineError>| match result {
            Ok((status, value)) => Reply::json(status, &value),
            Err(err) => Reply::error(&err),
        };
        let at = |pattern: &str| route_params(pattern, path).and_then(Result::ok);
        let method = req.method.as_str();
        let get = method_matches("GET", method);
        let query = url_parts(&req.target).map(|(_, q)| q).unwrap_or_default();
        if get && at("/api/machines").is_some() {
            return Some(Reply::json(200, &Value::Array(self.list())));
        }
        if method == "POST" && at("/api/machines").is_some() {
            return Some(answer(self.add(body.unwrap_or(&Value::Null)).await.map(|v| (201, v))));
        }
        if let Some(p) = at("/api/machines/:id") {
            let id = &p[0].1;
            match method {
                "PATCH" => return Some(answer(self.rename(id, body.and_then(|b| b.get("name"))).await.map(|v| (200, v)))),
                "DELETE" => {
                    return Some(match self.remove(id).await {
                        Ok(()) => Reply { status: 204, content_type: None, headers: vec![], body: vec![] },
                        Err(err) => Reply::error(&err),
                    })
                }
                _ => {}
            }
        }
        if method == "POST" {
            if let Some(p) = at("/api/machines/:id/reconnect") {
                return Some(answer(self.reconnect(&p[0].1).await.map(|v| (200, v))));
            }
        }
        // Passed on to the machine's own routes (ACH-94, ACH-97, ACH-D133).
        let only = |keys: &[&str]| {
            let pairs: Vec<(String, String)> = keys.iter().filter_map(|k| query_string(&query, k).ok().flatten().map(|v| (k.to_string(), v.to_string()))).collect();
            if pairs.is_empty() { String::new() } else { format!("?{}", search_string(&pairs)) }
        };
        let pass: Option<(String, &str, Result<String, Reply>)> = if get {
            if let Some(p) = at("/api/machines/:id/archive") {
                Some((p[0].1.clone(), "GET /api/archive/agents", Ok("/api/archive/agents".to_string())))
            } else if let Some(p) = at("/api/machines/:id/prs") {
                Some((p[0].1.clone(), "GET /api/github/prs", Ok(format!("/api/github/prs{}", only(&["refresh"])))))
            } else if let Some(p) = at("/api/machines/:id/prs/detail") {
                Some((p[0].1.clone(), "GET /api/github/prs/detail", Ok(format!("/api/github/prs/detail{}", only(&["repo", "number", "refresh"])))))
            } else if let Some(p) = at("/api/machines/:id/usage/:engine") {
                Some((p[0].1.clone(), "GET /api/usage/:engine", Ok(format!("/api/usage/{}", encode_uri_component(&p[1].1)))))
            } else if let Some(p) = at("/api/machines/:id/folders") {
                // A machine's folder picker (ACH-92): its paths, folders only; one path, if any.
                let target = match query_string(&query, "path") {
                    Err(()) => Err(Reply::json(400, &json!({ "error": "Give one folder\u{2019}s full path.", "code": "path-not-absolute" }))),
                    Ok(None) => Ok(FOLDERS_PATH.to_string()),
                    Ok(Some(folder)) => Ok(format!("{FOLDERS_PATH}?path={}", encode_uri_component(folder))),
                };
                Some((p[0].1.clone(), "GET /api/remote/folders", target))
            } else {
                None
            }
        } else if method == "POST" {
            at("/api/machines/:id/usage/:engine/refresh").map(|p| (p[0].1.clone(), "POST /api/usage/:engine/refresh", Ok(format!("/api/usage/{}/refresh", encode_uri_component(&p[1].1)))))
        } else {
            None
        };
        let (id, key, target) = pass?;
        let conn = match self.get(&id) {
            Some(conn) => conn,
            None => return Some(Reply::error(&MachineError::new(404, "machine-gone", "No paired machine with that id."))),
        };
        if let Some(blocked) = self.unavailable(&conn).or_else(|| self.lacks(&conn, key, None)) {
            return Some(Reply::error(&blocked));
        }
        let target = match target {
            Ok(target) => target,
            Err(reply) => return Some(reply),
        };
        Some(self.forward(&conn, req, key, Some(target), body).await)
    }
}

/// A body without its `machineId`, which only chose the machine and is not the other machine's field.
fn without_machine_id(body: &Value) -> Value {
    match body {
        Value::Object(o) => {
            let mut o = o.clone();
            o.shift_remove("machineId");
            Value::Object(o)
        }
        other => other.clone(),
    }
}
