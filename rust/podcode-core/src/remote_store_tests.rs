//! The Rust remote stores replaying the TS oracle (fixtures/remote-store/oracle.json, written by
//! tests/remoteStoreOracle.test.ts from fixtures/remote-store/oracle.ts): the same steps, random
//! bytes and clock must give the same results, the same files byte for byte, and the same modes.

use super::*;
use data_encoding::BASE64;
use std::sync::{Arc, Mutex};

fn oracle() -> Value {
    let file = concat!(env!("CARGO_MANIFEST_DIR"), "/fixtures/remote-store/oracle.json");
    serde_json::from_str(&fs::read_to_string(file).expect("the remote-store oracle (tests/remoteStoreOracle.test.ts writes it)")).unwrap()
}

/// The oracle's random bytes: call k gives (k * 31 + i) & 0xff.
fn counting_entropy() -> Entropy {
    let mut k: usize = 0;
    Box::new(move |n| {
        let bytes = (0..n).map(|i| ((k * 31 + i) & 0xff) as u8).collect();
        k += 1;
        bytes
    })
}

struct Sealing;
impl Sealer for Sealing {
    fn kind(&self) -> SealKind { SealKind::SafeStorage }
    fn seal<'a>(&'a self, text: &'a str) -> SealFuture<'a> { Box::pin(async move { Some(format!("sealed:{}", BASE64.encode(text.as_bytes()))) }) }
    fn open<'a>(&'a self, sealed: &'a str) -> SealFuture<'a> {
        Box::pin(async move { sealed.strip_prefix("sealed:").and_then(|b| BASE64.decode(b.as_bytes()).ok()).and_then(|b| String::from_utf8(b).ok()) })
    }
}

struct Failing;
impl Sealer for Failing {
    fn kind(&self) -> SealKind { SealKind::SafeStorage }
    fn seal<'a>(&'a self, _text: &'a str) -> SealFuture<'a> { Box::pin(async { None }) }
    fn open<'a>(&'a self, _sealed: &'a str) -> SealFuture<'a> { Box::pin(async { None }) }
}

fn sealer(kind: Option<&str>) -> Box<dyn Sealer> {
    match kind { Some("sealing") => Box::new(Sealing), Some("failing") => Box::new(Failing), _ => Box::new(PlainSealer) }
}

fn record_of(v: &Value) -> MachineRecord {
    MachineRecord {
        id: v["id"].as_str().unwrap().into(), name: v["name"].as_str().unwrap().into(), host: v["host"].as_str().unwrap().into(),
        port: v["port"].as_u64().unwrap() as u16, device_id: v["deviceId"].as_str().unwrap().into(), added_at: v["addedAt"].as_f64().unwrap(),
        instance_id: v.get("instanceId").and_then(Value::as_str).map(String::from),
    }
}

fn opt<T>(v: Option<T>, f: impl Fn(T) -> Value) -> Value { v.map(f).unwrap_or(Value::Null) }

enum Store { Machines(Box<MachineStore>), Remote(Box<RemoteAccess>) }

#[tokio::test]
async fn replays_the_typescript_oracle() {
    let o = oracle();
    for s in o["scenarios"].as_array().unwrap() {
        let name = s["name"].as_str().unwrap();
        let dir = std::env::temp_dir().join(format!("podcode-remote-store-{}-{}", std::process::id(), name.len()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let machines = s["store"] == "machines";
        let file = dir.join(if machines { MACHINES_FILE } else { REMOTE_FILE });
        if let Some(text) = s.get("file").and_then(Value::as_str) { fs::write(&file, text).unwrap(); }
        let clock = Arc::new(Mutex::new(1000.0_f64));
        let entropy = Arc::new(Mutex::new(counting_entropy()));
        let open = || {
            let now = { let clock = clock.clone(); Box::new(move || *clock.lock().unwrap()) as Clock };
            if machines {
                let mut m = MachineStore::new(&dir, sealer(s.get("sealer").and_then(Value::as_str)), now);
                m.load();
                Store::Machines(Box::new(m))
            } else {
                let shared = entropy.clone();
                let mut r = RemoteAccess::new(&dir, now, Box::new(move |n| (shared.lock().unwrap())(n)));
                r.load();
                Store::Remote(Box::new(r))
            }
        };
        let mut store = open();
        let (mut code, mut token, mut device) = (String::new(), String::new(), String::new());
        for (i, step) in s["steps"].as_array().unwrap().iter().enumerate() {
            let want = &s["results"][i];
            let args: Vec<Value> = step.get("args").and_then(Value::as_array).cloned().unwrap_or_default().into_iter().map(|a| match a.as_str() {
                Some("$code") => json!(code),
                Some("$token") => json!(token),
                Some("$tokenbad") => json!(format!("{}{}", &token[..token.len() - 1], if token.ends_with('A') { "B" } else { "A" })),
                Some("$device") => json!(device),
                _ => a,
            }).collect();
            let a = |n: usize| args.get(n).and_then(Value::as_str).unwrap_or("").to_string();
            let op = step["op"].as_str().unwrap();
            let result: Value = match (op, &mut store) {
                ("clock", _) => { *clock.lock().unwrap() = step["at"].as_f64().unwrap(); Value::Null }
                ("reload", _) => { store = open(); Value::Null }
                ("list", Store::Machines(m)) => Value::Array(m.list().iter().map(MachineRecord::to_json).collect()),
                ("get", Store::Machines(m)) => opt(m.get(&a(0)), |r| r.to_json()),
                ("findByInstance", Store::Machines(m)) => opt(m.find_by_instance(&a(0)), |r| r.to_json()),
                ("findByAddress", Store::Machines(m)) => opt(m.find_by_address(&a(0), args[1].as_u64().unwrap() as u16), |r| r.to_json()),
                ("sealOf", Store::Machines(m)) => opt(m.seal_of(&a(0)), |k| json!(k.as_str())),
                ("setInstance", Store::Machines(m)) => { m.set_instance(&a(0), &a(1)).unwrap(); Value::Null }
                ("put", Store::Machines(m)) => match m.put(&record_of(&args[0]), &a(1)).await { Ok(()) => Value::Null, Err(e) => json!({ "error": e.to_string() }) },
                ("rename", Store::Machines(m)) => { m.rename(&a(0), &a(1)).unwrap(); Value::Null }
                ("remove", Store::Machines(m)) => json!(m.remove(&a(0)).unwrap()),
                ("token", Store::Machines(m)) => opt(m.token(&a(0)).await, |t| json!(t)),
                ("settings", Store::Remote(r)) => r.settings().to_json(),
                ("configure", Store::Remote(r)) => {
                    let c = &args[0];
                    r.configure(RemoteConfig { enabled: c["enabled"] == true, address: c["address"].as_str().map(String::from), port: c["port"].as_u64().unwrap() as u16 }).unwrap();
                    Value::Null
                }
                ("devices", Store::Remote(r)) => Value::Array(r.devices().iter().map(RemoteDevice::to_json).collect()),
                ("instanceId", Store::Remote(r)) => json!(r.instance_id().unwrap()),
                ("createPairing", Store::Remote(r)) => { let (c, at) = r.create_pairing(); code = c.clone(); json!({ "code": c, "expiresAt": js_num(at) }) }
                ("cancelPairing", Store::Remote(r)) => { r.cancel_pairing(); Value::Null }
                ("pairingInfo", Store::Remote(r)) => opt(r.pairing_info(), |at| json!({ "expiresAt": js_num(at) })),
                ("pairAttempt", Store::Remote(r)) => opt(r.pair_attempt(&a(0)), |n| json!(n)),
                ("redeem", Store::Remote(r)) => {
                    let result = r.redeem(args.first(), args.get(1), args.get(2).and_then(Value::as_str)).unwrap();
                    if let PairResult::Paired { token: t, device: d } = &result { token = t.clone(); device = d.id.clone(); }
                    result.to_json()
                }
                ("verify", Store::Remote(r)) => opt(r.verify(args.first(), args.get(1).and_then(Value::as_str)).unwrap(), |d| d.to_json()),
                ("prove", Store::Remote(r)) => opt(r.prove(args.first(), &a(1), args.get(2)), |p| json!(p)),
                ("revoke", Store::Remote(r)) => json!(r.revoke(&a(0)).unwrap()),
                ("flush", Store::Remote(r)) => { r.flush().unwrap(); Value::Null }
                (other, _) => panic!("unknown op {other}"),
            };
            let at = format!("{name}, step {i} ({op})");
            assert_eq!(serde_json::to_string(&result).unwrap(), serde_json::to_string(&want["result"]).unwrap(), "{at}: result");
            let text = fs::read_to_string(&file).ok();
            assert_eq!(text.as_deref(), want["file"].as_str(), "{at}: the file");
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let mode = fs::metadata(&file).ok().map(|m| format!("{:o}", m.permissions().mode() & 0o777));
                assert_eq!(mode.as_deref(), want["mode"].as_str(), "{at}: the file's mode");
            }
            let mut names: Vec<String> = fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
            names.sort();
            let corrupt: Vec<String> = names.iter().filter_map(|f| f.split_once(".corrupt-").map(|(_, ms)| ms.to_string())).collect();
            let listed: Vec<String> = names.iter().map(|f| match f.split_once(".corrupt-") { Some((head, _)) => format!("{head}.corrupt-<ms>"), None => f.clone() }).collect();
            assert_eq!(json!(listed), want["dir"], "{at}: the data folder");
            assert_eq!(json!(corrupt), want["corrupt"], "{at}: the set-aside file's time");
        }
        fs::remove_dir_all(&dir).unwrap();
    }
}

#[test]
fn pure_functions_match_the_typescript() {
    let o = oracle();
    let t = &o["table"];
    for c in t["validToken"].as_array().unwrap() { assert_eq!(c["token"].as_str().map(valid_token).unwrap_or(false), c["valid"] == true, "{}", c["token"]); }
    for c in t["cleanMachineName"].as_array().unwrap() { assert_eq!(clean_machine_name(Some(&c["name"])), c["clean"].as_str().unwrap(), "{}", c["name"]); }
    for c in t["cleanDeviceName"].as_array().unwrap() { assert_eq!(clean_device_name(Some(&c["name"])), c["clean"].as_str().unwrap(), "{}", c["name"]); }
    for c in t["validPort"].as_array().unwrap() { assert_eq!(valid_port(Some(&c["port"])).is_some(), c["valid"] == true, "{}", c["port"]); }
    for c in t["tokenSecretHash"].as_array().unwrap() { assert_eq!(token_secret_hash(c["token"].as_str().unwrap()), c["hash"].as_str().unwrap()); }
    for c in t["deviceProof"].as_array().unwrap() {
        assert_eq!(device_proof(c["hash"].as_str().unwrap(), c["host"].as_str().unwrap(), c["nonce"].as_str().unwrap()), c["proof"].as_str().unwrap());
    }
    for c in t["checkBindAddress"].as_array().unwrap() {
        let got = match check_bind_address(Some(&c["address"])) {
            Ok(b) => json!({ "ok": true, "address": b.address, "family": b.family, "kind": if b.kind == AddressKind::Tailscale { "tailscale" } else { "lan" } }),
            Err(reason) => json!({ "ok": false, "reason": reason }),
        };
        assert_eq!(serde_json::to_string(&got).unwrap(), serde_json::to_string(&c["check"]).unwrap(), "{}", c["address"]);
    }
    let mut first = Box::new(|n: usize| (0..n).map(|i| i as u8).collect::<Vec<u8>>()) as Entropy;
    assert_eq!(new_machine_id(&mut first), o["newMachineId"].as_str().unwrap());
}

#[tokio::test]
async fn keys_this_build_does_not_know_survive_a_round_trip() {
    let dir = std::env::temp_dir().join(format!("podcode-remote-store-unknown-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    let token = format!("dev_0011223344556677.{}", "A".repeat(43));
    fs::write(dir.join(MACHINES_FILE), json!({ "version": 1, "machines": [{ "id": "mach_00000001", "name": "M", "host": "h", "port": 1, "deviceId": "d", "addedAt": 1, "seal": "none", "token": token, "later": { "x": [1, 2] } }], "newer": true }).to_string()).unwrap();
    let mut m = MachineStore::new(&dir, Box::new(PlainSealer), system_clock());
    m.load();
    m.rename("mach_00000001", "Renamed").unwrap();
    let written: Value = serde_json::from_str(&fs::read_to_string(dir.join(MACHINES_FILE)).unwrap()).unwrap();
    assert_eq!(written["machines"][0]["later"], json!({ "x": [1, 2] }));
    assert_eq!(written["newer"], json!(true));
    assert_eq!(written["machines"][0]["name"], "Renamed");

    fs::write(dir.join(REMOTE_FILE), json!({ "version": 1, "enabled": false, "address": null, "port": 4330, "devices": [{ "id": "dev_0000000000000001", "name": "P", "secretHash": "ab".repeat(32), "createdAt": 1, "lastSeenAt": null, "lastAddress": null, "kept": 1 }], "future": "yes" }).to_string()).unwrap();
    let mut r = RemoteAccess::new(&dir, system_clock(), os_entropy());
    r.load();
    r.flush().unwrap();
    let written: Value = serde_json::from_str(&fs::read_to_string(dir.join(REMOTE_FILE)).unwrap()).unwrap();
    assert_eq!(written["devices"][0]["kept"], json!(1));
    assert_eq!(written["future"], "yes");
    fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn revoke_listeners_hear_each_revoked_device() {
    let dir = std::env::temp_dir().join(format!("podcode-remote-store-revoke-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    let mut r = RemoteAccess::new(&dir, system_clock(), counting_entropy());
    let (code, _) = r.create_pairing();
    let PairResult::Paired { device, .. } = r.redeem(Some(&json!(code)), None, None).unwrap() else { panic!("paired") };
    let heard = Arc::new(Mutex::new(Vec::<String>::new()));
    let sink = heard.clone();
    let listener = r.on_revoke(Box::new(move |id| sink.lock().unwrap().push(id.into())));
    assert!(r.revoke(&device.id).unwrap());
    r.off_revoke(listener);
    assert_eq!(*heard.lock().unwrap(), vec![device.id.clone()]);
    fs::remove_dir_all(&dir).unwrap();
}
