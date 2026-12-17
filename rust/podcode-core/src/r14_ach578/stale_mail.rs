//! ACH-578: tests/staleMail.test.ts "the line goes into the delivered prompt, mid-turn mail and a channel
//! prompt, only when an issue moved", on the native Mailbox and compact_mid_turn_mail. Delivery records
//! the real Mailbox callbacks, with the test's own issueNews hook; no engine or service runs. That the
//! core gives the hooks its issues' real news (manager.ts lines 588 and 4290) is the contract test's
//! tests/staleMail.test.ts "mail about an issue that moved after it was written says so".
use crate::state::{
    mailbox::{Ctx, Delivery, Mailbox},
    store::Store,
    texts::{delivery_prompt, mail_issue_keys},
};
use podcode_core::turns::{
    glue::{compact_mid_turn_mail, GlueHost},
    TurnError,
};
use serde_json::{json, Map, Value};
use std::collections::HashSet;

const PASSED: &str = "PodCode: after this message was written, WEB-5 was passed at 1a2b3c4d. Check the issue before acting on what the message says about it.";

/// An issueNews hook: the line for mail about these keys, if any.
type News = fn(&[String]) -> Option<String>;

/// The test's issueNews: a line for mail about WEB-5 only.
fn web5(keys: &[String]) -> Option<String> {
    keys.iter().any(|k| k == "WEB-5").then(|| PASSED.to_string())
}

#[derive(Default)]
struct Host {
    busy: HashSet<String>,
    delivered: Vec<(String, String, Value)>,
    /// What issueNews was asked: the keys and the message's ts.
    seen: Vec<(Vec<String>, Value)>,
    news: Option<News>,
    channel: bool,
}

impl Delivery for Host {
    fn ready(&mut self, id: &str) -> bool {
        self.channel || !self.busy.contains(id)
    }
    fn send(&mut self, id: &str, text: &str, task: Value) -> Result<(), String> {
        if !self.channel { self.busy.insert(id.into()); }
        self.delivered.push((id.into(), text.into(), task));
        Ok(())
    }
    fn changed(&mut self, _: &mut Store, _: &Value) {}
    fn conversation_changed(&mut self, _: &Value) {}
    fn in_channel(&mut self, _: &Store, _: &str, _: &str) -> bool {
        self.channel
    }
    fn channel_prompt(&mut self, _: &Store, message: &Value) -> Option<String> {
        self.channel.then(|| format!("Channel #web, thread post:\n{}", message["text"].as_str().unwrap_or("")))
    }
    fn issue_news(&mut self, message: &Value, keys: &[String]) -> Option<String> {
        self.seen.push((keys.to_vec(), message["ts"].clone()));
        self.news.and_then(|news| news(keys))
    }
}

struct Fixture {
    _dir: tempfile::TempDir,
    store: Store,
    mail: Mailbox,
    host: Host,
}

impl Fixture {
    /// setup(): agents a, b and c of WEB's project, a fixed clock.
    fn new(agents: &[&str], host: Host) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let mut store = Store::open(dir.path()).unwrap();
        store.set_project(json!({"id":"p1","name":"web","path":"/tmp/web","exists":true,"isGit":true,"createdAt":0,"code":"WEB"}));
        for id in agents {
            store.set_agent(json!({"id":id,"name":id.to_uppercase(),"engine":"claude","projectIds":["p1"],"role":"dev","status":"idle","autonomy":"edits"}));
        }
        let mut seq = 0;
        let mail = Mailbox::new(Box::new(|| 1_000_000.0), Box::new(move || { seq += 1; format!("m{seq}") }));
        Fixture { _dir: dir, store, mail, host }
    }
    fn call<T>(&mut self, f: impl FnOnce(&mut Mailbox, &mut Ctx) -> T) -> T {
        f(&mut self.mail, &mut Ctx { store: &mut self.store, host: &mut self.host })
    }
    fn send(&mut self, from: &str, to: &str, text: &str) -> Value {
        let sent = self.call(|m, c| m.send(c, from, to, text, true, Map::new()).unwrap());
        self.call(|m, c| m.run_scheduled(c));
        sent
    }
    /// free(id): the agent's turn ends, its mail drains.
    fn free(&mut self, id: &str) {
        self.host.busy.remove(id);
        self.call(|m, c| {
            m.finish(c, id, true, None);
            m.drain(c, id);
            m.run_scheduled(c);
        });
    }
}

/// manager.ts compactMidTurnMail's host: only the news is asked of it.
struct MidTurn {
    codes: Vec<String>,
    news: Option<News>,
}

#[allow(unused_variables)]
impl GlueHost for MidTurn {
    fn mail_news_for(&mut self, message: &Value) -> Option<String> {
        // The manager's `m => this.mailbox.newsFor(m)`: the keys a message is about, then the hook.
        let keys = mail_issue_keys(message, &self.codes);
        if keys.is_empty() { return None; }
        self.news.and_then(|news| news(&keys))
    }
    fn now(&self) -> i64 { panic!("unexpected fixture operation") }
    fn claim_now(&self) -> i64 { panic!("unexpected fixture operation") }
    fn uuid(&mut self) -> String { panic!("unexpected fixture operation") }
    fn shutting_down(&self) -> bool { panic!("unexpected fixture operation") }
    fn switching(&self, id: &str) -> bool { panic!("unexpected fixture operation") }
    fn runner(&self, id: &str) -> Option<u64> { panic!("unexpected fixture operation") }
    fn runner_busy(&self, id: &str) -> bool { panic!("unexpected fixture operation") }
    fn runner_accepting(&self, id: &str) -> bool { panic!("unexpected fixture operation") }
    fn queued_user_tasks(&self, id: &str) -> f64 { panic!("unexpected fixture operation") }
    fn super_id(&self) -> Option<String> { panic!("unexpected fixture operation") }
    fn user_wake_sent(&self, id: &str) -> bool { panic!("unexpected fixture operation") }
    fn messages(&self) -> Vec<Value> { panic!("unexpected fixture operation") }
    fn claim_suggested(&self) -> Vec<(String, Value)> { panic!("unexpected fixture operation") }
    fn side_tokens(&self) -> Vec<(String, String)> { panic!("unexpected fixture operation") }
    fn save(&mut self) { panic!("unexpected fixture operation") }
    fn append_entry(&mut self, entry: &Value) { panic!("unexpected fixture operation") }
    fn broadcast(&mut self, event: Value) { panic!("unexpected fixture operation") }
    fn mail_pending(&mut self, id: &str) -> f64 { panic!("unexpected fixture operation") }
    fn mail_drain(&mut self, id: &str) { panic!("unexpected fixture operation") }
    fn mail_finish(&mut self, id: &str, ok: bool, error: Option<&str>) { panic!("unexpected fixture operation") }
    fn mail_stop(&mut self, id: &str) { panic!("unexpected fixture operation") }
    fn mail_stopped(&mut self, id: &str) -> bool { panic!("unexpected fixture operation") }
    fn mail_user_task(&mut self, id: &str) { panic!("unexpected fixture operation") }
    fn mail_take_urgent(&mut self, id: &str) -> Vec<Value> { panic!("unexpected fixture operation") }
    fn channels_turn_started(&mut self, id: &str, task: Option<&Value>) { panic!("unexpected fixture operation") }
    fn channels_turn_ended(&mut self, id: &str, task: Option<&Value>, result: &Value, meta: &Value) { panic!("unexpected fixture operation") }
    fn channels_needs_user(&mut self, id: &str, title: &Value) { panic!("unexpected fixture operation") }
    fn channels_session_closed(&mut self, id: &str, error: Option<&str>) { panic!("unexpected fixture operation") }
    fn claims_touch_in(&mut self, id: &str, text: &str, progress: Option<bool>) { panic!("unexpected fixture operation") }
    fn claims_touch_by_branch(&mut self, id: &str, paths: &Value) { panic!("unexpected fixture operation") }
    fn claims_renew(&mut self, id: &str, force: Option<bool>) { panic!("unexpected fixture operation") }
    fn claims_free(&mut self, id: &str, why: &str) { panic!("unexpected fixture operation") }
    fn claims_prompt_to_claim(&mut self, id: &str) { panic!("unexpected fixture operation") }
    fn claim_turns_delete(&mut self, id: &str) { panic!("unexpected fixture operation") }
    fn claim_suggested_delete(&mut self, issue: &str) { panic!("unexpected fixture operation") }
    fn claim_touches_delete(&mut self, id: &str) { panic!("unexpected fixture operation") }
    fn lapse_warn_turns_delete(&mut self, id: &str) { panic!("unexpected fixture operation") }
    fn claim_prompted_for_delete(&mut self, id: &str) { panic!("unexpected fixture operation") }
    fn turn_activity_set(&mut self, id: &str, at: i64) { panic!("unexpected fixture operation") }
    fn user_wakes_sent_delete(&mut self, id: &str) { panic!("unexpected fixture operation") }
    fn leads_stopped(&mut self, id: &str) { panic!("unexpected fixture operation") }
    fn leads_hand_over(&mut self, id: &str) { panic!("unexpected fixture operation") }
    fn whereabouts_note(&mut self, id: &str, paths: &Value) { panic!("unexpected fixture operation") }
    fn whereabouts_seed(&mut self, id: &str) { panic!("unexpected fixture operation") }
    fn whereabouts_cwd_of(&mut self, id: &str) -> Result<String, String> { panic!("unexpected fixture operation") }
    fn whereabouts_move_to(&mut self, id: &str, place: &Value, refresh: bool) { panic!("unexpected fixture operation") }
    fn runner_send(&mut self, id: &str, text: &str, task: &Value) { panic!("unexpected fixture operation") }
    fn runner_interrupt(&mut self, id: &str) { panic!("unexpected fixture operation") }
    fn runner_dispose(&mut self, id: &str) { panic!("unexpected fixture operation") }
    fn runner_retire_if_idle(&mut self, id: &str) { panic!("unexpected fixture operation") }
    fn runners_delete(&mut self, id: &str) { panic!("unexpected fixture operation") }
    fn tokens_delete(&mut self, id: &str) { panic!("unexpected fixture operation") }
    fn side_tokens_delete(&mut self, token: &str) { panic!("unexpected fixture operation") }
    fn paired_turn(&mut self, id: &str, paired: bool) { panic!("unexpected fixture operation") }
    fn switching_add(&mut self, id: &str) { panic!("unexpected fixture operation") }
    fn finish_switch(&mut self, id: &str) { panic!("unexpected fixture operation") }
    fn after_switch(&mut self, id: &str) { panic!("unexpected fixture operation") }
    fn tracker_begin_turn(&mut self, id: &str) { panic!("unexpected fixture operation") }
    fn tracker_end_turn(&mut self, id: &str) { panic!("unexpected fixture operation") }
    fn tracker_process_started(&mut self, id: &str, pid: &Value, long_lived: &Value) { panic!("unexpected fixture operation") }
    fn produced_invalidate(&mut self, id: &str) { panic!("unexpected fixture operation") }
    fn queues_started(&mut self, id: &str, entry: &str) { panic!("unexpected fixture operation") }
    fn queues_ended(&mut self, id: &str) { panic!("unexpected fixture operation") }
    fn dreamer_turn_ended(&mut self, id: &str) { panic!("unexpected fixture operation") }
    fn dream(&mut self, id: &str, reason: &str) { panic!("unexpected fixture operation") }
    fn add_autonomous_cost(&mut self, usd: f64) { panic!("unexpected fixture operation") }
    fn user_work(&mut self, message_id: Option<&str>) -> bool { panic!("unexpected fixture operation") }
    fn note_for_super(&mut self, id: &str, task: Option<&Value>, result: &Value) { panic!("unexpected fixture operation") }
    fn runner_for(&mut self, id: &str) { panic!("unexpected fixture operation") }
    fn antigravity_text(&mut self, text: &str, now: i64) { panic!("unexpected fixture operation") }
    fn settled(&mut self, handle: u64, outcome: Result<Value, TurnError>) { panic!("unexpected fixture operation") }
}

fn id(v: &Value) -> String {
    v["id"].as_str().unwrap().to_string()
}

#[test]
fn the_news_line_goes_into_the_delivered_prompt_mid_turn_mail_and_a_channel_prompt_only_when_an_issue_moved() {
    let mut t = Fixture::new(&["a", "b", "c"], Host { news: Some(web5), ..Host::default() });
    t.host.busy.insert("b".into());
    let stale = t.send("a", "b", "Please review WEB-5 at 1a2b3c4d.");
    t.free("b");
    t.send("c", "b", "Nothing to do with issues.");
    let text = t.host.delivered[0].1.clone();
    assert!(text.contains(&format!("\n{PASSED}\n\nMessage:\nPlease review WEB-5")), "the line, just before the message: {text}");
    assert_eq!(t.host.seen, vec![(vec!["WEB-5".to_string()], stale["ts"].clone())], "asked only for mail about issues");
    t.free("b");
    assert!(!t.host.delivered[1].1.contains("after this message was written"));
    // Mail from several conversations in one turn (ACH-189): each message carries its own line.
    let again = t.send("a", "b", "WEB-5 once more.");
    let plain = t.send("c", "b", "Unrelated again.");
    t.free("b");
    let (batch, task) = (t.host.delivered[2].1.clone(), t.host.delivered[2].2.clone());
    assert_eq!(task["messageId"], again["id"]);
    let (a, p) = (id(&again), id(&plain));
    assert!(batch.contains(&format!("Message ID: {a}. Answer with the reply tool and message_id {a}.\n{PASSED}\nMessage:\nWEB-5 once more.")), "{batch}");
    assert!(batch.contains(&format!("Message ID: {p}. Answer with the reply tool and message_id {p}.\nMessage:\nUnrelated again.")), "no line for mail about no issue: {batch}");
    // Mid-turn mail, as ACH-190's compact block: the line sits between the message's header and its text.
    let codes = crate::state::mailbox::issue_codes(&t.store);
    let hint = "\n\nDecisions in force that may apply (check with ref_get): WEB-D2 Ship small.";
    let mut hinted = stale.clone();
    hinted["text"] = json!(format!("{}{hint}", stale["text"].as_str().unwrap()));
    let s = id(&stale);
    let mid = compact_mid_turn_mail(&mut MidTurn { codes: codes.clone(), news: Some(web5) }, &[hinted], &[], false, &mut Vec::new());
    assert!(mid.contains(&format!("\n- From A, message {s} (answer with the reply tool and message_id {s}):\n{PASSED}\nPlease review WEB-5 at 1a2b3c4d.\n\nDecisions in force")), "{mid}");
    let none = compact_mid_turn_mail(&mut MidTurn { codes, news: None }, std::slice::from_ref(&stale), &[], false, &mut Vec::new());
    assert!(!none.contains("after this message was written"), "no news given, no line");
    assert!(!delivery_prompt(&stale, None).contains("after this message was written"), "no line without news");
    // A channel mention: the line goes above the channel's own prompt.
    let done = |keys: &[String]| Some(format!("PodCode: after this message was written, {} is done. Check the issue before acting on what the message says about it.", keys[0]));
    let mut c = Fixture::new(&["a", "b"], Host { news: Some(done), channel: true, ..Host::default() });
    c.call(|m, cx| m.mention(cx, "a", "b", "WEB-5: can you take a look?", true, "ch1", "post1").unwrap());
    c.call(|m, cx| m.run_scheduled(cx));
    assert_eq!(c.host.delivered[0].1, "PodCode: after this message was written, WEB-5 is done. Check the issue before acting on what the message says about it.\n\nChannel #web, thread post:\nWEB-5: can you take a look?");
}
