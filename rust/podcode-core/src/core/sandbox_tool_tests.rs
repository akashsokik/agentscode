//! Replays testdata/sandbox_tool/cases.json (ACH-426): review_sandbox's entry and a run's end as
//! manager.ts runs them. The same repository (fixed author and date) and the same home after the setup
//! (state.json, super.json, issues.json, with the submissions and reviews in them); each step is one
//! call by the agent the oracle used, with a stand-in sandbox that answers (or holds) as the oracle's
//! did. Each answer, the run each start asked for, the issue's last activity once the run ended, and
//! what the turn loop is handed for the reviewer (its prompt; the system line is that line, clipped)
//! must be TypeScript's.

use super::*;
use crate::core_runtime::comms::TurnHost;
#[cfg(unix)] // the replay below runs on Unix only (ACH-601)
use crate::core_runtime::{comms::CommsService, issues::IssuesService};
use std::path::Path;

fn cases() -> Value {
    serde_json::from_str(include_str!("../../testdata/sandbox_tool/cases.json")).expect("sandbox_tool/cases.json")
}

fn unmask(value: &Value, root: &str) -> Value {
    serde_json::from_str(&value.to_string().replace("$ROOT", root)).unwrap()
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

/// The stand-in sandbox: records each run; answers as the step says, or holds until released.
#[derive(Default)]
struct Stand {
    runs: Mutex<Vec<Value>>,
    answer: Mutex<Value>,
    held: Mutex<Option<tokio::sync::oneshot::Sender<Result<Value, String>>>>,
}

/// The turn loop's stand-in: what each run's end hands it for the reviewer.
#[derive(Default)]
struct Turns {
    results: Mutex<Vec<(String, String, String)>>,
}

impl TurnHost for Turns {
    fn sandbox_result(&self, agent: &str, line: &str, prompt: &str) {
        self.results.lock().unwrap().push((agent.into(), line.into(), prompt.into()));
    }
}

fn answer_of(answer: &Value) -> Result<Value, String> {
    match answer.get("ok") {
        Some(ok) => Ok(ok.clone()),
        None => Err(answer["error"].as_str().unwrap_or_default().to_string()),
    }
}

// Unix only (ACH-601): its golden was recorded with POSIX paths; on Windows the product's paths are native.
#[cfg(unix)]
#[test]
fn review_sandboxs_entry_and_end_are_typescripts() {
    let cases = cases();
    let scratch = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(scratch.path()).unwrap();
    let root_text = root.to_string_lossy().into_owned();
    let (data, app) = (root.join(".podcode"), root.join("app"));
    for dir in [&data, &app] {
        std::fs::create_dir_all(dir).unwrap();
    }
    let mut env: Vec<(String, String)> = std::env::vars().filter(|(k, _)| !crate::run_check::GIT_REPO_ENV.contains(&k.as_str()) && !k.starts_with("GIT_AUTHOR") && !k.starts_with("GIT_COMMITTER")).collect();
    env.extend(cases["gitEnv"].as_object().unwrap().iter().map(|(k, v)| (k.clone(), v.as_str().unwrap().to_string())));
    build(&app, &env, &cases["repo"]);
    for (name, file) in cases["start"].as_object().unwrap() {
        std::fs::write(data.join(name), unmask(file, &root_text).to_string()).unwrap();
    }
    let now = cases["now"].as_f64().unwrap();
    let issues = Arc::new(IssuesService::default());
    let comms = Arc::new(CommsService::new(issues.clone()));
    let core = Runtime::boot(&data, vec![issues.clone(), comms.clone()]).unwrap();
    let turns = Arc::new(Turns::default());
    comms.comms().unwrap().set_turn_host(turns.clone());
    let stand = Arc::new(Stand::default());
    let s = stand.clone();
    let runner: Runner = Arc::new(move |repo: PathBuf, sha: String| {
        s.runs.lock().unwrap().push(json!({ "repo": repo, "sha": sha }));
        let answer = s.answer.lock().unwrap().clone();
        let hold = if answer.get("hold") == Some(&Value::Bool(true)) {
            let (tx, rx) = tokio::sync::oneshot::channel();
            *s.held.lock().unwrap() = Some(tx);
            Some(rx)
        } else {
            None
        };
        Box::pin(async move {
            match hold {
                Some(rx) => rx.await.unwrap(),
                None => answer_of(&answer),
            }
        })
    });
    let desk = SandboxDesk::new(issues.clone(), comms.clone(), runner, Box::new(move || now));
    desk.set_core(&core);
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    rt.block_on(async {
        let settle = || async {
            for _ in 0..50 {
                tokio::task::yield_now().await;
            }
        };
        for step in cases["steps"].as_array().unwrap() {
            let name = step["name"].as_str().unwrap();
            let who = step["who"].as_str().unwrap();
            let caller = core.store.lock().await.agent(who).cloned().unwrap();
            *stand.answer.lock().unwrap() = unmask(step.get("answer").unwrap_or(&Value::Null), &root_text);
            let (runs_before, handed_before) = (stand.runs.lock().unwrap().len(), turns.results.lock().unwrap().len());
            let input = &step["input"];
            let result = if input.is_null() {
                Value::Null
            } else {
                match desk.start(&core, &caller, input).await {
                    Ok(receipt) => json!({ "ok": receipt }),
                    Err(e) => json!({ "status": e.status, "error": e.message }),
                }
            };
            settle().await;
            if let Some(release) = step.get("release").filter(|r| !r.is_null()) {
                let held = stand.held.lock().unwrap().take().expect("a held run to release");
                held.send(answer_of(&unmask(release, &root_text))).unwrap();
                settle().await;
            }
            assert_eq!(result, unmask(&step["result"], &root_text), "{name}: answer");
            let runs: Vec<Value> = stand.runs.lock().unwrap()[runs_before..].to_vec();
            assert_eq!(Value::Array(runs), unmask(&step["runs"], &root_text), "{name}: runs asked for");
            let handed: Vec<(String, String, String)> = turns.results.lock().unwrap()[handed_before..].to_vec();
            let Some(activity) = step.get("activity") else {
                assert!(handed.is_empty(), "{name}: nothing for the reviewer yet");
                continue;
            };
            let key = cases["keys"]["prj1"].as_str().unwrap();
            let issue = issues.issues().unwrap().store.issue_by_ref(key).ok().map(Value::Object).unwrap();
            let last = issue.get("activity").and_then(Value::as_array).and_then(|a| a.last().cloned()).unwrap_or(Value::Null);
            assert_eq!(last, unmask(activity, &root_text), "{name}: the issue's last activity");
            // What TypeScript sent once the reviewer was free: the prompt, after the line as a system entry.
            let delivered = unmask(&step["delivered"], &root_text);
            assert_eq!(handed.len(), 1, "{name}: one result for the reviewer");
            let (agent, line, prompt) = &handed[0];
            assert_eq!(agent, who, "{name}: for the reviewer who ran it");
            assert_eq!(json!(prompt), delivered["sent"][0]["text"], "{name}: the prompt");
            assert_eq!(json!(js::clip(line, 300)), delivered["lines"][0], "{name}: the system line");
            assert_eq!(delivered["sent"][0]["task"], json!({ "summary": "review_sandbox result", "source": "system" }), "{name}: as the turn loop sends it");
        }
    });
}

#[test]
fn a_submission_is_read_from_the_latest_move_into_review_only() {
    let sha = "a".repeat(40);
    let moved = |by: &str, text: &str| json!({ "kind": "status", "to": "in_review", "by": { "kind": by, "id": "x" }, "text": text });
    let issue = |activity: Vec<Value>| json!({ "activity": activity });
    assert_eq!(last_submission(&issue(vec![moved("agent", &format!("Submitted feat/x at {sha}."))])), Some(("feat/x".into(), sha.clone())));
    assert_eq!(last_submission(&issue(vec![moved("agent", &format!("resubmitted after a passed review: Submitted feat/x at {sha}."))])), Some(("feat/x".into(), sha.clone())), "a resubmission wraps it");
    assert_eq!(last_submission(&issue(vec![moved("agent", &format!("Submitted feat/x at {sha}.")), moved("agent", "back in review")])), None, "only the latest move counts");
    assert_eq!(last_submission(&issue(vec![moved("agent", &format!("Submitted feat/x at {sha}.")), moved("user", "by hand")])), Some(("feat/x".into(), sha.clone())), "a move by the user is not the developer's");
    assert_eq!(last_submission(&issue(vec![moved("agent", &format!("Submitted feat/x at {}.", &sha[..39]))])), None, "the full SHA only");
}
