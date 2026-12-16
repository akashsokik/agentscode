//! fake-engine (ACH-269): a Level-1 protocol fake. It stands in for an engine CLI (codex, later
//! claude and orcacode) and replays a recorded stream, so the adapters are tested with no real CLI,
//! login or network. Tests only; never shipped.
//!
//! It reads the script named by $FAKE_ENGINE_SCRIPT: ndjson whose lines are written to stdout as they
//! are, except directives:
//!   {"$stdin": true}           read stdin to its end first (the prompt)
//!   {"$sleep": <ms>}           wait
//!   {"$stderr": "text"}        write a line to stderr
//!   {"$exit": <code>}          exit with that code (default 0 at the end)
//!   {"$hang": true}            wait until killed (to test interrupts), or until its parent is gone
//!                              (ACH-491: a host killed outright never leaves its fake behind)
//!   {"$readLine": true}        wait for one request before sending its recorded reply
//!   {"$prompt": true}          read stdin's lines up to the turn's prompt (`"type": "user"`) and keep its
//!                              `uuid`: later lines write it wherever they say $PROMPT_UUID (ACH-450)
//! It records its argv, stdin and pid to $FAKE_ENGINE_RECORD (JSON) when set. With $FAKE_ENGINE_VERSION set,
//! `--version` prints it and exits (claude.rs checks `claude --version` before a turn, ACH-442).

use std::io::{BufRead, Read, Write};

/// The parent it was started by (ACH-495), read before anything else: a fake orphaned before it
/// reaches `$hang` (its launcher gone while it slept) would otherwise take init for its parent.
#[cfg(unix)]
static PARENT: std::sync::OnceLock<u32> = std::sync::OnceLock::new();

fn main() {
    #[cfg(unix)]
    PARENT.get_or_init(std::os::unix::process::parent_id);
    if let (Ok(version), true) = (std::env::var("FAKE_ENGINE_VERSION"), std::env::args().nth(1).as_deref() == Some("--version")) {
        println!("{version}");
        return;
    }
    let script = std::env::var("FAKE_ENGINE_SCRIPT").expect("FAKE_ENGINE_SCRIPT names the recorded stream");
    let text = std::fs::read_to_string(&script).unwrap_or_else(|e| panic!("cannot read {script}: {e}"));
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut stdin_text = String::new();
    let record = |stdin_text: &str| {
        if let Ok(file) = std::env::var("FAKE_ENGINE_RECORD") {
            let body = serde_json::json!({ "args": args, "stdin": stdin_text, "cwd": std::env::current_dir().ok(), "pid": std::process::id(), "env": { "NO_COLOR": std::env::var("NO_COLOR").ok(), "FAKE_MARK": std::env::var("FAKE_MARK").ok() } });
            let _ = std::fs::write(file, body.to_string());
        }
    };
    record("");
    let mut stdout = std::io::stdout();
    let mut prompt_uuid = String::new();
    for line in std::io::Cursor::new(text).lines().map_while(Result::ok) {
        if line.trim().is_empty() { continue; }
        let directive = serde_json::from_str::<serde_json::Value>(&line).ok().filter(|v| v.as_object().map(|o| o.keys().any(|k| k.starts_with('$'))).unwrap_or(false));
        match directive {
            Some(d) if d.get("$stdin").is_some() => {
                let _ = std::io::stdin().read_to_string(&mut stdin_text);
                record(&stdin_text);
            }
            Some(d) if d.get("$readLine").is_some() => {
                if std::io::stdin().read_line(&mut stdin_text).unwrap() == 0 { return; }
                record(&stdin_text);
            }
            Some(d) if d.get("$prompt").is_some() => {
                for read in std::io::stdin().lock().lines().map_while(Result::ok) {
                    stdin_text.push_str(&read);
                    stdin_text.push('\n');
                    let Ok(message) = serde_json::from_str::<serde_json::Value>(&read) else { continue };
                    if message["type"] == "user" {
                        prompt_uuid = message["uuid"].as_str().unwrap_or("").to_string();
                        break;
                    }
                }
                record(&stdin_text);
            }
            Some(d) if d.get("$sleep").is_some() => std::thread::sleep(std::time::Duration::from_millis(d["$sleep"].as_u64().unwrap_or(0))),
            Some(d) if d.get("$stderr").is_some() => eprintln!("{}", d["$stderr"].as_str().unwrap_or("")),
            Some(d) if d.get("$exit").is_some() => std::process::exit(d["$exit"].as_i64().unwrap_or(0) as i32),
            Some(d) if d.get("$hang").is_some() => hang(),
            _ => {
                let line = line.replace("$PROMPT_UUID", &prompt_uuid);
                let _ = writeln!(stdout, "{line}");
                let _ = stdout.flush();
            }
        }
    }
}

/// `$hang`: waits until it is killed, or until whoever started it is gone (ACH-491). A test that ends
/// its engine host with SIGKILL (kill_on_drop, a panic's unwinding) leaves the host no way to stop its
/// engines, and a hanging fake lived on with init as its parent.
fn hang() -> ! {
    loop {
        #[cfg(unix)]
        {
            // Its parent is gone when it changed since main began, or when it is init already.
            // Not covered (ACH-498, Ivy's L2 on ACH-495): on Linux an orphan goes to the nearest
            // subreaper (PR_SET_CHILD_SUBREAPER: systemd --user, some container inits), not to pid 1.
            // A fake orphaned before main read its parent then takes the subreaper for its launcher
            // and waits until it is killed. Tests start the fake and read it at once, so this is an
            // edge we leave.
            let now = std::os::unix::process::parent_id();
            if Some(&now) != PARENT.get() || now == 1 {
                std::process::exit(0);
            }
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
}
