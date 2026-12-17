//! ACH-361: the dream engines' arguments and replies, as server/dream.ts builds and reads them.
use super::*;

#[test]
fn the_cli_arguments_are_dream_ts_s() {
    assert_eq!(codex_args(""), ["exec", "--json", "--skip-git-repo-check", "-c", "sandbox_mode=\"read-only\"", "-c", "model_reasoning_effort=\"low\"", "-"]);
    assert_eq!(codex_args("gpt-5")[7..], ["-m", "gpt-5", "-"]);
    assert_eq!(orcacode_args(""), ["-p", "-", "--json", "--read-only", "--no-session", "--effort", "low"]);
    assert_eq!(orcacode_args("openai::gpt-5")[7..], ["--provider", "openai", "--model", "gpt-5"]);
    assert_eq!(split_orcacode_model("::x"), (None, "::x".into()), "a separator first is no provider");
}

#[test]
fn the_replies_are_read_as_dream_ts_reads_them() {
    let (mut text, mut tokens) = (String::new(), None);
    for line in ["not json", r#"{"type":"item.completed","item":{"type":"agent_message","text":"{\"a\":1}"}}"#, r#"{"type":"turn.completed","usage":{"input_tokens":5,"output_tokens":7}}"#] {
        codex_line(line, &mut text, &mut tokens);
    }
    assert_eq!((text.as_str(), tokens), ("{\"a\":1}", Some(12)));
    let (mut text, mut tokens, mut cost) = (String::new(), None, None);
    for line in [r#"{"type":"assistant","message":"first"}"#, r#"{"type":"result","message":"  "}"#, r#"{"type":"summary","usage":{"inputTokens":1,"outputTokens":2,"cost":0.5}}"#] {
        orcacode_line(line, &mut text, &mut tokens, &mut cost);
    }
    assert_eq!((text.as_str(), tokens, cost), ("first", Some(3), Some(0.5)));
}

#[test]
fn the_claude_query_is_claude_dream_query_s() {
    let env: HashMap<String, String> = [("A".to_string(), "b".to_string())].into();
    let q = claude_dream_query("", "P", Path::new("/h"), "/bin/claude", &env);
    assert_eq!(q, json!({ "engine": "claude", "bin": "/bin/claude", "cwd": "/h", "prompt": "P", "env": { "A": "b" }, "model": "", "effort": "low", "kind": "turn", "maxTurns": 1, "persistSession": false, "systemPrompt": SYSTEM, "textPrompt": true, "claude": { "tools": [], "settingSources": [], "strictMcpConfig": true } }));
}

/// ACH-560: the query claudeHostDreamEngine sent for tests/externalClaude.test.ts's dream, as
/// recorded (its environment emptied, its paths named), is the one this core builds.
#[test]
fn ach560_the_claude_dream_query_is_the_one_typescript_sent() {
    let recording: Value = serde_json::from_str(include_str!("../../../../tests/fixtures/r14-reference/ach560-claude.json")).unwrap();
    let sent = recording["dream"]["input"].as_array().unwrap().iter().find(|l| l["t"] == "query").unwrap()["query"].clone();
    assert_eq!(claude_dream_query("haiku", "Review this.", Path::new("CWD"), "FAKE_CLAUDE", &HashMap::new()), sent);
}

#[cfg(unix)]
#[tokio::test]
async fn a_cli_that_fails_says_why_in_its_stderr_or_its_exit_code() {
    let dir = tempfile::tempdir().unwrap();
    let script = dir.path().join("cli");
    std::fs::write(&script, "#!/bin/sh\ncat >/dev/null\necho 'no auth' >&2\nexit 2\n").unwrap();
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
    let err = cli("codex", script.to_str().unwrap(), &[], dir.path(), "prompt", false).await.unwrap_err();
    assert_eq!(err.message, "no auth");
    std::fs::write(&script, "#!/bin/sh\ncat >/dev/null\nexit 3\n").unwrap();
    let err = cli("orcacode", script.to_str().unwrap(), &[], dir.path(), "prompt", true).await.unwrap_err();
    assert_eq!(err.message, "orcacode exited with code 3");
    std::fs::write(&script, "#!/bin/sh\nread x\necho '{\"type\":\"result\",\"message\":\"done\"}'\n").unwrap();
    assert_eq!(cli("orcacode", script.to_str().unwrap(), &[], dir.path(), "prompt\n", true).await.unwrap().text, "done");
}
