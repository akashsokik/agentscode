//! The prompt queues against TypeScript's own (testdata/turns/queues_oracle.mjs), byte for byte, and
//! the debounced write's timing rules, which the oracle (flushing after each step) leaves out.

use super::*;
use std::collections::BTreeMap;

fn temp_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("podcode-queues-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn files(dir: &Path) -> BTreeMap<String, (String, String)> {
    let mut out = BTreeMap::new();
    for entry in std::fs::read_dir(dir).unwrap().flatten() {
        #[cfg(unix)]
        let mode = {
            use std::os::unix::fs::PermissionsExt;
            format!("{:o}", entry.metadata().unwrap().permissions().mode() & 0o777)
        };
        #[cfg(not(unix))]
        let mode = String::new();
        out.insert(entry.file_name().to_string_lossy().into_owned(), (std::fs::read_to_string(entry.path()).unwrap(), mode));
    }
    out
}

#[test]
fn prompt_queues_match_typescript_byte_for_byte() {
    let cases = js::parse(include_str!("../../testdata/turns/queues_cases.json")).expect("queues_cases.json");
    let mut failures = Vec::new();
    for (n, case) in cases.as_array().unwrap().iter().enumerate() {
        let name = case["name"].as_str().unwrap();
        let dir = temp_dir(&format!("case{n}"));
        let file = dir.join("queued-prompts.json");
        if let Some(seed) = case.get("seed").and_then(Value::as_str) {
            std::fs::write(&file, seed).unwrap();
        }
        let logged = Arc::new(Mutex::new(Vec::<String>::new()));
        let sink = logged.clone();
        let now = Arc::new(Mutex::new(0.0f64));
        let clock = now.clone();
        let q = PromptQueues::new(&file, Arc::new(move |line: &str| sink.lock().unwrap().push(line.to_string())), Duration::from_secs(10), Arc::new(move || *clock.lock().unwrap()));
        for (s, step) in case["steps"].as_array().unwrap().iter().enumerate() {
            *now.lock().unwrap() = step.get("now").and_then(Value::as_f64).unwrap_or(1796400000000.0);
            let a = step.get("args").and_then(Value::as_array).cloned().unwrap_or_default();
            let arg = |i: usize| a.get(i).and_then(Value::as_str).unwrap_or_default().to_string();
            let value = match step["op"].as_str().unwrap() {
                "load" => Value::Object(q.load()),
                "add" => {
                    q.add(&arg(0), a[1].clone());
                    Value::Null
                }
                "started" => {
                    q.started(&arg(0), &arg(1));
                    Value::Null
                }
                "ended" => {
                    q.ended(&arg(0));
                    Value::Null
                }
                "cancelled" => {
                    q.cancelled(&arg(0), &arg(1));
                    Value::Null
                }
                "has" => Value::Bool(q.has(&arg(0), a.get(1).and_then(Value::as_str))),
                "set" => {
                    q.set(&arg(0), a[1].as_array().cloned().unwrap_or_default());
                    Value::Null
                }
                "clear" => {
                    q.clear(&arg(0));
                    Value::Null
                }
                "freeze" => {
                    q.freeze();
                    Value::Null
                }
                "flush" => Value::Null,
                other => panic!("unknown op {other}"),
            };
            q.flush();
            let label = format!("case {n} \"{name}\", step {s} ({})", step["op"]);
            let pairs = [("value", value, &step["value"]), ("snapshot", Value::Object(q.snapshot()), &step["snapshot"]), ("log", Value::from(logged.lock().unwrap().clone()), &step["log"])];
            for (what, mine, want) in pairs {
                if js::stringify(&mine) != js::stringify(want) {
                    failures.push(format!("{label}: {what} {} where TypeScript had {}", js::stringify(&mine), js::stringify(want)));
                }
            }
            // The oracle ran on Unix: "600". Windows has no Unix modes and files() reports "" there (ACH-372).
            let mode = |v: &Value| if cfg!(unix) { v["mode"].as_str().unwrap().to_string() } else { String::new() };
            let want: BTreeMap<String, (String, String)> = step["files"].as_object().unwrap().iter().map(|(k, v)| (k.clone(), (v["text"].as_str().unwrap().to_string(), mode(v)))).collect();
            let have = files(&dir);
            if have != want {
                failures.push(format!("{label}: files {have:?} where TypeScript left {want:?}"));
            }
        }
        q.flush();
        let _ = std::fs::remove_dir_all(&dir);
    }
    assert!(failures.is_empty(), "{} difference(s) from TypeScript:\n{}", failures.len(), failures.join("\n\n"));
}

fn prompt(entry: &str) -> Value {
    serde_json::json!({ "entryId": entry, "prompt": "Hello", "task": { "summary": "Hello", "source": "user" }, "images": [], "state": "queued", "at": 1 })
}

fn queues(dir: &Path, delay_ms: u64) -> PromptQueues {
    PromptQueues::new(dir.join("queued-prompts.json"), Arc::new(|_: &str| {}), Duration::from_millis(delay_ms), Arc::new(|| 0.0))
}

fn saved(dir: &Path) -> Vec<(String, String)> {
    list(&queues(dir, 0).load(), "a").iter().map(|p| (p["entryId"].as_str().unwrap().into(), p["state"].as_str().unwrap().into())).collect()
}

fn no_temps(dir: &Path) {
    assert!(files(dir).keys().all(|name| !name.contains(".tmp")));
}

#[test]
fn a_change_is_written_after_the_delay_one_write_at_a_time() {
    let dir = temp_dir("debounce");
    let q = queues(&dir, 50);
    q.add("a", prompt("e1"));
    q.add("a", prompt("e2"));
    q.started("a", "e1");
    assert!(q.pending(), "a write waits");
    assert!(!q.file().exists(), "nothing on disk before the delay");
    q.wait_idle();
    assert!(!q.pending());
    assert_eq!(saved(&dir), [("e1".into(), "running".into()), ("e2".into(), "queued".into())]);
    no_temps(&dir);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(q.file()).unwrap().permissions().mode() & 0o777, 0o600);
    }
    q.ended("a");
    q.cancelled("a", "e2");
    q.wait_idle();
    assert!(queues(&dir, 0).load().is_empty());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn flush_writes_now_and_the_waiting_write_never_lands_after_it() {
    let dir = temp_dir("flush");
    let q = queues(&dir, 100);
    q.add("a", prompt("e1"));
    q.flush();
    assert!(!q.pending(), "the waiting write is called off");
    std::fs::write(q.file(), "{\"marker\":true}").unwrap();
    std::thread::sleep(Duration::from_millis(250));
    assert_eq!(std::fs::read_to_string(q.file()).unwrap(), "{\"marker\":true}", "no write after the flush");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn changes_during_a_write_are_saved_in_order_even_when_flushed() {
    for flush in [false, true] {
        let dir = temp_dir(if flush { "generation" } else { "single-flight" });
        let q = queues(&dir, 20);
        // Drive the first timer ourselves to stop exactly after the snapshot.
        q.state().timer = Some(0);
        q.add("a", prompt("e1"));
        let (text, generation) = q.start_write(0).unwrap();
        assert!(q.pending());
        q.add("a", prompt("e2"));
        assert!(q.state().timer.is_none(), "no parallel writer");
        let both = [("e1".into(), "queued".into()), ("e2".into(), "queued".into())];
        if flush {
            q.flush();
            assert_eq!(saved(&dir), both);
        }
        q.finish_write(&text, generation);
        q.wait_idle();
        assert_eq!(saved(&dir), both);
        no_temps(&dir);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[test]
fn frozen_queues_keep_what_was_there_at_shutdown() {
    let dir = temp_dir("frozen");
    let q = queues(&dir, 10_000);
    q.add("a", prompt("e1"));
    let timer = q.state().timer.unwrap();
    q.freeze();
    assert_eq!(saved(&dir), [("e1".into(), "queued".into())]);
    assert!(q.start_write(timer).is_none(), "a cancelled timer cannot resume");
    let before = std::fs::read_to_string(q.file()).unwrap();
    q.add("a", prompt("e2"));
    q.started("a", "e1");
    q.clear("a");
    q.flush();
    q.wait_idle();
    assert_eq!(std::fs::read_to_string(q.file()).unwrap(), before);
    assert!(q.has("a", Some("e1")) && !q.has("a", Some("e2")));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn corrupt_queues_are_set_aside_without_logging_prompts_and_bad_rows_are_dropped() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("queued-prompts.json");
    let logs = Arc::new(Mutex::new(Vec::new()));
    let lines = logs.clone();
    let q = PromptQueues::new(&file, Arc::new(move |msg| lines.lock().unwrap().push(msg.to_string())), Duration::ZERO, Arc::new(|| 123.0));
    let invalid = r#"my secret plan {"version":1,"agents":{"a1":[{"entryId":"e1""#;
    std::fs::write(&file, invalid).unwrap();
    assert!(q.load().is_empty());
    let log = logs.lock().unwrap().join("\n");
    assert!(log.contains("could not be read"));
    assert!(!log.contains("secret") && !log.contains("e1"));
    assert_eq!(std::fs::read_to_string(dir.path().join("queued-prompts.json.corrupt-123")).unwrap(), invalid);
    let odd = serde_json::json!({"version":1,"agents":{"a1":[{"entryId":"e1"},prompt("e2")],"a2":"nope"}});
    std::fs::write(&file, odd.to_string()).unwrap();
    assert_eq!(Value::Object(q.load()), serde_json::json!({"a1":[prompt("e2")]}));
}

#[cfg(unix)]
#[test]
fn stale_temporaries_and_frozen_queue_snapshots_are_private() {
    use std::os::unix::fs::PermissionsExt;
    for flush in [true, false] {
        let dir = tempfile::tempdir().unwrap();
        let q = queues(dir.path(), if flush { 10_000 } else { 20 });
        let tmp = sibling(q.file(), if flush { ".tmp" } else { ".tmp-async" });
        std::fs::write(&tmp, "left over").unwrap();
        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o644)).unwrap();
        let mode = |file: &Path| std::fs::metadata(file).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&tmp), 0o644);
        q.add("a", prompt("e1"));
        q.add("a", prompt("e2"));
        if flush { q.flush(); }
        q.wait_idle();
        assert_eq!(mode(q.file()), 0o600);
        no_temps(dir.path());
        q.started("a", "e1");
        q.flush();
        assert_eq!(saved(dir.path()), [("e1".into(), "running".into()), ("e2".into(), "queued".into())]);
        q.ended("a");
        q.cancelled("a", "e2");
        q.flush();
        assert!(queues(dir.path(), 0).load().is_empty());
        q.add("a", prompt("e3"));
        q.freeze();
        q.started("a", "e3");
        q.cancelled("a", "e3");
        q.clear("a");
        assert_eq!(saved(dir.path()), [("e3".into(), "queued".into())]);
    }
}
