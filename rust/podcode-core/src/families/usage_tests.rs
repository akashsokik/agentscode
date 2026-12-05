//! The usage family's routes: which requests are its own, and the answer's shape.

use super::*;
use crate::usage_read::CONTRACT_NO_READ;
use http_body_util::BodyExt;
use tower::ServiceExt;

#[test]
fn it_owns_the_read_route_of_engines_with_a_reader_only() {
    for path in ["/api/usage/claude/read", "/api/usage/codex/read", "/api/usage/antigravity/read"] {
        assert!(engine_of(path).is_some(), "{path}");
    }
    for path in ["/api/usage/orcacode/read", "/api/usage/codex", "/api/usage/codex/refresh", "/api/usage/codex/read/x", "/api/usage//read", "/api/usage/claude%2F/read"] {
        assert!(engine_of(path).is_none(), "{path}");
    }
}

#[tokio::test]
async fn a_refusal_answers_with_the_error_and_whether_usage_is_unavailable() {
    let router = router(ReadOptions { contract: true, security: None, claude_usage_url: None });
    let request = axum::http::Request::get("/api/usage/claude/read").body(axum::body::Body::empty()).unwrap();
    let response = router.oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let body = response.into_body().collect().await.unwrap().to_bytes();
    let value: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(value, json!({ "error": CONTRACT_NO_READ, "unavailable": true }));
}

#[test]
fn an_engine_rust_cannot_find_is_handed_back_to_typescript() {
    let found = |_: &str| Some(std::path::PathBuf::from("/usr/local/bin/x"));
    let missing = |_: &str| None;
    assert!(hand_back("codex", missing));
    assert!(hand_back("antigravity", |name: &str| { assert_eq!(name, "agy"); None }));
    assert!(!hand_back("codex", found));
    assert!(!hand_back("claude", missing), "Claude's read runs no engine executable");
}
