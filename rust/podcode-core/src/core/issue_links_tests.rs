//! The TS oracle (testdata/issue-links/oracle.mjs), replayed: the same home and the same repository,
//! restored from its bundle the same way, asked the same questions through one IssueLinks, answer
//! for answer, byte for byte.
use super::*;
use std::process::Command;

fn cases() -> Value {
    serde_json::from_str(include_str!("../../testdata/issue-links/cases.json")).unwrap()
}

fn git(args: &[&str], cwd: &Path) {
    let status = Command::new("git").args(args).current_dir(cwd).status().unwrap();
    assert!(status.success(), "git {args:?}");
}

/// The bundle restored as the oracle restores it: an unborn current branch, every branch as it was.
fn restore(bundle_b64: &str, dir: &Path) {
    use data_encoding::BASE64;
    std::fs::create_dir_all(dir).unwrap();
    let bundle = dir.with_extension("bundle");
    std::fs::write(&bundle, BASE64.decode(bundle_b64.as_bytes()).unwrap()).unwrap();
    git(&["init", "-q", "-b", "unborn-scratch"], dir);
    git(&["fetch", "-q", bundle.to_str().unwrap(), "refs/heads/*:refs/heads/*"], dir);
}

#[test]
fn ts_oracle_replay() {
    let cases = cases();
    let home = &cases["home"];
    let tmp = std::env::temp_dir().join(format!("issue-links-replay-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&tmp);
    let repo = tmp.join("repo");
    restore(cases["bundle"].as_str().unwrap(), &repo);
    let plain = tmp.join("plain");
    std::fs::create_dir_all(&plain).unwrap();
    let transcripts = tmp.join("transcripts");
    std::fs::create_dir_all(&transcripts).unwrap();
    for (agent, text) in home["transcripts"].as_object().unwrap() {
        std::fs::write(transcripts.join(format!("{agent}.jsonl")), text.as_str().unwrap()).unwrap();
    }
    let projects: Vec<LinkProject> = home["projects"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| LinkProject {
            id: p["id"].as_str().unwrap().into(),
            path: if p["repo"].as_bool().unwrap() { repo.to_str().unwrap().into() } else { plain.to_str().unwrap().into() },
            code: p["code"].as_str().map(str::to_string),
        })
        .collect();
    let channels: HashMap<String, String> = home["channels"].as_array().unwrap().iter().map(|c| (c["id"].as_str().unwrap().into(), c["name"].as_str().unwrap().into())).collect();
    let src = Sources {
        agent_names: home["agents"].as_array().unwrap().iter().map(|a| (a["id"].as_str().unwrap().into(), a["name"].as_str().unwrap().into())).collect(),
        project_codes: projects.iter().filter_map(|p| p.code.clone()).collect(),
        messages: home["messages"].as_array().unwrap().clone(),
        posts: home["posts"].as_object().unwrap().iter().map(|(id, posts)| (id.clone(), channels.get(id).cloned(), posts.as_array().unwrap().clone())).collect(),
    };
    let issues: Vec<Value> = home["issues"].as_array().unwrap().clone();
    let kinds: HashMap<String, char> = home["kinds"].as_object().unwrap().iter().map(|(id, k)| (id.clone(), k.as_str().unwrap().chars().next().unwrap())).collect();

    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    let mut links = IssueLinks::new(transcripts);
    for case in cases["results"].as_array().unwrap() {
        let (op, id) = (case["op"].as_str().unwrap(), case["id"].as_str().unwrap());
        let answer = runtime.block_on(async {
            if op == "decisions" { links.decisions(&src, &projects, &issues, &kinds, id).await } else { links.issues_for_decision(&src, &projects, &issues, &kinds, id).await }
        });
        let (status, body) = match answer {
            Ok(v) => (200, v.to_string()),
            Err((s, m)) => (s, json!({ "error": m }).to_string()),
        };
        assert_eq!(status, case["status"].as_u64().unwrap() as u16, "{op} {id:?}");
        assert_eq!(body, case["body"].as_str().unwrap(), "{op} {id:?}");
    }
    let _ = std::fs::remove_dir_all(&tmp);
}

/// findRefIds' edges: a longer word, a path, a file name, code, a URL, and a sentence's full stop.
#[test]
fn ref_ids_as_typescript_finds_them() {
    use podcode_core::ref_mentions::find_ref_ids;
    // Each expectation is TypeScript's own findRefIds answer for the same text.
    assert_eq!(find_ref_ids("See ACH-D7. Then ALL-N2, and aACH-D3 XACH-D3"), ["ACH-D7", "ALL-N2", "XACH-D3"]);
    assert!(find_ref_ids("docs/ACH-D7 ACH-D7.md ACH-D70x `ACH-D7` https://x/ACH-D7 ACH-D7-x ach-d7 ACH-D0").is_empty());
    assert_eq!(find_ref_ids("```\nACH-D1\n```\nACH-D2"), ["ACH-D2"]);
    assert_eq!(find_ref_ids("ACH-D1234567 ABCDEFG-D1 é ACH-D2😀ACH-D3 mailto:ACH-D4 [x](ACH-D5)"), ["ACH-D2", "ACH-D3"]);
}

/// Only a 40-hex SHA-1 is a commit, as issueLinks.ts reads them: a SHA-256 repository's 64-hex
/// hashes are skipped there too (ACH-377).
#[test]
fn a_commit_hash_is_forty_lower_hex() {
    assert!(super::hex40(&"a1".repeat(20)));
    assert!(!super::hex40(&"a1".repeat(32)), "64 hex");
    assert!(!super::hex40(&"A1".repeat(20)), "upper case");
    assert!(!super::hex40(&"a1".repeat(19)), "38 hex");
}

/// Rhea's ACH-377 B1: the issues citing a decision were found by reading all the evidence once per
/// issue, on the core's one thread (38 s at 400 issues). Now a request builds the evidence once, and
/// the scan runs off the runtime thread, so the rest of the core keeps answering meanwhile.
#[tokio::test]
async fn the_issues_citing_a_decision_read_the_evidence_once_off_the_runtime_thread() {
    let dir = tempfile::tempdir().unwrap();
    let issues: Vec<Value> = (1..=400).map(|n| json!({ "id": format!("i{n}"), "key": format!("ACH-{n}"), "title": format!("Issue {n}"), "projectId": "p1", "status": "todo", "activity": [], "createdAt": 1 })).collect();
    let messages: Vec<Value> = (0..5000)
        .map(|n| json!({ "id": format!("m{n}"), "conversationId": "c1", "fromAgentId": format!("a{}", n % 7), "fromName": "Ada", "toAgentId": "b", "toName": "Bo", "text": format!("For ACH-{} we keep ACH-D{} in mind, step {n}.", n % 400 + 1, n % 9 + 1), "ts": 1_796_000_000_000u64 + n }))
        .collect();
    let src = Sources { agent_names: HashMap::new(), project_codes: vec!["ACH".into()], messages, posts: vec![] };
    let projects = vec![LinkProject { id: "p1".into(), path: dir.path().join("no-repo").to_string_lossy().into_owned(), code: Some("ACH".into()) }];
    let kinds: HashMap<String, char> = (1..=9).map(|n| (format!("ACH-D{n}"), 'D')).collect();
    let mut links = IssueLinks::new(dir.path().join("transcripts"));
    // A task on the same current-thread runtime: it only runs if the scan leaves the thread free.
    let ticks = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let ticker = { let ticks = ticks.clone(); tokio::spawn(async move { loop { ticks.fetch_add(1, std::sync::atomic::Ordering::Relaxed); tokio::time::sleep(std::time::Duration::from_millis(1)).await; } }) };
    let started = std::time::Instant::now();
    let answer = links.issues_for_decision(&src, &projects, &issues, &kinds, "ACH-D3").await.unwrap();
    let took = started.elapsed();
    ticker.abort();
    assert_eq!(links.mentions.builds, 1, "the evidence is built once for all 400 issues");
    assert!(ticks.load(std::sync::atomic::Ordering::Relaxed) > 5, "the core kept running while the scan ran");
    assert!(took < std::time::Duration::from_secs(10), "took {took:?}");
    let found = answer["issues"].as_array().unwrap();
    assert_eq!(found.len(), 400, "each issue is cited with ACH-D3 by some message");
    assert!(found.iter().all(|i| i["citations"].as_array().is_some_and(|c| !c.is_empty())));
    println!("ACH-377 bound: 400 issues, 5,000 messages: {took:?}, ticks {}", ticks.load(std::sync::atomic::Ordering::Relaxed));
}

/// Rhea's ACH-377 B2: each request ran `git log` for every keyed branch again. A branch's range (its
/// tip and the base, both hashes) never changes, so its commits are read once, as TypeScript's
/// commitCache keeps them; a moved tip is a new range and is read.
#[tokio::test]
async fn a_branch_range_is_read_once_until_its_tip_moves() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    let commit = |message: &str| git(&["-c", "user.name=Ada", "-c", "user.email=ada@example.invalid", "commit", "-q", "--allow-empty", "-m", message], &repo);
    git(&["init", "-q", "-b", "main"], &repo);
    commit("Start");
    git(&["checkout", "-q", "-b", "feat/ACH-1-login"], &repo);
    commit("ACH-1: per ACH-D1");
    git(&["checkout", "-q", "main"], &repo);
    let issues = vec![json!({ "id": "i1", "key": "ACH-1", "title": "Login", "projectId": "p1", "status": "todo", "activity": [], "createdAt": 1 })];
    let projects = vec![LinkProject { id: "p1".into(), path: repo.to_string_lossy().into_owned(), code: Some("ACH".into()) }];
    let kinds: HashMap<String, char> = [("ACH-D1".to_string(), 'D'), ("ACH-D2".to_string(), 'D')].into_iter().collect();
    let src = Sources { project_codes: vec!["ACH".into()], ..Sources::default() };
    let mut links = IssueLinks::new(dir.path().join("transcripts"));
    let ids = |answer: Answer| answer.unwrap()["decisions"].as_array().unwrap().iter().map(|d| d["id"].as_str().unwrap().to_string()).collect::<Vec<_>>();
    assert_eq!(ids(links.decisions(&src, &projects, &issues, &kinds, "i1").await), ["ACH-D1"]);
    assert_eq!(links.git_logs, 1);
    assert_eq!(ids(links.decisions(&src, &projects, &issues, &kinds, "i1").await), ["ACH-D1"]);
    assert_eq!(links.git_logs, 1, "the same range again: no git log");
    git(&["checkout", "-q", "feat/ACH-1-login"], &repo);
    commit("Also ACH-D2");
    git(&["checkout", "-q", "main"], &repo);
    assert_eq!(ids(links.decisions(&src, &projects, &issues, &kinds, "i1").await), ["ACH-D1", "ACH-D2"]);
    assert_eq!(links.git_logs, 2, "the tip moved: read again");
}

/// Work's merge records feed the decisions index (ACH-386): once a keyed branch is merged and deleted,
/// its commits are found only through the merge record, tip past its parent, as indexCommits reads them.
#[tokio::test]
async fn a_merged_branchs_commits_are_found_through_its_merge_record() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    let commit = |message: &str| git(&["-c", "user.name=Ada", "-c", "user.email=ada@example.invalid", "commit", "-q", "--allow-empty", "-m", message], &repo);
    let rev = |what: &str| String::from_utf8(Command::new("git").args(["rev-parse", what]).current_dir(&repo).output().unwrap().stdout).unwrap().trim().to_string();
    git(&["init", "-q", "-b", "main"], &repo);
    commit("Start");
    let parent = rev("main");
    git(&["checkout", "-q", "-b", "feat/ACH-1-login"], &repo);
    commit("ACH-1: per ACH-D1");
    let tip = rev("HEAD");
    git(&["checkout", "-q", "main"], &repo);
    git(&["-c", "user.name=Ada", "-c", "user.email=ada@example.invalid", "merge", "-q", "--no-ff", "-m", "Merge feat/ACH-1-login", "feat/ACH-1-login"], &repo);
    git(&["branch", "-q", "-D", "feat/ACH-1-login"], &repo);
    let issues = vec![json!({ "id": "i1", "key": "ACH-1", "title": "Login", "projectId": "p1", "status": "todo", "activity": [], "createdAt": 1 })];
    let projects = vec![LinkProject { id: "p1".into(), path: repo.to_string_lossy().into_owned(), code: Some("ACH".into()) }];
    let kinds: HashMap<String, char> = [("ACH-D1".to_string(), 'D')].into_iter().collect();
    let src = Sources { project_codes: vec!["ACH".into()], ..Sources::default() };
    let mut links = IssueLinks::new(dir.path().join("transcripts"));
    let ids = |answer: Answer| answer.unwrap()["decisions"].as_array().unwrap().iter().map(|d| d["id"].as_str().unwrap().to_string()).collect::<Vec<_>>();
    assert!(ids(links.decisions(&src, &projects, &issues, &kinds, "i1").await).is_empty(), "the branch is gone");
    links.set_records("p1", vec![json!({ "hash": rev("main"), "branch": "feat/ACH-1-login", "subject": "Merge feat/ACH-1-login", "at": 1, "tip": tip, "parent": parent })]);
    assert_eq!(ids(links.decisions(&src, &projects, &issues, &kinds, "i1").await), ["ACH-D1"]);
}
