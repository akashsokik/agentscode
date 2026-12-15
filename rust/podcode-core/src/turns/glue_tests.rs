//! Replays testdata/turns/glue_cases.json: TypeScript's own manager glue on a bare AgentManager, with
//! every collaborator a recording fake. Each step's calls (in order, with their arguments), what it
//! answered or threw, the agent after it, the glue's own state and what waits for setImmediate must
//! match byte for byte.

use serde_json::{json, Map, Value};

use super::glue::{Agents, Glue, GlueHost};
use super::TurnError;
use crate::js;

const A: &str = "a1";

struct World {
    agent: Map<String, Value>,
}

impl Agents for World {
    fn get_mut(&mut self, id: &str) -> Option<&mut Map<String, Value>> {
        (id == A).then_some(&mut self.agent)
    }
}

/// The oracle's fakes: what each collaborator answers, and every call it gets.
struct Fake {
    now: i64,
    uuids: u64,
    calls: Vec<Value>,
    busy: bool,
    accepting: bool,
    queued_user_tasks: f64,
    mail_pending: f64,
    mail_stopped: bool,
    urgent: Vec<Value>,
    super_id: Option<String>,
    user_work: bool,
    cwd_fails: bool,
    has_runner: bool,
    messages: Vec<Value>,
    claim_suggested: Vec<(String, Value)>,
    side_tokens: Vec<(String, String)>,
    user_wakes_sent: Vec<String>,
    switching: bool,
    shutting_down: bool,
    names: Vec<&'static str>,
}

impl Fake {
    fn note(&mut self, name: &str, args: Vec<Value>) {
        let mut call = vec![json!(name)];
        call.extend(args);
        self.calls.push(Value::Array(call));
    }

    fn set_world(&mut self, patch: &Value) {
        let Some(patch) = patch.as_object() else { return };
        for (k, v) in patch {
            match k.as_str() {
                "busy" => self.busy = v.as_bool().unwrap_or(false),
                "mailPending" => self.mail_pending = v.as_f64().unwrap_or(0.0),
                "mailStopped" => self.mail_stopped = v.as_bool().unwrap_or(false),
                "urgent" => self.urgent = v.as_array().cloned().unwrap_or_default(),
                "messages" => self.messages = v.as_array().cloned().unwrap_or_default(),
                "userWork" => self.user_work = v.as_bool().unwrap_or(false),
                "cwdFails" => self.cwd_fails = v.as_bool().unwrap_or(false),
                "switching" => self.switching = v.as_bool().unwrap_or(false),
                "superId" => self.super_id = v.as_str().map(str::to_string),
                "userWakesSent" => self.user_wakes_sent = v.as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_string).collect(),
                "sideTokens" => self.side_tokens = v.as_array().into_iter().flatten().map(|p| (p[0].as_str().unwrap_or_default().to_string(), p[1].as_str().unwrap_or_default().to_string())).collect(),
                "claimSuggested" => self.claim_suggested = v.as_array().into_iter().flatten().map(|p| (p[0].as_str().unwrap_or_default().to_string(), p[1].clone())).collect(),
                other => panic!("unknown world field {other}"),
            }
        }
    }
}

fn opt(text: Option<&str>) -> Value {
    text.map(Value::from).unwrap_or(Value::Null)
}

impl GlueHost for Fake {
    fn now(&self) -> i64 {
        self.now
    }
    fn claim_now(&self) -> i64 {
        self.now()
    }
    fn uuid(&mut self) -> String {
        self.uuids += 1;
        format!("u{}", self.uuids)
    }
    fn shutting_down(&self) -> bool {
        self.shutting_down
    }
    fn switching(&self, _id: &str) -> bool {
        self.switching
    }
    fn runner(&self, _id: &str) -> Option<u64> {
        self.has_runner.then_some(1)
    }
    fn runner_busy(&self, _id: &str) -> bool {
        self.busy
    }
    fn runner_accepting(&self, _id: &str) -> bool {
        self.accepting
    }
    fn queued_user_tasks(&self, _id: &str) -> f64 {
        self.queued_user_tasks
    }
    fn super_id(&self) -> Option<String> {
        self.super_id.clone()
    }
    fn user_wake_sent(&self, id: &str) -> bool {
        self.user_wakes_sent.iter().any(|w| w == id)
    }
    fn messages(&self) -> Vec<Value> {
        self.messages.clone()
    }
    fn claim_suggested(&self) -> Vec<(String, Value)> {
        self.claim_suggested.clone()
    }
    fn side_tokens(&self) -> Vec<(String, String)> {
        self.side_tokens.clone()
    }
    fn save(&mut self) {
        self.note("store.save", vec![]);
    }
    fn append_entry(&mut self, entry: &Value) {
        self.note("store.appendEntry", vec![entry.clone()]);
    }
    fn broadcast(&mut self, event: Value) {
        self.note("hub.broadcast", vec![event]);
    }
    fn mail_pending(&mut self, id: &str) -> f64 {
        self.note("mailbox.pending", vec![json!(id)]);
        self.mail_pending
    }
    fn mail_drain(&mut self, id: &str) {
        self.note("mailbox.drain", vec![json!(id)]);
    }
    fn mail_finish(&mut self, id: &str, ok: bool, error: Option<&str>) {
        self.note("mailbox.finish", vec![json!(id), json!(ok), opt(error)]);
    }
    fn mail_stop(&mut self, id: &str) {
        self.note("mailbox.stop", vec![json!(id)]);
    }
    fn mail_stopped(&mut self, id: &str) -> bool {
        self.note("mailbox.stopped", vec![json!(id)]);
        self.mail_stopped
    }
    fn mail_user_task(&mut self, id: &str) {
        self.note("mailbox.userTask", vec![json!(id)]);
    }
    fn mail_take_urgent(&mut self, id: &str) -> Vec<Value> {
        self.note("mailbox.takeUrgent", vec![json!(id)]);
        std::mem::take(&mut self.urgent)
    }
    fn mail_news_for(&mut self, message: &Value) -> Option<String> {
        self.note("mailbox.newsFor", vec![message.get("id").cloned().unwrap_or(Value::Null)]);
        None
    }
    fn channels_turn_started(&mut self, id: &str, task: Option<&Value>) {
        self.note("channels.turnStarted", vec![json!(id), task.cloned().unwrap_or(Value::Null)]);
    }
    fn channels_turn_ended(&mut self, id: &str, task: Option<&Value>, result: &Value, meta: &Value) {
        self.note("channels.turnEnded", vec![json!(id), task.cloned().unwrap_or(Value::Null), result.clone(), meta.clone()]);
    }
    fn channels_needs_user(&mut self, id: &str, title: &Value) {
        self.note("channels.needsUser", vec![json!(id), title.clone()]);
    }
    fn channels_session_closed(&mut self, id: &str, error: Option<&str>) {
        self.note("channels.sessionClosed", vec![json!(id), opt(error)]);
    }
    fn claims_touch_in(&mut self, id: &str, text: &str, progress: Option<bool>) {
        self.note("claims.touchIn", vec![json!(id), json!(text), progress.map(Value::from).unwrap_or(Value::Null)]);
    }
    fn claims_touch_by_branch(&mut self, id: &str, paths: &Value) {
        self.note("claims.touchByBranch", vec![json!(id), paths.clone()]);
    }
    fn claims_renew(&mut self, id: &str, force: Option<bool>) {
        self.note("claims.renew", vec![json!(id), force.map(Value::from).unwrap_or(Value::Null)]);
    }
    fn claims_free(&mut self, id: &str, why: &str) {
        self.note("claims.free", vec![json!(id), json!(why)]);
    }
    fn claims_prompt_to_claim(&mut self, id: &str) {
        self.note("claims.promptToClaim", vec![json!(id)]);
    }
    fn claim_turns_delete(&mut self, id: &str) {
        self.note("claimTurns.delete", vec![json!(id)]);
    }
    fn claim_suggested_delete(&mut self, issue: &str) {
        self.note("claimSuggested.delete", vec![json!(issue)]);
        self.claim_suggested.retain(|(k, _)| k != issue);
    }
    fn claim_touches_delete(&mut self, id: &str) {
        self.note("claimTouches.delete", vec![json!(id)]);
    }
    fn lapse_warn_turns_delete(&mut self, id: &str) {
        self.note("lapseWarnTurns.delete", vec![json!(id)]);
    }
    fn claim_prompted_for_delete(&mut self, id: &str) {
        self.note("claimPromptedFor.delete", vec![json!(id)]);
    }
    fn turn_activity_set(&mut self, id: &str, at: i64) {
        self.note("turnActivityAt.set", vec![json!(id), json!(at)]);
    }
    fn user_wakes_sent_delete(&mut self, id: &str) {
        self.note("userWakesSent.delete", vec![json!(id)]);
        self.user_wakes_sent.retain(|w| w != id);
    }
    fn leads_stopped(&mut self, id: &str) {
        self.note("leads.stopped", vec![json!(id)]);
    }
    fn leads_hand_over(&mut self, id: &str) {
        self.note("leads.handOver", vec![json!(id)]);
    }
    fn whereabouts_note(&mut self, id: &str, paths: &Value) {
        self.note("whereabouts.note", vec![json!(id), paths.clone()]);
    }
    fn whereabouts_seed(&mut self, id: &str) {
        self.note("whereabouts.seed", vec![json!(id)]);
    }
    fn whereabouts_cwd_of(&mut self, id: &str) -> Result<String, String> {
        self.note("whereabouts.cwdOf", vec![json!(id)]);
        if self.cwd_fails { Err("no folder".into()) } else { Ok("/work/a1".into()) }
    }
    fn whereabouts_move_to(&mut self, id: &str, place: &Value, refresh: bool) {
        self.note("whereabouts.moveTo", vec![json!(id), place.clone(), json!(refresh)]);
    }
    fn runner_send(&mut self, _id: &str, text: &str, task: &Value) {
        self.note("runner.send", vec![json!(text), task.clone()]);
    }
    fn runner_interrupt(&mut self, _id: &str) {
        self.note("runner.interrupt", vec![]);
    }
    fn runner_dispose(&mut self, _id: &str) {
        self.note("runner.dispose", vec![]);
    }
    fn runner_retire_if_idle(&mut self, _id: &str) {
        self.note("runner.retireIfIdle", vec![]);
    }
    fn runners_delete(&mut self, id: &str) {
        self.note("runners.delete", vec![json!(id)]);
        self.has_runner = false;
    }
    fn tokens_delete(&mut self, id: &str) {
        self.note("tokens.delete", vec![json!(id)]);
    }
    fn side_tokens_delete(&mut self, token: &str) {
        self.note("sideTokens.delete", vec![json!(token)]);
        self.side_tokens.retain(|(t, _)| t != token);
    }
    fn paired_turn(&mut self, id: &str, paired: bool) {
        self.note(if paired { "pairedTurn.add" } else { "pairedTurn.delete" }, vec![json!(id)]);
    }
    fn switching_add(&mut self, id: &str) {
        self.note("engineSwitching.add", vec![json!(id)]);
        self.switching = true;
    }
    fn finish_switch(&mut self, id: &str) {
        self.note("switch.finish", vec![json!(id)]);
        self.note("engineSwitching.delete", vec![json!(id)]);
        self.switching = false;
    }
    fn after_switch(&mut self, id: &str) {
        self.note("switch.after", vec![json!(id)]);
    }
    fn tracker_begin_turn(&mut self, _id: &str) {
        self.note("tracker.beginTurn", vec![]);
    }
    fn tracker_end_turn(&mut self, _id: &str) {
        self.note("tracker.endTurn", vec![]);
    }
    fn tracker_process_started(&mut self, _id: &str, pid: &Value, long_lived: &Value) {
        self.note("tracker.processStarted", vec![pid.clone(), long_lived.clone()]);
    }
    fn produced_invalidate(&mut self, id: &str) {
        self.note("produced.invalidate", vec![json!(id)]);
    }
    fn queues_started(&mut self, id: &str, entry: &str) {
        self.note("queues.started", vec![json!(id), json!(entry)]);
    }
    fn queues_ended(&mut self, id: &str) {
        self.note("queues.ended", vec![json!(id)]);
    }
    fn dreamer_turn_ended(&mut self, id: &str) {
        self.note("dreamer.turnEnded", vec![json!(id)]);
    }
    fn dream(&mut self, id: &str, reason: &str) {
        self.note("dreamer.maybe", vec![json!(id), json!(reason)]);
    }
    fn add_autonomous_cost(&mut self, usd: f64) {
        self.note("superStore.addAutonomousCost", vec![js::js_num(usd)]);
    }
    fn user_work(&mut self, message_id: Option<&str>) -> bool {
        self.note("userWork", vec![opt(message_id)]);
        self.user_work
    }
    fn note_for_super(&mut self, id: &str, task: Option<&Value>, result: &Value) {
        self.note("super.note", vec![json!(id), task.cloned().unwrap_or(Value::Null), result.clone()]);
    }
    fn runner_for(&mut self, _id: &str) {
        self.note("runnerFor", vec![]);
    }
    fn antigravity_text(&mut self, _text: &str, _now: i64) {}
    fn settled(&mut self, handle: u64, outcome: Result<Value, TurnError>) {
        let name = self.names[handle as usize];
        match outcome {
            Ok(value) => self.note("settled", vec![json!(handle), json!(name), value]),
            Err(e) => self.note("failed", vec![json!(handle), json!(name), json!(e.status), json!(e.message)]),
        }
    }
}

fn glue_state(glue: &Glue, fake: &Fake) -> Value {
    let mut out = Map::new();
    js::set(&mut out, "approvals", json!(glue.approval_ids()));
    js::set(&mut out, "idle", glue.idle_deadline(A).map(Value::from).unwrap_or(Value::Null));
    js::set(&mut out, "podcode", opt(glue.podcode_turn(A)));
    js::set(&mut out, "processCost", glue.process_cost(A).map(js::js_num).unwrap_or(Value::Null));
    js::set(&mut out, "midTurnHints", glue.mid_turn_hints(A).map(|h| json!(h)).unwrap_or(Value::Null));
    js::set(&mut out, "toolsInFlight", glue.tools_in_flight(A).map(|t| Value::Array(t.iter().map(|(k, v)| json!([k, v])).collect())).unwrap_or(Value::Null));
    js::set(&mut out, "switching", json!(fake.switching));
    Value::Object(out)
}

fn run_case(case: &Value) {
    let name = case["name"].as_str().unwrap_or_default();
    let mut world = World { agent: case["start"].as_object().cloned().expect("a starting agent") };
    let mut fake = Fake {
        now: 1_796_600_000_000,
        uuids: 0,
        calls: vec![],
        busy: false,
        accepting: true,
        queued_user_tasks: 0.0,
        mail_pending: 0.0,
        mail_stopped: false,
        urgent: vec![],
        super_id: None,
        user_work: false,
        cwd_fails: false,
        has_runner: true,
        messages: vec![],
        claim_suggested: vec![],
        side_tokens: vec![],
        user_wakes_sent: vec![],
        switching: false,
        shutting_down: false,
        names: vec![],
    };
    fake.set_world(&case["world"]);
    let mut glue = Glue::new(300_000);
    let mut approval_hooks: Vec<Option<String>> = vec![];
    for (i, step) in case["steps"].as_array().into_iter().flatten().enumerate() {
        let op = step["op"].as_str().unwrap_or_default();
        let a = step["args"].as_array().cloned().unwrap_or_default();
        let arg = |k: usize| a.get(k).cloned().unwrap_or(Value::Null);
        fake.now += 1000;
        fake.calls.clear();
        let mut value = Value::Null;
        let mut threw = Value::Null;
        match op {
            "hook" => match arg(0).as_str().unwrap_or_default() {
                "session" => glue.session(&mut fake, &mut world, A, &arg(1)),
                "entry" => glue.entry(&mut fake, &mut world, A, &arg(1)),
                "activity" => glue.activity(&mut fake, &mut world, A, arg(1).as_str().unwrap_or_default()),
                "touched" => glue.touched(&mut fake, A, &arg(1)),
                "processStarted" => glue.process_started(&mut fake, A, &arg(1), &arg(2)),
                "turnStart" => glue.turn_start(&mut fake, &mut world, A, Some(&arg(1))),
                "turnEnd" => glue.turn_end(&mut fake, &mut world, A, &arg(1)),
                "context" => glue.context(&mut fake, &mut world, A, &arg(1)),
                "ready" => glue.ready(A),
                "closed" => glue.closed(&mut fake, &mut world, A, arg(1).as_str()),
                "approval" => {
                    let handle = fake.names.len() as u64;
                    fake.names.push("approval");
                    let before = glue.approval_ids();
                    glue.approval(&mut fake, &mut world, A, &arg(1), false, handle);
                    approval_hooks.push(glue.approval_ids().into_iter().find(|id| !before.contains(id)));
                }
                other => panic!("{name}: unknown hook {other}"),
            },
            "abort" => {
                if let Some(Some(id)) = approval_hooks.get(arg(0).as_u64().unwrap_or(0) as usize).cloned() {
                    glue.abort_approval(&mut fake, &mut world, &id);
                }
            }
            "resolve" => {
                let id = match arg(0).as_u64() {
                    Some(k) => glue.approval_ids().get(k as usize).cloned().unwrap_or_default(),
                    None => "nope".into(),
                };
                if let Err(e) = glue.resolve_approval(&mut fake, &mut world, &id, &arg(1)) {
                    threw = json!({ "status": e.status, "message": e.message });
                }
            }
            "stop" => {
                let handle = fake.names.len() as u64;
                fake.names.push("stop");
                glue.stop(&mut fake, &mut world, A, handle);
            }
            "newSession" => {
                let handle = fake.names.len() as u64;
                fake.names.push("newSession");
                glue.new_session(&mut fake, &mut world, A, handle);
            }
            "settle" => match arg(0).as_str().unwrap_or_default() {
                "interrupt" => glue.stop_settled(&mut fake, &mut world, A),
                "dispose" => glue.new_session_settled(&mut fake, &mut world, A),
                "retireIfIdle" => glue.idle_retired(&mut fake, A, arg(1).as_bool().unwrap_or(false)),
                other => panic!("{name}: unknown settle {other}"),
            },
            "midTurnMail" => value = glue.mid_turn_mail(&mut fake, &mut world, A).map(Value::from).unwrap_or(Value::Null),
            "tick" => glue.tick(&mut fake, &mut world),
            "advance" => {
                let to = fake.now + arg(0).as_i64().unwrap_or(0);
                while let Some(due) = glue.idle_deadline(A).filter(|d| *d <= to) {
                    fake.now = due;
                    glue.fire_idle(&mut fake, &mut world, A);
                }
                fake.now = to;
            }
            "world" => fake.set_world(&arg(0)),
            "agent" => {
                for (k, v) in arg(0).as_object().into_iter().flatten() {
                    js::set(&mut world.agent, k, v.clone());
                }
            }
            "unset" => {
                js::remove(&mut world.agent, arg(0).as_str().unwrap_or_default());
            }
            "shutdown" => fake.shutting_down = true,
            "runAfterSwitch" => {
                fake.switching = false;
                glue.run_after_switch(&mut fake, &mut world, A);
            }
            "dropRunner" => fake.has_runner = false,
            other => panic!("{name}: unknown op {other}"),
        }
        let mut got = Map::new();
        js::set(&mut got, "op", json!(op));
        js::set(&mut got, "args", Value::Array(a.clone()));
        js::set(&mut got, "now", json!(fake.now));
        js::set(&mut got, "value", value);
        js::set(&mut got, "threw", threw);
        js::set(&mut got, "calls", Value::Array(std::mem::take(&mut fake.calls)));
        js::set(&mut got, "deferred", json!(glue.deferred()));
        js::set(&mut got, "agent", Value::Object(world.agent.clone()));
        js::set(&mut got, "glue", glue_state(&glue, &fake));
        let (got, want) = (js::stringify(&Value::Object(got)), js::stringify(step));
        if got != want {
            let at = got.bytes().zip(want.bytes()).position(|(x, y)| x != y).unwrap_or(got.len().min(want.len()));
            let lo = at.saturating_sub(300);
            panic!("{name}: step {i} ({op}) differs at byte {at}\n got: …{}\nwant: …{}", &got[lo..(at + 200).min(got.len())], &want[lo..(at + 200).min(want.len())]);
        }
    }
}

#[test]
fn replays_typescripts_turn_glue() {
    let cases: Value = serde_json::from_str(include_str!("../../testdata/turns/glue_cases.json")).expect("glue_cases.json");
    let cases = cases.as_array().expect("cases");
    assert_eq!(cases.len(), 18);
    for case in cases {
        run_case(case);
    }
}

#[test]
fn helpers_as_typescript_has_them() {
    use super::glue::{clip, merge_context_usage, same_context_usage, strip_decision_hint, summarize};
    assert_eq!(clip("  a   b  ", 10), "a b");
    assert_eq!(clip("abcdef", 4), "abc...");
    assert_eq!(clip("ab😀cd", 4), "ab...", "never half a surrogate pair");
    assert_eq!(summarize("First.\n\n```\ncode\n```\n\n## The *end* here."), "The end here.");
    assert_eq!(summarize(""), "");
    assert_eq!(strip_decision_hint("Body.\n\nDecisions in force that may apply (check with ref_get): ACH-D1 One; ALL-D2 Two."), ("Body.".to_string(), vec!["ACH-D1 One".to_string(), "ALL-D2 Two".to_string()]));
    assert_eq!(strip_decision_hint("No hint."), ("No hint.".to_string(), vec![]));
    assert_eq!(merge_context_usage(Some(&json!({ "used": 1, "window": 9 })), &json!({ "used": 5 })), json!({ "used": 5, "window": 9 }));
    assert_eq!(merge_context_usage(None, &json!({})), json!({ "used": 0 }));
    assert!(same_context_usage(Some(&json!({ "used": 5 })), Some(&json!({ "used": 5 }))));
    assert!(!same_context_usage(Some(&json!({ "used": 5 })), Some(&json!({ "used": 5, "window": 9 }))));
}

/// ACH-543: contextUsage.test.ts manager hook sequence and new-session clearing.
#[test]
fn r14_e3d_context_readings_and_new_session() {
    let mut world = World {
        agent: json!({"id":A,"name":"Ada","engine":"claude","status":"idle","sessionId":"s"})
            .as_object()
            .unwrap()
            .clone(),
    };
    let mut fake = Fake {
        now: 1_796_600_000_000,
        uuids: 0,
        calls: vec![],
        busy: false,
        accepting: true,
        queued_user_tasks: 0.0,
        mail_pending: 0.0,
        mail_stopped: false,
        urgent: vec![],
        super_id: None,
        user_work: false,
        cwd_fails: false,
        has_runner: true,
        messages: vec![],
        claim_suggested: vec![],
        side_tokens: vec![],
        user_wakes_sent: vec![],
        switching: false,
        shutting_down: false,
        names: vec![],
    };

    let mut glue = Glue::new(300_000);
    glue.context(&mut fake, &mut world, A, &json!({"used":40000}));
    glue.context(&mut fake, &mut world, A, &json!({"window":200000}));
    let broadcasts = |fake: &Fake| {
        fake.calls
            .iter()
            .filter(|c| c[0] == "hub.broadcast" && c[1]["type"] == "agent")
            .count()
    };
    let before = broadcasts(&fake);
    assert!(before > 0, "the initial readings really were broadcast");
    glue.context(&mut fake, &mut world, A, &json!({"used":40000}));
    assert_eq!(
        broadcasts(&fake),
        before,
        "unchanged reading is not broadcast"
    );
    assert_eq!(
        world.agent["context"],
        json!({"used":40000,"window":200000})
    );
    fake.names.push("newSession");
    world.agent.insert("context".into(), json!({"used":40000}));
    glue.new_session(&mut fake, &mut world, A, 0);
    glue.new_session_settled(&mut fake, &mut world, A);
    assert!(!world.agent.contains_key("context"));
}
