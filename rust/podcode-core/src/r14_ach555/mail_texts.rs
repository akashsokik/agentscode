//! ACH-555: literal staleMail and sideAnswers prompt vectors from d9c3aac4.
use crate::state::texts::{commits_in, issue_news_line, moved_since, side_prompt, SIDE_DEFER};
use serde_json::{json, Value};

fn event(at: i64, extra: Value) -> Value {
    let mut event = json!({"at":at,"by":{"kind":"agent","id":"x"},"kind":"comment"});
    event
        .as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    event
}
fn issue(key: &str, activity: Vec<Value>) -> Value {
    json!({"id":key,"key":key,"title":key,"text":"","projectId":"p1","status":"in_review","priority":"none","labels":[],"relations":[],"order":0,"createdAt":0,"updatedAt":0,"by":"super","activity":activity})
}

#[test]
fn stale_news_preserves_each_status_commit_and_message_boundary() {
    let submit = event(
        10,
        json!({"kind":"status","from":"in_progress","to":"in_review","text":"Branch feat/WEB-5-x at 1a2b3c4d."}),
    );
    assert_eq!(
        moved_since(&issue("WEB-5", vec![submit.clone()]), 20.0),
        None
    );
    for (extra, expected) in [
        (
            json!({"text":"Review passed: the guard holds."}),
            "WEB-5 was passed at 1a2b3c4d",
        ),
        (
            json!({"text":"Review passed: good at 9f8e7d6."}),
            "WEB-5 was passed at 9f8e7d6",
        ),
        (
            json!({"kind":"status","from":"in_review","to":"in_review","text":"resubmitted after a passed review: merged main; tip now ce3f8c3."}),
            "WEB-5 was resubmitted at ce3f8c3",
        ),
    ] {
        assert_eq!(
            moved_since(
                &issue("WEB-5", vec![submit.clone(), event(30, extra)]),
                20.0
            ),
            Some(expected.into())
        );
    }
    let failed = issue(
        "WEB-5",
        vec![
            submit.clone(),
            event(30, json!({"text":"Review failed: no test."})),
            event(
                30,
                json!({"kind":"status","from":"in_review","to":"in_progress","text":"review failed"}),
            ),
        ],
    );
    assert_eq!(
        moved_since(&failed, 20.0),
        Some("WEB-5 failed review at 1a2b3c4d".into())
    );
    let done = issue(
        "WEB-5",
        vec![
            submit.clone(),
            event(
                30,
                json!({"kind":"status","from":"in_review","to":"done","ref":"merge:0dd71b7aa"}),
            ),
        ],
    );
    assert_eq!(
        moved_since(&done, 5.0),
        Some("WEB-5 is done (0dd71b7aa)".into())
    );
    assert_eq!(
        moved_since(
            &issue(
                "WEB-5",
                vec![event(
                    30,
                    json!({"kind":"status","from":"todo","to":"in_progress"})
                )]
            ),
            20.0
        ),
        Some("WEB-5 moved to in progress".into())
    );
    assert_eq!(
        moved_since(
            &issue(
                "WEB-5",
                vec![
                    event(30, json!({"kind":"claim","to":"x"})),
                    event(31, json!({"text":"A progress note."}))
                ]
            ),
            20.0
        ),
        None
    );
    let issues = [
        issue(
            "WEB-5",
            vec![submit, event(30, json!({"text":"Review passed."}))],
        ),
        issue(
            "WEB-6",
            vec![event(
                30,
                json!({"kind":"status","from":"in_review","to":"done"}),
            )],
        ),
    ];
    assert_eq!(issue_news_line(&["WEB-5".into(), "WEB-6".into(), "WEB-9".into()], 20.0, &issues), Some("PodCode: after this message was written, WEB-5 was passed at 1a2b3c4d; WEB-6 is done. Check the issue before acting on what the message says about it.".into()));
    assert_eq!(issue_news_line(&["WEB-5".into()], 40.0, &issues), None);
    assert_eq!(
        commits_in(Some("defaced 1796339120 abc1234 SHA-256 4CB1E75")),
        ["abc1234", "4cb1e75"]
    );
    assert_eq!(commits_in(Some("Thread 860c4208-2f37-4d28-8c12-d58ab8896763, commit 3ea12ec67874d56fed67f8df41423559e90bc4fa.")), ["3ea12ec67874d56fed67f8df41423559e90bc4fa"]);
}

#[test]
fn side_prompt_is_read_only_defers_and_preserves_the_sender_and_question() {
    let prompt = side_prompt(
        &json!({"id":"m1","conversationId":"c1","fromAgentId":"a","fromName":"Ada","toAgentId":"s","toName":"SuperAgent","text":"Where is the plan?","expectsReply":true,"ts":0,"status":"queued"}),
    );
    for text in [
        "copy of your session",
        "You can only read here",
        &format!("exactly {SIDE_DEFER}"),
        "Do not call the reply tool",
        "From: Ada (a). Message ID: m1.",
        "Where is the plan?",
    ] {
        assert!(prompt.contains(text), "{text}: {prompt}");
    }
}
