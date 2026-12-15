//! ACH-532: literal assertions from the mixed top-level tests at d4296028.
//! Expected values come from the TypeScript tests, never native-generated fixtures.
use crate::state::store::Store;
use crate::superwatch::{SuperWatcher, WatcherHost};
use podcode_core::superstore::{SuperStore, SystemEnv};
use serde_json::{json, Value};
use std::sync::Arc;

struct WakeHost {
    cap: usize,
    store: SuperStore,
    _dir: tempfile::TempDir,
}
const NOW: f64 = 1_796_212_800_000.0;
impl WatcherHost for WakeHost {
    fn super_id(&self) -> Option<String> {
        Some("sup".into())
    }
    fn idle(&self) -> bool {
        true
    }
    fn settings(&self) -> Value {
        let mut value = Value::Object(crate::state::store::default_settings());
        for (key, item) in json!({"superMaxWakesPerHour":self.cap,"superQuietFrom":"00:00","superQuietTo":"00:00","superDailyBudgetUsd":0}).as_object().unwrap() {
            value[key] = item.clone();
        }
        value
    }
    fn deliver(&mut self, _: String, _: Vec<Value>) {
        panic!("blocked() must not deliver")
    }
    fn now(&self) -> f64 {
        NOW
    }
    fn utc_offset_minutes(&self, _: f64) -> i64 {
        0
    }
    fn take_brief(&mut self, _: f64) -> bool {
        false
    }
    fn wakes_since(&self, since: f64) -> f64 {
        self.store.wakes_since(since).unwrap() as f64
    }
    fn spent_today(&self, _: f64) -> f64 {
        0.0
    }
    fn note_wake(&mut self, _: f64) {
        panic!("blocked() must not write")
    }
    fn open_asks(&self) -> Vec<Value> {
        vec![]
    }
    fn issues(&self) -> Vec<Value> {
        vec![]
    }
}

fn watcher_with(cap: usize, wakes: usize) -> SuperWatcher<WakeHost> {
    let dir = tempfile::tempdir().unwrap();
    let store = SuperStore::new(dir.path(), Arc::new(|_: &str| None), Arc::new(SystemEnv));
    for i in 0..wakes {
        store.note_wake(NOW - (i + 1) as f64 * 60_000.0).unwrap();
    }
    SuperWatcher::new(WakeHost {
        cap,
        store,
        _dir: dir,
    })
}

#[test]
fn zero_wake_cap_is_unlimited() {
    let watcher = watcher_with(0, 100);
    assert_ne!(watcher.blocked(), Some("the hourly wake budget is used"));
    assert_eq!(watcher.blocked(), None);
}

#[test]
fn positive_wake_cap_keeps_each_original_boundary() {
    for (cap, wakes, want) in [
        (3, 2, None),
        (3, 3, Some("the hourly wake budget is used")),
        (1, 1, Some("the hourly wake budget is used")),
        (60, 59, None),
    ] {
        assert_eq!(
            watcher_with(cap, wakes).blocked(),
            want,
            "cap={cap}, wakes={wakes}"
        );
    }
}

#[test]
fn stored_wake_caps_keep_old_and_new_meanings() {
    fn load(settings: Value) -> Value {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("state.json"),
            json!({"agents":[],"projects":[],"settings":settings}).to_string(),
        )
        .unwrap();
        Value::Object(Store::open(dir.path()).unwrap().settings().clone())
    }
    let old0 = load(json!({"superWake":true,"superMaxWakesPerHour":0}));
    assert_eq!(old0["superWake"], false);
    assert_eq!(old0["superMaxWakesPerHour"], 0);
    assert_eq!(old0["wakeCapZeroIsUnlimited"], true);
    for (settings, expected) in [
        (
            json!({"superWake":true,"superMaxWakesPerHour":6}),
            json!([true, 6]),
        ),
        (
            json!({"superWake":false,"superMaxWakesPerHour":40}),
            json!([false, 40]),
        ),
        (
            json!({"superWake":true,"superMaxWakesPerHour":0,"wakeCapZeroIsUnlimited":true}),
            json!([true, 0]),
        ),
    ] {
        let got = load(settings);
        assert_eq!(
            json!([got["superWake"], got["superMaxWakesPerHour"]]),
            expected
        );
    }
    let empty = tempfile::tempdir().unwrap();
    assert_eq!(
        Store::open(empty.path()).unwrap().settings()["wakeCapZeroIsUnlimited"],
        true
    );
}

#[test]
fn browser_summary_literals() {
    use podcode_core::describe::browser_summary;
    assert_eq!(
        browser_summary(
            "open",
            json!({"url":"http://localhost:3000/login"})
                .as_object()
                .unwrap()
        ),
        "localhost:3000/login"
    );
    assert_eq!(
        browser_summary(
            "type",
            json!({"ref":"e4","text":"ada@example.com","submit":true})
                .as_object()
                .unwrap()
        ),
        "e4 \"ada@example.com\" and Enter"
    );
}

#[test]
fn old_transcript_tool_names_keep_their_summaries() {
    use podcode_core::describe::tool_summary;
    let input = json!({"text":"Ship on Fridays","why":"the user said so"});
    let old = tool_summary(
        "mcp__agentscode__remember",
        input.as_object().unwrap(),
        None,
    );
    assert_eq!(
        old,
        tool_summary("mcp__podcode__remember", input.as_object().unwrap(), None)
    );
    assert!(old.starts_with("Remembered: Ship on Fridays"));
    let browser = json!({"url":"http://x"});
    assert_eq!(
        tool_summary(
            "mcp__agentscode__browser_open",
            browser.as_object().unwrap(),
            None
        ),
        tool_summary(
            "mcp__podcode__browser_open",
            browser.as_object().unwrap(),
            None
        )
    );
}

#[test]
fn quiet_hours_keep_midnight_and_equal_time_boundaries() {
    use crate::wakeups::in_quiet_hours;
    assert!(in_quiet_hours("22:00", "08:00", 23 * 60));
    assert!(in_quiet_hours("22:00", "08:00", 7 * 60 + 59));
    assert!(!in_quiet_hours("22:00", "08:00", 8 * 60));
    assert!(!in_quiet_hours("22:00", "08:00", 12 * 60));
    assert!(in_quiet_hours("12:00", "13:00", 12 * 60 + 30));
    assert!(!in_quiet_hours("09:00", "09:00", 9 * 60));
}

#[test]
fn explicit_codex_windows_win_before_positional_fallbacks() {
    use crate::usage::parse_codex_limits;
    let swapped = parse_codex_limits(
        &json!({"rateLimits":{"primary":{"usedPercent":40,"windowDurationMins":10080},"secondary":{"usedPercent":10}}}),
    );
    assert_eq!(
        swapped
            .iter()
            .map(|w| (w.minutes, w.used_percent))
            .collect::<Vec<_>>(),
        [(10080, 40.0)]
    );
    let both = parse_codex_limits(
        &json!({"primary":{"used_percent":12,"window_duration_mins":300,"resets_at":1800000000},"secondary":{"usedPercent":55,"windowDurationMins":10080}}),
    );
    assert_eq!(
        serde_json::to_value(both).unwrap(),
        json!([{"usedPercent":12.0,"minutes":300,"resetsAt":1800000000000i64},{"usedPercent":55.0,"minutes":10080}])
    );
}

#[test]
fn codex_monthly_windows_and_invalid_percentages() {
    use crate::usage::parse_codex_limits;
    assert_eq!(
        parse_codex_limits(&json!({"primary":{"usedPercent":12,"windowDurationMins":43200}}))
            .iter()
            .map(|w| w.minutes)
            .collect::<Vec<_>>(),
        [43200]
    );
    assert!(parse_codex_limits(&json!({"primary":{"usedPercent":"bad"}})).is_empty());
    assert_eq!(
        parse_codex_limits(&json!({"primary":{"usedPercent":140}}))[0].used_percent,
        100.0
    );
}

#[test]
fn claude_iso_resets_and_empty_response_errors() {
    use crate::usage::parse_claude_usage;
    let windows = parse_claude_usage(&json!({"five_hour":{"utilization":23,"resets_at":"2026-11-07T12:00:00Z"},"seven_day":{"utilization":41.5,"resets_at":null}})).unwrap();
    assert_eq!(
        serde_json::to_value(windows).unwrap(),
        json!([{"usedPercent":23.0,"minutes":300,"resetsAt":1794052800000i64},{"usedPercent":41.5,"minutes":10080}])
    );
    assert!(parse_claude_usage(&json!({})).unwrap_err().unavailable);
    assert!(!parse_claude_usage(&json!("nope")).unwrap_err().unavailable);
}

#[test]
fn usage_timestamps_accept_each_original_representation() {
    use crate::usage::timestamp_ms;
    for input in [
        json!(1800000000i64),
        json!(1800000000000i64),
        json!("1800000000"),
    ] {
        assert_eq!(timestamp_ms(&input), Some(1800000000000));
    }
    assert_eq!(
        timestamp_ms(&json!("2026-11-07T12:00:00Z")),
        Some(1794052800000)
    );
    assert_eq!(timestamp_ms(&json!(0)), None);
    assert_eq!(timestamp_ms(&Value::Null), None);
}

#[test]
fn claude_scoped_model_limits_do_not_repeat_account_windows() {
    use crate::usage::parse_claude_usage;
    let windows = parse_claude_usage(&json!({
        "five_hour":null,"seven_day":{"utilization":13,"resets_at":"2026-11-12T09:00:00Z"},
        "seven_day_opus":{"utilization":40,"resets_at":"2026-11-12T09:00:00Z"},"seven_day_sonnet":null,
        "limits":[
            {"kind":"weekly_all","group":"weekly","percent":13,"resets_at":"2026-11-12T09:00:00Z","scope":null,"is_active":true},
            {"kind":"weekly_scoped","group":"weekly","percent":2,"resets_at":"2026-11-12T09:00:00+00:00","scope":{"model":{"id":null,"display_name":"Fable"},"surface":null},"is_active":false},
            {"kind":"weekly_scoped","group":"weekly","percent":9,"scope":{"model":null,"surface":{"id":"web"}}},
            {"kind":"weekly_scoped","group":"weekly","percent":41,"scope":{"model":{"display_name":"opus"}}}
        ]})).unwrap();
    assert_eq!(
        windows
            .iter()
            .map(|w| json!([w.minutes, w.used_percent, w.model]))
            .collect::<Vec<_>>(),
        [
            json!([10080, 13.0, null]),
            json!([10080, 40.0, "Opus"]),
            json!([10080, 2.0, "Fable"])
        ]
    );
    assert!(
        parse_claude_usage(&json!({"seven_day_opus":{"utilization":1}}))
            .unwrap_err()
            .unavailable
    );
}

#[test]
fn codex_scoped_model_limits_stay_apart_from_account() {
    use crate::usage::parse_codex_limits;
    let windows = parse_codex_limits(&json!({
    "rateLimits":{"limitId":"codex","primary":{"usedPercent":2,"windowDurationMins":10080},"secondary":null},
    "rateLimitsByLimitId":{
        "codex":{"limitId":"codex","primary":{"usedPercent":2,"windowDurationMins":10080}},
        "codex_spark":{"limitId":"codex_spark","limitName":"GPT-5.3-Codex-Spark","primary":{"usedPercent":30,"windowDurationMins":300},"secondary":{"usedPercent":5,"windowDurationMins":10080}}
    }}));
    assert_eq!(
        windows
            .iter()
            .map(|w| json!([w.minutes, w.used_percent, w.model]))
            .collect::<Vec<_>>(),
        [
            json!([10080, 2.0, null]),
            json!([300, 30.0, "GPT-5.3-Codex-Spark"]),
            json!([10080, 5.0, "GPT-5.3-Codex-Spark"])
        ]
    );
}

#[test]
fn antigravity_recording_multigroup_and_empty_responses() {
    use crate::usage::parse_antigravity_usage;
    let recorded = serde_json::from_str(include_str!(
        "../../../tests/fixtures/antigravity/usage.json"
    ))
    .unwrap();
    let windows = parse_antigravity_usage(&recorded).unwrap();
    assert_eq!(windows.len(), 1);
    assert_eq!(windows[0].minutes, 10080);
    assert_eq!(windows[0].used_percent.round(), 38.0);
    assert_eq!(windows[0].resets_at, Some(1796765314000));
    assert_eq!(windows[0].model, None);
    let multi = parse_antigravity_usage(&json!({"status":"SUCCESS","command":{"name":"usage","data":{"groups":[
        {"name":"Gemini Models","buckets":[{"window":"weekly","remaining_fraction":0.62,"reset_time":"2026-12-08T21:28:34Z"},{"window":"five_hour","remaining_fraction":1.2}]},
        {"name":"Claude Models","buckets":[{"window":"weekly","remaining_fraction":-0.1}]}
    ]}}})).unwrap();
    assert_eq!(
        multi
            .iter()
            .map(|w| json!([w.minutes, w.used_percent.round(), w.model]))
            .collect::<Vec<_>>(),
        [
            json!([300, 0.0, "Gemini"]),
            json!([10080, 38.0, "Gemini"]),
            json!([10080, 100.0, "Claude"])
        ]
    );
    assert!(
        parse_antigravity_usage(&json!({"status":"SUCCESS","command":{"data":{"groups":[]}}}))
            .unwrap_err()
            .unavailable
    );
    let auth =
        parse_antigravity_usage(&json!({"status":"ERROR","error":"Not signed in"})).unwrap_err();
    assert!(auth.unavailable && auth.message.contains("agy"));
    assert!(
        !parse_antigravity_usage(&json!("nope"))
            .unwrap_err()
            .unavailable
    );
}
