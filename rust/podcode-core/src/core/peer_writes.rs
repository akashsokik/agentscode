//! Ordered persistence for ordinary agent-to-agent mail. Only mail can overlap a
//! previous publication. The turn actor, shutdown and all other Store callers
//! wait for the published prefix before they see the changed records.
use super::hub::CoreHub;
use crate::state::store::Store;
#[cfg(unix)]
#[path = "peer_files.rs"]
mod peer_files;
use podcode_core::core_routes::events::{Audience, ServerEvent};
use serde_json::Value;
use std::{
    hash::{DefaultHasher, Hash, Hasher},
    path::PathBuf,
    sync::{mpsc, Arc, OnceLock},
    thread,
};
use tokio::sync::{oneshot, Mutex, MutexGuard, OwnedSemaphorePermit, Semaphore};

const LIMIT: u32 = 64;
const LANES: usize = 4;

pub struct StoreGate {
    state: Mutex<Store>,
    slots: Arc<Semaphore>,
    workers: OnceLock<Option<Workers>>,
}

impl StoreGate {
    pub fn new(store: Store) -> Self {
        Self {
            state: Mutex::new(store),
            slots: Arc::new(Semaphore::new(LIMIT as usize)),
            workers: OnceLock::new(),
        }
    }

    // Delivery and completion already hold the publication barrier. They can
    // use the same append handles as queued entries without reordering them.
    pub(super) fn append_peer(&self, store: &Store, entry: &Value) -> std::io::Result<()> {
        #[cfg(unix)]
        if let Some(Some(workers)) = self.workers.get() {
            let id = entry["agentId"].as_str().unwrap_or_default();
            let mut files = workers.lane(id).files.lock().unwrap();
            if !files.is_empty() {
                return files.append(store.data_dir(), entry);
            }
        }
        store.append_entry(entry)
    }

    pub async fn lock(&self) -> MutexGuard<'_, Store> {
        let state = self.state.lock().await;
        // Hold admission closed as we wait. Workers never need the Store.
        self.settled().await;
        state
    }

    pub fn blocking_lock(&self) -> MutexGuard<'_, Store> {
        let state = self.state.blocking_lock();
        if self.slots.available_permits() != LIMIT as usize {
            let workers = self
                .workers
                .get()
                .and_then(Option::as_ref)
                .expect("pending mail has workers");
            let (done, rx) = oneshot::channel();
            workers
                .publish
                .send(Commit {
                    effects: Vec::new(),
                    done,
                    _slot: None,
                })
                .expect("mail publisher stopped");
            rx.blocking_recv().expect("mail publisher stopped");
        }
        state
    }

    pub fn try_lock(&self) -> Result<MutexGuard<'_, Store>, &'static str> {
        let state = self.state.try_lock().map_err(|_| "store busy")?;
        if self.slots.available_permits() != LIMIT as usize {
            return Err("publishing mail");
        }
        Ok(state)
    }

    async fn settled(&self) {
        if self.slots.available_permits() != LIMIT as usize {
            drop(
                self.slots
                    .acquire_many(LIMIT)
                    .await
                    .expect("mail permits never close"),
            );
        }
    }

    // Only immutable routing facts may be read ahead of the publication barrier.
    pub(super) async fn routing<T>(&self, read: impl FnOnce(&Store) -> T) -> T {
        let state = self.state.lock().await;
        read(&state)
    }

    pub(super) async fn admit(
        &self,
        hub: &Arc<CoreHub>,
        eligible: impl FnOnce(&Store) -> bool,
    ) -> (MutexGuard<'_, Store>, Option<Batch<'_>>) {
        let state = self.state.lock().await;
        if !eligible(&state) {
            self.settled().await;
            return (state, None);
        }
        let workers = self.workers.get_or_init(|| {
            Workers::start(state.data_dir().to_owned(), hub.clone())
                .map_err(|e| {
                    eprintln!("podcode-core: using inline mail writes: {e}");
                })
                .ok()
        });
        let Some(workers) = workers else {
            return (state, None);
        };
        let slot = self
            .slots
            .clone()
            .acquire_owned()
            .await
            .expect("mail permits never close");
        (
            state,
            Some(Batch {
                workers,
                slot,
                effects: Vec::new(),
            }),
        )
    }
}

type Written = mpsc::Receiver<std::io::Result<Value>>;
enum Effect {
    Entry(Written),
    Event(Value),
}
struct Commit {
    effects: Vec<Effect>,
    done: oneshot::Sender<()>,
    _slot: Option<OwnedSemaphorePermit>,
}
type WriteJob = (Value, mpsc::Sender<std::io::Result<Value>>);
struct Lane {
    tx: mpsc::Sender<WriteJob>,
    #[cfg(unix)]
    files: Arc<std::sync::Mutex<peer_files::Files>>,
}
struct Workers {
    lanes: Vec<Lane>,
    publish: mpsc::Sender<Commit>,
}

impl Workers {
    fn lane(&self, id: &str) -> &Lane {
        let mut hash = DefaultHasher::new();
        id.hash(&mut hash);
        &self.lanes[hash.finish() as usize % LANES]
    }

    fn start(dir: PathBuf, hub: Arc<CoreHub>) -> std::io::Result<Self> {
        let mut lanes = Vec::new();
        for i in 0..LANES {
            let (tx, rx) = mpsc::channel::<WriteJob>();
            let root = dir.clone();
            #[cfg(unix)]
            let files = Arc::new(std::sync::Mutex::new(peer_files::Files::new()));
            #[cfg(unix)]
            let handles = files.clone();
            thread::Builder::new()
                .name(format!("peer-write-{i}"))
                .spawn(move || loop {
                    let (entry, ack) = match rx.recv_timeout(std::time::Duration::from_secs(2)) {
                        Ok(job) => job,
                        Err(mpsc::RecvTimeoutError::Disconnected) => break,
                        Err(mpsc::RecvTimeoutError::Timeout) => {
                            #[cfg(unix)]
                            handles.lock().unwrap().clear();
                            // Sleep indefinitely while idle. Only a new queued
                            // entry reactivates the lane's cache.
                            match rx.recv() {
                                Ok(job) => job,
                                Err(_) => break,
                            }
                        }
                    };
                    #[cfg(unix)]
                    let result = handles.lock().unwrap().append(&root, &entry);
                    #[cfg(not(unix))]
                    let result = crate::state::store::append_entry_in(&root, &entry);
                    let _ = ack.send(result.map(|()| entry));
                })?;
            lanes.push(Lane {
                tx,
                #[cfg(unix)]
                files,
            });
        }
        let (publish, rx) = mpsc::channel::<Commit>();
        thread::Builder::new()
            .name("peer-publish".into())
            .spawn(move || {
                for job in rx {
                    for effect in job.effects {
                        let frame = match effect {
                            Effect::Event(frame) => frame,
                            Effect::Entry(result) => match result
                                .recv()
                                .expect("transcript worker stopped")
                            {
                                Ok(entry) => serde_json::json!({"type":"entry", "entry":entry}),
                                Err(e) => {
                                    eprintln!("podcode-core: could not write peer transcript: {e}");
                                    continue;
                                }
                            },
                        };
                        match ServerEvent::parse(frame) {
                            Ok(event) => hub.broadcast(&event, None, Audience::All),
                            Err(e) => eprintln!("podcode-core: comms event not sent: {e}"),
                        }
                    }
                    drop(job._slot);
                    let _ = job.done.send(());
                }
            })?;
        Ok(Self { lanes, publish })
    }
}

pub(super) struct Batch<'a> {
    workers: &'a Workers,
    slot: OwnedSemaphorePermit,
    effects: Vec<Effect>,
}

impl Batch<'_> {
    pub fn event(&mut self, frame: Value) {
        self.effects.push(Effect::Event(frame));
    }

    pub fn append(&mut self, id: &str, entry: Value) {
        // The same transcript always goes to the same FIFO, regardless of the
        // direction of the message. Different transcripts can write in parallel.
        let lane = self.workers.lane(id);
        let (ack, written) = mpsc::channel();
        lane.tx
            .send((entry, ack))
            .expect("transcript worker stopped");
        self.effects.push(Effect::Entry(written));
    }

    pub fn submit(self) -> oneshot::Receiver<()> {
        let (done, rx) = oneshot::channel();
        self.workers
            .publish
            .send(Commit {
                effects: self.effects,
                done,
                _slot: Some(self.slot),
            })
            .expect("mail publisher stopped");
        rx
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn cancelled_receipt_still_orders_events_and_store_readers() {
        let home = tempfile::tempdir().unwrap();
        let gate = Arc::new(StoreGate::new(Store::open(home.path()).unwrap()));
        let hub = Arc::new(CoreHub::default());
        let (_, mut frames) = hub.join_with_events(None, Vec::new());
        // Stand in for a writer so the ordering assertions never depend on disk speed.
        let (release, stalled) = mpsc::channel();
        let (lock, first) = gate.admit(&hub, |_| true).await;
        let mut first = first.unwrap();
        first.effects.push(Effect::Entry(stalled));
        first.event(json!({"type":"message","message":{"id":"first"}}));
        drop(first.submit());
        drop(lock);

        let (lock, second) = gate.admit(&hub, |_| true).await;
        let mut second = second.unwrap();
        second.event(json!({"type":"message","message":{"id":"second"}}));
        let mut done = second.submit();
        drop(lock);
        assert!(gate.try_lock().is_err());
        assert!(futures_util::poll!(std::pin::pin!(gate.lock())).is_pending());
        assert!(done.try_recv().is_err());
        assert!(frames.try_recv().is_err());

        let reader = gate.clone();
        let blocking = tokio::task::spawn_blocking(move || drop(reader.blocking_lock()));
        release
            .send(Err(std::io::Error::other("failed append")))
            .unwrap();
        done.await.unwrap();
        blocking.await.unwrap();
        assert!(gate.try_lock().is_ok());
        for id in ["first", "second"] {
            let frame: Value = serde_json::from_str(&frames.try_recv().unwrap()).unwrap();
            assert_eq!(frame["message"]["id"], id);
        }
        assert!(frames.try_recv().is_err());
    }
}
