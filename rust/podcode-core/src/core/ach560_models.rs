use super::*;

#[test]
fn agy_groups_efforts_in_picker_order() {
    let listed = "Fetching available models...\ngemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\ngemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)\ngemini-4-hydrogen-medium   Gemini 4 Hydrogen (Medium)\ngemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)\n";
    assert_eq!(
        antigravity_options(listed),
        [json!({
            "value": "gemini-4-hydrogen","label":"Gemini 4 Hydrogen",
            "description":"4 effort levels","efforts":["low","medium","high","xhigh"]
        })]
    );
    assert_eq!(antigravity_options("m1\tModel One\n")[0]["description"], "");
    assert!(antigravity_options("Fetching available models...\n").is_empty());
}

#[tokio::test]
async fn signed_out_agy_observes_eof_and_missing_binary_returns_none() {
    let dir = tempfile::tempdir().unwrap();
    let script = dir.path().join("agy.cjs");
    std::fs::write(
        &script,
        r#"#!/usr/bin/env node
if (process.argv[2] !== 'models') process.exit(2);
process.stdin.resume();
process.stdin.on('end', () => {
    require('node:fs').writeFileSync('stdin-closed', 'closed');
    process.stderr.write('Sign in to continue\n');
    process.exit(1);
});
"#,
    )
    .unwrap();
    #[cfg(unix)]
    let bin = {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o700)).unwrap();
        script
    };
    #[cfg(windows)]
    let bin = {
        let bin = dir.path().join("agy.cmd");
        std::fs::write(&bin, "@node agy.cjs %*\r\n").unwrap();
        bin
    };
    // PATH, and on Windows the variables Windows itself sets: node.exe dies at startup without
    // SystemRoot, and the probe runs with only this env (ACH-601).
    #[cfg_attr(not(windows), allow(unused_mut))]
    let mut env = HashMap::from([("PATH".into(), std::env::var("PATH").unwrap())]);
    #[cfg(windows)]
    for name in ["SystemRoot", "SystemDrive", "windir", "TEMP", "TMP", "PATHEXT", "ComSpec", "USERPROFILE", "APPDATA", "LOCALAPPDATA"] {
        if let Ok(value) = std::env::var(name) {
            env.insert(name.into(), value);
        }
    }
    let io = ModelIo {
        home: dir.path().into(),
        env,
        host: None,
        inert: false,
    };
    let found = discover(&io, "antigravity", bin.to_str(), dir.path(), &io.env)
        .await
        .unwrap();
    // A timeout would also return an empty catalog. Require proof that stdin closed.
    assert_eq!(
        std::fs::read_to_string(dir.path().join("stdin-closed")).unwrap(),
        "closed"
    );
    assert_eq!(found.catalog, empty("antigravity"));
    let missing = io
        .run(Probe {
            bin: dir.path().join("missing").to_str().unwrap().into(),
            args: vec!["models".into()],
            timeout_ms: 30000,
            max_stdout_bytes: 1024 * 1024,
            stdin_null: true,
        })
        .await;
    assert!(missing.stdout.is_none());
}
