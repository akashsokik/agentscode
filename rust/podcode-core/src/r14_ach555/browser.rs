//! ACH-555: remoteBrowserTabs and the older-peer browser relay guard.
use crate::core_runtime::browser_bridge::{outbox, BrowserBridge, Received, TabsChange};
use futures_util::StreamExt;
use podcode_core::core_routes::events::{Audience, Hub, ServerEvent};
use podcode_core::machines::{
    core::*,
    relay::attach_browser,
    route::{ConnectError, MachineRoute, MachineTarget, TargetFuture},
};
use podcode_core::remote_store::{MachineStore, PlainSealer};
use serde_json::{json, Map, Value};
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc, Weak,
};
use tokio_tungstenite::{
    tungstenite::{protocol::Role, Message},
    WebSocketStream,
};

fn tab(id: &str, agent: Value) -> Value {
    json!({"id":id,"agentId":agent,"title":"Example"})
}
#[test]
fn main_tabs_and_events_keep_the_list_and_only_real_changes_are_reported() {
    let bridge = BrowserBridge::default();
    let (tx, _rx) = outbox();
    let id = bridge.connect(tx);
    let mut changes = vec![];
    let mut receive = |message| match bridge.receive(&message, id) {
        Received::Seen(Some(TabsChange { opened })) => changes.push(opened),
        Received::Seen(None) => {}
        other => panic!("unexpected {other:?}"),
    };
    receive(
        json!({"type":"browser:tabs","tabs":[tab("b1",json!("ada")),tab("b2",Value::Null),{"id":7}]}),
    );
    assert_eq!(
        bridge
            .tab_list()
            .iter()
            .map(|t| t["id"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["b1", "b2"]
    );
    receive(
        json!({"type":"browser:event","event":{"type":"opened","tab":tab("b3",json!("ada")),"side":true}}),
    );
    receive(
        json!({"type":"browser:event","event":{"type":"state","tab":{"id":"b1","agentId":"ada","title":"Docs"}}}),
    );
    for id in ["b2", "nope"] {
        receive(json!({"type":"browser:event","event":{"type":"closed","id":id}}));
    }
    assert_eq!(
        bridge
            .tab_list()
            .iter()
            .map(|t| t["id"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["b1", "b3"]
    );
    assert_eq!(bridge.tab("b1").unwrap()["title"], "Docs");
    assert_eq!(changes, vec![None, Some("b3".into()), None, None]);
    let (tx, _rx) = outbox();
    bridge.connect(tx);
    bridge.receive(&json!({"type":"browser:tabs","tabs":[]}), id);
    assert_eq!(
        bridge.tab_list().len(),
        2,
        "a replaced transport is not heard"
    );
    let (tx, _rx) = outbox();
    let newest = bridge.connect(tx);
    bridge.detach(newest);
    assert!(bridge.tab_list().is_empty());
}
#[test]
fn remote_broadcast_reaches_only_the_unfiltered_device_and_browser_routes_stay_scoped() {
    let mut hub = Hub::default();
    hub.add("window".into(), true, None);
    hub.add(
        "device".into(),
        true,
        Some(Box::new(|e| Some(e.value().clone()))),
    );
    hub.add("filtered".into(), true, Some(Box::new(|_| None)));
    let frames = hub.broadcast(
        &ServerEvent::parse(json!({"type":"browserTabs","tabs":[]})).unwrap(),
        None,
        Audience::Remote,
    );
    for (id, want) in [("window", 0), ("device", 1), ("filtered", 0)] {
        assert_eq!(frames.iter().filter(|(key, _)| key == id).count(), want);
    }
    assert!(podcode_core::remote_routes::is_remote_route(
        "GET",
        "/api/browser/tabs"
    ));
    assert!(podcode_core::remote_routes::remote_event(
        &json!({"type":"browserTabs","tabs":[]}),
        None
    )
    .is_some());
    assert_eq!(
        podcode_core::remote_routes::remote_socket("/ws/browser/b1"),
        Some(podcode_core::remote_routes::Socket::Browser("b1".into()))
    );
    assert!(podcode_core::remote_routes::remote_socket("/browser-bridge").is_none());
}
struct Never(Arc<AtomicUsize>);
impl MachineRoute for Never {
    fn target<'a>(&'a self, _id: Option<&'a str>, _host: &'a str, _port: u16) -> TargetFuture<'a> {
        self.0.fetch_add(1, Ordering::SeqCst);
        Box::pin(async { panic!("a legacy peer must never be dialed") })
    }
}
impl Caller for Never {
    fn call(
        &self,
        _d: Dest,
        _o: CallOptions,
    ) -> BoxFuture<'static, Result<CallResult, ConnectError>> {
        panic!("no HTTP call")
    }
}
impl Feeds for Never {
    fn open(&self, _m: Weak<Machines>, _id: &str, _f: u64, _t: &str, _p: &MachineTarget, _h: &str) {
        panic!("no feed")
    }
    fn close(&self, _id: &str, _f: u64) {}
}
impl LocalView for Never {
    fn snapshot(&self) -> BoxFuture<'_, Option<Value>> {
        Box::pin(async { None })
    }
    fn terminals(&self) -> BoxFuture<'_, Option<Vec<Value>>> {
        Box::pin(async { None })
    }
    fn busy(&self, _ids: Vec<String>) -> BoxFuture<'_, Option<Map<String, Value>>> {
        Box::pin(async { None })
    }
}
#[tokio::test]
async fn an_older_peer_without_browser_capability_is_never_asked() {
    let dir = tempfile::tempdir().unwrap();
    let id = "mach_01234567";
    std::fs::write(dir.path().join("machines.json"),json!({"version":1,"machines":[{"id":id,"name":"M3 laptop","host":"100.64.0.7","port":4330,"deviceId":"dev_0123456789abcdef","addedAt":1000,"seal":"none","token":"token"}]}).to_string()).unwrap();
    let mut store = MachineStore::new(dir.path(), Box::new(PlainSealer), Box::new(|| 0.0));
    store.load();
    let calls = Arc::new(AtomicUsize::new(0));
    let never = Arc::new(Never(calls.clone()));
    let machines = Machines::new(Deps {
        store,
        hub: Arc::new(|_| {}),
        local: never.clone(),
        local_network: None,
        route: never.clone(),
        caller: never.clone(),
        feeds: never,
        timings: Timings::default(),
        device_name: Arc::new(|| "M3 laptop".into()),
        now: Arc::new(|| 1000.0),
        ids: Box::new(|n| vec![1; n]),
        nonces: Box::new(|n| vec![2; n]),
    });
    {
        let c = machines.get(id).unwrap();
        let mut s = c.lock();
        s.state = "connected";
        s.capabilities = Some(vec!["messages".into()]);
    }
    let (server, client) = tokio::io::duplex(4096);
    let server = WebSocketStream::from_raw_socket(server, Role::Server, None).await;
    let mut client = WebSocketStream::from_raw_socket(client, Role::Client, None).await;
    let task = tokio::spawn(attach_browser(
        machines.clone(),
        format!("{id}--b1"),
        server,
    ));
    let msg = tokio::time::timeout(std::time::Duration::from_secs(2), client.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let Message::Close(Some(close)) = msg else {
        panic!("expected refusal, got {msg:?}")
    };
    assert_eq!(u16::from(close.code), 4409);
    assert!(close.reason.contains("older PodCode"));
    assert_eq!(calls.load(Ordering::SeqCst), 0);
    task.await.unwrap();
    machines.close();
}
