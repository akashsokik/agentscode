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
