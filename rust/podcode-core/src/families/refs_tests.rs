use super::*;
use crate::{
    events::NoHooks,
    proxy::{serve, Front},
};
use hyper::{server::conn::http1, service::service_fn};
use hyper_util::rt::TokioIo;
use std::{
    convert::Infallible,
    path::PathBuf,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
};
use tokio::net::TcpListener;

const KEY: &str = "core-run-key";
struct TestFront {
    port: u16,
    dir: PathBuf,
    seen: Arc<Mutex<Vec<Value>>>,
}
impl Drop for TestFront {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}
async fn start(key: Option<&str>) -> TestFront {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let dir = std::env::temp_dir().join(format!(
        "podcode-refs-{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ));
    std::fs::create_dir_all(dir.join("projects/TST")).unwrap();
    std::fs::write(
        dir.join("projects/TST/notes.md"),
        "## TST-N1 Rust reader\n- author: Vic\n\nBody from Markdown.\n",
    )
    .unwrap();
    let seen = Arc::new(Mutex::new(Vec::new()));
    let calls = seen.clone();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        loop {
            let (stream, _) = listener.accept().await.unwrap();
            let calls = calls.clone();
            tokio::spawn(async move {
                let service = service_fn(move |req: Request<Incoming>| {
                    let calls = calls.clone();
                    async move {
                        let (parts, body) = req.into_parts();
                        let bytes = body.collect().await.unwrap().to_bytes();
                        let body: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
                        calls.lock().unwrap().push(json!({"path":parts.uri.to_string(),"method":parts.method.as_str(),"body":String::from_utf8_lossy(&bytes),"key":parts.headers.get("x-podcode-user").and_then(|v|v.to_str().ok()),"authorization":parts.headers.get(header::AUTHORIZATION).and_then(|v|v.to_str().ok())}));
                        let (status, result) = match parts.uri.path() {
                            "/api/internal/refs/context"
                                if parts
                                    .headers
                                    .get("x-podcode-user")
                                    .is_some_and(|v| v == KEY)
                                    && (body["token"].is_null()
                                        || body["token"] == "agent-token") =>
                            {
                                (
                                    StatusCode::OK,
                                    json!({"projects":[],"counts":{"TST-N1":2},"citations":[{"key":"citation"}]}),
                                )
                            }
                            "/api/internal/refs/result" if body["token"] == "agent-token" => (
                                StatusCode::OK,
                                json!({"result":body["result"],"mail":"once"}),
                            ),
                            "/api/internal/refs/context" | "/api/internal/refs/result" => {
                                (StatusCode::UNAUTHORIZED, json!({"error":"expired"}))
                            }
                            _ => (
                                StatusCode::IM_A_TEAPOT,
                                json!({"from":"ts","path":parts.uri.to_string(),"body":String::from_utf8_lossy(&bytes)}),
                            ),
                        };
                        Ok::<_, Infallible>(proxy::full(
                            status,
                            "application/json",
                            result.to_string(),
                        ))
                    }
                });
                let _ = http1::Builder::new()
                    .serve_connection(TokioIo::new(stream), service)
                    .await;
            });
        }
    });
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let front = Arc::new(Front {
        upstream,
        hooks: Arc::new(NoHooks),
        families: vec![Arc::new(Refs)],
        context: Context::new(dir.clone(), upstream, key.map(str::to_owned)),
    });
    tokio::spawn(serve(listener, Some(front)));
    TestFront { port, dir, seen }
}
async fn call(
    t: &TestFront,
    method: &str,
    path: &str,
    headers: &[(&str, &str)],
    body: &str,
) -> (StatusCode, Value) {
    let mut req = Request::builder()
        .method(method)
        .uri(path)
        .header(header::HOST, "localhost:1234")
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CONTENT_LENGTH, body.len());
    for (key, value) in headers {
        req = req.header(*key, *value);
    }
    let response = proxy::forward_buffered(
        t.port,
        req.body(()).unwrap().into_parts().0,
        Bytes::copy_from_slice(body.as_bytes()),
    )
    .await;
    let status = response.status();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    (status, serde_json::from_slice(&bytes).unwrap())
}
#[tokio::test]
async fn serves_http_reads_in_rust_and_bearer_reads_through_the_per_call_bridge() {
    let t = start(Some(KEY)).await;
    let (status, body) = call(
        &t,
        "GET",
        "/api/refs/TST-N1",
        &[("x-podcode-user", KEY)],
        "",
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["body"], "Body from Markdown.");
    assert_eq!(body["mentions"], 2);
    assert_eq!(body["citations"], json!([{"key":"citation"}]));
    for _ in 0..2 {
        let (status, body) = call(
            &t,
            "POST",
            "/api/comms",
            &[("authorization", "Bearer agent-token")],
            r#"{"tool":"ref_get","args":{"id":"TST-N1"}}"#,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["result"]["body"], "Body from Markdown.");
        assert_eq!(body["mail"], "once");
    }
    let calls = t.seen.lock().unwrap();
    assert_eq!(
        calls
            .iter()
            .filter(|v| v["path"] == "/api/internal/refs/result")
            .count(),
        2,
        "no credential/result cache"
    );
    assert!(
        calls.iter().all(|v| v["path"] != "/api/comms"),
        "Rust answered both tool reads"
    );
}
#[tokio::test]
async fn writes_bad_calls_missing_credentials_and_unknown_paths_reach_ts_unchanged() {
    let t = start(Some(KEY)).await;
    for body in [
        r#"{ "tool": "note_add", "args": {"title":"x"} }"#,
        r#"{"tool":"ref_get","args":{"id":"TST-N99"}}"#,
        r#"{"tool":"ref_get","args":{}}"#,
        r#"{"tool":"ref_search","args":{"query":"x","project":"missing"}}"#,
        "{invalid",
    ] {
        let (status, result) = call(
            &t,
            "POST",
            "/api/comms?keep=%2F",
            &[
                ("authorization", "Bearer agent-token"),
                ("x-original", "keep"),
            ],
            body,
        )
        .await;
        assert_eq!(status, StatusCode::IM_A_TEAPOT);
        assert_eq!(result["body"], body);
        assert_eq!(result["path"], "/api/comms?keep=%2F");
    }
    let body = r#"{"tool":"ref_get","args":{"id":"TST-N1"}}"#;
    for headers in [vec![], vec![("authorization", "Bearer expired")]] {
        let (status, result) = call(&t, "POST", "/api/comms", &headers, body).await;
        assert_eq!(status, StatusCode::IM_A_TEAPOT);
        assert_eq!(result["body"], body);
    }
    for path in ["/api/refs", "/api/refs/TST-N1"] {
        assert_eq!(
            call(&t, "GET", path, &[], "").await.0,
            StatusCode::IM_A_TEAPOT
        );
    }
    for path in [
        "/api/refs/TST-N1/issues",
        "/api/refs/TST-N99",
        "/api/refs/search?q=a&q=b",
    ] {
        assert_eq!(
            call(&t, "GET", path, &[("x-podcode-user", KEY)], "")
                .await
                .0,
            StatusCode::IM_A_TEAPOT
        );
    }
    let inert = start(None).await;
    assert_eq!(
        call(
            &inert,
            "POST",
            "/api/comms",
            &[("authorization", "Bearer agent-token")],
            body
        )
        .await
        .0,
        StatusCode::IM_A_TEAPOT
    );
    assert_eq!(
        inert.seen.lock().unwrap().len(),
        1,
        "no key means no bridge calls"
    );
}
