//! ACH-554: literal machineStore and overviewData vectors, without the TypeScript server.
//! The issue ledger records the original assertion locations and retained cases.
use data_encoding::BASE64;
use podcode_core::{
    dreams::{
        archive::Git,
        produced::{agent_produced, Input, ProducedCache, PRODUCED_TTL_MS},
    },
    remote_store::{
        MachineRecord, MachineStore, PlainSealer, SealFuture, SealKind, Sealer, MACHINES_FILE,
    },
    remote_view::{namespace_ids, remote_agent, strip_prefix},
};
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::atomic::{AtomicUsize, Ordering},
};

fn token() -> String {
    format!("dev_0123456789abcdef.{}", "A".repeat(43))
}
fn record() -> MachineRecord {
    MachineRecord {
        id: "mach_0a1b2c3d".into(),
        name: "Mac mini".into(),
        host: "100.64.0.7".into(),
        port: 4330,
        device_id: "dev_0123456789abcdef".into(),
        added_at: 1.0,
        instance_id: None,
    }
}
fn store(dir: &Path, sealer: Box<dyn Sealer>) -> MachineStore {
    MachineStore::new(dir, sealer, Box::new(|| 1.0))
}

#[tokio::test]
async fn machine_store_plain_token_permissions_reload_and_removal() {
    let dir = tempfile::tempdir().unwrap();
    let mut first = store(dir.path(), Box::new(PlainSealer));
    first.put(&record(), &token()).await.unwrap();
    let file = dir.path().join(MACHINES_FILE);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(&file).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
    assert_eq!(first.seal_of(&record().id), Some(SealKind::None));
    assert!(!serde_json::to_string(
        &first
            .list()
            .iter()
            .map(MachineRecord::to_json)
            .collect::<Vec<_>>()
    )
    .unwrap()
    .contains(&token()));
    let mut again = store(dir.path(), Box::new(PlainSealer));
    again.load();
    assert_eq!(again.list(), vec![record()]);
    assert_eq!(again.token(&record().id).await, Some(token()));
    assert!(again.remove(&record().id).unwrap());
    assert!(!fs::read_to_string(file).unwrap().contains(&token()));
    assert!(first.put(&record(), "not a token").await.is_err());
}

struct TestSealer {
    fails: bool,
}
impl Sealer for TestSealer {
    fn kind(&self) -> SealKind {
        SealKind::SafeStorage
    }
    fn seal<'a>(&'a self, text: &'a str) -> SealFuture<'a> {
        Box::pin(async move {
            (!self.fails).then(|| BASE64.encode(format!("sealed:{text}").as_bytes()))
        })
    }
    fn open<'a>(&'a self, sealed: &'a str) -> SealFuture<'a> {
        Box::pin(async move {
            if self.fails {
                return None;
            }
            let text = String::from_utf8(BASE64.decode(sealed.as_bytes()).ok()?).ok()?;
            Some(text.strip_prefix("sealed:").unwrap_or(&text).into())
        })
    }
}

#[tokio::test]
async fn machine_store_sealed_roundtrip_plain_reader_and_failed_keychain() {
    let dir = tempfile::tempdir().unwrap();
    let mut first = store(dir.path(), Box::new(TestSealer { fails: false }));
    first.put(&record(), &token()).await.unwrap();
    assert_eq!(first.seal_of(&record().id), Some(SealKind::SafeStorage));
    assert!(!fs::read_to_string(dir.path().join(MACHINES_FILE))
        .unwrap()
        .contains(&token()));
    let mut again = store(dir.path(), Box::new(TestSealer { fails: false }));
    again.load();
    assert_eq!(again.token(&record().id).await, Some(token()));
    let mut plain = store(dir.path(), Box::new(PlainSealer));
    plain.load();
    assert_eq!(plain.token(&record().id).await, None);
    let failure_dir = tempfile::tempdir().unwrap();
    let mut failing = store(failure_dir.path(), Box::new(TestSealer { fails: true }));
    failing.put(&record(), &token()).await.unwrap();
    assert_eq!(failing.seal_of(&record().id), Some(SealKind::None));
    assert_eq!(failing.token(&record().id).await, Some(token()));
}

#[test]
fn machine_view_namespaces_id_fields_without_rewriting_text() {
    let machine = json!({"id":"mach_0a1b2c3d","name":"Mac mini"});
    let agent = json!({"id":"a1","name":"Mo","projectIds":["p1","p2"],"workingIn":{"projectId":"p1","root":"/x","branch":null,"at":1},"currentTask":{"fromAgentId":"a2","summary":"s"},"model":""});
    let seen = remote_agent(&agent, &machine);
    assert_eq!(seen["id"], "mach_0a1b2c3d--a1");
    assert_eq!(
        seen["projectIds"],
        json!(["mach_0a1b2c3d--p1", "mach_0a1b2c3d--p2"])
    );
    assert_eq!(seen["workingIn"]["projectId"], "mach_0a1b2c3d--p1");
    assert_eq!(seen["currentTask"]["fromAgentId"], "mach_0a1b2c3d--a2");
    assert_eq!(seen["machine"], machine);
    assert_eq!(seen["name"], "Mo");
    assert_eq!(
        namespace_ids(
            &json!({"projects":[{"projectId":"p1","inProgress":[{"agentId":"a1"}],"merged":[{"agentIds":["a1"]}],"laneOwners":{"Mo":"a1"}}]}),
            "mach_0a1b2c3d"
        ),
        json!({"projects":[{"projectId":"mach_0a1b2c3d--p1","inProgress":[{"agentId":"mach_0a1b2c3d--a1"}],"merged":[{"agentIds":["mach_0a1b2c3d--a1"]}],"laneOwners":{"Mo":"mach_0a1b2c3d--a1"}}]})
    );
    assert_eq!(
        strip_prefix(
            &json!({"projectId":"mach_0a1b2c3d--p1","agentIds":["mach_0a1b2c3d--a1","local"],"from":"mach_0a1b2c3d--term_1","text":"mach_0a1b2c3d--a1 is the agent I mean","name":"mach_0a1b2c3d--x","mentionHints":[{"kind":"agent","id":"mach_0a1b2c3d--a1","name":"Mo","start":0}],"conversationId":"mach_99999999--c"}),
            "mach_0a1b2c3d"
        ),
        json!({"projectId":"p1","agentIds":["a1","local"],"from":"term_1","text":"mach_0a1b2c3d--a1 is the agent I mean","name":"mach_0a1b2c3d--x","mentionHints":[{"kind":"agent","id":"a1","name":"Mo","start":0}],"conversationId":"mach_99999999--c"})
    );
}

#[derive(Default)]
struct RealGit(AtomicUsize);
impl Git for RealGit {
    fn run(&self, args: &[String], cwd: &Path) -> podcode_core::dreams::Result<String> {
        self.0.fetch_add(1, Ordering::SeqCst);
        let mut command = Command::new("git");
        command
            .args([
                "-c",
                "user.name=t",
                "-c",
                "user.email=t@t",
                "-c",
                "commit.gpgsign=false",
                "-c",
                "core.fsmonitor=false",
                "-c",
                "core.hooksPath=/dev/null",
            ])
            .args(args)
            .current_dir(cwd);
        for key in [
            "GIT_DIR",
            "GIT_WORK_TREE",
            "GIT_INDEX_FILE",
            "GIT_COMMON_DIR",
        ] {
            command.env_remove(key);
        }
        let output = command.output()?;
        if !output.status.success() {
            return Err(
                std::io::Error::other(String::from_utf8_lossy(&output.stderr).to_string()).into(),
            );
        }
        Ok(String::from_utf8_lossy(&output.stdout).to_string())
    }
}
fn git(dir: &Path, args: &[&str]) -> String {
    RealGit::default()
        .run(&args.iter().map(|s| (*s).into()).collect::<Vec<_>>(), dir)
        .unwrap()
}
struct Repo {
    _dir: tempfile::TempDir,
    main: PathBuf,
    home: PathBuf,
    wt: PathBuf,
}
fn repo() -> Repo {
    let dir = tempfile::tempdir().unwrap();
    let main = dir.path().join("app");
    fs::create_dir(&main).unwrap();
    git(&main, &["init", "-q", "-b", "main"]);
    fs::write(main.join("a.txt"), "one\n").unwrap();
    git(&main, &["add", "-A"]);
    git(&main, &["commit", "-qm", "Base"]);
    let home = dir.path().join("home");
    let wt = home.join("workspace/feat");
    fs::create_dir_all(wt.parent().unwrap()).unwrap();
    git(
        &main,
        &[
            "worktree",
            "add",
            "-q",
            "-b",
            "feat/x",
            wt.to_str().unwrap(),
        ],
    );
    fs::write(wt.join("b.txt"), "two\n").unwrap();
    git(&wt, &["add", "-A"]);
    git(&wt, &["commit", "-qm", "Add b (X-1)"]);
    fs::write(wt.join("a.txt"), "one\nmore\nlines\n").unwrap();
    fs::write(wt.join("new.txt"), "new\n").unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&main, wt.join("node_modules")).unwrap();
    #[cfg(windows)]
    std::os::windows::fs::symlink_dir(&main, wt.join("node_modules")).unwrap();
    Repo {
        _dir: dir,
        main,
        home,
        wt,
    }
}
fn base_agent() -> Value {
    json!({"id":"a1","name":"Ada","engine":"claude","projectIds":["p1"],"worktree":null,"home":"/tmp/podcode-test/agents/a1","dreaming":false,"model":"","effort":"","autonomy":"ask","useMcp":false,"role":"dev","instructions":"","status":"idle","activity":"","currentTask":null,"sessionId":null,"createdAt":0,"lastActiveAt":0,"turnStartedAt":null,"unread":false,"costUsd":0,"tokens":0,"turns":0,"queued":0,"lastSummary":"","error":null})
}
fn working(root: &Path, branch: &str) -> Value {
    let mut agent = base_agent();
    agent["workingIn"] = json!({"projectId":"p1","root":root,"branch":if branch.is_empty() {Value::Null} else {json!(branch)},"at":1});
    agent
}
fn worktree(root: &Path, main: &Path) -> Value {
    let mut agent = base_agent();
    agent["worktree"] = json!({"path":root,"cwd":root,"branch":"feat/x","base":"main","baseCommit":"","repoRoot":main,"gitDir":main.join(".git")});
    agent
}
fn message(over: Value) -> Value {
    let mut m = json!({"id":"m","conversationId":"c","fromAgentId":"a1","fromName":"Ada","toAgentId":"s","toName":"Lead","text":"","expectsReply":false,"ts":1,"status":"delivered"});
    m.as_object_mut()
        .unwrap()
        .extend(over.as_object().unwrap().clone());
    m
}
fn read(
    agent: &Value,
    home: Option<&Path>,
    messages: &[Value],
    walks: &[Value],
    now: i64,
) -> Value {
    agent_produced(&Input {
        agent,
        home,
        messages,
        walkthroughs: walks,
        git: &RealGit::default(),
        now,
        cache: None,
        fresh: false,
    })
}
fn subjects(out: &Value) -> Vec<&str> {
    out["commits"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["subject"].as_str().unwrap())
        .collect()
}

#[test]
fn produced_own_commits_changes_walkthroughs_and_reports() {
    let r = repo();
    let walks = [
        json!({"id":"w1","agentId":"a1","agentName":"Ada","title":"Older","summary":"","stepCount":1,"createdAt":10,"projectId":null,"branch":null,"commit":null}),
        json!({"id":"w2","agentId":"a1","agentName":"Ada","title":"Newer","summary":"","stepCount":1,"createdAt":20,"projectId":"p1","branch":"feat/x","commit":"abc"}),
    ];
    let messages = [
        message(
            json!({"id":"r1","ts":5,"report":{"outcome":"passed","summary":"Tests pass.","evidence":"npm test"}}),
        ),
        message(
            json!({"id":"r2","ts":9,"report":{"outcome":"blocked","summary":"x".repeat(400),"evidence":""}}),
        ),
        message(json!({"id":"plain","ts":7,"text":"Just a message"})),
        message(
            json!({"id":"other","fromAgentId":"b2","ts":8,"report":{"outcome":"done","summary":"Not hers.","evidence":""}}),
        ),
    ];
    let out = read(
        &working(&r.wt, "feat/x"),
        Some(&r.home),
        &messages,
        &walks,
        42,
    );
    assert_eq!(out["at"], 42);
    assert_eq!(
        out["where"],
        json!({"folder":r.wt,"branch":"feat/x","own":true})
    );
    assert_eq!(subjects(&out), ["Add b (X-1)"]);
    assert!(regex::Regex::new("^[0-9a-f]{40}$")
        .unwrap()
        .is_match(out["commits"][0]["hash"].as_str().unwrap()));
    assert!(out["commits"][0]["at"].as_i64().unwrap() > 1_000_000_000_000);
    assert_eq!(out["uncommitted"], json!({"files":2,"added":3,"removed":0}));
    assert_eq!(
        out["walkthroughs"],
        json!([{"id":"w2","title":"Newer","createdAt":20,"branch":"feat/x","commit":"abc"},{"id":"w1","title":"Older","createdAt":10}])
    );
    assert_eq!(
        out["reports"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| (&r["messageId"], &r["outcome"]))
            .collect::<Vec<_>>(),
        vec![
            (&json!("r2"), &json!("blocked")),
            (&json!("r1"), &json!("passed"))
        ]
    );
    assert_eq!(out["reports"][0]["summary"].as_str().unwrap().len(), 300);
    let mut keys = out["reports"][1]
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect::<Vec<_>>();
    keys.sort();
    assert_eq!(
        keys,
        [
            "at",
            "conversationId",
            "messageId",
            "outcome",
            "summary",
            "toAgentId",
            "toName"
        ]
    );
}

#[test]
fn produced_reports_bind_only_to_the_handoff_issue() {
    let handoff = |id, issue: Option<Value>| {
        let mut d =
            json!({"kind":"implementation","task":"Build ACH-99 instead","acceptanceCriteria":""});
        if let Some(i) = issue {
            d["issue"] = i;
        }
        message(json!({"id":id,"fromAgentId":"s","toAgentId":"a1","ts":1,"delegation":d}))
    };
    let messages = [
        handoff(
            "d-issue",
            Some(json!({"id":"i77","key":"ACH-77","title":"Tab content"})),
        ),
        handoff("d-plain", None),
        message(
            json!({"id":"r-issue","ts":5,"replyTo":"d-issue","report":{"outcome":"passed","summary":"Built.","evidence":""}}),
        ),
        message(
            json!({"id":"r-plain","ts":4,"replyTo":"d-plain","report":{"outcome":"done","summary":"Mentions ACH-12 in its text.","evidence":""}}),
        ),
        message(
            json!({"id":"r-gone","ts":3,"replyTo":"not-kept","report":{"outcome":"passed","summary":"Its handoff is no longer kept.","evidence":""}}),
        ),
        message(
            json!({"id":"r-none","ts":2,"report":{"outcome":"passed","summary":"Answers nothing.","evidence":""}}),
        ),
    ];
    let out = read(&base_agent(), None, &messages, &[], 1);
    assert_eq!(
        out["reports"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| (
                r["messageId"].as_str().unwrap(),
                r.get("issueKey").and_then(Value::as_str)
            ))
            .collect::<Vec<_>>(),
        [
            ("r-issue", Some("ACH-77")),
            ("r-plain", None),
            ("r-gone", None),
            ("r-none", None)
        ]
    );
    assert!(out["reports"][1].get("issueKey").is_none());
}

#[test]
fn produced_worktree_and_shared_checkout_attribution() {
    let r = repo();
    let out = read(&worktree(&r.wt, &r.main), None, &[], &[], 1);
    assert_eq!(out["where"]["own"], true);
    assert_eq!(subjects(&out), ["Add b (X-1)"]);
    fs::write(r.main.join("a.txt"), "changed\n").unwrap();
    let out = read(&working(&r.main, "main"), Some(&r.home), &[], &[], 1);
    assert_eq!(
        out["where"],
        json!({"folder":r.main,"branch":"main","own":false})
    );
    assert_eq!(out["commits"], json!([]));
    assert_eq!(out["uncommitted"], json!({"files":1,"added":1,"removed":1}));
}

#[test]
fn produced_absent_data_stays_absent() {
    assert_eq!(
        read(&base_agent(), None, &[], &[], 1),
        json!({"at":1,"where":null,"commits":[],"uncommitted":null,"walkthroughs":[],"reports":[]})
    );
    let plain = tempfile::tempdir().unwrap();
    let out = read(&working(plain.path(), ""), None, &[], &[], 1);
    assert_eq!(
        out["where"],
        json!({"folder":plain.path(),"branch":null,"own":false})
    );
    assert_eq!(out["uncommitted"], Value::Null);
    assert_eq!(
        read(
            &working(&plain.path().join("missing"), ""),
            None,
            &[],
            &[],
            1
        )["where"],
        Value::Null
    );
}

#[test]
fn produced_rename_binary_untracked_lines_and_byte_budget() {
    let r = repo();
    git(&r.wt, &["mv", "b.txt", "c.txt"]);
    fs::write(r.wt.join("three.txt"), "x\ny\nz").unwrap();
    let mut blob = vec![10; 8191];
    blob.extend([0, 10]);
    fs::write(r.wt.join("blob.bin"), blob).unwrap();
    fs::create_dir(r.wt.join("dir")).unwrap();
    fs::write(r.wt.join("dir/inner.txt"), "in\n").unwrap();
    assert_eq!(
        read(&working(&r.wt, "feat/x"), Some(&r.home), &[], &[], 1)["uncommitted"],
        json!({"files":6,"added":7,"removed":0})
    );
    for i in 0..17 {
        fs::write(r.main.join(format!("file-{i}")), vec![120; 1024 * 1024]).unwrap();
    }
    assert_eq!(
        read(&working(&r.main, "main"), Some(&r.home), &[], &[], 1)["uncommitted"],
        json!({"files":17,"added":16,"removed":0})
    );
}

#[test]
fn produced_prefers_own_worktree_after_reading_user_checkout() {
    let r = repo();
    let mut agent = worktree(&r.wt, &r.main);
    agent["workingIn"] = working(&r.main, "main")["workingIn"].clone();
    let out = read(&agent, None, &[], &[], 1);
    assert_eq!(
        out["where"],
        json!({"folder":r.wt,"branch":"feat/x","own":true})
    );
    assert_eq!(subjects(&out), ["Add b (X-1)"]);
}

#[test]
fn produced_origin_base_without_local_branch() {
    let r = repo();
    let home = r._dir.path().join("home2");
    fs::create_dir(&home).unwrap();
    let clone = home.join("clone");
    git(
        r._dir.path(),
        &[
            "clone",
            "-q",
            r.main.to_str().unwrap(),
            clone.to_str().unwrap(),
        ],
    );
    git(&clone, &["checkout", "-q", "-b", "feat/y"]);
    git(&clone, &["branch", "-q", "-D", "main"]);
    fs::write(clone.join("y.txt"), "y\n").unwrap();
    git(&clone, &["add", "-A"]);
    git(&clone, &["commit", "-qm", "Add y"]);
    assert_eq!(
        subjects(&read(&working(&clone, "feat/y"), Some(&home), &[], &[], 1)),
        ["Add y"]
    );
    let mut agent = worktree(&clone, &clone);
    agent["worktree"]["branch"] = json!("feat/y");
    assert_eq!(subjects(&read(&agent, None, &[], &[], 1)), ["Add y"]);
}

#[test]
fn produced_cache_reuses_git_but_keeps_reports_fresh_and_invalidates() {
    let r = repo();
    let git = RealGit::default();
    let cache = ProducedCache::default();
    let agent = working(&r.wt, "feat/x");
    let read = |agent: &Value, now, fresh, messages: &[Value]| {
        agent_produced(&Input {
            agent,
            home: Some(&r.home),
            git: &git,
            cache: Some(&cache),
            now,
            fresh,
            messages,
            walkthroughs: &[],
        })
    };
    let first = read(&agent, 1000, false, &[]);
    let used = git.0.load(Ordering::SeqCst);
    assert!(used > 0);
    // The production API is synchronous; simultaneous callers share the same cache lock.
    let (a, b) = std::thread::scope(|s| {
        let a = s.spawn(|| read(&agent, 1000, false, &[]));
        let b = s.spawn(|| read(&agent, 1000, false, &[]));
        (a.join().unwrap(), b.join().unwrap())
    });
    assert_eq!(git.0.load(Ordering::SeqCst), used);
    assert_eq!(a["commits"], first["commits"]);
    assert_eq!(b["uncommitted"], first["uncommitted"]);
    let report = read(
        &agent,
        1250,
        false,
        &[message(
            json!({"id":"r","ts":2,"report":{"outcome":"done","summary":"New.","evidence":""}}),
        )],
    );
    assert_eq!(report["at"], first["at"]);
    assert_eq!(report["reports"].as_array().unwrap().len(), 1);
    assert_eq!(git.0.load(Ordering::SeqCst), used);
    assert_eq!(read(&agent, 1500, true, &[])["at"], 1500);
    assert_eq!(git.0.load(Ordering::SeqCst), used * 2);
    cache.invalidate("a1");
    read(&agent, 1000, false, &[]);
    assert_eq!(git.0.load(Ordering::SeqCst), used * 3);
    read(&agent, 1000 + PRODUCED_TTL_MS, false, &[]);
    assert_eq!(git.0.load(Ordering::SeqCst), used * 4);
    let mut moved = working(&r.main, "main");
    moved["workingIn"]["at"] = json!(2);
    read(&moved, 1000 + PRODUCED_TTL_MS, false, &[]);
    assert!(git.0.load(Ordering::SeqCst) > used * 4);
}

#[test]
fn super_claude_policy_allows_issue_tools_but_developer_policy_does_not() {
    use podcode_core::turns::claude_policy::{claude_tool_policy, super_may_use};
    for name in [
        "list_issues",
        "add_issue",
        "update_issue",
        "complete_issue",
        "delegate_task",
    ] {
        assert!(super_may_use(&format!("mcp__podcode__{name}")), "{name}");
    }
    let allowed = claude_tool_policy(
        &json!({"role":"super","autonomy":"readonly","useMcp":false}),
        true,
    )
    .allowed_tools
    .unwrap_or_default();
    for name in ["list_issues", "add_issue", "update_issue", "delegate_task"] {
        assert!(allowed.contains(&format!("mcp__podcode__{name}")), "{name}");
    }
    let dev = claude_tool_policy(
        &json!({"role":"dev","autonomy":"full","useMcp":false}),
        true,
    )
    .allowed_tools
    .unwrap_or_default();
    assert!(!dev.contains(&"mcp__podcode__add_issue".into()));
}

#[test]
fn native_board_actions_are_local_only() {
    for action in ["retry", "release", "cancel"] {
        let key = format!("POST /api/super/issues/:issueId/{action}");
        assert!(
            podcode_core::remote_routes::local_only_reason(&key).is_some(),
            "{action}"
        );
        assert!(
            !podcode_core::remote_routes::device_may_reach(
                "POST",
                &format!("/api/super/issues/issue-1/{action}")
            ),
            "{action}"
        );
    }
}

#[test]
fn claim_tool_descriptions_are_unique_and_not_repeated_in_native_prompts() {
    use podcode_core::prompts::instructions::{
        comms_instructions, role_instructions, system_instructions, AgentView, PromptContext,
    };
    let catalog: serde_json::Value =
        serde_json::from_str(include_str!("../../podcode-mcp/tools.json")).unwrap();
    let roles: serde_json::Value =
        serde_json::from_str(include_str!("../src/prompts/instructions/roles.json")).unwrap();
    let mut prompts = comms_instructions().to_owned();
    for role in roles.as_object().unwrap().keys() {
        prompts.push_str(role_instructions(role));
    }
    for role in ["dev", "reviewer", "super"] {
        prompts.push_str(&system_instructions(
            &AgentView {
                name: role.into(),
                role: role.into(),
                instructions: String::new(),
                home: "/test/home".into(),
                project_ids: None,
                worktree: None,
            },
            None,
            &PromptContext::default(),
        ));
    }
    for variant in ["ordinary", "executive"] {
        let listed: Vec<_> = catalog["tools"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|t| t["variants"][variant] == true)
            .collect();
        for name in [
            "list_ready_issues",
            "claim_issue",
            "release_issue",
            "submit_issue",
            "review_issue",
            "schedule_checkback",
            "cancel_checkback",
            "watch_issue",
            "unwatch_issue",
        ] {
            let found: Vec<_> = listed.iter().filter(|t| t["name"] == name).collect();
            assert_eq!(found.len(), 1, "{name}: registered once ({variant})");
            let description = found[0]["description"].as_str().unwrap();
            assert!(description.len() > 40, "{name}: described");
            let mut start = 0;
            let mut sentences = Vec::new();
            for (i, c) in description.char_indices() {
                if matches!(c, '.' | ':' | ';')
                    && description[i + 1..]
                        .chars()
                        .next()
                        .is_some_and(char::is_whitespace)
                {
                    sentences.push(description[start..=i].trim_start());
                    start = i + 1;
                }
            }
            sentences.push(description[start..].trim_start());
            for sentence in sentences.into_iter().filter(|s| s.len() >= 40) {
                assert!(
                    !prompts.contains(sentence),
                    "{name}: {sentence} repeated in prompt"
                );
                for other in listed.iter().filter(|t| t["name"] != name) {
                    assert!(
                        !other["description"]
                            .as_str()
                            .unwrap_or("")
                            .contains(sentence),
                        "{name}: {sentence} repeated in {}",
                        other["name"]
                    );
                }
            }
        }
    }
}

// The Rust relay applies backpressure by awaiting writes, rather than JS pause/resume counters.
// These use the production relay with a bounded page stream and a real loopback upgrade.
mod relay_ports {
    use super::*;
    use futures_util::{SinkExt, StreamExt};
    use podcode_core::machines::{
        core::{
            BoxFuture, CallOptions, CallResult, Caller, Deps, Dest, Feeds, LocalView, Machines,
            Timings,
        },
        relay::{attach_terminal, TERMINAL_HOLD},
        route::{ConnectError, DirectRoute, MachineTarget},
    };
    use serde_json::Map;
    use std::{
        pin::Pin,
        sync::{atomic::AtomicBool, Arc, Mutex, Weak},
        task::{Context, Poll, Waker},
        time::Duration,
    };
    use tokio::{
        io::{AsyncRead, AsyncWrite, DuplexStream, ReadBuf},
        net::{TcpListener, TcpStream},
    };
    use tokio_tungstenite::{
        tungstenite::{
            handshake::server::{Request, Response},
            protocol::Role,
            Message,
        },
        WebSocketStream,
    };
    const ID: &str = "mach_0a1b2c3d";
    pub(super) struct Unused;
    impl LocalView for Unused {
        fn snapshot(&self) -> BoxFuture<'_, Option<Value>> {
            Box::pin(async { None })
        }
        fn terminals(&self) -> BoxFuture<'_, Option<Vec<Value>>> {
            Box::pin(async { None })
        }
        fn busy(&self, _: Vec<String>) -> BoxFuture<'_, Option<Map<String, Value>>> {
            Box::pin(async { None })
        }
    }
    impl Caller for Unused {
        fn call(
            &self,
            _: Dest,
            _: CallOptions,
        ) -> BoxFuture<'static, Result<CallResult, ConnectError>> {
            panic!("no HTTP calls in a connected relay fixture")
        }
    }
    impl Feeds for Unused {
        fn open(&self, _: Weak<Machines>, _: &str, _: u64, _: &str, _: &MachineTarget, _: &str) {
            panic!("no background feed in this fixture")
        }
        fn close(&self, _: &str, _: u64) {}
    }
    async fn rig() -> (tempfile::TempDir, Arc<Machines>, TcpListener) {
        let dir = tempfile::tempdir().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let mut store = super::store(dir.path(), Box::new(PlainSealer));
        store.put(&record(), &token()).await.unwrap();
        let m = Machines::new(Deps {
            store,
            hub: Arc::new(|_| {}),
            local: Arc::new(Unused),
            local_network: None,
            route: Arc::new(DirectRoute {
                dial: Some(Arc::new(move |_, _| ("127.0.0.1".into(), port))),
            }),
            caller: Arc::new(Unused),
            feeds: Arc::new(Unused),
            timings: Timings::default(),
            device_name: Arc::new(|| "Laptop".into()),
            now: Arc::new(|| 1000.0),
            ids: Box::new(|n| vec![1; n]),
            nonces: Box::new(|n| vec![2; n]),
        });
        m.get(ID).unwrap().lock().state = "connected";
        (dir, m, listener)
    }
    async fn accept(socket: TcpStream) -> WebSocketStream<TcpStream> {
        tokio_tungstenite::accept_hdr_async(socket, |req: &Request, mut res: Response| {
            assert_eq!(req.uri().path(), "/ws/terminal/t1");
            res.headers_mut()
                .insert("sec-websocket-protocol", "podcode.v1".parse().unwrap());
            Ok(res)
        })
        .await
        .unwrap()
    }
    async fn bounded<F: std::future::Future>(f: F) -> F::Output {
        tokio::time::timeout(Duration::from_secs(5), f)
            .await
            .expect("relay completed within five seconds")
    }
    #[tokio::test]
    async fn early_keystrokes_are_ordered_and_overflow_closes_without_flushing() {
        let (_dir, m, listener) = rig().await;
        for flood in [false, true] {
            let (ours, theirs) = tokio::io::duplex(2 * TERMINAL_HOLD);
            let relay_side = WebSocketStream::from_raw_socket(ours, Role::Server, None).await;
            let mut page = WebSocketStream::from_raw_socket(theirs, Role::Client, None).await;
            let relay = tokio::spawn(attach_terminal(m.clone(), format!("{ID}--t1"), relay_side));
            let (socket, _) = bounded(listener.accept()).await.unwrap();
            // Delay the upstream handshake: nothing can be forwarded before it opens.
            if flood {
                page.send(Message::binary(vec![0; TERMINAL_HOLD * 4 / 5]))
                    .await
                    .unwrap();
                page.send(Message::binary(vec![0; TERMINAL_HOLD * 4 / 5]))
                    .await
                    .unwrap();
                let Some(Ok(Message::Close(Some(frame)))) = bounded(page.next()).await else {
                    panic!("overflow must close")
                };
                assert_eq!(u16::from(frame.code), 1009);
                bounded(relay).await.unwrap();
                // The pending connection is dropped; even a subsequent open cannot flush held input.
                let result = tokio_tungstenite::accept_async(socket).await;
                if let Ok(mut upstream) = result {
                    assert!(bounded(upstream.next())
                        .await
                        .is_none_or(|m| m.is_err() || matches!(m, Ok(Message::Close(_)))));
                }
            } else {
                page.send(Message::binary(b"ls".to_vec())).await.unwrap();
                page.send(Message::binary(b"\n".to_vec())).await.unwrap();
                assert!(
                    !relay.is_finished(),
                    "waiting for upstream rather than closing the page"
                );
                let mut upstream = accept(socket).await;
                assert_eq!(
                    bounded(upstream.next()).await.unwrap().unwrap(),
                    Message::binary(b"ls".to_vec())
                );
                assert_eq!(
                    bounded(upstream.next()).await.unwrap().unwrap(),
                    Message::binary(b"\n".to_vec())
                );
                upstream.send(Message::text("still open")).await.unwrap();
                assert_eq!(
                    bounded(page.next()).await.unwrap().unwrap(),
                    Message::text("still open")
                );
                page.close(None).await.unwrap();
                bounded(relay).await.unwrap();
            }
        }
        m.close();
    }
    #[derive(Default)]
    struct Gate {
        blocked: AtomicBool,
        waiting: AtomicBool,
        writes: AtomicUsize,
        waker: Mutex<Option<Waker>>,
    }
    struct Gated {
        io: DuplexStream,
        gate: Arc<Gate>,
    }
    impl AsyncRead for Gated {
        fn poll_read(
            mut self: Pin<&mut Self>,
            cx: &mut Context<'_>,
            buf: &mut ReadBuf<'_>,
        ) -> Poll<std::io::Result<()>> {
            Pin::new(&mut self.io).poll_read(cx, buf)
        }
    }
    impl AsyncWrite for Gated {
        fn poll_write(
            mut self: Pin<&mut Self>,
            cx: &mut Context<'_>,
            buf: &[u8],
        ) -> Poll<std::io::Result<usize>> {
            if self.gate.blocked.load(Ordering::SeqCst) {
                self.gate.waiting.store(true, Ordering::SeqCst);
                *self.gate.waker.lock().unwrap() = Some(cx.waker().clone());
                return Poll::Pending;
            }
            let result = Pin::new(&mut self.io).poll_write(cx, buf);
            if matches!(result, Poll::Ready(Ok(n)) if n > 0) {
                self.gate.writes.fetch_add(1, Ordering::SeqCst);
            }
            result
        }
        fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
            Pin::new(&mut self.io).poll_flush(cx)
        }
        fn poll_shutdown(
            mut self: Pin<&mut Self>,
            cx: &mut Context<'_>,
        ) -> Poll<std::io::Result<()>> {
            Pin::new(&mut self.io).poll_shutdown(cx)
        }
    }
    #[tokio::test]
    async fn a_slow_page_holds_the_relay_then_resumes_in_order_and_closed_pages_are_not_written() {
        let (_dir, m, listener) = rig().await;
        let (ours, theirs) = tokio::io::duplex(64);
        let gate = Arc::new(Gate::default());
        let side = WebSocketStream::from_raw_socket(
            Gated {
                io: ours,
                gate: gate.clone(),
            },
            Role::Server,
            None,
        )
        .await;
        let mut page = WebSocketStream::from_raw_socket(theirs, Role::Client, None).await;
        let relay = tokio::spawn(attach_terminal(m.clone(), format!("{ID}--t1"), side));
        let (socket, _) = bounded(listener.accept()).await.unwrap();
        let mut upstream = accept(socket).await;
        upstream.send(Message::text("a")).await.unwrap();
        assert_eq!(
            bounded(page.next()).await.unwrap().unwrap(),
            Message::text("a")
        );
        let before = gate.writes.load(Ordering::SeqCst);
        gate.blocked.store(true, Ordering::SeqCst);
        upstream.send(Message::text("b")).await.unwrap();
        upstream.send(Message::text("c")).await.unwrap();
        bounded(async {
            while !gate.waiting.load(Ordering::SeqCst) {
                tokio::task::yield_now().await;
            }
        })
        .await;
        for _ in 0..50 {
            tokio::task::yield_now().await;
        }
        assert_eq!(
            gate.writes.load(Ordering::SeqCst),
            before,
            "no writes until the slow side drains"
        );
        assert!(
            !relay.is_finished(),
            "backpressure does not close the relay"
        );
        gate.blocked.store(false, Ordering::SeqCst);
        gate.waker.lock().unwrap().take().unwrap().wake();
        assert_eq!(
            bounded(page.next()).await.unwrap().unwrap(),
            Message::text("b")
        );
        assert_eq!(
            bounded(page.next()).await.unwrap().unwrap(),
            Message::text("c")
        );
        page.close(None).await.unwrap();
        bounded(relay).await.unwrap();
        let closed_writes = gate.writes.load(Ordering::SeqCst);
        let _ = upstream.send(Message::text("d")).await;
        assert_eq!(
            gate.writes.load(Ordering::SeqCst),
            closed_writes,
            "closed page never receives d"
        );
        m.close();
    }
}

mod machine_connection_ports {
    use super::relay_ports::Unused;
    use super::*;
    use podcode_core::machines::{
        core::{BoxFuture, CallOptions, CallResult, Caller, Deps, Dest, Feeds, Machines, Timings},
        forward::{Outcome, Request},
        route::{ConnectError, DirectRoute, MachineTarget},
    };
    use std::sync::{Arc, Weak};
    struct Answer {
        version: u32,
    }
    impl Caller for Answer {
        fn call(
            &self,
            _: Dest,
            o: CallOptions,
        ) -> BoxFuture<'static, Result<CallResult, ConnectError>> {
            let version = self.version;
            Box::pin(async move {
                if version == 0 {
                    return Err(ConnectError::new("ECONNREFUSED", "connection refused"));
                }
                let status = if o.path == "/api/remote/pair" {
                    201
                } else {
                    200
                };
                let mut body = json!({"machine":"mac-mini","apiVersion":version,"server":{"version":"9.0.0","commit":"abc1234","build":null}});
                if status == 201 {
                    body["token"] = json!(token());
                    body["device"] = json!({"id":"dev_0123456789abcdef","name":"M3 laptop","createdAt":1,"lastSeenAt":1,"lastAddress":null});
                }
                Ok(CallResult {
                    status,
                    headers: vec![("content-type".into(), "application/json".into())],
                    body: body.to_string().into_bytes(),
                })
            })
        }
    }
    struct Connected;
    impl Feeds for Connected {
        fn open(
            &self,
            m: Weak<Machines>,
            id: &str,
            feed: u64,
            _: &str,
            _: &MachineTarget,
            _: &str,
        ) {
            let id = id.to_string();
            tokio::spawn(async move {
                if let Some(m) = m.upgrade() {
                    m.feed_event(
                        &id,
                        Some(feed),
                        json!({"type":"snapshot","data":{"agents":[],"projects":[]}}),
                    )
                    .await;
                }
            });
        }
        fn close(&self, _: &str, _: u64) {}
    }
    fn machine(store: MachineStore, version: u32, probe: &'static str) -> Arc<Machines> {
        Machines::new(Deps {
            store,
            hub: Arc::new(|_| {}),
            local: Arc::new(Unused),
            local_network: Some(Arc::new(move || Box::pin(async move { Ok(probe.into()) }))),
            route: Arc::new(DirectRoute { dial: None }),
            caller: Arc::new(Answer { version }),
            feeds: Arc::new(Connected),
            timings: Timings {
                backoff: Arc::new(|_| 100.0),
                ..Default::default()
            },
            device_name: Arc::new(|| "M3 laptop".into()),
            now: Arc::new(|| 1000.0),
            ids: Box::new(|n| vec![1; n]),
            nonces: Box::new(|n| vec![2; n]),
        })
    }
    async fn post(m: &Machines, link: &str) -> (u16, Value) {
        let body = json!({"link":link}).to_string().into_bytes();
        let out = m
            .serve(&Request {
                method: "POST".into(),
                target: "/api/machines".into(),
                headers: vec![
                    ("content-type".into(), "application/json".into()),
                    ("content-length".into(), body.len().to_string()),
                ],
                body,
            })
            .await;
        let Outcome::Reply(r) = out else {
            panic!("machine route must answer")
        };
        (r.status, serde_json::from_slice(&r.body).unwrap())
    }
    fn link(host: &str, port: u16, code: char) -> String {
        format!(
            "podcode://{host}:{port}/pair#{}",
            code.to_string().repeat(43)
        )
    }
    #[tokio::test]
    async fn newer_remote_api_is_update_needed_without_a_retry() {
        let dir = tempfile::tempdir().unwrap();
        let m = machine(store(dir.path(), Box::new(PlainSealer)), 2, "granted");
        let (status, _) = post(&m, &link("192.168.0.200", 4330, 'B')).await;
        assert_eq!(status, 201);
        m.settle().await;
        let view = &m.list()[0];
        assert_eq!(view["state"], "update-needed");
        assert_eq!(view["apiVersion"], 2);
        assert_eq!(view["server"]["version"], "9.0.0");
        assert_eq!(view["retryAt"], Value::Null);
        assert!(view["message"].as_str().unwrap().contains("Update"));
        m.close();
    }
    #[tokio::test]
    async fn unsafe_pairing_links_and_a_dead_address_preserve_status_codes_and_hide_the_code() {
        let dir = tempfile::tempdir().unwrap();
        let m = machine(store(dir.path(), Box::new(PlainSealer)), 0, "granted");
        for value in [
            "nonsense".into(),
            "https://example.com".into(),
            link("8.8.8.8", 4330, 'C'),
            link("127.0.0.1", 4320, 'C'),
            link("0.0.0.0", 4330, 'C'),
        ] {
            let (status, body) = post(&m, &value).await;
            assert_eq!(status, 400, "{value}");
            assert_eq!(body["code"], "bad-link");
            assert!(!body.to_string().contains("CCCC"));
        }
        let (status, body) = post(&m, &link("10.9.9.9", 4330, 'C')).await;
        assert_eq!(status, 502);
        assert_eq!(body["code"], "unreachable");
        assert!(m.list().is_empty());
        m.close();
    }
    #[tokio::test]
    async fn only_a_lan_host_with_an_ungranted_probe_is_local_network_blocked() {
        for (probe, host, code, want) in [
            (
                "blocked",
                "192.168.0.200",
                "EHOSTUNREACH",
                "local-network-blocked",
            ),
            (
                "unknown",
                "192.168.0.200",
                "EHOSTUNREACH",
                "local-network-blocked",
            ),
            ("granted", "192.168.0.200", "EHOSTUNREACH", "unreachable"),
            ("blocked", "100.101.102.103", "EHOSTUNREACH", "unreachable"),
            ("blocked", "192.168.0.200", "ECONNREFUSED", "unreachable"),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let m = machine(store(dir.path(), Box::new(PlainSealer)), 0, probe);
            assert_eq!(
                m.classify(&ConnectError::new(code, "no route"), host, 4330, None)
                    .await
                    .0,
                want
            );
            m.close();
        }
    }
    struct Flaky(Arc<AtomicUsize>);
    impl Sealer for Flaky {
        fn kind(&self) -> SealKind {
            SealKind::SafeStorage
        }
        fn seal<'a>(&'a self, token: &'a str) -> SealFuture<'a> {
            Box::pin(async move { Some(BASE64.encode(token.as_bytes())) })
        }
        fn open<'a>(&'a self, sealed: &'a str) -> SealFuture<'a> {
            Box::pin(async move {
                if self.0.fetch_add(1, Ordering::SeqCst) == 0 {
                    None
                } else {
                    String::from_utf8(BASE64.decode(sealed.as_bytes()).ok()?).ok()
                }
            })
        }
    }
    #[tokio::test]
    async fn a_sealed_token_that_fails_to_open_once_is_retried_and_connects() {
        let dir = tempfile::tempdir().unwrap();
        let opens = Arc::new(AtomicUsize::new(0));
        let mut first = store(dir.path(), Box::new(Flaky(opens.clone())));
        first.put(&record(), &token()).await.unwrap();
        let mut reopened = store(dir.path(), Box::new(Flaky(opens.clone())));
        reopened.load();
        let m = machine(reopened, 1, "granted");
        m.start();
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while m.list()[0]["state"] != "connected" {
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(
            opens.load(Ordering::SeqCst),
            2,
            "first open failed; retry opened it"
        );
        m.close();
    }
}

mod machine_identity_ports {
    use super::relay_ports::Unused;
    use super::*;
    use podcode_core::machines::{
        core::{BoxFuture, CallOptions, CallResult, Caller, Deps, Dest, Feeds, Machines, Timings},
        forward::{Outcome, Request},
        route::{ConnectError, DirectRoute, MachineTarget},
    };
    use podcode_core::remote_store::{os_entropy, PairResult, RemoteAccess};
    use std::sync::{atomic::AtomicBool, Arc, Mutex, Weak};

    struct Peers {
        _dirs: Vec<tempfile::TempDir>,
        access: Vec<Mutex<RemoteAccess>>,
        swapped: AtomicBool,
        seen_spoof: Mutex<Vec<Value>>,
        relay_token: String,
    }
    impl Peers {
        fn new() -> Arc<Self> {
            let dirs: Vec<_> = (0..2).map(|_| tempfile::tempdir().unwrap()).collect();
            let mut access: Vec<_> = dirs
                .iter()
                .map(|d| RemoteAccess::new(d.path(), Box::new(|| 1000.0), os_entropy()))
                .collect();
            let (code, _) = access[0].create_pairing();
            let PairResult::Paired { token, .. } = access[0]
                .redeem(Some(&json!(code)), Some(&json!("B")), None)
                .unwrap()
            else {
                panic!("relay device pairs")
            };
            Arc::new(Self {
                _dirs: dirs,
                access: access.into_iter().map(Mutex::new).collect(),
                swapped: AtomicBool::new(false),
                seen_spoof: Mutex::new(vec![]),
                relay_token: token,
            })
        }
        fn link(&self, host: &str, peer: usize) -> String {
            let (code, _) = self.access[peer].lock().unwrap().create_pairing();
            format!("podcode://{host}:4330/pair#{code}")
        }
        fn instance(&self, peer: usize) -> String {
            self.access[peer].lock().unwrap().instance_id().unwrap()
        }
    }
    impl Caller for Peers {
        fn call(
            &self,
            dest: Dest,
            o: CallOptions,
        ) -> BoxFuture<'static, Result<CallResult, ConnectError>> {
            let spoof = dest.host == "192.168.0.66";
            let mut a = self.access[usize::from(self.swapped.load(Ordering::SeqCst))]
                .lock()
                .unwrap();
            let body: Value = o
                .body
                .as_ref()
                .map(|b| serde_json::from_slice(b).unwrap())
                .unwrap_or(Value::Null);
            if spoof {
                self.seen_spoof
                    .lock()
                    .unwrap()
                    .push(json!({"path":o.path,"token":o.token,"body":body}));
            }
            let (status, answer) = match o.path.as_str() {
                "/api/remote/pair" => {
                    let (token, device) = if spoof {
                        (
                            format!("dev_fedcba9876543210.{}", "Z".repeat(43)),
                            json!({"id":"dev_fedcba9876543210","name":"M3 laptop","createdAt":1,"lastSeenAt":1,"lastAddress":null}),
                        )
                    } else {
                        let PairResult::Paired { token, device } =
                            a.redeem(body.get("code"), body.get("name"), None).unwrap()
                        else {
                            panic!("fresh pairing code")
                        };
                        (token, device.to_json())
                    };
                    (
                        201,
                        json!({"token":token,"device":device,"machine":"mac-mini","instanceId":a.instance_id().unwrap(),"apiVersion":1,"server":null}),
                    )
                }
                "/api/remote/hello" => {
                    if !spoof {
                        assert!(a
                            .verify(o.token.as_ref().map(|s| json!(s)).as_ref(), None)
                            .unwrap()
                            .is_some());
                    }
                    (
                        200,
                        json!({"device":{},"machine":"mac-mini","instanceId":a.instance_id().unwrap(),"platform":"darwin","apiVersion":1,"server":null}),
                    )
                }
                "/api/remote/prove" => {
                    let auth = if spoof {
                        &self.relay_token
                    } else {
                        o.token.as_ref().unwrap()
                    };
                    assert!(a.verify(Some(&json!(auth)), None).unwrap().is_some());
                    let host = if spoof {
                        "100.64.0.7:4330".into()
                    } else {
                        format!("{}:{}", dest.host, dest.port)
                    };
                    (
                        200,
                        json!({"proof":a.prove(body.get("deviceId"), &host, body.get("nonce")).unwrap()}),
                    )
                }
                path => panic!("unexpected peer route {path}"),
            };
            Box::pin(async move {
                Ok(CallResult {
                    status,
                    headers: vec![("content-type".into(), "application/json".into())],
                    body: answer.to_string().into_bytes(),
                })
            })
        }
    }
    struct Feed;
    impl Feeds for Feed {
        fn open(
            &self,
            m: Weak<Machines>,
            id: &str,
            feed: u64,
            _: &str,
            _: &MachineTarget,
            _: &str,
        ) {
            let id = id.to_owned();
            tokio::spawn(async move {
                if let Some(m) = m.upgrade() {
                    m.feed_event(&id,Some(feed),json!({"type":"snapshot","data":{"agents":[{"id":"mo","name":"Mo","engine":"claude","status":"idle"}],"projects":[]}})).await;
                }
            });
        }
        fn close(&self, _: &str, _: u64) {}
    }
    fn rig() -> (tempfile::TempDir, Arc<Machines>, Arc<Peers>) {
        let dir = tempfile::tempdir().unwrap();
        let peers = Peers::new();
        let m = Machines::new(Deps {
            store: store(dir.path(), Box::new(PlainSealer)),
            hub: Arc::new(|_| {}),
            local: Arc::new(Unused),
            local_network: None,
            route: Arc::new(DirectRoute { dial: None }),
            caller: peers.clone(),
            feeds: Arc::new(Feed),
            timings: Timings::default(),
            device_name: Arc::new(|| "M3 laptop".into()),
            now: Arc::new(|| 1000.0),
            ids: os_entropy(),
            nonces: os_entropy(),
        });
        (dir, m, peers)
    }
    async fn add(m: &Machines, link: String) -> Value {
        let body = json!({"link":link}).to_string().into_bytes();
        let Outcome::Reply(r) = m
            .serve(&Request {
                method: "POST".into(),
                target: "/api/machines".into(),
                headers: vec![
                    ("content-type".into(), "application/json".into()),
                    ("content-length".into(), body.len().to_string()),
                ],
                body,
            })
            .await
        else {
            panic!("pair route")
        };
        assert_eq!(r.status, 201, "{}", String::from_utf8_lossy(&r.body));
        let result = serde_json::from_slice(&r.body).unwrap();
        m.settle().await;
        result
    }
    fn persisted(dir: &Path) -> MachineStore {
        let mut s = store(dir, Box::new(PlainSealer));
        s.load();
        s
    }
    #[tokio::test]
    async fn native_paired_objects_are_namespaced() {
        let (_dir, m, p) = rig();
        let view = add(&m, p.link("100.64.0.7", 0)).await;
        assert_eq!(
            p.access[0]
                .lock()
                .unwrap()
                .devices()
                .iter()
                .find(|device| device.id == view["deviceId"].as_str().unwrap())
                .unwrap()
                .name,
            "M3 laptop"
        );
        let id = view["id"].as_str().unwrap();
        m.feed_event(id, None, json!({"type":"snapshot","data":{"agents":[{"id":"mo","name":"Mo","engine":"claude","status":"idle","projectIds":["app"]}],"projects":[{"id":"app","name":"App"}]}})).await;
        let paired = m.paired();
        let agents: Vec<_> = paired["agents"]
            .as_array()
            .unwrap()
            .iter()
            .map(|a| json!([a["id"], a["machine"]]))
            .collect();
        assert_eq!(
            agents,
            vec![json!([format!("{id}--mo"),{"id":id,"name":view["name"]}])]
        );
        let projects: Vec<_> = paired["projects"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| p["id"].clone())
            .collect();
        assert_eq!(projects, vec![json!(format!("{id}--app"))]);
        m.close();
    }
    #[tokio::test]
    async fn one_instance_reached_by_lan_then_tailscale_is_one_machine_and_one_agent() {
        let (dir, m, p) = rig();
        let first = add(&m, p.link("192.168.0.200", 0)).await;
        let second = add(&m, p.link("100.64.0.7", 0)).await;
        assert_eq!(second["id"], first["id"]);
        let list = m.list();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0]["host"], "100.64.0.7");
        let snapshot = m.snapshot(json!({"agents":[],"projects":[]}));
        assert_eq!(
            snapshot["agents"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|a| a.get("machine").is_some())
                .count(),
            1
        );
        assert_eq!(
            persisted(dir.path()).list()[0].instance_id,
            Some(p.instance(0))
        );
        assert!(regex::Regex::new(r"^inst_[0-9a-f]{16}$")
            .unwrap()
            .is_match(&p.instance(0)));
        m.close();
    }
    #[tokio::test]
    async fn a_relayed_instance_proof_cannot_take_over_the_record_or_receive_its_secret() {
        let (dir, m, p) = rig();
        let real = add(&m, p.link("100.64.0.7", 0)).await;
        let id = real["id"].as_str().unwrap();
        let mut before_store = persisted(dir.path());
        let before = before_store.get(id).unwrap();
        let token_before = before_store.token(id).await.unwrap();
        assert_eq!(before.instance_id, Some(p.instance(0)));
        let other = add(
            &m,
            format!("podcode://192.168.0.66:4330/pair#{}", "D".repeat(43)),
        )
        .await;
        assert_ne!(other["id"], real["id"]);
        assert!(other["name"].as_str().unwrap().contains("192.168.0.66"));
        assert_eq!(m.list().len(), 2);
        let mut after = persisted(dir.path());
        assert_eq!(after.get(id), Some(before));
        assert_eq!(after.token(id).await, Some(token_before.clone()));
        let seen = p.seen_spoof.lock().unwrap();
        assert!(!seen.iter().any(|v| v.to_string().contains(&token_before)
            || v.to_string()
                .contains(token_before.split('.').nth(1).unwrap())));
        assert!(seen.iter().any(|v| v["path"] == "/api/remote/prove"));
        drop(seen);
        m.close();
    }
    #[tokio::test]
    async fn another_instance_at_the_same_address_keeps_both_records_and_the_old_token() {
        let (dir, m, p) = rig();
        let a = add(&m, p.link("100.64.0.7", 0)).await;
        let aid = a["id"].as_str().unwrap();
        let token_before = persisted(dir.path()).token(aid).await;
        p.swapped.store(true, Ordering::SeqCst);
        let b = add(&m, p.link("100.64.0.7", 1)).await;
        assert_ne!(b["id"], a["id"]);
        let list = m.list();
        assert_eq!(list.len(), 2);
        assert!(list.iter().all(|v| v["host"] == "100.64.0.7"));
        let mut after = persisted(dir.path());
        assert_eq!(after.token(aid).await, token_before);
        assert_eq!(
            after.get(b["id"].as_str().unwrap()).unwrap().instance_id,
            Some(p.instance(1))
        );
        m.close();
    }
}

mod machine_usage_pr_ports {
    use super::relay_ports::Unused;
    use super::*;
    use podcode_core::machines::{
        core::{BoxFuture, CallOptions, CallResult, Caller, Deps, Dest, Feeds, Machines, Timings},
        forward::{Outcome, Request},
        route::{ConnectError, DirectRoute, MachineTarget},
    };
    use std::sync::{Arc, Mutex, Weak};
    const ID: &str = "mach_0a1b2c3d";
    fn meter() -> Value {
        json!({"windows":[{"usedPercent":42,"minutes":300}],"updatedAt":1})
    }
    fn detail() -> Value {
        json!({"id":"okikorg/app#7","files":[{"path":"a.ts","additions":1,"deletions":0}]})
    }
    struct Peer {
        asked: Mutex<Vec<String>>,
    }
    impl Caller for Peer {
        fn call(
            &self,
            _: Dest,
            o: CallOptions,
        ) -> BoxFuture<'static, Result<CallResult, ConnectError>> {
            assert_eq!(
                o.token,
                Some(token()),
                "only the device token reaches the peer"
            );
            let mut asked = self.asked.lock().unwrap();
            let (status, body) = match o.path.as_str() {
                "/api/remote/hello" => (
                    200,
                    json!({"machine":"mac-mini","apiVersion":1,"capabilities":["prs","usage"],"engines":{"claude":{"available":true}}}),
                ),
                "/api/github/prs?refresh=1" => {
                    asked.push("prs refresh".into());
                    (
                        200,
                        json!({"pullRequests":[{"id":"okikorg/app#7","repo":"okikorg/app","number":7,"title":"Add it","url":"https://github.com/okikorg/app/pull/7","state":"open","author":"a","authorIsBot":false,"agentId":"agent-1","branch":"feat/x","updatedAt":"","body":"","checks":[],"checksSummary":{"total":0,"passed":0,"failed":0,"pending":0},"reviews":[],"reviewDecision":null,"projects":[{"id":"project-1","name":"app"}]}],"skipped":[],"fetchedAt":1}),
                    )
                }
                "/api/github/prs/detail?repo=okikorg%2Fapp&number=7" => {
                    asked.push("detail okikorg/app#7".into());
                    (200, detail())
                }
                "/api/usage/claude" => {
                    asked.push("usage claude".into());
                    (200, meter())
                }
                "/api/usage/claude/refresh" => {
                    assert_eq!(o.method, "POST");
                    asked.push("usage claude refresh".into());
                    (200, meter())
                }
                "/api/usage/codex" => (404, json!({"error":"No usage for that engine."})),
                _ => panic!("unexpected request {} {}", o.method, o.path),
            };
            Box::pin(async move {
                Ok(CallResult {
                    status,
                    headers: vec![("content-type".into(), "application/json".into())],
                    body: body.to_string().into_bytes(),
                })
            })
        }
    }
    struct Connected;
    impl Feeds for Connected {
        fn open(
            &self,
            m: Weak<Machines>,
            id: &str,
            feed: u64,
            _: &str,
            _: &MachineTarget,
            _: &str,
        ) {
            let id = id.to_owned();
            tokio::spawn(async move {
                if let Some(m) = m.upgrade() {
                    m.feed_event(
                        &id,
                        Some(feed),
                        json!({"type":"snapshot","data":{"agents":[],"projects":[],"engines":{"claude":{"available":true}}}}),
                    )
                    .await;
                }
            });
        }
        fn close(&self, _: &str, _: u64) {}
    }
    async fn call(m: &Machines, method: &str, path: &str) -> (u16, Value) {
        let Outcome::Reply(reply) = m
            .serve(&Request {
                method: method.into(),
                target: path.into(),
                headers: vec![("x-podcode-user".into(), "never-forward-me".into())],
                body: vec![],
            })
            .await
        else {
            panic!("machine route")
        };
        (reply.status, serde_json::from_slice(&reply.body).unwrap())
    }
    #[tokio::test]
    async fn paired_pr_results_and_usage_keep_literal_values_and_old_peer_refusals() {
        let dir = tempfile::tempdir().unwrap();
        let mut s = store(dir.path(), Box::new(PlainSealer));
        s.put(&record(), &token()).await.unwrap();
        let peer = Arc::new(Peer {
            asked: Mutex::new(vec![]),
        });
        let m = Machines::new(Deps {
            store: s,
            hub: Arc::new(|_| {}),
            local: Arc::new(Unused),
            local_network: None,
            route: Arc::new(DirectRoute::default()),
            caller: peer.clone(),
            feeds: Arc::new(Connected),
            timings: Timings::default(),
            device_name: Arc::new(|| "M3 laptop".into()),
            now: Arc::new(|| 1000.0),
            ids: Box::new(|n| vec![1; n]),
            nonces: Box::new(|n| vec![2; n]),
        });
        m.start();
        m.settle().await;
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            while m.get(ID).unwrap().state() != "connected" {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        let conn = m.get(ID).unwrap();
        assert!(conn.has_capability("prs") && conn.has_capability("usage"));
        let (status, list) = call(
            &m,
            "GET",
            &format!("/api/machines/{ID}/prs?refresh=1&other=x"),
        )
        .await;
        assert_eq!(status, 200);
        let got = &list["pullRequests"][0];
        assert_eq!(got["id"], "okikorg/app#7");
        assert_eq!(got["agentId"], format!("{ID}--agent-1"));
        assert_eq!(
            got["projects"],
            json!([{"id":format!("{ID}--project-1"),"name":"app"}])
        );
        let shown = call(
            &m,
            "GET",
            &format!("/api/machines/{ID}/prs/detail?repo=okikorg/app&number=7"),
        )
        .await;
        assert_eq!(shown.0, 200);
        assert_eq!(shown.1, detail());
        assert_eq!(
            call(&m, "GET", &format!("/api/machines/{ID}/usage/claude"))
                .await
                .1,
            meter()
        );
        assert_eq!(
            call(
                &m,
                "POST",
                &format!("/api/machines/{ID}/usage/claude/refresh")
            )
            .await
            .0,
            200
        );
        assert_eq!(
            call(&m, "GET", &format!("/api/machines/{ID}/usage/codex"))
                .await
                .0,
            404
        );
        assert_eq!(
            *peer.asked.lock().unwrap(),
            vec![
                "prs refresh",
                "detail okikorg/app#7",
                "usage claude",
                "usage claude refresh"
            ]
        );
        assert_eq!(m.usage(ID, "claude").await.unwrap(), meter());
        assert_eq!(m.usage(ID, "codex").await.unwrap_err().status, 404);
        let listed = m.usage_machines();
        assert_eq!(
            listed.iter().map(|v| v["id"].clone()).collect::<Vec<_>>(),
            vec![json!(ID)]
        );
        assert!(listed[0]["engines"]
            .as_array()
            .unwrap()
            .contains(&json!("claude")));
        assert_eq!(peer.asked.lock().unwrap().last().unwrap(), "usage claude");
        assert_eq!(
            call(&m, "GET", "/api/machines/mach_00000000/prs").await.1["code"],
            "machine-gone"
        );
        conn.lock().capabilities = Some(vec![]);
        let before = peer.asked.lock().unwrap().len();
        for (method, path) in [
            ("GET", "prs"),
            ("GET", "prs/detail?repo=okikorg/app&number=7"),
            ("GET", "usage/claude"),
            ("POST", "usage/claude/refresh"),
        ] {
            let result = call(&m, method, &format!("/api/machines/{ID}/{path}")).await;
            assert_eq!(result.0, 409);
            assert_eq!(result.1["code"], "not-supported");
        }
        assert_eq!(peer.asked.lock().unwrap().len(), before);
        assert_eq!(m.usage_machines(), Vec::<Value>::new());
        assert_eq!(m.usage(ID, "claude").await.unwrap_err().status, 409);
        assert_eq!(peer.asked.lock().unwrap().len(), before);
        m.close();
    }
}
