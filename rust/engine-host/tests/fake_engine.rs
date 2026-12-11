//! The Level-1 fake engine itself (ACH-495): a fake that waits (`$hang`) never outlives whoever
//! started it, even when that one went before the fake reached its wait.

#[cfg(unix)]
const FAKE: &str = env!("CARGO_BIN_EXE_fake-engine");

/// Whether process `pid` is gone within a few seconds (ESRCH).
#[cfg(unix)]
fn gone(pid: i32) -> bool {
    for _ in 0..100 {
        // SAFETY: signal 0 only checks that the process exists.
        if unsafe { libc::kill(pid, 0) } != 0 && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH) {
            return true;
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    false
}

/// sh starts the fake in the background and exits at once: the fake is orphaned while it sleeps,
/// before it reaches `$hang`. A parent read only when the wait began would be init already, never to
/// change, and the fake would wait for ever.
#[cfg(unix)]
#[test]
fn a_fake_orphaned_before_it_hangs_still_goes() {
    let dir = std::env::temp_dir().join(format!("fake-engine-orphan-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let script = dir.join("script.ndjson");
    std::fs::write(&script, "{\"$sleep\": 300}\n{\"$hang\": true}\n").unwrap();
    let record = dir.join("record.json");
    let launched = std::process::Command::new("sh")
        .arg("-c")
        .arg("\"$FAKE\" & exit 0")
        .env("FAKE", FAKE)
        .env("FAKE_ENGINE_SCRIPT", &script)
        .env("FAKE_ENGINE_RECORD", &record)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .unwrap();
    assert!(launched.success());
    let mut pid = None;
    for _ in 0..100 {
        pid = std::fs::read_to_string(&record).ok().and_then(|r| serde_json::from_str::<serde_json::Value>(&r).ok()).and_then(|r| r["pid"].as_i64());
        if pid.is_some() { break; }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    let pid = pid.expect("the fake recorded its pid") as i32;
    let went = gone(pid);
    if !went {
        // SAFETY: the fake this test started, by the pid it recorded.
        unsafe { libc::kill(pid, libc::SIGKILL) };
    }
    let _ = std::fs::remove_dir_all(&dir);
    assert!(went, "the fake {pid} outlived its launcher");
}
