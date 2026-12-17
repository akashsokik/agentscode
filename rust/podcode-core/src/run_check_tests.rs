//! Replays testdata/run_check/cases.json: the oracle's scratch project is built again here from the
//! same steps (git with the same identity and date, so the same commit ids, and the same stand-in npm
//! first on PATH), and run_check must give each check the same answer, or the same refusal.

use super::*;
#[cfg(unix)]
use std::process::Command;

// The replay runs on unix only (a shell stand-in for npm).
#[cfg(unix)]
fn cases() -> Value {
    serde_json::from_str(include_str!("../testdata/run_check/cases.json")).expect("run_check/cases.json")
}

#[cfg(unix)]
fn pairs(value: &Value) -> Vec<(String, String)> {
    value.as_object().map(|m| m.iter().map(|(k, v)| (k.clone(), v.as_str().unwrap_or_default().to_string())).collect()).unwrap_or_default()
}

#[cfg(unix)]
fn build(base: &Path, cases: &Value) {
    let env = pairs(&cases["fixtureEnv"]);
    let flags: Vec<String> = cases["fixtureFlags"].as_array().unwrap().iter().map(|f| f.as_str().unwrap().to_string()).collect();
    for step in cases["steps"].as_array().unwrap() {
        if let Some(file) = step["write"].as_str() {
            std::fs::create_dir_all(base.join(file).parent().unwrap()).unwrap();
            std::fs::write(base.join(file), step["text"].as_str().unwrap()).unwrap();
        } else if let Some(dir) = step["mkdir"].as_str() {
            std::fs::create_dir_all(base.join(dir)).unwrap();
        } else if let Some(file) = step["chmod"].as_str() {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(base.join(file), std::fs::Permissions::from_mode(step["mode"].as_u64().unwrap() as u32)).unwrap();
            }
            #[cfg(not(unix))]
            let _ = file;
        } else if let Some(cwd) = step["git"].as_str() {
            let args: Vec<&str> = step["args"].as_array().unwrap().iter().map(|a| a.as_str().unwrap()).collect();
            let mut command = Command::new("git");
            command.args(&flags).args(&args).current_dir(base.join(cwd));
            for name in GIT_REPO_ENV {
                command.env_remove(name);
            }
            let done = command.envs(env.iter().map(|(k, v)| (k.as_str(), v.as_str()))).output().unwrap();
            assert!(done.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&done.stderr));
        }
    }
}

#[cfg(unix)]
#[tokio::test]
async fn replays_typescripts_run_check() {
    let cases = cases();
    let tmp = tempfile::tempdir().unwrap();
    let base = std::fs::canonicalize(tmp.path()).unwrap();
    build(&base, &cases);
    // This process's environment, as the server's, with the oracle's: no user or system git config,
    // and the stand-in npm first on PATH.
    let mut env: Vec<(String, String)> = std::env::vars().filter(|(k, _)| k != "PATH").collect();
    env.extend(pairs(&cases["isolation"]));
    env.push(("PATH".into(), format!("{}:{}", base.join("bin").display(), std::env::var("PATH").unwrap_or_default())));
    let text = base.to_string_lossy().into_owned();
    for case in cases["results"].as_array().unwrap() {
        let o = &case["options"];
        let options = Options { r#ref: o["ref"].as_str().map(String::from), count: o["count"].as_f64(), stat: o["stat"] == json!(true), scripts: o["scripts"] == json!(true) };
        let (dir, command) = (case["dir"].as_str().unwrap(), case["command"].as_str().unwrap());
        let at = format!("{dir}: {command} {o}");
        match run_check(&base.join(dir), command, &options, &env, HEAVY_QUEUE_MAX).await {
            Ok(answer) => {
                let masked: Value = serde_json::from_str(&answer.to_string().replace(&text, "$BASE")).unwrap();
                assert_eq!(masked, case["answer"], "{at}");
            }
            Err(CheckError(message)) => {
                assert_eq!(json!({ "refused": true, "message": message }), json!({ "refused": case["refused"], "message": case["message"] }), "{at}");
            }
        }
    }
}

#[test]
fn checks_are_typescripts_list_and_arguments() {
    assert_eq!(check_args("git log", &Options { count: Some(f64::NAN), ..Default::default() }).map(|s| s.args[s.args.len() - 2].clone()), Ok("NaN".into()), "Math.trunc(NaN) clamps to NaN, as JavaScript prints it");
    assert!(program_key("diff..command") && program_key("diff.x.command") && !program_key("diff.command") && program_key("Filter.x.Clean") && program_key("core.fsmonitor") && !program_key("core.editor"));
    assert!(valid_ref("main..feature") && valid_ref("HEAD~2") && valid_ref("v1.0^{commit}") && !valid_ref("-x") && !valid_ref("a..-b") && !valid_ref(""));
    let env = check_env(&[("GIT_DIR".into(), "/elsewhere".into()), ("CI".into(), "0".into()), ("HOME".into(), "/h".into())]);
    assert!(!env.iter().any(|(k, _)| k == "GIT_DIR"), "never another repository");
    assert_eq!(env.iter().filter(|(k, _)| k == "CI").collect::<Vec<_>>(), vec![&("CI".to_string(), "1".to_string())]);
    let (cut, note) = tail(&"é".repeat(CHECK_OUTPUT_CAP + 5));
    assert_eq!((cut.encode_utf16().count(), note.as_deref()), (CHECK_OUTPUT_CAP, Some("Only the last 12000 characters.")));
}

/// ACH-310 B1 (ACH-N8): a check never sees the restart and install scripts' path overrides, whatever
/// environment it is given; a stand-in npm prints the one it got.
#[cfg(unix)]
#[tokio::test]
async fn a_check_never_sees_the_scripts_path_overrides() {
    use std::os::unix::fs::PermissionsExt;
    let tmp = tempfile::tempdir().unwrap();
    let base = std::fs::canonicalize(tmp.path()).unwrap();
    std::fs::create_dir_all(base.join("bin")).unwrap();
    let npm = base.join("bin/npm");
    std::fs::write(&npm, "#!/bin/sh\nenv\n").unwrap();
    std::fs::set_permissions(&npm, std::fs::Permissions::from_mode(0o755)).unwrap();
    std::fs::write(base.join("package.json"), r#"{"scripts":{"test":"node t.js"}}"#).unwrap();
    let names: Vec<String> = podcode_core::core_routes::boot::script_override_names().collect();
    let mut env: Vec<(String, String)> = vec![("PATH".into(), format!("{}:/usr/bin:/bin", base.join("bin").display())), ("KEEP_ME".into(), "kept".into())];
    env.extend(names.iter().map(|name| (name.clone(), "/the/real/app".to_string())));
    let answer = run_check(&base, "npm test", &Options { scripts: true, ..Default::default() }, &env, HEAVY_QUEUE_MAX).await.unwrap();
    let output = answer["output"].as_str().unwrap();
    assert!(output.contains("KEEP_ME=kept"), "the rest of the environment goes through: {output}");
    for name in &names {
        assert!(!output.contains(&format!("{name}=")), "{name} reached the check: {output}");
    }
}

#[test]
fn the_override_names_are_envhygienes() {
    let names: Vec<String> = podcode_core::core_routes::boot::script_override_names().collect();
    assert_eq!(names.len(), 22);
    assert_eq!(&names[..4], ["PODCODE_APP", "AGENTSCODE_APP", "PODCODE_PREV", "AGENTSCODE_PREV"]);
    assert!(names.contains(&"PODCODE_NEW_BUILD".to_string()) && names.contains(&"AGENTSCODE_NO_OPEN".to_string()));
}

#[cfg(unix)]
#[path = "ach553_checks.rs"]
mod ach553_checks;
