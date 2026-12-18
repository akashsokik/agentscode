//! ACH-578: reviewMergeTools.test.ts "ACH-223 M1: a sandbox result waits while its reviewer is busy,
//! switching engine or paused, and goes once PodCode may start its turn", on the native turn loop: the
//! busy and paused holds. The switch hold is a_sandbox_result_mid_switch_goes_once_after_the_switch,
//! beside these in turns_tests.rs.
use super::*;

const LINE: &str = "review_sandbox for ACH-1, feat/ACH-1-x at 0123456789: merged onto main bbbbbbb (tree ccccccc); typecheck exit 0, suite exit 0 (12/12 passed). All checks passed. Logs: /tmp/review-sandbox-x/logs";

/// How many times the result's line went in the reviewer's transcript: once per delivered result.
fn delivered(dir: &std::path::Path) -> usize {
    transcript(dir, "r", "system").iter().filter(|l| l.as_str() == LINE).count()
}

fn paused(store: &mut Store, on: bool) {
    let mut settings = store.settings().clone();
    settings.insert("superPaused".into(), json!(on));
    store.replace_settings(settings);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_sandbox_result_waits_while_its_reviewer_is_in_its_turn_and_goes_once_it_is_free() {
    let (dir, core, mut actor) = sandbox_rig().await;
    let mut store = core.store.lock().await;
    // The reviewer is still in the turn it started review_sandbox from when the result comes.
    actor.command(&mut store, Cmd::Peer { agent: "r".into(), text: "Review ACH-1.".into(), task: json!({"source":"agent"}) });
    assert!(actor.rt.scoped["r"].busy());
    actor.sandbox_result(&mut store, "r", Some((LINE.into(), "PROMPT".into())));
    assert_eq!(delivered(dir.path()), 0, "no turn started over its running one");
    assert_eq!(actor.st.upkeep.sandbox_pending.len(), 1, "it waits with the reviewer");
    actor.settle_claims(&mut store);
    assert_eq!(delivered(dir.path()), 0, "still in its turn: still held");
    // The turn ends; the next settleClaims sends it.
    let generation = actor.rt.scoped["r"].child().unwrap();
    actor.scoped_call(&mut store, "r", |r, host| {
        r.turn_end(host, generation, json!({"ok":true}).as_object().unwrap().clone());
        r.ready(host, generation);
    });
    assert!(!actor.rt.scoped["r"].busy());
    actor.settle_claims(&mut store);
    assert_eq!(delivered(dir.path()), 1, "delivered once it is free");
    assert!(actor.st.upkeep.sandbox_pending.is_empty());
    actor.settle_claims(&mut store);
    assert_eq!(delivered(dir.path()), 1, "not sent twice");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_sandbox_result_waits_while_the_user_has_paused_and_goes_once_they_resume() {
    let (dir, core, mut actor) = sandbox_rig().await;
    let mut store = core.store.lock().await;
    paused(&mut store, true);
    actor.sandbox_result(&mut store, "r", Some((LINE.into(), "PROMPT".into())));
    actor.settle_claims(&mut store);
    assert_eq!(delivered(dir.path()), 0, "not while paused");
    assert_eq!(actor.st.upkeep.sandbox_pending.len(), 1);
    paused(&mut store, false);
    actor.settle_claims(&mut store);
    assert_eq!(delivered(dir.path()), 1, "after the user resumes");
    assert!(actor.rt.scoped.contains_key("r"), "the reviewer's turn started");
    assert!(actor.st.work.iter().any(|w| matches!(w, Work::Event { event: Event::TurnStart(Some(task)), .. }
        if task["summary"] == "review_sandbox result" && task["source"] == "system")), "as PodCode's own task, review_sandbox result");
    actor.settle_claims(&mut store);
    assert_eq!(delivered(dir.path()), 1, "once");
}
