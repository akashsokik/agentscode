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
    Bridge { key: Arc::new(|| Some("k".repeat(64))), door: Arc::new(|| None), upstream: port }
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
    let keyless = BridgeSealer(Bridge { key: Arc::new(|| None), door: Arc::new(|| None), upstream: port });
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
