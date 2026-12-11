//! GET /login and POST /api/front/check as server/app.ts answers them (ACH-454); the key-only paths
//! a browser session never opens.
use super::*;
use http_body_util::BodyExt;

fn core_in(dir: &std::path::Path, state: &str) -> Arc<Runtime> {
    std::fs::write(dir.join("state.json"), state).unwrap();
    Runtime::boot(dir, vec![]).unwrap()
}

async fn text(response: Response<Body>) -> (StatusCode, hyper::HeaderMap, String) {
    let (parts, body) = response.into_parts();
    let bytes = body.collect().await.unwrap().to_bytes();
    (parts.status, parts.headers, String::from_utf8(bytes.to_vec()).unwrap())
}

#[tokio::test]
async fn a_sign_in_code_signs_one_browser_in_with_app_ts_headers_and_page() {
    let dir = tempfile::tempdir().unwrap();
    let core = core_in(dir.path(), "{}");
    let (status, headers, body) = text(login(&core, "code=nope")).await;
    assert_eq!((status, body.as_str()), (StatusCode::FORBIDDEN, USED_LINK));
    assert_eq!(headers[header::CONTENT_TYPE], "text/plain; charset=utf-8");

    let code = core.sessions.new_login_code();
    // A code given twice is an array to Express, which no code matches.
    assert_eq!(text(login(&core, &format!("code={code}&code={code}"))).await.0, StatusCode::FORBIDDEN);
    let (status, headers, page) = text(login(&core, &format!("code={code}&to=%2Fissues%3Fx%3D%3C1%3E"))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(headers[header::SET_COOKIE], "podcode_user=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0");
    assert_eq!(headers[header::CACHE_CONTROL], "no-store");
    assert_eq!(headers[header::REFERRER_POLICY], "no-referrer");
    assert_eq!(headers[header::CONTENT_SECURITY_POLICY], LOGIN_CSP);
    assert_eq!(headers[header::CONTENT_TYPE], "text/html; charset=utf-8");
    let token = page.split("token: '").nth(1).unwrap().split('\'').next().unwrap().to_string();
    assert_eq!(token.len(), 64);
    assert!(core.sessions.allows(&token), "the page's session is the core's");
    assert!(page.contains(r#"location.replace("/issues?x=\u003c1>");"#), "the next path, '<' escaped as app.ts escapes it: {page}");
    assert!(page.starts_with("<!doctype html><title>Signing in to PodCode</title><p>Signing in…</p>\n<script>\n(async () => {\n  history.replaceState(null, '', '/login');"));
    assert_eq!(text(login(&core, &format!("code={code}"))).await.0, StatusCode::FORBIDDEN, "once");

    for to in ["%2F%2Fevil.example", "%2F%5Cevil.example", "https%3A%2F%2Fevil.example", "%2F%09%2Fevil"] {
        let code = core.sessions.new_login_code();
        let (_, _, page) = text(login(&core, &format!("code={code}&to={to}"))).await;
        assert!(page.contains(r#"location.replace("/");"#), "{to}");
    }
}

#[tokio::test]
async fn the_front_check_answers_the_project_or_404() {
    let dir = tempfile::tempdir().unwrap();
    let core = core_in(dir.path(), r#"{"projects":[{"id":"p1","name":"web","path":"/w","code":"WEB"}]}"#);
    assert_eq!(text(front_check(&core, &json!({})).await).await.2, "{}");
    let (status, _, body) = text(front_check(&core, &json!({ "projectId": "p1" })).await).await;
    assert_eq!((status, body.as_str()), (StatusCode::OK, r#"{"project":{"id":"p1","name":"web","path":"/w"}}"#));
    for missing in [json!({ "projectId": "nope" }), json!({ "projectId": null })] {
        let (status, _, body) = text(front_check(&core, &missing).await).await;
        assert_eq!((status, body.as_str()), (StatusCode::NOT_FOUND, r#"{"error":"No project with that id."}"#));
    }
}

#[test]
fn key_only_paths_are_read_in_every_spelling() {
    use crate::family::key_only_path;
    for path in ["/api/internal/refs/x", "/API/Internal/work/y", "//api//internal/machines/z", "/api/%69nternal/browser/tabs", "/api%2Finternal/x", "/__core/push-guard/override", "/__CORE/process/run-check", "/%5F%5Fcore/desktop", "\\api\\internal\\x"] {
        assert!(key_only_path(path), "{path} takes the run key only");
    }
    for path in ["/api/state", "/api/agents/a1/entries", "/login", "/api/push-guard/check", "/api/internals", "/ws"] {
        assert_eq!(key_only_path(path), path == "/api/internals", "{path}");
    }
}

/// Context::take_session: under core=rust a live session from a local Host becomes the run key on a
/// user route; never on a key-only path, from another Host, once expired or unknown, or under core=ts.
#[test]
fn a_session_stands_for_the_key_only_on_user_routes() {
    let dir = tempfile::tempdir().unwrap();
    let key = "k".repeat(64);
    let ctx = crate::family::Context::new(dir.path().to_path_buf(), 1, Some(key.clone()));
    let request = |path: &str, host: &str, user: &str| hyper::Request::builder().uri(path).header(header::HOST, host).header("x-podcode-user", user).body(()).unwrap();
    let swapped = |ctx: &crate::family::Context, path: &str, host: &str, user: &str| {
        let mut req = request(path, host, user);
        let took = ctx.take_session(&mut req) == crate::family::Session::Swapped;
        (took, req.headers()["x-podcode-user"].to_str().unwrap().to_string())
    };
    // core=ts: TypeScript owns sessions; the front door never swaps.
    assert!(!swapped(&ctx, "/api/state", "127.0.0.1:4320", "anything").0);
    let core = core_in(dir.path(), "{}");
    ctx.set_core(core.clone());
    let session = core.sessions.new_browser_session();
    assert_eq!(swapped(&ctx, "/api/state", "127.0.0.1:4320", &session), (true, key.clone()), "a user route");
    assert_eq!(swapped(&ctx, "/api/agents/a1/entries", "localhost:4320", &session), (true, key.clone()));
    for path in ["/api/internal/refs/get", "/API/internal/work/x", "/__core/push-guard/override", "/__core/desktop", "/api/%69nternal/machines/mirror"] {
        assert_eq!(swapped(&ctx, path, "127.0.0.1:4320", &session), (false, session.clone()), "{path} stays key-only");
    }
    assert_eq!(swapped(&ctx, "/api/state", "evil.example:4320", &session), (false, session.clone()), "a non-loopback Host");
    assert_eq!(swapped(&ctx, "/api/state", "127.0.0.1:4320", &"f".repeat(64)), (false, "f".repeat(64)), "an unknown session");
    assert_eq!(swapped(&ctx, "/api/state", "127.0.0.1:4320", &key), (false, key.clone()), "the key itself is left as it is");
    // On TypeScript's own bridges a session gets their refusal, word for word; elsewhere it goes on as it came.
    let refused = |path: &str| { let mut req = request(path, "127.0.0.1:4320", &session); *req.method_mut() = hyper::Method::POST; ctx.take_session(&mut req) };
    assert_eq!(refused("/api/internal/work/context"), crate::family::Session::Refused("The core bridge requires the run key."));
    assert_eq!(refused("/api/internal/machines/mirror"), crate::family::Session::Refused("The machines bridge requires the run key."));
    assert_eq!(refused("/API/internal/work/context"), crate::family::Session::None, "another spelling never reaches the bridge");
    assert_eq!(refused("/__core/desktop"), crate::family::Session::None);
    assert_eq!(refused("/api/internal/storage/source"), crate::family::Session::None, "not a bridge: its own route refuses the session");
    assert_eq!(refused("/api/internal/work/a/b"), crate::family::Session::None, "one segment for :operation");
}

#[test]
fn the_bridges_behind_allows_core_are_exactly_typescripts() {
    use crate::family::bridge_refusal;
    use hyper::Method;
    let core = Some("The core bridge requires the run key.");
    assert_eq!(bridge_refusal(&Method::GET, "/api/internal/browser/bridge-token"), core);
    assert_eq!(bridge_refusal(&Method::POST, "/api/internal/browser/bridge-token"), None);
    assert_eq!(bridge_refusal(&Method::POST, "/api/internal/refs/get"), core);
    assert_eq!(bridge_refusal(&Method::POST, "/api/internal/work/context/"), core);
    assert_eq!(bridge_refusal(&Method::POST, "/api/internal/renderer-error"), core);
    assert_eq!(bridge_refusal(&Method::POST, "/api/internal/machines/mirror"), Some("The machines bridge requires the run key."));
    assert_eq!(bridge_refusal(&Method::GET, "/api/internal/storage/source"), None);
    assert_eq!(bridge_refusal(&Method::POST, "/api/internal/work/"), None);
}
