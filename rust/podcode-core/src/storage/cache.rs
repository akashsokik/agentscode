//! One bounded scan, coalesced even if its requesting client disconnects. An epoch comes from TS's
//! StorageUsage invalidator; a scan of an old epoch can never populate a newer epoch's cache.
use super::{Snapshot, Source};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{watch, Mutex};

#[derive(Default)]
pub struct Cache {
    state: Arc<Mutex<State>>,
}
#[derive(Default)]
struct State {
    generation: String,
    cached: Option<(Instant, Arc<Snapshot>)>,
    running: Option<Running>,
    next: u64,
}
struct Running {
    id: u64,
    generation: String,
    result: watch::Receiver<Option<Arc<Snapshot>>>,
}
impl Cache {
    pub async fn clear(&self) {
        self.state.lock().await.cached = None;
    }
    pub async fn get(
        &self,
        source: Source,
        generation: String,
        force: bool,
    ) -> Option<Arc<Snapshot>> {
        self.run(generation, force, move || super::scan(source))
            .await
    }
    async fn run<F>(&self, generation: String, force: bool, job: F) -> Option<Arc<Snapshot>>
    where
        F: FnOnce() -> Option<Snapshot> + Send + 'static,
    {
        let mut job = Some(job);
        loop {
            let (mut rx, same_generation) = {
                let mut state = self.state.lock().await;
                if state.generation != generation {
                    state.cached = None;
                    state.generation = generation.clone();
                }
                if let Some(running) = &state.running {
                    (running.result.clone(), running.generation == generation)
                } else {
                    if !force {
                        if let Some((at, value)) = &state.cached {
                            if at.elapsed() < Duration::from_secs(60) {
                                return Some(value.clone());
                            }
                        }
                    }
                    let (tx, rx) = watch::channel(None);
                    let id = state.next;
                    state.next += 1;
                    state.running = Some(Running {
                        id,
                        generation: generation.clone(),
                        result: rx.clone(),
                    });
                    let shared = self.state.clone();
                    let generation = generation.clone();
                    let job = job.take()?;
                    // This independent task survives a canceled HTTP waiter. There is still only
                    // one blocking scan, and a later request can join its completion.
                    tokio::spawn(async move {
                        let result = tokio::task::spawn_blocking(job)
                            .await
                            .ok()
                            .flatten()
                            .map(Arc::new);
                        let mut state = shared.lock().await;
                        if state
                            .running
                            .as_ref()
                            .is_some_and(|running| running.id == id)
                        {
                            if state.generation == generation {
                                state.cached = result.as_ref().map(|r| (Instant::now(), r.clone()));
                            }
                            state.running = None;
                        }
                        tx.send_replace(result);
                    });
                    (rx, true)
                }
            };
            let _ = rx.changed().await;
            if same_generation {
                return rx.borrow().clone();
            }
            // A cleanup finished while an earlier generation was still scanning. Wait for that
            // one to end, then scan fresh rather than share its stale result.
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::future::Future;
    fn snapshot(n: u64) -> Snapshot {
        Snapshot {
            started_at: "start".into(),
            measured_at: "end".into(),
            status: "complete",
            errors: 0,
            total: n,
            agents: vec![],
            shared: indexmap::IndexMap::new(),
        }
    }
    #[tokio::test]
    async fn cleanup_during_scan_never_caches_an_old_generation() {
        let cache = Arc::new(Cache::default());
        let (began, started) = tokio::sync::oneshot::channel();
        let (release, wait) = std::sync::mpsc::channel();
        let first = {
            let cache = cache.clone();
            tokio::spawn(async move {
                cache
                    .run("old".into(), false, move || {
                        began.send(()).unwrap();
                        wait.recv().unwrap();
                        Some(snapshot(10))
                    })
                    .await
            })
        };
        started.await.unwrap();
        let second = {
            let cache = cache.clone();
            tokio::spawn(async move { cache.run("new".into(), false, || Some(snapshot(20))).await })
        };
        // Ensure the new epoch is known before releasing the old scan, without time-based sleeps.
        loop {
            if cache.state.lock().await.generation == "new" {
                break;
            }
            tokio::task::yield_now().await;
        }
        release.send(()).unwrap();
        assert_eq!(first.await.unwrap().unwrap().total, 10);
        assert_eq!(second.await.unwrap().unwrap().total, 20);
        assert_eq!(
            cache
                .run("new".into(), false, || panic!("cached"))
                .await
                .unwrap()
                .total,
            20
        );
    }
    #[tokio::test]
    async fn forced_reads_coalesce_cache_expires_and_failures_retry() {
        let cache = Arc::new(Cache::default());
        let (began, started) = tokio::sync::oneshot::channel();
        let (release, wait) = std::sync::mpsc::channel();
        let first = {
            let cache = cache.clone();
            tokio::spawn(async move {
                cache
                    .run("one".into(), false, move || {
                        began.send(()).unwrap();
                        wait.recv().unwrap();
                        Some(snapshot(1))
                    })
                    .await
            })
        };
        started.await.unwrap();
        let second = cache.run("one".into(), true, || panic!("joined"));
        tokio::pin!(second);
        std::future::poll_fn(|cx| {
            assert!(second.as_mut().poll(cx).is_pending());
            std::task::Poll::Ready(())
        })
        .await;
        release.send(()).unwrap();
        let a = first.await.unwrap().unwrap();
        assert!(Arc::ptr_eq(&a, &second.await.unwrap()));
        cache.state.lock().await.cached.as_mut().unwrap().0 =
            Instant::now() - Duration::from_secs(61);
        assert_eq!(
            cache
                .run("one".into(), false, || Some(snapshot(2)))
                .await
                .unwrap()
                .total,
            2
        );
        assert!(cache.run("one".into(), true, || None).await.is_none());
        assert_eq!(
            cache
                .run("one".into(), false, || Some(snapshot(3)))
                .await
                .unwrap()
                .total,
            3
        );
    }
}
