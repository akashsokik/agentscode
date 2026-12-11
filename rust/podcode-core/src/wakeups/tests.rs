//! The Rust wake-ups core against the TypeScript functions' golden table (tests/wakeupsGolden.test.ts
//! writes it from tests/fixtures/wakeups/cases.ts): the same inputs, the same answers, JSON included.

use super::*;
use serde_json::Value;

fn golden() -> Value {
    let file = concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fixtures/wakeups/wakeups-golden.json");
    serde_json::from_str(&std::fs::read_to_string(file).expect("the wake-ups golden table (tests/wakeupsGolden.test.ts writes it)")).unwrap()
}

fn cases<'a>(table: &'a Value, name: &str) -> &'a Vec<Value> {
    table[name].as_array().unwrap_or_else(|| panic!("the golden has no {name} cases"))
}

fn list(value: &Value) -> Vec<Value> {
    value.as_array().cloned().unwrap_or_default()
}

fn json(values: &[Value]) -> String {
    serde_json::to_string(&Value::Array(values.to_vec())).unwrap()
}

#[test]
fn checkback_delay_reads_in_as_typescript_does() {
    let table = golden();
    for case in cases(&table, "checkbackDelay") {
        let got = checkback_delay(&case["in"]);
        match case.get("ok") {
            Some(ms) => assert_eq!(got, Ok(ms.as_i64().unwrap()), "in = {}", case["in"]),
            None => assert_eq!(got, Err(case["error"].as_str().unwrap()), "in = {}", case["in"]),
        }
    }
    assert!(cases(&table, "checkbackDelay").len() > 40);
}

#[test]
fn due_wakes_matches() {
    let table = golden();
    for case in cases(&table, "dueWakes") {
        let (checkbacks, watches) = due_wakes(&list(&case["checkbacks"]), &list(&case["watches"]), case["now"].as_f64().unwrap());
        assert_eq!(json(&checkbacks), case["out"]["checkbacks"].as_str().unwrap(), "{}", case["name"]);
        assert_eq!(json(&watches), case["out"]["watches"].as_str().unwrap(), "{}", case["name"]);
    }
}

#[test]
fn with_hit_keeps_key_order_and_the_latest_ten() {
    let table = golden();
    for case in cases(&table, "withHit") {
        let out = with_hit(&case["watch"], case["line"].as_str().unwrap());
        assert_eq!(serde_json::to_string(&out).unwrap(), case["out"].as_str().unwrap());
    }
}

#[test]
fn watch_hits_match_with_utf16_clipping() {
    let table = golden();
    for case in cases(&table, "watchHits") {
        let issues = list(&case["issues"]);
        let issue = issues.iter().find(|i| i["id"] == case["issueId"]).unwrap();
        let got: Vec<Value> = watch_hits(&issues, issue, &case["event"], case["who"].as_str().unwrap())
            .into_iter()
            .map(|h| serde_json::json!({ "watchedId": h.watched_id, "on": h.on, "line": h.line }))
            .collect();
        assert_eq!(Value::Array(got), case["out"], "{}", case["name"]);
    }
}

#[test]
fn wake_prompt_matches() {
    let table = golden();
    for case in cases(&table, "wakePrompt") {
        let keys = case["keys"].as_object().unwrap();
        let times = case["times"].as_object().unwrap();
        let out = wake_prompt(
            &list(&case["checkbacks"]),
            &list(&case["watches"]),
            |id| keys.get(id).and_then(Value::as_str).unwrap_or("a removed issue").to_string(),
            |at| times.get(&js_number(at)).and_then(Value::as_str).map(str::to_string).unwrap_or_else(|| format!("t{}", js_number(at))),
        );
        assert_eq!(out, case["out"].as_str().unwrap(), "{}", case["name"]);
    }
}

#[test]
fn consume_matches_and_deletes_empty_lists() {
    let table = golden();
    for case in cases(&table, "consume") {
        let open = case["open"].as_object().unwrap();
        let (checkbacks, watches) = consume(
            &list(&case["checkbacks"]),
            &list(&case["watches"]),
            &list(&case["dueCheckbacks"]),
            &list(&case["dueWatches"]),
            case["now"].as_f64().unwrap(),
            |id| open.get(id).and_then(Value::as_bool),
        );
        let shown = |v: Option<Vec<Value>>| v.map(|v| Value::String(json(&v))).unwrap_or(Value::Null);
        assert_eq!(shown(checkbacks), case["out"]["checkbacks"], "{}", case["name"]);
        assert_eq!(shown(watches), case["out"]["watches"], "{}", case["name"]);
    }
}

#[test]
fn quiet_hours_match_including_the_off_switch() {
    let table = golden();
    for case in cases(&table, "quietHours") {
        let text = |v: &Value| v.as_str().unwrap_or("").to_string();
        let minute = case["hour"].as_u64().unwrap() as u32 * 60 + case["minute"].as_u64().unwrap() as u32;
        assert_eq!(in_quiet_hours(&text(&case["from"]), &text(&case["to"]), minute), case["out"].as_bool().unwrap(), "{case}");
    }
}

#[test]
fn clip_counts_utf16_units_and_never_splits_a_character() {
    assert_eq!(clip("  a \n\t b  ", 10), "a b");
    assert_eq!(clip("abcdef", 6), "abcdef");
    assert_eq!(clip("abcdefg", 6), "abcde…");
    // An emoji is two units: wholly inside the cut it stays, across it it goes whole.
    assert_eq!(clip("abc\u{1F600}defgh", 7), "abc\u{1F600}d…");
    assert_eq!(clip("abcd\u{1F600}efgh", 6), "abcd…");
    assert_eq!(js_len("a\u{1F600}"), 3);
}

/// The golden's host as data: issues by id, agents held ('all', or 'podcode': held unless the user's),
/// turns already in flight of a cap, and the prompt's times.
struct TableHost<'a>(&'a Value);

impl WakeHost for TableHost<'_> {
    fn issue(&self, id: &str) -> Option<IssueInfo> {
        let issue = self.0["issues"].get(id)?;
        Some(IssueInfo { key: issue["key"].as_str().unwrap().to_string(), open: issue["open"].as_bool().unwrap() })
    }
    fn may_start(&self, agent_id: &str, for_user: bool, started: usize) -> bool {
        let held = self.0["held"].get(agent_id).and_then(Value::as_str);
        held != Some("all") && !(held == Some("podcode") && !for_user) && (self.0["inFlight"].as_u64().unwrap() as usize) + started < self.0["cap"].as_u64().unwrap() as usize
    }
    fn time_of(&self, at: f64) -> String {
        self.0["times"].get(js_number(at)).and_then(Value::as_str).map(str::to_string).unwrap_or_else(|| format!("t{}", js_number(at)))
    }
}

#[test]
fn plan_wakes_matches_turns_notes_and_lists() {
    let table = golden();
    for case in cases(&table, "planWakes") {
        let plan = plan_wakes(&list(&case["agents"]), case["now"].as_f64().unwrap(), case["max"].as_u64().unwrap() as usize, &TableHost(case));
        let turns: Vec<Value> = plan.turns.iter().map(|t| serde_json::json!({ "agentId": t.agent_id, "prompt": t.prompt, "entry": t.entry, "forUser": t.for_user })).collect();
        assert_eq!(Value::Array(turns), case["out"]["turns"], "{}: turns", case["name"]);
        let notes: Vec<Value> = plan
            .notes
            .iter()
            .map(|n| {
                let mut note = serde_json::json!({ "agentId": n.agent_id, "key": n.key, "text": n.text });
                if let Some(untrusted) = &n.untrusted {
                    note["untrusted"] = Value::String(untrusted.clone());
                }
                note
            })
            .collect();
        assert_eq!(Value::Array(notes), case["out"]["notes"], "{}: notes", case["name"]);
        let lists: Vec<Value> = plan
            .lists
            .iter()
            .map(|l| {
                let mut out = serde_json::Map::new();
                out.insert("agentId".into(), Value::String(l.agent_id.clone()));
                if let Some(c) = &l.checkbacks {
                    out.insert("checkbacks".into(), Value::Array(c.clone()));
                }
                if let Some(w) = &l.watches {
                    out.insert("watches".into(), Value::Array(w.clone()));
                }
                Value::String(serde_json::to_string(&Value::Object(out)).unwrap())
            })
            .collect();
        assert_eq!(Value::Array(lists), case["out"]["lists"], "{}: lists", case["name"]);
        assert_eq!(Value::Bool(plan.changed), case["out"]["changed"], "{}: changed", case["name"]);
    }
}

/// js_number with the times the golden uses as keys.
fn js_number(n: f64) -> String {
    super::js_number(n).to_string()
}

#[test]
fn the_gate_holds_as_typescript_does_and_asks_for_the_same_counts() {
    use super::gate::*;
    use std::cell::RefCell;
    let table = golden();
    for case in cases(&table, "gate") {
        let s = GateSettings::from_json(&case["settings"]);
        let minute = case["hour"].as_u64().unwrap() as u32 * 60 + case["minute"].as_u64().unwrap() as u32;
        let asked = RefCell::new(Vec::<&str>::new());
        let wakes = || { asked.borrow_mut().push("wakes"); case["wakes"].as_f64().unwrap() };
        let spent = || { asked.borrow_mut().push("spent"); case["spent"].as_f64().unwrap() };
        let idle = || { asked.borrow_mut().push("idle"); case["idle"].as_bool().unwrap() };
        let check = |name: &str, out: Option<&str>, asked: &RefCell<Vec<&str>>| {
            let expected = &case[name];
            assert_eq!(out.map(Value::from).unwrap_or(Value::Null), expected["out"], "{} {name}", case["name"]);
            assert_eq!(serde_json::json!(*asked.borrow()), expected["asked"], "{} {name}: the counts asked for", case["name"]);
            asked.borrow_mut().clear();
        };
        check("wakeHeld", wake_held(&s, minute, wakes), &asked);
        check("dailyHeld", daily_held(&s, spent), &asked);
        check("watcherHeld", watcher_held(&s, minute, wakes, spent), &asked);
        check("updateBlocked", update_blocked(case["hasSuper"].as_bool().unwrap(), &s, minute, wakes, spent, idle), &asked);
    }
}

#[test]
fn podcode_held_matches_with_user_work_skipping_the_soft_limits() {
    use super::gate::*;
    use std::cell::RefCell;
    let table = golden();
    for case in cases(&table, "podcodeHeld") {
        let a = &case["agent"];
        let facts = TurnFacts { stopped_by_user: a["stoppedByUser"].as_bool().unwrap(), status: a["status"].as_str().unwrap().into(), on_paired_mail: a["onPairedMail"].as_bool().unwrap() };
        let asked = RefCell::new(Vec::<&str>::new());
        let minute = case["hour"].as_u64().unwrap() as u32 * 60 + case["minute"].as_u64().unwrap() as u32;
        let out = podcode_held(
            &facts,
            || { asked.borrow_mut().push("queued"); a["queued"].as_bool().unwrap() },
            case["userWork"].as_bool().unwrap(),
            &GateSettings::from_json(&case["settings"]),
            minute,
            || { asked.borrow_mut().push("daily"); case["daily"].as_bool().unwrap() },
        );
        assert_eq!(out.map(Value::from).unwrap_or(Value::Null), case["out"], "{}", case["name"]);
        assert_eq!(serde_json::json!(*asked.borrow()), case["asked"], "{}: asked", case["name"]);
    }
}

/// The golden's scripted tick host: each call logged as the TypeScript one logs it.
struct LogHost<'a> {
    case: &'a Value,
    log: Vec<String>,
}

impl super::tick::TickHost for LogHost<'_> {
    fn refresh_issue_links(&mut self) { self.log.push("refreshIssueLinks".into()); }
    fn expire_claims(&mut self) { self.log.push("expireClaims".into()); }
    fn warn_lapsing(&mut self) { self.log.push("warnLapsing".into()); }
    fn deliver_wakes(&mut self, max: usize) -> usize {
        self.log.push(format!("deliverWakes({max})"));
        self.case["woke"].as_u64().unwrap() as usize
    }
    fn prompt_idle_to_claim(&mut self, max: usize) { self.log.push(format!("promptIdleToClaim({max})")); }
    fn super_id(&mut self) -> Option<String> {
        self.log.push("superId".into());
        self.case["superId"].as_str().map(str::to_string)
    }
    fn morning(&mut self) { self.log.push("morning".into()); }
    fn due_routines(&mut self) -> Vec<super::tick::DueRoutine> {
        self.log.push("dueRoutines".into());
        list(&self.case["routines"]).iter().map(|r| super::tick::DueRoutine {
            id: r["id"].as_str().unwrap().into(), name: r["name"].as_str().unwrap().into(), instruction: r["instruction"].as_str().unwrap().into(),
            project: r["project"].as_str().map(str::to_string), due_at: r["dueAt"].as_f64().unwrap(),
        }).collect()
    }
    fn agents(&mut self) -> Vec<super::tick::TickAgent> {
        self.log.push("agents".into());
        list(&self.case["agents"]).iter().map(|a| super::tick::TickAgent {
            id: a["id"].as_str().unwrap().into(), name: a["name"].as_str().unwrap().into(), role: a["role"].as_str().unwrap().into(),
            status: a["status"].as_str().unwrap().into(), turn_started_at: a["turnStartedAt"].as_f64(), activity: a["activity"].as_str().unwrap().into(),
        }).collect()
    }
    fn approvals(&mut self) -> Vec<super::tick::TickApproval> {
        self.log.push("approvals".into());
        list(&self.case["approvals"]).iter().map(|a| super::tick::TickApproval {
            id: a["id"].as_str().unwrap().into(), agent_id: a["agentId"].as_str().unwrap().into(), created_at: a["createdAt"].as_f64().unwrap(), title: a["title"].as_str().unwrap().into(),
        }).collect()
    }
    fn note(&mut self, note: super::tick::SuperNote) {
        let mut event = serde_json::json!({ "agentId": note.agent_id, "key": note.key, "text": note.text });
        if let Some(untrusted) = note.untrusted {
            event["untrusted"] = Value::String(untrusted);
        }
        self.log.push(format!("note {}", serde_json::to_string(&event).unwrap()));
    }
    fn flush(&mut self) -> bool {
        self.log.push("flush".into());
        self.case["flush"].as_bool().unwrap()
    }
    fn drain_mail(&mut self, super_id: &str) { self.log.push(format!("drainMail({super_id})")); }
    fn publish_super(&mut self) { self.log.push("publishSuper".into()); }
    fn now(&mut self) -> f64 {
        self.log.push("now".into());
        self.case["now"].as_f64().unwrap()
    }
}

#[test]
fn the_tick_makes_the_same_calls_in_the_same_order() {
    let table = golden();
    for case in cases(&table, "runTick") {
        let mut host = LogHost { case, log: Vec::new() };
        let mut stuck = std::collections::HashSet::new();
        for i in 0..case["ticks"].as_u64().unwrap() {
            host.log.push(format!("-- tick {}", i + 1));
            super::tick::run_tick(&mut host, &mut stuck);
        }
        assert_eq!(serde_json::json!(host.log), case["log"], "{}", case["name"]);
    }
}

#[test]
fn apply_watch_hits_matches() {
    let table = golden();
    for case in cases(&table, "applyWatchHits") {
        let hits: Vec<Hit> = list(&case["hits"]).iter().map(|h| Hit { watched_id: h["watchedId"].as_str().unwrap().into(), on: match h["on"].as_str().unwrap() { "status" => "status", "labels" => "labels", "reply" => "reply", _ => "blocker" }, line: h["line"].as_str().unwrap().into() }).collect();
        let own: Vec<&str> = case["own"].as_array().unwrap().iter().filter_map(Value::as_str).collect();
        let (changed, hit) = apply_watch_hits(&list(&case["agents"]), &hits, |id| own.contains(&id));
        let changed: Vec<Value> = changed.iter().map(|(id, w)| Value::String(serde_json::to_string(&serde_json::json!({ "agentId": id, "watches": w })).unwrap())).collect();
        assert_eq!(Value::Array(changed), case["out"]["changed"], "{}", case["name"]);
        assert_eq!(Value::Bool(hit), case["out"]["hit"], "{}", case["name"]);
    }
}

// ACH-527: exact watch-line boundary cases from tests/wakeupsClip.test.ts.
#[test]
fn watch_lines_keep_all_original_surrogate_boundary_cases() {
    let line = |title: String, text: String| {
        let issue = serde_json::json!({ "id": "i1", "key": "ACH-1", "title": title, "status": "todo", "relations": [] });
        let event = serde_json::json!({ "at": 1, "by": { "kind": "user" }, "kind": "comment", "text": text });
        watch_hits(&[], &issue, &event, "Ada")[0].line.clone()
    };
    let emoji = "\u{1f600}";
    let title = line(format!("{}{emoji}tail", "a".repeat(58)), "hi".into());
    // A Rust String is valid UTF-8, so it cannot contain a lone surrogate.
    assert!(
        title.contains(&format!("\"{}…\"", "a".repeat(58))),
        "{title}"
    );
    let split = line("t".into(), format!("{}{emoji}more", "b".repeat(298)));
    assert!(
        split.ends_with(&format!("\"{}…\"", "b".repeat(298))),
        "{split}"
    );
    let kept = line(
        "t".into(),
        format!("{}{emoji}rest of the text", "c".repeat(297)),
    );
    assert!(
        kept.contains(&format!("{}{emoji}…", "c".repeat(297))),
        "{kept}"
    );
    let short = line(format!("Fix {emoji} rendering"), "ok".into());
    assert!(
        short.starts_with(&format!(
            "ACH-1 \"Fix {emoji} rendering\": Ada wrote: \"ok\""
        )),
        "{short}"
    );
}
