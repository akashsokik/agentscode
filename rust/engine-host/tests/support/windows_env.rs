//! The variables Windows itself sets, which the host's env_clear() would strip from a fake CLI's
//! environment. node.exe dies at startup without SystemRoot (its OpenSSL init needs it), so a test
//! that hands the host only PATH crashed every Node fake on Windows (ACH-601). The product passes
//! the app's whole environment (turns.rs), so this is the tests' gap only.

/// Windows' own variables from this process, to add to a fake CLI's env; nothing elsewhere.
#[allow(dead_code)] // each test crate that includes this uses one of the two
pub fn windows_env() -> Vec<(&'static str, String)> {
    #[cfg(windows)]
    {
        ["SystemRoot", "SystemDrive", "windir", "TEMP", "TMP", "PATHEXT", "ComSpec", "USERPROFILE", "APPDATA", "LOCALAPPDATA"]
            .iter()
            .filter_map(|name| std::env::var(name).ok().map(|value| (*name, value)))
            .collect()
    }
    #[cfg(not(windows))]
    {
        Vec::new()
    }
}

/// `env` (a JSON object) with Windows' own variables added.
#[allow(dead_code)]
pub fn with_windows_env(mut env: serde_json::Value) -> serde_json::Value {
    for (name, value) in windows_env() {
        env[name] = serde_json::Value::String(value);
    }
    env
}

/// A command that runs the Node `script`: the script itself on Unix, where its node shebang runs it,
/// and on Windows, which runs no shebang scripts, a `<name>.cmd` in `dir` that runs node on it
/// (ACH-601).
#[allow(dead_code)]
pub fn node_command(script: &std::path::Path, dir: &std::path::Path, name: &str) -> std::path::PathBuf {
    #[cfg(windows)]
    {
        let cmd = dir.join(format!("{name}.cmd"));
        std::fs::write(&cmd, format!("@node \"{}\" %*\r\n", script.display())).unwrap();
        cmd
    }
    #[cfg(not(windows))]
    {
        let _ = (dir, name);
        script.to_path_buf()
    }
}

/// `text` as it reads inside a JSON string. A Windows path's backslashes are doubled there, so a test
/// that swaps a folder for its name in serialized JSON looks for this form (ACH-601).
#[allow(dead_code)]
pub fn in_json(text: &str) -> String {
    let quoted = serde_json::to_string(text).unwrap();
    quoted[1..quoted.len() - 1].to_string()
}

/// Removes a scratch folder. On Windows a CLI that has just ended can hold a file in it for a moment,
/// so this tries again for a few seconds before it fails (ACH-601).
#[allow(dead_code)]
pub fn remove_scratch(dir: &std::path::Path) {
    for _ in 0..50 {
        match std::fs::remove_dir_all(dir) {
            Ok(()) => return,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return,
            Err(_) => std::thread::sleep(std::time::Duration::from_millis(100)),
        }
    }
    std::fs::remove_dir_all(dir).unwrap();
}

/// Hook calls with each `touched` call's paths as a recording made on POSIX has them (ACH-602): on
/// Windows without a drive and with `/` between names. The folders are already swapped for their
/// names (`DIR\sub` reads `DIR/sub`). Elsewhere the calls come back as they are.
#[allow(dead_code)]
pub fn touched_as_recorded(mut calls: serde_json::Value) -> serde_json::Value {
    if cfg!(windows) {
        for call in calls.as_array_mut().into_iter().flatten() {
            if call[0] != "touched" {
                continue;
            }
            for path in call[1].as_array_mut().into_iter().flatten() {
                if let Some(text) = path.as_str() {
                    let text = text.replace('\\', "/");
                    let drive = text.len() >= 2 && text.as_bytes()[0].is_ascii_alphabetic() && text.as_bytes()[1] == b':';
                    *path = serde_json::Value::String(if drive { text[2..].to_string() } else { text });
                }
            }
        }
    }
    calls
}
