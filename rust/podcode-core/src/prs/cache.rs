//! The in-memory caches in server/githubPrs.ts. No PR cache is persisted on disk.

use indexmap::IndexMap;
use serde_json::Value;
use std::{collections::HashMap, future::Future, sync::Arc};
use tokio::sync::{Mutex, OnceCell};

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum Error {
    Forward,
    Http(String),
}
type Read = Arc<OnceCell<Result<Value, Error>>>;

#[derive(Default)]
struct State {
    values: IndexMap<String, Value>,
    reads: HashMap<String, Read>,
}

#[derive(Default)]
pub(super) struct Cache(Mutex<State>);

fn fresh(value: &Value, now: u64, refresh: bool) -> bool {
    value["fetchedAt"].as_u64().is_some_and(|at| {
        // A wall-clock adjustment backwards also leaves a TS cache fresh (negative age).
        now < at || now - at < if refresh { 10_000 } else { 60_000 }
    })
}

impl Cache {
    pub async fn peek(&self, key: &str) -> Option<Value> {
        self.0.lock().await.values.get(key).cloned()
    }

    pub async fn read<F: Future<Output = Result<Value, Error>>>(
        &self,
        key: &str,
        refresh: bool,
        now: u64,
        capacity: usize,
        read: impl FnOnce() -> F,
    ) -> Result<Value, Error> {
        let pending = {
            let mut state = self.0.lock().await;
            if let Some(value) = state.values.get(key).filter(|v| fresh(v, now, refresh)) {
                return Ok(value.clone());
            }
            state.reads.entry(key.to_string()).or_default().clone()
        };
        // Same-key reads coalesce; different PRs read independently. If the initiating HTTP
        // request is cancelled, OnceCell allows another waiter to finish the read.
        let result = pending.get_or_init(read).await.clone();
        let mut state = self.0.lock().await;
        if state
            .reads
            .get(key)
            .is_some_and(|p| Arc::ptr_eq(p, &pending))
        {
            state.reads.remove(key);
            if let Ok(value) = &result {
                state.values.insert(key.to_string(), value.clone());
                if state.values.len() > capacity {
                    state.values.shift_remove_index(0);
                }
            } else if result == Err(Error::Forward) {
                // A declined list may now be served by TS (including issue-store effects).
                // Never keep serving an older Rust copy after that handoff.
                state.values.shift_remove(key);
            }
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[tokio::test]
    async fn cache_ttl_refresh_floor_and_first_insertion_eviction_match_ts() {
        let cache = Cache::default();
        let initial = json!({"fetchedAt": 1_000});
        cache
            .read("a", false, 1_000, 2, || async { Ok(initial.clone()) })
            .await
            .unwrap();
        assert_eq!(
            cache
                .read("a", true, 10_999, 2, || async { panic!("refresh floor") })
                .await,
            Ok(initial.clone())
        );
        assert_eq!(
            cache
                .read("a", false, 60_999, 2, || async { panic!("normal TTL") })
                .await,
            Ok(initial)
        );
        cache
            .read("b", false, 1_000, 2, || async {
                Ok(json!({"fetchedAt": 1_000}))
            })
            .await
            .unwrap();
        cache
            .read("a", true, 11_000, 2, || async {
                Ok(json!({"fetchedAt": 11_000}))
            })
            .await
            .unwrap();
        cache
            .read("c", false, 11_000, 2, || async {
                Ok(json!({"fetchedAt": 11_000}))
            })
            .await
            .unwrap();
        assert!(
            cache.peek("a").await.is_none(),
            "updating a Map key must not move its position"
        );
        assert!(cache.peek("b").await.is_some());
        assert_eq!(
            cache
                .read("b", false, 61_000, 2, || async { Err(Error::Forward) })
                .await,
            Err(Error::Forward)
        );
        assert!(
            cache.peek("b").await.is_none(),
            "a TS handoff invalidates the Rust copy"
        );
    }

    #[tokio::test]
    async fn a_failed_observer_is_reported_once_and_does_not_fail_the_read() {
        let home = tempfile::tempdir().unwrap();
        let core = crate::core_runtime::Runtime::boot(home.path(), vec![]).unwrap();
        core.set_github_merges(Arc::new(|list| {
            assert_eq!(list["fetchedAt"], 1_000_000);
            Err("listener broke".into())
        }));
        let cache = Cache::default();
        let errors = std::sync::Mutex::new(Vec::new());
        let value = json!({"pullRequests": [], "fetchedAt": 1_000_000});
        for _ in 0..2 {
            let result = cache.read("list", false, 1_000_000, 1, || async {
                core.github_merges(&value, |error| errors.lock().unwrap().push(error));
                Ok(value.clone())
            }).await;
            assert_eq!(result, Ok(value.clone()));
        }
        assert_eq!(*errors.lock().unwrap(), ["listener broke"]);
    }

    #[tokio::test]
    async fn overlapping_reads_share_one_result() {
        let cache = Cache::default();
        let reads = AtomicUsize::new(0);
        let read = || async {
            reads.fetch_add(1, Ordering::SeqCst);
            tokio::task::yield_now().await;
            Ok(json!({"fetchedAt": 1, "value": 42}))
        };
        let (a, b) = tokio::join!(
            cache.read("pr", false, 1, 100, read),
            cache.read("pr", false, 1, 100, read)
        );
        assert_eq!(a, b);
        assert_eq!(reads.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn errors_are_shared_but_never_cached_or_sent_to_another_owner() {
        let cache = Cache::default();
        let reads = AtomicUsize::new(0);
        let read = || async {
            reads.fetch_add(1, Ordering::SeqCst);
            tokio::task::yield_now().await;
            Err(Error::Http("gh failed".into()))
        };
        let (a, b) = tokio::join!(
            cache.read("pr", false, 1, 100, read),
            cache.read("pr", false, 1, 100, read)
        );
        assert_eq!(a, Err(Error::Http("gh failed".into())));
        assert_eq!(a, b);
        assert_eq!(reads.load(Ordering::SeqCst), 1);
        assert!(cache.peek("pr").await.is_none());
        assert!(cache.read("pr", false, 2, 100, read).await.is_err());
        assert_eq!(reads.load(Ordering::SeqCst), 2);
    }
}

// ACH-546: run the service with an isolated PATH. No installed gh can answer "missing",
// and the cache's clock can be advanced without a minute-long sleep.
#[cfg(all(test, unix))]
mod service_tests {
    use crate::{events::NoHooks, family::Context, proxy, prs::Prs};
    use bytes::Bytes;
    use http_body_util::{BodyExt, Full};
    use hyper::Request;
    use serde_json::{json, Value};
    use std::{fs, os::unix::fs::PermissionsExt, sync::{Arc, Mutex}};

    const KEY: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    async fn list(port: u16) -> Value {
        let mut sender = proxy::connect::<Full<Bytes>>(port).await.unwrap();
        let request = Request::get("/api/github/prs").header("host", "localhost").header("x-podcode-user", KEY)
            .body(Full::new(Bytes::new())).unwrap();
        let response = sender.send_request(request).await.unwrap();
        assert_eq!(response.status(), 200);
        serde_json::from_slice(&response.into_body().collect().await.unwrap().to_bytes()).unwrap()
    }

    async fn expire(prs: &Prs) {
        let mut state = prs.list.0.lock().await;
        let list = state.values.get_mut("list").unwrap();
        list["fetchedAt"] = json!(list["fetchedAt"].as_u64().unwrap() - 60_001);
    }

    #[tokio::test]
    async fn fresh_successes_notify_once_and_failures_keep_their_scope() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        if std::env::var_os("ACH546_PRS_CHILD").is_none() {
            let name = std::thread::current().name().unwrap().to_string();
            let out = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", &name]).env("PATH", root.canonicalize().unwrap()).env("ACH546_PRS_CHILD", "1")
                .current_dir(root).output().unwrap();
            let log = String::from_utf8_lossy(&out.stdout);
            assert!(out.status.success() && log.contains("1 passed"), "{log} {}", String::from_utf8_lossy(&out.stderr));
            return;
        }

        let bin = std::env::current_dir().unwrap();
        assert_eq!(std::env::var_os("PATH").unwrap(), bin.as_os_str());
        assert!(fs::read_dir(&bin).unwrap().next().is_none());
        let program = |name: &str, body: &str| {
            let file = bin.join(name);
            fs::write(&file, format!("#!/bin/sh\n{body}\n")).unwrap();
            fs::set_permissions(file, fs::Permissions::from_mode(0o755)).unwrap();
        };
        program("git", r#"case "$PWD" in */orca-site) echo git@github.com:o/s.git ;; *) echo git@github.com:o/r.git ;; esac"#);
        let projects = ["agent-comms-harness", "orca-site"].map(|name| {
            let path = root.join(name);
            fs::create_dir(&path).unwrap();
            json!({"id":name,"name":name,"path":path})
        });
        fs::write(root.join("state.json"), json!({"projects":projects,"agents":[]}).to_string()).unwrap();
        let core = crate::core_runtime::Runtime::boot(root, vec![]).unwrap();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let log = seen.clone();
        core.set_github_merges(Arc::new(move |list| {
            log.lock().unwrap().push(list.clone());
            Ok(())
        }));
        let context = Context::new(root.to_owned(), 0, Some(KEY.into()));
        context.set_core(core);
        let prs = Arc::new(Prs::default());
        let front = proxy::Front { upstream: 0, hooks: Arc::new(NoHooks), families: vec![prs.clone()], context };
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(proxy::serve(listener, Some(Arc::new(front))));

        let missing = list(port).await;
        assert!(missing["error"].as_str().unwrap().contains("not installed"));
        assert_eq!(missing["pullRequests"], json!([]));
        assert!(seen.lock().unwrap().is_empty());
        program("gh", "echo 'not logged in' >&2; exit 1");
        expire(&prs).await;
        assert!(list(port).await["error"].as_str().unwrap().contains("not logged in"));
        assert!(seen.lock().unwrap().is_empty());

        program("gh", r#"if [ "$4" = o/s ]; then echo 'HTTP 404: Not Found' >&2; exit 1; fi
echo '[]'"#);
        expire(&prs).await;
        let partial = list(port).await;
        assert!(partial.get("error").is_none());
        assert_eq!(partial["skipped"], json!([{"project":"orca-site","reason":"gh failed: HTTP 404: Not Found"}]));
        assert_eq!(list(port).await, partial);
        assert!(partial["fetchedAt"].is_u64());
        assert_eq!(seen.lock().unwrap().as_slice(), std::slice::from_ref(&partial));
        program("gh", "echo '[]'");
        expire(&prs).await;
        let next = list(port).await;
        assert_eq!(next["skipped"], json!([]));
        assert_eq!(*seen.lock().unwrap(), [partial, next]);
    }
}
