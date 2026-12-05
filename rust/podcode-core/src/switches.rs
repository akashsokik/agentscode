//! `~/.podcode/rust.json`, the rollback switches (docs/rust-migration/PLAN.md section 4.6), and the
//! lock file that marks the data dir as having a running core (section 4.5, rule 1).
//!
//! A missing rust.json means the build's defaults. In this build every switch defaults to TypeScript,
//! the front door included: a slice ships off, and is turned on only once its contract files pass
//! against Rust. A malformed file is reported and treated as missing, so a typo never stops PodCode.

use serde::Deserialize;
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
};

pub const SWITCHES_FILE: &str = "rust.json";
pub const LOCK_FILE: &str = "rust-core.lock";

#[derive(Debug, Clone, Deserialize, PartialEq)]
pub struct Switches {
    /// "rust": podcode-core is the front door on the public port; "ts": the TypeScript server is, as before R1.
    #[serde(default = "ts")]
    pub front: String,
    /// File families by owner ("rust" or "ts"); a family not listed is "ts".
    #[serde(default)]
    pub families: BTreeMap<String, String>,
    #[serde(default)]
    pub engines: BTreeMap<String, String>,
    #[serde(default = "ts")]
    pub core: String,
}

fn ts() -> String {
    "ts".to_string()
}

impl Default for Switches {
    fn default() -> Self {
        Switches { front: ts(), families: BTreeMap::new(), engines: BTreeMap::new(), core: ts() }
    }
}

impl Switches {
    /// The file families this process owns (and writes), in name order.
    pub fn rust_families(&self) -> Vec<String> {
        self.families.iter().filter(|(_, owner)| owner.as_str() == "rust").map(|(name, _)| name.clone()).collect()
    }
}

/// The data dir, as server/dataDir.ts resolves it: PODCODE_HOME, then AGENTSCODE_HOME, then ~/.podcode.
pub fn data_dir(explicit: Option<PathBuf>) -> PathBuf {
    if let Some(dir) = explicit {
        return dir;
    }
    for key in ["PODCODE_HOME", "AGENTSCODE_HOME"] {
        if let Some(dir) = std::env::var_os(key).filter(|v| !v.is_empty()) {
            return PathBuf::from(dir);
        }
    }
    let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).map(PathBuf::from).unwrap_or_default();
    home.join(".podcode")
}

/// The switches in `dir`, and a warning when the file was there but could not be used.
pub fn read(dir: &Path) -> (Switches, Option<String>) {
    let file = dir.join(SWITCHES_FILE);
    let text = match std::fs::read_to_string(&file) {
        Ok(text) => text,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return (Switches::default(), None),
        Err(err) => return (Switches::default(), Some(format!("cannot read {}: {err}; using the defaults", file.display()))),
    };
    match serde_json::from_str::<Switches>(&text) {
        Ok(switches) => (switches, None),
        Err(err) => (Switches::default(), Some(format!("{} is not valid: {err}; using the defaults", file.display()))),
    }
}

#[cfg(unix)]
fn alive(pid: u32) -> bool {
    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    // Signal 0 checks the process exists; EPERM still means it does.
    unsafe { kill(pid as i32, 0) == 0 || std::io::Error::last_os_error().raw_os_error() == Some(1) }
}

#[cfg(not(unix))]
fn alive(_pid: u32) -> bool {
    // No cheap check here: a lock left by a crash is taken over.
    false
}

/// The lock a running core holds on the data dir: which process, and the families it owns. TypeScript
/// reads it to know what not to write. Removed when dropped; a lock whose process is gone is taken over.
#[derive(Debug)]
pub struct Lock {
    path: PathBuf,
}

impl Lock {
    pub fn acquire(dir: &Path, owns: &[String]) -> Result<Lock, String> {
        let path = dir.join(LOCK_FILE);
        if let Ok(text) = std::fs::read_to_string(&path) {
            let pid = serde_json::from_str::<serde_json::Value>(&text).ok().and_then(|v| v["pid"].as_u64()).unwrap_or(0) as u32;
            if pid != 0 && pid != std::process::id() && alive(pid) {
                return Err(format!("another podcode-core (pid {pid}) holds {}", path.display()));
            }
        }
        std::fs::create_dir_all(dir).map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
        let body = serde_json::json!({
            "pid": std::process::id(),
            "startedAt": std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0),
            "owns": owns,
        });
        // Written whole, then renamed, so a reader never sees half a lock.
        let tmp = dir.join(format!("{LOCK_FILE}.{}.tmp", std::process::id()));
        std::fs::write(&tmp, format!("{body}\n")).map_err(|e| format!("cannot write {}: {e}", tmp.display()))?;
        std::fs::rename(&tmp, &path).map_err(|e| format!("cannot write {}: {e}", path.display()))?;
        Ok(Lock { path })
    }
}

impl Drop for Lock {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("podcode-core-test-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn missing_file_is_all_typescript() {
        let dir = temp("missing");
        let (s, warning) = read(&dir);
        assert_eq!(s, Switches::default());
        assert_eq!(s.front, "ts");
        assert!(warning.is_none());
        assert!(s.rust_families().is_empty());
    }

    #[test]
    fn plan_example_parses_and_unknown_keys_are_ignored() {
        let dir = temp("example");
        std::fs::write(dir.join(SWITCHES_FILE), r#"{ "front": "rust", "families": { "files": "rust", "transcripts": "rust", "refs": "ts" },
          "engines": { "codex": "rust", "claude": "node-worker" }, "core": "ts", "later": 1 }"#).unwrap();
        let (s, warning) = read(&dir);
        assert!(warning.is_none());
        assert_eq!(s.front, "rust");
        assert_eq!(s.rust_families(), vec!["files".to_string(), "transcripts".to_string()]);
        assert_eq!(s.engines["claude"], "node-worker");
    }

    #[test]
    fn malformed_file_warns_and_falls_back() {
        let dir = temp("bad");
        std::fs::write(dir.join(SWITCHES_FILE), "{ front: rust").unwrap();
        let (s, warning) = read(&dir);
        assert_eq!(s, Switches::default());
        assert!(warning.unwrap().contains("not valid"));
    }

    #[test]
    fn lock_is_written_refused_while_held_and_removed_on_drop() {
        let dir = temp("lock");
        let lock = Lock::acquire(&dir, &["files".to_string()]).unwrap();
        let body: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(dir.join(LOCK_FILE)).unwrap()).unwrap();
        assert_eq!(body["pid"], std::process::id());
        assert_eq!(body["owns"], serde_json::json!(["files"]));
        // Held by a live process that is not this one (the parent shell, pid 1 on unix): refused.
        #[cfg(unix)]
        {
            std::fs::write(dir.join(LOCK_FILE), r#"{"pid":1}"#).unwrap();
            assert!(Lock::acquire(&dir, &[]).unwrap_err().contains("pid 1"));
            // A lock whose process is gone is taken over.
            std::fs::write(dir.join(LOCK_FILE), r#"{"pid":999999}"#).unwrap();
            let second = Lock::acquire(&dir, &[]).unwrap();
            drop(second);
        }
        drop(lock);
        assert!(!dir.join(LOCK_FILE).exists());
    }

    #[test]
    fn data_dir_prefers_the_argument() {
        assert_eq!(data_dir(Some(PathBuf::from("/x"))), PathBuf::from("/x"));
    }
}
