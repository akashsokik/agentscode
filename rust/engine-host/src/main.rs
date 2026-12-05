//! podcode-engines (ACH-269, R10): PodCode's engine host. It speaks the runner protocol
//! (docs/rust-migration/runner-protocol.md) on stdin and stdout and runs the engine CLIs, one
//! adapter per engine. Today: Codex. It exits when its stdin ends, and its engine processes go with it.

mod codex;
mod describe;
mod paths;
mod protocol;
mod tracker;

use protocol::{Inbound, Out, PROTOCOL};
use serde_json::json;
use std::collections::HashMap;
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    sync::mpsc,
};

/// The adapters this build has (the hello answer).
const ENGINES: &[&str] = &["codex"];

/// A runner with a turn going: how to ask it to stop.
struct Running {
    interrupt: mpsc::Sender<codex::Stop>,
    task: tokio::task::JoinHandle<()>,
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let (tx, mut rx) = mpsc::unbounded_channel::<String>();
    let out = Out::new(tx);
    // One writer: each message is one whole line.
    let writer = tokio::spawn(async move {
        let mut stdout = tokio::io::stdout();
        while let Some(line) = rx.recv().await {
            if stdout.write_all(format!("{line}\n").as_bytes()).await.is_err() { break; }
            let _ = stdout.flush().await;
        }
    });
    let mut running: HashMap<String, Running> = HashMap::new();
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        running.retain(|_, r| !r.task.is_finished());
        if line.trim().is_empty() { continue; }
        let message: Inbound = match serde_json::from_str(&line) {
            Ok(message) => message,
            Err(err) => {
                out.log("warn", format!("skipped a malformed line: {err}"));
                continue;
            }
        };
        match message {
            Inbound::Hello { protocol } => {
                if protocol != PROTOCOL { out.log("warn", format!("the manager speaks protocol {protocol}; this host speaks {PROTOCOL}")); }
                out.raw(json!({ "t": "hello", "protocol": PROTOCOL, "host": "podcode-engines", "version": env!("CARGO_PKG_VERSION"), "engines": ENGINES }));
            }
            Inbound::Turn { runner, turn } => {
                if running.contains_key(&runner) {
                    out.hook("turnEnd", &runner, json!({ "result": { "ok": false, "summary": "", "error": "A turn is already running for this agent (the manager queues sends)." } }));
                    continue;
                }
                match turn.engine.as_str() {
                    "codex" => {
                        let (interrupt, rx) = mpsc::channel(1);
                        let task = tokio::spawn(codex::run_turn(runner.clone(), *turn, out.clone(), rx));
                        running.insert(runner, Running { interrupt, task });
                    }
                    other => out.hook("turnEnd", &runner, json!({ "result": { "ok": false, "summary": "", "error": format!("This engine host has no {other} adapter yet.") } })),
                }
            }
            Inbound::Interrupt { runner } => {
                if let Some(r) = running.get(&runner) { let _ = r.interrupt.try_send(codex::Stop::Interrupt); }
            }
            Inbound::Close { runner } => {
                // Retire the engine as codex.ts dispose does: SIGTERM, then SIGKILL after 4 s; its
                // turn ends stopped. The task finishes on its own (no abort: that would skip the TERM).
                if let Some(r) = running.get(&runner) { let _ = r.interrupt.try_send(codex::Stop::Close); }
            }
            // Engines in this build take no live changes, approvals or mail; the next turn carries settings.
            Inbound::Set { .. } | Inbound::ApprovalResult { .. } | Inbound::Mail { .. } | Inbound::Other => {}
        }
    }
    // stdin ended: the manager is gone. Stop every engine process, then let the last lines out.
    for (_, r) in running.drain() { r.task.abort(); }
    drop(out);
    let _ = writer.await;
}
