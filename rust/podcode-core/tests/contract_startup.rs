//! ACH-279: a bad harness configuration must stop before binding or spawning the rollback server.
use std::{net::TcpListener, process::Command};

#[test]
fn invalid_contract_inputs_fail_before_binding() {
    // Keep the port busy so a regression cannot leave a listening child behind.
    let port = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let absolute = dir.path();
    let key = "a".repeat(64);
    let run = |key: Option<&str>, assets: Option<String>, expected: &str| {
        let mut child = Command::new(env!("CARGO_BIN_EXE_podcode-core"));
        child
            .current_dir(absolute)
            .env("PODCODE_HOME", absolute)
            .env("PORT", port.local_addr().unwrap().port().to_string())
            .env("PODCODE_CONTRACT", "1")
            .env_remove("PODCODE_CONTRACT_KEY")
            .env_remove("PODCODE_ASSET_ROOTS")
            .env_remove("PODCODE_CONTRACT_PARENT_FD");
        if let Some(key) = key {
            child.env("PODCODE_CONTRACT_KEY", key);
        }
        if let Some(assets) = assets {
            child.env("PODCODE_ASSET_ROOTS", assets);
        }
        let output = child.output().unwrap();
        let message = String::from_utf8_lossy(&output.stderr);
        assert!(message.contains(expected), "{message}");
        assert_eq!(output.status.code(), Some(2));
        assert!(!message.contains(&"a".repeat(63)), "never echo the key");
    };
    for bad in [
        None,
        Some(""),
        Some(&"A".repeat(64)),
        Some(&key[..63]),
        Some(&format!("{}g", &key[..63])),
    ] {
        run(bad, None, "64 hex digits");
    }
    let valid = serde_json::json!({"dist": absolute, "public": absolute, "demos": absolute});
    let mut invalid = vec![String::new(), "null".into(), "{}".into()];
    for (field, value) in [
        ("dist", serde_json::json!("relative")),
        ("public", serde_json::json!(1)),
        (
            "demos",
            serde_json::json!(format!("{}/bad\0path", absolute.display())),
        ),
    ] {
        let mut roots = valid.clone();
        roots[field] = value;
        invalid.push(roots.to_string());
    }
    for assets in invalid {
        run(Some(&key), Some(assets), "absolute dist, public and demos");
    }
}
