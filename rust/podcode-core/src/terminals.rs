//! Terminals (ACH-266, R7 of docs/rust-migration/PLAN.md): the shells behind the bottom terminal panel,
//! as server/terminals.ts ran them with node-pty, here with portable-pty (ConPTY on Windows).
//!
//! Each shell runs in a pseudo-terminal in its project's folder and outlives the page: its recent
//! output is kept, so a reloaded page, or a second window, attaches and sees the same screen. The
//! folder always comes from the project; a request names a project, never a path, a shell or an
//! environment. This module is the terminals themselves; families/terminals.rs serves them.

use bytes::Bytes;
use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use std::{
    collections::{HashMap, VecDeque},
    io::{Read, Write},
    path::Path,
    sync::{
        atomic::{AtomicU64, Ordering},
        mpsc as std_mpsc, Arc, Mutex,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::sync::{broadcast, mpsc, oneshot};

/// Output kept per terminal for pages that attach later, in bytes (about 1 MB, as server/terminals.ts).
pub const REPLAY_LIMIT: usize = 1_000_000;
/// A shell gets a hang-up first, like a closed terminal window; this long later, a kill.
#[cfg(unix)]
pub const KILL_GRACE: Duration = Duration::from_secs(3);
pub const MAX_PER_PROJECT: usize = 24;
/// Chunks of output a page may lag behind before the shell stops being read: up to 64 reads of at
/// most READ_CHUNK, the 4 MB high water server/terminals.ts paused at. It reads again as the page catches up.
const CLIENT_BACKLOG: usize = 64;
/// How long the exit waits for the shell's last output to be read, each time output last moved.
const EXIT_SETTLE: Duration = Duration::from_millis(300);
const READ_CHUNK: usize = 64 * 1024;
/// What an idle terminal's foreground process is called: a shell. Anything else is a running program.
#[cfg(unix)]
const SHELLS: &[&str] = &["sh", "bash", "zsh", "fish", "dash", "ksh", "mksh", "tcsh", "csh", "nu", "xonsh", "elvish", "pwsh"];
/// OSC 7's start: the folder a shell reports after each command.
const OSC7: &[u8] = b"\x1b]7;file://";

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TerminalInfo {
    pub id: String,
    pub project_id: String,
    pub cwd: String,
    pub shell: String,
    pub created_at: u64,
}

/// The project a terminal is for, as the TypeScript server knows it.
#[derive(Clone, Debug)]
pub struct Project {
    pub id: String,
    pub name: String,
    pub path: String,
}

/// What goes to one attached page.
#[derive(Debug, PartialEq)]
pub enum Out {
    /// The shell's output: a binary frame.
    Bytes(Bytes),
    /// A control message (the exit): a text frame.
    Text(String),
    /// The end of the socket.
    Close(u16, &'static str),
}

/// One attached page as the session holds it (ACH-307): its output channel, bounded by CLIENT_BACKLOG,
/// and the slot for its last frames (the exit, the close), which are never bounded or dropped.
struct Client {
    out: mpsc::Sender<Out>,
    last: oneshot::Sender<Vec<Out>>,
}

impl Client {
    /// The page's last frames. They reach it after every chunk already queued for it, in order, however
    /// far behind it is: its output channel closes once this sender and any in-flight copy are gone.
    fn finish(self, frames: Vec<Out>) {
        let _ = self.last.send(frames);
    }
}

/// What one page reads (ACH-307): the shell's output, at most CLIENT_BACKLOG chunks behind, then its
/// last frames. A slow page gets every frame in order; only output holds the shell's reading back.
pub struct Feed {
    out: mpsc::Receiver<Out>,
    last: oneshot::Receiver<Vec<Out>>,
    tail: VecDeque<Out>,
    out_done: bool,
    last_done: bool,
}

impl Feed {
    fn new(capacity: usize) -> (Client, Feed) {
        let (out_tx, out) = mpsc::channel(capacity);
        let (last_tx, last) = oneshot::channel();
        (Client { out: out_tx, last: last_tx }, Feed { out, last, tail: VecDeque::new(), out_done: false, last_done: false })
    }

    /// The next frame; None once the last frames are read (or the session dropped the page). Cancel-safe.
    pub async fn recv(&mut self) -> Option<Out> {
        loop {
            if let Some(frame) = self.tail.pop_front() {
                return Some(frame);
            }
            if !self.out_done {
                match self.out.recv().await {
                    Some(frame) => return Some(frame),
                    None => self.out_done = true,
                }
                continue;
            }
            if !self.last_done {
                let frames = (&mut self.last).await.unwrap_or_default();
                self.last_done = true;
                self.tail.extend(frames);
                continue;
            }
            return None;
        }
    }

    /// The next frame if one is ready, as mpsc's try_recv (the tests read pages without a runtime).
    #[cfg(test)]
    pub fn try_recv(&mut self) -> Result<Out, mpsc::error::TryRecvError> {
        use mpsc::error::TryRecvError;
        loop {
            if let Some(frame) = self.tail.pop_front() {
                return Ok(frame);
            }
            if !self.out_done {
                match self.out.try_recv() {
                    Ok(frame) => return Ok(frame),
                    Err(TryRecvError::Empty) => return Err(TryRecvError::Empty),
                    Err(TryRecvError::Disconnected) => self.out_done = true,
                }
                continue;
            }
            if !self.last_done {
                match self.last.try_recv() {
                    Ok(frames) => self.tail.extend(frames),
                    Err(oneshot::error::TryRecvError::Empty) => return Err(TryRecvError::Empty),
                    Err(oneshot::error::TryRecvError::Closed) => {}
                }
                self.last_done = true;
                continue;
            }
            return Err(TryRecvError::Disconnected);
        }
    }
}

/// A refusal, as the TypeScript server's HttpError: a status and `{ error }`.
#[derive(Debug, PartialEq)]
pub struct TermError {
    pub status: u16,
    pub message: String,
}

impl TermError {
    fn new(status: u16, message: impl Into<String>) -> Self {
        TermError { status, message: message.into() }
    }
}

struct State {
    replay: VecDeque<Bytes>,
    replay_len: usize,
    /// An incomplete UTF-8 sequence at the end of the last read, held for the next one.
    partial: Vec<u8>,
    /// The end of the last output, so an OSC 7 split across two reads still parses.
    tail: Vec<u8>,
    /// The shell's folder now, as it last reported it; where a split from it starts.
    cwd: String,
    clients: Vec<Client>,
    exited: bool,
    size: (u16, u16),
}

pub struct Session {
    pub info: TerminalInfo,
    master: Mutex<Box<dyn MasterPty + Send>>,
    /// Keystrokes go to a writer thread, so a shell that stops reading never blocks the server.
    input: Mutex<Option<std_mpsc::Sender<Vec<u8>>>>,
    #[cfg(unix)]
    pid: Option<u32>,
    #[cfg(not(unix))]
    killer: Mutex<Box<dyn portable_pty::ChildKiller + Send + Sync>>,
    state: Mutex<State>,
    /// Chunks of output passed to every attached page so far: the exit waits while this moves (ACH-307).
    delivered: AtomicU64,
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn new_id() -> String {
    let mut bytes = [0u8; 6];
    getrandom::fill(&mut bytes).expect("random bytes for a terminal id");
    format!("term_{}", bytes.iter().map(|b| format!("{b:02x}")).collect::<String>())
}

/// How many bytes at the end of `data` start a UTF-8 character that is not complete yet (0 to 3).
fn incomplete_tail(data: &[u8]) -> usize {
    for back in 1..=data.len().min(3) {
        let byte = data[data.len() - back];
        if byte & 0b1100_0000 == 0b1000_0000 {
            continue; // a continuation byte: look further back for the lead
        }
        let wants = if byte >= 0b1111_0000 { 4 } else if byte >= 0b1110_0000 { 3 } else if byte >= 0b1100_0000 { 2 } else { 1 };
        return if wants > back { back } else { 0 };
    }
    0
}

/// The latest folder an OSC 7 in `text` reports: `ESC ] 7 ; file://<host><path>` ended by BEL or by
/// ESC and a backslash, the path URL-decoded. A malformed escape is skipped, so the last good folder stays.
pub fn osc7_folder(text: &[u8]) -> Option<String> {
    let mut latest = None;
    let mut at = 0;
    while let Some(found) = find(&text[at..], OSC7) {
        let start = at + found + OSC7.len();
        at = start;
        let rest = &text[start..];
        let Some(slash) = rest.iter().position(|&b| b == b'/' || b == 0x07 || b == 0x1b) else { break };
        if rest[slash] != b'/' {
            continue;
        }
        let path = &rest[slash..];
        let Some(end) = path.iter().position(|&b| b == 0x07 || b == 0x1b) else { break };
        let ended = path[end] == 0x07 || path.get(end + 1) == Some(&b'\\');
        if !ended {
            continue;
        }
        if let Some(folder) = percent_decode(&path[..end]) {
            if folder.starts_with('/') {
                latest = Some(folder);
            }
        }
    }
    latest
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|w| w == needle)
}

/// decodeURIComponent: %XX escapes to bytes, which must make UTF-8; None for a malformed escape.
fn percent_decode(raw: &[u8]) -> Option<String> {
    let mut out = Vec::with_capacity(raw.len());
    let mut i = 0;
    while i < raw.len() {
        if raw[i] == b'%' {
            let hex = raw.get(i + 1..i + 3)?;
            let value = u8::from_str_radix(std::str::from_utf8(hex).ok()?, 16).ok()?;
            out.push(value);
            i += 3;
        } else {
            out.push(raw[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

#[cfg(unix)]
fn is_executable(file: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    file.is_absolute() && std::fs::metadata(file).map(|m| m.is_file() && m.permissions().mode() & 0o111 != 0).unwrap_or(false)
}

#[cfg(unix)]
fn account_shell() -> Option<String> {
    // getpwuid_r: the account's login shell, as os.userInfo().shell gives it.
    let mut buf = vec![0 as libc::c_char; 4096];
    let mut pwd: libc::passwd = unsafe { std::mem::zeroed() };
    let mut result: *mut libc::passwd = std::ptr::null_mut();
    let rc = unsafe { libc::getpwuid_r(libc::getuid(), &mut pwd, buf.as_mut_ptr(), buf.len(), &mut result) };
    if rc != 0 || result.is_null() || pwd.pw_shell.is_null() {
        return None;
    }
    let shell = unsafe { std::ffi::CStr::from_ptr(pwd.pw_shell) };
    shell.to_str().ok().map(str::to_string)
}

/// The user's login shell: $SHELL, else the account's shell, else zsh, bash or sh. On Windows, %COMSPEC%.
pub fn default_shell() -> String {
    #[cfg(unix)]
    {
        let candidates = [std::env::var("SHELL").ok(), account_shell(), Some("/bin/zsh".into()), Some("/bin/bash".into()), Some("/bin/sh".into())];
        candidates.into_iter().flatten().find(|s| is_executable(Path::new(s))).unwrap_or_else(|| "/bin/sh".into())
    }
    #[cfg(not(unix))]
    {
        std::env::var("COMSPEC").unwrap_or_else(|_| "cmd.exe".into())
    }
}

/// Variables that describe the terminal or tool PodCode itself was started from (a shell that inherited
/// them would believe it runs inside iTerm, tmux, VS Code or Ghostty.app, or under npm), and the
/// contract key, which no child may inherit (tests/contract/README.md).
pub fn inherited(name: &str) -> bool {
    const PREFIXES: &[&str] = &["ELECTRON_", "npm_", "GHOSTTY_", "ITERM_", "KITTY_", "WEZTERM_", "VSCODE_", "ALACRITTY_", "TERM_PROGRAM", "LC_TERMINAL", "PODCODE_CONTRACT"];
    const NAMES: &[&str] = &["TERM", "TERMINFO", "COLORTERM", "TERM_SESSION_ID", "TMUX", "TMUX_PANE", "STY", "INIT_CWD", "PWD", "OLDPWD", "SHLVL"];
    PREFIXES.iter().any(|p| name.starts_with(p)) || NAMES.contains(&name)
}

/// The environment a new shell starts with: this process's own, minus the terminal it came from.
pub fn shell_env(cwd: &str, from: impl Iterator<Item = (String, String)>) -> Vec<(String, String)> {
    let mut env: Vec<(String, String)> = from.filter(|(k, _)| !inherited(k)).collect();
    let has = |env: &Vec<(String, String)>, k: &str| env.iter().any(|(name, _)| name == k);
    let no_locale = !has(&env, "LANG") && !has(&env, "LC_ALL") && !has(&env, "LC_CTYPE");
    env.push(("TERM".into(), "xterm-256color".into()));
    env.push(("COLORTERM".into(), "truecolor".into()));
    env.push(("TERM_PROGRAM".into(), "PodCode".into()));
    env.push(("PWD".into(), cwd.into()));
    // An app opened from the Finder has no locale; without one, shells mangle UTF-8 and prompts.
    if no_locale {
        env.push(("LANG".into(), "en_US.UTF-8".into()));
    }
    env
}

/// A JSON number clamped to whole values in [min, max]; `fallback` when it is not a number.
pub fn clamp_int(value: Option<&serde_json::Value>, min: i64, max: i64, fallback: i64) -> i64 {
    match value.and_then(serde_json::Value::as_f64) {
        Some(n) if n.is_finite() => (n.floor() as i64).clamp(min, max),
        _ => fallback,
    }
}

#[cfg(target_os = "macos")]
fn process_name(pid: i32) -> Option<String> {
    let mut buf = [0u8; 256];
    let len = unsafe { libc::proc_name(pid, buf.as_mut_ptr().cast(), buf.len() as u32) };
    (len > 0).then(|| String::from_utf8_lossy(&buf[..len as usize]).into_owned())
}

#[cfg(target_os = "linux")]
fn process_name(pid: i32) -> Option<String> {
    // As node-pty: the first word of the command line, else the kernel's short name.
    let cmdline = std::fs::read(format!("/proc/{pid}/cmdline")).ok()?;
    let first = cmdline.split(|&b| b == 0).next().filter(|s| !s.is_empty()).map(|s| String::from_utf8_lossy(s).into_owned());
    first.or_else(|| std::fs::read_to_string(format!("/proc/{pid}/comm")).ok().map(|s| s.trim().to_string()))
}

#[cfg(all(unix, not(any(target_os = "macos", target_os = "linux"))))]
fn process_name(_pid: i32) -> Option<String> {
    None
}

impl Session {
    /// Keep the newest output for later attaches, and pass it to every page attached now. Runs on the
    /// reader thread; a page that lags far behind holds the reading back (its channel is full).
    fn push(&self, chunk: &[u8]) {
        let (bytes, clients) = {
            let mut state = self.state.lock().unwrap();
            let mut data = std::mem::take(&mut state.partial);
            data.extend_from_slice(chunk);
            let keep = incomplete_tail(&data);
            state.partial = data.split_off(data.len() - keep);
            if data.is_empty() {
                return;
            }
            self.track_cwd(&mut state, &data);
            let bytes = Bytes::from(data);
            state.replay_len += bytes.len();
            state.replay.push_back(bytes.clone());
            while state.replay_len > REPLAY_LIMIT && state.replay.len() > 1 {
                let old = state.replay.pop_front().unwrap();
                state.replay_len -= old.len();
            }
            (bytes, state.clients.iter().map(|c| c.out.clone()).collect::<Vec<_>>())
        };
        let mut gone = false;
        for client in &clients {
            gone |= client.blocking_send(Out::Bytes(bytes.clone())).is_err();
        }
        drop(clients);
        // Progress, for the exit to wait on while a slow page still takes output (ACH-307).
        self.delivered.fetch_add(1, Ordering::Relaxed);
        if gone {
            self.state.lock().unwrap().clients.retain(|c| !c.out.is_closed());
        }
    }

    fn track_cwd(&self, state: &mut State, data: &[u8]) {
        let mut text = std::mem::take(&mut state.tail);
        text.extend_from_slice(data);
        let has = find(&text, b"\x1b]7;").is_some();
        let folder = if has { osc7_folder(&text) } else { None };
        let cut = text.len().saturating_sub(1024);
        state.tail = text.split_off(cut);
        if let Some(folder) = folder {
            state.cwd = folder;
        }
    }

    /// The program in the foreground when it is not the shell itself, such as "npm" or "vim".
    /// None on Windows: a console has no foreground process group to ask.
    pub fn running_program(&self) -> Option<String> {
        if self.state.lock().unwrap().exited {
            return None;
        }
        #[cfg(unix)]
        {
            let leader = self.master.lock().unwrap().process_group_leader()?;
            let name = process_name(leader)?;
            let base = Path::new(&name).file_name()?.to_string_lossy().trim_start_matches('-').to_string();
            (!base.is_empty() && !SHELLS.contains(&base.as_str()) && base != self.info.shell).then_some(base)
        }
        #[cfg(not(unix))]
        None
    }

    /// The folder the shell last reported.
    pub fn cwd(&self) -> String {
        self.state.lock().unwrap().cwd.clone()
    }

    /// Keystrokes from a page.
    pub fn write(&self, bytes: Vec<u8>) {
        if let Some(input) = self.input.lock().unwrap().as_ref() {
            let _ = input.send(bytes);
        }
    }

    /// A page's resize; the last one wins. Out-of-range sizes are ignored, as are unchanged ones.
    pub fn resize(&self, cols: Option<&serde_json::Value>, rows: Option<&serde_json::Value>) {
        let cols = clamp_int(cols, 2, 1000, 0) as u16;
        let rows = clamp_int(rows, 1, 500, 0) as u16;
        let mut state = self.state.lock().unwrap();
        if cols == 0 || rows == 0 || state.exited || state.size == (cols, rows) {
            return;
        }
        state.size = (cols, rows);
        let _ = self.master.lock().unwrap().resize(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 });
    }

    /// Hang the shell up, and kill it if it ignores that for KILL_GRACE.
    fn hang_up(self: &Arc<Self>) {
        self.input.lock().unwrap().take();
        #[cfg(unix)]
        {
            let Some(pid) = self.pid else { return };
            if unsafe { libc::kill(pid as i32, libc::SIGHUP) } != 0 {
                return; // already gone
            }
            let session = self.clone();
            std::thread::spawn(move || {
                std::thread::sleep(KILL_GRACE);
                if !session.state.lock().unwrap().exited {
                    unsafe { libc::kill(pid as i32, libc::SIGKILL) };
                }
            });
        }
        #[cfg(not(unix))]
        {
            // ConPTY: no hang-up to send; the console's process is ended.
            let _ = self.killer.lock().unwrap().kill();
        }
    }
}

type Listener = Box<dyn Fn(&[TerminalInfo]) + Send + Sync>;

/// Every terminal, by id. `changes` carries the list after each open and end, as do the listeners.
pub struct Terminals {
    sessions: Mutex<HashMap<String, Arc<Session>>>,
    pub changes: broadcast::Sender<Vec<TerminalInfo>>,
    listeners: Mutex<Vec<Listener>>,
}

impl Default for Terminals {
    fn default() -> Self {
        Terminals { sessions: Mutex::new(HashMap::new()), changes: broadcast::channel(64).0, listeners: Mutex::new(Vec::new()) }
    }
}

impl Terminals {
    pub fn list(&self) -> Vec<TerminalInfo> {
        let mut list: Vec<TerminalInfo> = self.sessions.lock().unwrap().values().map(|s| s.info.clone()).collect();
        list.sort_by(|a, b| a.created_at.cmp(&b.created_at).then_with(|| a.id.cmp(&b.id)));
        list
    }

    pub fn get(&self, id: &str) -> Option<Arc<Session>> {
        self.sessions.lock().unwrap().get(id).cloned()
    }

    fn changed(&self) {
        let list = self.list();
        for listener in self.listeners.lock().unwrap().iter() {
            listener(&list);
        }
        let _ = self.changes.send(list);
    }

    /// Called with the full list whenever a terminal opens or ends.
    pub fn on_change(&self, listener: impl Fn(&[TerminalInfo]) + Send + Sync + 'static) {
        self.listeners.lock().unwrap().push(Box::new(listener));
    }

    /// Start a login shell in the project's folder. `from` names a terminal of the same project to
    /// split: the new shell starts in the folder that one is in now, as in Ghostty.
    pub fn create(self: &Arc<Self>, project: &Project, cols: Option<&serde_json::Value>, rows: Option<&serde_json::Value>, from: Option<&str>) -> Result<TerminalInfo, TermError> {
        if !Path::new(&project.path).is_dir() {
            return Err(TermError::new(409, format!("The project folder is missing: {}.", project.path)));
        }
        let open = self.sessions.lock().unwrap().values().filter(|s| s.info.project_id == project.id).count();
        if open >= MAX_PER_PROJECT {
            return Err(TermError::new(409, format!("{} already has {open} terminals. Close one first.", project.name)));
        }
        let source = from.and_then(|id| self.get(id)).filter(|s| s.info.project_id == project.id).map(|s| s.cwd());
        let cwd = source.filter(|dir| Path::new(dir).is_dir()).unwrap_or_else(|| project.path.clone());

        let shell = default_shell();
        let cols = clamp_int(cols, 2, 1000, 80) as u16;
        let rows = clamp_int(rows, 1, 500, 24) as u16;
        let failed = |err: &dyn std::fmt::Display| TermError::new(500, format!("Could not start {shell}: {err}"));
        let pair = native_pty_system().openpty(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 }).map_err(|e| failed(&e))?;
        let mut command = CommandBuilder::new(&shell);
        #[cfg(unix)]
        command.arg("-l");
        command.cwd(&cwd);
        command.env_clear();
        for (key, value) in shell_env(&cwd, std::env::vars()) {
            command.env(key, value);
        }
        let mut child = pair.slave.spawn_command(command).map_err(|e| failed(&e))?;
        // The master sees the end of output once the shell (and anything holding its terminal) is gone.
        drop(pair.slave);
        let reader = pair.master.try_clone_reader().map_err(|e| failed(&e))?;
        let mut writer = pair.master.take_writer().map_err(|e| failed(&e))?;
        let (input, keystrokes) = std_mpsc::channel::<Vec<u8>>();
        std::thread::spawn(move || {
            while let Ok(bytes) = keystrokes.recv() {
                if writer.write_all(&bytes).and_then(|_| writer.flush()).is_err() {
                    break;
                }
            }
        });

        let info = TerminalInfo {
            id: new_id(),
            project_id: project.id.clone(),
            cwd: cwd.clone(),
            shell: Path::new(&shell).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or(shell.clone()),
            created_at: now_ms(),
        };
        let session = Arc::new(Session {
            info: info.clone(),
            #[cfg(unix)]
            pid: child.process_id(),
            #[cfg(not(unix))]
            killer: Mutex::new(child.clone_killer()),
            master: Mutex::new(pair.master),
            input: Mutex::new(Some(input)),
            state: Mutex::new(State { replay: VecDeque::new(), replay_len: 0, partial: Vec::new(), tail: Vec::new(), cwd, clients: Vec::new(), exited: false, size: (cols, rows) }),
            delivered: AtomicU64::new(0),
        });
        self.sessions.lock().unwrap().insert(info.id.clone(), session.clone());

        let (read_done, reading) = std_mpsc::channel::<()>();
        let reading_session = session.clone();
        std::thread::spawn(move || {
            let mut reader = reader;
            let mut buf = vec![0u8; READ_CHUNK];
            // Windows (ACH-382): portable-pty opens ConPTY with PSEUDOCONSOLE_INHERIT_CURSOR, so the console
            // asks for the cursor (ESC[6n) and holds the shell until it is answered. node-pty (TS) opens it
            // without that flag, so its shell starts at once, with or without a page. The core answers that
            // one start-up query itself and never shows it to a page, whose xterm would answer it twice.
            let mut startup: Option<Vec<u8>> = cfg!(windows).then(Vec::new);
            loop {
                match reader.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => match startup.as_mut() {
                        None => reading_session.push(&buf[..n]),
                        Some(early) => match startup_query(early, &buf[..n]) {
                            Startup::Wait => {}
                            Startup::Done { output, answered } => {
                                startup = None;
                                if answered { reading_session.write(CURSOR_AT_START.to_vec()); }
                                if !output.is_empty() { reading_session.push(&output); }
                            }
                        },
                    },
                }
            }
            if let Some(early) = startup.filter(|e| !e.is_empty()) { reading_session.push(&early); }
            let _ = read_done.send(());
        });
        let terminals = self.clone();
        let exiting = session.clone();
        std::thread::spawn(move || {
            let (exit_code, signal) = wait_for(&mut child, exiting.as_ref());
            // The last output goes before the exit, unless something else keeps the terminal open. A page
            // still taking it slowly keeps the wait going while output moves (ACH-307); a reader that
            // stalls for EXIT_SETTLE (a background job holding the terminal, a page that stopped reading)
            // does not, and the page's queued output still comes before its exit frames.
            let mut moved = exiting.delivered.load(Ordering::Relaxed);
            while let Err(std_mpsc::RecvTimeoutError::Timeout) = reading.recv_timeout(EXIT_SETTLE) {
                let now = exiting.delivered.load(Ordering::Relaxed);
                if now == moved {
                    break;
                }
                moved = now;
            }
            terminals.exited(&exiting, exit_code, signal);
        });
        self.changed();
        Ok(info)
    }

    fn exited(&self, session: &Arc<Session>, exit_code: i64, signal: Option<i32>) {
        let clients = {
            let mut state = session.state.lock().unwrap();
            state.exited = true;
            std::mem::take(&mut state.clients)
        };
        session.input.lock().unwrap().take();
        let mut message = serde_json::json!({ "type": "exit", "exitCode": exit_code });
        if let Some(signal) = signal {
            message["signal"] = signal.into();
        }
        for client in clients {
            client.finish(vec![Out::Text(message.to_string()), Out::Close(1000, "exited")]);
        }
        let mut sessions = self.sessions.lock().unwrap();
        if sessions.get(&session.info.id).is_some_and(|s| Arc::ptr_eq(s, session)) {
            sessions.remove(&session.info.id);
            drop(sessions);
            self.changed();
        }
    }

    /// A page attaches: it gets the kept output, then live output. None for no such terminal.
    pub fn attach(&self, id: &str) -> Option<(Arc<Session>, Feed)> {
        let session = self.get(id)?;
        let (client, feed) = Feed::new(CLIENT_BACKLOG);
        {
            let mut state = session.state.lock().unwrap();
            if state.exited {
                return None;
            }
            if !state.replay.is_empty() {
                let all: Vec<u8> = state.replay.iter().flat_map(|b| b.iter().copied()).collect();
                let all = Bytes::from(all);
                state.replay = VecDeque::from([all.clone()]);
                let _ = client.out.try_send(Out::Bytes(all));
            }
            state.clients.push(client);
        }
        Some((session, feed))
    }

    /// Of these terminals, the ones running a program, with its name: closing them would stop it.
    pub fn busy<'a>(&self, ids: impl Iterator<Item = &'a str>) -> serde_json::Map<String, serde_json::Value> {
        let mut running = serde_json::Map::new();
        for id in ids {
            if let Some(program) = self.get(id).and_then(|s| s.running_program()) {
                running.insert(id.to_string(), program.into());
            }
        }
        running
    }

    /// End a terminal: hang up its shell, and kill it if it ignores that.
    pub fn close(&self, id: &str) -> Result<(), TermError> {
        let session = self.sessions.lock().unwrap().remove(id).ok_or_else(|| TermError::new(404, "No terminal with that id."))?;
        end(&session);
        self.changed();
        Ok(())
    }

    /// End every terminal of a project, when it is removed.
    pub fn close_project(&self, project_id: &str) {
        let doomed: Vec<Arc<Session>> = {
            let mut sessions = self.sessions.lock().unwrap();
            let ids: Vec<String> = sessions.values().filter(|s| s.info.project_id == project_id).map(|s| s.info.id.clone()).collect();
            ids.iter().filter_map(|id| sessions.remove(id)).collect()
        };
        for session in &doomed {
            end(session);
        }
        if !doomed.is_empty() {
            self.changed();
        }
    }
}

fn end(session: &Arc<Session>) {
    let (clients, exited) = {
        let mut state = session.state.lock().unwrap();
        (std::mem::take(&mut state.clients), state.exited)
    };
    for client in clients {
        client.finish(vec![Out::Close(1000, "closed")]);
    }
    if !exited {
        session.hang_up();
    }
}

/// Waits for the shell to end: its exit code, or the signal that ended it (exit code 0 then, as node-pty).
#[cfg(unix)]
fn wait_for(child: &mut Box<dyn portable_pty::Child + Send + Sync>, session: &Session) -> (i64, Option<i32>) {
    let Some(pid) = session.pid else {
        return child.wait().map(|s| (s.exit_code() as i64, None)).unwrap_or((0, None));
    };
    let mut status: libc::c_int = 0;
    loop {
        let rc = unsafe { libc::waitpid(pid as i32, &mut status, 0) };
        if rc == -1 && std::io::Error::last_os_error().kind() == std::io::ErrorKind::Interrupted {
            continue;
        }
        if rc == -1 {
            return (0, None);
        }
        break;
    }
    if libc::WIFEXITED(status) {
        (libc::WEXITSTATUS(status) as i64, None)
    } else if libc::WIFSIGNALED(status) {
        (0, Some(libc::WTERMSIG(status)))
    } else {
        (0, None)
    }
}

#[cfg(not(unix))]
fn wait_for(child: &mut Box<dyn portable_pty::Child + Send + Sync>, _session: &Session) -> (i64, Option<i32>) {
    child.wait().map(|s| (s.exit_code() as i64, None)).unwrap_or((0, None))
}

/// ConPTY's start-up cursor query (Device Status Report 6).
const CURSOR_QUERY: &[u8] = b"\x1b[6n";
/// Its answer for a fresh console: the cursor at row 1, column 1.
const CURSOR_AT_START: &[u8] = b"\x1b[1;1R";

/// What the start of a terminal's output became.
#[derive(Debug, PartialEq)]
enum Startup {
    /// The output so far ends in part of the query: wait for the next read.
    Wait,
    /// Decided: the output to show (the query taken out), and whether the query must be answered.
    Done { output: Vec<u8>, answered: bool },
}

/// How much start-up output is held back waiting for the query: past it, the output is shown as it is.
const STARTUP_HOLD: usize = 256;

/// The first output, as far as ConPTY's start-up cursor query goes (ACH-382): taken out and answered when
/// it is there; held back while the output so far ends in a piece of it, or is still only escape
/// sequences (ConPTY's mode settings can come in a read of their own before the query, ACH-390), up to
/// STARTUP_HOLD bytes; else shown as it is.
fn startup_query(early: &mut Vec<u8>, chunk: &[u8]) -> Startup {
    early.extend_from_slice(chunk);
    if let Some(at) = early.windows(CURSOR_QUERY.len()).position(|w| w == CURSOR_QUERY) {
        let mut output = std::mem::take(early);
        output.drain(at..at + CURSOR_QUERY.len());
        return Startup::Done { output, answered: true };
    }
    let partial = (1..CURSOR_QUERY.len()).any(|n| early.ends_with(&CURSOR_QUERY[..n]));
    if (partial || only_escapes(early)) && early.len() < STARTUP_HOLD { return Startup::Wait; }
    Startup::Done { output: std::mem::take(early), answered: false }
}

/// Whether the bytes are only escape sequences, the last one perhaps cut short by the read: CSI
/// (ESC [ parameters, intermediates, a final byte), OSC (ESC ] up to BEL or ESC \), or ESC with
/// intermediates and a final byte (ESC 7, ESC ( B). Any text, or a byte no sequence takes, is not.
fn only_escapes(bytes: &[u8]) -> bool {
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != 0x1b { return false; }
        match bytes.get(i + 1) {
            None => return true,
            Some(b'[') => {
                let mut j = i + 2;
                while bytes.get(j).is_some_and(|b| (0x20..=0x3f).contains(b)) { j += 1; }
                match bytes.get(j) {
                    None => return true,
                    Some(b) if (0x40..=0x7e).contains(b) => i = j + 1,
                    Some(_) => return false,
                }
            }
            Some(b']') => {
                let Some(k) = bytes[i + 2..].iter().position(|&b| b == 0x07 || b == 0x1b) else { return true };
                let end = i + 2 + k;
                match (bytes[end], bytes.get(end + 1)) {
                    (0x07, _) => i = end + 1,
                    (_, None) => return true,
                    (_, Some(b'\\')) => i = end + 2,
                    (_, Some(_)) => return false,
                }
            }
            Some(_) => {
                let mut j = i + 1;
                while bytes.get(j).is_some_and(|b| (0x20..=0x2f).contains(b)) { j += 1; }
                match bytes.get(j) {
                    None => return true,
                    Some(b) if (0x30..=0x7e).contains(b) => i = j + 1,
                    Some(_) => return false,
                }
            }
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utf8_tails_are_held_until_complete() {
        assert_eq!(incomplete_tail(b"abc"), 0);
        assert_eq!(incomplete_tail("é".as_bytes()), 0);
        assert_eq!(incomplete_tail(&"é".as_bytes()[..1]), 1);
        assert_eq!(incomplete_tail(&"€".as_bytes()[..2]), 2);
        assert_eq!(incomplete_tail(&"😀".as_bytes()[..3]), 3);
        assert_eq!(incomplete_tail("😀".as_bytes()), 0);
        assert_eq!(incomplete_tail(b"\x80\x80\x80"), 0, "stray continuation bytes are not held");
    }

    #[test]
    fn osc7_reports_the_latest_folder_with_either_ending() {
        assert_eq!(osc7_folder(b"x\x1b]7;file://host/a/sub%20dir\x1b\\y").as_deref(), Some("/a/sub dir"));
        assert_eq!(osc7_folder(b"\x1b]7;file://h/one\x07 \x1b]7;file:///two\x07").as_deref(), Some("/two"));
        assert_eq!(osc7_folder(b"\x1b]7;file://h/caf%C3%A9\x07").as_deref(), Some("/café"));
        assert_eq!(osc7_folder(b"\x1b]7;file://h/bad%ZZ\x07").as_deref(), None, "a malformed escape keeps the last good folder");
        assert_eq!(osc7_folder(b"\x1b]7;file://h/unended"), None);
        assert_eq!(osc7_folder(b"no escape"), None);
    }

    /// tests/terminals.test.ts:271-295 (R14 final, ACH-556): the original's own environment, name for
    /// name: started from Ghostty inside tmux under Electron and npm, with no locale set.
    #[test]
    fn a_new_shell_does_not_inherit_the_terminal_podcode_was_started_from() {
        let from = [
            ("TERM", "xterm-ghostty"), ("TERM_PROGRAM", "ghostty"), ("TERM_PROGRAM_VERSION", "1.2"), ("GHOSTTY_RESOURCES_DIR", "/x"),
            ("TMUX", "/tmp/tmux"), ("ELECTRON_RUN_AS_NODE", "1"), ("npm_config_prefix", "/y"), ("ITERM_SESSION_ID", "z"), ("HOME_KEEP", "kept"),
        ];
        let env = shell_env("/work/here", from.iter().map(|(k, v)| (k.to_string(), v.to_string())));
        let get = |k: &str| env.iter().find(|(name, _)| name == k).map(|(_, v)| v.as_str());
        assert_eq!(get("TERM"), Some("xterm-256color"));
        assert_eq!(get("COLORTERM"), Some("truecolor"));
        assert_eq!(get("TERM_PROGRAM"), Some("PodCode"));
        assert_eq!(get("PWD"), Some("/work/here"));
        assert_eq!(get("LANG"), Some("en_US.UTF-8"));
        assert_eq!(get("HOME_KEEP"), Some("kept"));
        for gone in ["TERM_PROGRAM_VERSION", "GHOSTTY_RESOURCES_DIR", "TMUX", "ELECTRON_RUN_AS_NODE", "npm_config_prefix", "ITERM_SESSION_ID"] {
            assert_eq!(get(gone), None, "{gone}");
        }
    }

    #[test]
    fn a_shell_inherits_nothing_of_the_terminal_podcode_came_from() {
        let from = [("PATH", "/bin"), ("TERM", "screen"), ("TERM_PROGRAM", "iTerm.app"), ("TERM_PROGRAM_VERSION", "3"), ("TMUX", "x"), ("npm_config_x", "1"), ("VSCODE_PID", "1"), ("PODCODE_CONTRACT", "1"), ("PODCODE_CONTRACT_KEY", "k"), ("PODCODE_HOME", "/d"), ("LC_TERMINAL", "iTerm2")];
        let env = shell_env("/p", from.iter().map(|(k, v)| (k.to_string(), v.to_string())));
        let get = |k: &str| env.iter().find(|(name, _)| name == k).map(|(_, v)| v.as_str());
        assert_eq!(get("PATH"), Some("/bin"));
        assert_eq!(get("PODCODE_HOME"), Some("/d"));
        assert_eq!(get("TERM"), Some("xterm-256color"));
        assert_eq!(get("COLORTERM"), Some("truecolor"));
        assert_eq!(get("TERM_PROGRAM"), Some("PodCode"));
        assert_eq!(get("PWD"), Some("/p"));
        assert_eq!(get("LANG"), Some("en_US.UTF-8"));
        for gone in ["TERM_PROGRAM_VERSION", "TMUX", "npm_config_x", "VSCODE_PID", "PODCODE_CONTRACT", "PODCODE_CONTRACT_KEY", "LC_TERMINAL"] {
            assert_eq!(get(gone), None, "{gone}");
        }
        assert_eq!(env.iter().filter(|(k, _)| k == "TERM").count(), 1);
        let with_locale = shell_env("/p", [("LC_ALL".to_string(), "C".to_string())].into_iter());
        assert!(!with_locale.iter().any(|(k, _)| k == "LANG"), "a locale already set is kept");
    }

    #[test]
    fn sizes_are_whole_numbers_in_range() {
        let n = |v: serde_json::Value| clamp_int(Some(&v), 2, 1000, 80);
        assert_eq!(n(serde_json::json!(90)), 90);
        assert_eq!(n(serde_json::json!(90.7)), 90);
        assert_eq!(n(serde_json::json!(1)), 2);
        assert_eq!(n(serde_json::json!(5000)), 1000);
        assert_eq!(n(serde_json::json!("90")), 80, "a string is not a number");
        assert_eq!(clamp_int(None, 2, 1000, 80), 80);
    }

    fn project(dir: &Path) -> Project {
        Project { id: "p1".into(), name: "Alpha".into(), path: dir.to_string_lossy().into_owned() }
    }

    fn temp_dir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("podcode-term-{name}-{}", new_id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    // ACH-307: the last frames come after everything queued, in order, however far behind the page is.
    #[test]
    fn a_page_far_behind_gets_its_queued_output_then_its_last_frames_in_order() {
        let (client, mut feed) = Feed::new(4);
        for n in 0..4u8 {
            client.out.try_send(Out::Bytes(Bytes::from(vec![n]))).unwrap();
        }
        // The page is CLIENT_BACKLOG behind: the old try_send of the exit was dropped here.
        assert!(client.out.try_send(Out::Text("dropped".into())).is_err());
        // A copy still in the reader's hands delivers once there is room, still before the last frames.
        let in_flight = client.out.clone();
        client.finish(vec![Out::Text(r#"{"type":"exit","exitCode":0}"#.into()), Out::Close(1000, "exited")]);
        assert_eq!(feed.try_recv().unwrap(), Out::Bytes(Bytes::from(vec![0])));
        in_flight.try_send(Out::Bytes(Bytes::from(vec![4]))).unwrap();
        drop(in_flight);
        let mut rest = Vec::new();
        while let Ok(frame) = feed.try_recv() {
            rest.push(frame);
        }
        assert_eq!(rest, vec![
            Out::Bytes(Bytes::from(vec![1])),
            Out::Bytes(Bytes::from(vec![2])),
            Out::Bytes(Bytes::from(vec![3])),
            Out::Bytes(Bytes::from(vec![4])),
            Out::Text(r#"{"type":"exit","exitCode":0}"#.into()),
            Out::Close(1000, "exited"),
        ]);
        assert_eq!(feed.try_recv(), Err(mpsc::error::TryRecvError::Disconnected));
    }

    #[test]
    fn the_socket_side_reads_the_same_order_and_a_page_dropped_without_last_frames_just_ends() {
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        runtime.block_on(async {
            let (client, mut feed) = Feed::new(2);
            client.out.try_send(Out::Bytes(Bytes::from_static(b"a"))).unwrap();
            client.out.try_send(Out::Bytes(Bytes::from_static(b"b"))).unwrap();
            client.finish(vec![Out::Close(1000, "closed")]);
            let mut got = Vec::new();
            while let Some(frame) = feed.recv().await {
                got.push(frame);
            }
            assert_eq!(got, vec![Out::Bytes(Bytes::from_static(b"a")), Out::Bytes(Bytes::from_static(b"b")), Out::Close(1000, "closed")]);
            // A page the session forgets (a client dropped unfinished) ends, with nothing more.
            let (client, mut feed) = Feed::new(2);
            drop(client);
            assert_eq!(feed.recv().await, None);
        });
    }

    // ACH-307: a page reading slowly through more than CLIENT_BACKLOG chunks still gets every byte,
    // then the exit frame and the close, never an abnormal end.
    #[cfg(unix)]
    #[test]
    fn a_slow_page_gets_every_byte_then_the_exit_frame() {
        std::env::set_var("SHELL", "/bin/sh");
        let dir = temp_dir("slow");
        let terminals = Arc::new(Terminals::default());
        let info = terminals.create(&project(&dir), None, None, None).unwrap();
        let (session, mut rx) = terminals.attach(&info.id).unwrap();
        // 300 kB of 'Q' (octal 121, so the echoed command has none), then exit 7.
        const SIZE: usize = 300_000;
        session.write(format!("head -c {SIZE} /dev/zero | tr '\\000' '\\121'; exit 7\r").into_bytes());
        // The page falls far behind: its channel fills and the shell's output waits.
        std::thread::sleep(Duration::from_millis(500));
        let until = std::time::Instant::now() + Duration::from_secs(30);
        let (mut q, mut chunks, mut last) = (0usize, 0usize, Vec::new());
        loop {
            assert!(std::time::Instant::now() < until, "no exit after {chunks} chunks, {q} bytes: {last:?}");
            match rx.try_recv() {
                Ok(Out::Bytes(b)) => {
                    q += b.iter().filter(|&&c| c == b'Q').count();
                    chunks += 1;
                    // Slow: a chunk at a time, with a pause.
                    std::thread::sleep(Duration::from_millis(1));
                }
                Ok(other) => last.push(other),
                Err(mpsc::error::TryRecvError::Empty) => std::thread::sleep(Duration::from_millis(5)),
                Err(mpsc::error::TryRecvError::Disconnected) => break,
            }
        }
        assert!(chunks > CLIENT_BACKLOG, "the page was never far behind: {chunks} chunks");
        assert_eq!(q, SIZE, "every byte of output, before the exit");
        assert_eq!(last, vec![Out::Text(r#"{"type":"exit","exitCode":7}"#.into()), Out::Close(1000, "exited")]);
        let _ = std::fs::remove_dir_all(dir);
    }

    // ACH-307: ConPTY runs, not only compiles: cmd.exe in its folder, its output, and its exit frames.
    #[cfg(windows)]
    #[test]
    fn a_windows_shell_runs_in_its_folder_and_reports_its_exit() {
        let dir = temp_dir("win");
        let terminals = Arc::new(Terminals::default());
        let info = terminals.create(&project(&dir), None, None, None).unwrap();
        assert!(info.shell.to_ascii_lowercase().contains("cmd"), "{}", info.shell);
        let (session, mut rx) = terminals.attach(&info.id).unwrap();
        session.write(b"echo ready-%CD%\r\n".to_vec());
        let mut seen = String::new();
        wait_for_output(&mut rx, &mut seen, "ready-");
        // The start-up cursor query was answered by the core and never reached the page (ACH-382).
        assert!(!seen.contains("\u{1b}[6n"), "the page saw ConPTY's cursor query: {seen:?}");
        session.write(b"exit 3\r\n".to_vec());
        let until = std::time::Instant::now() + Duration::from_secs(20);
        let mut controls = Vec::new();
        while !controls.iter().any(|o| matches!(o, Out::Close(..))) {
            assert!(std::time::Instant::now() < until, "no exit: {controls:?}; output: {seen:?}");
            match rx.try_recv() {
                Ok(Out::Bytes(b)) => seen.push_str(&String::from_utf8_lossy(&b)),
                Ok(other) => controls.push(other),
                Err(_) => std::thread::sleep(Duration::from_millis(10)),
            }
        }
        assert_eq!(controls, vec![Out::Text(r#"{"type":"exit","exitCode":3}"#.into()), Out::Close(1000, "exited")]);
        assert!(terminals.list().is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }

    /// Reads a page's channel until the output matches, or fails after a few seconds.
    fn wait_for_output(rx: &mut Feed, seen: &mut String, want: &str) {
        let until = std::time::Instant::now() + Duration::from_secs(8);
        while !seen.contains(want) {
            assert!(std::time::Instant::now() < until, "timed out waiting for {want:?}; output so far: {seen:?}");
            match rx.try_recv() {
                Ok(Out::Bytes(b)) => seen.push_str(&String::from_utf8_lossy(&b)),
                Ok(_) => {}
                Err(_) => std::thread::sleep(Duration::from_millis(10)),
            }
        }
    }

    /// ACH-382: ConPTY's start-up cursor query is taken out and answered; other output passes as it is.
    #[test]
    fn the_start_up_cursor_query_is_answered_and_hidden() {
        let done = |output: &[u8], answered: bool| Startup::Done { output: output.to_vec(), answered };
        let mut early = Vec::new();
        assert_eq!(startup_query(&mut early, b"\x1b[?9001h\x1b[6n\x1b[?25l"), done(b"\x1b[?9001h\x1b[?25l", true));
        // Split across reads: held while the output ends in a piece of the query.
        let mut early = Vec::new();
        assert_eq!(startup_query(&mut early, b"\x1b[?1004h\x1b["), Startup::Wait);
        assert_eq!(startup_query(&mut early, b"6nMicrosoft"), done(b"\x1b[?1004hMicrosoft", true));
        // No query (Unix, or a console without it): shown at once, nothing answered.
        let mut early = Vec::new();
        assert_eq!(startup_query(&mut early, b"$ "), done(b"$ ", false));
        let mut early = Vec::new();
        assert_eq!(startup_query(&mut early, b"plain\x1b"), Startup::Wait);
        assert_eq!(startup_query(&mut early, b"[31mred"), done(b"plain\x1b[31mred", false));
    }

    /// ACH-390: ConPTY's mode settings in a read of their own, the query in the next: still answered.
    #[test]
    fn the_query_after_a_read_of_only_escape_sequences_is_still_answered() {
        let done = |output: &[u8], answered: bool| Startup::Done { output: output.to_vec(), answered };
        let mut early = Vec::new();
        assert_eq!(startup_query(&mut early, b"\x1b[?9001h"), Startup::Wait);
        assert_eq!(startup_query(&mut early, b"\x1b[6n"), done(b"\x1b[?9001h", true));
        // Several reads, a sequence cut in two, a title (OSC) and a charset (ESC ( B) among them.
        let mut early = Vec::new();
        assert_eq!(startup_query(&mut early, b"\x1b[?90"), Startup::Wait);
        assert_eq!(startup_query(&mut early, b"01h\x1b[?1004h\x1b]0;C:\\Windows\x07"), Startup::Wait);
        assert_eq!(startup_query(&mut early, b"\x1b]0;t\x1b\\\x1b(B\x1b7"), Startup::Wait);
        assert_eq!(startup_query(&mut early, b"\x1b[6n\x1b[?25lC:\\>"), done(b"\x1b[?9001h\x1b[?1004h\x1b]0;C:\\Windows\x07\x1b]0;t\x1b\\\x1b(B\x1b7\x1b[?25lC:\\>", true));
        // Text after the escape sequences, with no query: shown at once, nothing answered.
        let mut early = Vec::new();
        assert_eq!(startup_query(&mut early, b"\x1b[?9001h"), Startup::Wait);
        assert_eq!(startup_query(&mut early, b"\x1b[?25h$ "), done(b"\x1b[?9001h\x1b[?25h$ ", false));
        // A byte no sequence takes ends the wait as text does.
        let mut early = Vec::new();
        assert_eq!(startup_query(&mut early, b"\x1b[?9001\x01"), done(b"\x1b[?9001\x01", false));
        // Only so much is held: escape sequences up to STARTUP_HOLD bytes with no query are shown.
        let mut early = Vec::new();
        let modes = b"\x1b[?1004h".repeat(STARTUP_HOLD / 8);
        assert_eq!(startup_query(&mut early, &modes[..STARTUP_HOLD - 8]), Startup::Wait);
        assert_eq!(startup_query(&mut early, &modes[STARTUP_HOLD - 8..]), done(&modes, false));
        assert_eq!(startup_query(&mut Vec::new(), b"\x1b]0;unended title"), Startup::Wait, "an OSC cut short");
        assert_eq!(startup_query(&mut Vec::new(), b"\x1b]0;t\x1bx"), done(b"\x1b]0;t\x1bx", false), "ESC inside an OSC that is not its end");
    }

    #[cfg(unix)]
    #[test]
    fn a_shell_runs_in_its_folder_replays_to_a_late_page_and_reports_its_exit() {
        std::env::set_var("SHELL", "/bin/sh");
        let dir = temp_dir("run");
        let terminals = Arc::new(Terminals::default());
        let mut changes = terminals.changes.subscribe();
        let info = terminals.create(&project(&dir), Some(&serde_json::json!(90)), Some(&serde_json::json!(20)), None).unwrap();
        assert_eq!(info.shell, "sh");
        assert_eq!(info.cwd, dir.to_string_lossy());
        assert!(info.id.starts_with("term_") && info.id.len() == 17);
        assert_eq!(changes.try_recv().unwrap(), vec![info.clone()]);

        let (session, mut rx) = terminals.attach(&info.id).unwrap();
        session.write(b"echo \"cwd=$(pwd -P)\"\r".to_vec());
        let mut seen = String::new();
        wait_for_output(&mut rx, &mut seen, &format!("cwd={}", std::fs::canonicalize(&dir).unwrap().display()));
        session.resize(Some(&serde_json::json!(101)), Some(&serde_json::json!(33)));
        session.write(b"echo \"size=$(stty size)\"\r".to_vec());
        wait_for_output(&mut rx, &mut seen, "size=33 101");

        // A page that attaches later gets what was printed before.
        let (_, mut late) = terminals.attach(&info.id).unwrap();
        let mut replayed = String::new();
        wait_for_output(&mut late, &mut replayed, "cwd=/");

        session.write(b"exit 3\r".to_vec());
        let until = std::time::Instant::now() + Duration::from_secs(8);
        let mut controls = Vec::new();
        while !controls.iter().any(|o| matches!(o, Out::Close(..))) {
            assert!(std::time::Instant::now() < until, "no exit: {controls:?}");
            match rx.try_recv() {
                Ok(Out::Bytes(_)) => {}
                Ok(other) => controls.push(other),
                Err(_) => std::thread::sleep(Duration::from_millis(10)),
            }
        }
        assert_eq!(controls, vec![Out::Text(r#"{"type":"exit","exitCode":3}"#.into()), Out::Close(1000, "exited")]);
        assert!(terminals.list().is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(unix)]
    #[test]
    fn closing_hangs_the_shell_up_and_the_busy_check_names_a_running_program() {
        std::env::set_var("SHELL", "/bin/sh");
        let dir = temp_dir("close");
        let terminals = Arc::new(Terminals::default());
        let idle = terminals.create(&project(&dir), None, None, None).unwrap();
        let working = terminals.create(&project(&dir), None, None, None).unwrap();
        let (session, mut rx) = terminals.attach(&working.id).unwrap();
        session.write(b"echo started; sleep 30\r".to_vec());
        let mut seen = String::new();
        wait_for_output(&mut rx, &mut seen, "started\r\n");
        let mut busy = serde_json::Map::new();
        for _ in 0..40 {
            busy = terminals.busy([idle.id.as_str(), working.id.as_str(), "term_gone"].into_iter());
            if busy.contains_key(&working.id) {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        assert_eq!(serde_json::Value::Object(busy), serde_json::json!({ working.id.clone(): "sleep" }));

        terminals.close(&working.id).unwrap();
        let until = std::time::Instant::now() + Duration::from_secs(8);
        loop {
            match rx.try_recv() {
                Ok(Out::Close(code, why)) => {
                    assert_eq!((code, why), (1000, "closed"));
                    break;
                }
                _ => {
                    assert!(std::time::Instant::now() < until);
                    std::thread::sleep(Duration::from_millis(10));
                }
            }
        }
        assert_eq!(terminals.close(&working.id), Err(TermError::new(404, "No terminal with that id.")));
        assert_eq!(terminals.list().iter().map(|t| t.id.clone()).collect::<Vec<_>>(), vec![idle.id.clone()]);
        terminals.close_project("p1");
        assert!(terminals.list().is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(unix)]
    #[test]
    fn refusals_a_missing_folder_and_the_limit_per_project() {
        let dir = temp_dir("refuse");
        let terminals = Arc::new(Terminals::default());
        let gone = Project { path: dir.join("nope").to_string_lossy().into_owned(), ..project(&dir) };
        let err = terminals.create(&gone, None, None, None).unwrap_err();
        assert_eq!(err.status, 409);
        assert!(err.message.contains("folder is missing"), "{}", err.message);
        let _ = std::fs::remove_dir_all(dir);
    }
}
