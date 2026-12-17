//! Replays testdata/gh_tools/cases.json (ACH-535): manager.ts's gh_prs, gh_pr, gh_runs, gh_run,
//! gh_issues and app_screenshot, called through the comms dispatch with the same agents, projects
//! and channels. gh, the projects' remotes and Electron main are stood in for here as the oracle
//! stood in for them (testdata/gh_tools/oracle.mjs): each answers what the case says, and what it
//! was asked is recorded. The tool's answer or refusal must match word for word, key for key, and so
//! must every gh run and every request to main.

use super::*;
use crate::core_runtime::browser_bridge::{next_queued, outbox, Inbox};
use crate::core_runtime::comms::{Comms, CommsTokens, TurnHost};
use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use tokio_tungstenite::tungstenite::Message;

struct Turns(HashSet<String>);
impl TurnHost for Turns {
    fn busy(&self, agent: &str) -> bool { self.0.contains(agent) }
    fn in_user_turn(&self, _agent: &str) -> bool { false }
    fn user_turn(&self, _agent: &str) -> bool { false }
}

struct Tokens(HashMap<String, String>);
impl CommsTokens for Tokens {
    fn agent_for(&self, token: &str) -> Option<(String, bool)> { self.0.get(token).map(|id| (id.clone(), false)) }
}

fn cases() -> Value {
    serde_json::from_str(include_str!("../../testdata/gh_tools/cases.json")).expect("gh_tools/cases.json")
}

/// A case's stdout: its text, or text built from a short description (oracle.mjs `built`).
fn built(spec: &Value) -> String {
    if let Some(text) = spec.as_str() {
        return text.to_string();
    }
    let (ch, size) = (spec["char"].as_str().unwrap(), spec["size"].as_u64().unwrap() as usize);
    match spec["kind"].as_str().unwrap() {
        "array" => podcode_core::js::stringify(&Value::Array((0..spec["count"].as_u64().unwrap()).map(|i| json!({ "number": i, "title": ch.repeat(size) })).collect())),
        "object" => podcode_core::js::stringify(&json!({ "number": 1, "body": ch.repeat(size) })),
        _ => ch.repeat(size),
    }
}

/// What the stand-ins answer now (the case in hand), and what they were asked.
#[derive(Default)]
struct Stage {
    gh: Value,
    remotes: Value,
    calls: Vec<Value>,
}

/// A core on the oracle's team, with the tools on its dispatch.
struct Team {
    core: Arc<Runtime>,
    comms: Comms,
    dir: tempfile::TempDir,
}

fn team(cases: &Value, stage: &Arc<Mutex<Stage>>) -> Team {
    let dir = tempfile::tempdir().unwrap();
    let agents: Vec<Value> = cases["agents"].as_array().unwrap().iter().map(|a| {
        let mut a = a.clone();
        a["engine"] = json!("claude");
        a["status"] = json!("working");
        a
    }).collect();
    // The projects' folders are never read: their remotes come from the stand-in.
    let state = json!({ "agents": agents, "projects": cases["projects"], "channels": cases["channels"], "settings": {}, "messages": [], "conversations": [] });
    std::fs::write(dir.path().join("state.json"), state.to_string()).unwrap();
    let core = Runtime::boot(dir.path(), vec![]).unwrap();
    let comms = Comms::with_clock(Box::new(|| 1.0), Box::new(|| "n".into()));
    let ids: Vec<String> = agents.iter().map(|a| a["id"].as_str().unwrap().to_string()).collect();
    comms.set_tokens(Arc::new(Tokens(ids.iter().map(|id| (format!("t-{id}"), id.clone())).collect())));
    comms.set_turn_host(Arc::new(Turns(ids.iter().cloned().collect())));
    let on = stage.clone();
    let exec: GhExec = Arc::new(move |args| {
        let mut stage = on.lock().unwrap();
        stage.calls.push(json!(std::iter::once("gh".to_string()).chain(args.iter().cloned()).collect::<Vec<_>>()));
        // The first rule whose `has` is one of the arguments, or that has none; no rule: an empty list.
        let rule = stage.gh.as_array().and_then(|rules| rules.iter().find(|r| r.get("has").is_none_or(|has| args.iter().any(|a| Some(a.as_str()) == has.as_str())))).cloned();
        Box::pin(async move {
            let Some(rule) = rule else { return Ok("[]".to_string()) };
            let Some(fail) = rule.get("fail") else { return Ok(built(&rule["stdout"])) };
            let stderr = fail["stderr"].as_str().unwrap_or_default().to_string();
            Err(ExecFail {
                missing: fail["code"] == "ENOENT",
                killed: fail["killed"] == true,
                message: fail["message"].as_str().map(str::to_string).unwrap_or_else(|| format!("Command failed: gh {}\n{stderr}", args.join(" "))),
                stderr,
            })
        })
    });
    let on = stage.clone();
    // The remote the case gives the folder, read as the core reads a remote (prs/gh.rs).
    let repo_of: RepoOf = Arc::new(move |path| {
        let remote = on.lock().unwrap().remotes[path.file_name().unwrap().to_str().unwrap()].as_str().map(str::to_string);
        Box::pin(async move { remote.as_deref().and_then(crate::prs::repo_from_remote) })
    });
    register(&comms, Gh::new(exec, repo_of));
    comms.register_tool("app_screenshot", Arc::new(crate::core_runtime::app_screenshot::AppScreenshotTool));
    Team { core, comms, dir }
}

/// A folder as it reads inside JSON text (Windows' `\` escaped).
fn inside_json(path: &std::path::Path) -> String {
    let text = serde_json::to_string(&path.to_string_lossy()).unwrap();
    text[1..text.len() - 1].to_string()
}

/// What the tools said, as the oracle masks it: the data folder as $DATA, and a screenshot's time
/// as $STAMP; folders with `/` on every platform.
fn masked(value: &Value, data: &std::path::Path) -> String {
    let text = podcode_core::js::stringify(value).replace(&inside_json(data), "$DATA");
    let stamp = regex::Regex::new(r"\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z").unwrap();
    let text = stamp.replace_all(&text, "$$STAMP").into_owned();
    if cfg!(windows) { text.replace("\\\\", "/") } else { text }
}

#[tokio::test(flavor = "current_thread")]
async fn the_looking_tools_answer_as_the_typescript_manager_does() {
    let cases = cases();
    let stage = Arc::new(Mutex::new(Stage::default()));
    // Two cores on the same team: one a browser's (no main), one the desktop app's, with a stand-in main.
    let plain = team(&cases, &stage);
    let app = team(&cases, &stage);
    let (to_main, mut main): (_, Inbox) = outbox();
    let connection = app.core.browser.connect(to_main);
    app.core.browser.receive(&json!({ "type": "browser:hello", "version": 2 }), connection);

    for c in cases["cases"].as_array().unwrap() {
        let name = c["name"].as_str().unwrap();
        *stage.lock().unwrap() = Stage { gh: c["gh"].clone(), remotes: c.get("remotes").unwrap_or(&cases["remotes"]).clone(), calls: Vec::new() };
        let t = if c["browser"].is_null() { &plain } else { &app };
        let token = format!("t-{}", c["who"].as_str().unwrap());
        let mut requests = Vec::new();
        let call = t.comms.comms_call(&t.core, None, &token, &c["tool"], &c["args"]);
        tokio::pin!(call);
        let result = loop {
            tokio::select! {
                biased;
                result = &mut call => break result,
                Some(message) = next_queued(&mut main, "test") => {
                    let Message::Text(text) = message else { continue };
                    let asked: Value = serde_json::from_str(text.as_str()).unwrap();
                    if asked["type"] != "browser:request" { continue }
                    requests.push(json!({ "agentId": asked["agentId"], "op": asked["op"], "args": asked["args"] }));
                    // Main answers as the oracle's did: the shot it took, or why it could not.
                    let answer = match c["browser"]["error"].as_str() {
                        Some(error) => json!({ "type": "browser:response", "id": asked["id"], "ok": false, "error": error }),
                        None => json!({ "type": "browser:response", "id": asked["id"], "ok": true, "result": { "path": asked["args"]["path"], "width": 1440, "height": 900, "window": asked["args"]["window"] } }),
                    };
                    app.core.browser.receive(&answer, connection);
                }
            }
        };
        let answer = match result {
            Ok(v) => json!({ "status": 200, "json": v }),
            Err(e) => json!({ "status": e.status, "error": e.message }),
        };
        assert_eq!(masked(&answer, t.dir.path()), podcode_core::js::stringify(&c["answer"]), "{name}: answer");
        assert_eq!(Value::Array(std::mem::take(&mut stage.lock().unwrap().calls)), c["calls"], "{name}: what gh was run with");
        assert_eq!(masked(&Value::Array(requests), t.dir.path()), podcode_core::js::stringify(&c["requests"]), "{name}: what main was asked");
    }
    // A shot's folder is made in the agent's home, before main writes there.
    assert!(app.dir.path().join("agents").join("agent-Rhea").join("screens").is_dir());
}

/// The core's own eyes service puts every looking tool on the dispatch: one left off answers 503
/// "not live in the Rust core yet", as these six did (ACH-535).
#[tokio::test(flavor = "current_thread")]
async fn the_eyes_service_puts_every_looking_tool_on_the_dispatch() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("state.json"), json!({ "agents": [], "projects": [], "settings": {}, "messages": [], "conversations": [] }).to_string()).unwrap();
    let issues = Arc::new(crate::core_runtime::issues::IssuesService::default());
    let comms = Arc::new(crate::core_runtime::comms::CommsService::new(issues.clone()));
    let eyes = Arc::new(crate::core_runtime::eyes_tools::EyesToolsService::new(issues.clone(), comms.clone()));
    let _core = Runtime::boot(dir.path(), vec![issues, comms.clone(), eyes]).unwrap();
    let live = comms.comms().expect("mail is up");
    for tool in podcode_core::tool_names::EYES_TOOLS {
        assert!(live.tool(tool).is_some(), "{tool} is on the dispatch");
    }
}

#[test]
fn only_read_only_gh_commands_pass() {
    let args = |list: &[&str]| strings(list);
    for allowed in [prs_args("me/web"), pr_args("me/web", "7"), runs_args("me/web", Some("main"), None).unwrap(), run_args("me/web", "123"), run_log_args("me/web", "123"), issues_args("me/web")] {
        assert!(gh_allowed(&allowed), "{}", allowed.join(" "));
    }
    let writes: [&[&str]; 19] = [
        &["pr", "merge", "7"], &["pr", "comment", "7", "--body", "x"], &["pr", "close", "7"], &["pr", "review", "7", "--approve"], &["pr", "edit", "7", "--add-label", "x"],
        &["run", "rerun", "123"], &["run", "cancel", "123"], &["run", "delete", "123"], &["workflow", "run", "ci.yml"],
        &["issue", "close", "1"], &["issue", "create"], &["issue", "comment", "1"], &["label", "create", "x"], &["api", "repos/me/web", "-X", "DELETE"],
        &["repo", "delete", "me/web"], &["pr", "list", "--web"], &["pr", "view", "7", "-w"], &["pr"], &[],
    ];
    for write in writes {
        assert!(!gh_allowed(&args(write)), "{}", write.join(" "));
    }
    // Names that could pass as flags are refused while building the arguments.
    assert_eq!(runs_args("me/web", Some("--repo=evil/x"), None), Err("That branch name is not one gh can take.".to_string()));
    assert_eq!(runs_args("me/web", None, Some("a b")), Err("That workflow name is not one gh can take.".to_string()));
    assert_eq!(runs_args("me/web", Some(&"b".repeat(201)), None), Err("That branch name is not one gh can take.".to_string()));
    assert_eq!(runs_args("me/web", Some("feat/x_1.2-y"), Some("ci.yml")).unwrap()[8..], ["--branch", "feat/x_1.2-y", "--workflow", "ci.yml"]);
}

#[tokio::test(flavor = "current_thread")]
async fn a_refused_command_never_runs() {
    let ran = Arc::new(Mutex::new(0));
    let count = ran.clone();
    let exec: GhExec = Arc::new(move |_| {
        *count.lock().unwrap() += 1;
        Box::pin(async { Ok("[]".to_string()) })
    });
    assert_eq!(run_gh(&exec, strings(&["pr", "merge", "7"])).await, Err("Refused: gh pr merge is not a read-only command agents may run.".to_string()));
    assert_eq!(run_gh(&exec, strings(&["pr"])).await, Err("Refused: gh pr is not a read-only command agents may run.".to_string()));
    assert_eq!(*ran.lock().unwrap(), 0, "gh never ran");
    assert_eq!(run_gh(&exec, prs_args("me/web")).await, Ok("[]".to_string()));
}

#[test]
fn a_log_keeps_its_tail_in_utf16_units() {
    assert_eq!(log_tail("short"), ("short".to_string(), None));
    let (tail, note) = log_tail(&"a".repeat(LOG_TAIL + 100));
    assert_eq!((tail.len(), note.as_deref()), (LOG_TAIL, Some("Only the last 8000 characters of the failed steps' log.")));
    // A wide character is two units: the tail starts on a whole character.
    let wide = format!("x{}", "\u{1F600}".repeat(LOG_TAIL));
    assert_eq!(log_tail(&wide).0, "\u{1F600}".repeat(LOG_TAIL / 2));
}

/// The real way gh runs, against a stand-in gh in a folder of its own: no network, no PATH change.
#[cfg(unix)]
#[tokio::test(flavor = "current_thread")]
async fn gh_runs_as_a_process_with_its_prompts_off() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let bin = dir.path().join("gh");
    // Prints its arguments and the environment the tools set; fails as gh does when told to.
    std::fs::write(&bin, "#!/bin/sh\nif [ \"$3\" = \"fail\" ]; then echo 'To get started with GitHub CLI, please run:  gh auth login' >&2; exit 4; fi\nif [ \"$3\" = \"quiet\" ]; then exit 1; fi\nprintf '%s|' \"$@\"\nprintf '%s%s%s' \"$GH_PROMPT_DISABLED\" \"$NO_COLOR\" \"$GH_NO_UPDATE_NOTIFIER\"\n").unwrap();
    std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
    let run = |args: &[&str]| exec(bin.clone().into_os_string(), strings(args));
    assert_eq!(run(&["pr", "view", "7", "--repo", "me/web"]).await, Ok("pr|view|7|--repo|me/web|111".to_string()));
    let logged_out = run(&["pr", "view", "fail"]).await.unwrap_err();
    assert_eq!((logged_out.missing, logged_out.killed, logged_out.stderr.trim()), (false, false, "To get started with GitHub CLI, please run:  gh auth login"));
    assert_eq!(run(&["pr", "view", "quiet"]).await.unwrap_err().message, "Command failed: gh pr view quiet\n");
    let missing = exec(dir.path().join("no-gh").into_os_string(), strings(&["pr", "list"])).await.unwrap_err();
    assert!(missing.missing && !missing.killed, "{missing:?}");
    // Through runGh's words, as an agent reads them.
    let through: GhExec = { let bin = bin.clone(); Arc::new(move |args| Box::pin(exec(bin.clone().into_os_string(), args))) };
    assert_eq!(run_gh(&through, strings(&["pr", "view", "fail"])).await, Err("gh is not logged in. The user can run `gh auth login`.".to_string()));
    assert_eq!(run_gh(&through, strings(&["pr", "view", "quiet"])).await, Err("gh failed: Command failed: gh pr view quiet\n".to_string()));
}

// ACH-553: former eyes.test.ts error paths are local and deterministic.
#[tokio::test]
async fn ach553_gh_failure_guidance() {
    for (failure, expected) in [
        (ExecFail { missing: true, ..Default::default() }, "not installed"),
        (ExecFail { stderr: "To get started with GitHub CLI, please run:  gh auth login".into(), ..Default::default() }, "not logged in"),
        (ExecFail { killed: true, ..Default::default() }, "longer than"),
    ] {
        let missing = failure.missing;
        let exec: GhExec = Arc::new(move |_| {
            let failure = failure.clone();
            Box::pin(async move { Err(failure) })
        });
        let text = run_gh(&exec, prs_args("me/web")).await.unwrap_err();
        assert!(text.contains(expected), "{text}");
        if missing { assert!(text.contains("gh auth login")); }
    }
}

#[test]
fn ach553_github_remotes_and_output_budget() {
    for (remote, expected) in [
        ("https://github.com/akashsokik/agentscode.git", Some("akashsokik/agentscode")),
        ("git@github.com:akashsokik/agentscode.git", Some("akashsokik/agentscode")),
        ("https://github.com/me/site", Some("me/site")),
        ("https://gitlab.com/me/site.git", None),
    ] {
        assert_eq!(crate::prs::repo_from_remote(remote).as_deref(), expected);
    }
    let items: Vec<_> = (0..500).map(|number| json!({"number":number, "title":"x".repeat(200)})).collect();
    let (data, note) = cap_json(&json!(items).to_string());
    assert!(data.to_string().len() <= OUTPUT_CAP);
    let kept = data.as_array().unwrap().len();
    assert!(note.unwrap().contains(&format!("Showing {kept} of 500")));
    assert_eq!(cap_json("[1,2]").1, None);
    let (tail, note) = log_tail(&"a".repeat(LOG_TAIL + 100));
    assert_eq!(tail.len(), LOG_TAIL);
    assert!(note.is_some());
}
