//! ACH-375: the paired-mail bridge against a stand-in for TypeScript's routes (server/corePairedMail.ts).

use super::*;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

/// A stand-in TypeScript on loopback: each request's method, path, key and body, answered by `reply`.
async fn typescript(reply: fn(&str, &str) -> (u16, String)) -> (u16, Arc<std::sync::Mutex<Vec<(String, String, String, String)>>>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
    let log = seen.clone();
    tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else { return };
            let log = log.clone();
            tokio::spawn(async move {
                let mut data = Vec::new();
                let mut buf = [0u8; 4096];
                let (head, body) = loop {
                    let n = socket.read(&mut buf).await.unwrap();
                    data.extend_from_slice(&buf[..n]);
                    let text = String::from_utf8_lossy(&data).to_string();
                    if let Some(at) = text.find("\r\n\r\n") {
                        let head = text[..at].to_string();
                        let length = head.lines().find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap())).unwrap_or(0);
                        if data.len() >= at + 4 + length { break (head, text[at + 4..at + 4 + length].to_string()); }
                    }
                };
                let first: Vec<&str> = head.lines().next().unwrap().split(' ').collect();
                let key = head.lines().find_map(|l| l.to_ascii_lowercase().starts_with("x-podcode-user:").then(|| l[15..].trim().to_string())).unwrap_or_default();
                log.lock().unwrap().push((first[0].to_string(), first[1].to_string(), key, body.clone()));
                let (status, json) = reply(first[1], &body);
                let answer = format!("HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{json}", json.len());
                socket.write_all(answer.as_bytes()).await.unwrap();
            });
        }
    });
    (port, seen)
}

fn bridge(port: u16, key: Option<&str>) -> PairedBridge {
    let key = key.map(str::to_string);
    PairedBridge { upstream: port, key: Arc::new(move || key.clone()) }
}

#[tokio::test]
async fn the_bridge_reads_the_paired_machines_and_sends_with_the_run_key() {
    let (port, seen) = typescript(|path, body| match path {
        "/api/internal/paired-mail" => (200, r#"{"agents":[{"id":"mach_0a1b2c3d--r1","name":"Rae"}],"projects":[{"id":"mach_0a1b2c3d--p1"}],"canMessage":["mach_0a1b2c3d"]}"#.into()),
        _ if body.contains("\"refuse\"") => (409, r#"{"error":"Mini is not connected."}"#.into()),
        _ => (200, r#"{"id":"their-1","status":"delivered"}"#.into()),
    }).await;
    let hooks = bridge(port, Some("run-key"));
    let pairing = hooks.pairing().await;
    assert_eq!(pairing.agents, vec![json!({ "id": "mach_0a1b2c3d--r1", "name": "Rae" })]);
    assert_eq!(pairing.projects.len(), 1);
    assert!(pairing.can_message("mach_0a1b2c3d") && !pairing.can_message("mach_11112222"));
    let body = json!({ "id": "u1", "toAgentId": "r1", "text": "Hi", "dropped": jsjson::undefined() });
    assert_eq!(hooks.send_paired("mach_0a1b2c3d", &body).await.unwrap(), json!({ "id": "their-1", "status": "delivered" }));
    let refused = hooks.send_paired("mach_0a1b2c3d", &json!({ "text": "refuse" })).await.unwrap_err();
    assert_eq!((refused.status, refused.message.as_str()), (409, "Mini is not connected."), "TypeScript's refusal as it gave it");
    let seen = seen.lock().unwrap().clone();
    assert_eq!(seen[0], ("GET".into(), "/api/internal/paired-mail".into(), "run-key".into(), String::new()));
    assert_eq!((seen[1].0.as_str(), seen[1].1.as_str(), seen[1].2.as_str()), ("POST", "/api/internal/paired-mail/send", "run-key"));
    assert_eq!(seen[1].3, r#"{"machineId":"mach_0a1b2c3d","body":{"id":"u1","toAgentId":"r1","text":"Hi"}}"#, "as JSON.stringify writes it");
}

#[tokio::test]
async fn without_the_key_or_typescript_nothing_is_paired_and_nothing_goes_out() {
    let (port, seen) = typescript(|_, _| (200, "{}".into())).await;
    let keyless = bridge(port, None);
    assert!(keyless.pairing().await.agents.is_empty());
    assert_eq!(keyless.send_paired("m", &json!({})).await.unwrap_err().status, 503);
    assert!(seen.lock().unwrap().is_empty(), "never asked without the key");
    let closed = { let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap(); l.local_addr().unwrap().port() };
    let away = bridge(closed, Some("run-key"));
    assert!(away.pairing().await.agents.is_empty());
    assert_eq!(away.send_paired("m", &json!({})).await.unwrap_err().status, 503);
}
