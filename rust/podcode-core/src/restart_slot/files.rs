//! restartSlot.ts's file helpers (ACH-408): `atomic` (pretty JSON, a 0600 temp file beside it made
//! exclusively, fsynced, renamed over), `readJson` with Node's message for a missing file, folders
//! made 0700, and a bounded run of a short command.

use podcode_core::js;
use serde_json::Value;
use std::path::{Path, PathBuf};

/// `JSON.stringify(value, null, 2)`: keys in JavaScript's order, numbers and strings as JavaScript writes them.
pub fn pretty(value: &Value) -> String {
    let mut out = String::new();
    write_pretty(value, 0, &mut out);
    out
}

fn write_pretty(value: &Value, depth: usize, out: &mut String) {
    let pad = |n: usize| "  ".repeat(n);
    match value {
        Value::Array(items) if !items.is_empty() => {
            out.push_str("[\n");
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push_str(",\n");
                }
                out.push_str(&pad(depth + 1));
                write_pretty(item, depth + 1, out);
            }
            out.push('\n');
            out.push_str(&pad(depth));
            out.push(']');
        }
        Value::Object(map) if !map.is_empty() => {
            out.push_str("{\n");
            for (i, (key, item)) in js::ordered(map).into_iter().enumerate() {
                if i > 0 {
                    out.push_str(",\n");
                }
                out.push_str(&pad(depth + 1));
                out.push_str(&js::stringify(&Value::String(key.clone())));
                out.push_str(": ");
                write_pretty(item, depth + 1, out);
            }
            out.push('\n');
            out.push_str(&pad(depth));
            out.push('}');
        }
        other => out.push_str(&js::stringify(other)),
    }
}

/// `fs.mkdirSync(dir, { recursive: true, mode: 0o700 })`.
pub fn private_dir(dir: &Path) -> std::io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(dir)
}

/// `atomic(file, value)`.
pub fn atomic(file: &Path, value: &Value) -> std::io::Result<()> {
    use std::io::Write;
    private_dir(file.parent().unwrap_or(Path::new("/")))?;
    let tmp = PathBuf::from(format!("{}.{}.tmp", file.display(), super::lease::uuid()));
    let mut open = std::fs::OpenOptions::new();
    open.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        open.mode(0o600);
    }
    let mut out = open.open(&tmp)?;
    let written = out.write_all(format!("{}\n", pretty(value)).as_bytes()).and_then(|_| out.sync_all());
    drop(out);
    written?;
    std::fs::rename(&tmp, file)
}

/// A failed `readJson`, with the message Node gives for a missing file.
#[derive(Debug)]
pub struct JsonError {
    pub message: String,
}

/// `JSON.parse(fs.readFileSync(file, 'utf8'))`, with JavaScript's key order.
pub fn read_json(file: &Path) -> Result<Value, JsonError> {
    let text = std::fs::read_to_string(file).map_err(|err| JsonError {
        message: match err.kind() {
            std::io::ErrorKind::NotFound => format!("ENOENT: no such file or directory, open '{}'", file.display()),
            _ => err.to_string(),
        },
    })?;
    js::parse(&text).ok_or_else(|| JsonError { message: format!("Unexpected token in JSON from {}", file.display()) })
}

/// Runs a short command to its end, or gives up (and kills it) after `limit`.
pub fn output_within(mut command: std::process::Command, limit: std::time::Duration) -> Option<std::process::Output> {
    let mut child = command.stdout(std::process::Stdio::piped()).spawn().ok()?;
    let deadline = std::time::Instant::now() + limit;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => return child.wait_with_output().ok(),
            Ok(None) if std::time::Instant::now() < deadline => std::thread::sleep(std::time::Duration::from_millis(10)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}
