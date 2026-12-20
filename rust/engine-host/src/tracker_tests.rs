//! tests/processTracker.test.ts's cases, ported (ACH-284). The fake process table is the TypeScript
//! tests' own; the real-process cases run `sh`, `sleep` and `perl`, so they hold on macOS and Linux.

use super::*;
use std::sync::atomic::{AtomicI64, Ordering};
#[cfg(unix)] // the real-process cases' fake CLI only
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

#[derive(Clone)]
struct Fake {
    table: Arc<Mutex<Vec<Proc>>>,
    signals: Arc<Mutex<Vec<(u32, Sig)>>>,
    clock: Arc<AtomicI64>,
    logs: Arc<Mutex<Vec<String>>>,
}

impl Fake {
    fn set(&self, rows: Vec<Proc>) { *self.table.lock().unwrap() = rows; }
    fn add(&self, rows: &[Proc]) { self.table.lock().unwrap().extend(rows.iter().cloned()); }
    fn signals(&self) -> Vec<(u32, Sig)> { self.signals.lock().unwrap().clone() }
    fn logs(&self) -> Vec<String> { self.logs.lock().unwrap().clone() }
    fn advance(&self, ms: i64) { self.clock.fetch_add(ms, Ordering::SeqCst); }
}

/// A fake table the test moves, and what the tracker would signal. A polite process exits on TERM.
fn fake(start: Vec<Proc>) -> (Fake, Options) {
    let f = Fake { table: Arc::new(Mutex::new(start)), signals: Arc::default(), clock: Arc::new(AtomicI64::new(1_000_000)), logs: Arc::default() };
    let (table, signals, clock, logs) = (f.table.clone(), f.signals.clone(), f.clock.clone(), f.logs.clone());
    let read_table = table.clone();
    let options = Options {
        read: Arc::new(move || { let rows = read_table.lock().unwrap().clone(); async move { Ok(rows) }.boxed() }),
        signal: Arc::new(move |pid, sig| {
            signals.lock().unwrap().push((pid, sig));
            if sig == Sig::Term { table.lock().unwrap().retain(|p| p.pid != pid); }
            Ok(())
        }),
        stdout_of: Arc::new(|_| async { Stdout::Other }.boxed()),
        wait: Arc::new(|_| async {}.boxed()),
        now: Arc::new(move || clock.load(Ordering::SeqCst)),
        log: Arc::new(move |m| logs.lock().unwrap().push(m)),
        sample_ms: 5,
        startup_ms: 0,
        ..Options::default()
    };
    (f, options)
}

fn cli() -> Vec<Proc> { vec![Proc::new(100, 1, "fake-cli")] }
/// Until the shared sampler has read the table as it is now (two samples: one may have begun before the change).
async fn settle_on(tracker: &Tracker) {
    let from = tracker.samples();
    let until = std::time::Instant::now() + Duration::from_secs(10);
    while tracker.samples() < from + 2 {
        assert!(std::time::Instant::now() < until, "no sample in 10 s");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}
async fn settle() { tokio::time::sleep(Duration::from_millis(40)).await; }
fn p(pid: u32, ppid: u32, command: &str) -> Proc { Proc::new(pid, ppid, command) }
fn sorted(mut v: Vec<u32>) -> Vec<u32> { v.sort(); v }

#[tokio::test]
async fn a_service_a_long_lived_cli_starts_behind_a_wrapper_in_its_first_moments_survives_a_later_leftover_does_not() {
    let (f, options) = fake(cli());
    let tracker = Tracker::new(Options { startup_ms: 15_000, ..options });
    // The first turn begins before the CLI is up, as a Claude session's does.
    tracker.begin_turn().await;
    tracker.process_started(100, true);
    f.advance(3_000);
    f.add(&[p(101, 100, "npx some-mcp-server"), p(102, 101, "node some-mcp-server")]);
    settle_on(&tracker).await;
    f.advance(20_000);
    f.add(&[p(103, 100, "bash -c npm test"), p(104, 103, "node --test")]);
    settle_on(&tracker).await;
    assert_eq!(tracker.end_turn().await, Ok(vec![104]), "the test run left behind, not the MCP server");
    assert_eq!(f.signals(), vec![(104, Sig::Term)]);
}

#[tokio::test]
async fn a_cli_started_for_one_turn_gets_no_startup_window_its_early_leftover_is_stopped() {
    let (f, options) = fake(cli());
    let tracker = Tracker::new(Options { startup_ms: 15_000, ..options });
    tracker.begin_turn().await;
    tracker.process_started(100, false);
    f.advance(1_000);
    f.add(&[p(101, 100, "sh -c sleep 301; true"), p(102, 101, "sleep 301")]);
    settle_on(&tracker).await;
    assert_eq!(tracker.end_turn().await, Ok(vec![102]), "a second into the turn, and still the turn's own");
    // The next turn's new per-turn CLI: the same.
    f.set(vec![p(200, 1, "fake-cli")]);
    tracker.begin_turn().await;
    tracker.process_started(200, false);
    f.add(&[p(201, 200, "sh -c x"), p(202, 201, "x")]);
    settle_on(&tracker).await;
    assert_eq!(tracker.end_turn().await, Ok(vec![202]));
}

#[test]
fn only_claude_says_its_cli_is_long_lived_the_per_turn_engines_do_not() {
    // The host reports each engine process with processStarted; only Claude's lives across turns.
    assert!(include_str!("claude.rs").contains(r#"self.hook("processStarted", json!({ "pid": pid, "longLived": true }))"#));
    for adapter in [include_str!("codex.rs"), include_str!("orcacode.rs"), include_str!("agy.rs")] {
        assert!(adapter.contains(r#"out.hook("processStarted", &runner, json!({ "pid": child.id().unwrap_or(0), "longLived": false }))"#));
    }
}

#[tokio::test]
async fn a_process_there_before_the_turn_is_never_stopped_at_any_depth_one_started_during_the_turn_is() {
    let (f, options) = fake(vec![p(100, 1, "fake-cli"), p(101, 100, "sh -c uvx server"), p(102, 101, "python server")]);
    let tracker = Tracker::new(options);
    tracker.process_started(100, false);
    tracker.begin_turn().await;
    f.add(&[p(103, 101, "python worker")]);
    assert_eq!(tracker.end_turn().await, Ok(vec![103]));
    // The next turn: 103 is gone; 102 is still the CLI's.
    f.table.lock().unwrap().retain(|p| p.pid != 103);
    tracker.begin_turn().await;
    assert_eq!(tracker.end_turn().await, Ok(vec![]));
    assert_eq!(f.signals(), vec![(103, Sig::Term)]);
}

#[tokio::test]
async fn direct_children_of_the_cli_are_never_targets_whenever_they_start() {
    let (f, options) = fake(cli());
    let tracker = Tracker::new(options);
    tracker.begin_turn().await;
    tracker.process_started(100, false);
    f.add(&[p(101, 100, "mcp-server")]);
    settle_on(&tracker).await;
    assert_eq!(tracker.end_turn().await, Ok(vec![]));
    assert!(f.signals().is_empty());
}

#[tokio::test]
async fn approved_restart_jobs_podcode_itself_and_the_comms_mcp_are_never_signalled() {
    let (f, options) = fake(vec![p(100, 1, "engine"), p(101, 100, "sh -c run")]);
    let tracker = Tracker::new(options);
    tracker.process_started(100, false);
    tracker.begin_turn().await;
    f.add(&[
        p(102, 101, "launchctl submit -l com.podcode.restart.abc -- /bin/sh restart.sh"),
        p(103, 101, "/Applications/PodCode.app/Contents/MacOS/PodCode"),
        p(104, 101, r"PodCode.exe C:\Program Files\PodCode\PodCode.exe"),
        p(105, 101, r"node.exe C:\PodCode\server\comms\mcp.js"),
        p(106, 101, "node leftover.js"),
        p(107, 101, "/opt/PodCode/bin/podcode-core --native"),
        p(108, 101, r#""C:\Program Files\PodCode\podcode-engines.exe" --protocol"#),
        p(109, 101, "podcode-mcp"),
    ]);
    assert_eq!(tracker.end_turn().await, Ok(vec![106]), "only the ordinary leftover");
}

#[tokio::test]
async fn a_kill_goes_only_to_a_leftover_that_outlived_term_and_is_still_the_same_process() {
    let (f, options) = fake(vec![p(100, 1, "engine"), p(101, 100, "sh")]);
    let after_term = Arc::new(Mutex::new(Vec::<Proc>::new()));
    let (table, after) = (f.table.clone(), after_term.clone());
    let tracker = Tracker::new(Options { wait: Arc::new(move |_| { *table.lock().unwrap() = after.lock().unwrap().clone(); async {}.boxed() }), ..options });
    tracker.process_started(100, false);
    tracker.begin_turn().await;
    let id = |pid, ppid, command: &str, identity: &str| Proc { pid, ppid, command: command.into(), identity: Some(identity.into()) };
    f.add(&[id(102, 101, "stubborn", "a"), id(103, 101, "reused", "b"), id(104, 101, "polite", "c")]);
    // After the grace: 102 ignored TERM; 103's pid now names another process; 104 exited.
    *after_term.lock().unwrap() = vec![p(100, 1, "engine"), id(102, 101, "stubborn", "a"), id(103, 1, "someone else", "z")];
    assert_eq!(tracker.end_turn().await, Ok(vec![102, 103, 104]));
    assert_eq!(f.signals(), vec![(102, Sig::Term), (103, Sig::Term), (104, Sig::Term), (102, Sig::Kill)]);
}

#[tokio::test]
async fn a_term_goes_only_to_a_leftover_still_the_process_the_turn_saw_never_to_a_reused_pid() {
    // Seen during the turn as 102 (identity a); by its end, 102 is another program's, outside the CLI.
    let (f, options) = fake(vec![p(100, 1, "engine"), p(101, 100, "sh")]);
    let tracker = Tracker::new(options);
    tracker.process_started(100, false);
    tracker.begin_turn().await;
    let id = |pid, ppid, command: &str, identity: &str| Proc { pid, ppid, command: command.into(), identity: Some(identity.into()) };
    f.add(&[id(102, 101, "worker", "a")]);
    settle_on(&tracker).await;
    f.set(vec![p(100, 1, "engine"), p(101, 100, "sh"), id(102, 1, "someone else", "z")]);
    assert_eq!(tracker.end_turn().await, Ok(vec![]));
    assert!(f.signals().is_empty(), "no TERM to the process that reused the pid");
}

#[tokio::test]
async fn the_next_turn_waits_for_the_last_ones_cleanup_before_taking_its_baseline() {
    let (f, options) = fake(vec![p(100, 1, "cli"), p(105, 100, "wrapper")]);
    let entered = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    let (e, r) = (entered.clone(), release.clone());
    let tracker = Tracker::new(Options { wait: Arc::new(move |_| { let (e, r) = (e.clone(), r.clone()); async move { e.notify_one(); r.notified().await; }.boxed() }), ..options });
    tracker.process_started(100, false);
    tracker.begin_turn().await;
    f.add(&[p(101, 105, "old-worker")]);
    let ending = tracker.end_turn();
    entered.notified().await;
    // The next turn starts while the last one is still waiting out its grace.
    let begun = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let (t, b) = (tracker.clone(), begun.clone());
    let beginning = tokio::spawn(async move { t.begin_turn().await; b.store(true, Ordering::SeqCst); });
    settle().await;
    assert!(!begun.load(Ordering::SeqCst), "it waits for the cleanup");
    f.set(vec![p(100, 1, "cli"), p(105, 100, "wrapper")]);
    release.notify_one();
    assert_eq!(ending.await, Ok(vec![101]));
    beginning.await.unwrap();
    f.add(&[p(102, 105, "new-worker")]);
    let next = tracker.end_turn();
    entered.notified().await;
    release.notify_one();
    assert_eq!(next.await, Ok(vec![102]));
    assert_eq!(f.signals().into_iter().filter(|(_, s)| *s == Sig::Term).collect::<Vec<_>>(), vec![(101, Sig::Term), (102, Sig::Term)]);
}

#[tokio::test]
async fn a_signal_that_fails_is_logged_and_the_rest_still_go_a_failed_cleanup_never_blocks_the_next_turn() {
    let (f, options) = fake(vec![p(100, 1, "engine"), p(101, 100, "sh")]);
    let inner = options.signal.clone();
    let tracker = Tracker::new(Options { signal: Arc::new(move |pid, sig| if pid == 102 { Err("not permitted".into()) } else { inner(pid, sig) }), ..options.clone() });
    tracker.process_started(100, false);
    tracker.begin_turn().await;
    f.add(&[p(102, 101, "root-owned"), p(103, 101, "leftover")]);
    assert_eq!(tracker.end_turn().await, Ok(vec![102, 103]));
    assert!(f.signals().iter().any(|(pid, _)| *pid == 103), "the other leftover still got its signal");
    assert!(f.logs().iter().any(|m| m.contains("could not send SIGTERM to 102")));
    // A cleanup whose read fails: the next turn still begins.
    let broken = Tracker::new(Options { read: Arc::new(|| async { Err("ps failed".to_string()) }.boxed()), ..options });
    broken.process_started(100, false);
    broken.begin_turn().await;
    // The next turn starts while that failing cleanup runs: it begins all the same.
    let cleanup = broken.end_turn();
    let next = broken.begin_turn();
    assert_eq!(cleanup.await, Err("ps failed".to_string()));
    next.await;
}

#[tokio::test]
async fn a_cli_with_no_new_descendants_needs_no_signal() {
    let mut child = tokio::process::Command::new("sleep").arg("2").kill_on_drop(true).spawn().unwrap();
    let signals = Arc::new(Mutex::new(Vec::new()));
    let s = signals.clone();
    let tracker = Tracker::new(Options { signal: Arc::new(move |pid, sig| { s.lock().unwrap().push((pid, sig)); Ok(()) }), startup_ms: 0, log: Arc::new(|_| {}), ..Options::default() });
    tracker.process_started(child.id().unwrap(), false);
    tracker.begin_turn().await;
    assert_eq!(tracker.end_turn().await, Ok(vec![]));
    assert!(signals.lock().unwrap().is_empty());
    let _ = child.kill().await;
}

// ACH-233: Claude Code runs run_in_background (and Monitor) commands in a shell it starts, with the
// output in a file, and reports on them in a later turn.

/// A long-lived CLI (100) with a background task's shell (103, output in a file) and an MCP server behind `sh -c` (106, a pipe).
fn background_table(f: &Fake) {
    f.add(&[
        p(103, 100, "/bin/zsh -c source snapshot.sh && eval 'npm test'"),
        p(104, 103, "node --test"),
        p(105, 104, "node tests/a.test.ts"),
        p(106, 100, "sh -c npx playwright-mcp"),
        p(107, 106, "chrome --headless"),
    ]);
}

fn stdout_map(map: Vec<(u32, Stdout)>, asked: Option<Arc<Mutex<Vec<u32>>>>) -> StdoutReader {
    Arc::new(move |pid| {
        if let Some(a) = &asked { a.lock().unwrap().push(pid); }
        let found = map.iter().find(|(p, _)| *p == pid).map(|(_, s)| s.clone()).unwrap_or(Stdout::Other);
        async move { found }.boxed()
    })
}

#[tokio::test]
async fn a_background_task_keeps_running_the_clis_other_leftovers_stop() {
    let (f, options) = fake(cli());
    let asked = Arc::new(Mutex::new(Vec::new()));
    let tracker = Tracker::new(Options { stdout_of: stdout_map(vec![(103, Stdout::File("/tmp/claude/tasks/b1.output".into()))], Some(asked.clone())), ..options });
    tracker.process_started(100, true);
    tracker.begin_turn().await;
    background_table(&f);
    // A tool the CLI runs directly (not a shell), with a leftover under it.
    f.add(&[p(111, 100, "/usr/local/bin/node some-tool.js"), p(112, 111, "chrome --headless")]);
    settle_on(&tracker).await;
    assert_eq!(tracker.end_turn().await.map(sorted), Ok(vec![107, 112]), "the headless browsers, not the test run");
    let mut sig = f.signals();
    sig.sort_by_key(|(p, _)| *p);
    assert_eq!(sig, vec![(107, Sig::Term), (112, Sig::Term)]);
    assert_eq!(sorted(asked.lock().unwrap().clone()), vec![103, 106], "only the shells with leftovers under them are looked at");
    assert!(f.logs().contains(&"left 2 processes of 1 background task running (104, 105): they stop when the CLI exits or after 60 min without output".to_string()), "{:?}", f.logs());
}

#[tokio::test]
async fn a_cli_started_for_one_turn_gets_no_background_exemption() {
    let (f, options) = fake(cli());
    let tracker = Tracker::new(Options { stdout_of: Arc::new(|_| async { Stdout::File("/tmp/out".into()) }.boxed()), ..options });
    tracker.process_started(100, false);
    tracker.begin_turn().await;
    background_table(&f);
    settle_on(&tracker).await;
    assert_eq!(tracker.end_turn().await.map(sorted), Ok(vec![104, 105, 107]));
}

#[tokio::test]
async fn a_spared_background_task_stops_when_its_cli_exits_a_task_that_ended_is_forgotten() {
    let (f, options) = fake(cli());
    let tracker = Tracker::new(Options { watch_ms: 60_000, stdout_of: stdout_map(vec![(103, Stdout::File("/tmp/claude/tasks/103.output".into())), (108, Stdout::File("/tmp/claude/tasks/108.output".into()))], None), ..options });
    tracker.process_started(100, true);
    tracker.begin_turn().await;
    background_table(&f);
    f.add(&[p(108, 100, "bash -c sleep 5"), p(109, 108, "sleep 5")]);
    settle_on(&tracker).await;
    tracker.end_turn().await.unwrap();
    f.signals.lock().unwrap().clear();
    // The second task ends by itself; a worker starts under the first since the turn ended.
    f.table.lock().unwrap().retain(|p| p.pid != 108 && p.pid != 109);
    f.add(&[p(110, 105, "node worker")]);
    tracker.check_background().await;
    assert!(f.signals().is_empty(), "the CLI runs: nothing stops");
    // The CLI exits; its background shell lives on under launchd.
    {
        let mut t = f.table.lock().unwrap();
        t.retain(|p| p.pid != 100);
        for row in t.iter_mut() { if row.pid == 103 { row.ppid = 1; } }
    }
    tracker.check_background().await;
    assert_eq!(sorted(f.signals().into_iter().map(|(p, _)| p).collect()), vec![103, 104, 105, 110]);
    assert!(f.signals().iter().all(|(_, s)| *s == Sig::Term));
    assert!(f.logs().contains(&"stopped 4 processes of background tasks: their CLI exited".to_string()), "{:?}", f.logs());
    // Nothing left to watch.
    f.signals.lock().unwrap().clear();
    tracker.check_background().await;
    assert!(f.signals().is_empty());
}

fn set_mtime(path: &std::path::Path, ms: i64) {
    let file = std::fs::OpenOptions::new().write(true).open(path).unwrap();
    file.set_modified(std::time::UNIX_EPOCH + Duration::from_millis(ms as u64)).unwrap();
}

#[tokio::test]
async fn a_spared_background_task_with_no_new_output_for_an_hour_is_stopped_one_still_writing_is_not() {
    let dir = std::env::temp_dir().join(format!("bg-idle-{}-{}", std::process::id(), now_ms()));
    std::fs::create_dir_all(&dir).unwrap();
    let (quiet, busy) = (dir.join("quiet.output"), dir.join("busy.output"));
    std::fs::write(&quiet, "started\n").unwrap();
    std::fs::write(&busy, "started\n").unwrap();
    let (f, options) = fake(cli());
    f.clock.store(now_ms(), Ordering::SeqCst);
    let tracker = Tracker::new(Options { watch_ms: 60_000, stdout_of: stdout_map(vec![(103, Stdout::File(quiet.to_string_lossy().into())), (108, Stdout::File(busy.to_string_lossy().into()))], None), ..options });
    tracker.process_started(100, true);
    tracker.begin_turn().await;
    background_table(&f);
    f.add(&[p(108, 100, "zsh -c npm run dev"), p(109, 108, "node vite")]);
    settle_on(&tracker).await;
    tracker.end_turn().await.unwrap();
    f.signals.lock().unwrap().clear();
    let start = f.clock.load(Ordering::SeqCst);
    let at = |minutes: i64| start + minutes * 60_000;
    set_mtime(&quiet, start);
    set_mtime(&busy, start);
    // 59 minutes on, both quiet: not yet.
    f.clock.store(at(59), Ordering::SeqCst);
    tracker.check_background().await;
    assert!(f.signals().is_empty());
    // At 61 minutes: the dev server wrote a line at minute 59, the test run nothing since its start.
    set_mtime(&busy, at(59));
    f.clock.store(at(61), Ordering::SeqCst);
    tracker.check_background().await;
    assert_eq!(sorted(f.signals().into_iter().map(|(p, _)| p).collect()), vec![103, 104, 105]);
    assert!(f.logs().contains(&"stopped 3 processes of a background task with no output for 60 min".to_string()), "{:?}", f.logs());
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn where_stdout_cannot_be_told_a_still_running_shell_is_a_background_task_never_stopped_for_quiet() {
    let (f, options) = fake(cli());
    f.clock.store(now_ms(), Ordering::SeqCst);
    let tracker = Tracker::new(Options { idle_ms: 1, stdout_of: stdout_map(vec![(103, Stdout::Unknown)], None), ..options });
    tracker.process_started(100, true);
    tracker.begin_turn().await;
    background_table(&f);
    settle_on(&tracker).await;
    assert_eq!(tracker.end_turn().await, Ok(vec![107]));
    f.signals.lock().unwrap().clear();
    f.advance(24 * 60 * 60_000);
    tracker.check_background().await;
    assert!(f.signals().is_empty());
}

#[tokio::test]
async fn the_process_table_is_read_whatever_the_locale() {
    // ps runs in the C locale whatever the host's (ACH-242): en_GB prints lstart day first.
    // A cold PowerShell on a Windows runner can take longer than the 3 s each read gets (as in
    // processTracker.ts); the tracker's next sample reads again, and so does this (ACH-600).
    let mut rows = read_processes().await;
    for _ in 0..2 {
        if rows.is_ok() { break; }
        rows = read_processes().await;
    }
    let rows = rows.unwrap();
    assert!(rows.len() > 1, "rows read: {}", rows.len());
    let me = rows.iter().find(|r| r.pid == std::process::id()).expect("this test process is in the table");
    #[cfg(unix)]
    assert_eq!(me.ppid, std::os::unix::process::parent_id());
    // Its identity starts with when it started: ps's lstart in the C locale; on Windows the
    // CreationDate Windows PowerShell's ConvertTo-Json writes, /Date(ms)/ (ACH-594).
    #[cfg(unix)]
    let started = r"^\w{3} \w{3} \d{1,2} \d{2}:\d{2}:\d{2} \d{4}:";
    #[cfg(not(unix))]
    let started = r"^/Date\(\d+\)/:";
    assert!(Regex::new(started).unwrap().is_match(me.identity.as_deref().unwrap_or("")), "{:?}", me.identity);
    // And an en_GB table, as a parser input, is an error rather than an empty machine.
    assert!(parse_ps("  1     0 Fri  4 Dec 22:29:03 2026 /sbin/launchd\n").is_err());
    assert_eq!(parse_ps("  1     0 Fri Dec  4 22:29:03 2026 /sbin/launchd\n").unwrap()[0].identity.as_deref(), Some("Fri Dec 4 22:29:03 2026:/sbin/launchd"));
}

#[test]
fn shells_and_protected_processes() {
    for shell in ["/bin/zsh -c x", "bash", "sh -c y", "-zsh", "C:\\Git\\bin\\bash.exe -c z", "pwsh.exe", "cmd.exe /c x"] { assert!(is_shell(shell), "{shell}"); }
    for other in ["node", "python sh", "shell", "/usr/bin/ssh"] { assert!(!is_shell(other), "{other}"); }
    assert!(protected_process("node /Users/u/app/out/server/comms/mcp.js", None));
    assert!(protected_process("node /x/custom/entry.mjs --flag", Some("/x/custom/entry.mjs")));
    assert!(!protected_process("node leftover.js", None));
}

// ---- real processes -------------------------------------------------------------------------------
// Unix only, cases and helpers alike: they run `sh`, `perl` and `ps` (ACH-450, ACH-594).

/// Running: there and not a zombie. In a container whose PID 1 never reaps (cargo run as PID 1 in
/// Docker), a stopped orphan stays a zombie; it is dead all the same (Kai, ACH-284 B1).
#[cfg(unix)]
fn alive(pid: u32) -> bool {
    let there = unsafe { libc::kill(pid as i32, 0) == 0 || std::io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH) };
    there && !zombie(pid)
}

/// Unix only, as its one caller above (ACH-573: unused on Windows).
#[cfg(unix)]
fn zombie(pid: u32) -> bool {
    if let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) {
        // pid (comm) state ...: the state follows the last ')'.
        return stat.rsplit(')').next().map(|rest| rest.trim_start().starts_with('Z')).unwrap_or(false);
    }
    std::process::Command::new("ps").args(["-o", "stat=", "-p", &pid.to_string()]).output()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim_start().starts_with('Z')).unwrap_or(false)
}

#[cfg(unix)]
async fn wait_for(check: impl Fn() -> bool, what: &str, ms: u64) {
    let until = std::time::Instant::now() + Duration::from_millis(ms);
    while !check() {
        assert!(std::time::Instant::now() < until, "timed out waiting for {what}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// A fake engine CLI (`sh`), in a process group of its own (spawn_grouped) so the test ends its whole
/// tree; its stdout lines (`label:pid`) are gathered.
#[cfg(unix)]
struct Cli {
    child: Box<dyn process_wrap::tokio::ChildWrapper>,
    lines: Arc<Mutex<Vec<String>>>,
}

#[cfg(unix)]
impl Cli {
    fn start(script: &str) -> Cli {
        let mut command = tokio::process::Command::new("sh");
        command.args(["-c", script]).stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::null());
        let mut child = spawn_grouped(command).expect("the fake CLI");
        let lines = Arc::new(Mutex::new(Vec::new()));
        let out = child.stdout().take().unwrap();
        let gathered = lines.clone();
        tokio::spawn(async move {
            let mut reader = BufReader::new(out).lines();
            while let Ok(Some(line)) = reader.next_line().await { gathered.lock().unwrap().push(line); }
        });
        Cli { child, lines }
    }
    fn pid(&self) -> u32 { self.child.id().unwrap() }
    fn pid_of(&self, label: &str) -> u32 {
        self.lines.lock().unwrap().iter().find_map(|l| l.strip_prefix(&format!("{label}:")).and_then(|p| p.trim().parse().ok())).unwrap_or(0)
    }
    async fn say(&mut self, line: &str) {
        let stdin = self.child.stdin().as_mut().unwrap();
        stdin.write_all(format!("{line}\n").as_bytes()).await.unwrap();
        stdin.flush().await.unwrap();
    }
    /// The whole group: the CLI and everything still under it.
    async fn end(mut self) {
        let _ = Box::into_pin(self.child.kill()).await;
    }
}

#[cfg(unix)]
fn child_of(parent: u32) -> u32 {
    let out = std::process::Command::new("ps").args(["-axo", "pid=,ppid="]).output().unwrap();
    String::from_utf8_lossy(&out.stdout).lines().find_map(|l| {
        let mut it = l.split_whitespace();
        let (pid, ppid) = (it.next()?.parse::<u32>().ok()?, it.next()?.parse::<u32>().ok()?);
        (ppid == parent).then_some(pid)
    }).unwrap_or(0)
}

// The real-process cases run `sh`, `perl` and `ps`, and read liveness with kill(0): Unix's, as the
// background task's case below (ACH-450). Windows ran them only once ACH-592 let the tests link (ACH-594).
#[cfg(unix)]
#[tokio::test]
async fn real_processes_a_turns_leftover_is_stopped_kill_past_term_the_cli_its_direct_child_and_its_pre_turn_service_survive() {
    // At start-up it runs a service behind `sh -c` (depth 2); on "start" a tool command whose process stays behind.
    let mut cli = Cli::start(r#"sh -c 'sleep 300; true' & echo wrapper:$!
read line
sh -c "perl -e '\$SIG{TERM}=q(IGNORE); sleep 300' & echo leftover:\$!; wait" & echo shell:$!
wait"#);
    let tracker = Tracker::new(Options { grace_ms: 150, sample_ms: 20, startup_ms: 0, log: Arc::new(|_| {}), ..Options::default() });
    wait_for(|| cli.pid_of("wrapper") > 0, "the service wrapper", 5000).await;
    let wrapper = cli.pid_of("wrapper");
    wait_for(|| child_of(wrapper) > 0, "the service behind the wrapper", 5000).await;
    let service = child_of(wrapper);
    tracker.process_started_by(cli.pid(), false, Some(std::process::id()));
    tracker.begin_turn().await;
    cli.say("start").await;
    wait_for(|| cli.pid_of("leftover") > 0 && cli.pid_of("shell") > 0, "the turn's tool process", 5000).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    let stopped = tracker.end_turn().await.unwrap();
    let leftover = cli.pid_of("leftover");
    wait_for(|| !alive(leftover), "the leftover to be killed", 5000).await;
    assert_eq!(stopped, vec![leftover], "only the turn's leftover");
    assert!(alive(cli.pid()), "the CLI");
    assert!(alive(wrapper), "its direct child");
    assert!(alive(service), "its service behind sh -c, there before the turn");
    cli.end().await;
}

#[cfg(unix)]
#[tokio::test]
async fn real_processes_a_per_turn_clis_leftover_started_a_second_into_the_turn_is_stopped_with_the_default_window() {
    let tracker = Tracker::new(Options { grace_ms: 150, sample_ms: 50, log: Arc::new(|_| {}), ..Options::default() });
    tracker.begin_turn().await;
    let cli = Cli::start("sleep 1; sh -c 'sleep 301; true' & echo wrapper:$!; sleep 300");
    tracker.process_started_by(cli.pid(), false, Some(std::process::id()));
    wait_for(|| cli.pid_of("wrapper") > 0, "the tool process", 5000).await;
    let wrapper = cli.pid_of("wrapper");
    wait_for(|| child_of(wrapper) > 0, "the leftover behind sh -c", 5000).await;
    let leftover = child_of(wrapper);
    tokio::time::sleep(Duration::from_millis(150)).await;
    let stopped = tracker.end_turn().await.unwrap();
    assert!(stopped.contains(&leftover), "stopped {stopped:?}, leftover {leftover}");
    wait_for(|| !alive(leftover), "the leftover to be gone", 5000).await;
    assert!(alive(cli.pid()), "the CLI itself is left to its runner");
    cli.end().await;
}

// Unix's: it kills the CLI's pid alone (its group's start_kill would take the task with it) and reads
// sh's process table. Gated so engine-host's tests build for Windows (ACH-450).
#[cfg(unix)]
#[tokio::test]
async fn real_processes_a_background_tasks_tree_outlives_the_turn_and_stops_when_its_cli_exits() {
    let dir = std::env::temp_dir().join(format!("bg-real-{}-{}", std::process::id(), now_ms()));
    std::fs::create_dir_all(&dir).unwrap();
    let output = dir.join("task.output");
    // On "start": a background task (a shell with its output in a file, as Claude Code does) and a
    // tool command whose shell talks over a pipe and leaves a process behind.
    let cli = Cli::start(&format!(r#"read line
sh -c 'sleep 300 & echo bgchild:$!; wait' >> '{out}' 2>&1 & echo task:$!
sh -c 'sleep 299 & echo leftover:$!; wait' & echo shell:$!
wait"#, out = output.display()));
    let mut cli = cli;
    let logs = Arc::new(Mutex::new(Vec::<String>::new()));
    let l = logs.clone();
    let tracker = Tracker::new(Options { grace_ms: 150, sample_ms: 20, startup_ms: 0, watch_ms: 50, log: Arc::new(move |m| l.lock().unwrap().push(m)), ..Options::default() });
    tracker.process_started_by(cli.pid(), true, Some(std::process::id()));
    tracker.begin_turn().await;
    cli.say("start").await;
    let bg_child = || std::fs::read_to_string(&output).ok().and_then(|t| t.lines().find_map(|l| l.strip_prefix("bgchild:").and_then(|p| p.trim().parse::<u32>().ok()))).unwrap_or(0);
    wait_for(|| cli.pid_of("task") > 0 && cli.pid_of("shell") > 0 && cli.pid_of("leftover") > 0 && bg_child() > 0, "the task and the tool command", 5000).await;
    tokio::time::sleep(Duration::from_millis(150)).await;
    let stopped = tracker.end_turn().await.unwrap();
    let leftover = cli.pid_of("leftover");
    wait_for(|| !alive(leftover), "the leftover to stop", 5000).await;
    assert_eq!(stopped, vec![leftover], "only the pipe shell's leftover");
    assert!(alive(bg_child()), "the background task's process");
    assert!(alive(cli.pid_of("task")), "the background task's shell");
    assert!(logs.lock().unwrap().iter().any(|m| m.starts_with("left 1 process of 1 background task running")), "{:?}", logs.lock().unwrap());
    // The CLI exits (only it, not its group): its background task goes, shell and all.
    let (task, child) = (cli.pid_of("task"), bg_child());
    let cli_pid = cli.pid();
    unsafe { libc::kill(cli_pid as i32, libc::SIGKILL); }
    let _ = cli.child.wait().await; // reaped, so it leaves the table
    wait_for(|| !alive(child) && !alive(task), "the background task to stop once its CLI exited", 10_000).await;
    wait_for(|| logs.lock().unwrap().iter().any(|m| m.starts_with("stopped 2 processes of background tasks: their CLI exited")), "the stop logged", 5000).await;
    cli.end().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_reused_cli_pid_cannot_lend_its_new_descendants_to_a_turn() {
    let (f, options) = fake(vec![p(100, 90, "original cli")]);
    let tracker = Tracker::new(options);
    tracker.begin_turn().await;
    tracker.process_started_by(100, true, Some(90));
    settle_on(&tracker).await;
    f.set(vec![p(100, 90, "different cli"), p(101, 100, "wrapper"), p(102, 101, "unrelated")]);
    settle_on(&tracker).await;
    assert_eq!(tracker.end_turn().await, Ok(vec![]));
    assert!(f.signals().is_empty());
}

#[tokio::test]
async fn a_missing_baseline_spares_existing_services_then_recovers() {
    let (f, options) = fake(vec![p(100, 90, "cli"), p(101, 100, "wrapper"), p(102, 101, "service")]);
    let read = options.read.clone();
    let first = std::sync::atomic::AtomicBool::new(true);
    let tracker = Tracker::new(Options {
        read: Arc::new(move || {
            if first.swap(false, Ordering::SeqCst) { async { Err("ps failed".to_string()) }.boxed() }
            else { read() }
        }),
        ..options
    });
    tracker.process_started_by(100, true, Some(90));
    tracker.begin_turn().await;
    assert_eq!(tracker.end_turn().await, Ok(vec![]));
    tracker.begin_turn().await;
    f.add(&[p(103, 101, "turn tool")]);
    assert_eq!(tracker.end_turn().await, Ok(vec![103]));
    assert_eq!(f.signals(), vec![(103, Sig::Term)]);
}
