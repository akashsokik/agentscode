//! Replays testdata/issue_merge/cases.json (ACH-409): take_action merge's gate and startMerge as
//! manager.ts runs them. The same repository (fixed author and date) and the same home after the
//! setup (state.json, super.json, issues.json, with the passes in them); each step calls the gate and
//! then the start, as takeApprovedAction does, with a stand-in merge that answers (or holds) as the
//! oracle's did. Each answer, the merge each start asked for, the issue's last activity and the
//! updates waiting for the SuperAgent must be TypeScript's.

use super::*;

fn cases() -> Value {
    serde_json::from_str(include_str!("../../testdata/issue_merge/cases.json")).expect("issue_merge/cases.json")
}

fn unmask(value: &Value, root: &str) -> Value {
    // The path goes into JSON text, so as a JSON string's inside (Windows' `\` escaped).
    let escaped = serde_json::to_string(root).unwrap();
    serde_json::from_str(&value.to_string().replace("$ROOT", &escaped[1..escaped.len() - 1])).unwrap()
}

fn git(cwd: &Path, env: &[(String, String)], args: &[String]) {
    let out = std::process::Command::new("git")
        .args(["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"])
        .args(args)
        .current_dir(cwd)
        .env_clear()
        .envs(env.iter().map(|(k, v)| (k.as_str(), v.as_str())))
        .output()
        .unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
}

fn build(app: &Path, env: &[(String, String)], steps: &Value) {
    for step in steps.as_array().unwrap() {
        let parts: Vec<String> = step.as_array().unwrap().iter().map(|p| p.as_str().unwrap().to_string()).collect();
        if parts[0] == "write" {
            std::fs::write(app.join(&parts[1]), &parts[2]).unwrap();
        } else {
            git(app, env, &parts);
        }
    }
}

/// The stand-in merge: records each run; answers as the step says, or holds until released.
struct Stand {
    runs: Mutex<Vec<Value>>,
    answer: Mutex<Value>,
    held: Mutex<Option<tokio::sync::oneshot::Sender<Value>>>,
}

/// The SuperAgent's token and turn, for take_action over /api/comms (ACH-429).
struct SuperToken;
impl super::super::comms::CommsTokens for SuperToken {
    fn agent_for(&self, token: &str) -> Option<(String, bool)> { (token == "token-s9").then(|| ("s9".to_string(), false)) }
}
struct SuperTurn;
impl super::super::comms::TurnHost for SuperTurn {
    fn busy(&self, agent: &str) -> bool { agent == "s9" }
}

#[test]
fn take_action_merges_gate_and_start_are_typescripts() {
    replay(false);
}

/// The same trace through the SuperAgent's own take_action (ACH-429): its answer, the merge's receipt
/// in it, and the Decisions entry it logged, all TypeScript's.
#[test]
fn take_action_merge_through_the_super_agents_desk_is_typescripts() {
    replay(true);
}

fn replay(via_take_action: bool) {
    let cases = cases();
    let scratch = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(scratch.path()).unwrap();
    let root_text = root.to_string_lossy().into_owned();
    let (data, app) = (root.join(".podcode"), root.join("app"));
    for dir in [&data, &app, &root.join("other")] {
        std::fs::create_dir_all(dir).unwrap();
    }
    let mut env: Vec<(String, String)> = std::env::vars().filter(|(k, _)| !crate::run_check::GIT_REPO_ENV.contains(&k.as_str()) && !k.starts_with("GIT_AUTHOR") && !k.starts_with("GIT_COMMITTER")).collect();
    env.extend(cases["gitEnv"].as_object().unwrap().iter().map(|(k, v)| (k.clone(), v.as_str().unwrap().to_string())));
    build(&app, &env, &cases["repo"]);
    for (name, file) in cases["start"].as_object().unwrap() {
        std::fs::write(data.join(name), unmask(file, &root_text).to_string()).unwrap();
    }
    let now = cases["now"].as_f64().unwrap();
    // Booted outside a runtime: no minute timer runs during the replay.
    let issues = Arc::new(IssuesService::default());
    let comms = Arc::new(CommsService::new(issues.clone()));
    let wake_env = super::super::wakeups::Env { now: Arc::new(move || now), ..Default::default() };
    let wakeups = Arc::new(WakeupsService::with_env(issues.clone(), comms.clone(), wake_env));
    let core = Runtime::boot(&data, vec![issues.clone(), comms.clone(), wakeups.clone()]).unwrap();
    let stand = Arc::new(Stand { runs: Mutex::new(Vec::new()), answer: Mutex::new(Value::Null), held: Mutex::new(None) });
    let s = stand.clone();
    let runner: Runner = Arc::new(move |options: crate::merge_issue::Options| {
        s.runs.lock().unwrap().push(json!({ "repo": options.repo, "branch": options.branch, "sha": options.sha, "issueKey": options.issue_key }));
        let answer = s.answer.lock().unwrap().clone();
        let hold = if answer.get("hold") == Some(&Value::Bool(true)) {
            let (tx, rx) = tokio::sync::oneshot::channel::<Value>();
            *s.held.lock().unwrap() = Some(tx);
            Some(rx)
        } else {
            None
        };
        Box::pin(async move {
            let answer = match hold {
                Some(rx) => json!({ "ok": rx.await.unwrap() }),
                None => answer,
            };
            match answer.get("ok") {
                Some(ok) => Ok(ok.clone()),
                None => Err(answer["error"].as_str().unwrap_or_default().to_string()),
            }
        })
    });
    let desk = Arc::new(IssueMerge::new(issues.clone(), wakeups.clone(), runner, Box::new(move || now)));
    // The SuperAgent's desk on the same issues, mail and merge, its token and its turn (ACH-429).
    let super_desk = super::super::super_commands::SuperDesk::new(issues.issues().unwrap(), comms.comms().unwrap(), Arc::new(move || now));
    super_desk.attach(&core);
    super_desk.register(&comms.comms().unwrap());
    super_desk.set_merge(desk.clone());
    comms.comms().unwrap().set_tokens(Arc::new(SuperToken));
    comms.comms().unwrap().set_turn_host(Arc::new(SuperTurn));
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    rt.block_on(async {
        let caller = core.store.lock().await.agent("s9").cloned().unwrap();
        let settle = || async {
            for _ in 0..50 {
                tokio::task::yield_now().await;
            }
        };
        for step in cases["steps"].as_array().unwrap() {
            let name = step["name"].as_str().unwrap();
            build(&app, &env, &step["git"]);
            *stand.answer.lock().unwrap() = step["answer"].clone();
            let before = stand.runs.lock().unwrap().len();
            let input = &step["input"];
            let text = |k: &str| input.get(k).and_then(Value::as_str);
            let logged = issues.issues().unwrap().store.view(None).ok().and_then(|v| v.get("log").and_then(Value::as_array).map(Vec::len)).unwrap_or(0);
            let result = if via_take_action {
                match comms.comms().unwrap().comms_call(&core, issues.issues(), "token-s9", &json!("take_action"), input).await {
                    Ok(answer) => json!({ "ok": answer }),
                    Err(e) => json!({ "status": e.status, "error": e.message }),
                }
            } else {
                let project = super::super::issue_tools::project_ref(&*core.store.lock().await, text("project").unwrap()).ok();
                match desk.gate(&core, project.as_ref(), text("branch"), text("commit")).await {
                    Err(e) => json!({ "status": e.status, "error": e.message }),
                    Ok(tip) => match desk.start(&core, &caller, text("issue").unwrap(), project.as_ref().unwrap(), text("branch").unwrap(), &tip).await {
                        Ok(receipt) => json!({ "receipt": receipt }),
                        Err(e) => json!({ "status": e.status, "error": e.message }),
                    },
                }
            };
            settle().await;
            if let Some(release) = step.get("release").filter(|r| !r.is_null()) {
                let held = stand.held.lock().unwrap().take().expect("a held merge to release");
                held.send(release["ok"].clone()).unwrap();
                settle().await;
            }
            let expected = unmask(&step["result"], &root_text);
            match expected.get("ok") {
                Some(_) if via_take_action => assert_eq!(jsjson::to_string(&result), jsjson::to_string(&expected), "{name}: take_action's answer"),
                Some(ok) => assert_eq!(result, json!({ "receipt": ok["receipt"] }), "{name}: answer"),
                None => assert_eq!(result, expected, "{name}: answer"),
            }
            if via_take_action {
                // The Decisions entry it logged (but for its id: the core's are its own).
                let log = issues.issues().unwrap().store.view(None).ok().and_then(|v| v.get("log").and_then(Value::as_array).cloned()).unwrap_or_default();
                let mut decision = if log.len() > logged { log[0].clone() } else { Value::Null };
                let mut want = unmask(&step["decision"], &root_text);
                for entry in [&mut decision, &mut want] {
                    if let Some(e) = entry.as_object_mut() { e.remove("id"); }
                }
                assert_eq!(jsjson::to_string(&decision), jsjson::to_string(&want), "{name}: the Decisions entry");
            }
            let runs: Vec<Value> = stand.runs.lock().unwrap()[before..].to_vec();
            assert_eq!(Value::Array(runs), unmask(&step["runs"], &root_text), "{name}: merges asked for");
            let issue = issues.issues().unwrap().store.issue_by_ref(text("issue").unwrap()).ok().map(Value::Object);
            let activity = issue.as_ref().and_then(|i| i.get("activity")).and_then(Value::as_array).and_then(|a| a.last().cloned()).unwrap_or(Value::Null);
            assert_eq!(activity, unmask(&step["activity"], &root_text), "{name}: the issue's last activity");
            let pending = Value::Array(core.store.lock().await.super_pending().to_vec());
            assert_eq!(pending, unmask(&step["pending"], &root_text), "{name}: the SuperAgent's waiting updates");
        }
    });
}

#[test]
fn branches_are_named_whole() {
    assert!(mentions_branch("Review feat/PRJ-1-login at abc", "feat/PRJ-1-login"));
    assert!(!mentions_branch("feat/PRJ-1-login-rebased", "feat/PRJ-1-login"));
    assert!(!mentions_branch("feat/PRJ-1-login.txt", "feat/PRJ-1-login"));
    assert!(mentions_branch("feat/PRJ-1-login.", "feat/PRJ-1-login"), "a full stop after it is not a file");
    assert!(!mentions_branch("xfeat/PRJ-1-login", "feat/PRJ-1-login"));
    assert!(!mentions_branch("anything", ""));
}
