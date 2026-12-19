//! restartSlot.ts's lease (ACH-408): a lock folder with an owner.json (pid, start, nonce), taken under
//! a `.guard` file made exclusively, so a TypeScript worker and a Rust one exclude each other. A live
//! owner (its pid answers, or is not ours to signal) whose start time matches, or is unknown, keeps it;
//! a dead or reused one is moved aside and removed. An interrupted guard is never guessed stale.

use super::files::{atomic, private_dir, read_json};
use podcode_core::js;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

/// A PID plus its C-locale start time (`ps -o lstart= -p PID`) identifies a process, not a reused PID.
pub fn process_start(pid: i64) -> Option<String> {
    let mut command = std::process::Command::new("ps");
    command.args(["-o", "lstart=", "-p", &pid.to_string()]).env("LC_ALL", "C").stdin(std::process::Stdio::null()).stderr(std::process::Stdio::null());
    let output = super::files::output_within(command, std::time::Duration::from_secs(5))?;
    if !output.status.success() {
        return None;
    }
    let text = js::trim(&String::from_utf8_lossy(&output.stdout)).to_string();
    (!text.is_empty()).then_some(text)
}

/// `process.kill(pid, 0)` succeeds, or fails only because the process is not ours (EPERM).
fn alive(pid: i64) -> bool {
    #[cfg(unix)]
    {
        let Ok(pid) = i32::try_from(pid) else { return false };
        // SAFETY: kill with signal 0 only checks whether the process exists; it sends nothing.
        if unsafe { libc::kill(pid, 0) } == 0 {
            return true;
        }
        std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
    }
    #[cfg(not(unix))]
    {
        let _ = pid;
        false
    }
}

fn new_nonce() -> String {
    let mut b = [0u8; 16];
    let _ = getrandom::fill(&mut b);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h: String = b.iter().map(|x| format!("{x:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &h[0..8], &h[8..12], &h[12..16], &h[16..20], &h[20..32])
}

/// `randomUUID()`.
pub fn uuid() -> String {
    new_nonce()
}

/// Whether the lock at `dir` is held by a process that still runs: its owner.json names a live pid
/// whose start time, when both are known, is the one recorded. A lock with no readable owner counts
/// as held (it may be being written); a missing lock, or one whose owner died or whose pid went to
/// another process (a reboot, ACH-598), does not. `lease` takes such a lock over; this only looks.
pub fn held(dir: &Path) -> bool {
    if !dir.exists() {
        return false;
    }
    let Ok(owner) = read_json(&dir.join("owner.json")) else { return true };
    let Some(pid) = owner.get("pid").filter(|p| p.is_number()).and_then(Value::as_f64) else { return true };
    if !alive(pid as i64) {
        return false;
    }
    match (owner.get("start").and_then(Value::as_str), process_start(pid as i64)) {
        (Some(recorded), Some(current)) => recorded == current,
        _ => true,
    }
}

/// A held lease: dropping it does not release it; `release` does, and only if it is still ours.
pub struct Lease {
    dir: PathBuf,
    nonce: String,
}

impl Lease {
    pub fn release(self) {
        if let Ok(held) = read_json(&self.dir.join("owner.json")) {
            if held.is_object() && held.get("nonce").and_then(Value::as_str) == Some(self.nonce.as_str()) {
                let _ = std::fs::remove_dir_all(&self.dir);
            }
        }
    }
}

/// `lease(dir)`: Ok(None) when someone else holds it.
pub fn lease(dir: &Path) -> Result<Option<Lease>, String> {
    let parent = dir.parent().ok_or("a lock folder has a parent")?;
    private_dir(parent).map_err(|e| e.to_string())?;
    let pid = i64::from(std::process::id());
    let owner = json!({ "pid": pid, "start": process_start(pid), "nonce": new_nonce() });
    let nonce = owner["nonce"].as_str().unwrap_or_default().to_string();
    let guard = PathBuf::from(format!("{}.guard", dir.display()));
    let mut open = std::fs::OpenOptions::new();
    open.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        open.mode(0o600);
    }
    let mut guard_file = match open.open(&guard) {
        Ok(file) => file,
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => return Ok(None),
        Err(err) => return Err(err.to_string()),
    };
    let taken = (|| -> Result<bool, String> {
        use std::io::Write;
        guard_file.write_all(js::stringify(&owner).as_bytes()).map_err(|e| e.to_string())?;
        if let Err(err) = make_dir(dir) {
            if err.kind() != std::io::ErrorKind::AlreadyExists {
                return Err(err.to_string());
            }
            let owner_file = dir.join("owner.json");
            let Ok(old) = read_json(&owner_file) else { return Ok(false) };
            let (Some(old_pid), Some(old_nonce)) = (old.get("pid").filter(|p| p.is_number()).and_then(Value::as_f64), old.get("nonce").and_then(Value::as_str)) else {
                return Ok(false);
            };
            if !old.is_object() {
                return Ok(false);
            }
            let live = alive(old_pid as i64);
            let current_start = if live { process_start(old_pid as i64) } else { None };
            // `old.start === null`: a missing start is not null, and is compared as it is.
            let old_start = old.get("start");
            if live && (old_start == Some(&Value::Null) || current_start.is_none() || old_start.and_then(Value::as_str) == current_start.as_deref() && old_start.is_some_and(Value::is_string)) {
                return Ok(false);
            }
            // Re-read under the exclusive guard; no other contender can replace this owner.
            let current = read_json(&owner_file).map_err(|e| e.message)?;
            if !current.is_object() || current.get("nonce").and_then(Value::as_str) != Some(old_nonce) {
                return Ok(false);
            }
            let stale = PathBuf::from(format!("{}.stale-{nonce}", dir.display()));
            std::fs::rename(dir, &stale).map_err(|e| e.to_string())?;
            let _ = std::fs::remove_dir_all(&stale);
            make_dir(dir).map_err(|e| e.to_string())?;
        }
        atomic(&dir.join("owner.json"), &owner).map_err(|e| e.to_string())?;
        Ok(true)
    })();
    drop(guard_file);
    let _ = std::fs::remove_file(&guard);
    Ok(taken?.then(|| Lease { dir: dir.to_path_buf(), nonce }))
}

/// `fs.mkdirSync(dir, { mode: 0o700 })`: one folder, not its parents.
fn make_dir(dir: &Path) -> std::io::Result<()> {
    #[cfg_attr(not(unix), allow(unused_mut))]
    let mut builder = std::fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(dir)
}
