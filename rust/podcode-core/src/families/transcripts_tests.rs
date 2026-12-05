//! The transcripts family behind a real front door, against a stand-in TypeScript server: it answers
//! only what it can prove, and every other request reaches TypeScript unchanged (ACH-263). The host
//! and key cases are the front door's (family.rs), checked here end to end.

use super::*;
use crate::events::NoHooks;
use crate::proxy::{serve, Front};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use std::convert::Infallible;
use std::path::PathBuf;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use hyper_util::rt::TokioIo;
use tokio::net::{TcpListener, TcpStream};

const KEY: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const AGENT: &str = "4d248470-b3e6-4188-9af1-1377964b1a1d";

/// The stand-in TypeScript server: answers everything with its own marker and the target it got.
async fn start_upstream() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        loop {
            let (stream, _) = listener.accept().await.unwrap();
            tokio::spawn(async move {
                let service = service_fn(|req: Request<Incoming>| async move {
                    let body = format!("ts answered {}", req.uri());
                    Ok::<_, Infallible>(Response::builder().header("x-upstream", "ts").body(Full::new(Bytes::from(body))).unwrap())
                });
                let _ = http1::Builder::new().serve_connection(TokioIo::new(stream), service).await;
            });
        }
    });
    port
}

struct Home(PathBuf);

impl Home {
    fn new(agents: &[&str]) -> Self {
        use std::sync::atomic::{AtomicU64, Ordering};
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let dir = std::env::temp_dir().join(format!("podcode-family-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
        std::fs::create_dir_all(dir.join("transcripts")).unwrap();
        let home = Home(dir);
        home.agents(agents);
        home
    }
    fn agents(&self, ids: &[&str]) {
        let agents: Vec<String> = ids.iter().map(|id| format!(r#"{{"id":"{id}","name":"A","messages":[{{"deep":[[1]]}}]}}"#)).collect();
        std::fs::write(self.0.join("state.json"), format!(r#"{{"version":1,"agents":[{}],"projects":[],"messages":[]}}"#, agents.join(","))).unwrap();
    }
    fn transcript(&self, id: &str, text: &str) {
        std::fs::write(self.0.join("transcripts").join(format!("{id}.jsonl")), text).unwrap();
    }
}

impl Drop for Home {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

async fn start_front(home: &Home, key: Option<&str>) -> u16 {
    let upstream = start_upstream().await;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let families: Vec<Arc<dyn Family>> = vec![Arc::new(Transcripts::default())];
    let context = Context::new(home.0.clone(), upstream, key.map(str::to_string));
    tokio::spawn(serve(listener, Some(Arc::new(Front { upstream, hooks: Arc::new(NoHooks), families, context }))));
    port
}

/// One request as written; returns (status, whether TypeScript answered, body).
async fn get(port: u16, target: &str, headers: &str) -> (u16, bool, String) {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    stream.write_all(format!("GET {target} HTTP/1.1\r\n{headers}Connection: close\r\n\r\n").as_bytes()).await.unwrap();
    let mut out = Vec::new();
    stream.read_to_end(&mut out).await.unwrap();
    let text = String::from_utf8_lossy(&out).into_owned();
    let (head, body) = text.split_once("\r\n\r\n").unwrap_or((&text, ""));
    let status = head.split_whitespace().nth(1).and_then(|s| s.parse().ok()).unwrap_or(0);
    (status, head.to_ascii_lowercase().contains("x-upstream: ts"), body.to_string())
}

fn signed(host: &str) -> String {
    format!("Host: {host}\r\nx-podcode-user: {KEY}\r\n")
}

const LINES: &str = "{\"id\":\"e1\",\"kind\":\"user\",\"text\":\"hi\"}\n{\"id\":\"e2\",\"kind\":\"agent\",\"text\":\"hello\"}\n{\"id\":\"e1\",\"seen\":true}\n";

#[tokio::test]
async fn it_answers_when_it_can_prove_everything_typescript_checks() {
    let home = Home::new(&[AGENT]);
    home.transcript(AGENT, LINES);
    let port = start_front(&home, Some(KEY)).await;
    let path = format!("/api/agents/{AGENT}/entries");
    let (status, ts, body) = get(port, &path, &signed("127.0.0.1:4320")).await;
    assert_eq!((status, ts), (200, false), "{body}");
    assert_eq!(body, r#"[{"id":"e1","kind":"user","text":"hi","seen":true},{"id":"e2","kind":"agent","text":"hello"}]"#);
    let (status, ts, body) = get(port, &format!("{path}?from=e2"), &signed("localhost:4320")).await;
    assert_eq!((status, ts), (200, false));
    assert_eq!(body, r#"{"entries":[{"id":"e2","kind":"agent","text":"hello"}],"complete":true}"#);
    let (_, ts, body) = get(port, &format!("{path}?from=gone&other=1"), &signed("[::1]:4320")).await;
    assert!(!ts);
    assert!(body.ends_with(r#"],"complete":false}"#), "{body}");
    // ?from= with no value is no from at all, as in TypeScript.
    let (_, ts, body) = get(port, &format!("{path}?from="), &signed("localhost")).await;
    assert!(!ts);
    assert!(body.starts_with("[{"), "{body}");
}

#[tokio::test]
async fn anything_it_cannot_prove_goes_to_typescript_unchanged() {
    let home = Home::new(&[AGENT, "no-transcript"]);
    home.transcript(AGENT, LINES);
    home.transcript("not-an-agent", LINES);
    let port = start_front(&home, Some(KEY)).await;
    let path = format!("/api/agents/{AGENT}/entries");
    let cases = [
        (path.clone(), "Host: 127.0.0.1\r\n".to_string(), "no user key"),
        (path.clone(), format!("Host: 127.0.0.1\r\nx-podcode-user: {}\r\n", &KEY[1..]), "a wrong key"),
        (path.clone(), format!("Host: 127.0.0.1\r\nx-podcode-user: {}x\r\n", &KEY[1..]), "a key of the right length but wrong"),
        (path.clone(), signed("example.com"), "a foreign host"),
        (path.clone(), format!("x-podcode-user: {KEY}\r\n"), "no host"),
        ("/api/agents/not-an-agent/entries".to_string(), signed("localhost"), "not in state.json"),
        ("/api/agents/no-transcript/entries".to_string(), signed("localhost"), "no transcript yet"),
        ("/api/agents/mac-1~remote/entries".to_string(), signed("localhost"), "a paired machine's agent"),
        (format!("/api/agents/{AGENT}%2d/entries"), signed("localhost"), "an escaped id"),
        (format!("{path}?from=a%20b"), signed("localhost"), "an escaped from"),
        (format!("{path}?from=a&from=b"), signed("localhost"), "from twice"),
        (format!("{path}?from[]=a"), signed("localhost"), "a from Express would reshape"),
        (format!("/API/agents/{AGENT}/entries"), signed("localhost"), "another case"),
        (format!("{path}/"), signed("localhost"), "a trailing slash"),
        ("/api/agents/../state/entries".to_string(), signed("localhost"), "a path escape"),
    ];
    for (target, headers, why) in cases {
        let (_, ts, body) = get(port, &target, &headers).await;
        assert!(ts, "{why}: TypeScript should have answered, got {body}");
        assert_eq!(body, format!("ts answered {target}"), "{why}: the request reached TypeScript unchanged");
    }
}

#[tokio::test]
async fn with_no_key_it_answers_nothing() {
    let home = Home::new(&[AGENT]);
    home.transcript(AGENT, LINES);
    let port = start_front(&home, None).await;
    let (_, ts, _) = get(port, &format!("/api/agents/{AGENT}/entries"), &signed("localhost")).await;
    assert!(ts);
}

#[tokio::test]
async fn an_agent_created_after_the_last_read_of_state_json_is_found() {
    let home = Home::new(&[AGENT]);
    home.transcript(AGENT, LINES);
    home.transcript("newer", "{\"id\":\"n1\",\"text\":\"new\"}\n");
    let port = start_front(&home, Some(KEY)).await;
    let (_, ts, _) = get(port, &format!("/api/agents/{AGENT}/entries"), &signed("localhost")).await;
    assert!(!ts);
    // Not saved to state.json yet (the 150 ms debounce): TypeScript answers.
    let (_, ts, _) = get(port, "/api/agents/newer/entries", &signed("localhost")).await;
    assert!(ts);
    // A different size makes the version differ even within the file system's time resolution.
    home.agents(&[AGENT, "newer"]);
    let (_, ts, body) = get(port, "/api/agents/newer/entries", &signed("localhost")).await;
    assert!(!ts, "{body}");
    assert_eq!(body, r#"[{"id":"n1","text":"new"}]"#);
}

#[test]
fn only_plain_ids_and_query_values_are_answered_here() {
    assert!(plain("4d248470-b3e6") && !plain("a%20") && !plain("") && !plain("a/b") && !plain("a b"));
}
