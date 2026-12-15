//! The manager runs these hooks under the Store lock. Serialize the asynchronous
//! baseline and cleanup per runner, keeping all process reads and waits off that lock.
use engine_host::tracker::{Options, Tracker};
use tokio::sync::mpsc;

enum Event {
    Begin,
    Started {
        host: u32,
        pid: u32,
        persistent: bool,
    },
    End,
}

#[derive(Default)]
pub(super) struct TurnProcesses {
    active: bool,
    worker: Option<mpsc::UnboundedSender<Event>>,
}

impl TurnProcesses {
    pub(super) fn begin(&mut self) {
        if !self.active {
            self.active = true;
            self.send(Event::Begin);
        }
    }

    pub(super) fn started(&mut self, host: u32, pid: u32, persistent: bool) {
        if !self.active || pid <= 1 || pid > i32::MAX as u32 || pid == host {
            return;
        }
        // A send that failed before launching a CLI needs no sampler or worker.
        if self.worker.is_none() {
            let (tx, rx) = mpsc::unbounded_channel();
            tokio::spawn(track(rx, Options::default()));
            self.worker = Some(tx);
            self.send(Event::Begin);
        }
        self.send(Event::Started {
            host,
            pid,
            persistent,
        });
    }

    pub(super) fn end(&mut self) {
        if self.active {
            self.active = false;
            self.send(Event::End);
        }
    }

    fn send(&self, event: Event) {
        if let Some(tx) = &self.worker {
            let _ = tx.send(event);
        }
    }
}

async fn track(mut events: mpsc::UnboundedReceiver<Event>, options: Options) {
    let mut tracker = Tracker::new(options.clone());
    let mut persistent = false;
    let mut tracking = false;
    while let Some(event) = events.recv().await {
        match event {
            // A reused Claude session reports its PID only once. Snapshot its
            // services before each subsequent turn, even without another Started.
            Event::Begin if persistent => {
                tracker.begin_turn().await;
                tracking = true;
            }
            Event::Started {
                host,
                pid,
                persistent: keep,
            } => {
                if !tracking {
                    tracker.begin_turn().await;
                    tracking = true;
                }
                tracker.process_started_by(pid, keep, Some(host));
                persistent = keep;
            }
            Event::End if tracking => {
                if let Err(error) = tracker.end_turn().await {
                    eprintln!("[process-tracker] could not clean up turn processes: {error}");
                }
                // A one-shot CLI cannot supply the next turn's baseline.
                if !persistent {
                    tracker = Tracker::new(options.clone());
                }
                tracking = false;
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use engine_host::tracker::{Proc, Sig};
    use std::sync::{Arc, Mutex};

    #[tokio::test]
    async fn turn_order_and_host_ownership_bound_cleanup() {
        let signals = Arc::new(Mutex::new(Vec::new()));
        let sent = signals.clone();
        let options = Options {
            read: Arc::new(|| {
                Box::pin(async {
                    Ok(vec![
                        Proc::new(100, 90, "engine"),
                        Proc::new(101, 100, "wrapper"),
                        Proc::new(102, 101, "leftover"),
                        Proc::new(103, 101, "/opt/podcode-mcp"),
                        Proc::new(200, 99, "other engine"),
                        Proc::new(201, 200, "wrapper"),
                        Proc::new(202, 201, "unrelated"),
                    ])
                })
            }),
            signal: Arc::new(move |pid, sig| {
                sent.lock().unwrap().push((pid, sig));
                Ok(())
            }),
            wait: Arc::new(|_| Box::pin(async {})),
            ..Default::default()
        };
        let (tx, rx) = mpsc::unbounded_channel();
        let mut turns = TurnProcesses {
            active: false,
            worker: Some(tx),
        };
        turns.started(90, 100, false); // stale
        turns.begin();
        turns.started(90, 100, false);
        turns.end();
        turns.end();
        turns.begin();
        turns.end(); // launch failed
        turns.begin();
        turns.started(90, 200, false); // wrong host
        turns.end();
        drop(turns);
        track(rx, options).await;
        assert_eq!(
            *signals.lock().unwrap(),
            [(102, Sig::Term), (102, Sig::Kill)]
        );
    }
}
