//! Replays testdata/turns/scoped_cases.json: TypeScript's ScopedRunner against fake providers,
//! step by step. Each step's hooks, cancellations, settled handles, provider sends and closes, and
//! busy, accepting and queuedUserTasks must match byte for byte, in order.

use std::collections::VecDeque;

use serde_json::{json, Map, Value};

use super::scoped::{Disposal, Failure, Hook, Input, Resolve, ScopedHost, ScopedRunner, Token, EXECUTION_EXPIRED};
use crate::js;

struct Child {
    generation: u64,
    how: String,
    sent: Vec<String>,
    closed: bool,
}

/// The oracle's fakes: providers whose disposal is immediate, deferred or rejected, and a working
/// folder resolved at once, later or not at all.
#[derive(Default)]
struct Fake {
    trace: Vec<Value>,
    children: Vec<Child>,
    disposals: VecDeque<String>,
    resolutions: VecDeque<Value>,
    pending: VecDeque<Token>,
    handles: Vec<&'static str>,
}

fn summary(task: Option<&Value>) -> Value {
    task.and_then(|t| t.get("summary")).cloned().unwrap_or(Value::Null)
}

impl Fake {
    fn child(&mut self, generation: u64) -> &mut Child {
        self.children.iter_mut().find(|c| c.generation == generation).expect("a provider of that generation")
    }

    fn handle(&mut self, name: &'static str) -> u64 {
        self.handles.push(name);
        (self.handles.len() - 1) as u64
    }
}

impl ScopedHost for Fake {
    fn resolve(&mut self, token: Token) -> Resolve {
        let r = self.resolutions.pop_front().unwrap_or_else(|| json!({ "mode": "sync", "cwd": "/w" }));
        match r["mode"].as_str() {
            Some("throw") => Resolve::Failed(Failure::new(r["error"].as_str().unwrap_or_default())),
            Some("defer") => {
                self.pending.push_back(token);
                Resolve::Later
            }
            _ => Resolve::Ready(r["cwd"].as_str().unwrap_or("/w").to_string()),
        }
    }

    fn create(&mut self, generation: u64, _cwd: &str) -> Result<(), Failure> {
        let how = self.disposals.pop_front().unwrap_or_else(|| "resolve".into());
        if how == "throw" {
            return Err(Failure::new("spawn failed"));
        }
        self.trace.push(json!(["create", self.children.len()]));
        self.children.push(Child { generation, how, sent: Vec::new(), closed: false });
        Ok(())
    }

    fn send(&mut self, generation: u64, input: &Input) -> Result<(), Failure> {
        let text = match &input.images {
            Some(images) => {
                let paths: Vec<&str> = images.iter().map(|i| i["path"].as_str().unwrap_or_default()).collect();
                format!("{} [{}]", input.text, paths.join(","))
            }
            None => input.text.clone(),
        };
        self.child(generation).sent.push(text);
        // The fake provider says its turn started, as it is sent; it is live then.
        self.trace.push(json!(["turnStart", summary(input.task.as_ref())]));
        Ok(())
    }

    fn dispose(&mut self, generation: u64) -> Disposal {
        let child = self.child(generation);
        match child.how.as_str() {
            "defer" => Disposal::Later,
            "reject" => Disposal::Failed(Failure::new("still alive")),
            _ => {
                child.closed = true;
                Disposal::Done
            }
        }
    }

    fn retired(&mut self) {
        self.trace.push(json!(["retired"]));
    }

    fn cancelled(&mut self, task: Option<&Value>, error: &str) {
        self.trace.push(json!(["cancelled", summary(task), error]));
    }

    fn turn_start(&mut self, task: Option<&Value>) {
        self.trace.push(json!(["turnStart", summary(task)]));
    }

    fn turn_end(&mut self, result: Map<String, Value>) {
        self.trace.push(json!(["turnEnd", Value::Object(result)]));
    }

    fn ready(&mut self) {
        self.trace.push(json!(["ready"]));
    }

    fn error_entry(&mut self, text: &str) {
        self.trace.push(json!(["entry", "error", text]));
    }

    fn closed(&mut self, error: Option<&str>) {
        self.trace.push(json!(["closed", error]));
    }

    fn settled(&mut self, handle: u64, outcome: Result<Option<bool>, Failure>) {
        let name = self.handles[handle as usize];
        self.trace.push(match outcome {
            Ok(value) => json!(["settled", handle, name, value]),
            Err(failure) => json!(["failed", handle, name, failure.message]),
        });
    }
}

fn result_of(value: &Value) -> Map<String, Value> {
    value.as_object().cloned().unwrap_or_default()
}

fn run_case(case: &Value) {
    let name = case["name"].as_str().unwrap_or_default();
    let mut fake = Fake {
        disposals: case["disposals"].as_array().into_iter().flatten().map(|d| d.as_str().unwrap_or_default().to_string()).collect(),
        resolutions: case["resolutions"].as_array().cloned().unwrap_or_default().into(),
        ..Fake::default()
    };
    let mut runner = ScopedRunner::new();
    for (i, step) in case["steps"].as_array().into_iter().flatten().enumerate() {
        let op = step["op"].as_str().unwrap_or_default();
        let a = step["args"].as_array().cloned().unwrap_or_default();
        let arg = |n: usize| a.get(n).cloned().unwrap_or(Value::Null);
        let before = fake.trace.len();
        let gen_of = |fake: &Fake, n: &Value| fake.children[n.as_u64().unwrap_or(0) as usize].generation;
        let mut threw: Option<String> = None;
        match op {
            "send" => {
                let input = Input {
                    text: arg(0).as_str().unwrap_or_default().to_string(),
                    task: Some(arg(1)).filter(|t| !t.is_null()),
                    images: arg(2).as_array().cloned(),
                };
                if let Err(failure) = runner.send(&mut fake, input) {
                    threw = Some(failure.message);
                }
            }
            "interrupt" => {
                let h = fake.handle("interrupt");
                let keep = arg(0).get("keepQueue").and_then(Value::as_bool).unwrap_or(false);
                runner.interrupt(&mut fake, keep, h);
            }
            "retireIfIdle" => {
                let h = fake.handle("retireIfIdle");
                runner.retire_if_idle(&mut fake, h);
            }
            "dispose" => {
                let h = fake.handle("dispose");
                runner.dispose(&mut fake, h);
            }
            "close" => runner.close(&mut fake),
            "setAutonomy" => {
                let h = fake.handle("setAutonomy");
                // Full autonomy forwards nothing; anything else goes to the provider, whose answer settles it.
                let _ = runner.set_autonomy(arg(0).as_str().unwrap_or_default());
                fake.trace.push(json!(["settled", h, "setAutonomy", null]));
            }
            "side" => {
                let asked = if runner.side().is_some() { "asked" } else { "none" };
                fake.trace.push(json!(["side", asked]));
            }
            "finish" => {
                let generation = gen_of(&fake, &arg(0));
                fake.child(generation).closed = true;
                runner.disposed(&mut fake, generation, Ok(()));
            }
            "failDispose" => {
                let generation = gen_of(&fake, &arg(0));
                runner.disposed(&mut fake, generation, Err(Failure::new(arg(1).as_str().unwrap_or_default())));
            }
            "resolveExec" => {
                let token = fake.pending.pop_front().expect("a pending resolution");
                runner.resolved(&mut fake, token, Ok(arg(0).as_str().unwrap_or_default().to_string()));
            }
            "rejectExec" => {
                let token = fake.pending.pop_front().expect("a pending resolution");
                runner.resolved(&mut fake, token, Err(Failure::new(arg(0).as_str().unwrap_or_default())));
            }
            "complete" => {
                let generation = gen_of(&fake, &arg(0));
                let result = if arg(1) == Value::Bool(false) {
                    json!({ "ok": false, "summary": "", "error": arg(2).as_str().unwrap_or("failed") })
                } else {
                    json!({ "ok": true, "summary": "Finished the work." })
                };
                runner.turn_end(&mut fake, generation, result_of(&result));
                runner.ready(&mut fake, generation);
            }
            "turnEnd" => {
                let generation = gen_of(&fake, &arg(0));
                runner.turn_end(&mut fake, generation, result_of(&arg(1)));
            }
            "ready" => {
                let generation = gen_of(&fake, &arg(0));
                runner.ready(&mut fake, generation);
            }
            "childClosed" => {
                let generation = gen_of(&fake, &arg(0));
                let error = arg(1);
                runner.child_closed(&mut fake, generation, error.as_str());
            }
            "approval" => {
                let generation = gen_of(&fake, &arg(0));
                let h = fake.handle("approval");
                if runner.passes(generation, Hook::Approval) {
                    fake.trace.push(json!(["approval"]));
                    fake.trace.push(json!(["settled", h, "approval", { "allow": true }]));
                } else {
                    fake.trace.push(json!(["settled", h, "approval", { "allow": false, "message": EXECUTION_EXPIRED }]));
                }
            }
            "entry" | "activity" | "touched" | "session" | "context" | "processStarted" => {
                let generation = gen_of(&fake, &arg(0));
                let hook = match op {
                    "entry" => Hook::Entry,
                    "activity" => Hook::Activity,
                    "touched" => Hook::Touched,
                    "session" => Hook::Session,
                    "context" => Hook::Context,
                    _ => Hook::ProcessStarted,
                };
                if runner.passes(generation, hook) {
                    fake.trace.push(match op {
                        "entry" => json!(["entry", "agent", arg(1)]),
                        "processStarted" => json!(["processStarted", arg(1), arg(2)]),
                        _ => json!([op, arg(1)]),
                    });
                }
            }
            other => panic!("{name}: unknown op {other}"),
        }
        let mut got = Map::new();
        js::set(&mut got, "op", Value::from(op));
        js::set(&mut got, "args", Value::Array(a.clone()));
        js::set(&mut got, "threw", threw.map(Value::from).unwrap_or(Value::Null));
        js::set(&mut got, "trace", Value::Array(fake.trace[before..].to_vec()));
        js::set(&mut got, "children", Value::Array(fake.children.iter().map(|c| json!({ "sent": c.sent, "closed": c.closed })).collect()));
        js::set(&mut got, "busy", Value::Bool(runner.busy()));
        js::set(&mut got, "accepting", Value::Bool(runner.accepting()));
        js::set(&mut got, "queuedUserTasks", Value::from(runner.queued_user_tasks()));
        assert_eq!(js::stringify(&Value::Object(got)), js::stringify(step), "{name}: step {i} ({op})");
    }
}

#[test]
fn replays_typescripts_scoped_runner() {
    let text = include_str!("../../testdata/turns/scoped_cases.json");
    let cases: Value = serde_json::from_str(text).expect("scoped_cases.json");
    let cases = cases.as_array().expect("a list of cases");
    assert!(cases.len() >= 22, "every case is replayed");
    for case in cases {
        run_case(case);
    }
}
