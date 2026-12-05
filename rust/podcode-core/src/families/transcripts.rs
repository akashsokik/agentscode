//! The transcripts family (ACH-263, R4): `GET /api/agents/:id/entries`, with `?from=` (ACH-238),
//! answered from the agent's transcript by src/transcripts.rs, byte for byte what TypeScript sends.
//! Its switch is "transcripts" in rust.json. It only reads: TypeScript stays the only writer of
//! transcripts, whichever side the switch gives this route.
//!
//! It answers only what it can prove TypeScript would (ACH-N198). The front door has already proved
//! a local Host and the user's key before it hands a request here (family.rs `Context::authorized`).
//! This family proves the rest, and otherwise hands the request back (`Err(req)`) for TypeScript to
//! answer unchanged: an odd path or query (anything Express would decode or reshape), an agent not in
//! state.json (a paired machine's namespaced id, or one created since the last save, 150 ms
//! debounced), or an agent with no transcript yet. TypeScript keeps rendering every 404.

use crate::family::{Context, Family, Reply};
use crate::proxy::Body;
use crate::transcripts::Transcript;
use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::{body::Incoming, header, Method, Request, Response, StatusCode};
use serde::Deserialize;
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::SystemTime;

#[derive(Default)]
pub struct Transcripts {
    /// One cache per agent, each behind its own lock: reads of two agents never wait on each other.
    caches: Arc<Caches>,
    agents: Arc<Mutex<Agents>>,
}

type Caches = Mutex<HashMap<String, Arc<Mutex<Transcript>>>>;

/// The agent ids in state.json, as last read, and which version of the file that was.
#[derive(Default)]
struct Agents {
    version: Option<(SystemTime, u64)>,
    ids: HashSet<String>,
}

#[derive(Deserialize)]
struct StateAgents {
    #[serde(default)]
    agents: Vec<AgentId>,
}

#[derive(Deserialize)]
struct AgentId {
    id: String,
}

impl Agents {
    /// Whether the agent is in state.json. The file is read again only when the id is not known and
    /// the file changed since: an agent created since then is found; one that was removed has had its
    /// transcript moved away (manager.ts remove), which the caller checks next.
    fn has(&mut self, data_dir: &Path, id: &str) -> bool {
        if self.ids.contains(id) {
            return true;
        }
        let file = data_dir.join("state.json");
        let Ok(meta) = std::fs::metadata(&file) else { return false };
        let version = (meta.modified().unwrap_or(SystemTime::UNIX_EPOCH), meta.len());
        if self.version == Some(version) {
            return false;
        }
        let Ok(bytes) = std::fs::read(&file) else { return false };
        let Ok(state) = serde_json::from_slice::<StateAgents>(&bytes) else { return false };
        self.version = Some(version);
        self.ids = state.agents.into_iter().map(|a| a.id).collect();
        self.ids.contains(id)
    }
}

/// What a request asks for, once it passed the checks that need no file.
struct Ask {
    agent: String,
    from: Option<String>,
}

impl Transcripts {
    /// The agent id of `/api/agents/<id>/entries`, when the path is exactly that.
    fn agent_of(path: &str) -> Option<&str> {
        let id = path.strip_prefix("/api/agents/")?.strip_suffix("/entries")?;
        plain(id).then_some(id)
    }

    /// The request's checks that need no file: None hands it back to TypeScript.
    fn ask(req: &Request<Incoming>) -> Option<Ask> {
        if req.method() != Method::GET {
            return None;
        }
        let agent = Self::agent_of(req.uri().path())?.to_string();
        let mut from = None;
        for pair in req.uri().query().unwrap_or("").split('&').filter(|p| !p.is_empty()) {
            let (name, value) = pair.split_once('=').unwrap_or((pair, ""));
            // Anything Express's query parser would decode or reshape goes to TypeScript.
            if !plain(name) {
                return None;
            }
            if name == "from" {
                if from.is_some() || !(value.is_empty() || plain(value)) {
                    return None;
                }
                // `?from=` (empty) is no `from` at all in TypeScript.
                from = Some(value.to_string()).filter(|v| !v.is_empty());
            }
        }
        Some(Ask { agent, from })
    }
}

/// The answer's bytes, or None when Rust cannot be sure of it (TypeScript answers then). File work:
/// it runs on a blocking thread.
fn answer(agents: &Mutex<Agents>, caches: &Caches, data_dir: &Path, ask: &Ask) -> Option<Vec<u8>> {
    if !agents.lock().unwrap_or_else(|e| e.into_inner()).has(data_dir, &ask.agent) {
        return None;
    }
    let cache = caches.lock().unwrap_or_else(|e| e.into_inner()).entry(ask.agent.clone()).or_default().clone();
    let mut transcript = cache.lock().unwrap_or_else(|e| e.into_inner());
    let path = data_dir.join("transcripts").join(format!("{}.jsonl", ask.agent));
    if !transcript.sync(&path).ok()? {
        // No transcript (yet, or any more): TypeScript says what that means for this agent.
        drop(transcript);
        caches.lock().unwrap_or_else(|e| e.into_inner()).remove(&ask.agent);
        return None;
    }
    let mut out = Vec::new();
    transcript.write_entries(ask.from.as_deref(), &mut out);
    Some(out)
}

impl Family for Transcripts {
    fn name(&self) -> &'static str {
        "transcripts"
    }

    fn owns(&self, req: &Request<Incoming>) -> bool {
        req.method() == Method::GET && Self::agent_of(req.uri().path()).is_some()
    }

    fn handle<'a>(&'a self, req: Request<Incoming>, ctx: &'a Context) -> Reply<'a> {
        Box::pin(async move {
            let Some(ask) = Self::ask(&req) else { return Err(req) };
            // Reading and parsing is file work: off the front door's one thread, so a cold read of a
            // large transcript never holds up the requests and WebSocket frames it relays.
            let (agents, caches, data_dir) = (Arc::clone(&self.agents), Arc::clone(&self.caches), ctx.data_dir.clone());
            let body = tokio::task::spawn_blocking(move || answer(&agents, &caches, &data_dir, &ask)).await.ok().flatten();
            body.map(json).ok_or(req)
        })
    }
}

/// A 200 with JSON, as Express's res.json sends it.
fn json(body: Vec<u8>) -> Response<Body> {
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
        .header(header::CONTENT_LENGTH, body.len())
        .body(Full::new(Bytes::from(body)).map_err(|never| match never {}).boxed_unsync())
        .expect("a valid response")
}

/// Characters an id, a query name or `from` may hold for Rust to answer: nothing Express would decode.
fn plain(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~'))
}

#[cfg(test)]
#[path = "transcripts_tests.rs"]
mod tests;
