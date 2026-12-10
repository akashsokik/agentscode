//! The Work family (ACH-264, R5a): `GET /api/work`, answered by src/work for the projects that slice
//! proves (see its module doc), byte for byte what TypeScript sends. Its switch is "work" in rust.json.
//! It only reads: TypeScript stays the only writer of work/merges.json, issue-links/fast-forwards.json
//! and work/owners.json whichever side the switch gives this route, so the merges it has not ported
//! (and issue auto-close, which reads them) go on as before.
//!
//! It answers only what it can prove (ACH-N198, ACH-N216). The front door has proved a local Host and
//! the user's key. This family hands the request back (`Err(req)`) for TypeScript to answer when:
//! - the query is anything but `project=<plain id>` and `fresh=<plain>`, each at most once;
//! - live TS inputs fail validation, exceed 2 MiB, time out, or change during Git reads;
//! - an owner/merge write would be needed, or TS already has a build in flight;
//! - any one project is outside the slice. The other routes under /api/work are not this family's.
//!
//! Under "core": "rust" a hand-back would be the core's 503, as TypeScript no longer answers the core's
//! routes. There the family asks TypeScript's bridge for the whole view instead (`view`, the function
//! GET /api/work runs, over the core's projects) and sends its bytes as they come: TypeScript stays the
//! writer of the Work files in both modes (ACH-403).

use crate::family::{Context, Family, Reply};
use crate::proxy::{self, Body};
use crate::work::{self, Agent, Facts, Project};
use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::{body::Incoming, header, Method, Request, Response, StatusCode};
use serde_json::{json, Value};
use std::collections::HashSet;
#[cfg(test)]
use std::path::Path;

use std::time::Duration;

/// Git builds are serialized here; TS remains the cache and owner authority (ACH-353).
#[derive(Default)]
pub struct WorkFamily { build: tokio::sync::Mutex<()> }
const BODY_LIMIT: usize = 2 * 1024 * 1024;
/// TypeScript's whole view (`view`): a build with its Git reads, and every project's rows.
const VIEW_LIMIT: usize = 32 * 1024 * 1024;
const VIEW_TIMEOUT: Duration = Duration::from_secs(30);

/// What the query asks: one project or all, and whether to skip the cache.
#[derive(Debug, PartialEq)]
pub struct Ask {
    pub project: Option<String>,
    pub fresh: bool,
}

/// `project` and `fresh` as Express reads them, or None when anything could read differently there.
pub fn ask(query: Option<&str>) -> Option<Ask> {
    let mut out = Ask { project: None, fresh: false };
    let mut seen = HashSet::new();
    for part in query.unwrap_or("").split('&') {
        if part.is_empty() {
            continue;
        }
        let (key, value) = part.split_once('=')?;
        if !plain(key) || !plain(value) || !seen.insert(key) {
            return None;
        }
        match key {
            "project" => out.project = Some(value.to_string()),
            "fresh" => out.fresh = value == "1",
            _ => return None,
        }
    }
    Some(out)
}

/// Characters a query name or value may hold for Rust to answer: nothing Express would decode.
fn plain(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~'))
}

/// Validate projects and agents identically for fixture files and current bridge snapshots.
#[cfg(test)]
pub fn read_state(data_dir: &Path) -> Option<(Vec<Project>, Vec<Agent>)> {
    parse_state(&serde_json::from_slice(&std::fs::read(data_dir.join("state.json")).ok()?).ok()?)
}
fn parse_state(state: &Value) -> Option<(Vec<Project>, Vec<Agent>)> {
    let mut projects = Vec::new();
    let (mut ids, mut codes) = (HashSet::new(), HashSet::new());
    for p in state.get("projects")?.as_array()? {
        let id = p.get("id")?.as_str()?.to_string();
        let code = p.get("code")?.as_str()?.to_string();
        // assignProjectCodes keeps a code only when it is valid, not ALL, and not taken.
        if !crate::refs::is_code(&code) || code == "ALL" || !codes.insert(code.clone()) || !ids.insert(id.clone()) {
            return None;
        }
        projects.push(Project { id, name: p.get("name").cloned().unwrap_or(Value::Null), code: Some(code), path: p.get("path")?.as_str()?.to_string() });
    }
    let mut agents = Vec::new();
    let mut agent_ids = HashSet::new();
    for a in state.get("agents").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default() {
        let id = a.get("id")?;
        if !agent_ids.insert(id.as_str()?.to_string()) {
            return None;
        }
        agents.push(Agent { id: id.clone(), name: a.get("name")?.as_str()?.to_string() });
    }
    Some((projects, agents))
}

/// The keyed local bridge is bounded in size and time. Any failure leaves the GET untouched.
async fn bridge(ctx: &Context, headers: &hyper::HeaderMap, operation: &str, body: Value) -> Option<Value> {
    serde_json::from_slice(&bridge_bytes(ctx, headers, operation, body, Duration::from_secs(5), BODY_LIMIT).await?.1).ok()
}

/// The bridge's answer as it came: a 200's ETag (Express's, of its body) and body, within `limit`
/// bytes and `timeout`.
async fn bridge_bytes(ctx: &Context, headers: &hyper::HeaderMap, operation: &str, body: Value, timeout: Duration, limit: usize) -> Option<(Option<header::HeaderValue>, Vec<u8>)> {
    tokio::time::timeout(timeout, async {
        let bytes = serde_json::to_vec(&body).ok()?;
        if bytes.len() > BODY_LIMIT { return None; }
        let request = Request::builder().method(Method::POST).uri(format!("/api/internal/work/{operation}"))
            .header(header::HOST, headers.get(header::HOST)?)
            .header("x-podcode-user", ctx.bridge_key()?)
            .header(header::CONTENT_TYPE, "application/json").body(()).ok()?;
        let response = proxy::forward_buffered(ctx.upstream, request.into_parts().0, Bytes::from(bytes)).await;
        if response.status() != StatusCode::OK { return None; }
        let etag = response.headers().get(header::ETAG).cloned();
        let mut body = response.into_body();
        let mut bytes = Vec::new();
        while let Some(frame) = body.frame().await {
            if let Some(data) = frame.ok()?.data_ref() {
                if bytes.len() + data.len() > limit { return None; }
                bytes.extend_from_slice(data);
            }
        }
        Some((etag, bytes))
    }).await.ok().flatten()
}

async fn answer(ctx: &Context, headers: &hyper::HeaderMap, ask: &Ask) -> Option<Vec<u8>> {
    let request = json!({"project":ask.project,"fresh":ask.fresh});
    let source = bridge(ctx, headers, "context", request.clone()).await?;
    let version = source.get("version")?.as_str()?;
    if source.get("ownersLimit")?.as_u64()? != 5000 { return None; }
    let (projects, agents) = parse_state(&source)?;
    let live: work::worktrees::Live = serde_json::from_value(source.clone()).ok()?;
    let cache = source.get("cache")?.as_array()?;
    if cache.len() != projects.len() { return None; }
    let facts = Facts { agents: &agents, merges: source.get("merges")?, forwards: source.get("forwards")?, owners: source.get("owners")? };
    let (mut rows, mut merges) = (Vec::new(), Vec::new());
    for (project, hit) in projects.iter().zip(cache) {
        if hit.is_null() {
            let built = work::project_view_live(project, &facts, Some(&live)).await.ok()?;
            rows.push(built.row);
            // What TS's build hands onMerges (issue auto-close): TS calls it with its own records (ACH-354).
            merges.push(built.merges.map(|(root, hashes)| json!({ "root": root, "hashes": hashes })).unwrap_or(Value::Null));
        } else {
            rows.push(hit.get("view")?.clone());
            merges.push(Value::Null);
        }
    }
    let result = bridge(ctx, headers, "result", json!({"project":ask.project,"fresh":ask.fresh,"version":version,"rows":rows,"merges":merges})).await?;
    if !result.get("accepted")?.as_bool()? { return None; }
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).ok()?.as_millis() as u64;
    serde_json::to_vec(&json!({"projects":rows,"at":now})).ok()
}

impl Family for WorkFamily {
    fn name(&self) -> &'static str {
        "work"
    }

    fn owns(&self, req: &Request<Incoming>) -> bool {
        req.method() == Method::GET && req.uri().path() == "/api/work"
    }

    fn handle<'a>(&'a self, req: Request<Incoming>, ctx: &'a Context) -> Reply<'a> {
        Box::pin(async move {
            let Some(ask) = ask(req.uri().query()) else { return Err(req) };
            let Ok(_build) = tokio::time::timeout(Duration::from_secs(30), self.build.lock()).await else { return Err(req) };
            if let Some(body) = answer(ctx, req.headers(), &ask).await {
                return Ok(json_response(body));
            }
            // core=ts: TypeScript answers it. core=rust: TypeScript builds it through the bridge, or 503.
            if ctx.core().is_none() {
                return Err(req);
            }
            let request = json!({ "project": ask.project, "fresh": ask.fresh });
            match bridge_bytes(ctx, req.headers(), "view", request, VIEW_TIMEOUT, VIEW_LIMIT).await {
                Some((etag, body)) => Ok(typescript_response(req.headers(), etag, body)),
                None => Err(req),
            }
        })
    }
}

/// TypeScript's view as GET /api/work sends it: its ETag (Express's, of the same body), and a 304 when
/// the client already holds that one, as Express's fresh check answers.
fn typescript_response(asked: &hyper::HeaderMap, etag: Option<header::HeaderValue>, body: Vec<u8>) -> Response<Body> {
    let Some(etag) = etag else { return json_response(body) };
    let held = asked.get(header::IF_NONE_MATCH).and_then(|v| v.to_str().ok()).unwrap_or("");
    let tag = etag.to_str().unwrap_or("");
    let weak = |t: &str| t.trim().trim_start_matches("W/").to_string();
    if !tag.is_empty() && held.split(',').any(|t| t.trim() == "*" || weak(t) == weak(tag)) {
        return Response::builder()
            .status(StatusCode::NOT_MODIFIED)
            .header(header::ETAG, etag)
            .body(http_body_util::Empty::new().map_err(|never| match never {}).boxed_unsync())
            .expect("a valid response");
    }
    let mut response = json_response(body);
    response.headers_mut().insert(header::ETAG, etag);
    response
}

/// A 200 with JSON, as Express's res.json sends it.
fn json_response(body: Vec<u8>) -> Response<Body> {
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
        .header(header::CONTENT_LENGTH, body.len())
        .body(Full::new(Bytes::from(body)).map_err(|never| match never {}).boxed_unsync())
        .expect("a valid response")
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The view TypeScript built through the bridge goes out as GET /api/work sends it: its ETag, and a
    /// 304 when the client holds that one already, as Express's fresh check answers (ACH-403).
    #[test]
    fn typescripts_view_keeps_its_etag_and_answers_a_held_one_with_304() {
        let etag = header::HeaderValue::from_static("W/\"2-l9Fw4VUO7kr8CvBlt4zaMCqXZ0w\"");
        let asked = |held: Option<&str>| {
            let mut headers = hyper::HeaderMap::new();
            if let Some(h) = held { headers.insert(header::IF_NONE_MATCH, h.parse().unwrap()); }
            headers
        };
        let fresh = typescript_response(&asked(None), Some(etag.clone()), b"{}".to_vec());
        assert_eq!(fresh.status(), StatusCode::OK);
        assert_eq!(fresh.headers().get(header::ETAG), Some(&etag));
        for held in ["W/\"2-l9Fw4VUO7kr8CvBlt4zaMCqXZ0w\"", "\"2-l9Fw4VUO7kr8CvBlt4zaMCqXZ0w\"", "\"x\", W/\"2-l9Fw4VUO7kr8CvBlt4zaMCqXZ0w\"", "*"] {
            let held_one = typescript_response(&asked(Some(held)), Some(etag.clone()), b"{}".to_vec());
            assert_eq!(held_one.status(), StatusCode::NOT_MODIFIED, "{held}");
            assert_eq!(held_one.headers().get(header::ETAG), Some(&etag));
        }
        assert_eq!(typescript_response(&asked(Some("W/\"3-other\"")), Some(etag.clone()), b"{}".to_vec()).status(), StatusCode::OK);
        let untagged = typescript_response(&asked(Some("*")), None, b"{}".to_vec());
        assert_eq!((untagged.status(), untagged.headers().get(header::ETAG)), (StatusCode::OK, None), "no ETag from TypeScript: a plain 200");
    }

    #[test]
    fn reads_only_queries_express_would_read_the_same_way() {
        assert_eq!(ask(None), Some(Ask { project: None, fresh: false }));
        assert_eq!(ask(Some("project=abc-1&fresh=1")), Some(Ask { project: Some("abc-1".into()), fresh: true }));
        assert_eq!(ask(Some("fresh=0")), Some(Ask { project: None, fresh: false }));
        assert_eq!(ask(Some("fresh=true")), Some(Ask { project: None, fresh: false }), "only '1' is fresh in TypeScript");
        for odd in ["project=a&project=b", "project", "project=", "project=a%20b", "project[x]=1", "t=1", "project=a+b"] {
            assert_eq!(ask(Some(odd)), None, "{odd}");
        }
    }

    #[test]
    fn state_json_with_what_typescript_repairs_is_not_read() {
        let dir = tempfile::tempdir().unwrap();
        let write = |v: Value| std::fs::write(dir.path().join("state.json"), v.to_string()).unwrap();
        write(json!({ "projects": [{ "id": "p1", "name": "One", "code": "ONE", "path": "/x" }], "agents": [{ "id": "a1", "name": "Pia" }] }));
        let (projects, agents) = read_state(dir.path()).unwrap();
        assert_eq!((projects.len(), agents.len()), (1, 1));
        for bad in [
            json!({ "projects": [{ "id": "p1", "name": "One", "path": "/x" }] }),
            json!({ "projects": [{ "id": "p1", "name": "One", "code": "ALL", "path": "/x" }] }),
            json!({ "projects": [{ "id": "p1", "code": "ONE", "path": "/x" }, { "id": "p2", "code": "ONE", "path": "/y" }] }),
            json!({ "projects": [{ "id": "p1", "code": "ONE", "path": "/x" }, { "id": "p1", "code": "TWO", "path": "/y" }] }),
            json!({ "projects": [], "agents": [{ "id": "a1", "name": 7 }] }),
            json!({ "projects": [], "agents": [{ "id": "a1", "name": "A" }, { "id": "a1", "name": "B" }] }),
        ] {
            write(bad.clone());
            assert!(read_state(dir.path()).is_none(), "{bad}");
        }
    }
}
