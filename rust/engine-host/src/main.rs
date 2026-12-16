//! podcode-engines (ACH-269, R10): PodCode's engine host. It speaks the runner protocol
//! (docs/rust-migration/runner-protocol.md) on stdin and stdout and runs the engine CLIs, one
//! adapter per engine. Today: Codex. It exits when its stdin ends, and its engine processes go with it.

mod agy;
mod claude;
mod codex;
mod describe;
mod orcacode;
mod paths;
mod protocol;

use protocol::{Inbound, Out, PROTOCOL};
use serde_json::json;
use std::collections::HashMap;
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    sync::mpsc,
};

/// The adapters this build has (the hello answer).
const ENGINES: &[&str] = &["codex", "claude", "orcacode", "antigravity"];

/// A runner with a turn going: how to reach it.
struct Running {
    control: Control,
    task: tokio::task::JoinHandle<()>,
}

/// Codex takes only stops; OrcaCode and agy take stops and the manager's control answers.
enum Control {
    Codex(mpsc::Sender<codex::Stop>),
    Turn(mpsc::UnboundedSender<orcacode::TurnCmd>),
}

impl Running {
    fn stop(&self, how: codex::Stop) {
        match &self.control {
            Control::Codex(tx) => { let _ = tx.try_send(how); }
            Control::Turn(tx) => { let _ = tx.send(orcacode::TurnCmd::Stop(how)); }
        }
    }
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
    // Claude: one long-lived session per runner (claude.rs), and the one-shot queries beside them.
    let mut sessions: HashMap<String, mpsc::UnboundedSender<claude::Cmd>> = HashMap::new();
    let mut session_tasks = Vec::new();
    let mut queries: HashMap<String, mpsc::Sender<()>> = HashMap::new();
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
                if turn.engine == "claude" {
                    let session = sessions.entry(runner.clone()).or_insert_with(|| {
                        let (tx, rx) = mpsc::unbounded_channel();
                        session_tasks.push(tokio::spawn(claude::run_session(runner.clone(), out.clone(), rx)));
                        tx
                    });
                    let _ = session.send(claude::Cmd::Turn(turn));
                    continue;
                }
                // The manager sends a turn only after the last one's turnEnd, which a turn writes before
                // its own cleanup is over (the engine's process reaped, its files removed): the next
                // turn waits for that, a while, rather than being refused (ACH-346). One still going
                // after the wait really is a second turn at once, and is refused.
                let previous = running.remove(&runner).map(|r| r.task).filter(|t| !t.is_finished());
                let after = |run: std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>>| {
                    let (out, runner) = (out.clone(), runner.clone());
                    async move {
                        if let Some(previous) = previous {
                            if tokio::time::timeout(std::time::Duration::from_secs(10), previous).await.is_err() {
                                out.hook("turnEnd", &runner, json!({ "result": { "ok": false, "summary": "", "error": "A turn is already running for this agent (the manager queues sends)." } }));
                                return;
                            }
                        }
                        run.await
                    }
                };
                match turn.engine.as_str() {
                    "codex" => {
                        let (interrupt, rx) = mpsc::channel(1);
                        let task = tokio::spawn(after(Box::pin(codex::run_turn(runner.clone(), *turn, out.clone(), rx))));
                        running.insert(runner, Running { control: Control::Codex(interrupt), task });
                    }
                    "orcacode" | "antigravity" => {
                        let (tx, rx) = mpsc::unbounded_channel();
                        let task = if turn.engine == "orcacode" {
                            tokio::spawn(after(Box::pin(orcacode::run_turn(runner.clone(), *turn, out.clone(), rx))))
                        } else {
                            // antigravity.ts ends the turn, then waits for agy's process to close before it is
                            // ready: its runner is busy until then. `ready` says the process is gone, so the
                            // core can hold the agent busy as long (ACH-434). Other hosts ignore it.
                            let turn = after(Box::pin(agy::run_turn(runner.clone(), *turn, out.clone(), rx)));
                            let (out, runner) = (out.clone(), runner.clone());
                            tokio::spawn(async move {
                                turn.await;
                                out.hook("ready", &runner, json!({}));
                            })
                        };
                        running.insert(runner, Running { control: Control::Turn(tx), task });
                    }
                    other => out.hook("turnEnd", &runner, json!({ "result": { "ok": false, "summary": "", "error": format!("This engine host has no {other} adapter yet.") } })),
                }
            }
            Inbound::Interrupt { runner } => {
                if let Some(r) = running.get(&runner) { r.stop(codex::Stop::Interrupt); }
                if let Some(s) = sessions.get(&runner) { let _ = s.send(claude::Cmd::Interrupt); }
            }
            Inbound::Close { runner } => {
                // Retire the engine as codex.ts dispose does: SIGTERM, then SIGKILL after 4 s; its
                // turn ends stopped. The task finishes on its own (no abort: that would skip the TERM).
                if let Some(r) = running.get(&runner) { r.stop(codex::Stop::Close); }
                if let Some(s) = sessions.get(&runner) { let _ = s.send(claude::Cmd::Close); }
            }
            // Codex reads its settings per turn; Claude's session takes them live.
            Inbound::Set { runner, id, autonomy, model, effort, service_tier } => {
                if let Some(s) = sessions.get(&runner) {
                    let mut change = serde_json::Map::new();
                    for (key, value) in [("autonomy", autonomy), ("model", model), ("effort", effort), ("serviceTier", service_tier)] {
                        if let Some(value) = value { change.insert(key.into(), json!(value)); }
                    }
                    if let Some(id) = &id { change.insert("id".into(), json!(id)); }
                    if s.send(claude::Cmd::Set(serde_json::Value::Object(change))).is_ok() { continue; }
                }
                if let Some(id) = id {
                    out.hook("set.result", &runner, json!({"id":id,"error":"Claude session closed."}));
                }
            }
            Inbound::ControlResult { runner, id, response, error } => {
                if let Some(s) = sessions.get(&runner) { let _ = s.send(claude::Cmd::ControlResult { id, response, error }); }
                else if let Some(Running { control: Control::Turn(tx), .. }) = running.get(&runner) { let _ = tx.send(orcacode::TurnCmd::Control { id, response, error }); }
            }
            Inbound::Commands { runner, id } => match sessions.get(&runner) {
                Some(s) => { let _ = s.send(claude::Cmd::Commands { id }); }
                None => out.hook("commands.result", &runner, json!({ "id": id, "commands": null })),
            },
            Inbound::Query { id, query } => {
                queries.retain(|_, cancel| !cancel.is_closed());
                if query.kind == "run" && matches!(query.turn.engine.as_str(), "orcacode" | "antigravity") {
                    tokio::spawn(orcacode::run_listing(id, *query, out.clone()));
                    continue;
                }
                if query.turn.engine != "claude" {
                    out.raw(json!({ "t": "query.result", "id": id, "ok": false, "error": format!("This engine host has no {} queries.", query.turn.engine) }));
                    continue;
                }
                let (cancel, rx) = mpsc::channel(1);
                queries.insert(id.clone(), cancel);
                tokio::spawn(claude::run_query(id, *query, out.clone(), rx));
            }
            Inbound::QueryCancel { id } => {
                if let Some(cancel) = queries.get(&id) { let _ = cancel.try_send(()); }
            }
            // Engines in this build take no approvals or mail over the protocol.
            Inbound::ApprovalResult { .. } | Inbound::Mail { .. } | Inbound::Other => {}
        }
    }
    // stdin ended: the manager is gone. Stop every engine process, then let the last lines out.
    for (_, r) in running.drain() { r.task.abort(); }
    // Claude sessions end their CLIs as a close does (stdin, then TERM, then KILL).
    sessions.clear();
    for task in session_tasks { let _ = task.await; }
    drop(out);
    let _ = writer.await;
}

#[cfg(test)]
mod r14_e3d_tests;
