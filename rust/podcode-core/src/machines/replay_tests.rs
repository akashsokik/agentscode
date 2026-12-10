//! Replays testdata/machines/cases.json (oracle.mjs, server/machines.ts): every scenario's steps
//! against the Rust Machines with the same fakes, and every step must record the same calls, events,
//! feeds, mail and machines.json, and give the same result, as JSON text.

use super::core::*;
use super::forward::{Outcome, Request};
use super::route::{ConnectError, DirectRoute, MachineTarget};
use crate::js::stringify;
use crate::remote_routes::host_for;
use crate::remote_store::{device_proof, token_secret_hash, MachineStore, PlainSealer};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex, Weak};

fn cases() -> Value {
    serde_json::from_str(include_str!("../../testdata/machines/cases.json")).unwrap()
}

#[derive(Default)]
struct Rec {
    calls: Mutex<Vec<Value>>,
    events: Mutex<Vec<Value>>,
    feeds: Mutex<Vec<Value>>,
    mail: Mutex<Vec<Value>>,
}

impl Rec {
    fn take(&self) -> (Vec<Value>, Vec<Value>, Vec<Value>, Vec<Value>) {
        (std::mem::take(&mut *self.calls.lock().unwrap()), std::mem::take(&mut *self.events.lock().unwrap()), std::mem::take(&mut *self.feeds.lock().unwrap()), std::mem::take(&mut *self.mail.lock().unwrap()))
    }
}

type Queues = Arc<Mutex<HashMap<String, VecDeque<Value>>>>;

struct FakeCaller {
    rec: Arc<Rec>,
    queues: Queues,
}

impl Caller for FakeCaller {
    fn call(&self, dest: Dest, o: CallOptions) -> BoxFuture<'static, Result<CallResult, ConnectError>> {
        let address = host_for(&dest.host, dest.port);
        let mut body = o.body.as_ref().map(|b| String::from_utf8(b.clone()).unwrap());
        let nonce = if o.path == "/api/remote/prove" {
            let mut sent: Value = serde_json::from_str(body.as_ref().unwrap()).unwrap();
            let nonce = sent["nonce"].as_str().unwrap().to_string();
            sent["nonce"] = json!("<nonce>");
            body = Some(stringify(&sent));
            Some(nonce)
        } else {
            None
        };
        self.rec.calls.lock().unwrap().push(json!({
            "machine": { "id": dest.id, "host": dest.host, "port": dest.port },
            "method": o.method, "path": o.path, "token": o.token, "body": body,
            "contentType": o.content_type, "fileName": o.file_name, "timeoutMs": o.timeout_ms, "keepAlive": o.keep_alive,
        }));
        let next = self.queues.lock().unwrap().get_mut(&address).and_then(VecDeque::pop_front);
        let result = match next {
            None => Err(ConnectError::new("ENOANSWER", format!("no answer scripted for {} {} at {address}", o.method, o.path))),
            Some(a) if a.get("error").is_some() => Err(ConnectError { message: a["error"].as_str().unwrap().into(), code: a["code"].as_str().unwrap_or("").into() }),
            Some(a) if a.get("prove").is_some() => {
                let proof = device_proof(&token_secret_hash(a["prove"].as_str().unwrap()), &address, &nonce.unwrap());
                Ok(CallResult { status: 200, headers: vec![("content-type".into(), "application/json".into())], body: stringify(&json!({ "proof": proof })).into_bytes() })
            }
            Some(a) if a.get("json").is_some() => Ok(CallResult { status: a["status"].as_u64().unwrap() as u16, headers: vec![("content-type".into(), "application/json; charset=utf-8".into())], body: stringify(&a["json"]).into_bytes() }),
            Some(a) => {
                let mut headers = vec![];
                if let Some(kind) = a["type"].as_str().filter(|t| !t.is_empty()) {
                    headers.push(("content-type".to_string(), kind.to_string()));
                }
                for (k, v) in a["headers"].as_object().cloned().unwrap_or_default() {
                    headers.push((k, v.as_str().unwrap().to_string()));
                }
                Ok(CallResult { status: a["status"].as_u64().unwrap() as u16, headers, body: a["text"].as_str().unwrap().as_bytes().to_vec() })
            }
        };
        Box::pin(async move { result })
    }
}

struct FakeFeeds(Arc<Rec>);

impl Feeds for FakeFeeds {
    fn open(&self, _machines: Weak<Machines>, id: &str, _feed: u64, token: &str, target: &MachineTarget, _host: &str) {
        self.0.feeds.lock().unwrap().push(json!({ "id": id, "token": token, "target": { "host": target.host, "port": target.port } }));
    }
    fn close(&self, _id: &str, _feed: u64) {}
}

struct FakeLocal {
    snapshot: Value,
    terminals: Vec<Value>,
}

impl LocalView for FakeLocal {
    fn snapshot(&self) -> BoxFuture<'_, Option<Value>> {
        Box::pin(async { Some(self.snapshot.clone()) })
    }
    fn terminals(&self) -> BoxFuture<'_, Option<Vec<Value>>> {
        Box::pin(async { Some(self.terminals.clone()) })
    }
    fn busy(&self, ids: Vec<String>) -> BoxFuture<'_, Option<Map<String, Value>>> {
        Box::pin(async move { Some(ids.into_iter().map(|id| (id, json!("zsh"))).collect()) })
    }
}

struct FakeMail {
    rec: Arc<Rec>,
    queue: Mutex<VecDeque<Value>>,
}

impl MailSink for FakeMail {
    fn receive(&self, machine: Value, message: Value) -> BoxFuture<'static, Result<String, MailFailure>> {
        self.rec.mail.lock().unwrap().push(json!({ "receive": { "machine": machine, "message": message } }));
        let next = self.queue.lock().unwrap().pop_front().expect("a scripted delivery");
        let result = match next {
            Value::String(s) => Ok(s),
            t if t["retryLater"] == true => Err(MailFailure::Later(t["throw"].as_str().unwrap().into())),
            t => Err(MailFailure::Failed(t["throw"].as_str().unwrap().into())),
        };
        Box::pin(async move { result })
    }
    fn status(&self, machine: Value, message: Value) -> BoxFuture<'static, Result<(), String>> {
        self.rec.mail.lock().unwrap().push(json!({ "status": { "machine": machine, "message": message } }));
        Box::pin(async { Ok(()) })
    }
}

fn error_out(err: MachineError) -> Value {
    json!({ "error": err.message, "status": err.status, "code": err.code })
}

fn result_out(result: Result<Value, MachineError>) -> Value {
    result.unwrap_or_else(error_out)
}

/// The request as oracle.mjs sends it through http.request.
fn request(step: &Value) -> Request {
    let mut headers = vec![];
    let body = if let Some(raw) = step.get("raw") {
        if let Some(kind) = raw["type"].as_str() {
            headers.push(("content-type".to_string(), kind.to_string()));
        }
        if let Some(name) = raw["fileName"].as_str() {
            headers.push(("x-file-name".to_string(), name.to_string()));
        }
        Some(raw["text"].as_str().unwrap().as_bytes().to_vec())
    } else {
        step.get("body").map(|b| {
            headers.push(("content-type".to_string(), "application/json".to_string()));
            stringify(b).into_bytes()
        })
    };
    if let Some(body) = &body {
        headers.push(("content-length".to_string(), body.len().to_string()));
    }
    Request { method: step["method"].as_str().unwrap().into(), target: step["url"].as_str().unwrap().into(), headers, body: body.unwrap_or_default() }
}

fn outcome(out: Outcome) -> Value {
    match out {
        Outcome::Next => json!({ "next": true }),
        Outcome::Reply(r) => {
            let mut o = json!({ "status": r.status, "type": r.content_type, "body": String::from_utf8(r.body).unwrap() });
            for (k, v) in r.headers {
                o[k] = json!(v);
            }
            o
        }
    }
}

async fn replay(cases: &Value, scenario: &Value) {
    let name = scenario["name"].as_str().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("machines.json");
    std::fs::write(&file, scenario["seed"].as_str().unwrap()).unwrap();
    let start = cases["machines"]["start"].as_f64().unwrap();
    let clock = Arc::new(Mutex::new(start));
    let now: Clock = {
        let clock = clock.clone();
        Arc::new(move || *clock.lock().unwrap())
    };
    let store_clock = now.clone();
    let mut store = MachineStore::new(dir.path(), Box::new(PlainSealer), Box::new(move || store_clock()));
    store.load();
    let rec = Arc::new(Rec::default());
    let queues: Queues = Arc::default();
    let probe = Arc::new(Mutex::new(scenario["localNetwork"].as_str().map(str::to_owned)));
    let local_network: Option<LocalNetwork> = scenario["localNetwork"].as_str().map(|_| {
        let probe = probe.clone();
        Arc::new(move || {
            let value = probe.lock().unwrap().clone().unwrap();
            Box::pin(async move { if value == "throws" { Err(()) } else { Ok(value) } }) as BoxFuture<'static, Result<String, ()>>
        }) as LocalNetwork
    });
    let backoff = cases["machines"]["backoff"].clone();
    let (base, step_ms) = (backoff["base"].as_f64().unwrap(), backoff["step"].as_f64().unwrap());
    let hub_rec = rec.clone();
    let mut ids = 0u8;
    let machines = Machines::new(Deps {
        store,
        hub: Arc::new(move |event| hub_rec.events.lock().unwrap().push(event)),
        local: Arc::new(FakeLocal { snapshot: cases["machines"]["local"]["snapshot"].clone(), terminals: cases["machines"]["local"]["terminals"].as_array().unwrap().clone() }),
        local_network,
        route: Arc::new(DirectRoute::default()),
        caller: Arc::new(FakeCaller { rec: rec.clone(), queues: queues.clone() }),
        feeds: Arc::new(FakeFeeds(rec.clone())),
        timings: Timings { backoff: Arc::new(move |attempt| base + attempt as f64 * step_ms), ..Timings::default() },
        device_name: Arc::new(|| "Laptop".into()),
        now,
        ids: Box::new(move |n| {
            ids += 1;
            let mut bytes = vec![0; n];
            bytes[n - 1] = ids;
            bytes
        }),
        nonces: Box::new(|n| vec![7; n]),
    });
    let mail = Arc::new(FakeMail { rec: rec.clone(), queue: Mutex::new(scenario["mail"].as_array().unwrap().iter().cloned().collect()) });
    let local = cases["machines"]["local"].clone();

    let steps = scenario["steps"].as_array().unwrap();
    let results = scenario["results"].as_array().unwrap();
    for (i, (step, want)) in steps.iter().zip(results).enumerate() {
        if let Some(answers) = step["answers"].as_object() {
            let mut q = queues.lock().unwrap();
            for (address, list) in answers {
                q.entry(address.clone()).or_default().extend(list.as_array().unwrap().iter().cloned());
            }
        }
        let before = std::fs::read_to_string(&file).unwrap();
        let id = step["id"].as_str().unwrap_or("");
        let op = step["op"].as_str().unwrap();
        let out = match op {
            "start" => {
                machines.start();
                Value::Null
            }
            "open" => {
                machines.feed_open(id, None);
                Value::Null
            }
            "event" => {
                machines.feed_event(id, None, step["event"].clone()).await;
                Value::Null
            }
            "lost" => {
                let err = step["code"].as_str().map(|c| ConnectError::new(c, step["message"].as_str().unwrap_or(c)));
                machines.feed_lost(id, None, err).await;
                Value::Null
            }
            "retry" => {
                let conn = machines.get(id).unwrap();
                machines.connect(&conn).await;
                Value::Null
            }
            "reconnect" => result_out(machines.reconnect(id).await),
            "clock" => {
                *clock.lock().unwrap() += step["ms"].as_f64().unwrap();
                Value::Null
            }
            "probe" => {
                *probe.lock().unwrap() = step["value"].as_str().map(str::to_owned);
                Value::Null
            }
            "request" => outcome(machines.serve(&request(step)).await),
            "list" => Value::Array(machines.list()),
            "snapshot" => machines.snapshot(local["snapshot"].clone()),
            "terminals" => Value::Array(machines.terminals(local["terminals"].as_array().unwrap().clone())),
            "paired" => machines.paired(),
            "usageMachines" => Value::Array(machines.usage_machines()),
            "canMessage" => json!(machines.can_message(id)),
            "browserTabEvents" => Value::Array(machines.browser_tab_events()),
            "setMail" => {
                machines.set_mail(mail.clone());
                Value::Null
            }
            "sendMail" => result_out(machines.send_mail(id, &step["body"]).await),
            "entries" => result_out(machines.entries(id, step["agentId"].as_str().unwrap()).await),
            "usage" => result_out(machines.usage(id, step["engine"].as_str().unwrap()).await),
            other => panic!("unknown op {other}"),
        };
        machines.settle().await;
        let (calls, events, feeds, mail_log) = rec.take();
        let at = format!("{name}, step {i} ({op} {})", step["url"].as_str().unwrap_or(id));
        assert_eq!(stringify(&out), stringify(&want["out"]), "{at}: result");
        assert_eq!(stringify(&json!(calls)), stringify(&want["calls"]), "{at}: calls");
        assert_eq!(stringify(&json!(events)), stringify(&want["events"]), "{at}: events");
        assert_eq!(stringify(&json!(feeds)), stringify(&want["feeds"]), "{at}: feeds");
        assert_eq!(stringify(&json!(mail_log)), stringify(&want["mail"]), "{at}: mail");
        let after = std::fs::read_to_string(&file).unwrap();
        match want.get("file").and_then(Value::as_str) {
            Some(text) => assert_eq!(after, text, "{at}: machines.json"),
            None => assert_eq!(after, before, "{at}: machines.json should not change"),
        }
    }
    let left: Vec<_> = queues.lock().unwrap().iter().filter(|(_, q)| !q.is_empty()).map(|(a, q)| format!("{a}: {}", q.len())).collect();
    assert!(left.is_empty(), "{name}: answers left {left:?}");
    machines.close();
}

#[tokio::test(flavor = "current_thread")]
async fn every_machines_scenario_replays_as_typescript_recorded_it() {
    let cases = cases();
    for scenario in cases["machines"]["scenarios"].as_array().unwrap() {
        replay(&cases, scenario).await;
    }
}

#[test]
fn the_default_backoff_doubles_from_two_seconds_to_a_minute() {
    let cases = cases();
    let backoff = Timings::default().backoff;
    let got: Vec<Value> = (1..=8).map(|a| crate::js::js_num(backoff(a))).collect();
    assert_eq!(json!(got), cases["machines"]["defaultBackoff"]);
}
