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
