//! The Work slice against TypeScript's own answers (tests/fixtures/work/work-golden.json, written by
//! tests/workGolden.test.ts), and the slice's line between what it serves and what it hands back,
//! on real repositories.

use super::graph::{layout, Input};
use super::text::*;
use super::*;
use serde_json::{json, Value};
use std::path::Path;
use std::process::Command;

fn golden() -> Value {
    serde_json::from_str(include_str!("../../../../tests/fixtures/work/work-golden.json")).unwrap()
}

fn cases(name: &str) -> Vec<Value> {
    golden()[name].as_array().unwrap_or_else(|| panic!("{name} in the golden")).clone()
}

#[test]
fn parse_worktrees_matches_typescript() {
    for case in cases("parseWorktrees") {
        let out: Vec<Value> = parse_worktrees(case["in"].as_str().unwrap()).iter().map(Worktree::to_json).collect();
        assert_eq!(serde_json::to_string(&out).unwrap(), case["out"].as_str().unwrap(), "{:?}", case["in"]);
    }
}

#[test]
fn parse_decorations_matches_typescript() {
    for case in cases("parseDecorations") {
        let (refs, head) = parse_decorations(case["in"].as_str().unwrap());
        assert_eq!(serde_json::to_string(&json!({ "refs": refs, "head": head })).unwrap(), case["out"].as_str().unwrap(), "{:?}", case["in"]);
    }
}

#[test]
fn names_in_merge_subject_matches_typescript() {
    for case in cases("namesInMergeSubject") {
        let names = names_in_merge_subject(case["in"].as_str().unwrap());
        assert_eq!(serde_json::to_string(&names).unwrap(), case["out"].as_str().unwrap(), "{:?}", case["in"]);
    }
}

#[test]
fn is_read_only_git_matches_typescript() {
    for case in cases("isReadOnlyGit") {
        let args: Vec<&str> = case["in"].as_array().unwrap().iter().map(|a| a.as_str().unwrap()).collect();
        assert_eq!(is_read_only_git(&args), case["out"].as_bool().unwrap(), "{args:?}");
    }
}

#[test]
fn layout_graph_matches_typescript() {
    for case in cases("layoutGraph") {
        let inputs: Vec<Input> = case["commits"]
            .as_array()
            .unwrap()
            .iter()
            .map(|c| Input {
                hash: c["hash"].as_str().unwrap().into(),
                parents: c["parents"].as_array().unwrap().iter().map(|p| p.as_str().unwrap().into()).collect(),
                key: c["key"].as_str().map(str::to_string),
                merge_key: c["mergeKey"].as_str().map(str::to_string),
            })
            .collect();
        let out = layout(&inputs, case["main"].as_bool().unwrap().then_some("main"));
        let rows: Vec<Value> = inputs.iter().zip(&out.rows).map(|(c, r)| json!({ "hash": c.hash, "lane": r.lane, "key": r.key })).collect();
        let edges: Vec<Value> = out.edges.iter().map(graph::Edge::to_json).collect();
        let got = serde_json::to_string(&json!({ "rows": rows, "edges": edges, "lanes": out.lanes })).unwrap();
        assert_eq!(got, case["out"].as_str().unwrap(), "{}", case["commits"]);
    }
}

#[test]
fn object_keys_and_numbers_are_written_as_javascript_writes_them() {
    for case in cases("objectKeys") {
        let entries = case["in"].as_array().unwrap().iter().enumerate().map(|(i, k)| (k.as_str().unwrap().to_string(), json!(i))).collect();
        assert_eq!(serde_json::to_string(&js_object(entries)).unwrap(), case["out"].as_str().unwrap());
    }
    for case in cases("numbers") {
        let n: f64 = case["in"].as_str().unwrap().parse().unwrap();
        assert_eq!(serde_json::to_string(&js_number(n)).unwrap(), case["out"].as_str().unwrap(), "{n}");
    }
}

#[test]
fn trims_what_javascript_trims() {
    assert_eq!(js_trim("\u{feff}\u{a0} x \u{2028}\n"), "x");
    assert_eq!(js_trim("\u{85}x\u{85}"), "\u{85}x\u{85}", "U+0085 is not JavaScript whitespace");
}

#[test]
fn reads_merges_from_the_reflog_as_capture_merges_does() {
    let line = |what: &str| format!("{}\x1fmain@{{1700000000}}\x1f{what}", "a".repeat(40));
    for (what, merge) in [
        ("merge feat/x: Merge made by the 'ort' strategy.", true),
        ("merge feat/x: Fast-forward", true),
        ("merge feat/x:", true),
        ("merge main: Fast-forward", false),
        ("merge origin/main: Fast-forward", false),
        ("merge upstream/x: Fast-forward", false),
        ("merge refs/remotes/o/x: y", false),
        ("merge feat/x Fast-forward", false),
        ("merge : x", false),
        ("merge\u{a0}x: y", false),
        ("commit: merge feat/x: y", false),
        ("pull . feat/x: Fast-forward", false),
        ("reset: moving to feat/x", false),
    ] {
        assert_eq!(merge_entry(&line(what), "main"), merge, "{what}");
    }
    assert!(!merge_entry("\x1fmain@{1}\x1fmerge feat/x: y", "main"), "no hash");
    assert!(!merge_entry("abc", "main"));
}

#[test]
fn node_mtime_ms_from_seconds_and_nanoseconds() {
    let t = std::time::UNIX_EPOCH + std::time::Duration::new(1_796_507_230, 664_085_235);
    assert_eq!(serde_json::to_string(&js_number(mtime_ms(t))).unwrap(), "1796507230664.0852");
    let whole = std::time::UNIX_EPOCH + std::time::Duration::new(1_700_000_000, 0);
    assert_eq!(serde_json::to_string(&js_number(mtime_ms(whole))).unwrap(), "1700000000000");
}

// ---- the slice's line, on real repositories ----------------------------------------------------

fn git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .args(["-c", "user.name=t", "-c", "user.email=t@x", "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main"])
        .args(args)
        .current_dir(dir)
        .env("GIT_AUTHOR_DATE", "1700000000 +0000")
        .env("GIT_COMMITTER_DATE", "1700000000 +0000")
        .output()
        .unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8(out.stdout).unwrap().trim().to_string()
}

fn commit(dir: &Path, file: &str, message: &str) {
    std::fs::write(dir.join(file), message).unwrap();
    git(dir, &["add", file]);
    git(dir, &["commit", "-qm", message]);
}

fn project(path: &Path) -> Project {
    Project { id: "p1".into(), name: json!("One"), code: Some("ONE".into()), path: path.to_string_lossy().into_owned() }
}

async fn view(path: &Path, owners: Value, agents: &[Agent]) -> Result<Value, Declined> {
    let (merges, forwards) = (json!({}), json!({}));
    project_view(&project(path), &Facts { agents, merges: &merges, forwards: &forwards, owners: &owners }).await
}

#[tokio::test]
async fn a_folder_outside_git_is_typescripts_empty_row() {
    let dir = tempfile::tempdir().unwrap();
    let row = view(dir.path(), json!({}), &[]).await.unwrap();
    assert_eq!(
        serde_json::to_string(&row).unwrap(),
        r#"{"projectId":"p1","name":"One","code":"ONE","defaultBranch":null,"remote":null,"notPushed":0,"inProgress":[],"merged":[],"graph":[],"graphEdges":[],"graphLanes":0,"laneOwners":{},"cleanup":{"folders":[],"branches":[]}}"#
    );
    let gone = view(&dir.path().join("missing"), json!({}), &[]).await.unwrap();
    assert_eq!(gone, row, "a project folder that is gone reads the same");
}

#[tokio::test]
async fn a_simple_repository_is_served_with_its_graph_owners_and_cleanup() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path();
    git(repo, &["init", "-q"]);
    commit(repo, "a.txt", "first");
    git(repo, &["branch", "feat/old"]);
    git(repo, &["checkout", "-q", "feat/old"]);
    commit(repo, "b.txt", "old work");
    git(repo, &["checkout", "-q", "main"]);
    git(repo, &["reset", "-q", "--hard", "feat/old"]);
    commit(repo, "c.txt", "Merge feat/y (Pia, Zed): squashed");
    git(repo, &["branch", "backup/main-1"]);
    git(repo, &["branch", "fresh"]);
    let head = git(repo, &["rev-parse", "HEAD"]);
    let first = git(repo, &["rev-parse", "HEAD~2"]);
    let agents = [Agent { id: json!("a-pia"), name: "pia".into() }, Agent { id: json!("a-ada"), name: "Ada".into() }];
    let owners = json!({ "p1": { "commits": { first.clone(): { "agentId": "a-ada", "name": "Ada" } } } });
    let row = view(repo, owners, &agents).await.unwrap();
    assert_eq!(row["defaultBranch"], "main");
    assert_eq!(row["fetchedAt"], Value::Null, "never fetched");
    assert_eq!(row["cleanup"]["branches"], json!([{ "name": "feat/old", "by": "git" }]), "fresh and backup/* are not offered");
    let graph = row["graph"].as_array().unwrap();
    assert_eq!(graph.len(), 3);
    assert_eq!(graph[0]["hash"], json!(head));
    assert_eq!(graph[0]["names"], json!(["Pia", "Zed"]));
    assert_eq!(graph[0]["agentIds"], json!(["a-pia"]), "byName ignores case; Zed is nobody");
    // In %D's order (git's), HEAD's branch first.
    let refs = graph[0]["refs"].as_array().unwrap();
    assert_eq!(refs[0], json!({ "kind": "local", "name": "main" }));
    assert_eq!(refs.len(), 3);
    assert!(refs.contains(&json!({ "kind": "local", "name": "backup/main-1" })) && refs.contains(&json!({ "kind": "local", "name": "fresh" })));
    assert_eq!(graph[0]["head"], true);
    assert_eq!(graph[2]["names"], json!(["Ada"]), "the owner TypeScript recorded");
    assert_eq!(graph[2]["agentIds"], json!(["a-ada"]));
    let keys: Vec<&String> = graph[0].as_object().unwrap().keys().collect();
    assert_eq!(keys, ["hash", "parents", "subject", "at", "merge", "names", "agentIds", "refs", "head", "key", "lane"]);
    assert_eq!(graph[0]["at"], json!(1_700_000_000_000u64));
    assert_eq!(row["laneOwners"], json!({}), "main's lane is nobody's");
}

#[tokio::test]
async fn what_the_slice_has_not_proved_goes_to_typescript() {
    // A merge in main's reflog.
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path();
    git(repo, &["init", "-q"]);
    commit(repo, "a.txt", "first");
    git(repo, &["checkout", "-q", "-b", "feat/x"]);
    commit(repo, "b.txt", "work");
    git(repo, &["checkout", "-q", "main"]);
    git(repo, &["merge", "-q", "--ff-only", "feat/x"]);
    assert!(view(repo, json!({}), &[]).await.is_err(), "a fast-forward merge is a merge to record");

    // A worktree, and the project's own folder on another branch.
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("r");
    std::fs::create_dir(&repo).unwrap();
    git(&repo, &["init", "-q"]);
    commit(&repo, "a.txt", "first");
    git(&repo, &["worktree", "add", "-q", "-b", "agent/x", dir.path().join("wt").to_str().unwrap()]);
    assert!(view(&repo, json!({}), &[]).await.is_err(), "an open worktree");
    git(&repo, &["worktree", "remove", dir.path().join("wt").to_str().unwrap()]);
    assert!(view(&repo, json!({}), &[]).await.is_ok());
    git(&repo, &["checkout", "-q", "agent/x"]);
    assert!(view(&repo, json!({}), &[]).await.is_err(), "work in the project's own folder");
    git(&repo, &["checkout", "-q", "--detach", "main"]);
    assert!(view(&repo, json!({}), &[]).await.is_ok(), "a detached checkout of main is not in progress");

    // Several cleanup branches come in code-point order (ACH-354), where ICU would differ: Zed first,
    // a-x before a_x.
    git(&repo, &["checkout", "-q", "main"]);
    for b in ["two", "one", "a_x", "a-x", "Zed"] {
        git(&repo, &["checkout", "-q", "-b", b]);
        commit(&repo, &format!("{b}.txt"), b);
    }
    git(&repo, &["checkout", "-q", "main"]);
    git(&repo, &["reset", "-q", "--hard", "Zed"]);
    let row = view(&repo, json!({}), &[]).await.unwrap();
    let names: Vec<&str> = row["cleanup"]["branches"].as_array().unwrap().iter().filter_map(|b| b["name"].as_str()).collect();
    assert_eq!(names, ["Zed", "a-x", "a_x", "one", "two"], "agent/x was only ever created from main: not offered");

    // Records of the repository, and an owners entry TypeScript cannot read.
    let dir = tempfile::tempdir().unwrap();
    git(dir.path(), &["init", "-q"]);
    commit(dir.path(), "a.txt", "first");
    let root = git(dir.path(), &["rev-parse", "--show-toplevel"]);
    let (empty, agents) = (json!({}), []);
    let recorded = json!({ root.clone(): [{ "hash": "x" }] });
    let p = project(dir.path());
    assert!(project_view(&p, &Facts { agents: &agents, merges: &recorded, forwards: &empty, owners: &empty }).await.is_err());
    assert!(project_view(&p, &Facts { agents: &agents, merges: &empty, forwards: &recorded, owners: &empty }).await.is_err());
    let none = json!({ root: [] });
    assert!(project_view(&p, &Facts { agents: &agents, merges: &none, forwards: &none, owners: &empty }).await.is_ok());
    assert!(view(dir.path(), json!({ "p1": "x" }), &[]).await.is_err());
}
