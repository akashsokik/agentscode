//! R6 (ACH-265): the Markdown reads of GET /api/refs. The agents' ref tools (POST /api/comms) are the
//! core's own (core/ref_reads.rs).
use crate::{
    family::{Context, Family, Reply},
    proxy::{self, Body},
    refs::{self, Reader},
};
use hyper::{body::Incoming, Method, Request, Response, StatusCode};
use serde_json::{json, Value};
use std::collections::HashMap;

pub struct Refs;
#[cfg(test)]
#[path = "refs_tests.rs"]
mod tests;

#[derive(Clone)]
enum Read {
    Index,
    Detail(String),
    Search(String, Option<String>),
}
impl Read {
    fn id(&self) -> Option<&str> {
        match self {
            Self::Detail(id) => Some(id),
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
/// What a notes read that failed says under core=rust (ACH-596).
const NOT_READ: &str = "The notes and decisions could not be read.";

/// app.ts's reads as Express parsed them, for what [`http_read`] leaves (ACH-596): GET /api/refs
/// ignores its query; /api/refs/search reads `q` and `code` as query() does (a repeated key is no
/// value, an unknown one is ignored, a malformed escape stays as written); /api/refs/:id ignores its
/// query. An id that is not one stays None (the 400 above).
fn lenient_read(req: &Request<Incoming>) -> Option<Read> {
    if req.method() != Method::GET {
        return None;
    }
    // Express's routing takes one trailing slash.
    let full = req.uri().path();
    let path = full.strip_suffix('/').unwrap_or(full);
    if path == "/api/refs" {
        return Some(Read::Index);
    }
    if path == "/api/refs/search" {
        let mut seen: HashMap<String, Option<String>> = HashMap::new();
        for pair in req.uri().query().unwrap_or("").split('&').filter(|s| !s.is_empty()) {
            let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
            let k = decode(k, true).unwrap_or_else(|| k.to_string());
            if !matches!(k.as_str(), "q" | "code") {
                continue;
            }
            let v = decode(v, true).unwrap_or_else(|| v.to_string());
            seen.entry(k).and_modify(|e| *e = None).or_insert(Some(v));
        }
        let mut get = |k: &str| seen.remove(k).flatten();
        return Some(Read::Search(get("q").unwrap_or_default(), get("code").filter(|s| !s.is_empty())));
    }
    let id = decode(path.strip_prefix("/api/refs/")?, false)?;
    refs::id(&id)?;
    Some(Read::Detail(id))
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

/// [`is_detail_path`] whatever the query and one trailing slash: `/api/refs/<one segment>`, not the search.
fn detail_shaped(path: &str) -> bool {
    let path = path.strip_suffix('/').unwrap_or(path);
    path.strip_prefix("/api/refs/").is_some_and(|rest| !rest.is_empty() && rest != "search" && !rest.contains('/'))
}

fn refused(status: StatusCode, error: &str) -> Response<Body> {
    proxy::full(status, "application/json; charset=utf-8", json!({ "error": error }).to_string())
}

/// coreRefs.ts coreRefsContext from the core itself (ACH-364): the projects, how many places cite
/// each id and the places that cite the one read.
async fn core_context(core: &crate::core_runtime::Runtime, read: &Read) -> Value {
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

async fn metadata(ctx: &Context, read: &Read) -> Option<Value> {
    Some(core_context(ctx.core()?, read).await)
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
                // Under core=rust nothing stands behind the family: a query Express would have read
                // leniently is read so here too (ACH-596).
                let Some(read) = http_read(&req).or_else(|| ctx.core().and_then(|_| lenient_read(&req))) else {
                    // Under core=rust the refusals TypeScript rendered are the family's (ACH-364).
                    // A detail's query is ignored there too, so its path alone decides (ACH-596).
                    if ctx.core().is_some() && (is_detail_path(&req) || detail_shaped(req.uri().path())) {
                        return Ok(refused(StatusCode::BAD_REQUEST, "Give an id such as ACH-D7."));
                    }
                    return Err(req);
                };
                let Some(meta) = metadata(ctx, &read).await else {
                    if ctx.core().is_some() {
                        return Ok(refused(StatusCode::INTERNAL_SERVER_ERROR, NOT_READ));
                    }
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
                        // apiError's 500, never a hand-back to a server that is not there (ACH-596).
                        return Ok(refused(StatusCode::INTERNAL_SERVER_ERROR, NOT_READ));
                    }
                    return Err(req);
                };
                return Ok(proxy::full(
                    StatusCode::OK,
                    "application/json; charset=utf-8",
                    result.to_string(),
                ));
            }
            // POST /api/comms is the core's (its router answers before any family).
            Err(req)
        })
    }
}
