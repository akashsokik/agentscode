//! ACH-303 / R5b: read-only PR mapping, details and process-local caches.
//!
//! Switched off by default. TypeScript remains the sole issue-store writer until R11: lists
//! containing merged PRs are declined before caching, because githubMerges may close an issue or
//! broadcast state. A detail belongs to the process whose list cache authorized its ID: native
//! detail errors never fall through to an empty TS list cache (ACH-N221).

mod cache;
mod gh;
// The looking tools find a project's repo the same way (core/gh_tools.rs, ACH-535).
pub(crate) use gh::repo_of;
#[cfg(test)]
pub(crate) use gh::repo_from_remote;
mod normalize;

use crate::family::{Context, Family, Reply};
use bytes::Bytes;
use futures_util::{stream::FuturesUnordered, StreamExt};
use http_body_util::{BodyExt, Full, Limited};
use hyper::{body::Incoming, header, Method, Request, Response};
use hyper_util::rt::TokioIo;
use indexmap::IndexMap;
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    path::Path,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::net::TcpStream;

#[derive(Default)]
pub struct Prs {
    list: cache::Cache,
    details: cache::Cache,
}

enum Ask {
    Invalid,
    Unlisted,
    List {
        refresh: bool,
    },
    Detail {
        repo: String,
        number: u64,
        refresh: bool,
    },
}

fn route(path: &str) -> &str {
    path.strip_suffix('/').unwrap_or(path)
}

fn js_number(text: &str) -> Option<f64> {
    // ECMAScript StringNumericLiteral whitespace; Rust's trim also accepts U+0085, which JS does not.
    let text = text.trim_matches(|c: char| matches!(c, '\u{0009}'..='\u{000d}' | ' ' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'));
    if text.is_empty() {
        return Some(0.0);
    }
    for (prefix, base) in [
        ("0x", 16),
        ("0X", 16),
        ("0o", 8),
        ("0O", 8),
        ("0b", 2),
        ("0B", 2),
    ] {
        if let Some(digits) = text.strip_prefix(prefix) {
            if digits.is_empty() {
                return None;
            }
            return digits.chars().try_fold(0.0, |n, digit| {
                Some(n * f64::from(base) + f64::from(digit.to_digit(base)?))
            });
        }
    }
    text.parse().ok()
}

fn ask<B>(req: &Request<B>) -> Option<Ask> {
    // Express 5 uses Node's simple querystring parser: maxKeys=1000 (empty pairs count), literal
    // bracketed keys, and duplicate keys become arrays. app.ts's query() accepts strings only.
    let query = req
        .uri()
        .query()
        .unwrap_or("")
        .split('&')
        .take(1000)
        .collect::<Vec<_>>()
        .join("&");
    let uri = format!("/?{query}").parse().ok()?;
    let pairs = axum::extract::Query::<Vec<(String, String)>>::try_from_uri(&uri)
        .ok()?
        .0;
    let get = |key: &str| {
        let mut values = pairs.iter().filter(|(k, _)| k == key);
        let value = values.next().map(|(_, value)| value.as_str());
        if values.next().is_some() {
            None
        } else {
            value
        }
    };
    let refresh = get("refresh") == Some("1");
    if route(req.uri().path()) == "/api/github/prs" {
        return Some(Ask::List { refresh });
    }
    let repo = get("repo").unwrap_or("");
    let Some(n) = js_number(get("number").unwrap_or("")) else {
        return Some(Ask::Invalid);
    };
    if !gh::valid_repo(repo) || !n.is_finite() || n < 1.0 || n.fract() != 0.0 {
        return Some(Ask::Invalid);
    }
    // A native list contains only safe integer IDs; a larger number cannot name any of them.
    if n > 9_007_199_254_740_991.0 {
        return Some(Ask::Unlisted);
    }
    Some(Ask::Detail {
        repo: repo.to_string(),
        number: n as u64,
        refresh,
    })
}

/// github.ts isDetailRepo: owner/name as gh takes it, neither part `.` or `..`.
pub(crate) fn is_detail_repo(repo: &str) -> bool {
    gh::valid_repo(repo)
}

/// githubPrs.ts isProjectRepo (ACH-420, a paired device's PR detail): whether `repo` is the GitHub
/// repository of one of these project folders that exists, in any case.
pub(crate) async fn is_project_repo(paths: Vec<std::path::PathBuf>, repo: &str) -> bool {
    let wanted = repo.to_lowercase();
    let lookups = paths.into_iter().filter(|p| p.is_dir()).map(|p| async move { gh::repo_of(&p).await });
    futures_util::future::join_all(lookups).await.into_iter().flatten().any(|own| own.to_lowercase() == wanted)
}

/// `message.slice(0, 300)`: 300 UTF-16 units; a cut through a surrogate pair leaves half of it,
/// which becomes U+FFFD as JSON gives it to the page.
fn js_slice_300(message: &str) -> String {
    let units: Vec<u16> = message.encode_utf16().take(300).collect();
    String::from_utf16_lossy(&units)
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

/// Read the existing public snapshot from the TS writer; state.json is debounced and cannot prove
/// the complete current project inventory. This uses the caller's already-verified local key and
/// only loopback ctx.upstream. No new TS endpoint or notification bridge is introduced.
async fn snapshot(ctx: &Context, req: &Request<Incoming>) -> Option<Value> {
    // Under core=rust the core holds the projects and the agents; TypeScript's state is not theirs.
    // `exists` is refreshProjects' reading, taken now.
    if let Some(core) = ctx.core() {
        let store = core.store.lock().await;
        let projects: Vec<Value> = store.projects().map(|p| {
            let mut p = p.clone();
            let exists = p["path"].as_str().is_some_and(|path| Path::new(path).is_dir());
            p["exists"] = json!(exists);
            p
        }).collect();
        return Some(json!({ "projects": projects, "agents": store.agents().cloned().collect::<Vec<_>>() }));
    }
    let key = req.headers().get("x-podcode-user")?.clone();
    tokio::time::timeout(Duration::from_secs(5), async {
        let stream = TcpStream::connect(("127.0.0.1", ctx.upstream)).await.ok()?;
        let (mut sender, connection) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
            .await
            .ok()?;
        tokio::spawn(async move {
            let _ = connection.await;
        });
        let request = Request::builder()
            .uri("/api/state")
            .header(header::HOST, format!("127.0.0.1:{}", ctx.upstream))
            .header("x-podcode-user", key)
            .body(Full::new(Bytes::new()))
            .ok()?;
        let response = sender.send_request(request).await.ok()?;
        if response.status() != 200 {
            return None;
        }
        let bytes = Limited::new(response.into_body(), 64 * 1024 * 1024)
            .collect()
            .await
            .ok()?
            .to_bytes();
        let state: Value = serde_json::from_slice(&bytes).ok()?;
        state["projects"].as_array()?;
        state["agents"].as_array()?;
        Some(state)
    })
    .await
    .ok()
    .flatten()
}

impl Prs {
    /// The list, as githubPrs.ts read() makes it. `native` (core=rust): nothing can be handed to
    /// TypeScript, so what is declined otherwise is answered here: merged PRs, two failures that
    /// differ (open's is taken, as its read starts first), a long non-ASCII reason (cut at 300 UTF-16
    /// units), and the skipped list sorted by localeCompare (ICU, collate.rs). A PR gh gives in a
    /// shape TypeScript alone would map (a non-integer number) is left out and logged.
    async fn read_list(&self, ctx: &Context, req: &Request<Incoming>) -> Option<Value> {
        let native = ctx.core().is_some();
        let state = snapshot(ctx, req).await?;
        // Paired-machine routing remains TS's responsibility. Never interpret a remote path as a
        // local folder, or expose its agents as the author of a local PR.
        let projects: Vec<_> = state["projects"]
            .as_array()?
            .iter()
            .filter(|p| p.get("machine").is_none())
            .collect();
        let agents: Vec<_> = state["agents"]
            .as_array()?
            .iter()
            .filter(|a| a.get("machine").is_none())
            .cloned()
            .collect();
        let mut codes = HashSet::from(["ALL".to_string()]);
        let mut skipped = Vec::new();
        let mut lookups = Vec::new();
        for project in projects {
            project["id"].as_str()?;
            project["name"].as_str()?;
            let path = project["path"].as_str()?;
            if let Some(code) = project["code"].as_str().filter(|s| !s.is_empty()) {
                codes.insert(code.to_string());
            }
            if !project["exists"].as_bool()? {
                skipped
                    .push(json!({"project": project["name"], "reason": "The folder is missing."}));
            } else {
                lookups.push(async move { (project, gh::repo_of(Path::new(path)).await) });
            }
        }
        let mut repos: IndexMap<String, Vec<&Value>> = IndexMap::new();
        // Resolve remotes concurrently, then group checkouts in the original project order.
        // A faster git process must not change the first project shown for a shared repo.
        for (project, repo) in futures_util::future::join_all(lookups).await {
            if let Some(repo) = repo {
                repos.entry(repo).or_default().push(project);
            } else {
                skipped.push(json!({"project": project["name"], "reason": "No GitHub remote."}));
            }
        }
        let mut reads = FuturesUnordered::new();
        for (repo, owners) in repos {
            reads.push(async move {
                let open_args = gh::list_args(&repo, false);
                let merged_args = gh::list_args(&repo, true);
                let (open, merged) = tokio::join!(gh::run(&open_args), gh::run(&merged_args));
                (repo, owners, open, merged)
            });
        }
        let mut pull_requests = Vec::new();
        let mut fatal = None;
        while let Some((repo, owners, open, merged)) = reads.next().await {
            let (open, merged) = (open?, merged?);
            if let (Err(a), Err(b)) = (&open, &merged) {
                // TS Promise.all reports whichever failure arrives first. Do not invent an order
                // when the two commands fail differently (unless there is no one to hand it to).
                if !native && (a.message != b.message || a.fatal != b.fatal) {
                    return None;
                }
            }
            match (open, merged) {
                (Ok(open), Ok(merged)) => {
                    let owners: Vec<_> = owners
                        .iter()
                        .map(|p| {
                            let mut owner = json!({"id": p["id"], "name": p["name"]});
                            if let Some(code) = p["code"].as_str().filter(|s| !s.is_empty()) {
                                owner["code"] = json!(code);
                            }
                            owner
                        })
                        .collect();
                    for out in [open, merged] {
                        let raw: Value =
                            serde_json::from_str(if out.is_empty() { "[]" } else { &out }).ok()?;
                        let Some(list) = raw.as_array() else { continue };
                        for raw in list {
                            let Some(mut pr) = normalize::pr(raw, &repo, &codes, &agents) else {
                                if native {
                                    eprintln!("podcode-core: a pull request of {repo} was left out: gh gave it in a shape the core does not map");
                                    continue;
                                }
                                return None;
                            };
                            if pr["state"] == "merged" && !native {
                                return None;
                            }
                            pr["projects"] = json!(owners);
                            pull_requests.push(pr);
                        }
                    }
                }
                (Err(error), _) | (_, Err(error)) => {
                    if error.fatal {
                        fatal = Some(error.message);
                    } else {
                        if !native && !error.message.is_ascii() && error.message.encode_utf16().count() > 300 {
                            return None;
                        }
                        let reason = js_slice_300(&error.message);
                        for project in owners {
                            skipped.push(json!({"project": project["name"], "reason": reason}));
                        }
                    }
                }
            }
        }
        // TS sorts skipped names with localeCompare. Without its ICU collation, only a zero/one
        // element result has provably identical ordering; larger skipped lists stay with TS.
        if skipped.len() > 1 {
            if !native {
                return None;
            }
            skipped.sort_by(|a, b| podcode_core::collate::locale_compare(a["project"].as_str().unwrap_or(""), b["project"].as_str().unwrap_or("")));
        }
        let mut result = json!({"pullRequests": if fatal.is_some() { vec![] } else { pull_requests }, "skipped": skipped});
        if let Some(error) = fatal {
            result["error"] = json!(error);
        }
        result["fetchedAt"] = json!(now());
        Some(result)
    }

    async fn answer(
        &self,
        ctx: &Context,
        req: &Request<Incoming>,
        ask: Ask,
    ) -> Option<(u16, Value)> {
        match ask {
            Ask::Invalid => Some((
                400,
                json!({"error": "Give a repo (owner/name) and a pull request number."}),
            )),
            Ask::Unlisted => match self.list.peek("list").await {
                Some(_) => Some((404, json!({"error": "No such pull request in your projects."}))),
                // Under core=rust no TypeScript list exists to own it: unlisted.
                None if ctx.core().is_some() => Some((404, json!({"error": "No such pull request in your projects."}))),
                None => None,
            },
            Ask::List { refresh } => self
                .list
                .read("list", refresh, now(), 1, || async {
                    let value = self.read_list(ctx, req).await.ok_or(cache::Error::Forward)?;
                    // manager.ts onRead: a list read without an error feeds githubMerges (ACH-386).
                    if let Some(core) = ctx.core().filter(|_| value.get("error").is_none()) {
                        core.github_merges(&value, |error| {
                            eprintln!("[issue-links] the merged pull requests' issues were not closed: {error}");
                        });
                    }
                    Ok(value)
                })
                .await
                .ok()
                .map(|value| (200, value)),
            Ask::Detail {
                repo,
                number,
                refresh,
            } => {
                let id = format!("{repo}#{number}");
                let not_listed = || Some((404, json!({"error": "No such pull request in your projects."})));
                let Some(list) = self.list.peek("list").await else {
                    // detail(): with no list read yet, nothing is listed (core=rust: nothing to hand on).
                    return if ctx.core().is_some() { not_listed() } else { None };
                };
                if !list["pullRequests"]
                    .as_array()?
                    .iter()
                    .any(|pr| pr["id"] == id)
                {
                    return Some((
                        404,
                        json!({"error": "No such pull request in your projects."}),
                    ));
                }
                // The list's owner must also answer errors: TS has not authorized this ID in its
                // own cache. Failure outcomes coalesce but never become a cached detail.
                let result = self
                    .details
                    .read(&id, refresh, now(), 100, || async {
                        let out = gh::run(&gh::detail_args(&repo, number))
                            .await
                            .ok_or_else(|| {
                                cache::Error::Http(
                                    "gh failed: could not read the pull request.".into(),
                                )
                            })?
                            .map_err(|error| cache::Error::Http(error.message))?;
                        let raw: Value =
                            serde_json::from_str(if out.is_empty() { "{}" } else { &out })
                                .map_err(|error| {
                                    cache::Error::Http(format!("Invalid JSON from gh: {error}"))
                                })?;
                        normalize::detail(&raw, &repo, number, now()).ok_or_else(|| {
                            let field = if raw.is_null() {
                                "files"
                            } else if raw["files"]
                                .as_array()
                                .is_some_and(|files| files.iter().any(Value::is_null))
                            {
                                "path"
                            } else {
                                "oid"
                            };
                            cache::Error::Http(format!(
                                "Cannot read properties of null (reading '{field}')"
                            ))
                        })
                    })
                    .await;
                match result {
                    Ok(value) => Some((200, value)),
                    Err(cache::Error::Http(error)) => Some((500, json!({"error": error}))),
                    Err(cache::Error::Forward) => {
                        unreachable!("an owned detail never changes cache owner")
                    }
                }
            }
        }
    }
}

impl Family for Prs {
    fn name(&self) -> &'static str {
        "prs"
    }
    fn owns(&self, req: &Request<Incoming>) -> bool {
        matches!(*req.method(), Method::GET | Method::HEAD)
            && matches!(
                route(req.uri().path()),
                "/api/github/prs" | "/api/github/prs/detail"
            )
    }
    fn handle<'a>(&'a self, req: Request<Incoming>, ctx: &'a Context) -> Reply<'a> {
        Box::pin(async move {
            let Some(ask) = ask(&req) else {
                return Err(req);
            };
            let Some((status, value)) = self.answer(ctx, &req, ask).await else {
                return Err(req);
            };
            let bytes = value.to_string();
            let response = Response::builder()
                .status(status)
                .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
                .header(header::CONTENT_LENGTH, bytes.len())
                .body(
                    Full::new(if req.method() == Method::HEAD {
                        Bytes::new()
                    } else {
                        Bytes::from(bytes)
                    })
                    .map_err(|never| match never {})
                    .boxed_unsync(),
                )
                .unwrap();
            Ok(response)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_skipped_reason_is_cut_as_javascript_slices() {
        assert_eq!(js_slice_300(&"a".repeat(400)), "a".repeat(300));
        let emoji = format!("{}😀", "a".repeat(299));
        assert_eq!(js_slice_300(&emoji), format!("{}\u{fffd}", "a".repeat(299)), "half a surrogate pair");
        assert_eq!(js_slice_300("é".repeat(400).as_str()).chars().count(), 300, "one unit each");
    }

    #[test]
    fn query_numbers_and_simple_parser_match_ts() {
        let request = |path: &str| Request::builder().uri(path).body(()).unwrap();
        assert!(matches!(
            ask(&request("/api/github/prs?refresh=1&refresh=0")),
            Some(Ask::List { refresh: false })
        ));
        for number in [
            "57",
            "5.7e1",
            "0x39",
            "0X39",
            "0o71",
            "0b111001",
            "%EF%BB%BF57",
            "%2057%20",
            "57.",
        ] {
            assert!(
                matches!(
                    ask(&request(&format!(
                        "/api/github/prs/detail/?repo=org%2F.github&number={number}"
                    ))),
                    Some(Ask::Detail { number: 57, .. })
                ),
                "{number}"
            );
        }
        for suffix in [
            "number=0",
            "number=1.5",
            "number=NaN",
            "number=Infinity",
            "number=57&number=57",
            "number[]=57",
            "number=%C2%8557",
            "number=%2B0x39",
        ] {
            assert!(
                matches!(
                    ask(&request(&format!(
                        "/api/github/prs/detail?repo=org%2Frepo&{suffix}"
                    ))),
                    Some(Ask::Invalid)
                ),
                "{suffix}"
            );
        }
        assert!(matches!(
            ask(&request(
                "/api/github/prs/detail?repo=o%2Fr&number=9007199254740992"
            )),
            Some(Ask::Unlisted)
        ));
        let limit = format!(
            "/api/github/prs/detail?{}repo=o%2Fr&number=57",
            "&".repeat(1000)
        );
        assert!(matches!(ask(&request(&limit)), Some(Ask::Invalid)));
    }
}
