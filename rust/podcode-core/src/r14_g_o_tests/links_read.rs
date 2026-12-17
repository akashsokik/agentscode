//! ACH-554: issueLinks commit and conversation evidence, using the native reader and Notes counts.
use crate::core_runtime::{
    issue_links::{IssueLinks, LinkProject},
    ref_mentions::Sources,
};
use serde_json::{json, Value};
use std::{collections::HashMap, path::Path, process::Command};
fn git(repo: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .args([
            "-c",
            "init.defaultBranch=main",
            "-c",
            "core.hooksPath=/dev/null",
        ])
        .args(args)
        .current_dir(repo)
        .env("GIT_AUTHOR_NAME", "T")
        .env("GIT_AUTHOR_EMAIL", "t@example.com")
        .env("GIT_COMMITTER_NAME", "T")
        .env("GIT_COMMITTER_EMAIL", "t@example.com")
        .env(
            "GIT_CONFIG_GLOBAL",
            if cfg!(windows) { "NUL" } else { "/dev/null" },
        )
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
        .env_remove("GIT_COMMON_DIR")
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8(out.stdout).unwrap().trim().into()
}
fn project(repo: &Path) -> LinkProject {
    LinkProject {
        id: "p1".into(),
        path: repo.to_string_lossy().into(),
        code: Some("ACH".into()),
    }
}
fn ids(v: &Value) -> Vec<&str> {
    v["decisions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|d| d["id"].as_str().unwrap())
        .collect()
}
fn kinds() -> HashMap<String, char> {
    [
        "ACH-D14", "ACH-D41", "ACH-D43", "ACH-D7", "ALL-D1", "ALL-D7",
    ]
    .map(|s| (s.into(), 'D'))
    .into()
}
#[tokio::test]
async fn full_branch_messages_handoffs_and_reports_are_decisions_never_issue_ids() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    std::fs::create_dir(&repo).unwrap();
    git(&repo, &["init"]);
    git(&repo, &["commit", "--allow-empty", "-m", "base"]);
    let parent = git(&repo, &["rev-parse", "HEAD"]);
    git(&repo, &["checkout", "-b", "feat/ACH-1-ship"]);
    git(
        &repo,
        &[
            "commit",
            "--allow-empty",
            "-m",
            "Implement the issue\n\nUse ACH-D41 and ALL-D1. Refs: ACH-12, ACH-N3.",
        ],
    );
    let tip = git(&repo, &["rev-parse", "HEAD"]);
    git(&repo, &["checkout", "main"]);
    git(
        &repo,
        &[
            "merge",
            "--no-ff",
            "feat/ACH-1-ship",
            "-m",
            "Merge feat/ACH-1-ship",
        ],
    );
    let src = Sources {
        project_codes: vec!["ACH".into()],
        messages: vec![
            json!({"id":"handoff","fromAgentId":"lead","fromName":"Lead","toAgentId":"dev","toName":"Dev","conversationId":"c1","ts":2000,"text":"Implement ACH-1 under ACH-D43.","status":"delivered"}),
            json!({"id":"report","replyTo":"handoff","fromAgentId":"dev","fromName":"Dev","toAgentId":"lead","toName":"Lead","conversationId":"c1","ts":3000,"text":"Done under ALL-D7.","status":"delivered","report":{"outcome":"passed","summary":"Kept ACH-D14.","evidence":"Checked ACH-D7."}}),
        ],
        ..Default::default()
    };
    let issues = vec![json!({"id":"i1","key":"ACH-1","projectId":"p1","delegationId":"handoff"})];
    let projects = vec![project(&repo)];
    let mut links = IssueLinks::new(dir.path().join("transcripts"));
    links.set_records(
        "p1",
        vec![json!({"branch":"feat/ACH-1-ship","tip":tip,"parent":parent})],
    );
    let result = links
        .decisions(&src, &projects, &issues, &kinds(), "i1")
        .await
        .unwrap();
    assert_eq!(
        ids(&result),
        ["ACH-D14", "ACH-D41", "ACH-D43", "ACH-D7", "ALL-D1", "ALL-D7"]
    );
    let citation = &result["decisions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|d| d["id"] == "ACH-D41")
        .unwrap()["citations"][0];
    assert_eq!(citation["source"], "commit");
    assert_eq!(citation["subject"], "Implement the issue");
    assert_eq!(
        links
            .issues_for_decision(&src, &projects, &issues, &kinds(), "ACH-D41")
            .await
            .unwrap()["issues"][0]["key"],
        "ACH-1"
    );
    assert_eq!(
        links
            .issues_for_decision(&src, &projects, &issues, &kinds(), "ACH-12")
            .await
            .unwrap_err()
            .0,
        400,
        "issue ids cannot be reverse decision lookups"
    );
}
#[tokio::test]
async fn an_unmerged_keyed_branch_is_indexed_without_a_worktree_on_it() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path();
    git(repo, &["init"]);
    git(repo, &["commit", "--allow-empty", "-m", "base"]);
    git(repo, &["checkout", "-b", "feat/ACH-1-unmerged"]);
    git(
        repo,
        &["commit", "--allow-empty", "-m", "Use ACH-D43 for ACH-1"],
    );
    git(repo, &["checkout", "main"]);
    let mut links = IssueLinks::new(repo.join("transcripts"));
    let result = links
        .decisions(
            &Sources {
                project_codes: vec!["ACH".into()],
                ..Default::default()
            },
            &[project(repo)],
            &[json!({"id":"i1","key":"ACH-1","projectId":"p1"})],
            &kinds(),
            "i1",
        )
        .await
        .unwrap();
    assert_eq!(ids(&result), ["ACH-D43"]);
}
#[tokio::test]
async fn identical_reports_keep_each_conversation_and_issue_binding_in_live_and_transcript_sources()
{
    let dir = tempfile::tempdir().unwrap();
    let transcripts = dir.path().join("transcripts");
    std::fs::create_dir(&transcripts).unwrap();
    let issues = vec![
        json!({"id":"i1","key":"ACH-1","projectId":"p1","delegationId":"d1"}),
        json!({"id":"i2","key":"ACH-2","projectId":"p1","delegationId":"d2"}),
    ];
    let mut src = Sources {
        project_codes: vec!["ACH".into()],
        ..Default::default()
    };
    let mut lines = String::new();
    for (n, reply_to) in ["d1", "d2"].iter().enumerate() {
        let message = json!({"id":format!("r{n}"),"replyTo":reply_to,"fromAgentId":"dev","fromName":"Dev","toAgentId":"lead","toName":"Lead","conversationId":format!("c{n}"),"ts":1000+n,"text":"Done under ACH-D43.","status":"delivered"});
        let entry = json!({"id":format!("peer:r{n}"),"agentId":"lead","kind":"peer","ts":1000+n,"text":"Done under ACH-D43.","peer":message});
        lines.push_str(&entry.to_string());
        lines.push('\n');
        src.messages.push(message);
    }
    std::fs::write(transcripts.join("lead.jsonl"), lines).unwrap();
    for transcript_only in [false, true] {
        if transcript_only {
            src.messages.clear();
        }
        let mut links = IssueLinks::new(transcripts.clone());
        let a = links
            .decisions(&src, &[], &issues, &kinds(), "i1")
            .await
            .unwrap();
        let b = links
            .decisions(&src, &[], &issues, &kinds(), "i2")
            .await
            .unwrap();
        let a = &a["decisions"][0]["citations"][0];
        let b = &b["decisions"][0]["citations"][0];
        assert_ne!(a["source"], "commit");
        assert_ne!(b["source"], "commit");
        assert_eq!(a["open"], json!({"kind":"comms","conversationId":"c0"}));
        assert_eq!(b["open"], json!({"kind":"comms","conversationId":"c1"}));
        assert_eq!(
            links
                .issues_for_decision(&src, &[], &issues, &kinds(), "ACH-D43")
                .await
                .unwrap()["issues"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
        let notes = podcode_core::ref_mentions::Sources {
            messages: &src.messages,
            posts: vec![],
            agent_names: HashMap::new(),
            transcripts: &transcripts,
        };
        assert_eq!(
            podcode_core::ref_mentions::counts(&notes)["ACH-D43"],
            1,
            "Notes still deduplicates identical text"
        );
    }
}
