use super::*;

#[test]
fn a_machines_socket_is_one_of_its_ids_as_the_upgrade_handler_reads_it() {
    assert_eq!(remote_socket("/ws/terminal/mach_0123abcd--t1"), Some((Socket::Terminal, "mach_0123abcd--t1".into())));
    assert_eq!(remote_socket("/ws/browser/mach_0123abcd--tab1"), Some((Socket::Browser, "mach_0123abcd--tab1".into())));
    assert_eq!(remote_socket("/ws/terminal/term_1"), None, "this machine's own terminal");
    assert_eq!(remote_socket("/ws/terminal/mach_0123abcd--t%201"), None, "only [\\w-], as app.ts's pattern");
    assert_eq!(remote_socket(&format!("/ws/terminal/mach_0123abcd--{}", "t".repeat(60))), None, "at most 64");
    assert!(remote_socket(&format!("/ws/browser/mach_0123abcd--{}", "t".repeat(60))).is_some(), "tabs to 80");
    assert_eq!(remote_socket("/ws"), None);
}

#[test]
fn the_routers_routes_are_the_listed_ones_outside_machines_and_remote() {
    assert!(router_route("GET", "/api/agents/x/entries"));
    assert!(router_route("HEAD", "/api/agents/x/entries"), "HEAD reaches GET routes");
    assert!(router_route("POST", "/api/agents"));
    assert!(router_route("POST", "/api/terminals"));
    assert!(router_route("GET", "/api/terminals/busy"));
    assert!(router_route("GET", "/api/storage"), "a local-only route: a machine's id there is refused");
    assert!(router_route("GET", "/api/agents/x/entries/"), "one trailing slash");
    assert!(!router_route("GET", "/API/agents/x/entries"), "case-sensitive");
    assert!(!router_route("GET", "/api/agents//entries"), "a parameter is one non-empty segment");
    assert!(!router_route("PUT", "/api/agents"));
    assert!(!router_route("GET", "/api/machines"), "the machine routes are their own");
    assert!(!router_route("GET", "/api/remote/devices"), "remote access is R12d's");
    assert!(!router_route("GET", "/login"));
}

#[test]
fn a_target_names_a_machine_by_its_namespaced_id_encoded_or_not() {
    assert!(names_machine("/api/agents/mach_0123abcd--a1/entries"));
    assert!(names_machine("/api/work?agent=mach_0123abcd--a1"));
    assert!(names_machine("/api/terminals/busy?ids=t1,mach_0123abcd--t2"));
    assert!(names_machine("/api/work?agent=mach_0123abcd%2D%2Da1"), "percent-encoded");
    assert!(!names_machine("/api/agents/a1/entries"));
    assert!(!names_machine("/api/work?agent=mach_0123abc--a1"), "seven hex digits");
    assert!(!names_machine("/api/work?agent=mach_0123abcg--a1"), "not hex");
    assert!(!names_machine("/api/work?agent=mach_0123abcd-a1"), "one dash");
    assert!(!names_machine("/api/work?q=mach_"), "cut short");
}

#[test]
fn the_views_and_the_machine_routes() {
    assert_eq!(view_route(&Method::GET, "/api/state"), Some(View::State));
    assert_eq!(view_route(&Method::HEAD, "/api/state/"), Some(View::State));
    assert_eq!(view_route(&Method::GET, "/api/terminals"), Some(View::Terminals));
    assert_eq!(view_route(&Method::POST, "/api/terminals"), None);
    assert_eq!(view_route(&Method::GET, "/api/terminals/busy"), None);
    assert_eq!(view_route(&Method::GET, "/API/state"), None);
    assert!(machine_route("/api/machines"));
    assert!(machine_route("/api/machines/mach_0123abcd/prs"));
    assert!(!machine_route("/api/machinesx"));
}

#[test]
fn outside_a_contract_run_a_machine_is_dialled_at_its_own_address() {
    // CONTRACT_RUN is never set in unit tests: the environment cannot redirect a dial.
    std::env::set_var("PODCODE_CONTRACT_MACHINES_DIAL", "100.64.0.7=1");
    assert_eq!(contract_dial("100.64.0.7", 4330), MachineTarget { host: "100.64.0.7".into(), port: 4330, prefix: None });
    std::env::remove_var("PODCODE_CONTRACT_MACHINES_DIAL");
}

#[test]
fn the_device_name_is_the_hosts_without_dot_local() {
    let name = device_name();
    assert!(!name.is_empty());
    assert!(!name.to_ascii_lowercase().ends_with(".local"), "{name}");
}

// ---- the bridge to TypeScript, against a fake TypeScript on 127.0.0.1 ---------------------------

use hyper::server::conn::http1;
use hyper::service::service_fn;
use podcode_core::machines::core::{CallOptions, CallResult, Caller, Dest, Feeds};
use podcode_core::machines::route::DirectRoute;
use podcode_core::remote_store::PlainSealer;
use std::collections::VecDeque;
use std::sync::Mutex;

/// What the fake TypeScript was asked: method, path, user key, marker, body.
#[derive(Debug, Clone)]
struct Asked {
    method: String,
    path: String,
    key: Option<String>,
    marked: bool,
    body: Value,
}

/// A fake TypeScript: answers each request with the next scripted (status, body), recording it.
async fn fake_typescript(answers: Vec<(u16, Value)>) -> (u16, Arc<Mutex<Vec<Asked>>>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let asked: Arc<Mutex<Vec<Asked>>> = Arc::default();
    let answers = Arc::new(Mutex::new(VecDeque::from(answers)));
    let log = asked.clone();
    tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            let (log, answers) = (log.clone(), answers.clone());
            tokio::spawn(async move {
                let service = service_fn(move |req: Request<Incoming>| {
                    let (log, answers) = (log.clone(), answers.clone());
                    async move {
                        let (parts, body) = req.into_parts();
                        let bytes = body.collect().await.unwrap().to_bytes();
                        log.lock().unwrap().push(Asked {
                            method: parts.method.to_string(),
                            path: parts.uri.to_string(),
                            key: parts.headers.get("x-podcode-user").map(|v| v.to_str().unwrap().to_string()),
                            marked: parts.headers.contains_key(MARKER),
                            body: serde_json::from_slice(&bytes).unwrap_or(Value::Null),
                        });
                        let (status, body) = answers.lock().unwrap().pop_front().unwrap_or((500, json!({ "error": "unscripted" })));
                        let text = if body.is_null() { String::new() } else { body.to_string() };
                        Ok::<_, std::convert::Infallible>(Response::builder().status(status).header(header::CONTENT_TYPE, "application/json").body(Full::new(Bytes::from(text))).unwrap())
                    }
                });
                let _ = http1::Builder::new().serve_connection(TokioIo::new(socket), service).await;
            });
        }
    });
    (port, asked)
}

fn bridge(port: u16) -> Bridge {
    Bridge { key: Arc::new(|| Some("k".repeat(64))), door: Arc::new(|| None), upstream: port, in_core: false }
}

#[tokio::test]
async fn booted_core_machines_resolve_routes_without_calling_typescript() {
    // Exercise the Bridge constructed by boot(), rather than a hand-built in_core helper.
    let dir = tempfile::tempdir().unwrap();
    let (upstream, asked) = fake_typescript(vec![]).await;
    let core = crate::core_runtime::Runtime::boot(dir.path(), vec![]).unwrap();
    let context = Context::new(dir.path().to_path_buf(), upstream, Some("k".repeat(64)));
    context.set_core(core.clone());
    let family = Arc::new(MachinesFamily::new());
    let front = Arc::new(Front { upstream, hooks: Arc::new(crate::events::NoHooks), families: vec![family.clone()], context });
    family.boot(&front);
    let answer = family.shared.machines.get().unwrap().target(None, "127.0.0.1", 4321).await;
    family.stop();
    core.shutdown();
    assert_eq!(answer.unwrap(), MachineTarget { host: "127.0.0.1".into(), port: 4321, prefix: None });
    assert!(asked.lock().unwrap().iter().all(|r| !r.path.starts_with("/api/internal/machines/")), "core=rust must not forward its bridge operations to TypeScript");
}

#[tokio::test]
async fn tokens_are_sealed_and_opened_by_typescript_and_nothing_without_an_answer() {
    let (port, asked) = fake_typescript(vec![(200, json!({ "data": "sealed" })), (200, json!({ "data": null })), (404, json!({ "error": "no" }))]).await;
    let sealer = BridgeSealer(bridge(port));
    assert_eq!(sealer.kind(), SealKind::SafeStorage, "it may seal: TypeScript says when there is no app");
    assert_eq!(sealer.seal("token").await, Some("sealed".into()));
    assert_eq!(sealer.open("sealed").await, None, "not opened there: none");
    assert_eq!(sealer.open("sealed").await, None, "refused: none");
    let asked = asked.lock().unwrap().clone();
    assert_eq!(asked[0].path, "/api/internal/machines/seal");
    assert_eq!(asked[0].key.as_deref(), Some("k".repeat(64).as_str()), "the run key");
    assert_eq!(asked[0].body, json!({ "data": "token" }));
    assert_eq!(asked[1].path, "/api/internal/machines/open");
    let keyless = BridgeSealer(Bridge { key: Arc::new(|| None), door: Arc::new(|| None), upstream: port, in_core: false });
    assert_eq!(keyless.seal("token").await, None, "no run key yet: nothing is asked");
}

#[tokio::test]
async fn a_relay_comes_from_the_desktop_app_through_typescript_never_a_direct_fallback() {
    let secret = data_encoding::BASE64URL_NOPAD.encode(&[7u8; 32]);
    let (port, asked) = fake_typescript(vec![
        (200, json!({ "direct": true })),
        (200, json!({ "host": "127.0.0.1", "port": 43210, "secret": secret })),
        (200, json!({ "error": "Refused", "code": "ECONNREFUSED" })),
        (200, json!({ "error": "Not a paired machine." })),
        (503, json!({ "error": "down" })),
    ])
    .await;
    let (tx, _rx) = mpsc::unbounded_channel();
    let route = BridgeRoute { bridge: bridge(port), events: tx };
    assert_eq!(route.target(Some("mach_0123abcd"), "100.64.0.7", 4330).await.unwrap(), MachineTarget { host: "100.64.0.7".into(), port: 4330, prefix: None }, "no app: direct");
    assert_eq!(route.target(None, "100.64.0.7", 4330).await.unwrap(), MachineTarget { host: "127.0.0.1".into(), port: 43210, prefix: Some(vec![7; 32]) });
    assert_eq!(route.target(None, "192.168.1.9", 4330).await.unwrap_err(), ConnectError::new("ECONNREFUSED", "Refused"));
    assert_eq!(route.target(None, "192.168.1.9", 4330).await.unwrap_err(), ConnectError::new("ERELAYREFUSED", "Not a paired machine."));
    assert_eq!(route.target(None, "192.168.1.9", 4330).await.unwrap_err(), ConnectError::new("ETIMEDOUT", "The PodCode app did not answer in time."), "TypeScript failing is no answer, never a direct socket");
    assert_eq!(asked.lock().unwrap()[0].body, json!({ "machineId": "mach_0123abcd", "host": "100.64.0.7", "port": 4330 }));
    let closed = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap().local_addr().unwrap().port();
    let (tx, _rx) = mpsc::unbounded_channel();
    let down = BridgeRoute { bridge: bridge(closed), events: tx };
    assert_eq!(down.target(None, "100.64.0.7", 4330).await.unwrap_err().code, "ETIMEDOUT", "TypeScript not up: no answer");
}

#[tokio::test]
async fn machines_and_done_reach_the_app_in_order_tried_until_taken() {
    let (port, asked) = fake_typescript(vec![(503, Value::Null), (204, Value::Null), (204, Value::Null)]).await;
    let (tx, rx) = mpsc::unbounded_channel();
    let route = BridgeRoute { bridge: bridge(port), events: tx };
    tokio::spawn(lan_events(bridge(port), rx));
    route.machines(vec![LanMachine { id: "mach_0123abcd".into(), host: "100.64.0.7".into(), port: 4330, active: true }]);
    route.done("100.64.0.7", 4330);
    for _ in 0..100 {
        if asked.lock().unwrap().len() == 3 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let paths: Vec<String> = asked.lock().unwrap().iter().map(|a| a.path.clone()).collect();
    assert_eq!(paths, ["/api/internal/machines/machines", "/api/internal/machines/machines", "/api/internal/machines/done"], "the first tried again, then the next");
}

#[tokio::test]
async fn a_machines_mail_reaches_the_manager_and_waits_there_when_it_cannot() {
    let (port, asked) = fake_typescript(vec![
        (200, json!({ "status": "delivered" })),
        (200, json!({ "error": "The core is busy.", "retryLater": true })),
        (200, json!({ "error": "No such agent." })),
        (500, json!({ "error": "boom" })),
        (200, json!({ "ok": true })),
    ])
    .await;
    let mail = BridgeMail(bridge(port));
    let machine = json!({ "id": "mach_0123abcd", "name": "Mac mini" });
    let message = json!({ "id": "q1" });
    assert_eq!(mail.receive(machine.clone(), message.clone()).await.unwrap(), "delivered");
    assert!(matches!(mail.receive(machine.clone(), message.clone()).await, Err(MailFailure::Later(e)) if e == "The core is busy."));
    assert!(matches!(mail.receive(machine.clone(), message.clone()).await, Err(MailFailure::Failed(e)) if e == "No such agent."));
    assert!(matches!(mail.receive(machine.clone(), message.clone()).await, Err(MailFailure::Later(_))), "TypeScript failing: it waits there, never cancelled");
    assert!(mail.status(machine.clone(), message.clone()).await.is_ok());
    let asked = asked.lock().unwrap().clone();
    assert_eq!(asked[0].body, json!({ "kind": "receive", "machine": machine, "message": message }));
    assert_eq!(asked[4].body["kind"], "status");
}

#[tokio::test]
async fn this_machines_own_view_is_asked_marked_so_the_family_declines_it() {
    let (port, asked) = fake_typescript(vec![(200, json!({ "agents": [] })), (200, json!([{ "id": "t1" }])), (200, json!({ "t1": "vim" })), (500, Value::Null)]).await;
    let local = Loopback(bridge(port));
    assert_eq!(local.snapshot().await, Some(json!({ "agents": [] })));
    assert_eq!(local.terminals().await, Some(vec![json!({ "id": "t1" })]));
    assert_eq!(local.busy(vec!["t1".into(), "t 2".into()]).await.unwrap()["t1"], "vim");
    assert_eq!(local.snapshot().await, None, "unreadable: none, so no partial snapshot goes out");
    assert_eq!(local.busy(vec![]).await, Some(Map::new()), "nothing to ask");
    let asked = asked.lock().unwrap().clone();
    assert!(asked.iter().all(|a| a.marked && a.method == "GET" && a.key.is_some()));
    assert_eq!(asked[2].path, "/api/terminals/busy?ids=t1%2Ct%202");
}

struct Never;

impl Caller for Never {
    fn call(&self, _dest: Dest, _o: CallOptions) -> BoxFuture<'static, Result<CallResult, ConnectError>> {
        Box::pin(async { Err(ConnectError::new("ECONNREFUSED", "no")) })
    }
}

struct NoFeeds;

impl Feeds for NoFeeds {
    fn open(&self, _m: Weak<Machines>, _id: &str, _feed: u64, _token: &str, _target: &MachineTarget, _host: &str) {}
    fn close(&self, _id: &str, _feed: u64) {}
}

#[tokio::test]
async fn the_mirror_goes_to_typescript_and_again_until_it_takes_it() {
    let (port, asked) = fake_typescript(vec![(503, Value::Null), (204, Value::Null)]).await;
    let dir = tempfile::tempdir().unwrap();
    let mut store = MachineStore::new(dir.path(), Box::new(PlainSealer), system_clock());
    store.load();
    let machines = Machines::new(Deps {
        store,
        hub: Arc::new(|_| {}),
        local: Arc::new(Loopback(bridge(port))),
        local_network: None,
        route: Arc::new(DirectRoute::default()),
        caller: Arc::new(Never),
        feeds: Arc::new(NoFeeds),
        timings: Timings::default(),
        device_name: Arc::new(|| "Laptop".into()),
        now: Arc::new(|| 0.0),
        ids: os_entropy(),
        nonces: os_entropy(),
    });
    let changed = Arc::new(Notify::new());
    tokio::spawn(push_mirror(Arc::downgrade(&machines), bridge(port), changed.clone()));
    changed.notify_one();
    for _ in 0..150 {
        if asked.lock().unwrap().len() == 2 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let asked = asked.lock().unwrap().clone();
    assert_eq!(asked.len(), 2, "refused once (TypeScript not ready), then taken");
    assert_eq!(asked[1].body, json!({ "mirror": { "paired": { "agents": [], "projects": [] }, "messageable": [], "usage": [] } }));
}

// ---- ACH-453: the machines bridge answered in the core ----------------------------------------------

mod in_core_bridge {
    use super::*;
    use podcode_core::desktop_channel::{encode, read_frame, Client, Connection, Frame, Kind};
    use tokio::io::{duplex, split, AsyncWriteExt, BufReader};

    /// A client whose desktop app answers each request with `answer(payload)` (None: no reply), and
    /// records every frame it got.
    fn app(answer: impl Fn(&Value) -> Option<Value> + Send + 'static) -> (Client, Connection, Arc<std::sync::Mutex<Vec<Value>>>) {
        let (core, peer) = duplex(1 << 16);
        let (read, write) = split(core);
        let (client, _inbox, connection) = Client::connect(read, write);
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let log = seen.clone();
        tokio::spawn(async move {
            let _inbox = _inbox;
            let (read, mut write) = split(peer);
            let mut read = BufReader::new(read);
            while let Ok(Some(frame)) = read_frame(&mut read).await {
                let payload = frame.payload_value().unwrap();
                log.lock().unwrap().push(payload.clone());
                if frame.kind == Kind::Request {
                    if let Some(reply) = answer(&payload) {
                        let _ = write.write_all(&encode(&Frame::new(Kind::Reply, frame.id.clone(), reply)).unwrap()).await;
                    }
                }
            }
        });
        (client, connection, seen)
    }

    #[tokio::test]
    async fn without_the_app_it_answers_as_typescript_did_without_one() {
        let ask = |op: &'static str, body: Value| async move { in_core(None, op, &body).await };
        assert_eq!(ask("seal", json!({ "data": "t" })).await, Some((StatusCode::OK, json!({ "data": null }))), "plainSealer");
        assert_eq!(ask("open", json!({ "data": "t" })).await, Some((StatusCode::OK, json!({ "data": null }))));
        assert_eq!(ask("seal", json!({})).await, Some((StatusCode::BAD_REQUEST, json!({ "error": "Give the text." }))));
        assert_eq!(ask("relay", json!({ "machineId": "m", "host": "10.0.0.2", "port": 4000 })).await, Some((StatusCode::OK, json!({ "direct": true }))));
        assert_eq!(ask("relay", json!({ "machineId": 1, "host": "h", "port": 1 })).await.unwrap().0, StatusCode::BAD_REQUEST);
        assert_eq!(ask("relay", json!({ "machineId": null, "host": "h", "port": "1" })).await.unwrap().0, StatusCode::BAD_REQUEST);
        assert_eq!(ask("probe", json!({ "fresh": true })).await, Some((StatusCode::OK, json!({ "direct": true }))));
        assert_eq!(ask("machines", json!({ "machines": [] })).await, Some((StatusCode::NO_CONTENT, Value::Null)));
        assert_eq!(ask("done", json!({ "host": "h", "port": 1 })).await, Some((StatusCode::NO_CONTENT, Value::Null)));
        assert_eq!(ask("mirror", json!({ "mirror": { "paired": {}, "messageable": [], "usage": [] } })).await, Some((StatusCode::NO_CONTENT, Value::Null)), "no reader under core=rust");
        assert_eq!(ask("mail", json!({})).await, None, "the core's own mail never comes here");
        assert_eq!(ask("other", json!({})).await, None);
    }

    #[tokio::test]
    async fn sealing_goes_to_the_app_over_the_core_channel() {
        let (client, _c, seen) = app(|p| Some(match p["data"].as_str() { Some("empty") => json!({ "type": SECRET_MESSAGE_TYPE, "ok": true, "data": "" }), Some("no") => json!({ "type": SECRET_MESSAGE_TYPE, "ok": false }), _ => json!({ "type": SECRET_MESSAGE_TYPE, "ok": true, "data": format!("{}!", p["op"].as_str().unwrap()) }) }));
        assert_eq!(in_core(Some(client.clone()), "seal", &json!({ "data": "t" })).await, Some((StatusCode::OK, json!({ "data": "seal!" }))));
        assert_eq!(in_core(Some(client.clone()), "open", &json!({ "data": "t" })).await, Some((StatusCode::OK, json!({ "data": "open!" }))));
        assert_eq!(in_core(Some(client.clone()), "seal", &json!({ "data": "empty" })).await, Some((StatusCode::OK, json!({ "data": null }))));
        assert_eq!(in_core(Some(client), "open", &json!({ "data": "no" })).await, Some((StatusCode::OK, json!({ "data": null }))));
        assert_eq!(seen.lock().unwrap()[0], json!({ "type": SECRET_MESSAGE_TYPE, "op": "seal", "data": "t" }));
    }

    const SECRET_MESSAGE_TYPE: &str = podcode_core::desktop_channel::SECRET_MESSAGE;
    const LAN: &str = podcode_core::desktop_channel::LAN_MESSAGE;

    #[tokio::test]
    async fn relays_and_the_local_network_check_go_to_the_app() {
        let secret = data_encoding::BASE64URL_NOPAD.encode(&[7u8; 32]);
        let given = secret.clone();
        let (client, _c, seen) = app(move |p| match (p["op"].as_str(), p["host"].as_str()) {
            (Some("relay"), Some("ok")) => Some(json!({ "type": LAN, "ok": true, "port": 5000, "secret": given })),
            (Some("relay"), Some("short")) => Some(json!({ "type": LAN, "ok": true, "port": 5000, "secret": "AAAA" })),
            (Some("relay"), Some("refused")) => Some(json!({ "type": LAN, "ok": false, "error": "nope" })),
            (Some("relay"), Some("coded")) => Some(json!({ "type": LAN, "ok": false, "error": "denied", "code": "EPERM" })),
            (Some("probe"), _) if p["fresh"] == true => Some(json!({ "type": LAN, "ok": true, "status": { "state": "granted" } })),
            (Some("probe"), _) => Some(json!({ "type": LAN, "ok": false })),
            _ => None,
        });
        let relay = |host: &'static str| { let client = client.clone(); async move { in_core(Some(client), "relay", &json!({ "machineId": "m", "host": host, "port": 4000 })).await.unwrap() } };
        assert_eq!(relay("ok").await, (StatusCode::OK, json!({ "host": "127.0.0.1", "port": 5000, "secret": secret })));
        assert_eq!(relay("short").await, (StatusCode::OK, json!({ "error": "No relay port.", "code": "ERELAYREFUSED" })));
        assert_eq!(relay("refused").await, (StatusCode::OK, json!({ "error": "nope", "code": "ERELAYREFUSED" })));
        assert_eq!(relay("coded").await, (StatusCode::OK, json!({ "error": "denied", "code": "EPERM" })));
        assert_eq!(seen.lock().unwrap()[0], json!({ "type": LAN, "op": "relay", "machineId": "m", "host": "ok", "port": 4000 }));
        assert_eq!(in_core(Some(client.clone()), "probe", &json!({ "fresh": true })).await, Some((StatusCode::OK, json!({ "status": { "state": "granted" } }))));
        let (_, unknown) = in_core(Some(client.clone()), "probe", &json!({})).await.unwrap();
        assert_eq!(unknown["status"]["state"], "unknown");
        assert_eq!(unknown["status"]["reason"], "ambiguous");
        assert!(unknown["status"]["checkedAt"].as_u64().unwrap() > 1_700_000_000_000);
        assert_eq!(seen.lock().unwrap().last().unwrap()["fresh"], false);
    }

    #[tokio::test]
    async fn an_app_that_does_not_answer_a_relay_is_a_timeout() {
        // A closed channel fails the request at once, as its deadline would: TypeScript's no reply.
        let (core, peer) = duplex(1 << 10);
        drop(peer);
        let (read, write) = split(core);
        let (client, _inbox, _connection) = Client::connect(read, write);
        assert_eq!(in_core(Some(client), "relay", &json!({ "machineId": null, "host": "h", "port": 1 })).await, Some((StatusCode::OK, json!({ "error": "The PodCode app did not answer in time.", "code": "ETIMEDOUT" }))));
    }

    #[tokio::test]
    async fn the_apps_notices_go_as_events() {
        let (client, _c, seen) = app(|_| None);
        let notice = tokio::time::timeout(Duration::from_secs(2), in_core(Some(client.clone()), "machines", &json!({ "machines": [{ "id": "m" }] }))).await.expect("notices never wait for a desktop reply");
        assert_eq!(notice, Some((StatusCode::NO_CONTENT, Value::Null)));
        assert_eq!(in_core(Some(client.clone()), "machines", &json!({ "machines": "x" })).await, Some((StatusCode::NO_CONTENT, Value::Null)));
        assert_eq!(in_core(Some(client.clone()), "done", &json!({ "host": "h", "port": 9 })).await, Some((StatusCode::NO_CONTENT, Value::Null)));
        assert_eq!(in_core(Some(client), "done", &json!({ "host": "h" })).await, Some((StatusCode::NO_CONTENT, Value::Null)));
        for _ in 0..50 {
            if seen.lock().unwrap().len() >= 2 { break }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(*seen.lock().unwrap(), vec![json!({ "type": LAN, "op": "machines", "machines": [{ "id": "m" }] }), json!({ "type": LAN, "op": "done", "host": "h", "port": 9 })]);
    }

    #[tokio::test]
    async fn mirror_validation_matches_the_live_typescript_oracle_cases() {
        let cases: Value = serde_json::from_str(include_str!("../../../../tests/fixtures/machines-bridge-mirror.json")).unwrap();
        for case in cases.as_array().unwrap() {
            let (status, body) = in_core(None, "mirror", &case["input"]).await.unwrap();
            assert_eq!(json!({"status":status.as_u16(), "body":body}), case["answer"], "input: {}", case["input"]);
        }
    }

    #[tokio::test]
    async fn a_closed_desktop_channel_drops_notices_without_changing_the_response() {
        let (core, peer) = duplex(1 << 10);
        drop(peer);
        let (read, write) = split(core);
        let (client, _inbox, _connection) = Client::connect(read, write);
        for (op, body) in [("machines", json!({"machines":[]})), ("done", json!({"host":"h", "port":9}))] {
            let answer = tokio::time::timeout(Duration::from_secs(2), in_core(Some(client.clone()), op, &body)).await.unwrap();
            assert_eq!(answer, Some((StatusCode::NO_CONTENT, Value::Null)));
        }
    }

    #[tokio::test]
    async fn a_stalled_notice_uses_the_typescript_desktop_relays_event_deadline() {
        // One byte of capacity, and a peer that never reads: the event cannot finish flushing.
        let (core, _peer) = duplex(1);
        let (read, write) = split(core);
        let (client, _inbox, _connection) = Client::connect(read, write);
        let answer = tokio::time::timeout(Duration::from_secs(5), in_core(Some(client), "machines", &json!({"machines":[]})))
            .await.expect("events use the relay's 3 s write deadline, not the 8 s request deadline");
        assert_eq!(answer, Some((StatusCode::NO_CONTENT, Value::Null)));
    }
}

/// ACH-499 (Kai's Low): the core hub copies an event for this family only when it may patch it
/// (`patches_event`). The first snapshot and each terminals frame carry the paired machines' part,
/// so both must say yes, or a paired machine's terminals never reach this Mac's windows; any other
/// event passes through uncopied.
#[test]
fn the_family_patches_snapshot_and_terminals_frames_and_nothing_else() {
    let family = MachinesFamily::new();
    let hooks: &dyn crate::events::EventHooks = family.shared.as_ref();
    assert!(hooks.patches_event("terminals"), "a paired machine's terminals are merged into each terminals frame");
    assert!(hooks.patches_event("snapshot"), "and its objects into the snapshot");
    for other in ["agent", "entry", "superPatch", "message", "conversation", "refs", "machines"] {
        assert!(!hooks.patches_event(other), "{other} passes through");
    }
}
