//! ACH-554: heavyFollowups.test.ts queue-time vectors run against the native executor.
use crate::procgroup::{run_heavy_aware, Spec, HEAVY_STARTED, HEAVY_WAITING};
use std::{path::Path, process::Command, time::Duration};

#[test]
fn heavy_script_and_native_executor_use_identical_slot_markers() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let result = Command::new("node").args(["--input-type=module", "-e", "import {HEAVY_WAITING,HEAVY_STARTED} from './scripts/heavy.mjs'; console.log(JSON.stringify([HEAVY_WAITING,HEAVY_STARTED]));"]).current_dir(root).output().unwrap();
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    let markers: Vec<String> = serde_json::from_slice(&result.stdout).unwrap();
    assert_eq!(markers[0].as_bytes(), HEAVY_WAITING);
    assert_eq!(markers[1].as_bytes(), HEAVY_STARTED);
}

async fn run(steps: &str, timeout: u64, queue: u64) -> crate::procgroup::HeavyRun {
    let script = format!(
        "(async () => {{ const s = ms => new Promise(r => setTimeout(r, ms)); {steps} }})()"
    );
    run_heavy_aware(
        Spec {
            program: "node",
            args: &["-e", &script],
            cwd: Path::new(env!("CARGO_MANIFEST_DIR")),
            env: None,
            timeout: Duration::from_millis(timeout),
            grace: Duration::from_millis(100),
            keep: 4096,
        },
        Duration::from_millis(queue),
    )
    .await
    .unwrap()
}

#[tokio::test]
async fn queue_time_does_not_count_against_the_checks_own_timeout() {
    let result=run("console.error('[heavy] waiting for a suite slot (2 of 2 running, 0 ahead)'); await s(400); console.error('[heavy] got a suite slot after 0s'); await s(150); console.log('ran');",300,2000).await;
    assert!(
        !result.run.timed_out,
        "400 ms queued and 150 ms running against a 300 ms timeout"
    );
    assert_eq!(result.run.code, Some(0));
    assert!(String::from_utf8_lossy(&result.run.stdout).contains("ran"));
}

#[tokio::test]
async fn queue_limit_and_running_timeout_are_distinguished() {
    let queued=run("console.error('[heavy] waiting for a suite slot (2 of 2 running, 3 ahead)'); await s(5000);",5000,200).await;
    assert_eq!((queued.run.timed_out, queued.queued), (true, true));
    let ran=run("console.error('[heavy] waiting for a suite slot'); await s(50); console.error('[heavy] got a suite slot after 0s'); await s(5000);",200,200).await;
    assert_eq!((ran.run.timed_out, ran.queued), (true, false));
}

mod mailbox;

/// Original heavyFollowups.test.ts:47 injected the executor's result. Exercise the real
/// executor here, advancing only Tokio's test clock after npm's child is actually running.
/// Unix only, as every npm-spawning test on main: Command does not resolve npm.cmd on Windows.
#[cfg(unix)]
#[tokio::test]
async fn run_check_notes_distinguish_queue_timeout_from_running_timeout() {
    for queued in [true, false] {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("package.json"),
            r#"{"scripts":{"test":"node hang.cjs"}}"#,
        )
        .unwrap();
        let marker = if queued {
            "console.error('[heavy] waiting for a suite slot');"
        } else {
            ""
        };
        std::fs::write(dir.path().join("hang.cjs"), format!("{marker} require('fs').writeFileSync('ready', 'yes'); setInterval(() => {{}}, 1000);")).unwrap();
        let base = dir.path().to_path_buf();
        let env: Vec<_> = std::env::vars().collect();
        let task = tokio::spawn(async move {
            crate::run_check::run_check(
                &base,
                "npm test",
                &crate::run_check::Options {
                    scripts: true,
                    ..Default::default()
                },
                &env,
                Duration::from_secs(30),
            )
            .await
            .unwrap()
        });
        let until = std::time::Instant::now() + Duration::from_secs(15);
        while !dir.path().join("ready").exists() {
            assert!(!task.is_finished(), "npm exited before the fixture started");
            assert!(std::time::Instant::now() < until, "npm did not start");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        // Let the pipe reader deliver the waiting marker before moving the clock.
        tokio::time::sleep(Duration::from_millis(50)).await;
        tokio::time::pause();
        tokio::time::advance(Duration::from_secs(301)).await;
        tokio::time::resume();
        let out = tokio::time::timeout(Duration::from_secs(10), task)
            .await
            .unwrap()
            .unwrap();
        let pattern = if queued {
            r"^Timed out while queued for a heavy-job slot .*: it never started\. Try again later\."
        } else {
            r"^Stopped after 300s\."
        };
        assert!(
            regex::Regex::new(pattern)
                .unwrap()
                .is_match(out["note"].as_str().unwrap_or("")),
            "{out}"
        );
    }
}

mod issues;
// Unix only: every case spawns real npm (Command does not resolve npm.cmd on Windows) or a Unix
// process group, as merge_issue's own tests on main are (the ACH-450 class ci.yml names).
#[cfg(unix)]
mod merge;

mod mail_text;

mod claims;

mod links;

mod links_read;
