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
