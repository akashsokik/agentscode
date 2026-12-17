//! ACH-555: original restart-slot vectors, with all external operations recorded.
use super::{CleanupOnly, Fixture};
use crate::restart_slot::{self, pure, Deps, Options, RestartSlot};
use serde_json::{json, Value};
use std::{
    cell::{Cell, RefCell},
    fs,
    path::Path,
    rc::Rc,
};
fn sha(c: char) -> String {
    c.to_string().repeat(40)
}
fn health() -> Value {
    json!({"ok":true,"busyAgents":0,"queued":0,"window":true,"askingUser":0,"held":0})
}
fn ready() -> Value {
    json!({"health":health(),"unlocked":true,"building":false})
}
fn signature() -> Value {
    json!({"authority":"PodCode Dev","requirement":"designated => identifier \"com.agentscode.app\" and certificate leaf = H\"fake-test-only\""})
}
fn mail() -> Value {
    json!({"conversations":[{"id":"open","stopped":false},{"id":"stopped","stopped":true}],"messages":[{"id":"m","conversationId":"open","status":"queued","text":"durable","fromAgentId":"a","toAgentId":"b"}]})
}
#[derive(Clone)]
struct Fake(Rc<Inner>);
struct Inner {
    now: Cell<f64>,
    main: RefCell<String>,
    ready: RefCell<Value>,
    mail: RefCell<Value>,
    calls: RefCell<Vec<String>>,
    builds: RefCell<Vec<String>>,
    barriers: RefCell<Vec<Value>>,
    restarts: Cell<u32>,
    pauses: Cell<u32>,
    mode: Cell<&'static str>,
    served: RefCell<Value>,
}
impl std::ops::Deref for Fake {
    type Target = Inner;
    fn deref(&self) -> &Inner {
        &self.0
    }
}
impl Fake {
    fn new() -> Self {
        Self(Rc::new(Inner {
            now: Cell::new(1000.0),
            main: RefCell::new(sha('a')),
            ready: RefCell::new(ready()),
            mail: RefCell::new(mail()),
            calls: RefCell::new(vec![]),
            builds: RefCell::new(vec![]),
            barriers: RefCell::new(vec![]),
            restarts: Cell::new(0),
            pauses: Cell::new(0),
            mode: Cell::new(""),
            served: RefCell::new(json!({"commit":"aaaaaaa","health":health()})),
        }))
    }
}
impl Deps for Fake {
    fn now(&self) -> f64 {
        self.now.get()
    }
    async fn pause(&self, ms: f64) {
        self.calls.borrow_mut().push(format!("pause:{ms}"));
        self.now.set(self.now.get() + ms);
        self.pauses.set(self.pauses.get() + 1);
        if self.mode.get() == "wait" && self.pauses.get() == 3 {
            *self.ready.borrow_mut() = ready();
        }
        if self.mode.get() == "mail" {
            *self.ready.borrow_mut() = ready();
            let mut m = mail();
            let mut added = m["messages"][0].clone();
            added["id"] = json!("arrived-during-wait");
            m["messages"].as_array_mut().unwrap().push(added);
            *self.mail.borrow_mut() = m;
        }
    }
    async fn latest_main(&self) -> Result<String, String> {
        Ok(self.main.borrow().clone())
    }
    async fn build(&self, target: &str, dir: &Path) -> Result<Value, String> {
        self.calls.borrow_mut().push(format!("build:{target}"));
        self.builds.borrow_mut().push(target.into());
        if self.mode.get() == "build" {
            return Err("build failed".into());
        }
        if self.mode.get() == "retarget" && target == sha('a') {
            *self.main.borrow_mut() = sha('b');
        }
        let app = dir.join(format!("{target}.app"));
        fs::create_dir_all(&app).unwrap();
        Ok(json!({"commit":target,"appPath":app,"sourcePath":dir,"signature":signature()}))
    }
    async fn bundle(&self, _: &Value) -> Result<Value, String> {
        Ok(json!({"ok":self.mode.get()!="bundle","detail":"two React copies"}))
    }
    async fn ready(&self) -> Result<Value, String> {
        Ok(self.ready.borrow().clone())
    }
    async fn signature(&self, _: &str) -> Result<Value, String> {
        Ok(if self.mode.get() == "signature" {
            json!({"authority":"Other","requirement":"changed"})
        } else {
            signature()
        })
    }
    async fn backup(&self, _: &str, to: &str) -> Result<(), String> {
        self.calls.borrow_mut().push("backup".into());
        fs::create_dir_all(to).unwrap();
        if self.mode.get() == "retarget" && *self.main.borrow() == sha('b') {
            *self.main.borrow_mut() = sha('c');
        }
        Ok(())
    }
    async fn mail(&self) -> Result<Value, String> {
        self.calls.borrow_mut().push("mail-before".into());
        pure::snapshot_mail(&self.mail.borrow(), &json!(self.now.get()))
    }
    async fn restart(&self, plan: &Value, options: &Options, _: &Path) -> Result<Value, String> {
        let before = restart_slot::before_restart_quit(options, plan, self).await?;
        self.barriers.borrow_mut().push(before.clone());
        fs::write(plan["beforePath"].as_str().unwrap(), before.to_string()).unwrap();
        if before["ok"] != true {
            return Ok(json!({"code":1,"detail":"deferred"}));
        }
        self.calls.borrow_mut().push("quit".into());
        self.restarts.set(self.restarts.get() + 1);
        self.now.set(self.now.get() + 1.0);
        *self.served.borrow_mut() =
            json!({"commit":&plan["target"].as_str().unwrap()[..7],"health":health()});
        self.calls.borrow_mut().push("mail-after".into());
        let mut after = pure::compare_mail(&before["mail"], &self.mail.borrow());
        after["at"] = json!(self.now.get());
        after["target"] = plan["target"].clone();
        if self.mode.get() == "lost-mail" {
            after["ok"] = json!(false);
            after["detail"] = json!("message cancelled");
        }
        fs::write(plan["afterPath"].as_str().unwrap(), after.to_string()).unwrap();
        if self.mode.get() == "mail" {
            *self.mail.borrow_mut() =
                json!({"conversations":[{"id":"open","stopped":true}],"messages":[]});
        }
        Ok(json!({"code":0,"detail":"fake restart completed"}))
    }
    async fn served(&self) -> Result<Value, String> {
        let mut v = self.served.borrow().clone();
        match self.mode.get() {
            "window" => v["health"]["window"] = json!(false),
            "commit" => v["commit"] = json!("1234567"),
            _ => {}
        }
        Ok(v)
    }
    async fn render(&self) -> Result<Value, String> {
        self.calls.borrow_mut().push("render".into());
        Ok(json!({"ok":self.mode.get()!="render","detail":"root blank"}))
    }
    async fn grants(&self, _: f64) -> Result<Value, String> {
        self.calls.borrow_mut().push("grants".into());
        Ok(json!({"ok":self.mode.get()!="grants","detail":"tccd requirement failure"}))
    }
    async fn remove_worktree(&self, dir: &Path) -> Option<Result<(), String>> {
        Some(fs::remove_dir_all(dir).map_err(|e| e.to_string()))
    }
}
fn options(f: &Fixture) -> Options {
    let mut o = f.options.clone();
    o.poll_ms = Some(10.0);
    o.stable_ms = Some(10.0);
    o.wait_ms = Some(1000.0);
    o.grants_wait_ms = Some(120.0);
    o
}
#[tokio::test]
async fn private_persisted_checklist_coalesces_until_complete_then_accepts_a_new_request() {
    let f = Fixture::new();
    let d = Fake::new();
    let slot = RestartSlot::new(options(&f), d.clone());
    let requested = slot.request().unwrap();
    assert_eq!(slot.request().unwrap().value()["id"], requested.value()["id"]);
    assert_eq!(slot.status().unwrap().unwrap().phase(), "queued");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(f.options.slot_dir().join("state.json"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
    }
    let s = slot.run().await.unwrap();
    assert_eq!(s.phase(), "complete");
    assert_eq!(d.restarts.get(), 1);
    assert_eq!(
        RestartSlot::new(options(&f), d)
            .status()
            .unwrap()
            .unwrap()
            .phase(),
        "complete"
    );
    let v = s.value();
    assert!(v["checks"]
        .as_object()
        .unwrap()
        .values()
        .all(|c| c["status"] == "passed"));
    assert!(Path::new(v["plan"]["backupPath"].as_str().unwrap()).exists());
    assert_ne!(slot.request().unwrap().value()["id"], requested.value()["id"]);
}
#[tokio::test]
async fn moving_main_retargets_at_build_and_final_barrier_without_quitting_old_targets() {
    let f = Fixture::new();
    let d = Fake::new();
    d.mode.set("retarget");
    let slot = RestartSlot::new(options(&f), d.clone());
    slot.request().unwrap();
    let s = slot.run().await.unwrap();
    assert_eq!(s.phase(), "complete");
    assert_eq!(s.value()["target"], sha('c'));
    assert_eq!(*d.builds.borrow(), [sha('a'), sha('b'), sha('c')]);
    assert_eq!(d.restarts.get(), 1);
    assert_eq!(d.barriers.borrow()[0]["ok"], false);
    assert_eq!(d.barriers.borrow()[0]["latest"], sha('c'));
    assert_eq!(d.barriers.borrow().last().unwrap()["target"], sha('c'));
}
#[tokio::test]
async fn each_unknown_or_busy_gate_waits_three_checks_before_quitting() {
    for gate in [
        json!({"health":{ "ok":true,"busyAgents":0,"queued":1,"window":true,"askingUser":0,"held":0}}),
        json!({"health":{"ok":true,"busyAgents":1,"queued":0,"window":true,"askingUser":0,"held":0}}),
        json!({"health":null}),
        json!({"health":{"ok":true,"busyAgents":0,"queued":-1,"window":true,"askingUser":0,"held":0}}),
        json!({"health":{"ok":true,"busyAgents":0,"queued":0,"window":false,"askingUser":0,"held":0}}),
        json!({"unlocked":false}),
        json!({"unlocked":null}),
        json!({"building":true}),
    ] {
        let f = Fixture::new();
        let d = Fake::new();
        for (k, v) in gate.as_object().unwrap() {
            d.ready.borrow_mut()[k] = v.clone();
        }
        d.mode.set("wait");
        let slot = RestartSlot::new(options(&f), d.clone());
        slot.request().unwrap();
        assert_eq!(slot.run().await.unwrap().phase(), "complete", "{gate}");
        assert_eq!(d.restarts.get(), 1);
        let calls = d.calls.borrow();
        let mail = calls.iter().position(|c| c == "mail-before").unwrap();
        assert!(
            calls[..mail]
                .iter()
                .filter(|c| c.starts_with("pause:"))
                .count()
                >= 3
        );
    }
}
#[tokio::test]
async fn mail_receipts_bracket_quit_and_start_before_later_user_stops() {
    let f = Fixture::new();
    let d = Fake::new();
    d.mode.set("mail");
    d.ready.borrow_mut()["health"]["busyAgents"] = json!(1);
    let slot = RestartSlot::new(options(&f), d.clone());
    slot.request().unwrap();
    let s = slot.run().await.unwrap();
    assert_eq!(s.phase(), "complete");
    let calls = d.calls.borrow();
    let quit = calls.iter().position(|c| c == "quit").unwrap();
    assert_eq!(calls[quit - 1], "mail-before");
    assert_eq!(calls[quit + 1], "mail-after");
    assert_eq!(
        d.barriers.borrow().last().unwrap()["mail"]["live"]
            .as_object()
            .unwrap()
            .len(),
        2
    );
    assert!(calls.iter().position(|c| c == "grants").unwrap() > quit + 1);
    assert!(s.value()["checks"]["mail_after"]["detail"]
        .as_str()
        .unwrap()
        .contains("2 live messages"));
}
#[tokio::test]
async fn failed_checks_never_report_success_and_preserve_reload_errors() {
    for mode in ["bundle", "signature", "render", "grants"] {
        let f = Fixture::new();
        let d = Fake::new();
        d.mode.set(mode);
        let slot = RestartSlot::new(options(&f), d.clone());
        slot.request().unwrap();
        let s = slot.run().await.unwrap();
        assert_eq!(s.phase(), "needs_attention", "{mode}");
        assert_eq!(
            RestartSlot::new(options(&f), d.clone())
                .status()
                .unwrap()
                .unwrap()
                .value()["error"],
            s.value()["error"]
        );
        if matches!(mode, "bundle" | "signature") {
            assert_eq!(d.restarts.get(), 0);
        }
    }
}
#[tokio::test]
async fn failed_build_is_not_rerun_and_unknown_gate_is_bounded() {
    for mode in ["build", "unknown"] {
        let f = Fixture::new();
        let d = Fake::new();
        d.mode.set(mode);
        if mode == "unknown" {
            d.ready.borrow_mut()["unlocked"] = Value::Null;
        }
        let slot = RestartSlot::new(options(&f), d.clone());
        slot.request().unwrap();
        let s = slot.run().await.unwrap();
        assert_eq!(s.phase(), "needs_attention");
        assert_eq!(d.restarts.get(), 0);
        if mode == "unknown" {
            assert!(s.value()["error"]
                .as_str()
                .unwrap()
                .contains("bounded wait"));
        } else {
            assert_eq!(
                RestartSlot::new(options(&f), d.clone())
                    .run()
                    .await
                    .unwrap()
                    .phase(),
                "needs_attention"
            );
            assert_eq!(d.builds.borrow().len(), 1);
        }
    }
}
#[tokio::test]
async fn restart_receipts_recover_once_and_missing_receipts_never_repeat_quit() {
    for completed in [false, true] {
        let f = Fixture::new();
        let d = Fake::new();
        let slot = RestartSlot::new(options(&f), d.clone());
        let mut s = slot.request().unwrap().value();
        if completed {
            let r = slot.run().await.unwrap();
            assert_eq!(r.phase(), "complete");
            s = r.value();
            s.as_object_mut().unwrap().remove("restartedAt");
            s["checks"].as_object_mut().unwrap().remove("restart");
            s["checks"].as_object_mut().unwrap().remove("mail_before");
        }
        s["phase"] = json!("restarting");
        fs::write(f.options.slot_dir().join("state.json"), s.to_string()).unwrap();
        let r = RestartSlot::new(options(&f), d.clone())
            .run()
            .await
            .unwrap();
        assert_eq!(
            r.phase(),
            if completed {
                "complete"
            } else {
                "needs_attention"
            }
        );
        assert_eq!(d.restarts.get(), u32::from(completed));
        if !completed {
            assert!(r.value()["error"]
                .as_str()
                .unwrap()
                .contains("without post-start evidence"));
        }
    }
}
#[tokio::test]
async fn post_start_refuses_a_missing_window_wrong_commit_or_cancelled_mail() {
    for mode in ["window", "commit", "lost-mail"] {
        let f = Fixture::new();
        let d = Fake::new();
        d.mode.set(mode);
        let slot = RestartSlot::new(options(&f), d);
        slot.request().unwrap();
        assert_eq!(
            slot.run().await.unwrap().phase(),
            "needs_attention",
            "{mode}"
        );
    }
}
#[test]
fn malformed_state_stays_untouched() {
    let f = Fixture::new();
    fs::create_dir_all(f.options.slot_dir()).unwrap();
    let path = f.options.slot_dir().join("state.json");
    fs::write(&path, "{\"version\":99}").unwrap();
    let slot = RestartSlot::new(
        options(&f),
        CleanupOnly {
            removed: Rc::new(RefCell::new(vec![])),
        },
    );
    assert!(slot
        .request()
        .unwrap_err()
        .contains("Invalid restart-slot state"));
    assert_eq!(fs::read_to_string(path).unwrap(), "{\"version\":99}");
}
#[cfg(unix)]
#[test]
fn stale_lease_contenders_and_an_interrupted_guard_fail_closed() {
    let f = Fixture::new();
    let lock = f.options.slot_dir().join("worker.lock");
    fs::create_dir_all(&lock).unwrap();
    fs::write(
        lock.join("owner.json"),
        json!({"pid":2147483647,"start":"dead","nonce":"stale-test-owner"}).to_string(),
    )
    .unwrap();
    let start = std::sync::Arc::new(std::sync::Barrier::new(3));
    let finish = std::sync::Arc::new(std::sync::Barrier::new(3));
    let mut threads = vec![];
    for _ in 0..2 {
        let lock = lock.clone();
        let start = start.clone();
        let finish = finish.clone();
        threads.push(std::thread::spawn(move || {
            start.wait();
            let held = restart_slot::lease::lease(&lock).unwrap();
            let won = held.is_some();
            finish.wait();
            if let Some(held) = held {
                held.release();
            }
            won
        }));
    }
    start.wait();
    finish.wait();
    assert_eq!(
        threads
            .into_iter()
            .filter_map(|t| t.join().ok())
            .filter(|x| *x)
            .count(),
        1
    );
    assert!(!lock.exists());
    let guard = lock.with_extension("lock.guard");
    assert!(!guard.exists());
    fs::write(&guard, "interrupted acquisition").unwrap();
    assert!(restart_slot::lease::lease(&lock).unwrap().is_none());
    assert_eq!(
        fs::read_to_string(guard).unwrap(),
        "interrupted acquisition"
    );
}

#[test]
fn mail_verification_checks_identities_contents_and_only_delivery_recovery() {
    let raw = mail();
    let before = pure::snapshot_mail(&raw, &json!(1)).unwrap();
    for (patch, want) in [
        (json!({"status":"delivering","redelivered":true}), true),
        (json!({"status":"cancelled"}), false),
        (json!({"text":"modified"}), false),
    ] {
        let mut after = raw.clone();
        for (k, v) in patch.as_object().unwrap() {
            after["messages"][0][k] = v.clone();
        }
        assert_eq!(pure::compare_mail(&before, &after)["ok"], want);
    }
    for field in ["messages", "conversations"] {
        let mut after = raw.clone();
        after[field] = json!([]);
        assert_eq!(pure::compare_mail(&before, &after)["ok"], false);
    }
    let mut after = raw.clone();
    after["messages"] = json!([{"status":"queued","id":"m","toAgentId":"b","fromAgentId":"a","text":"durable","conversationId":"open"}]);
    assert_eq!(pure::compare_mail(&before, &after)["ok"], true);
    assert!(pure::snapshot_mail(&json!({}), &json!(1))
        .unwrap_err()
        .contains("missing or malformed"));
}
fn xml(console: Option<bool>, screen: Option<bool>, on_console: bool, no_users: bool) -> String {
    let flag = |key: &str, value: Option<bool>| {
        value
            .map(|v| format!("<key>{key}</key><{v}/>"))
            .unwrap_or_default()
    };
    let user = if no_users {
        String::new()
    } else {
        format!("<dict>{}<key>kCGSSessionOnConsoleKey</key><{on_console}/><key>kCGSSessionUserNameKey</key><string>user</string><key>kCGSessionLoginDoneKey</key><true/></dict>",flag("CGSSessionScreenIsLocked",screen))
    };
    format!("<?xml version=\"1.0\" encoding=\"UTF-8\"?><plist version=\"1.0\"><dict>{}<key>IOConsoleUsers</key><array>{user}</array><key>IOKitBuildVersion</key><string>Darwin</string></dict></plist>",flag("IOConsoleLocked",console))
}
#[test]
fn screen_unlock_and_health_keep_all_original_lock_vectors() {
    for (c, s, on, none, ok, want) in [
        (Some(false), None, true, false, true, Some(true)),
        (Some(true), Some(true), true, false, true, Some(false)),
        (Some(true), None, true, false, true, Some(false)),
        (None, Some(true), true, false, true, Some(false)),
        (None, Some(false), true, false, true, Some(true)),
        (None, None, true, false, true, Some(true)),
        (Some(false), None, false, false, true, None),
        (Some(false), None, true, true, true, None),
        (None, Some(false), false, false, true, Some(true)),
        (Some(false), None, true, false, false, None),
    ] {
        assert_eq!(pure::screen_unlocked(&xml(c, s, on, none), ok), want);
    }
    assert_eq!(pure::screen_unlocked("", true), None);
    let mut r = ready();
    r["unlocked"] = json!(pure::screen_unlocked(
        &xml(Some(false), None, true, false),
        true
    ));
    assert_eq!(pure::readiness_problem(&r), None);
    r["unlocked"] = json!(pure::screen_unlocked(
        &xml(Some(true), None, true, false),
        true
    ));
    assert_eq!(
        pure::readiness_problem(&r).as_deref(),
        Some("Screen is locked or lock state is unknown.")
    );
    r = ready();
    r["health"]["queued"] = json!(-1);
    assert_eq!(
        pure::readiness_problem(&r).as_deref(),
        Some("Health or queue state is unknown.")
    );
    let native = include_str!("../restart_slot/native.rs");
    assert!(native.contains("screen_unlocked(&lock.stdout, lock.code == 0)"));
}
#[cfg(target_os = "macos")]
#[test]
fn a_real_ioreg_console_session_has_a_known_lock_state() {
    let out = std::process::Command::new("/usr/sbin/ioreg")
        .args(["-n", "Root", "-d1", "-a"])
        .output()
        .unwrap();
    let text = String::from_utf8_lossy(&out.stdout);
    if !out.status.success()
        || !regex::Regex::new(r"<key>kCGSSessionOnConsoleKey</key>\s*<true\s*/>")
            .unwrap()
            .is_match(&text)
    {
        return;
    }
    assert_ne!(pure::screen_unlocked(&text, true), None);
}
#[tokio::test]
async fn interrupted_worker_guard_keeps_the_requested_slot_queued() {
    let f = Fixture::new();
    let d = Fake::new();
    let slot = RestartSlot::new(options(&f), d.clone());
    slot.request().unwrap();
    fs::write(
        f.options.slot_dir().join("worker.lock.guard"),
        "interrupted acquisition",
    )
    .unwrap();
    assert!(slot
        .run()
        .await
        .unwrap_err()
        .contains("already has a worker"));
    assert_eq!(d.restarts.get(), 0);
    assert_eq!(slot.status().unwrap().unwrap().phase(), "queued");
}
