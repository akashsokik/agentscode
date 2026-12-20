//! Replays testdata/restart_slot/cases.json (ACH-408): restartSlot.ts's answers for its pure parts, and
//! for RestartSlot.run, request and beforeRestartQuit over the same scripted dependencies on the same
//! fake clock. Every dependency call must come in the same order with the same arguments, and find
//! state.json as TypeScript left it at that point (by digest); the final state, the clock and the
//! files left behind must match too.
#![cfg_attr(not(unix), allow(dead_code, unused_imports))]

use super::*;
use std::cell::{Cell, RefCell};
use std::rc::Rc;

fn cases() -> Value {
    serde_json::from_str(include_str!("../../testdata/restart_slot/cases.json")).expect("restart_slot/cases.json")
}

/// What a scripted dependency calls with each call it answers.
type Record = Rc<dyn Fn(&str, Value)>;

const DEFAULT_ID: &str = "11111111-2222-4333-8444-555555555555";

/// Paths as $BASE, UUIDs as <uuid1>, <uuid2>, ... by first appearance, as the oracle masks them.
struct Masker {
    base: String,
    names: RefCell<Vec<String>>,
}

impl Masker {
    fn new(base: &Path) -> Masker {
        Masker { base: base.to_string_lossy().into_owned(), names: RefCell::new(Vec::new()) }
    }
    fn mask(&self, text: &str) -> String {
        let text = text.replace(&self.base, "$BASE");
        let pattern = regex::Regex::new(r"[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}").unwrap();
        pattern
            .replace_all(&text, |c: &regex::Captures| {
                let mut names = self.names.borrow_mut();
                let id = c[0].to_string();
                let at = names.iter().position(|n| *n == id).unwrap_or_else(|| {
                    names.push(id);
                    names.len() - 1
                });
                format!("<uuid{}>", at + 1)
            })
            .into_owned()
    }
    fn mask_value(&self, value: &Value) -> Value {
        js::parse(&self.mask(&js::stringify(value))).unwrap()
    }
}

fn sha(text: &str) -> String {
    use sha2::Digest;
    sha2::Sha256::digest(text.as_bytes()).iter().map(|b| format!("{b:02x}")).collect::<String>()[..16].to_string()
}

fn scratch() -> (tempfile::TempDir, PathBuf) {
    let dir = tempfile::Builder::new().prefix("podcode-restart-slot-").tempdir().unwrap();
    let base = std::fs::canonicalize(dir.path()).unwrap();
    (dir, base)
}

/// The oracle's tree(): every entry under `dir`, sorted, folders with a slash, links with their target.
fn tree(dir: &Path, base: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(dir).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
    names.sort_by(|a, b| pure::utf16_cmp(a, b));
    let mut out = Vec::new();
    for name in names {
        let file = dir.join(&name);
        let meta = std::fs::symlink_metadata(&file).unwrap();
        let rel = file.strip_prefix(base).unwrap().to_string_lossy().into_owned();
        if meta.file_type().is_symlink() {
            out.push(format!("{rel} -> {}", std::fs::read_link(&file).unwrap().to_string_lossy()));
        } else if meta.is_dir() {
            out.push(format!("{rel}/"));
            out.extend(tree(&file, base));
        } else {
            out.push(rel);
        }
    }
    out
}

/// The oracle's build(): folders, files, links and fixed times, in order.
fn build(base: &Path, steps: &Value) {
    for step in steps.as_array().into_iter().flatten() {
        let at = |key: &str| base.join(step[key].as_str().unwrap());
        if step.get("mkdir").is_some() {
            std::fs::create_dir_all(at("mkdir")).unwrap();
        }
        if step.get("write").is_some() {
            std::fs::create_dir_all(at("write").parent().unwrap()).unwrap();
            std::fs::write(at("write"), step.get("text").and_then(Value::as_str).unwrap_or_default()).unwrap();
        }
        if step.get("link").is_some() {
            std::fs::create_dir_all(at("link").parent().unwrap()).unwrap();
            #[cfg(unix)]
            std::os::unix::fs::symlink(step["to"].as_str().unwrap(), at("link")).unwrap();
        }
        if step.get("time").is_some() {
            let when = std::time::UNIX_EPOCH + std::time::Duration::from_millis(step["at"].as_f64().unwrap() as u64);
            std::fs::File::open(at("time")).unwrap().set_times(std::fs::FileTimes::new().set_accessed(when).set_modified(when)).unwrap();
        }
    }
}

/// `write(file, value)`: pretty JSON and a newline, folders made.
fn write(file: &Path, value: &Value) {
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(file, format!("{}\n", files::pretty(value))).unwrap();
}

/// The oracle's scripted(): queues whose last answer repeats, a clock that ticks on now() and moves on
/// with pause(ms), and a record of each call.
struct Scripted {
    queues: RefCell<Map<String, Value>>,
    t: Cell<f64>,
    record: Record,
}

impl Scripted {
    fn new(script: &Value, start: f64, record: Record) -> Scripted {
        Scripted { queues: RefCell::new(script.as_object().cloned().unwrap_or_default()), t: Cell::new(start), record }
    }
    fn answer(&self, name: &str, args: Value) -> Result<Value, String> {
        (self.record)(name, args);
        let mut queues = self.queues.borrow_mut();
        let queue = queues.get_mut(name).and_then(Value::as_array_mut).filter(|q| !q.is_empty()).ok_or(format!("unscripted {name}"))?;
        let a = if queue.len() > 1 { queue.remove(0) } else { queue[0].clone() };
        match a.get("throw") {
            Some(message) => Err(message.as_str().unwrap_or_default().to_string()),
            None => Ok(a),
        }
    }
    fn value(&self, name: &str, args: Value) -> Result<Value, String> {
        Ok(self.answer(name, args)?.get("value").cloned().unwrap_or(Value::Null))
    }
}

impl Deps for Scripted {
    fn now(&self) -> f64 {
        self.t.set(self.t.get() + 1.0);
        self.t.get()
    }
    async fn pause(&self, ms: f64) {
        (self.record)("pause", json!([js::js_num(ms)]));
        self.t.set(self.t.get() + ms);
    }
    async fn latest_main(&self) -> Result<String, String> {
        Ok(self.value("latestMain", json!([]))?.as_str().unwrap_or_default().to_string())
    }
    async fn build(&self, target: &str, job_dir: &Path) -> Result<Value, String> {
        self.value("build", json!([target, job_dir.to_string_lossy()]))
    }
    async fn bundle(&self, artifact: &Value) -> Result<Value, String> {
        self.value("bundle", json!([artifact]))
    }
    async fn ready(&self) -> Result<Value, String> {
        self.value("ready", json!([]))
    }
    async fn signature(&self, app_path: &str) -> Result<Value, String> {
        self.value("signature", json!([app_path]))
    }
    async fn backup(&self, from: &str, to: &str) -> Result<(), String> {
        self.answer("backup", json!([from, to]))?;
        std::fs::create_dir_all(to).unwrap();
        Ok(())
    }
    async fn restart(&self, plan: &Value, _options: &Options, job_dir: &Path) -> Result<Value, String> {
        let a = self.answer("restart", json!([plan, job_dir.to_string_lossy()]))?;
        if let Some(before) = a.get("before") {
            write(Path::new(plan["beforePath"].as_str().unwrap()), before);
        }
        if let Some(after) = a.get("after") {
            write(Path::new(plan["afterPath"].as_str().unwrap()), after);
        }
        Ok(a.get("value").cloned().unwrap_or(Value::Null))
    }
    async fn served(&self) -> Result<Value, String> {
        self.value("served", json!([]))
    }
    async fn mail(&self) -> Result<Value, String> {
        self.value("mail", json!([]))
    }
    async fn render(&self) -> Result<Value, String> {
        self.value("render", json!([]))
    }
    async fn grants(&self, since: f64) -> Result<Value, String> {
        self.value("grants", json!([js::js_num(since)]))
    }
    async fn remove_worktree(&self, dir: &Path) -> Option<Result<(), String>> {
        Some(self.answer("removeWorktree", json!([dir.to_string_lossy()])).map(|_| {
            let _ = remove_all(dir);
        }))
    }
}

fn unmask(value: &Value, base: &Path, run: Option<&str>) -> Value {
    let mut text = js::stringify(value).replace("$BASE", &base.to_string_lossy());
    if let Some(run) = run {
        text = text.replace("<uuid1>", run);
    }
    js::parse(&text).unwrap()
}

#[cfg(unix)]
#[test]
fn the_pure_parts_answer_as_typescript() {
    let cases = cases();
    let pure_cases = &cases["pure"];
    for c in pure_cases["screenUnlocked"].as_array().unwrap() {
        let answer = pure::screen_unlocked(c["text"].as_str().unwrap(), c["ok"].as_bool().unwrap());
        assert_eq!(json!(answer), c["answer"], "{}", c["text"]);
    }
    for c in pure_cases["readinessProblem"].as_array().unwrap() {
        assert_eq!(json!(pure::readiness_problem(&c["ready"])), c["answer"], "{}", c["ready"]);
    }
    for c in pure_cases["mail"]["snapshots"].as_array().unwrap() {
        match pure::snapshot_mail(&c["raw"], &json!(7)) {
            Ok(snapshot) => assert_eq!(js::stringify(&snapshot), js::stringify(&c["snapshot"]), "{}", c["raw"]),
            Err(error) => assert_eq!(json!(error), c["error"], "{}", c["raw"]),
        }
    }
    let saved = pure::snapshot_mail(&pure_cases["mail"]["snapshots"][0]["raw"], &json!(7)).unwrap();
    for c in pure_cases["mail"]["compares"].as_array().unwrap() {
        assert_eq!(pure::compare_mail(&saved, &c["after"]), c["answer"], "{}", c["after"]);
    }
    for c in pure_cases["grants"].as_array().unwrap() {
        let (before, after) = (c["before"].as_str().unwrap(), c["after"].as_str().unwrap());
        assert_eq!(json!(pure::tcc_failures(after)), c["failures"]);
        assert_eq!(pure::grants_verdict(before, after), c["answer"]);
    }
}

#[cfg(unix)]
#[test]
fn requests_coalesce_as_typescript() {
    let cases = cases();
    let expected = cases["requests"].as_array().unwrap();
    let t0 = cases["T0"].as_f64().unwrap();
    let (_dir, base) = scratch();
    let masker = Masker::new(&base);
    let options = Options::from_value(&json!({
        "repo": base.join("repo"), "dataDir": base.join("data"), "appPath": base.join("Applications/PodCode.app"), "runtime": base.join("node/bin/node"),
        "pollMs": 1000, "stableMs": 2000, "waitMs": 60000, "grantsWaitMs": 5000,
    }))
    .unwrap();
    let clock = Rc::new(Cell::new(t0));
    let slot = || {
        let deps = Scripted::new(&json!({}), clock.get(), Rc::new(|_: &str, _: Value| {}));
        (RestartSlot::new(options.clone(), deps), clock.clone())
    };
    let request = || {
        let (slot, clock) = slot();
        let result = slot.request();
        clock.set(slot.deps.t.get());
        result
    };
    let first = request().unwrap();
    assert_eq!(masker.mask(&js::stringify(&first.value())), expected[0].as_str().unwrap());
    let again = request().unwrap();
    assert_eq!(if again.id() == first.id() { "same" } else { "new" }, expected[1]);
    let state_file = base.join("data/restart-slot/state.json");
    let mut ended = first.value();
    ended["phase"] = "needs_attention".into();
    write(&state_file, &ended);
    let next = request().unwrap();
    assert_eq!(masker.mask(&js::stringify(&next.value())), expected[2].as_str().unwrap());
    std::fs::write(&state_file, r#"{"version":2}"#).unwrap();
    assert_eq!(request().err().unwrap(), expected[3].as_str().unwrap());
    std::fs::remove_file(&state_file).unwrap();
    // A request lock a live owner holds: this process, its start unknown.
    write(&base.join("data/restart-slot/request.lock/owner.json"), &json!({ "pid": std::process::id(), "start": null, "nonce": "held" }));
    assert_eq!(request().err().unwrap(), expected[4].as_str().unwrap());
    assert_eq!(json!(tree(&base, &base).iter().map(|e| masker.mask(e)).collect::<Vec<_>>()), expected[5]);
}

#[cfg(unix)]
#[tokio::test(flavor = "current_thread")]
async fn the_final_barrier_refuses_and_passes_as_typescript() {
    let cases = cases();
    let (_dir, base) = scratch();
    let masker = Rc::new(Masker::new(&base));
    let options = Options::from_value(&json!({ "repo": base.join("repo"), "dataDir": base.join("data"), "appPath": base.join("Applications/PodCode.app"), "runtime": base.join("node/bin/node") })).unwrap();
    let plan = &cases["barriers"]["plan"];
    for c in cases["barriers"]["cases"].as_array().unwrap() {
        let calls = Rc::new(RefCell::new(Vec::new()));
        let (seen, m) = (calls.clone(), masker.clone());
        let deps = Scripted::new(&c["deps"], cases["T0"].as_f64().unwrap(), Rc::new(move |name: &str, args: Value| seen.borrow_mut().push(json!({ "call": name, "args": m.mask_value(&args) }))));
        let answer = match before_restart_quit(&options, plan, &deps).await {
            Ok(receipt) => receipt,
            Err(thrown) => json!({ "thrown": thrown }),
        };
        assert_eq!(js::stringify(&answer), js::stringify(&c["answer"]), "{}", c["name"]);
        assert_eq!(Value::Array(calls.borrow().clone()), c["calls"], "{}", c["name"]);
    }
}

#[cfg(unix)]
#[test]
fn leftovers_are_typescripts() {
    let cases = cases();
    let (_dir, base) = scratch();
    let masker = Masker::new(&base);
    build(&base, &cases["leftovers"]["fixture"]);
    let options = Options::from_value(&json!({ "repo": base.join("repo"), "dataDir": base.join("data"), "appPath": base.join("Applications/PodCode.app"), "runtime": base.join("node/bin/node") })).unwrap();
    let shown = |paths: Vec<PathBuf>| paths.iter().map(|p| masker.mask(&p.to_string_lossy())).collect::<Vec<_>>();
    let mut answers = Vec::new();
    for active in [None, Some("00000000-0000-4000-8000-000000000015")] {
        let (builds, backups) = leftovers(&options, active).unwrap();
        answers.push(json!({ "active": active, "builds": shown(builds), "backups": shown(backups) }));
    }
    let mut inside = options.clone();
    inside.app_path = base.join("data/restart-slot/00000000-0000-4000-8000-000000000011/previous.app").to_string_lossy().into_owned();
    let (builds, backups) = leftovers(&inside, None).unwrap();
    answers.push(json!({ "active": "installed inside", "builds": shown(builds), "backups": shown(backups) }));
    assert_eq!(Value::Array(answers), cases["leftovers"]["answers"]);
}

#[cfg(unix)]
#[tokio::test(flavor = "current_thread")]
async fn every_run_is_typescripts_step_for_step() {
    let cases = cases();
    let t0 = cases["T0"].as_f64().unwrap();
    for scenario in cases["scenarios"].as_array().unwrap() {
        let name = scenario["name"].as_str().unwrap();
        let (_dir, base) = scratch();
        let masker = Rc::new(Masker::new(&base));
        build(&base, &scenario["fixture"]);
        let options = Options::from_value(&unmask(&scenario["options"], &base, None)).unwrap();
        let state_file = base.join("data/restart-slot/state.json");
        // The state the run starts from: requested at T0, given, or none.
        let run_id = match &scenario["initial"] {
            Value::String(s) if s == "requested" => {
                let deps = Scripted::new(&json!({}), t0 - 1.0, Rc::new(|_: &str, _: Value| {}));
                Some(RestartSlot::new(options.clone(), deps).request().unwrap().id())
            }
            Value::Null => None,
            initial => {
                write(&state_file, &unmask(initial, &base, Some(DEFAULT_ID)));
                Some(DEFAULT_ID.to_string())
            }
        };
        if let Some(run) = &run_id {
            masker.mask(run);
        }
        let deps = unmask(&scenario["deps"], &base, run_id.as_deref());
        let calls = Rc::new(RefCell::new(Vec::new()));
        let (seen, m, file) = (calls.clone(), masker.clone(), state_file.clone());
        let read = move || std::fs::read_to_string(&file).ok().map(|t| m.mask(&t));
        let reader = read.clone();
        let m = masker.clone();
        let record = Rc::new(move |call: &str, args: Value| {
            let state = reader();
            let args = m.mask_value(&args);
            let phase = state.as_ref().map(|s| js::parse(s).unwrap()["phase"].clone()).unwrap_or(Value::Null);
            seen.borrow_mut().push(json!({ "call": call, "args": args, "phase": phase, "state": state.as_deref().map(sha) }));
        });
        let slot = RestartSlot::new(options.clone(), Scripted::new(&deps, t0, record));
        let result = match slot.run().await {
            Ok(state) => json!({ "phase": state.phase() }),
            Err(thrown) => json!({ "thrown": thrown }),
        };
        assert_eq!(result, scenario["result"], "{name}: result");
        let calls = Value::Array(calls.borrow().clone());
        for (i, (got, want)) in calls.as_array().unwrap().iter().zip(scenario["calls"].as_array().unwrap()).enumerate() {
            assert_eq!(got, want, "{name}: call {i}");
        }
        assert_eq!(calls.as_array().unwrap().len(), scenario["calls"].as_array().unwrap().len(), "{name}: calls");
        assert_eq!(json!(read()), scenario["final"], "{name}: final state");
        assert_eq!(slot.deps.t.get() - t0, scenario["clock"].as_f64().unwrap(), "{name}: clock");
        let mut left: Vec<String> = tree(&base, &base).iter().map(|e| masker.mask(e)).collect();
        left.sort_by(|a, b| pure::utf16_cmp(a, b));
        assert_eq!(json!(left), scenario["tree"], "{name}: files");
    }
}

// ---- (c) the native dependencies -------------------------------------------------------------------------

/// A stand-in for the app's origin: each path answers from its queue (the last repeating); "down" drops it.
/// The requests an origin saw.
type Seen = std::sync::Arc<std::sync::Mutex<Vec<String>>>;

fn origin(script: &Value) -> (String, Seen) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let queues = std::sync::Arc::new(std::sync::Mutex::new(script.as_object().cloned().unwrap_or_default()));
    let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let (q, s) = (queues.clone(), seen.clone());
    std::thread::spawn(move || {
        use std::io::{Read, Write};
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { continue };
            let mut buf = [0u8; 4096];
            let n = stream.read(&mut buf).unwrap_or(0);
            let head = String::from_utf8_lossy(&buf[..n]).into_owned();
            let path = head.split_whitespace().nth(1).unwrap_or("/").to_string();
            s.lock().unwrap().push(path.clone());
            let answer = {
                let mut queues = q.lock().unwrap();
                match queues.get_mut(&path).and_then(Value::as_array_mut) {
                    Some(queue) if queue.len() > 1 => queue.remove(0),
                    Some(queue) if !queue.is_empty() => queue[0].clone(),
                    _ => json!({ "status": 404, "body": "{}" }),
                }
            };
            if answer == "down" {
                continue;
            }
            let body = answer["body"].as_str().unwrap_or_default();
            let _ = write!(stream, "HTTP/1.1 {} OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", answer["status"], body.len());
        }
    });
    (url, seen)
}

/// A recording RestartCommand answering from per-program queues, as the oracle's.
struct Recording {
    queues: RefCell<Map<String, Value>>,
    calls: RefCell<Vec<Value>>,
}

impl native::Execute for Recording {
    async fn run(&self, bin: &str, args: &[String], cwd: &Path, timeout_ms: u64, extra: &[(String, String)], output_cap: usize) -> Result<native::CommandOut, String> {
        let extra: Map<String, Value> = extra.iter().map(|(k, v)| (k.clone(), Value::String(v.clone()))).collect();
        self.calls.borrow_mut().push(json!({ "bin": bin, "args": args, "cwd": cwd.to_string_lossy(), "timeout": timeout_ms, "extraEnv": extra, "outputCap": output_cap }));
        let name = bin.rsplit('/').next().unwrap_or(bin).to_string();
        let mut queues = self.queues.borrow_mut();
        let queue = queues.get_mut(&name).and_then(Value::as_array_mut).filter(|q| !q.is_empty()).ok_or(format!("unscripted {name}"))?;
        let a = if queue.len() > 1 { queue.remove(0) } else { queue[0].clone() };
        Ok(native::CommandOut { code: a["code"].as_i64().unwrap_or(0), stdout: a["stdout"].as_str().unwrap_or_default().into(), stderr: a["stderr"].as_str().unwrap_or_default().into() })
    }
}

#[cfg(unix)]
#[tokio::test(flavor = "current_thread")]
async fn the_native_dependencies_run_what_typescript_runs() {
    let cases = cases();
    let tmp = std::env::temp_dir().to_string_lossy().trim_end_matches('/').to_string();
    let profile = regex::Regex::new(r"podcode-restart-render-[A-Za-z0-9]{6}").unwrap();
    for c in cases["native"].as_array().unwrap() {
        let name = c["name"].as_str().unwrap();
        let (_dir, base) = scratch();
        build(&base, &c["fixture"]);
        let (url, seen) = origin(&c["origin"]);
        let raw = json!({
            "repo": base.join("repo"), "dataDir": base.join("data"), "appPath": base.join("Applications/PodCode.app"), "runtime": base.join("node/bin/node"),
            "pollMs": 1000, "stableMs": 2000, "waitMs": 60000, "grantsWaitMs": 5000, "origin": url,
        });
        let options = Options::from_value(&raw).unwrap();
        let worker = base.join("worker/podcode-core");
        let execute = Recording { queues: RefCell::new(c["exec"].as_object().cloned().unwrap_or_default()), calls: RefCell::new(Vec::new()) };
        let deps = native::Native { options: options.clone(), execute, worker: worker.clone(), zone: chrono_tz::UTC };
        let call = unmask(&c["call"], &base, None);
        let arg = |i: usize| call[i].as_str().unwrap_or_default().to_string();
        let answer = match call[0].as_str().unwrap() {
            "latestMain" => deps.latest_main().await.map(Value::String),
            "signature" => deps.signature(&arg(1)).await,
            "build" => deps.build(&arg(1), Path::new(&arg(2))).await,
            "bundle" => deps.bundle(&call[1]).await,
            "ready" => deps.ready().await,
            "backup" => deps.backup(&arg(1), &arg(2)).await.map(|_| Value::Null),
            "removeWorktree" => deps.remove_worktree(Path::new(&arg(1))).await.unwrap().map(|_| Value::Null),
            "restart" => deps.restart(&call[1], &options, Path::new(&arg(2))).await,
            "served" => deps.served().await,
            "mail" => deps.mail().await.map(|mut m| {
                m["at"] = "<now>".into();
                m
            }),
            "render" => deps.render().await,
            "grants" => deps.grants(call[1].as_f64().unwrap()).await,
            other => panic!("{other}"),
        };
        let answer = match answer {
            Ok(value) => json!({ "value": value }),
            Err(thrown) => json!({ "thrown": thrown }),
        };
        let masker = Masker::new(&base);
        let port = url.rsplit(':').next().unwrap().to_string();
        let mask = |text: &str| {
            let text = text.replace(&url, "$ORIGIN").replace(&worker.to_string_lossy().into_owned(), "$RUNTIME").replace(&options.runtime, "$RUNTIME").replace(&format!("\"PODCODE_PORT\":\"{port}\""), "\"PODCODE_PORT\":\"$PORT\"");
            profile.replace_all(&masker.mask(&text).replace(&tmp, "$TMP"), "podcode-restart-render-<random>").into_owned()
        };
        // Where TypeScript's hooks get a Node runtime and its staged script, these get the staged worker and a word.
        let expected = |value: &Value| js::parse(&js::stringify(value).replace("\"$ENTRY\"", &format!("\"{}\"", native::HOOK_ENTRY))).unwrap();
        assert_eq!(js::parse(&mask(&js::stringify(&answer))).unwrap(), c["answer"], "{name}: answer");
        assert_eq!(js::parse(&mask(&js::stringify(&Value::Array(deps.execute.calls.borrow().clone())))).unwrap(), expected(&c["commands"]), "{name}: commands");
        assert_eq!(json!(*seen.lock().unwrap()), c["requests"], "{name}: requests");
        let mut left: Vec<String> = tree(&base, &base).iter().map(|e| mask(e)).filter(|e| !e.starts_with("worker")).collect();
        left.sort_by(|a, b| pure::utf16_cmp(a, b));
        assert_eq!(json!(left), c["tree"], "{name}: files");
        let run = base.join("data/restart-slot/run");
        let attempts: Vec<Value> = std::fs::read_dir(&run).map(|d| d.filter_map(|e| e.ok()).filter(|e| e.file_name().to_string_lossy().starts_with("attempt-")).map(|e| js::parse(&mask(&std::fs::read_to_string(e.path()).unwrap())).unwrap()).collect()).unwrap_or_default();
        assert_eq!(Value::Array(attempts), c["attempts"], "{name}: attempt files");
    }
}

/// `command`: the scripts' overrides and GIT_DIR and its kin never reach a tool, but the restart script
/// gets its own; LC_ALL=C, no prompts.
#[test]
fn a_command_gets_its_extra_and_none_of_the_overrides() {
    let base = [("PATH", "/bin"), ("PODCODE_PREV", "/real/prev"), ("AGENTSCODE_APP", "/real/app"), ("GIT_DIR", "/elsewhere"), ("PODCODE_HOME", "/home"), ("LC_ALL", "en_US")].map(|(k, v)| (k.to_string(), v.to_string()));
    let extra = [("PODCODE_APP", "/scratch/PodCode.app"), ("PODCODE_PREV", "/scratch/script-previous.app")].map(|(k, v)| (k.to_string(), v.to_string()));
    let env = native::command_env(&base, &extra);
    let get = |k: &str| env.iter().find(|(n, _)| n == k).map(|(_, v)| v.as_str());
    assert_eq!((get("PODCODE_PREV"), get("PODCODE_APP"), get("AGENTSCODE_APP"), get("GIT_DIR")), (Some("/scratch/script-previous.app"), Some("/scratch/PodCode.app"), None, None));
    assert_eq!((get("PODCODE_HOME"), get("LC_ALL"), get("GIT_TERMINAL_PROMPT"), get("PATH")), (Some("/home"), Some("C"), Some("0"), Some("/bin")));
    assert_eq!(native::command_env(&base, &[]).iter().filter(|(k, _)| k.starts_with("PODCODE_PREV")).count(), 0);
}

/// The real `command`: past its timeout the group is stopped and the code is 124; stdout keeps its last
/// `output_cap` characters; a program that cannot start is a refusal with Node's words.
#[cfg(unix)]
#[tokio::test(flavor = "current_thread")]
async fn the_real_command_stops_its_group_and_caps_its_output() {
    use native::Execute;
    let command = native::Command { base_env: std::env::vars().collect() };
    let dir = tempfile::tempdir().unwrap();
    let started = std::time::Instant::now();
    let out = command.run("/bin/sh", &["-c".into(), "echo started; sleep 30 & wait".into()], dir.path(), 300, &[], 16_000).await.unwrap();
    assert_eq!((out.code, out.stdout.as_str()), (124, "started\n"));
    assert!(started.elapsed() < std::time::Duration::from_secs(4), "the group went with it: {:?}", started.elapsed());
    let capped = command.run("/bin/sh", &["-c".into(), "printf abcdef; printf xyz >&2; exit 3".into()], dir.path(), 5_000, &[], 3).await.unwrap();
    assert_eq!((capped.code, capped.stdout.as_str(), capped.stderr.as_str()), (3, "def", "xyz"));
    let extra = [("PODCODE_APP".to_string(), "/scratch/PodCode.app".to_string())];
    let env = command.run("/bin/sh", &["-c".into(), "echo $PODCODE_APP $LC_ALL".into()], dir.path(), 5_000, &extra, 16_000).await.unwrap();
    assert_eq!(env.stdout, "/scratch/PodCode.app C\n");
    assert_eq!(command.run("/nonexistent/tool", &[], dir.path(), 1_000, &[], 16_000).await.err().unwrap(), "spawn /nonexistent/tool ENOENT");
}

// ---- the worker's start ----------------------------------------------------------------------------------

/// launchRestartWorker's refusals, word for word, before anything is staged or started.
#[cfg(unix)]
#[test]
fn the_start_refuses_as_typescript_refuses() {
    let (_dir, base) = scratch();
    let app = base.join("Applications/PodCode.app");
    std::fs::create_dir_all(app.join("Contents/MacOS")).unwrap();
    let options = |runtime: &Path| json!({ "repo": base.join("repo"), "dataDir": base.join("data"), "appPath": app, "runtime": runtime, "origin": "http://127.0.0.1:4999" });
    let node = base.join("node/bin/node");
    std::fs::create_dir_all(node.parent().unwrap()).unwrap();
    std::fs::write(&node, "").unwrap();
    let start = |raw: Value, macos: bool| worker::start(&raw, Path::new("/nonexistent/podcode-core"), &[], macos).err().unwrap();
    assert_eq!(start(json!({ "repo": "relative" }), true), "restart slot requires an absolute repo");
    assert_eq!(start(options(&node), false), "The native desktop restart slot currently supports macOS only.");
    let mut remote = options(&node);
    remote["origin"] = "http://example.com:4320".into();
    assert_eq!(start(remote, true), "restart origin must be a loopback HTTP origin");
    // Not a Node, or a Node inside the app it would replace.
    let other = base.join("bin/python3");
    std::fs::create_dir_all(other.parent().unwrap()).unwrap();
    std::fs::write(&other, "").unwrap();
    assert_eq!(start(options(&other), true), "Use a stable Node runtime outside the replaceable app bundle.");
    let inside = app.join("Contents/MacOS/node");
    std::fs::write(&inside, "").unwrap();
    assert_eq!(start(options(&inside), true), "Use a stable Node runtime outside the replaceable app bundle.");
    assert!(start(options(&base.join("missing/node")), true).starts_with("ENOENT: no such file or directory, realpath"));
    assert!(!base.join("data").exists(), "nothing staged, nothing requested");
}

/// workerEnvironment: no PODCODE_ or AGENTSCODE_ setting but PODCODE_HOME (the slot's data folder), no
/// GIT_DIR and its kin, no Electron or Node options; LC_ALL=C and a fixed PATH.
// Unix only (ACH-601): the restart slot runs on macOS only (worker.rs).
#[cfg(unix)]
#[test]
fn the_worker_gets_none_of_the_apps_settings() {
    let base = [("PATH", "/x"), ("HOME", "/h"), ("PODCODE_HOME", "/real/home"), ("PODCODE_NODE", "/E"), ("AGENTSCODE_PREV", "/p"), ("GIT_DIR", "/g"), ("ELECTRON_RUN_AS_NODE", "1"), ("NODE_OPTIONS", "--x"), ("LC_ALL", "en_US")].map(|(k, v)| (k.to_string(), v.to_string()));
    let env = worker::worker_env(&base, "/scratch/data");
    let get = |k: &str| env.iter().find(|(n, _)| n == k).map(|(_, v)| v.as_str());
    assert_eq!((get("PODCODE_HOME"), get("PODCODE_NODE"), get("AGENTSCODE_PREV"), get("GIT_DIR"), get("ELECTRON_RUN_AS_NODE"), get("NODE_OPTIONS")), (Some("/scratch/data"), None, None, None, None, None));
    assert_eq!((get("HOME"), get("LC_ALL"), get("PATH")), (Some("/h"), Some("C"), Some("/h/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin")));
}

/// ACH-588: the build compiles podcode-core, so cargo's folder leads the worker's fixed PATH: CARGO_HOME's
/// bin when set, else ~/.cargo/bin (rustup's), else only the fixed folders.
// Unix only (ACH-601): the restart slot runs on macOS only (worker.rs).
#[cfg(unix)]
#[test]
fn the_workers_path_finds_cargo() {
    let env = |pairs: &[(&str, &str)]| pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect::<Vec<_>>();
    let fixed = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";
    assert_eq!(worker::worker_path(&env(&[("HOME", "/Users/a"), ("PATH", "/elsewhere")])), format!("/Users/a/.cargo/bin:{fixed}"));
    assert_eq!(worker::worker_path(&env(&[("HOME", "/Users/a"), ("CARGO_HOME", "/opt/cargo")])), format!("/opt/cargo/bin:{fixed}"));
    assert_eq!(worker::worker_path(&env(&[("HOME", "/Users/a"), ("CARGO_HOME", "")])), format!("/Users/a/.cargo/bin:{fixed}"), "an empty CARGO_HOME is none");
    assert_eq!(worker::worker_path(&env(&[])), fixed);
    let worker = worker::worker_env(&env(&[("HOME", "/Users/a"), ("CARGO_HOME", "/opt/cargo")]), "/d");
    assert_eq!(worker.iter().find(|(k, _)| k == "CARGO_HOME").map(|(_, v)| v.as_str()), Some("/opt/cargo"), "kept for cargo itself");
}

/// ACH-588: a cargo the build's shell cannot find is said plainly, with npm's words after; any other
/// failure is left as it is.
#[test]
fn a_build_without_cargo_says_so() {
    let said = "npm failed (127): sh: cargo: command not found";
    let plain = native::no_cargo(said).expect("cargo missing");
    assert!(plain.starts_with("cargo is not installed where the restart slot looks ($CARGO_HOME/bin, ~/.cargo/bin, /opt/homebrew/bin,"), "{plain}");
    assert!(plain.contains("Install Rust with rustup") && plain.ends_with(said), "{plain}");
    assert!(native::no_cargo("npm failed (1): sh: 1: cargo: not found").is_some());
    assert_eq!(native::no_cargo("npm failed (1): vite build failed"), None);
}

/// A scripted executor that also does what the tools would to the scratch tree: git makes the build's
/// worktree (with the restart script), npm the built app and its stamp, ditto the backup, and the restart
/// script writes its hooks' receipts. Every command is recorded.
struct Acting {
    target: String,
    calls: RefCell<Vec<(String, Vec<String>, String)>>,
}

impl native::Execute for Acting {
    async fn run(&self, bin: &str, args: &[String], cwd: &Path, _timeout_ms: u64, _extra: &[(String, String)], _cap: usize) -> Result<native::CommandOut, String> {
        self.calls.borrow_mut().push((bin.to_string(), args.to_vec(), cwd.to_string_lossy().into_owned()));
        let ok = |stdout: &str| Ok(native::CommandOut { code: 0, stdout: stdout.into(), stderr: String::new() });
        let name = bin.rsplit('/').next().unwrap_or(bin);
        match (name, args.first().map(String::as_str)) {
            ("git", Some("-c")) => ok(&format!("{}\n", self.target)),
            ("git", Some("worktree")) if args.get(1).map(String::as_str) == Some("add") => {
                let source = PathBuf::from(&args[3]);
                std::fs::create_dir_all(source.join("scripts")).unwrap();
                std::fs::write(source.join("scripts/restart-desktop.sh"), "slot_hook --before-quit\nslot_hook --after-start\n").unwrap();
                ok("")
            }
            ("git", _) => ok(""),
            ("npm", _) => {
                let dist = Path::new(cwd).join("release/mac-arm64/PodCode.app/Contents/Resources/app/out/dist");
                std::fs::create_dir_all(&dist).unwrap();
                std::fs::write(dist.join("build.json"), json!({ "commit": self.target }).to_string()).unwrap();
                ok("")
            }
            ("codesign", Some("-dvv")) => Ok(native::CommandOut { code: 0, stdout: String::new(), stderr: "Authority=PodCode Dev\n".into() }),
            ("codesign", Some("-d")) => ok("designated => identifier \"com.agentscode.app\"\n"),
            ("ditto", _) => {
                std::fs::create_dir_all(&args[1]).unwrap();
                ok("")
            }
            ("ioreg", _) => ok("<key>IOConsoleLocked</key><false/><key>kCGSSessionOnConsoleKey</key><true/>"),
            ("ps", _) => ok("/bin/zsh\n"),
            ("sh", _) => {
                // The restart script: its hooks leave their receipts, as the real ones do.
                let attempt = files::read_json(Path::new(args.last().unwrap())).unwrap();
                let plan = &attempt["plan"];
                let mail = json!({ "at": 1, "open": [], "live": {} });
                write(Path::new(plan["beforePath"].as_str().unwrap()), &json!({ "ok": true, "at": 1_796_000_000_000_i64, "target": self.target, "mail": mail, "detail": "Idle." }));
                write(Path::new(plan["afterPath"].as_str().unwrap()), &json!({ "ok": true, "detail": "0 missing.", "at": 1_796_000_000_001_i64, "target": self.target }));
                ok("Restarted.\n")
            }
            ("Chrome", _) => ok("<body><div id=\"root\"><p>PodCode</p></div></body>"),
            ("log", _) => ok(""),
            _ => ok(""),
        }
    }
}

/// ACH-408: given its locations, a whole run (build, wait, backup, restart, every check) names nothing
/// but them and the system's own tools: never the installed app, never the real data folder.
#[cfg(unix)]
#[tokio::test(flavor = "current_thread")]
async fn a_run_touches_only_the_locations_it_is_given() {
    let (_dir, base) = scratch();
    let target = "c".repeat(40);
    let (url, _seen) = origin(&json!({
        "/api/health": [{ "status": 200, "body": json!({ "ok": true, "busyAgents": 0, "queued": 0, "window": true, "askingUser": 0, "held": 0 }).to_string() }],
        "/build.json": [{ "status": 200, "body": json!({ "commit": target }).to_string() }],
    }));
    let app = base.join("Applications/PodCode.app");
    std::fs::create_dir_all(&app).unwrap();
    let raw = json!({
        "repo": base.join("repo"), "dataDir": base.join("data"), "appPath": app, "runtime": base.join("node/bin/node"),
        "origin": url, "chrome": base.join("Chrome.app/Contents/MacOS/Chrome"), "pollMs": 10, "stableMs": 0, "waitMs": 60_000, "grantsWaitMs": 0,
    });
    let options = Options::from_value(&raw).unwrap();
    std::fs::create_dir_all(base.join("repo")).unwrap();
    let deps = native::Native { options: options.clone(), execute: Acting { target: target.clone(), calls: RefCell::new(Vec::new()) }, worker: base.join("data/restart-slot/worker"), zone: chrono_tz::UTC };
    // Requested now, on the clock the run keeps.
    let requester = native::Native { options: options.clone(), execute: Acting { target: target.clone(), calls: RefCell::new(Vec::new()) }, worker: PathBuf::new(), zone: chrono_tz::UTC };
    RestartSlot::new(options.clone(), requester).request().unwrap();
    let slot = RestartSlot::new(options, deps);
    let state = slot.run().await.unwrap();
    assert_eq!(state.phase(), "complete", "{}", js::stringify(&state.value()));

    let root = base.to_string_lossy().into_owned();
    let tools = ["/usr/bin/codesign", "/usr/sbin/ioreg", "/bin/ps", "/usr/bin/ditto", "/usr/bin/log", "/bin/sh"];
    let temp = std::env::temp_dir().to_string_lossy().trim_end_matches('/').to_string();
    let home = std::env::var("HOME").unwrap_or_default();
    let named: Vec<String> = slot.deps.execute.calls.borrow().iter().flat_map(|(bin, args, cwd)| std::iter::once(bin.clone()).chain(args.iter().cloned()).chain(std::iter::once(cwd.clone()))).collect();
    let paths = regex::Regex::new(r"(^|=)(/[^\s\x22]*)").unwrap();
    for text in named.iter().chain(std::iter::once(&js::stringify(&state.value()))) {
        for found in paths.captures_iter(text) {
            let path = &found[2];
            let ours = path.starts_with(&root) || tools.contains(&path) || path.starts_with(&format!("{temp}/podcode-restart-render-")) || path == "/dev/null";
            assert!(ours, "named a location it was not given: {path}");
        }
        assert!(!text.contains("/Applications/PodCode.app") || text.contains(&root), "the installed app: {text}");
        assert!(home.is_empty() || !text.contains(&format!("{home}/.podcode")), "the real data folder: {text}");
    }
    // What it made is in the scratch tree: the build, its backup, the receipts and the state.
    let left = tree(&base, &base);
    for made in ["data/restart-slot/state.json", "Applications/PodCode.app/"] {
        assert!(left.iter().any(|e| e == made), "{made} in {left:?}");
    }
    assert!(left.iter().any(|e| e.ends_with("/previous.app/")), "the backup: {left:?}");
}

// ---- tests/restartGrants.test.ts, ported (R14-E3b, ACH-537) ---------------------------------------

/// restartGrants.test.ts:10-12: a tccd failure line and the log's header, as written there.
fn tcc_failure(service: &str, at: &str) -> String {
    format!("{at} Df tccd[396:70a7a1c] [com.apple.TCC:access] Failed to match existing code requirement for subject com.agentscode.app and service {service}\n\tcdhash H\"1be09a155b446953ee1dadcbd2b051c2eca541fb\"\n")
}
const TCC_AT: &str = "2026-12-05 11:26:36.209";
const TCC_HEADER: &str = "Timestamp               Ty Process[PID:TID]\n";

fn detail(verdict: &Value) -> &str { verdict["detail"].as_str().unwrap() }

/// restartGrants.test.ts:14-18.
#[test]
fn tcc_failures_reads_each_subject_and_service_once() {
    let log = format!("{TCC_HEADER}{}{}{}", tcc_failure("kTCCServiceScreenCapture", TCC_AT), tcc_failure("kTCCServiceScreenCapture", "2026-12-05 11:30:00.000"), tcc_failure("kTCCServiceSystemPolicyAllFiles", TCC_AT));
    let mut found = pure::tcc_failures(&log);
    found.sort();
    assert_eq!(found, ["com.agentscode.app kTCCServiceScreenCapture", "com.agentscode.app kTCCServiceSystemPolicyAllFiles"]);
    assert_eq!(pure::tcc_failures(TCC_HEADER).len(), 0);
}

/// restartGrants.test.ts:20-26.
#[test]
fn a_failure_that_was_already_there_before_the_restart_passes_with_a_notice_to_re_grant() {
    let verdict = pure::grants_verdict(&format!("{TCC_HEADER}{}", tcc_failure("kTCCServiceScreenCapture", "2026-12-04 18:02:13.430")), &format!("{TCC_HEADER}{}", tcc_failure("kTCCServiceScreenCapture", TCC_AT)));
    assert_eq!(verdict["ok"], true);
    assert!(detail(&verdict).contains("new since restart: 0."), "{verdict}");
    assert!(detail(&verdict).contains("Notice: already refused before the restart, not a regression: Screen Recording (com.agentscode.app kTCCServiceScreenCapture)"), "{verdict}");
    assert!(detail(&verdict).contains("Re-add PodCode in System Settings > Privacy & Security to restore it."), "{verdict}");
}

/// restartGrants.test.ts:28-36.
#[test]
fn a_new_failure_fails_the_check_even_beside_one_that_was_already_there() {
    let screen = tcc_failure("kTCCServiceScreenCapture", TCC_AT);
    let verdict = pure::grants_verdict(&format!("{TCC_HEADER}{screen}"), &format!("{TCC_HEADER}{screen}{}", tcc_failure("kTCCServiceSystemPolicyAllFiles", TCC_AT)));
    assert_eq!(verdict["ok"], false);
    assert!(detail(&verdict).contains("new since restart: 1: Full Disk Access (com.agentscode.app kTCCServiceSystemPolicyAllFiles)."), "{verdict}");
    assert!(regex::Regex::new(r"Notice: .*Screen Recording").unwrap().is_match(detail(&verdict)), "{verdict}");
    let alone = pure::grants_verdict(TCC_HEADER, &format!("{TCC_HEADER}{screen}"));
    assert_eq!(alone["ok"], false, "no failure before the restart: this one is new");
    assert!(!detail(&alone).contains("Notice"), "{alone}");
}

/// restartGrants.test.ts:38-42.
#[test]
fn no_failures_at_all_passes_without_a_notice() {
    let verdict = pure::grants_verdict(TCC_HEADER, TCC_HEADER);
    assert_eq!(verdict["ok"], true);
    assert!(!detail(&verdict).contains("Notice"), "{verdict}");
}

/// The test's RestartCommand: the baseline window (--end) has an old failure; the restart window has
/// the same one, or cannot be read.
struct GrantsLog {
    calls: RefCell<Vec<Vec<String>>>,
    unreadable: Cell<bool>,
}

impl native::Execute for GrantsLog {
    async fn run(&self, bin: &str, args: &[String], _cwd: &Path, _timeout_ms: u64, _extra: &[(String, String)], _output_cap: usize) -> Result<native::CommandOut, String> {
        self.calls.borrow_mut().push(std::iter::once(bin.to_string()).chain(args.iter().cloned()).collect());
        let out = |code: i64, stdout: String, stderr: &str| Ok(native::CommandOut { code, stdout, stderr: stderr.into() });
        if args.iter().any(|a| a == "--end") { return out(0, format!("{TCC_HEADER}{}", tcc_failure("kTCCServiceScreenCapture", "2026-12-04 18:02:13.430")), ""); }
        if self.unreadable.get() { return out(1, String::new(), "log: Operation not permitted"); }
        out(0, format!("{TCC_HEADER}{}", tcc_failure("kTCCServiceScreenCapture", TCC_AT)), "")
    }
}

/// restartGrants.test.ts:44-69. The original stamps `new Date(2026, 11, 5, 11, 28, 0)` in the machine's
/// zone; here the zone is UTC and the restart is 11:28:00 UTC that day, so the stamps read the same.
/// Options needs an appPath in Rust (the original cast a partial object); the check never reads it.
#[tokio::test(flavor = "current_thread")]
async fn the_native_check_reads_the_week_before_the_restart_as_its_baseline_and_fails_closed_when_the_restart_window_is_unreadable() {
    let (_dir, base) = scratch();
    let options = Options::from_value(&json!({ "repo": base, "dataDir": base, "runtime": std::env::current_exe().unwrap(), "appPath": base.join("Applications/PodCode.app") })).unwrap();
    let since = 1_796_470_080_000.0; // 2026-12-05 11:28:00 UTC
    let deps = native::Native { options, execute: GrantsLog { calls: RefCell::new(Vec::new()), unreadable: Cell::new(false) }, worker: PathBuf::new(), zone: chrono_tz::UTC };
    let verdict = deps.grants(since).await.unwrap();
    assert_eq!(verdict["ok"], true, "{verdict}");
    let calls = deps.execute.calls.borrow().clone();
    let after = calls.iter().find(|c| !c.iter().any(|a| a == "--end")).unwrap();
    let before = calls.iter().find(|c| c.iter().any(|a| a == "--end")).unwrap();
    let next = |call: &Vec<String>, flag: &str| call[call.iter().position(|a| a == flag).unwrap() + 1].clone();
    assert_eq!(after[0], "/usr/bin/log");
    assert_eq!(next(after, "--start"), "2026-12-05 11:28:00");
    assert_eq!(next(before, "--end"), "2026-12-05 11:28:00");
    assert_eq!(next(before, "--start"), "2026-11-28 11:28:00", "seven days before the restart");
    assert_eq!(pure::GRANTS_BASELINE_MS, 7.0 * 24.0 * 60.0 * 60_000.0);
    deps.execute.unreadable.set(true);
    let closed = deps.grants(since).await.unwrap();
    assert_eq!(closed["ok"], false);
    assert!(detail(&closed).contains("Could not read tccd grants evidence"), "{closed}");
}

/// ACH-598: after a reboot the slot's state said "waiting" and worker.lock still named a pid that no
/// longer ran. Such a lock is not held: the worker is reported gone, a request for a restart is the
/// same run (never refused, never a second one), and a new worker takes the dead one's lock.
#[cfg(unix)]
#[test]
fn a_waiting_run_with_a_dead_workers_lock_is_resumed_not_blocked() {
    let (_dir, base) = scratch();
    let options = Options::from_value(&json!({ "repo": base.join("repo"), "dataDir": base.join("data"), "appPath": base.join("Applications/PodCode.app"), "runtime": base.join("node/bin/node") })).unwrap();
    let lock = base.join("data/restart-slot/worker.lock");
    assert!(!worker_alive(&options), "no lock: no worker");
    // A pid that ran and ended.
    let mut child = std::process::Command::new("true").spawn().unwrap();
    let dead = child.id();
    child.wait().unwrap();
    let slot = RestartSlot::new(options.clone(), Scripted::new(&json!({}), 1_000.0, Rc::new(|_: &str, _: Value| {})));
    let mut waiting = slot.request().unwrap().value();
    waiting["phase"] = "waiting".into();
    write(&base.join("data/restart-slot/state.json"), &waiting);
    write(&lock.join("owner.json"), &json!({ "pid": dead, "start": "Fri Dec 18 17:40:00 2026", "nonce": "gone" }));
    assert!(!worker_alive(&options), "the lock names a process that is gone");
    // Armed again: the same waiting run, not an error and not a second run.
    let again = slot.request().unwrap();
    assert_eq!(again.id().to_string(), waiting["id"].as_str().unwrap());
    assert_eq!(again.phase().to_string(), "waiting");
    // The new worker takes the dead one's lock.
    let taken = lease::lease(&lock).unwrap().expect("a dead owner's lock is taken over");
    assert!(worker_alive(&options), "held by this process now");
    taken.release();
    assert!(!worker_alive(&options), "released");
    // A live owner (this process, its start unknown) holds it; so does a live pid whose recorded start
    // is another process's (the pid was reused after a reboot): that one is not the worker.
    write(&lock.join("owner.json"), &json!({ "pid": std::process::id(), "start": null, "nonce": "held" }));
    assert!(worker_alive(&options));
    write(&lock.join("owner.json"), &json!({ "pid": std::process::id(), "start": "Thu Jan  1 00:00:00 1970", "nonce": "reused" }));
    assert!(!worker_alive(&options), "the same pid, another process");
}

// ---- ACH-599: the restarted app is asked again while it does not answer yet ----------------------------

/// A run at its post-start checks (the quit and swap done, their receipts written), with `served`
/// scripted: (the slot, its state file, the pauses it took).
#[cfg(unix)]
fn after_the_swap(base: &Path, served: Value, wait_ms: f64) -> (RestartSlot<Scripted>, Rc<RefCell<Vec<f64>>>) {
    let target = "c".repeat(40);
    let options = Options::from_value(&json!({
        "repo": base.join("repo"), "dataDir": base.join("data"), "appPath": base.join("Applications/PodCode.app"), "runtime": base.join("node/bin/node"),
        "pollMs": 1000, "stableMs": 0, "waitMs": wait_ms, "grantsWaitMs": 0,
    }))
    .unwrap();
    let signature = json!({ "authority": "PodCode Dev", "requirement": "designated => identifier \"com.agentscode.app\"" });
    let pauses = Rc::new(RefCell::new(Vec::new()));
    let seen = pauses.clone();
    let record: Record = Rc::new(move |name: &str, args: Value| {
        if name == "pause" {
            seen.borrow_mut().push(args[0].as_f64().unwrap());
        }
    });
    let script = json!({
        "served": served,
        "signature": [{ "value": signature }],
        "render": [{ "value": { "ok": true, "detail": "The page rendered." } }],
        "grants": [{ "value": { "ok": true, "detail": "No refusals." } }],
    });
    let slot = RestartSlot::new(options, Scripted::new(&script, 1_000.0, record));
    let mut state = slot.request().unwrap().value();
    let dir = base.join("data/restart-slot").join(state["id"].as_str().unwrap());
    let (before, after) = (dir.join("before.json"), dir.join("after.json"));
    write(&before, &json!({ "ok": true, "target": target, "at": 1_000, "detail": "Mail saved." }));
    write(&after, &json!({ "ok": true, "target": target, "at": 1_000, "detail": "Mail is as it was." }));
    state["phase"] = "verifying".into();
    state["target"] = json!(target);
    state["plan"] = json!({ "target": target, "beforePath": before, "afterPath": after, "previous": signature, "artifact": { "signature": signature } });
    for done in ["target", "build", "bundle", "idle", "window_before", "unlocked", "backup"] {
        state["checks"][done] = json!({ "status": "passed", "detail": "ok", "at": 1_000 });
    }
    write(&base.join("data/restart-slot/state.json"), &state);
    (slot, pauses)
}

/// Two good restarts were reported "failed: fetch failed": the new app was still starting when the
/// slot first asked what it served, and that one refused connection ended the run. It is asked again
/// until it answers, and the later checks run.
#[cfg(unix)]
#[tokio::test(flavor = "current_thread")]
async fn the_restarted_app_is_asked_again_until_it_answers() {
    let (_dir, base) = scratch();
    let up = json!({ "value": { "commit": "c".repeat(40), "health": { "ok": true, "window": true, "askingUser": 0, "held": 0 } } });
    let (slot, pauses) = after_the_swap(&base, json!([{ "throw": "fetch failed" }, { "throw": "fetch failed" }, { "throw": "fetch failed" }, up]), 60_000.0);
    let state = slot.run().await.unwrap();
    assert_eq!(state.phase(), "complete", "{}", js::stringify(&state.value()));
    let checks = state.value()["checks"].clone();
    for check in ["served_commit", "window_after", "signature", "render", "grants"] {
        assert_eq!(checks[check]["status"], "passed", "{check}: the checks after the fetch ran");
    }
    assert_eq!(*pauses.borrow(), vec![1000.0, 1000.0, 1000.0], "asked again three times, a poll apart");
}

/// An app that never answers still fails the run, with the fetch's own error, once its time is up.
#[cfg(unix)]
#[tokio::test(flavor = "current_thread")]
async fn an_app_that_never_answers_fails_the_run_only_once_its_time_is_up() {
    let (_dir, base) = scratch();
    let (slot, pauses) = after_the_swap(&base, json!([{ "throw": "fetch failed" }]), 5_000.0);
    let state = slot.run().await.unwrap();
    assert_eq!(state.phase(), "needs_attention");
    assert_eq!(state.value()["error"], "fetch failed");
    assert_eq!(state.value()["checks"]["window_after"]["status"], "waiting", "it said it was waiting for the app");
    // The run's own bound (5 s) had passed: the start's allowance (3 min) is what it waited.
    let waited: f64 = pauses.borrow().iter().sum();
    assert!((170_000.0..=181_000.0).contains(&waited), "waited {waited} ms");
}
