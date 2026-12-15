//! ACH-542: direct ports of remoteAccess.test.ts's pairing/token/proof assertions.
use data_encoding::BASE64URL_NOPAD;
use podcode_core::remote_store::*;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs,
    path::Path,
    process::Command,
    sync::{Arc, Mutex},
};

struct Fixture {
    dir: tempfile::TempDir,
    access: RemoteAccess,
    now: Arc<Mutex<f64>>,
}
fn open(dir: &Path, now: Arc<Mutex<f64>>) -> RemoteAccess {
    let mut access = RemoteAccess::new(dir, Box::new(move || *now.lock().unwrap()), os_entropy());
    access.load();
    access
}
fn setup() -> Fixture {
    let dir = tempfile::tempdir().unwrap();
    let now = Arc::new(Mutex::new(1_800_000_000_000.0));
    let access = open(dir.path(), now.clone());
    Fixture { dir, access, now }
}
fn pair(access: &mut RemoteAccess, name: &str, peer: &str) -> (String, RemoteDevice) {
    let (code, _) = access.create_pairing();
    let result = access
        .redeem(Some(&json!(code)), Some(&json!(name)), Some(peer))
        .unwrap();
    assert_eq!(result.to_json()["ok"], true);
    match result {
        PairResult::Paired { token, device } => (token, device),
        _ => unreachable!(),
    }
}

#[test]
fn pairing_codes_are_256_bits_url_safe_and_distinct() {
    let mut f = setup();
    let mut codes = HashSet::new();
    let shape = regex::Regex::new(r"^[A-Za-z0-9_-]{43}$").unwrap();
    for _ in 0..50 {
        let (code, _) = f.access.create_pairing();
        assert!(shape.is_match(&code));
        assert_eq!(BASE64URL_NOPAD.decode(code.as_bytes()).unwrap().len(), 32);
        codes.insert(code);
    }
    assert_eq!(codes.len(), 50);
}

#[test]
fn a_pairing_code_works_once() {
    let mut f = setup();
    let (code, _) = f.access.create_pairing();
    let first = f
        .access
        .redeem(
            Some(&json!(code)),
            Some(&json!("Laptop")),
            Some("100.64.0.9"),
        )
        .unwrap();
    assert_eq!(first.to_json()["ok"], true);
    assert_eq!(
        f.access
            .redeem(
                Some(&json!(code)),
                Some(&json!("Laptop again")),
                Some("100.64.0.9")
            )
            .unwrap()
            .to_json(),
        json!({"ok": false, "reason": "invalid"})
    );
    assert_eq!(f.access.devices().len(), 1);
    assert_eq!(f.access.pairing_info(), None);
}

#[test]
fn expiration_consumes_the_code_at_ten_minutes() {
    let mut f = setup();
    assert_eq!(PAIRING_TTL_MS, 10.0 * 60.0 * 1000.0);
    let (code, expires) = f.access.create_pairing();
    assert_eq!(expires, *f.now.lock().unwrap() + PAIRING_TTL_MS);
    assert_eq!(f.access.pairing_info(), Some(expires));
    *f.now.lock().unwrap() += PAIRING_TTL_MS - 1.0;
    assert_eq!(f.access.pairing_info(), Some(expires));
    *f.now.lock().unwrap() += 1.0;
    assert_eq!(
        f.access
            .redeem(Some(&json!(code)), Some(&json!("Late laptop")), None)
            .unwrap()
            .to_json(),
        json!({"ok": false, "reason": "expired"})
    );
    assert_eq!(
        f.access
            .redeem(Some(&json!(code)), Some(&json!("Late laptop")), None)
            .unwrap()
            .to_json(),
        json!({"ok": false, "reason": "invalid"})
    );
    assert_eq!(f.access.pairing_info(), None);
    assert_eq!(f.access.devices().len(), 0);
}

#[test]
fn replacement_cancellation_and_invalid_input() {
    let mut f = setup();
    let (old, _) = f.access.create_pairing();
    let (fresh, _) = f.access.create_pairing();
    assert_eq!(
        f.access
            .redeem(Some(&json!(old)), Some(&json!("x")), None)
            .unwrap()
            .to_json(),
        json!({"ok": false, "reason": "invalid"})
    );
    f.access.cancel_pairing();
    assert_eq!(
        f.access
            .redeem(Some(&json!(fresh)), Some(&json!("x")), None)
            .unwrap()
            .to_json(),
        json!({"ok": false, "reason": "invalid"})
    );
    let (right, _) = f.access.create_pairing();
    for wrong in [
        json!(""),
        json!("x".repeat(43)),
        json!(&right[1..]),
        json!(format!("{right}A")),
        Value::Null,
        json!(42),
        json!({"code":right}),
    ] {
        assert_eq!(
            f.access
                .redeem(Some(&wrong), Some(&json!("x")), None)
                .unwrap()
                .to_json()["ok"],
            false
        );
    }
    assert_eq!(
        f.access
            .redeem(Some(&json!(right)), Some(&json!("x")), None)
            .unwrap()
            .to_json()["ok"],
        true
    );
}

#[test]
fn rate_limits_per_peer_total_and_sliding_window() {
    let mut f = setup();
    for _ in 0..PAIR_LIMIT_PER_PEER {
        assert_eq!(f.access.pair_attempt("100.64.0.9"), None);
    }
    assert!(f
        .access
        .pair_attempt("100.64.0.9")
        .is_some_and(|wait| (1..=60).contains(&wait)));
    assert_eq!(f.access.pair_attempt("100.64.0.10"), None);
    for (peer, _) in (11..).zip(PAIR_LIMIT_PER_PEER + 1..PAIR_LIMIT_TOTAL) {
        assert_eq!(f.access.pair_attempt(&format!("100.64.0.{peer}")), None);
    }
    assert_ne!(f.access.pair_attempt("100.64.0.200"), None);
    *f.now.lock().unwrap() += PAIR_WINDOW_MS;
    assert_eq!(f.access.pair_attempt("100.64.0.9"), None);
}

#[test]
fn token_shape_hash_only_storage_and_private_file() {
    let mut f = setup();
    let (token, device) = pair(&mut f.access, "M3 laptop", "100.64.0.9");
    let (id, secret) = token.split_once('.').unwrap();
    assert_eq!(id, device.id);
    assert!(regex::Regex::new(r"^dev_[0-9a-f]{16}$")
        .unwrap()
        .is_match(id));
    assert_eq!(BASE64URL_NOPAD.decode(secret.as_bytes()).unwrap().len(), 32);
    let raw = fs::read_to_string(&f.access.file).unwrap();
    assert!(!raw.contains(secret) && !raw.contains(&token));
    let saved: Value = serde_json::from_str(&raw).unwrap();
    assert_eq!(
        saved["devices"][0]["secretHash"],
        format!("{:x}", Sha256::digest(secret.as_bytes()))
    );
    // POSIX mode bits have no Windows equivalent; all other assertions run on every platform.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(&f.access.file).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
    let view = f.access.devices()[0].to_json();
    let mut keys: Vec<_> = view
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    keys.sort();
    assert_eq!(
        keys,
        ["createdAt", "id", "lastAddress", "lastSeenAt", "name"]
    );
}

#[test]
fn exact_tokens_and_last_seen_updates() {
    let mut f = setup();
    let (token, device) = pair(&mut f.access, "M3 laptop", "100.64.0.9");
    let (other_token, other_device) = pair(&mut f.access, "Phone", "100.64.0.10");
    *f.now.lock().unwrap() += 5000.0;
    assert_eq!(
        f.access
            .verify(Some(&json!(token)), Some("100.64.0.11"))
            .unwrap()
            .unwrap()
            .id,
        device.id
    );
    let seen = f
        .access
        .devices()
        .into_iter()
        .find(|d| d.id == device.id)
        .unwrap();
    assert_eq!(seen.last_seen_at, Some(*f.now.lock().unwrap()));
    assert_eq!(seen.last_address.as_deref(), Some("100.64.0.11"));
    let (id, secret) = token.split_once('.').unwrap();
    let flipped = format!(
        "{}{}",
        &secret[..secret.len() - 1],
        if secret.ends_with('A') { 'B' } else { 'A' }
    );
    let bad = [
        Value::Null,
        json!(""),
        json!(token.to_uppercase()),
        json!(format!("{id}.{flipped}")),
        json!(format!("{}.{secret}", other_device.id)),
        json!(format!("dev_0000000000000000.{secret}")),
        json!(format!("{id}.{secret}x")),
        json!(format!("{id}{secret}")),
        json!(format!("{id}.")),
        json!(format!(".{secret}")),
        json!(format!("Bearer {token}")),
        json!(format!(" {token}")),
        json!(format!("{token} ")),
    ];
    for bad in std::iter::once(None).chain(bad.iter().map(Some)) {
        assert_eq!(f.access.verify(bad, None).unwrap(), None);
    }
    assert_eq!(
        f.access
            .verify(Some(&json!(other_token)), None)
            .unwrap()
            .unwrap()
            .id,
        other_device.id
    );
}

#[test]
fn revoke_notifies_and_preserves_other_devices() {
    let mut f = setup();
    let (laptop, laptop_device) = pair(&mut f.access, "M3 laptop", "100.64.0.9");
    let (phone, phone_device) = pair(&mut f.access, "Phone", "100.64.0.9");
    let told = Arc::new(Mutex::new(Vec::new()));
    let copy = told.clone();
    let listener = f.access.on_revoke(Box::new(move |id| {
        copy.lock().unwrap().push(id.to_string())
    }));
    assert!(f.access.revoke(&laptop_device.id).unwrap());
    assert_eq!(
        told.lock().unwrap().as_slice(),
        std::slice::from_ref(&laptop_device.id)
    );
    assert_eq!(f.access.verify(Some(&json!(laptop)), None).unwrap(), None);
    assert_eq!(
        f.access
            .verify(Some(&json!(phone)), None)
            .unwrap()
            .unwrap()
            .id,
        phone_device.id
    );
    assert!(!f.access.revoke(&laptop_device.id).unwrap());
    f.access.off_revoke(listener);
}

#[test]
fn restart_settings_invalid_address_and_corrupt_file() {
    let mut f = setup();
    let (token, _) = pair(&mut f.access, "M3 laptop", "100.64.0.9");
    f.access
        .configure(RemoteConfig {
            enabled: true,
            address: Some("100.64.0.7".into()),
            port: 4331,
        })
        .unwrap();
    // Leave an unused code live at restart, so the persistence check cannot pass vacuously.
    f.access.create_pairing();
    assert!(f.access.pairing_info().is_some());
    let mut again = open(f.dir.path(), f.now.clone());
    assert_eq!(
        again.settings().to_json(),
        json!({"enabled":true,"address":"100.64.0.7","port":4331})
    );
    assert!(again.verify(Some(&json!(token)), None).unwrap().is_some());
    assert_eq!(again.pairing_info(), None);
    fs::write(
        &f.access.file,
        json!({"version":1,"enabled":true,"address":"0.0.0.0","port":80,"devices":[]}).to_string(),
    )
    .unwrap();
    let edited = open(f.dir.path(), f.now.clone());
    assert_eq!(
        edited.settings().to_json(),
        json!({"enabled":true,"address":null,"port":4330})
    );
    fs::write(&f.access.file, "{ not json").unwrap();
    let mut damaged = open(f.dir.path(), f.now.clone());
    assert_eq!(
        damaged.settings().to_json(),
        json!({"enabled":false,"address":null,"port":4330})
    );
    assert_eq!(damaged.verify(Some(&json!(token)), None).unwrap(), None);
    assert!(fs::read_dir(f.dir.path()).unwrap().any(|p| p
        .unwrap()
        .file_name()
        .to_string_lossy()
        .starts_with(&format!("{REMOTE_FILE}.corrupt-"))));
}

#[test]
fn device_names_and_device_limit() {
    assert_eq!(
        clean_device_name(Some(&json!("  M3\nlaptop\u{0000}  "))),
        "M3 laptop"
    );
    assert_eq!(clean_device_name(Some(&json!(""))), "Unnamed device");
    assert_eq!(clean_device_name(Some(&json!(42))), "Unnamed device");
    assert_eq!(clean_device_name(Some(&json!("x".repeat(100)))).len(), 64);
    let mut f = setup();
    for i in 0..MAX_DEVICES {
        pair(&mut f.access, &format!("Device {i}"), "100.64.0.9");
    }
    let (code, _) = f.access.create_pairing();
    assert_eq!(
        f.access
            .redeem(Some(&json!(code)), Some(&json!("One more")), None)
            .unwrap()
            .to_json(),
        json!({"ok": false, "reason": "full"})
    );
}

#[test]
fn pairing_and_verifying_never_log_secrets() {
    const CAPTURE: &str = "PODCODE_ACH542_CAPTURE";
    if let Some(dir) = std::env::var_os(CAPTURE) {
        let dir = Path::new(&dir);
        let mut fixture = setup();
        let access = &mut fixture.access;
        let (code, _) = access.create_pairing();
        let result = access
            .redeem(
                Some(&json!(code)),
                Some(&json!("Laptop")),
                Some("100.64.0.9"),
            )
            .unwrap();
        assert_eq!(result.to_json()["ok"], true);
        let PairResult::Paired { token, device } = result else {
            unreachable!()
        };
        access
            .verify(Some(&json!(token)), Some("100.64.0.9"))
            .unwrap();
        access
            .verify(
                Some(&json!("dev_0000000000000000.nope")),
                Some("100.64.0.9"),
            )
            .unwrap();
        access.revoke(&device.id).unwrap();
        // Private fixture file gives the parent the random probes without printing them.
        let file = fs::File::create_new(dir.join("probes.json")).unwrap();
        serde_json::to_writer(file, &json!({"code":code,"token":token})).unwrap();
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let output = Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "pairing_and_verifying_never_log_secrets",
            "--nocapture",
        ])
        .env(CAPTURE, dir.path())
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "isolated secret-log probe must complete"
    );
    let probes: Value =
        serde_json::from_slice(&fs::read(dir.path().join("probes.json")).unwrap()).unwrap();
    let printed = [output.stdout, output.stderr].concat();
    let printed = String::from_utf8_lossy(&printed);
    assert!(
        !printed.contains(probes["code"].as_str().unwrap())
            && !printed.contains(probes["token"].as_str().unwrap())
    );
}

#[test]
fn instance_identity_is_random_persisted_and_not_hostname() {
    let mut f = setup();
    let id = f.access.instance_id().unwrap();
    assert!(regex::Regex::new(r"^inst_[0-9a-f]{16}$")
        .unwrap()
        .is_match(&id));
    assert_eq!(f.access.instance_id().unwrap(), id);
    let saved: Value = serde_json::from_slice(&fs::read(&f.access.file).unwrap()).unwrap();
    assert_eq!(saved["instanceId"], id);
    assert_eq!(open(f.dir.path(), f.now.clone()).instance_id().unwrap(), id);
    let host = Command::new("hostname").output().unwrap();
    assert!(host.status.success());
    let host = String::from_utf8(host.stdout).unwrap();
    assert!(!host.trim().is_empty());
    assert!(!id.contains(host.trim()));
    assert_ne!(setup().access.instance_id().unwrap(), id);
}

#[test]
fn device_proof_is_bound_to_secret_host_and_nonce() {
    let mut f = setup();
    let (token, device) = pair(&mut f.access, "M3 laptop", "100.64.0.9");
    let nonce = "n".repeat(32);
    let proof = f.access.prove(
        Some(&json!(device.id)),
        "100.64.0.7:4330",
        Some(&json!(nonce)),
    );
    assert_eq!(
        proof,
        Some(device_proof(
            &token_secret_hash(&token),
            "100.64.0.7:4330",
            &nonce
        ))
    );
    assert_ne!(
        f.access.prove(
            Some(&json!(device.id)),
            "192.168.0.66:4330",
            Some(&json!(nonce))
        ),
        proof
    );
    assert_ne!(
        f.access.prove(
            Some(&json!(device.id)),
            "100.64.0.7:4330",
            Some(&json!("m".repeat(32)))
        ),
        proof
    );
    assert_eq!(
        f.access.prove(
            Some(&json!("dev_0000000000000000")),
            "100.64.0.7:4330",
            Some(&json!(nonce))
        ),
        None
    );
    for bad in [
        json!(""),
        json!("short"),
        json!("x".repeat(200)),
        json!("has spaces in it and is long enough"),
        json!(42),
    ] {
        assert_eq!(
            f.access
                .prove(Some(&json!(device.id)), "100.64.0.7:4330", Some(&bad)),
            None
        );
    }
    let proof = proof.unwrap();
    assert!(
        !proof.contains(token.split_once('.').unwrap().1)
            && !proof.contains(&token_secret_hash(&token))
    );
}
