//! R6 (ACH-265): Markdown reads in Rust; credentials, citations, mail and all writes stay in TS.
use crate::{
    family::{Context, Family, Reply},
    proxy::{self, Body},
    refs::{self, Reader},
};
use bytes::Bytes;
use http_body_util::BodyExt;
use hyper::{body::Incoming, header, Method, Request, Response, StatusCode};
use serde_json::{json, Value};
use std::collections::HashMap;

pub struct Refs;
#[cfg(test)]
#[path = "refs_tests.rs"]
mod tests;
const BODY_LIMIT: usize = 2 * 1024 * 1024;

#[derive(Clone)]
enum Read {
    Index,
    Detail(String),
    Search(String, Option<String>),
    ToolGet(String),
    ToolSearch(String, Option<String>),
}
impl Read {
    fn id(&self) -> Option<&str> {
        match self {
            Self::Detail(id) | Self::ToolGet(id) => Some(id),
            _ => None,
        }
    }
}

fn decode(s: &str, plus: bool) -> Option<String> {
    let mut bytes = Vec::new();
    let mut it = s.bytes();
    while let Some(b) = it.next() {
        bytes.push(if b == b'%' {
            (it.next()? as char).to_digit(16)? as u8 * 16 + (it.next()? as char).to_digit(16)? as u8
        } else if plus && b == b'+' {
            b' '
        } else {
            b
        });
    }
    String::from_utf8(bytes).ok()
}
fn http_read(req: &Request<Incoming>) -> Option<Read> {
    if req.method() != Method::GET {
        return None;
    }
    let path = req.uri().path();
    if path == "/api/refs" && req.uri().query().is_none() {
        return Some(Read::Index);
    }
    if path == "/api/refs/search" {
        let mut query = HashMap::new();
        for pair in req
            .uri()
            .query()
            .unwrap_or("")
            .split('&')
            .filter(|s| !s.is_empty())
        {
            let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
            let k = decode(k, true)?;
            if !matches!(k.as_str(), "q" | "code") || query.insert(k, decode(v, true)?).is_some() {
                return None;
            }
        }
        return Some(Read::Search(
            query.remove("q").unwrap_or_default(),
            query.remove("code").filter(|s| !s.is_empty()),
        ));
    }
    if req.uri().query().is_some() {
        return None;
    }
    let id = decode(path.strip_prefix("/api/refs/")?, false)?;
    refs::id(&id)?;
    Some(Read::Detail(id))
}
/// GET /api/refs/:id with no query (not the search): the detail route, whatever the id.
fn is_detail_path(req: &Request<Incoming>) -> bool {
    req.uri().query().is_none() && req.uri().path().strip_prefix("/api/refs/").is_some_and(|rest| !rest.is_empty() && rest != "search" && !rest.contains('/'))
}

fn refused(status: StatusCode, error: &str) -> Response<Body> {
    proxy::full(status, "application/json; charset=utf-8", json!({ "error": error }).to_string())
}

fn string_arg(args: &Value, key: &str, min: usize, max: usize) -> Option<String> {
    let s = refs::trim(args.get(key)?.as_str()?);
    (min..=max)
        .contains(&s.encode_utf16().count())
        .then(|| s.to_owned())
}
fn tool_read(body: &Value) -> Option<(String, Read)> {
    let tool = body.get("tool")?.as_str()?;
    let args = body.get("args")?.as_object()?;
    let args = json!(args);
    let read = match tool {
        "ref_get" => {
            let id = string_arg(&args, "id", 3, 20)?;
            refs::id(&id)?;
            Read::ToolGet(id)
        }
        "ref_search" => Read::ToolSearch(
            string_arg(&args, "query", 1, 200)?,
            if args.get("project").is_some() {
                Some(string_arg(&args, "project", 1, 200)?)
            } else {
                None
            },
        ),
        _ => return None,
    };
    Some((tool.into(), read))
}

/// Metadata calls do not consume mail. The result call is made once and its response is returned
/// directly, never retried: retrying after a dropped response could take mail twice.
async fn bridge(
    ctx: &Context,
    headers: &hyper::HeaderMap,
    operation: &str,
    body: Value,
    origin: bool,
) -> Option<Response<Body>> {
    let key = ctx.bridge_key()?;
    let mut request = Request::builder()
        .method(Method::POST)
        .uri(format!("/api/internal/refs/{operation}"))
        .header(header::HOST, headers.get(header::HOST)?)
        .header("x-podcode-user", key)
        .header(header::CONTENT_TYPE, "application/json");
    if origin {
        if let Some(value) = headers.get(header::ORIGIN) {
            request = request.header(header::ORIGIN, value);
        }
    }
    let bytes = serde_json::to_vec(&body).ok()?;
    if bytes.len() > BODY_LIMIT {
        return None;
    }
    let request = request.body(()).ok()?;
    Some(proxy::forward_buffered(ctx.upstream, request.into_parts().0, Bytes::from(bytes)).await)
}
/// coreRefs.ts coreRefsContext from the core itself (ACH-364): the projects, and unless a tool reads
/// (which needs only projects), how many places cite each id and the places that cite the one read.
async fn core_context(core: &crate::core_runtime::Runtime, read: &Read, citations: bool) -> Value {
    use podcode_core::ref_mentions::{citations as cites, counts, Sources};
    let (projects, messages, posts, names) = {
        let store = core.store.lock().await;
        let projects: Vec<Value> = store
            .projects()
            .map(|p| {
                let mut row = serde_json::Map::new();
                row.insert("id".into(), p["id"].clone());
                if let Some(code) = p.get("code").filter(|c| !c.is_null()) { row.insert("code".into(), code.clone()); }
                row.insert("name".into(), p["name"].clone());
                Value::Object(row)
            })
            .collect();
        let posts: Vec<(String, Option<String>, Vec<Value>)> = store
            .posts_by_channel()
            .map(|(id, list)| (id.clone(), store.channel(id).and_then(|c| c["name"].as_str()).map(String::from), list.clone()))
            .collect();
        let names: HashMap<String, String> = store.agents().filter_map(|a| Some((a["id"].as_str()?.to_owned(), a["name"].as_str()?.to_owned()))).collect();
        (projects, store.messages().to_vec(), posts, names)
    };
    if !citations {
        return json!({ "projects": projects, "counts": {}, "citations": [] });
    }
    let transcripts = core.data_dir.join("transcripts");
    let id = read.id().and_then(refs::id).map(|(id, _, _)| id);
    tokio::task::spawn_blocking(move || {
        let posts: Vec<(String, Option<String>, &[Value])> = posts.iter().map(|(i, n, l)| (i.clone(), n.clone(), l.as_slice())).collect();
        let src = Sources { messages: &messages, posts, agent_names: names, transcripts: &transcripts };
        let mut counts = counts(&src);
        let mut detail: Vec<Value> = Vec::new();
        if let Some(id) = id {
            // counts[ref.id] = detail.count, a 0 included, as coreRefsContext sets it.
            let (rows, count) = cites(&src, &id, 50);
            counts.insert(id, json!(count));
            detail = rows;
        }
        json!({ "projects": projects, "counts": counts, "citations": detail })
    })
    .await
    .unwrap_or_else(|_| json!({ "projects": [], "counts": {}, "citations": [] }))
}

async fn metadata(
    ctx: &Context,
    headers: &hyper::HeaderMap,
    read: &Read,
    caller: Option<(&str, &str)>,
) -> Option<Value> {
    if let Some(core) = ctx.core() {
        return Some(core_context(core, read, caller.is_none()).await);
    }
    let mut body = json!({"id":read.id()});
    if let Some((token, tool)) = caller {
        body["token"] = json!(token);
        body["tool"] = json!(tool);
    }
    let response = bridge(ctx, headers, "context", body, caller.is_some()).await?;
    if response.status() != StatusCode::OK {
        return None;
    }
    let mut body = response.into_body();
    let mut bytes = Vec::new();
    while let Some(frame) = body.frame().await {
        let frame = frame.ok()?;
        if let Some(data) = frame.data_ref() {
            if bytes.len() + data.len() > BODY_LIMIT {
                return None;
            }
            bytes.extend_from_slice(data);
        }
    }
    serde_json::from_slice(&bytes).ok()
}
fn resolve_project(reader: &Reader, live: &[Value], raw: &str) -> Option<String> {
    let key = refs::trim(raw);
    let upper = key.to_uppercase();
    if upper == "ALL" {
        return Some(upper);
    }
    let p = live
        .iter()
        .find(|p| p["code"].as_str() == Some(&upper))
        .or_else(|| live.iter().find(|p| p["id"].as_str() == Some(key)))
        .or_else(|| {
            live.iter().find(|p| {
                p["name"]
                    .as_str()
                    .is_some_and(|n| n.to_lowercase() == key.to_lowercase())
            })
        });
    if let Some(code) = p.and_then(|p| p["code"].as_str()).filter(|c| !c.is_empty()) {
        return Some(code.into());
    }
    (refs::is_code(&upper) && reader.folder_codes.contains(&upper)).then_some(upper)
}
/// The refs under `root` for these live projects; with `id`, also the folder of the code it names
/// when that is a hand-created or symlinked folder not in codes(). The core's own ref tools read
/// through this too (core/ref_reads.rs, ACH-429).
pub(crate) fn load_reader(root: &std::path::Path, live: &[Value], id: Option<&str>) -> Option<Reader> {
    let mut reader = Reader::load(root, live)?;
    if let Some((_, code, _)) = id.and_then(refs::id) {
        if !reader.projects.iter().any(|p| p["code"] == code) {
            for (kind, file) in [('D', "decisions.md"), ('N', "notes.md")] {
                let bytes = std::fs::read(root.join(&code).join(file)).unwrap_or_default();
                reader.entries.extend(refs::parse(std::str::from_utf8(&bytes).ok()?, &code, kind)?);
            }
        }
    }
    Some(reader)
}

async fn calculate(ctx: &Context, read: Read, meta: Value) -> Option<Value> {
    let root = ctx.data_dir.join("projects");
    tokio::task::spawn_blocking(move || {
        let live = meta.get("projects")?.as_array()?;
        let reader = load_reader(&root, live, read.id())?;
        match read {
            Read::Index => reader.index(&meta["counts"]),
            Read::Detail(id) => reader.detail(&id, &meta["counts"], &meta["citations"]),
            Read::Search(query, code) => reader.search(&query, code.as_deref(), &meta["counts"]),
            Read::ToolGet(id) => Some(reader.get(&id)?.tool_view()),
            Read::ToolSearch(query, project) => {
                let code = match project {
                    Some(p) => Some(resolve_project(&reader, live, &p)?),
                    None => None,
                };
                reader.tool_search(&query, code.as_deref())
            }
        }
    })
    .await
    .ok()?
}
impl Family for Refs {
    fn name(&self) -> &'static str {
        "refs"
    }
    fn owns(&self, req: &Request<Incoming>) -> bool {
        (req.method() == Method::POST && req.uri().path() == "/api/comms")
            || (req.method() == Method::GET
                && (req.uri().path() == "/api/refs" || req.uri().path().starts_with("/api/refs/")))
    }
    fn checks_caller(&self, req: &Request<Incoming>) -> bool {
        req.method() == Method::POST && req.uri().path() == "/api/comms"
    }
    fn handle<'a>(&'a self, req: Request<Incoming>, ctx: &'a Context) -> Reply<'a> {
        Box::pin(async move {
            if req.method() == Method::GET {
                let Some(read) = http_read(&req) else {
                    // Under core=rust the refusals TypeScript rendered are the family's (ACH-364).
                    if ctx.core().is_some() && is_detail_path(&req) {
                        return Ok(refused(StatusCode::BAD_REQUEST, "Give an id such as ACH-D7."));
                    }
                    return Err(req);
                };
                let Some(meta) = metadata(ctx, req.headers(), &read, None).await else {
                    return Err(req);
                };
                let asked = read.clone();
                let Some(result) = calculate(ctx, read, meta).await else {
                    if ctx.core().is_some() {
                        match &asked {
                            Read::Detail(id) => if let Some((id, _, _)) = refs::id(id) {
                                return Ok(refused(StatusCode::NOT_FOUND, &format!("There is no note or decision {id}.")));
                            },
                            Read::Search(_, Some(code)) if !refs::is_code(code) => {
                                return Ok(refused(StatusCode::BAD_REQUEST, &format!("Not a project code: {}.", Value::String(code.clone()))));
                            }
                            _ => {}
                        }
                    }
                    return Err(req);
                };
                return Ok(proxy::full(
                    StatusCode::OK,
                    "application/json; charset=utf-8",
                    result.to_string(),
                ));
            }
            // Chunked, compressed, non-JSON, oversized and upgrade requests are left wholly untouched.
            let json = req
                .headers()
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .is_some_and(|s| {
                    s.split(';')
                        .next()
                        .unwrap_or("")
                        .trim()
                        .eq_ignore_ascii_case("application/json")
                });
            if !json
                || req.headers().contains_key(header::CONTENT_ENCODING)
                || req.headers().contains_key(header::TRANSFER_ENCODING)
                || proxy::is_upgrade(&req)
            {
                return Err(req);
            }
            let token = req
                .headers()
                .get(header::AUTHORIZATION)
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.strip_prefix("Bearer "))
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let Some(token) = token else { return Err(req) };
            let (parts, bytes) =
                match proxy::read_small_body(req, BODY_LIMIT, std::time::Duration::from_secs(30))
                    .await
                {
                    proxy::SmallBody::Read(parts, bytes) => (parts, bytes),
                    proxy::SmallBody::Untouched(req) => return Err(req),
                    proxy::SmallBody::Failed(response) => return Ok(response),
                };
            if let Some((tool, read)) = serde_json::from_slice::<Value>(&bytes)
                .ok()
                .as_ref()
                .and_then(tool_read)
            {
                if let Some(meta) =
                    metadata(ctx, &parts.headers, &read, Some((&token, &tool))).await
                {
                    if let Some(result) = calculate(ctx, read, meta).await {
                        if let Some(response) = bridge(
                            ctx,
                            &parts.headers,
                            "result",
                            json!({"token":token,"tool":tool,"result":result}),
                            true,
                        )
                        .await
                        {
                            return Ok(response);
                        }
                    }
                }
            }
            Ok(proxy::forward_buffered(ctx.upstream, parts, bytes).await)
        })
    }
}
