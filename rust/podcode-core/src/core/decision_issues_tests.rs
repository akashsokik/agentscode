//! ACH-412. Exercise the reverse lookup directly on the single-threaded runtime.
//! Keep the same mixture of evidence as decisionIssuesStall.test.ts.
use super::*;
use sha1::{Digest, Sha1};
use std::time::{Duration, Instant};

const T: u64 = 1_796_000_000_000;

fn backlog(dir: &Path, size: usize, messages: usize, posts: usize, entries: usize, commits: usize) -> (IssueLinks, Sources, Vec<Value>) {
    let key = |n: usize| format!("ACH-{}", n % size + 1);
    let mut src = Sources { project_codes: vec!["ACH".into()], ..Default::default() };
    let issues = (0..size).map(|n| {
        let mut issue = json!({"id":format!("i{}", n+1), "key":key(n), "title":format!("Issue {}", n+1), "projectId":"p1", "status":"todo", "activity":[], "createdAt":T});
        if n % 10 == 0 { issue["delegationId"] = json!(format!("m{}", n*3)); }
        issue
    }).collect();
    for n in 0..messages {
        let from = n % 18;
        let to = (n + 1) % 18;
        let text = if n % 7 == 0 {
            format!("Plain words {n}.")
        } else {
            format!("For {} we follow ACH-D{} and ALL-D{}; see ACH-N{}.", key(n), n % 40 + 1, n % 9 + 1, n % 30 + 1)
        };
        let mut msg = json!({"id":format!("m{n}"), "conversationId":format!("c{}",n%366),
            "fromAgentId":format!("a{from}"), "fromName":format!("Agent {from}"), "toAgentId":format!("a{to}"), "toName":format!("Agent {to}"),
            "text":text, "ts":T+n as u64, "status":"delivered"});
        if n % 25 == 0 {
            msg["delegation"] =
                json!({"task":format!("Take {}, per ACH-D{}",key(n+1),n%40+2),"acceptanceCriteria":"Tests pass.","context":null});
        } else if n % 25 == 1 {
            msg["replyTo"] = json!(format!("m{}", n - 1));
            msg["report"] = json!({"summary":format!("Done, following ACH-D{}.",n%40+3),"evidence":"npm test"});
        }
        if n % 50 == 2 {
            msg["channelId"] = json!("ch0");
        }
        src.messages.push(msg);
    }
    for c in 0..3 {
        let rows = (0..posts)
            .map(|n| {
                json!({
                    "id":format!("p{c}-{n}"), "channelId":format!("ch{c}"), "ts":T+10_000+n as u64,
                    "from":if n%5==0 {"user"} else {"agent"}, "agentId":format!("a{}",n%18), "fromName":format!("Agent {}",n%18),
                    "kind":if n%3==0 {"reply"} else {"post"}, "text":format!("{} lands under ACH-D{}.",key(n*7),n%40+1),"to":[]
                })
            })
            .collect();
        src.posts.push((format!("ch{c}"), Some(format!("team-{c}")), rows));
    }
    for a in 0..18 {
        let id = format!("a{a}");
        src.agent_names.insert(id.clone(), format!("Agent {a}"));
        let mut lines = String::new();
        for n in 0..entries {
            let mut entry = json!({"id":format!("{id}-{n}"), "agentId":id, "ts":T+20_000+n as u64});
            match n % 3 {
                0 => {
                    entry["kind"] = json!("user");
                    entry["text"] = json!(format!("Do {} as ACH-D{} says.", key(n * 3), n % 40 + 1));
                }
                1 => {
                    entry["kind"] = json!("agent");
                    entry["text"] = json!(format!("Working on {}, per ACH-D{}.", key(n * 5), n % 40 + 4));
                }
                _ => {
                    entry["kind"] = json!("peer");
                    entry["text"] = json!("");
                    entry["peer"] = src.messages[(n * 13) % messages].clone();
                }
            }
            lines.push_str(&entry.to_string());
            lines.push('\n');
        }
        std::fs::write(dir.join(format!("{id}.jsonl")), lines).unwrap();
    }
    let mut links = IssueLinks::new(dir.into());
    links.mentions.set_commits(
        "p1",
        (0..commits)
            .map(|n| RefCommit {
                project_id: "p1".into(),
                hash: format!("{:x}", Sha1::digest(format!("c{n}"))),
                branch: format!("feat/{}-part", key(n)),
                author: "Ada".into(),
                at: (T + n as u64) as f64,
                text: format!("{}: step {n}, per ACH-D{}\n\nAlso {}.", key(n), n % 40 + 1, key(n + 1)),
                issue_keys: vec![key(n), key(n + 1)],
            })
            .collect(),
    );
    (links, src, issues)
}

#[tokio::test(flavor = "current_thread")]
async fn reverse_lookup_gathers_once_per_request_and_keeps_the_runtime_responsive() {
    use std::future::{poll_fn, Future};
    let dir = tempfile::tempdir().unwrap();
    let (mut links, src, issues) = backlog(dir.path(), 400, 2000, 300, 150, 4500);
    let kinds = HashMap::from([("ACH-D1".into(), 'D')]);
    links.issues_for_decision(&src, &[], &issues, &kinds, "ACH-D1").await.unwrap();
    let mut best = Duration::MAX;
    let mut fastest = Duration::MAX;
    for i in 0..5 {
        // A poll is the uninterrupted time this request takes on the event loop.
        // Work on the blocking pool contributes to latency but leaves the loop free.
        let started = Instant::now();
        let mut longest = Duration::ZERO;
        let mut lookup = std::pin::pin!(links.issues_for_decision(&src, &[], &issues, &kinds, "ACH-D1"));
        let answer = poll_fn(|cx| {
            let start = Instant::now();
            let result = lookup.as_mut().poll(cx);
            longest = longest.max(start.elapsed());
            result
        })
        .await
        .unwrap();
        assert!(answer["issues"].as_array().unwrap().len() >= 10);
        best = best.min(longest);
        fastest = fastest.min(started.elapsed());
        println!("ACH-412 run {i} elapsed {:?}, longest poll {longest:?}", started.elapsed());
    }
    assert_eq!(links.mentions.builds, 6);
    if !cfg!(debug_assertions) {
        assert!(fastest < Duration::from_millis(200), "best of five completed in {fastest:?}");
    }
    assert!(best < Duration::from_millis(200), "best of five blocked for {best:?}");
}

#[tokio::test]
async fn reverse_citations_match_each_issue_and_keep_report_order_on_ties() {
    let dir = tempfile::tempdir().unwrap();
    let (mut links, mut src, issues) = backlog(dir.path(), 40, 300, 40, 30, 200);
    src.messages.extend([
        json!({"id":"tie-report","conversationId":"c-tie","replyTo":"m0","fromAgentId":"a2","fromName":"Agent 2","toAgentId":"a0","toName":"Agent 0","ts":T+5000,"text":"Done.","status":"delivered","report":{"summary":"Done, per ACH-D1.","evidence":"npm test"}}),
        json!({"id":"tie-key","conversationId":"c-tie","fromAgentId":"a3","fromName":"Agent 3","toAgentId":"a0","toName":"Agent 0","ts":T+5000,"text":"ACH-1 follows ACH-D1.","status":"delivered"}),
    ]);
    let ids = ["ACH-D1", "ACH-D2", "ACH-D7", "ACH-D40", "ALL-D3", "ACH-D99"];
    let kinds = ids.map(|id| (id.to_owned(), 'D')).into_iter().collect();
    let mut forward = Vec::new();
    for issue in &issues {
        forward.push(links.decisions(&src, &[], &issues, &kinds, issue["id"].as_str().unwrap()).await.unwrap());
    }
    for id in ids {
        let reverse = links.issues_for_decision(&src, &[], &issues, &kinds, id).await.unwrap();
        let expected: Vec<_> = issues
            .iter()
            .zip(&forward)
            .filter_map(|(issue, answer)| {
                let link = answer["decisions"].as_array().unwrap().iter().find(|row| row["id"] == id)?;
                Some(json!({"issueId":issue["id"],"key":issue["key"],"title":issue["title"],"citations":link["citations"]}))
            })
            .collect();
        assert_eq!(reverse["issues"], json!(expected), "{id}");
        assert_eq!(expected.is_empty(), id == "ACH-D99", "{id}");
        if id == "ACH-D1" {
            let first = expected.iter().find(|row| row["key"] == "ACH-1").unwrap();
            let tied: Vec<_> = first["citations"].as_array().unwrap().iter().filter(|c| c["ts"] == T + 5000).map(|c| &c["key"]).collect();
            assert_eq!(tied, ["message:tie-report", "message:tie-key"]);
        }
    }
}

#[tokio::test]
async fn edited_copies_of_a_missing_message_count_once_in_both_directions() {
    use podcode_core::ref_mentions as refs;
    let dir = tempfile::tempdir().unwrap();
    for (agent, text) in [("a1", "ACH-1 follows ACH-D1."), ("a2", "ACH-1 follows ACH-D1, as agreed.")] {
        let entry = json!({"id":format!("{agent}-p1"), "agentId":agent, "ts":T, "kind":"peer","text":"",
            "peer":{"id":"gone","conversationId":"c","fromAgentId":"a1","fromName":"Ada","toAgentId":"a2","toName":"Bo","ts":T,"text":text}});
        std::fs::write(dir.path().join(format!("{agent}.jsonl")), format!("{entry}\n")).unwrap();
    }
    let mut links = IssueLinks::new(dir.path().into());
    let src = Sources { project_codes: vec!["ACH".into()], ..Default::default() };
    let issues = [json!({"id":"i1","key":"ACH-1","title":"One","projectId":"p1"})];
    let kinds = HashMap::from([("ACH-D1".to_string(), 'D')]);
    let forward = links.decisions(&src, &[], &issues, &kinds, "i1").await.unwrap();
    let reverse = links.issues_for_decision(&src, &[], &issues, &kinds, "ACH-D1").await.unwrap();
    for citations in [&forward["decisions"][0]["citations"], &reverse["issues"][0]["citations"]] {
        assert_eq!(citations.as_array().unwrap().len(), 1);
        assert_eq!(citations[0]["key"], "message:gone");
    }
    let counts = refs::counts(&refs::Sources { messages: &[], posts: vec![], agent_names: HashMap::new(), transcripts: dir.path() });
    assert_eq!(counts["ACH-D1"], 1);
}
