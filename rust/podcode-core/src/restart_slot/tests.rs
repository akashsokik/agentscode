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
