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
