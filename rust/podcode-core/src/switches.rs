//! `~/.podcode/rust.json`, the rollback switches (docs/rust-migration/PLAN.md section 4.6), and the
//! lock file that marks the data dir as having a running core (section 4.5, rule 1).
//!
//! A missing rust.json means the build's defaults: the Rust core, with no TypeScript server (ACH-506).
//! A malformed file is reported and treated as missing, so a typo never stops PodCode.

use serde::Deserialize;
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
};

pub const SWITCHES_FILE: &str = "rust.json";
pub const LOCK_FILE: &str = "rust-core.lock";

// Set once at startup from --core-only, before the runtime or engine workers start. Never persisted.
static CORE_ONLY: AtomicBool = AtomicBool::new(false);
pub fn force_core_only() { CORE_ONLY.store(true, Ordering::Relaxed); }
pub fn core_only() -> bool { CORE_ONLY.load(Ordering::Relaxed) }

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
    /// Who owns the core (state.json, super.json, issues.json, the agents): "rust" by default since
    /// R11-11 (ACH-350), when the evidence was in (R11-soak.md, ACH-492). Rollback: "core": "ts" in
    /// rust.json, then a restart (docs/rust-migration/R11.md).
    #[serde(default = "rust")]
    pub core: String,
    /// R13c (ACH-447): "none" with "core": "rust" runs podcode-core alone, with no TypeScript server
    /// behind it (Electron starts none, and neither does the server mode). This is the default under
    /// core=rust (ACH-506). An explicit "behind" or any other value, or "none"
    /// under "core": "ts", keeps the TypeScript server: without the Rust core nothing else serves the app.
    #[serde(default = "none")]
    pub server: String,
}

fn ts() -> String {
    "ts".to_string()
}

fn none() -> String {
    "none".to_string()
}

fn rust() -> String {
    "rust".to_string()
}

impl Default for Switches {
    fn default() -> Self {
        Switches { front: ts(), families: BTreeMap::new(), engines: BTreeMap::new(), core: rust(), server: none() }
    }
}

impl Switches {
    /// The file families this process owns (and writes), in name order.
    pub fn rust_families(&self) -> Vec<String> {
        self.families.iter().filter(|(_, owner)| owner.as_str() == "rust").map(|(name, _)| name.clone()).collect()
    }

    /// Explicit legacy rollback is retained until R14 slice J; see docs/rust-migration/R11.md.
    /// Whether a TypeScript server runs behind the front door: always, unless "server": "none" under
    /// "core": "rust" (the default since ACH-506). server/rustSwitches.ts uses the same rule.
    pub fn typescript_server(&self) -> bool {
        !(self.core == "rust" && self.server == "none")
    }
}

/// The data dir, as electron/dataDir.ts resolves it: PODCODE_HOME, then ~/.podcode. The old
/// AGENTSCODE_HOME name went with the ~/.agentscode migration at R14 (ACH-579).
pub fn data_dir(explicit: Option<PathBuf>) -> PathBuf {
    if let Some(dir) = explicit {
        return dir;
    }
    if let Some(dir) = std::env::var_os("PODCODE_HOME").filter(|v| !v.is_empty()) {
        return PathBuf::from(dir);
    }
    let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).map(PathBuf::from).unwrap_or_default();
    home.join(".podcode")
}

/// The switches in `dir`, and a warning when the file was there but could not be used, or when a
/// switch in it does not count ("server": "none" without the Rust core).
pub fn read(dir: &Path) -> (Switches, Option<String>) {
    read_for_launch(dir, core_only())
}

fn read_for_launch(dir: &Path, core_only: bool) -> (Switches, Option<String>) {
    let file = dir.join(SWITCHES_FILE);
    let text = match std::fs::read_to_string(&file) {
        Ok(text) => text,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return (Switches::default(), None),
        Err(err) => return (Switches::default(), Some(format!("cannot read {}: {err}; using the defaults", file.display()))),
    };
    let value = match serde_json::from_str::<serde_json::Value>(&text) {
        Ok(value) => value,
        Err(err) => return (Switches::default(), Some(format!("{} is not valid: {err}; using the defaults", file.display()))),
    };
    let Some(map) = value.as_object() else {
        return (Switches::default(), Some(format!("{} is not an object; using the defaults", file.display())));
    };
    let mut switches = from_fields(map);
    if core_only {
        switches.core = rust();
        switches.server = none();
    }
    // "server": "none" is read only under the Rust core (R13c, ACH-447): say so rather than ignore it.
    if switches.server == "none" && switches.core != "rust" {
        let warning = format!("{}: \"server\": \"none\" counts only with \"core\": \"rust\"; the TypeScript server still starts", file.display());
        return (switches, Some(warning));
    }
    (switches, None)
}

/// rust.json's switches field by field, as server/rustSwitches.ts readRustSwitches reads them, so the
/// core and the TypeScript server agree on every file (Rhea on ACH-350): a field of the wrong type
/// counts as absent or as "ts" there, never as the whole file falling back to the defaults, which since
/// ACH-350 give the core to Rust and would quietly undo a rollback ("core": "ts").
/// - An owner ("front", a family's, "core") is "rust" when it says "rust", and "ts" otherwise.
/// - "core" absent: "rust" (ACH-350); present but not "rust" (null, "ts", anything else): "ts".
/// - "families" and "engines": an object's entries; anything else none. An engine's value only as a string.
/// - "server" absent: "none" under core=rust, else "ts" (ACH-506); present: "none" only when it says so.
fn from_fields(map: &serde_json::Map<String, serde_json::Value>) -> Switches {
    use serde_json::Value;
    let owner = |value: Option<&Value>| if value.and_then(Value::as_str) == Some("rust") { rust() } else { ts() };
    let object = |key: &str| map.get(key).and_then(Value::as_object);
    let core = if map.contains_key("core") { owner(map.get("core")) } else { rust() };
    let server = if map.contains_key("server") {
        if map.get("server").and_then(Value::as_str) == Some("none") { none() } else { ts() }
    } else if core == "rust" {
        none()
    } else {
        ts()
    };
    Switches {
        front: owner(map.get("front")),
        families: object("families").map(|o| o.iter().map(|(k, v)| (k.clone(), owner(Some(v)))).collect()).unwrap_or_default(),
        engines: object("engines").map(|o| o.iter().filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_string()))).collect()).unwrap_or_default(),
        core,
        server,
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

    #[test]
    fn a_core_only_launch_overrides_rollback_without_rewriting_the_file() {
        let dir = temp("core-only-launch");
        for text in [r#"{"core":"ts"}"#, r#"{"server":"behind"}"#, r#"{"core":"ts","server":"none","families":{"mcp":"ts"},"engines":{"claude":"rust"}}"#] {
            std::fs::write(dir.join(SWITCHES_FILE), text).unwrap();
            let (s, warning) = read_for_launch(&dir, true);
            assert_eq!(s.core, "rust");
            assert!(!s.typescript_server());
            assert!(warning.is_none(), "no misleading TS-start warning: {warning:?}");
            let unchanged = read_for_launch(&dir, false).0;
            assert!(unchanged.typescript_server(), "the source rollback still works");
            assert_eq!(s.families, unchanged.families);
            assert_eq!(s.engines, unchanged.engines);
            assert_eq!(std::fs::read_to_string(dir.join(SWITCHES_FILE)).unwrap(), text);
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("podcode-core-test-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn missing_file_is_the_rust_core_and_no_rust_families() {
        let dir = temp("missing");
        let (s, warning) = read(&dir);
        assert_eq!(s, Switches::default());
        assert_eq!(s.front, "ts");
        assert_eq!(s.core, "rust", "the core is Rust's by default since R11-11 (ACH-350)");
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
    fn no_typescript_server_only_with_server_none_under_the_rust_core() {
        let dir = temp("server");
        let with = |text: &str| {
            std::fs::write(dir.join(SWITCHES_FILE), text).unwrap();
            read(&dir)
        };
        assert!(!Switches::default().typescript_server(), "ACH-506: the default runs alone");
        assert_eq!(Switches::default().server, "none");
        let (s, warning) = with(r#"{ "core": "rust" }"#);
        assert!(warning.is_none() && !s.typescript_server(), "ACH-506: no server key under Rust runs alone");
        let (s, _) = with(r#"{ "core": "rust", "server": "none" }"#);
        assert_eq!(s.server, "none");
        assert!(!s.typescript_server(), "none under the Rust core: podcode-core alone");
        let (s, warning) = with(r#"{ "core": "ts", "server": "none" }"#);
        assert!(s.typescript_server(), "read only when core=rust: the TypeScript core needs its server");
        assert!(warning.unwrap().contains(r#""server": "none" counts only with "core": "rust""#), "and it says so");
        assert!(!with(r#"{ "server": "none" }"#).0.typescript_server(), "core defaults to rust (ACH-350), so none counts");
        let (s, _) = with(r#"{ "families": { "files": "rust" } }"#);
        assert_eq!(s.core, "rust", "a rust.json without \"core\": the Rust core, as with none (ACH-350)");
        assert_eq!(with(r#"{ "core": "ts" }"#).0.core, "ts", "the rollback: \"core\": \"ts\"");
        for other in ["behind", "ts", "off", "None", ""] {
            assert!(with(&format!(r#"{{ "core": "rust", "server": "{other}" }}"#)).0.typescript_server(), "{other:?} is not none");
        }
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

    /// ACH-350: the same table the TypeScript server's test reads (frontDoor.test.ts): both read every
    /// case alike, so the core and the server never disagree on who owns the core.
    #[test]
    fn rust_json_reads_as_the_typescript_server_reads_it() {
        let table: serde_json::Value = serde_json::from_str(include_str!("../testdata/switches/cases.json")).unwrap();
        let dir = temp("table");
        for case in table["cases"].as_array().unwrap() {
            let file = dir.join(SWITCHES_FILE);
            let _ = std::fs::remove_file(&file);
            if let Some(text) = case["text"].as_str() { std::fs::write(&file, text).unwrap(); }
            let (s, _) = read(&dir);
            let got = serde_json::json!({ "front": s.front, "core": s.core, "server": s.server, "families": s.families, "engines": s.engines });
            assert_eq!(got, case["want"], "rust.json {}", case["text"]);
        }
    }
}
