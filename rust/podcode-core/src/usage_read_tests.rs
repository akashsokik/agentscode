//! The reads' pure parts against what server/usage.ts does (the names and messages were taken from
//! Node), and the refusals that ask nothing. The reads' I/O runs end to end in
//! tests/contract/usage.test.ts against the contract run's stand-ins, under ts and rust.

use super::*;

#[test]
fn keychain_names_match_claude_code() {
    assert_eq!(keychain_service(None), "Claude Code-credentials");
    assert_eq!(keychain_service(Some("/Users/me/.claude-work")), "Claude Code-credentials-1e91dd84");
    // NFC first: a decomposed é names the same item as the composed one.
    assert_eq!(keychain_service(Some("/Users/me/cafe\u{301}")), "Claude Code-credentials-12e72a48");
    assert_eq!(keychain_service(Some("/Users/me/caf\u{e9}")), "Claude Code-credentials-12e72a48");
}

#[test]
fn a_credentials_blob_needs_a_non_blank_access_token() {
    assert!(credential_blob(r#" {"claudeAiOauth":{"accessToken":"t"}} "#).is_some());
    assert!(credential_blob(r#"{"accessToken":"t"}"#).is_some(), "the root object when there is no claudeAiOauth");
    assert!(credential_blob(r#"{"claudeAiOauth":{"accessToken":"  "}}"#).is_none());
    assert!(credential_blob(r#"{"claudeAiOauth":"x","accessToken":"t"}"#).is_some(), "a claudeAiOauth that is not an object is ignored");
    assert!(credential_blob(r#"{"claudeAiOauth":{}, "accessToken":"t"}"#).is_none(), "an object claudeAiOauth is the one asked");
    assert!(credential_blob(r#"[{"accessToken":"t"}]"#).is_none());
    assert!(credential_blob("").is_none());
    assert!(credential_blob("not json").is_none());
}

#[test]
fn an_expired_token_with_a_refresh_token_is_not_a_sign_out() {
    let renewable = expired_error(&json!({ "refreshToken": "r" }));
    assert_eq!((renewable.message.as_str(), renewable.unavailable), ("Claude usage updates after your next Claude message.", false));
    for oauth in [json!({}), json!({ "refreshToken": " " }), json!({ "refreshToken": 5 })] {
        let out = expired_error(&oauth);
        assert_eq!((out.message.as_str(), out.unavailable), ("Claude sign-in expired. Run claude auth login, then refresh.", true));
    }
}

#[test]
fn codex_errors_read_as_typescript_words_them() {
    let signed_out = codex_error("Error: Not Logged In to ChatGPT");
    assert_eq!((signed_out.message.as_str(), signed_out.unavailable), ("Sign in with codex login, then refresh usage.", true));
    assert_eq!(codex_error("").message, "Codex usage request failed.");
    assert_eq!(codex_error("rate limited").message, "rate limited");
    let long = "é".repeat(201);
    assert_eq!(codex_error(&long).message, format!("{}...", "é".repeat(199)));
    assert_eq!(codex_error(&"x".repeat(200)).message, "x".repeat(200), "200 is kept whole");
}

#[test]
fn a_message_that_is_not_a_string_reads_as_javascript_string_of_it() {
    let cases = [(json!(5), "5"), (json!(1.5), "1.5"), (json!(true), "true"), (json!([1, null, "a"]), "1,,a"), (json!({ "a": 1 }), "[object Object]"), (json!(-0.0), "0")];
    for (value, want) in cases {
        assert_eq!(js_string(&value), want, "{value}");
    }
}

#[test]
fn only_a_loopback_http_url_stands_in_for_claude() {
    for url in ["http://127.0.0.1:9/usage", "http://localhost:9", "http://[::1]:9/x"] {
        assert!(loopback(url), "{url}");
    }
    for url in ["https://127.0.0.1:9/usage", "http://api.anthropic.com/api/oauth/usage", "http://127.0.0.1.evil.test/", "http://localhost.evil.test:9/", "ftp://localhost/"] {
        assert!(!loopback(url), "{url}");
    }
}

#[tokio::test]
async fn a_contract_run_without_a_security_stand_in_refuses_and_asks_nothing() {
    let options = ReadOptions { contract: true, security: None, claude_usage_url: Some("http://127.0.0.1:9/usage".into()) };
    let out = read_claude(&options).await.unwrap_err();
    assert_eq!((out.message.as_str(), out.unavailable), (CONTRACT_NO_READ, true));
}

#[tokio::test]
async fn a_missing_engine_reads_as_not_installed() {
    let codex = read_codex(None, Duration::from_secs(1)).await.unwrap_err();
    assert_eq!((codex.message.as_str(), codex.unavailable), ("Codex is not installed.", true));
    let gone = Path::new("/nonexistent/podcode-test/codex");
    let codex = read_codex(Some(gone), Duration::from_secs(1)).await.unwrap_err();
    assert_eq!((codex.message.as_str(), codex.unavailable), ("Codex is not installed.", true));
    let agy = read_antigravity(Some(Path::new("/nonexistent/podcode-test/agy")), Duration::from_secs(1)).await.unwrap_err();
    assert_eq!((agy.message.as_str(), agy.unavailable), ("Antigravity is not installed.", true));
}

#[tokio::test]
async fn an_engine_without_a_reader_is_not_read() {
    assert!(read("orcacode", &ReadOptions::default()).await.is_none());
}

#[test]
fn an_accepted_contract_run_takes_only_usable_stand_ins() {
    let env = |security: &'static str, url: &'static str| move |name: &str| match name {
        "PODCODE_CONTRACT_SECURITY" => Some(security.to_string()),
        "PODCODE_CONTRACT_CLAUDE_USAGE_URL" => Some(url.to_string()),
        _ => None,
    };
    let remote = ReadOptions::for_run(true, env("", "https://api.anthropic.com/api/oauth/usage"));
    assert!(remote.contract, "still a contract run: the reads refuse");
    assert!(remote.security.is_none() && remote.claude_usage_url.is_none(), "a blank tool and a real host are never stand-ins");
    let off = ReadOptions::for_run(false, env("/tmp/security", "http://127.0.0.1:9/usage"));
    assert!(!off.contract && off.security.is_none() && off.claude_usage_url.is_none());
}

// ---- tests/usage.test.ts, its reader tests ported (R14 final, ACH-556) ------------------------------
// The stand-in engines are /bin/sh scripts where the originals were node scripts: same lines out,
// same exits, and no node needed to run cargo test.

/// usage.test.ts:16-23.
#[test]
fn credentials_need_a_token_and_an_expired_one_with_a_refresh_token_is_not_a_sign_out() {
    assert!(credential_blob(r#"{"claudeAiOauth":{"accessToken":"t","expiresAt":1}}"#).is_some());
    assert!(credential_blob(r#"{"accessToken":"t"}"#).is_some());
    assert_eq!(credential_blob(r#"{"accessToken":" "}"#), None);
    assert_eq!(credential_blob("not json"), None);
    assert!(!expired_error(&json!({ "accessToken": "a", "refreshToken": "r" })).unavailable);
    assert!(expired_error(&json!({ "accessToken": "", "refreshToken": "" })).unavailable);
}

#[cfg(unix)]
fn stand_in(dir: &Path, name: &str, script: &str) -> PathBuf {
    use std::os::unix::fs::PermissionsExt;
    let file = dir.join(name);
    std::fs::write(&file, format!("#!/bin/sh\n{script}\n")).unwrap();
    std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
    file
}

/// usage.test.ts:28-44 fakeCodex: just enough app-server. It answers initialize, notes initialized,
/// asks for the time before answering the rate limits, and answers them once the clock came back.
#[cfg(unix)]
fn fake_codex(dir: &Path, result: &str) -> PathBuf {
    stand_in(dir, "codex", &format!(r#"initialized=0
while IFS= read -r line; do
  case "$line" in
    *'"id":1,"method":"initialize"'*) printf '%s\n' '{{"id":1,"result":{{}}}}' ;;
    *'"method":"initialized"'*) initialized=1 ;;
    *'"id":2,"method":"account/rateLimits/read"'*) printf '%s\n' '{{"id":"clock","method":"currentTime/read","params":{{}}}}' ;;
    *'"id":"clock"'*'"result"'*) if [ "$initialized" = 1 ]; then printf '%s\n' '{result}'; fi ;;
  esac
done"#))
}

/// The load budget the originals gave their stand-ins (tests/helpers.ts LOAD_BUDGET_MS).
#[cfg(unix)]
const LOAD_BUDGET: Duration = Duration::from_secs(60);

/// usage.test.ts:48-52.
#[cfg(unix)]
#[tokio::test]
async fn codex_usage_comes_from_app_server_answering_its_requests_on_the_way() {
    let dir = tempfile::tempdir().unwrap();
    let bin = fake_codex(dir.path(), r#"{"id":2,"result":{"rateLimits":{"primary":{"usedPercent":7,"windowDurationMins":300,"resetsAt":1800000000},"secondary":{"usedPercent":33,"windowDurationMins":10080}}}}"#);
    let windows = read_codex(Some(&bin), LOAD_BUDGET).await.unwrap();
    assert_eq!(windows.iter().map(|w| (w.minutes, w.used_percent)).collect::<Vec<_>>(), [(300, 7.0), (10_080, 33.0)]);
}

/// usage.test.ts:54-58.
#[cfg(unix)]
#[tokio::test]
async fn a_signed_out_codex_reads_as_unavailable_a_missing_one_too() {
    let dir = tempfile::tempdir().unwrap();
    let bin = fake_codex(dir.path(), r#"{"id":2,"error":{"code":-32000,"message":"Not signed in"}}"#);
    let error = read_codex(Some(&bin), LOAD_BUDGET).await.unwrap_err();
    assert!(error.unavailable && error.message.contains("codex login"), "{error:?}");
    assert!(read_codex(None, LOAD_BUDGET).await.unwrap_err().unavailable);
}

#[cfg(unix)]
fn fixture(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/fixtures/antigravity").join(name)
}

/// usage.test.ts:143-164, the reader's part: `agy usage --json` and nothing else, with stdin closed
/// (the stand-in reads stdin to its end before it answers, so an open stdin would time the read out).
#[cfg(unix)]
#[tokio::test]
async fn antigravity_usage_runs_read_only_agy_usage_json_with_stdin_closed() {
    let dir = tempfile::tempdir().unwrap();
    let argv_log = dir.path().join("argv.txt");
    let bin = stand_in(dir.path(), "agy", &format!("cat > /dev/null\nprintf '%s\\n' \"$@\" > '{}'\ncat '{}'", argv_log.display(), fixture("usage.json").display()));
    let windows = read_antigravity(Some(&bin), LOAD_BUDGET).await.unwrap();
    assert_eq!(std::fs::read_to_string(&argv_log).unwrap().lines().collect::<Vec<_>>(), ["usage", "--json"]);
    assert_eq!(windows.len(), 1);
    assert_eq!(windows[0].minutes, 10_080);

    let signed_out = stand_in(dir.path(), "agy-signed-out", "printf '%s\\n' 'Authentication required: please sign in' >&2\nexit 1");
    let error = read_antigravity(Some(&signed_out), LOAD_BUDGET).await.unwrap_err();
    assert!(error.unavailable && error.message.contains("agy"), "{error:?}");

    let transient = stand_in(dir.path(), "agy-transient", "printf '%s\\n' '503 service unavailable' >&2\nexit 1");
    assert!(!read_antigravity(Some(&transient), LOAD_BUDGET).await.unwrap_err().unavailable);

    assert!(read_antigravity(None, LOAD_BUDGET).await.unwrap_err().unavailable);
}

/// usage.test.ts:192-194. Unix only, as the one test that reads them (ACH-573: unused on Windows).
#[cfg(unix)]
const AGY_QUOTA_LINE: &str = "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 121h28m15s.";
#[cfg(unix)]
const QUOTA_MS: i64 = (121 * 3600 + 28 * 60 + 15) * 1000;

/// usage.test.ts:196-211.
#[cfg(unix)]
#[tokio::test]
async fn agy_at_its_quota_the_recorded_usage_reads_100_percent_of_the_weekly_limit_and_so_does_its_quota_line() {
    use crate::usage::{parse_antigravity_quota_text, parse_antigravity_usage, UsageWindow};
    let recorded: Value = serde_json::from_str(&std::fs::read_to_string(fixture("usage-limit-reached.json")).unwrap()).unwrap();
    let windows = parse_antigravity_usage(&recorded).unwrap();
    assert_eq!(windows.len() - 1, 0);
    let window = |resets_at: Option<i64>| UsageWindow { used_percent: 100.0, minutes: 10_080, resets_at, model: None };
    assert_eq!(windows[0], window(Some(1_796_765_314_000)), "Date.parse('2026-12-08T21:28:34Z')");
    let now = 1_796_328_000_000; // Date.UTC(2026, 11, 3, 20, 0)
    assert_eq!(parse_antigravity_quota_text(AGY_QUOTA_LINE, now), Some(window(Some(now + QUOTA_MS))));
    assert_eq!(parse_antigravity_quota_text("Individual quota reached. Resets in 5d 1h", now), Some(window(Some(now + (5 * 24 + 1) * 3_600_000))));
    assert_eq!(parse_antigravity_quota_text("Individual quota reached.", now), Some(window(None)), "no time given: no reset");
    assert_eq!(parse_antigravity_quota_text("The migration ran; 48,120 rows.", now), None);
    // agy usage printing the quota line instead of JSON: that is the state, not an error.
    let dir = tempfile::tempdir().unwrap();
    let at_quota = stand_in(dir.path(), "agy", &format!("printf '%s\\n' '{AGY_QUOTA_LINE}'\nexit 1"));
    let read = read_antigravity(Some(&at_quota), LOAD_BUDGET).await.unwrap();
    assert_eq!(read[0].used_percent, 100.0);
    assert_eq!(read[0].minutes, 10_080);
    assert!(read[0].resets_at.is_some_and(|at| (at - (now_ms() + QUOTA_MS)).abs() < 60_000));
}
