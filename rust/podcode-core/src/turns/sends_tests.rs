//! Replays testdata/turns/sends_cases.json: TypeScript's sendId, AgentManager's send line and
//! Store.entryNearEnd, byte for byte.

use std::collections::VecDeque;

use serde_json::{json, Map, Value};

use super::sends::{entry_near_end, send_id, SendHost, SendLines, Sent, TAIL_BYTES};
use crate::js;

/// An HttpError, or a plain Error with no status.
#[derive(Debug, Clone, PartialEq)]
struct Thrown {
    status: Option<u16>,
    message: String,
}

/// The oracle's manager fakes: a delivery is recorded and refuses an empty text; a tail check waits
/// for a step to answer it.
#[derive(Default)]
struct Fake {
    trace: Vec<Value>,
    checks: VecDeque<u64>,
}

impl SendHost<String, Thrown> for Fake {
    fn deliver(&mut self, agent: &str, text: String, entry: Option<&str>) -> Result<(), Thrown> {
        self.trace.push(json!(["deliver", agent, text, entry]));
        if text.is_empty() {
            return Err(Thrown { status: Some(400), message: "Message is empty.".into() });
        }
        Ok(())
    }

    fn check_tail(&mut self, run: u64, agent: &str, entry: &str) {
        self.trace.push(json!(["check", agent, entry]));
        self.checks.push_back(run);
    }

    fn settled(&mut self, waiter: u64, outcome: Result<(), Thrown>) {
        self.trace.push(match outcome {
            Ok(()) => json!(["sent", waiter]),
            Err(e) => json!(["failed", waiter, e.status, e.message]),
        });
    }
}

fn uuid(n: u64) -> String {
    format!("00000000-0000-4000-8000-{n:012x}")
}

fn cases() -> Value {
    serde_json::from_str(include_str!("../../testdata/turns/sends_cases.json")).expect("sends_cases.json")
}

#[test]
fn takes_only_a_uuid_as_a_send_id() {
    let cases = cases();
    let ids = cases["ids"].as_array().expect("ids");
    assert_eq!(ids.len(), 20);
    for case in ids {
        assert_eq!(send_id(&case["raw"]).map(Value::from).unwrap_or(Value::Null), case["id"], "{}", case["raw"]);
    }
}

#[test]
fn replays_typescripts_send_line() {
    let cases = cases();
    let lines = cases["lines"].as_array().expect("lines");
    assert_eq!(lines.len(), 6);
    for case in lines {
        let name = case["name"].as_str().unwrap_or_default();
        let mut fake = Fake::default();
        let mut sends: SendLines<String> = SendLines::new();
        let mut n = 0u64;
        for (i, step) in case["steps"].as_array().into_iter().flatten().enumerate() {
            let op = step["op"].as_str().unwrap_or_default();
            let a = step["args"].as_array().cloned().unwrap_or_default();
            let arg = |k: usize| a.get(k).cloned().unwrap_or(Value::Null);
            let before = fake.trace.len();
            let mut threw = Value::Null;
            match op {
                "send" => {
                    let waiter = n;
                    n += 1;
                    let agent = arg(0).as_str().unwrap_or_default().to_string();
                    let text = arg(1).as_str().unwrap_or_default().to_string();
                    match sends.send(&mut fake, &agent, text, &arg(2), waiter) {
                        Sent::Now(Ok(())) => fake.trace.push(json!(["sent", waiter])),
                        Sent::Now(Err(e)) => threw = json!({ "status": e.status, "message": e.message }),
                        Sent::Waiting => {}
                    }
                }
                "tail" => {
                    let run = fake.checks.pop_front().expect("a check waiting");
                    sends.tail_checked(&mut fake, run, Ok(arg(0).as_bool().unwrap_or(false)));
                }
                "tailFails" => {
                    let run = fake.checks.pop_front().expect("a check waiting");
                    sends.tail_checked(&mut fake, run, Err(Thrown { status: None, message: arg(0).as_str().unwrap_or_default().into() }));
                }
                "forget" => sends.taken_mut().clear(),
                "fill" => {
                    let (from, count) = (arg(0).as_u64().unwrap_or(0), arg(1).as_u64().unwrap_or(0));
                    for k in 0..count {
                        sends.taken_mut().note(&uuid(from + k));
                    }
                }
                other => panic!("{name}: unknown op {other}"),
            }
            let pending: Vec<Value> = match sends.pending_agents() {
                0 => vec![],
                k => vec![Value::from(format!("sends being checked for {k} agent(s)"))],
            };
            let taken = sends.taken();
            let mut got = Map::new();
            js::set(&mut got, "op", Value::from(op));
            js::set(&mut got, "args", Value::Array(a.clone()));
            js::set(&mut got, "threw", threw);
            js::set(&mut got, "trace", Value::Array(fake.trace[before..].to_vec()));
            js::set(&mut got, "pending", Value::Array(pending));
            js::set(&mut got, "taken", json!({ "size": taken.len(), "first": taken.first(), "last": taken.last() }));
            assert_eq!(js::stringify(&Value::Object(got)), js::stringify(step), "{name}: step {i} ({op})");
        }
    }
}

#[test]
fn reads_the_transcript_tail_as_typescript_does() {
    let cases = cases();
    let tails = &cases["tails"];
    let dir = tempfile::tempdir().expect("a temporary folder");
    for (agent, text) in tails["transcripts"].as_object().expect("transcripts") {
        std::fs::write(dir.path().join(format!("{agent}.jsonl")), text.as_str().unwrap_or_default()).expect("a transcript");
    }
    let asks = tails["asks"].as_array().expect("asks");
    assert_eq!(asks.len(), 10);
    for ask in asks {
        let file = dir.path().join(format!("{}.jsonl", ask["agent"].as_str().unwrap_or_default()));
        let bytes = ask["bytes"].as_u64().unwrap_or(TAIL_BYTES);
        let found = entry_near_end(&file, ask["id"].as_str().unwrap_or_default(), bytes).expect("a readable transcript");
        assert_eq!(Value::Bool(found), ask["found"], "{ask}");
    }
    // A folder where the transcript should be never holds the entry. As in TypeScript, whether reading it
    // fails or reads nothing depends on the filesystem (EISDIR on APFS and ext4, 0 bytes on overlayfs
    // and tmpfs), so only "never found" is compared (ACH-369).
    assert_eq!(tails["directory"], json!({ "found": false }));
    std::fs::create_dir(dir.path().join("dir.jsonl")).expect("a folder");
    assert!(!matches!(entry_near_end(&dir.path().join("dir.jsonl"), &uuid(1), TAIL_BYTES), Ok(true)));
}
