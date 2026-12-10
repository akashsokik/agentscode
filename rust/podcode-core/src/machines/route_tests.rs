use super::*;
use crate::desktop_channel::{read_frame, Frame, Kind};
use tokio::io::{duplex, split, AsyncWriteExt, BufReader};

fn cases() -> Value {
    serde_json::from_str(include_str!("../../testdata/machines/cases.json")).unwrap()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// What lanClient.ts's target gave, in the oracle's shape.
fn outcome(result: Result<MachineTarget, ConnectError>) -> Value {
    match result {
        Ok(t) => json!({"ok": {"host": t.host, "port": t.port, "prefix": hex(t.prefix.as_deref().unwrap())}}),
        Err(e) => json!({"error": e.message, "code": e.code}),
    }
}

#[test]
fn relay_answers_read_as_typescript_reads_them() {
    let cases = cases();
    for case in cases["lan"]["relays"].as_array().unwrap() {
        let reply = (!case["reply"].is_null()).then(|| &case["reply"]);
        assert_eq!(outcome(relay_target(reply)), case["result"], "{}", case["name"]);
        let request = &case["request"];
        let id = request["machineId"].as_str();
        assert_eq!(&relay_request(id, request["host"].as_str().unwrap(), request["port"].as_u64().unwrap() as u16), request, "{}", case["name"]);
    }
}

#[test]
fn probe_answers_read_as_typescript_reads_them() {
    for case in cases()["lan"]["probes"].as_array().unwrap() {
        let reply = (!case["reply"].is_null()).then(|| &case["reply"]);
        let mut status = probe_status(reply, 1_796_000_000_123.0);
        if status["checkedAt"] == json!(1_796_000_000_123u64) {
            status["checkedAt"] = json!("now");
        }
        assert_eq!(status, case["status"], "{}", case["name"]);
    }
}

#[test]
fn node_base64_keeps_buffer_from_quirks() {
    let s = "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc";
    assert_eq!(node_base64(&format!("{}={}", &s[..20], &s[20..])).len(), 15, "the first '=' ends it");
    assert_eq!(node_base64(&format!("{s}=x")).len(), 32);
    assert_eq!(node_base64(&format!("{}.é\t\n{}", &s[..8], &s[8..])), node_base64(s), "other characters are skipped");
    assert_eq!(hex(&node_base64("+/-_")), "fbffbf", "both alphabets");
    assert_eq!(node_base64(&format!("{s}A")).len(), 33);
    assert_eq!(node_base64(&format!("{s}AA")).len(), 33);
    assert_eq!(node_base64("A"), Vec::<u8>::new(), "a lone character is dropped");
    assert_eq!(node_base64(&format!("={s}")), Vec::<u8>::new());
}

type Peer = (BufReader<tokio::io::ReadHalf<tokio::io::DuplexStream>>, tokio::io::WriteHalf<tokio::io::DuplexStream>);

fn channel() -> (Client, crate::desktop_channel::Connection, Peer) {
    let (core, peer) = duplex(64 * 1024);
    let (read, write) = split(core);
    let (client, _incoming, connection) = Client::connect(read, write);
    let (read, write) = split(peer);
    (client, connection, (BufReader::new(read), write))
}

async fn next(peer: &mut Peer) -> Frame {
    tokio::time::timeout(Duration::from_secs(2), read_frame(&mut peer.0)).await.unwrap().unwrap().unwrap()
}

async fn answer(peer: &mut Peer, id: Option<String>, payload: Value) {
    let frame = Frame::new(Kind::Reply, id, payload);
    peer.1.write_all(&crate::desktop_channel::encode(&frame).unwrap()).await.unwrap();
}

#[tokio::test]
async fn a_relay_is_asked_over_the_channel_and_its_answer_read() {
    let cases = cases();
    let case = &cases["lan"]["relays"][0];
    let (client, _connection, mut peer) = channel();
    let route = ChannelRoute::new(client);
    let asking = tokio::spawn(async move { route.target(Some("mach_01234567"), "192.168.0.2", 4330).await });
    let request = next(&mut peer).await;
    assert_eq!(request.kind, Kind::Request);
    assert_eq!(request.payload_value().unwrap(), case["request"]);
    let mut reply = case["reply"].clone();
    reply["type"] = json!("podcode:lan");
    answer(&mut peer, request.id, reply).await;
    assert_eq!(outcome(asking.await.unwrap()), case["result"]);
}

#[tokio::test]
async fn no_answer_in_time_is_etimedout_never_a_direct_socket() {
    let (client, _connection, mut peer) = channel();
    let route = ChannelRoute::with_timeout(client, Duration::from_millis(30));
    let asking = tokio::spawn(async move { route.target(None, "192.168.0.2", 4330).await });
    let _ignored = next(&mut peer).await;
    assert_eq!(asking.await.unwrap(), Err(ConnectError::new("ETIMEDOUT", "The PodCode app did not answer in time.")));
}

#[tokio::test]
async fn machines_and_done_go_out_as_events_in_order() {
    let cases = cases();
    let (client, _connection, mut peer) = channel();
    let route = ChannelRoute::new(client);
    let list: Vec<LanMachine> = serde_json::from_value(cases["lan"]["events"][0]["machines"].clone()).unwrap();
    route.machines(list);
    route.machines(vec![]);
    route.done("192.168.0.2", 4330);
    for want in cases["lan"]["events"].as_array().unwrap() {
        let frame = next(&mut peer).await;
        assert_eq!(frame.kind, Kind::Event);
        assert_eq!(&frame.payload_value().unwrap(), want);
    }
}

#[tokio::test]
async fn the_probe_falls_back_to_unknown_without_an_answer() {
    let cases = cases();
    let (client, _connection, mut peer) = channel();
    let route = ChannelRoute::with_timeout(client, Duration::from_millis(30));
    let probing = tokio::spawn(async move { route.probe(true, 5.0).await });
    let request = next(&mut peer).await;
    assert_eq!(request.payload_value().unwrap(), cases["lan"]["probes"][0]["request"]);
    let status = probing.await.unwrap();
    assert_eq!(status["state"], "unknown");
    assert_eq!(status["checkedAt"], 5);
}

#[tokio::test]
async fn a_direct_route_dials_or_uses_the_address() {
    let direct = DirectRoute::default();
    assert_eq!(direct.target(Some("m"), "100.64.0.2", 4330).await.unwrap(), MachineTarget { host: "100.64.0.2".into(), port: 4330, prefix: None });
    let dial: Dial = Arc::new(|_, port| ("127.0.0.1".to_string(), port + 1));
    let tests = DirectRoute { dial: Some(dial) };
    assert_eq!(tests.target(None, "192.168.0.2", 4330).await.unwrap(), MachineTarget { host: "127.0.0.1".into(), port: 4331, prefix: None });
}

#[test]
fn a_relay_secret_never_shows_in_diagnostics() {
    let target = MachineTarget { host: "127.0.0.1".into(), port: 1, prefix: Some(vec![0xab; 32]) };
    let shown = format!("{target:?}");
    assert!(shown.contains("<redacted>") && !shown.contains("171"), "{shown}");
}
