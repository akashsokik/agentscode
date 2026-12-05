//! The restart slot's state file (ACH-268, R9; server/restartSlot.ts): `<data dir>/restart-slot/state.json`,
//! written exactly as TypeScript writes it, so either side can read what the other wrote. Pretty JSON
//! (two spaces) and a newline; a temp file beside it, created mode 0600 and never over an existing one,
//! fsynced, then renamed over the state; the folder made 0700. A file that is not a valid state is
//! refused, never replaced.
//!
//! The worker that moves a restart along stays in TypeScript until the restart tools move (R9b), so
//! nothing here writes the live state yet.

use serde_json::Value;
use std::{
    io::Write,
    path::{Path, PathBuf},
};

const PHASES: &[&str] = &["queued", "building", "waiting", "restarting", "verifying", "complete", "needs_attention"];

pub fn state_path(data_dir: &Path) -> PathBuf {
    data_dir.join("restart-slot").join("state.json")
}

/// JSON.stringify(value, null, 2) + "\n".
pub fn render(value: &Value) -> String {
    let mut text = serde_json::to_string_pretty(value).expect("a JSON value always renders");
    text.push('\n');
    text
}

fn is_sha(text: &str) -> bool {
    text.len() == 40 && text.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Whether a value is a restart state as readRestartState accepts it.
pub fn valid(value: &Value) -> bool {
    let Some(state) = value.as_object() else { return false };
    let id_ok = state.get("id").and_then(Value::as_str).is_some_and(|id| id.len() == 36 && id.bytes().all(|b| b == b'-' || b.is_ascii_digit() || (b'a'..=b'f').contains(&b)));
    state.get("version") == Some(&Value::from(1))
        && id_ok
        && state.get("phase").and_then(Value::as_str).is_some_and(|p| PHASES.contains(&p))
        && state.get("built").is_some_and(Value::is_object)
        && state.get("checks").is_some_and(Value::is_object)
        && state.get("history").is_some_and(Value::is_array)
        && state.get("requestedAt").is_some_and(Value::is_number)
        && state.get("updatedAt").is_some_and(Value::is_number)
        && match state.get("target") {
            None => true,
            Some(target) => target.as_str().is_some_and(is_sha),
        }
}

/// The state, None when there is none; Err for a file that is not one (it is left as it is).
pub fn read(data_dir: &Path) -> Result<Option<Value>, String> {
    let file = state_path(data_dir);
    let text = match std::fs::read_to_string(&file) {
        Ok(text) => text,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(format!("cannot read {}: {err}", file.display())),
    };
    let value: Value = serde_json::from_str(&text).map_err(|_| "Invalid restart-slot state; refusing to replace it.".to_string())?;
    if !valid(&value) {
        return Err("Invalid restart-slot state; refusing to replace it.".into());
    }
    Ok(Some(value))
}

/// Writes the state as restartSlot.ts's atomic() does.
pub fn write(data_dir: &Path, state: &Value) -> std::io::Result<()> {
    let file = state_path(data_dir);
    let dir = file.parent().expect("state.json has a folder");
    create_private_dir(dir)?;
    let mut id = [0u8; 16];
    getrandom::fill(&mut id).map_err(|e| std::io::Error::other(e.to_string()))?;
    let tmp = dir.join(format!("state.json.{}.tmp", id.iter().map(|b| format!("{b:02x}")).collect::<String>()));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut out = options.open(&tmp)?;
    let written = out.write_all(render(state).as_bytes()).and_then(|_| out.sync_all());
    drop(out);
    if let Err(err) = written {
        let _ = std::fs::remove_file(&tmp);
        return Err(err);
    }
    std::fs::rename(&tmp, &file)
}

/// mkdir -p with mode 0700 for the folders it makes, as fs.mkdirSync(dir, { recursive, mode: 0o700 }).
fn create_private_dir(dir: &Path) -> std::io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(dir)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What TypeScript writes for this state: JSON.stringify(state, null, 2) + "\n", made with node.
    const FIXTURE: &str = include_str!("restart_state_fixture.json");

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("podcode-restart-state-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn written_byte_for_byte_as_typescript_writes_it() {
        let state: Value = serde_json::from_str(FIXTURE).unwrap();
        assert!(valid(&state));
        assert_eq!(render(&state), FIXTURE, "escapes, emoji, empty lists and objects, key order");
        let dir = temp("write");
        write(&dir, &state).unwrap();
        assert_eq!(std::fs::read_to_string(state_path(&dir)).unwrap(), FIXTURE);
        assert_eq!(read(&dir).unwrap(), Some(state.clone()));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode(&state_path(&dir)), 0o600);
            assert_eq!(mode(&dir.join("restart-slot")), 0o700);
        }
        // Written again: replaced whole, no temp file left beside it.
        let mut next = state.clone();
        next["phase"] = "waiting".into();
        write(&dir, &next).unwrap();
        assert_eq!(read(&dir).unwrap().unwrap()["phase"], "waiting");
        let names: Vec<String> = std::fs::read_dir(dir.join("restart-slot")).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
        assert_eq!(names, vec!["state.json".to_string()]);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_file_that_is_not_a_state_is_refused_and_none_is_none() {
        let dir = temp("refuse");
        assert_eq!(read(&dir).unwrap(), None);
        std::fs::create_dir_all(dir.join("restart-slot")).unwrap();
        let good: Value = serde_json::from_str(FIXTURE).unwrap();
        for (what, bad) in [
            ("not JSON", Value::Null),
            ("version 2", { let mut v = good.clone(); v["version"] = 2.into(); v }),
            ("a short id", { let mut v = good.clone(); v["id"] = "abc".into(); v }),
            ("an unknown phase", { let mut v = good.clone(); v["phase"] = "flying".into(); v }),
            ("a short target", { let mut v = good.clone(); v["target"] = "3e82be8".into(); v }),
            ("no history", { let mut v = good.clone(); v.as_object_mut().unwrap().remove("history"); v }),
        ] {
            let text = if what == "not JSON" { "{ nope".to_string() } else { render(&bad) };
            std::fs::write(state_path(&dir), text).unwrap();
            assert!(read(&dir).is_err(), "{what}");
        }
        let _ = std::fs::remove_dir_all(dir);
    }
}
