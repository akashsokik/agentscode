//! ACH-555: remoteControl.test.ts's recording-listener vectors.
//! The native admin dispatcher is sans-IO: no actual interface or listener is opened.
use podcode_core::{
    remote_control::{self, AdminAnswer, Env, ListenFailure, Listener, RemoteControl},
    remote_edge::Binding,
    remote_store::{PairResult, RemoteAccess},
};
use serde_json::{json, Value};

#[derive(Default)]
struct Recorded {
    made: Vec<Binding>,
    closed: Vec<Binding>,
    fail: Option<ListenFailure>,
}
impl Listener for Recorded {
    fn listen(&mut self, binding: &Binding) -> Result<(), ListenFailure> {
        self.made.push(binding.clone());
        match self.fail.take() {
            Some(e) => Err(e),
            None => Ok(()),
        }
    }
    fn close(&mut self, binding: &Binding) {
        self.closed.push(binding.clone());
    }
}
struct Fixture {
    _dir: tempfile::TempDir,
    access: RemoteAccess,
    control: RemoteControl,
    listener: Recorded,
    nics: Vec<(String, Vec<(String, bool)>)>,
}
impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let mut counter = 0u8;
        let mut access = RemoteAccess::new(
            dir.path(),
            Box::new(|| 1_796_800_000_000.0),
            Box::new(move |n| {
                counter = counter.wrapping_add(1);
                vec![counter; n]
            }),
        );
        access.load();
        Self {
            _dir: dir,
            access,
            control: RemoteControl::new(),
            listener: Recorded::default(),
            nics: vec![
                ("lo0".into(), vec![("127.0.0.1".into(), true)]),
                ("en0".into(), vec![("192.168.1.20".into(), false)]),
                ("utun4".into(), vec![("100.101.102.103".into(), false)]),
            ],
        }
    }
    fn call(&mut self, method: &str, path: &str, body: Option<Value>) -> AdminAnswer {
        let route = remote_control::admin_route(method, path).unwrap();
        remote_control::answer(
            &mut self.control,
            &route,
            body.as_ref(),
            &mut Env {
                access: &mut self.access,
                interfaces: &self.nics,
                listener: &mut self.listener,
            },
        )
        .unwrap()
    }
    fn patch(&mut self, body: Value) -> Value {
        self.call("PATCH", "/api/remote", Some(body)).body.unwrap()
    }
}

#[test]
fn access_is_off_by_default_and_empty_changes_start_nothing() {
    let mut h = Fixture::new();
    let status = h.call("GET", "/api/remote", None).body.unwrap();
    let keys = ["enabled", "state", "url", "error", "pairing", "devices"];
    assert_eq!(
        Value::Object(
            keys.into_iter()
                .map(|k| (k.into(), status[k].clone()))
                .collect()
        ),
        json!({"enabled":false,"state":"off","url":null,"error":null,"pairing":null,"devices":[]})
    );
    assert_eq!(status["port"], 4330);
    assert_eq!(
        status["addresses"]
            .as_array()
            .unwrap()
            .iter()
            .map(|a| json!([a["address"], a["kind"], a["encrypted"]]))
            .collect::<Vec<_>>(),
        vec![
            json!(["100.101.102.103", "tailscale", true]),
            json!(["192.168.1.20", "lan", false])
        ]
    );
    assert_eq!(h.call("PATCH", "/api/remote", Some(json!({}))).status, 200);
    h.control
        .start(&mut Env {
            access: &mut h.access,
            interfaces: &h.nics,
            listener: &mut h.listener,
        })
        .unwrap();
    assert!(h.listener.made.is_empty());
    assert_eq!(h.call("POST", "/api/remote/pairing", None).status, 409);
}
#[test]
fn enabling_reuses_the_listener_port_change_rebinds_and_disabling_closes() {
    let mut h = Fixture::new();
    let on = h.patch(json!({"enabled":true}));
    assert_eq!(on["state"], "listening");
    assert_eq!(on["address"], "100.101.102.103");
    assert_eq!(on["url"], "http://100.101.102.103:4330");
    assert_eq!(
        h.listener
            .made
            .iter()
            .map(|b| json!({"address":b.address,"port":b.port}))
            .collect::<Vec<_>>(),
        vec![json!({"address":"100.101.102.103","port":4330})]
    );
    h.patch(json!({"enabled":true}));
    assert_eq!(h.listener.made.len(), 1);
    let moved = h.patch(json!({"port":4331}));
    assert_eq!(moved["url"], "http://100.101.102.103:4331");
    assert!(h
        .listener
        .closed
        .iter()
        .any(|b| b.address == h.listener.made[0].address && b.port == h.listener.made[0].port));
    let off = h.patch(json!({"enabled":false}));
    assert_eq!(off["state"], "off");
    assert!(h
        .listener
        .closed
        .iter()
        .any(|b| b.address == h.listener.made[1].address && b.port == h.listener.made[1].port));
    let s = h.access.settings();
    assert_eq!(
        json!({"enabled":s.enabled,"address":s.address,"port":s.port}),
        json!({"enabled":false,"address":"100.101.102.103","port":4331})
    );
}
#[test]
fn refused_addresses_and_failed_binds_preserve_settings_and_can_retry() {
    let mut h = Fixture::new();
    for address in [
        "0.0.0.0",
        "::",
        "127.0.0.1",
        "8.8.8.8",
        "::ffff:10.0.0.1",
        "fe80::1%en0",
        "mac-mini.local",
    ] {
        let refused = h.call(
            "PATCH",
            "/api/remote",
            Some(json!({"enabled":true,"address":address})),
        );
        assert_eq!(refused.status, 400, "{address}");
        assert_eq!(
            refused.body.unwrap()["code"],
            "address-refused",
            "{address}"
        );
    }
    assert!(h.listener.made.is_empty());
    assert!(!h.access.settings().enabled);
    for body in [
        json!({"port":80}),
        json!({"port":70000}),
        json!({"port":"4330"}),
        json!({"enabled":"yes"}),
    ] {
        assert_eq!(h.call("PATCH", "/api/remote", Some(body)).status, 400);
    }
    let away = h.patch(json!({"enabled":true,"address":"100.64.9.9"}));
    assert_eq!(away["state"], "error");
    assert_eq!(away["error"]["code"], "address-not-on-machine");
    h.listener.fail = Some(ListenFailure::InUse);
    let busy = h.patch(json!({"address":"192.168.1.20"}));
    assert_eq!(busy["error"]["code"], "port-in-use");
    assert!(busy["error"]["message"].as_str().unwrap().contains("4330"));
    assert!(busy["url"].is_null());
    let retried = h.patch(json!({}));
    assert_eq!(retried["state"], "listening");
    assert_eq!(retried["url"], "http://192.168.1.20:4330");
    h.nics = vec![
        ("lo0".into(), vec![("127.0.0.1".into(), true)]),
        ("en5".into(), vec![("203.0.113.9".into(), false)]),
    ];
    let none = h.patch(json!({"address":null}));
    assert_eq!(none["error"]["code"], "no-private-address");
    assert_eq!(none["addresses"], json!([]));
}
#[test]
fn devices_are_listed_without_secrets_and_revocation_invalidates_tokens() {
    let mut h = Fixture::new();
    let (code, _) = h.access.create_pairing();
    let pair = h
        .access
        .redeem(
            Some(&json!(code)),
            Some(&json!("M3 laptop")),
            Some("100.64.0.9"),
        )
        .unwrap();
    let PairResult::Paired { token, device } = pair else {
        panic!("pairing refused")
    };
    let listed = h.call("GET", "/api/remote/devices", None).body.unwrap();
    assert_eq!(
        listed
            .as_array()
            .unwrap()
            .iter()
            .map(|d| json!([d["id"], d["name"]]))
            .collect::<Vec<_>>(),
        vec![json!([device.id, "M3 laptop"])]
    );
    assert!(
        !listed
            .to_string()
            .contains(token.split('.').nth(1).unwrap())
            && !listed.to_string().contains("secretHash")
    );
    assert_eq!(
        h.call(
            "DELETE",
            &format!("/api/remote/devices/{}", device.id),
            None
        )
        .status,
        204
    );
    assert!(h
        .access
        .verify(Some(&json!(token)), None)
        .unwrap()
        .is_none());
    assert_eq!(
        h.call(
            "DELETE",
            &format!("/api/remote/devices/{}", device.id),
            None
        )
        .status,
        404
    );
    assert_eq!(
        h.call("GET", "/api/remote", None).body.unwrap()["devices"],
        json!([])
    );
}

#[test]
fn successive_settings_changes_preserve_both_fields_and_bind_once() {
    let mut h = Fixture::new();
    // Native update requires &mut self/access/listener and runs synchronously
    // under the family's mutex, replacing TS's promise queue.
    let first = h.patch(json!({"port":4331}));
    let second = h.patch(json!({"enabled":true}));
    assert_eq!(first["state"], "off");
    assert_eq!(second["url"], "http://100.101.102.103:4331");
    let settings = h.access.settings();
    assert_eq!(json!({"enabled":settings.enabled,"address":settings.address,"port":settings.port}),json!({"enabled":true,"address":"100.101.102.103","port":4331}));
    assert_eq!(h.listener.made.len(), 1);
}
