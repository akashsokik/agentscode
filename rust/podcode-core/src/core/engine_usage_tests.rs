//! Native equivalents of engineUsage.test.ts and the delegation limits in engineLimitRouting.test.ts.
use super::*;
use crate::core_runtime::comms::HookFuture;
use crate::usage::UsageWindow;
use futures_util::FutureExt;
use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering};

#[test]
fn summaries_distinguish_resets_missing_data_and_stale_windows() {
    // Preserve the original engineUsage.test.ts case, including the non-winning model window.
    let now = 1_796_378_400_000_i64; // 2026-12-04 10:00 UTC
    let hour = 3_600_000;
    let usage = json!({"windows":[
        {"usedPercent":40,"minutes":300,"resetsAt":now + 2 * hour},
        {"usedPercent":100,"minutes":10080,"resetsAt":now + 50 * hour},
        {"usedPercent":70,"minutes":10080,"resetsAt":now + 50 * hour,"model":"Fable"}],
        "updatedAt":now - 60_000});
    let result = summary("claude", Some(&usage), now, true, None);
    assert_eq!(
        result["windows"],
        json!([
            {"limit":"5-hour limit","minutes":300,"usedPercent":40,"resetsAt":"2026-12-04T12:00:00.000Z"},
            {"limit":"Weekly limit","minutes":10080,"usedPercent":100,"resetsAt":"2026-12-06T12:00:00.000Z"},
            {"limit":"Fable weekly limit","minutes":10080,"usedPercent":70,"resetsAt":"2026-12-06T12:00:00.000Z","model":"Fable"}
        ])
    );
    assert_eq!(result["machine"], Value::Null);
    assert_eq!(result["atLimit"], true);
    assert_eq!(result["worstPercent"], json!(100.0));
    assert_eq!(result["resetsAt"], "2026-12-06T12:00:00.000Z");
    assert_eq!(result["updatedAt"], "2026-12-04T09:59:00.000Z");

    let read = |data: Value| summary("claude", Some(&data), 1000, true, None);
    let windows = read(json!({"windows":[
        {"usedPercent":40,"minutes":300,"resetsAt":2000},
        {"usedPercent":100,"minutes":10080,"resetsAt":3000},
        {"usedPercent":100,"minutes":10080,"resetsAt":4000,"model":"Fable"}],
        "updatedAt":500,"error":"timed out"}));
    assert_eq!(windows["windows"][0]["limit"], "5-hour limit");
    assert_eq!(windows["windows"][1]["limit"], "Weekly limit");
    assert_eq!(windows["windows"][2]["limit"], "Fable weekly limit");
    assert_eq!(windows["atLimit"], true);
    assert_eq!(windows["worstPercent"], json!(100.0));
    assert_eq!(windows["resetsAt"], js::iso_time(4000.0));
    assert_eq!(windows["updatedAt"], js::iso_time(500.0));
    assert_eq!(windows["state"], "ok");
    assert_eq!(windows["error"], "timed out");
    let passed = read(
        json!({"windows":[{"usedPercent":100,"minutes":300,"resetsAt":1000},{"usedPercent":30,"minutes":10080,"resetsAt":9000}]}),
    );
    assert_eq!(passed["windows"][0]["resetPassed"], true);
    assert_eq!(passed["worstPercent"], json!(30.0));
    assert_eq!(passed["atLimit"], false);
    let unknown = read(
        json!({"windows":[{"usedPercent":100,"minutes":300},{"usedPercent":100,"minutes":10080,"resetsAt":9000}]}),
    );
    assert!(unknown["resetsAt"].is_null());
    assert_eq!(unknown["atLimit"], true);
    assert_eq!(read(json!({"unavailable":true}))["state"], "signed-out");
    assert_eq!(read(json!({"error":"read failed"}))["state"], "error");
    assert_eq!(summary("claude", None, 1000, true, None)["state"], "unread");
}

struct Peers(AtomicUsize);
impl CommsHooks for Peers {
    fn pairing(&self) -> HookFuture<'_, crate::core_runtime::comms::Pairing> {
        Box::pin(async {
            crate::core_runtime::comms::Pairing {
                agents: vec![
                    json!({"id":"mach_0000abcd--zed","name":"Zed","role":"dev","projectIds":null,"engine":"claude","machine":{"id":"mach_0000abcd","name":"Studio"}}),
                ],
                projects: vec![],
                can_message: vec![],
            }
        })
    }
    fn usage_machines(&self) -> Vec<Value> {
        vec![
            json!({"id":"mach_0000abcd","name":"Studio","engines":["claude","codex"]}),
            json!({"id":"m2","name":"Air","engines":["claude"]}),
        ]
    }

    fn read_usage<'a>(
        &'a self,
        machine: &'a str,
        engine: &'a str,
    ) -> HookFuture<'a, Result<Value, MailError>> {
        self.0.fetch_add(1, Ordering::SeqCst);
        Box::pin(async move {
            match (machine, engine) {
                ("m2", _) => Err(MailError {
                    status: 502,
                    message: "Air cannot be reached.".into(),
                }),
                (_, "codex") => Err(MailError {
                    status: 404,
                    message: "No reader.".into(),
                }),
                _ => Ok(json!({"windows":[{"usedPercent":88,"minutes":10080,"resetsAt":2000}]})),
            }
        })
    }
}

#[tokio::test]
async fn usage_is_ordered_and_only_explicit_reads_contact_peers() {
    let now = Arc::new(AtomicI64::new(1000));
    let clock = now.clone();
    let tracker = UsageTracker::new(
        Arc::new(|engine| {
            let used_percent = if engine == "claude" { 35.0 } else { 100.0 };
            async move {
                Ok(vec![UsageWindow {
                    used_percent,
                    minutes: 10080,
                    resets_at: Some(2000),
                    model: None,
                }])
            }
            .boxed()
        }),
        Arc::new(move || clock.load(Ordering::SeqCst)),
    );
    let board = Board::new(tracker);
    let engines = json!({"claude":{"available":true},"codex":{"available":false},"orcacode":{"available":true},"antigravity":{"available":true}});
    let peers = Peers(AtomicUsize::new(0));
    assert_eq!(
        board.field(&engines, "claude", None),
        json!({"state":"unread"})
    );
    assert_eq!(
        board.field(&engines, "orcacode", None),
        json!({"state":"no-reader"})
    );
    let read = board.read(&peers, &engines, None).await.unwrap();
    let rows: Vec<_> = read["engines"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| {
            json!([
                r["machine"],
                r["engine"],
                r["state"],
                r["worstPercent"],
                r["atLimit"]
            ])
        })
        .collect();
    assert_eq!(
        json!(rows),
        json!([
            [null, "claude", "ok", 35.0, false],
            [null, "orcacode", "no-reader", null, false],
            [null, "antigravity", "ok", 100.0, true],
            ["Studio", "claude", "ok", 88.0, false],
            ["Studio", "codex", "no-reader", null, false],
            ["Air", "claude", "unreachable", null, false]
        ])
    );
    assert_eq!(read["engines"][5]["error"], "Air cannot be reached.");
    assert_eq!(
        board.field(&engines, "claude", Some("mach_0000abcd")),
        json!({"percent":88,"atLimit":false})
    );
    assert_eq!(
        board.field(&engines, "claude", Some("m2")),
        json!({"state":"unread"})
    );
    assert_eq!(
        board.field(&engines, "claude", None),
        json!({"percent":35,"atLimit":false})
    );
    assert_eq!(peers.0.load(Ordering::SeqCst), 3);
    let one = board
        .read(&peers, &engines, Some(&json!("codex")))
        .await
        .unwrap();
    assert_eq!(one["engines"].as_array().unwrap().len(), 1);
    assert_eq!(peers.0.load(Ordering::SeqCst), 4);
    let dir = tempfile::tempdir().unwrap();
    let mut store = Store::open(dir.path()).unwrap();
    let ada = json!({"id":"a","name":"Ada","engine":"antigravity","role":"dev","projectIds":["p"]});
    for (name, project, role, stopped) in [
        ("Bo", "p", "dev", false),
        ("Rex", "other", "dev", false),
        ("Kai", "p", "reviewer", false),
        ("Hal", "p", "dev", true),
        ("Cy", "p", "dev", false),
    ] {
        store.set_agent(json!({"id":name,"name":name,"role":role,"projectIds":[project],"engine":"claude","stoppedByUser":stopped}));
    }
    let note = board.note(&engines, &store, &ada, "Cy", None).unwrap();
    assert!(
        note.starts_with("Ada's engine, Antigravity, is at its Weekly limit until it resets at "),
        "{note}"
    );
    assert!(
        note.ends_with("On an engine with room: Bo (Claude Code)."),
        "{note}"
    );
    now.store(2000, Ordering::SeqCst);
    assert!(board.note(&engines, &store, &ada, "Cy", None).is_none());
    assert_eq!(
        board.field(&engines, "antigravity", None),
        json!({"state":"unread"})
    );
}

#[tokio::test]
async fn cached_reads_do_not_launch_a_probe_and_a_failed_probe_is_not_zero() {
    let calls = Arc::new(AtomicUsize::new(0));
    let count = calls.clone();
    let tracker = UsageTracker::new(
        Arc::new(move |e| {
            count.fetch_add(1, Ordering::SeqCst);
            let codex = e == "codex";
            async move {
                if codex {
                    return Err(crate::usage::UsageError::new("boom", false));
                }
                Ok(vec![UsageWindow {
                    minutes: 300,
                    used_percent: 100.0,
                    resets_at: Some(2000),
                    model: None,
                }])
            }
            .boxed()
        }),
        Arc::new(|| 1000),
    );
    let board = Board::new(tracker.clone());
    let engines = json!({"claude":{"available":true},"codex":{"available":true},"antigravity":{"available":true}});
    let peers = Peers(AtomicUsize::new(0));
    assert_eq!(tracker.cached("claude"), None);
    assert_eq!(calls.load(Ordering::SeqCst), 0);
    let first = tracker.usage("claude", false);
    assert_eq!(tracker.cached("claude"), None);
    first.await;
    assert_eq!(
        tracker.cached("claude").unwrap()["windows"][0]["usedPercent"],
        json!(100.0)
    );
    tracker.note_limit(
        "claude",
        UsageWindow {
            minutes: 10080,
            used_percent: 100.0,
            resets_at: Some(3000),
            model: None,
        },
        1000,
    );
    assert_eq!(
        tracker.cached("claude").unwrap()["windows"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert_eq!(
        board.field(&engines, "claude", None),
        json!({"percent":100,"atLimit":true,"resetsAt":js::iso_time(3000.0)})
    );
    tracker.note_limit(
        "antigravity",
        UsageWindow {
            minutes: 300,
            used_percent: 12.4,
            resets_at: Some(3000),
            model: None,
        },
        1000,
    );
    assert_eq!(
        board.field(&engines, "antigravity", None),
        json!({"percent":12,"atLimit":false})
    );
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    let answer = board
        .read(&peers, &engines, Some(&json!("codex")))
        .await
        .unwrap();
    let error = &answer["engines"][0];
    assert_eq!(error["state"], "error");
    assert_eq!(error["error"], "boom");
    assert!(error["worstPercent"].is_null());
    assert_eq!(calls.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn teammate_list_without_a_usage_board_stays_compatible() {
    use crate::core_runtime::{
        comms::{Comms, CommsTokens},
        runtime::Runtime,
    };
    struct Token;
    impl CommsTokens for Token {
        fn agent_for(&self, _: &str) -> Option<(String, bool)> {
            Some(("ada".into(), false))
        }
    }
    let dir = tempfile::tempdir().unwrap();
    let core = Runtime::boot(dir.path(), vec![]).unwrap();
    for id in ["ada", "vic", "tam"] {
        core.store.lock().await.set_agent(json!({"id":id,"name":id,"role":"dev","projectIds":null,"engine":if id=="tam" {"orcacode"} else {"antigravity"}}));
    }
    let comms = Comms::default();
    comms.set_tokens(Arc::new(Token));
    let list = comms
        .comms_call(&core, None, "agent", &json!("list_agents"), &json!({}))
        .await
        .unwrap();
    assert_eq!(list.as_array().unwrap().len(), 2);
    assert!(list
        .as_array()
        .unwrap()
        .iter()
        .all(|a| a.get("usage").is_none()));
    assert_eq!(
        comms
            .comms_call(&core, None, "agent", &json!("engine_usage"), &json!({}))
            .await
            .unwrap_err()
            .status,
        503
    );
    let tracker = UsageTracker::new(
        Arc::new(|_| panic!("list_agents must never fetch usage")),
        Arc::new(|| 1000),
    );
    tracker.note_limit(
        "antigravity",
        UsageWindow {
            minutes: 10080,
            used_percent: 100.0,
            resets_at: Some(3000),
            model: None,
        },
        1000,
    );
    core.presentation
        .set_engines_for_test(
            json!({"antigravity":{"available":true},"orcacode":{"available":true}}),
        )
        .await;
    let peers = Arc::new(Peers(AtomicUsize::new(0)));
    comms.set_hooks(peers.clone());
    assert!(comms.usage.set(Board::new(tracker)).is_ok());
    let list = comms
        .comms_call(&core, None, "agent", &json!("list_agents"), &json!({}))
        .await
        .unwrap();
    let usage = |id: &str| {
        list.as_array()
            .unwrap()
            .iter()
            .find(|a| a["id"] == id)
            .unwrap()["usage"]
            .clone()
    };
    assert_eq!(
        usage("vic"),
        json!({"percent":100,"atLimit":true,"resetsAt":js::iso_time(3000.0)})
    );
    assert_eq!(usage("tam"), json!({"state":"no-reader"}));
    assert_eq!(usage("mach_0000abcd--zed"), json!({"state":"unread"}));
    assert_eq!(peers.0.load(Ordering::SeqCst), 0);
    comms
        .comms_call(
            &core,
            None,
            "agent",
            &json!("engine_usage"),
            &json!({"engine":"claude"}),
        )
        .await
        .unwrap();
    let after = comms
        .comms_call(&core, None, "agent", &json!("list_agents"), &json!({}))
        .await
        .unwrap();
    let zed = after
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["name"] == "Zed")
        .unwrap();
    assert_eq!(zed["usage"], json!({"percent":88,"atLimit":false}));
    assert_eq!(peers.0.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn claims_wait_for_reset_and_reread_only_stale_full_engines_once() {
    let now = Arc::new(AtomicI64::new(1000));
    let clock = now.clone();
    let calls = Arc::new(AtomicUsize::new(0));
    let reads = calls.clone();
    let tracker = UsageTracker::new(
        Arc::new(move |engine| {
            assert_eq!(engine, "claude");
            reads.fetch_add(1, Ordering::SeqCst);
            async {
                Ok(vec![UsageWindow {
                    minutes: 300,
                    used_percent: 5.0,
                    resets_at: None,
                    model: None,
                }])
            }
            .boxed()
        }),
        Arc::new(move || clock.load(Ordering::SeqCst)),
    );
    let engines = json!({"claude":{"available":true},"codex":{"available":true},"orcacode":{"available":true}});
    let board = Board::new(tracker.clone());
    let full = |reset| UsageWindow {
        minutes: 300,
        used_percent: 100.0,
        resets_at: reset,
        model: None,
    };
    assert!(!board.at_limit(&engines, "claude", None));
    assert!(!board.reserve_reread(&engines, "claude"));
    tracker.note_limit("claude", full(None), 1000);
    tracker.note_limit("codex", full(Some(2000)), 1000);
    tracker.note_limit("orcacode", full(None), 1000);
    assert!(board.at_limit(&engines, "codex", None));
    assert!(board.at_limit(&engines, "claude", None));
    now.store(1000 + REREAD_MS, Ordering::SeqCst);
    assert!(!board.at_limit(&engines, "codex", None));
    assert!(!board.reserve_reread(&engines, "claude"));
    now.fetch_add(1, Ordering::SeqCst);
    assert!(!board.reserve_reread(&engines, "codex"));
    assert!(!board.reserve_reread(&engines, "orcacode"));
    assert!(board.reserve_reread(&engines, "claude"));
    assert!(!board.clone().reserve_reread(&engines, "claude"));
    assert!(board.limit_lifted("claude").await);
    assert!(!board.at_limit(&engines, "claude", None));
    assert_eq!(calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn claim_pass_refreshes_missing_and_stale_peers_without_probing_local_engines() {
    let now = Arc::new(AtomicI64::new(1000));
    let clock = now.clone();
    let tracker = UsageTracker::new(
        Arc::new(|_| panic!("no local usage read")),
        Arc::new(move || clock.load(Ordering::SeqCst)),
    );
    let board = Board::new(tracker);
    let peers = Peers(AtomicUsize::new(0));
    tokio::join!(board.refresh_peers(&peers), board.refresh_peers(&peers));
    assert_eq!(peers.0.load(Ordering::SeqCst), 3);
    assert_eq!(
        board.field(&Value::Null, "claude", Some("mach_0000abcd"))["percent"],
        88
    );
    now.fetch_add(PAIRED_FRESH_MS, Ordering::SeqCst);
    board.refresh_peers(&peers).await;
    assert_eq!(peers.0.load(Ordering::SeqCst), 3);
    now.fetch_add(1, Ordering::SeqCst);
    board.refresh_peers(&peers).await;
    assert_eq!(peers.0.load(Ordering::SeqCst), 6);
}
