//! podcode-core: PodCode's Rust core (ACH-251).
//!
//!   podcode-core --port <n>                                    the sidecar: GET /healthz only (ACH-253)
//!   podcode-core --port <n> --upstream <m> [--data-dir <dir>]  the front door (ACH-258): every request
//!                [--desktop-runtime <exe>]                     and upgrade to 127.0.0.1:<m>; Electron
//!                                                              names its own executable (ACH-385)
//!
//!   podcode-core                                               the server (PORT set, no arguments): the
//!                                                              native core on PORT
//!
//! It listens on 127.0.0.1:<n> (0: a free port) and prints one line, `podcode-core listening on
//! 127.0.0.1:<port>`, once it does. It exits when its parent goes (its stdin, a pipe from the parent,
//! ends), on SIGTERM or on Ctrl-C. As the front door it reads `<data dir>/rust.json` and holds
//! `<data dir>/rust-core.lock` while it runs (switches.rs).
//!
//! The server mode is how PodCode runs without Electron, and what the contract suite's target=rust
//! starts (tests/contract/README.md, "What a Rust target must honour"): it takes its settings from the
//! environment. Only a checkout with the legacy entry point can honor a TypeScript rollback.

mod events;
mod families;
mod family;
#[allow(dead_code)] // R9b's tools (run_check, review_sandbox, merge_issue) and the restart worker run in it
mod procgroup;
mod proxy;
// R9b-1 (ACH-310): run_check's executor, behind the process family.
mod run_check;
// merge_issue in Rust (ACH-406): the process family's merge routes.
mod merge_issue;
// review_sandbox in Rust (ACH-407): the process family's sandbox routes.
mod review_sandbox;
// The notes and decisions (R6 reads, ACH-309 writer) live in the library.
use podcode_core::refs;
mod pushguard;
// The restart worker (ACH-408): the process family's restart-slot route, and its own entry.
mod restart_slot;
#[allow(dead_code)] // written once the restart worker moves to Rust (R9b); its format is pinned now
mod restart_state;
mod switches;
mod storage;
mod terminals;
/// server/config.ts DEV_WEB_PORT: the dev web server, where a sign-in link points when the app is not built.
const DEV_WEB_PORT: u16 = 5174;
mod transcripts;
// ACH-454: browser sign-in sessions and the sign-in code, as userAuth.ts's UserKey keeps them.
mod user_sessions;
mod wakeups;
// R11b's follow-up (ACH-352): the SuperAgent's update batching, library-first until R11 (ACH-276).
mod superwatch;
// R13a (ACH-397): the desktop app's channel over stdin and stdout.
mod desktop;
mod prs;
mod state;
mod usage;
mod usage_read;
mod untrusted;
mod work;
#[path = "core/mod.rs"]
mod core_runtime;
#[cfg(test)]
mod proxy_tests;

use std::{net::SocketAddr, path::PathBuf, sync::Arc, time::Instant};

struct Args {
    port: u16,
    upstream: Option<u16>,
    data_dir: Option<PathBuf>,
    /// The desktop app's runtime, Electron's executable: the storage cleanup protects the running app
    /// from it, as the TypeScript server does from PODCODE_NODE (family.rs Context, ACH-385).
    desktop_runtime: Option<PathBuf>,
    /// No arguments and PORT set: the server mode.
    serve: bool,
    /// Started by the desktop app over its channel (ACH-397): stdin and stdout are the protocol.
    desktop_channel: bool,
    /// A package without a TypeScript backend ignores stale rollback switches for this run (ACH-510).
    core_only: bool,
}

fn args() -> Result<Args, String> {
    parse_args(std::env::args().skip(1).collect(), std::env::var("PORT").ok())
}

/// `argv` without the program, and PORT.
fn parse_args(argv: Vec<String>, port_env: Option<String>) -> Result<Args, String> {
    if argv.is_empty() {
        if let Some(port) = port_env.and_then(|p| p.parse().ok()) {
            return Ok(Args { port, upstream: None, data_dir: None, desktop_runtime: None, serve: true, desktop_channel: false, core_only: false });
        }
    }
    let mut it = argv.into_iter();
    let (mut port, mut upstream, mut data_dir, mut desktop_runtime) = (None, None, None, None);
    let mut desktop_channel = false;
    let mut core_only = false;
    let num = |name: &str, v: Option<String>| -> Result<u16, String> {
        let v = v.ok_or(format!("{name} needs a value"))?;
        v.parse().map_err(|_| format!("not a port: {v}"))
    };
    while let Some(arg) = it.next() {
        match arg.as_str() {
            "--port" => port = Some(num("--port", it.next())?),
            "--upstream" => upstream = Some(num("--upstream", it.next())?),
            "--data-dir" => data_dir = Some(PathBuf::from(it.next().ok_or("--data-dir needs a value")?)),
            "--desktop-runtime" => desktop_runtime = Some(PathBuf::from(it.next().filter(|v| !v.is_empty()).ok_or("--desktop-runtime needs a value")?)),
            "--desktop-channel" => desktop_channel = true,
            "--core-only" => core_only = true,
            "--version" => {
                println!("podcode-core {}", env!("CARGO_PKG_VERSION"));
                std::process::exit(0);
            }
            other => return Err(format!("unknown argument: {other}")),
        }
    }
    if core_only && upstream != Some(proxy::NO_TYPESCRIPT) {
        return Err("--core-only requires --upstream 0".into());
    }
    Ok(Args { port: port.ok_or("usage: podcode-core --port <n> [--upstream <m> [--data-dir <dir>] [--desktop-runtime <exe>] [--desktop-channel] [--core-only]], or PORT=<n> podcode-core")?, upstream, data_dir, desktop_runtime, serve: false, desktop_channel, core_only })
}

/// Resolves when the parent is gone: stdin reaches its end (or fails). Until then each line from the
/// parent may carry the user's key, `{"userKey":"<hex>"}` (ACH-N198: over stdin, never argv or env).
async fn parent_gone(front: Option<Arc<proxy::Front>>) {
    use tokio::io::AsyncBufReadExt;
    let mut lines = tokio::io::BufReader::new(tokio::io::stdin()).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        let Ok(message) = serde_json::from_str::<serde_json::Value>(&line) else { continue };
        if let (Some(front), Some(key)) = (front.as_ref(), message.get("userKey").and_then(|k| k.as_str())) {
            front.context.set_user_key(Some(key.to_string()));
        }
    }
}

/// A contract run's key (tests/contract/README.md): PODCODE_CONTRACT_KEY, 64 hex digits, only with
/// PODCODE_CONTRACT=1, and only in the server mode, which is how the contract suite starts the core.
/// The front-door mode is how Electron starts it, and there the user's key comes over stdin alone
/// (ACH-N198): a contract key in its environment is refused, with a warning (ACH-258 L1).
fn contract_key(serve: bool, contract: Option<&str>, key: Option<&str>) -> Result<Option<String>, &'static str> {
    if contract != Some("1") { return Ok(None); }
    if !serve { return Err("PODCODE_CONTRACT_KEY is ignored in the front-door mode: the user's key comes over stdin"); }
    let key = key.filter(|k| k.len() == 64 && k.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()))
        .ok_or("PODCODE_CONTRACT_KEY must contain 64 hex digits (lowercase)")?;
    Ok(Some(key.to_string()))
}

/// A contract run's parent pipe (ACH-495): PODCODE_CONTRACT_PARENT_FD names a descriptor whose other
/// end the harness holds (its fourth stdio, 3). Only with PODCODE_CONTRACT=1, and never stdio's own.
fn contract_parent_fd(contract: Option<&str>, fd: Option<&str>) -> Option<i32> {
    if contract != Some("1") { return None; }
    fd.and_then(|f| f.parse::<i32>().ok()).filter(|f| *f > 2)
}

/// Explicit source rollback until R14 slice J (docs/rust-migration/R11.md). Never an implicit fallback.
/// The TypeScript server behind the front door: `node server/index.ts` on `internal`, told the
/// public port. The contract parent pipe is this process's own (ACH-495), its descriptor closed on
/// exec: its name never reaches TypeScript either, which would hand it on to the engines' usage
/// readers (server/contract.ts takes out only the settings it reads; ACH-500).
fn typescript_command(internal: u16, public: u16) -> tokio::process::Command {
    let mut command = tokio::process::Command::new("node");
    command
        .arg("server/index.ts")
        .env("PORT", internal.to_string())
        .env("PODCODE_PUBLIC_PORT", public.to_string())
        .env_remove("PODCODE_CONTRACT_PARENT_FD")
        .kill_on_drop(true);
    command
}

/// Resolves once the parent pipe `fd` ends: the harness is gone, however it went (a report's timeout
/// SIGKILLs it, a test may never call stop()). Read on a thread of its own, never tokio's blocking
/// pool, so an open pipe never holds the runtime's shutdown; closed on exec, so nothing this process
/// starts holds it. None when `fd` is no open descriptor.
#[cfg(unix)]
fn watch_parent_fd(fd: i32) -> Option<tokio::sync::oneshot::Receiver<()>> {
    // SAFETY: fcntl on a descriptor number; it fails with EBADF when none is open there.
    if unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) } == -1 {
        eprintln!("podcode-core: PODCODE_CONTRACT_PARENT_FD={fd} is no open descriptor; not watched");
        return None;
    }
    let (tx, rx) = tokio::sync::oneshot::channel();
    std::thread::spawn(move || {
        let mut buf = [0u8; 64];
        loop {
            // SAFETY: reads into a buffer of its own length, from the descriptor this thread watches.
            let n = unsafe { libc::read(fd, buf.as_mut_ptr().cast(), buf.len()) };
            if n > 0 || (n < 0 && std::io::Error::last_os_error().kind() == std::io::ErrorKind::Interrupted) {
                continue;
            }
            break;
        }
        let _ = tx.send(());
    });
    Some(rx)
}

#[cfg(not(unix))]
fn watch_parent_fd(_fd: i32) -> Option<tokio::sync::oneshot::Receiver<()>> {
    None
}

/// A contract run's upstream instead of a TypeScript server (ACH-446): PODCODE_CONTRACT_UPSTREAM, a
/// port, only with PODCODE_CONTRACT=1; anything else starts the TypeScript server as always.
fn contract_upstream(contract: Option<&str>, upstream: Option<&str>) -> Option<u16> {
    if contract != Some("1") { return None; }
    upstream.and_then(|p| p.parse::<u16>().ok()).filter(|p| *p > 0)
}

// Register TERM when this is constructed, not when its future is first polled (ACH-519).
// A caller can signal us as soon as a startup listener binds, before the final select! runs.
#[cfg(unix)]
fn terminated() -> impl std::future::Future<Output = ()> {
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).expect("SIGTERM handler");
    async move {
        tokio::select! {
            _ = term.recv() => {}
            _ = tokio::signal::ctrl_c() => {}
        }
    }
}

#[cfg(not(unix))]
async fn terminated() {
    let _ = tokio::signal::ctrl_c().await;
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let started = Instant::now();
    // A contract run's parent pipe (ACH-495), before anything starts a process: closed on exec, so no
    // child holds it, and read from now on. Acted on only once the run's key is accepted.
    let parent_fd = contract_parent_fd(std::env::var("PODCODE_CONTRACT").ok().as_deref(), std::env::var("PODCODE_CONTRACT_PARENT_FD").ok().as_deref());
    // ACH-503: consume the name before the watcher starts a thread. No child owns this descriptor,
    // including engine hosts, restart workers and git (not just the TypeScript server).
    std::env::remove_var("PODCODE_CONTRACT_PARENT_FD");
    let parent_pipe = parent_fd.and_then(watch_parent_fd);
    // Before anything starts a process, as server/boot.ts: nothing this core starts (a check, git,
    // the TypeScript server) inherits the restart and install scripts' path overrides (ACH-N8).
    let dropped = podcode_core::core_routes::boot::scrub_process_env();
    if !dropped.is_empty() {
        eprintln!("[env] not passing {} on to agents and terminals.", dropped.join(", "));
    }
    // A staged restart worker, or the restart script calling its hooks back (ACH-408): not a core.
    let argv: Vec<String> = std::env::args().skip(1).collect();
    if argv.first().map(String::as_str) == Some(restart_slot::native::HOOK_ENTRY) {
        std::process::exit(restart_slot::worker::entry(&argv[1..]).await);
    }
    let args = match args() {
        Ok(args) => args,
        Err(why) => {
            eprintln!("podcode-core: {why}");
            std::process::exit(2);
        }
    };
    // Reject an invalid standalone contract before binding, touching the home or starting a child.
    // Electron always gets its key over stdin and ignores any stray harness configuration.
    let contract = std::env::var("PODCODE_CONTRACT").ok();
    let key = contract_key(args.serve, contract.as_deref(), std::env::var("PODCODE_CONTRACT_KEY").ok().as_deref())
        .unwrap_or_else(|why| {
            eprintln!("podcode-core: {why}");
            if args.serve { std::process::exit(2); }
            None
        });
    if key.is_some() && std::env::var_os("PODCODE_ASSET_ROOTS").is_some() && podcode_core::statics::AssetRoots::from_env().is_none() {
        eprintln!("podcode-core: PODCODE_ASSET_ROOTS needs absolute dist, public and demos paths");
        std::process::exit(2);
    }
    let terminated = terminated();
    tokio::pin!(terminated);
    if args.core_only { switches::force_core_only(); }
    // Bind the public port first so a port conflict is reported before starting any child.
    let mut server_listener = None;
    let mut typescript: Option<tokio::process::Child> = None;
    let mut args = args;
    if args.serve {
        let listener = match tokio::net::TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], args.port))).await {
            Ok(listener) => listener,
            Err(err) => {
                eprintln!("Port {} is busy ({err}; EADDRINUSE). Is PodCode already running? Set PORT=... to use another port.", args.port);
                std::process::exit(1);
            }
        };
        // Source builds without server/ must still open homes with pre-cutover settings.
        // Apply the same launch-only override as Electron, including the MCP selector.
        if !std::path::Path::new("server/index.ts").is_file() {
            if switches::read(&switches::data_dir(args.data_dir.clone())).0.typescript_server() {
                eprintln!("podcode-core: ignoring TypeScript rollback because server/index.ts is absent. Starting Rust alone. rust.json is unchanged.");
            }
            switches::force_core_only();
        }
        // A contract run with no TypeScript server behind the core (ACH-446, the R13 gate): the harness
        // names the port of its stand-in, and nothing is started. Only in a contract run. Otherwise
        // rust.json's "server": "none" under "core": "rust" (R13c, ACH-447): none, and no port for one.
        let alone = contract_upstream(contract.as_deref(), std::env::var("PODCODE_CONTRACT_UPSTREAM").ok().as_deref())
            .or_else(|| (!switches::read(&switches::data_dir(args.data_dir.clone())).0.typescript_server()).then_some(proxy::NO_TYPESCRIPT));
        let internal = match alone.map(Ok).unwrap_or_else(|| std::net::TcpListener::bind("127.0.0.1:0").and_then(|l| l.local_addr()).map(|a| a.port())) {
            Ok(port) => port,
            Err(err) => {
                eprintln!("podcode-core: no free port for the TypeScript server: {err}");
                std::process::exit(1);
            }
        };
        if internal == proxy::NO_TYPESCRIPT {
            eprintln!("podcode-core: no TypeScript server behind the front door (rust.json: \"server\": \"none\")");
        } else if alone.is_some() {
            eprintln!("podcode-core: no TypeScript server behind the front door (PODCODE_CONTRACT_UPSTREAM={internal})");
        } else { match typescript_command(internal, args.port).spawn() {
            Ok(child) => typescript = Some(child),
            Err(err) => {
                eprintln!("podcode-core: cannot start the TypeScript server (node server/index.ts): {err}");
                std::process::exit(1);
            }
        } }
        args.upstream = Some(internal);
        server_listener = Some(listener);
    }
    // No TypeScript server started behind this core (the server mode with "server": "none", or a
    // contract run's stand-in): nobody writes the browser bridge token's file but the core (ACH-476).
    let without_typescript = args.serve && typescript.is_none();
    // The front door's switches and lock, before it listens: a second core on the same data dir stops here.
    let mut _lock = None;
    let front = if let Some(upstream) = args.upstream {
        let dir = switches::data_dir(args.data_dir.clone());
        let (switches, warning) = switches::read(&dir);
        if let Some(warning) = warning {
            eprintln!("podcode-core: {warning}");
        }
        // Under "core": "rust" (ACH-339) this process is also the core: "core" in the lock's owns
        // tells TypeScript not to write the core files.
        let core_on = switches.core == "rust";
        // With "server": "none" under it (R13c, ACH-447) nothing runs behind the front door, whatever
        // --upstream named: nothing is ever passed on (proxy.rs NO_TYPESCRIPT).
        let upstream = if switches.typescript_server() { upstream } else { proxy::NO_TYPESCRIPT };
        match switches::Lock::acquire(&dir, &core_runtime::lock_owns(&switches)) {
            Ok(lock) => _lock = Some(lock),
            Err(why) => {
                eprintln!("podcode-core: {why}");
                std::process::exit(1);
            }
        }
        // The usage readers take a contract run's stand-ins only in a run accepted here (ACH-304).
        usage_read::set_contract_run(key.is_some());
        // The contract clock and tick are the core's in a contract run (ACH-344).
        core_runtime::wakeups::set_contract_run(key.is_some());
        // The remote family's loopback LAN bind exists only in such a run (families/remote.rs).
        families::remote::set_contract_run(key.is_some());
        // And the paired machines' contract dial (families/machines.rs, ACH-376).
        families::machines::set_contract_run(key.is_some());
        let families = family::enabled(&switches);
        let hooks = family::hooks(&families);
        let mut context = family::Context::new(dir.clone(), upstream, key);
        context.dev_web = args.serve;
        if let Some(runtime) = args.desktop_runtime.clone() {
            context.set_desktop_runtime(runtime);
        }
        if core_on {
            match core_runtime::Runtime::boot(&dir, core_runtime::services()) {
                Ok(core) => {
                    for family in &families { family.attach_core(&core); }
                    context.set_core(core)
                }
                Err(why) => {
                    eprintln!("podcode-core: the core did not start: {why}");
                    std::process::exit(1);
                }
            }
        }
        Some(Arc::new(proxy::Front { upstream, hooks, families, context }))
    } else {
        None
    };
    // The desktop app's channel (ACH-397): the key is made here and main must have it before anything
    // binds or answers; there is no unauthenticated fallback.
    let desktop = match (&front, args.desktop_channel) {
        (Some(front), true) => {
            let context = front.clone();
            let door = front.clone();
            // The renderer error goes on to the TypeScript server, whose /api/health reports it.
            let on_error = move |error: serde_json::Value| {
                let door = door.clone();
                tokio::spawn(async move { desktop::tell_typescript(&door, "/api/internal/renderer-error", serde_json::json!({ "error": error })).await });
            };
            let connected = tokio::select! {
                connected = desktop::Desktop::connect(move |key| context.context.set_user_key(Some(key)), on_error) => connected,
                _ = &mut terminated => {
                    // No family has booted yet. TERM still ends a core whose parent never
                    // acknowledges its key, now through cleanup rather than the default signal.
                    if let Some(core) = front.context.core() {
                        core.shutdown();
                        if let Err(err) = core.flush().await { eprintln!("podcode-core: could not save state.json on the way out: {err}"); }
                    }
                    drop(_lock);
                    // The pending desktop handshake may have started tokio's blocking stdin reader.
                    std::process::exit(0);
                }
            };
            match connected {
                Ok(desktop) => Some(desktop),
                Err(err) => {
                    eprintln!("podcode-core: the desktop app did not take the user's key ({err}); not starting");
                    std::process::exit(1);
                }
            }
        }
        _ => None,
    };
    // The browser bridge's token (ACH-476), before anything binds: main's, which came with its
    // acknowledgement of the keys and goes nowhere else; or, for a core main did not start with no
    // TypeScript server behind it, one of its own in the data folder, as TypeScript writes one.
    if let Some(core) = front.as_ref().and_then(|f| f.context.core()) {
        match &desktop {
            Some(desktop) => match desktop.bridge_token() {
                Some(token) => core.browser.set_token(token.to_string()),
                None => eprintln!("podcode-core: the desktop app gave no browser bridge token; the bridge waits for one from TypeScript"),
            },
            None if without_typescript => match core_runtime::browser_bridge::write_own_token(&switches::data_dir(args.data_dir.clone())) {
                Ok(token) => core.browser.set_token(token),
                Err(err) => eprintln!("podcode-core: could not write the browser bridge token: {err}"),
            },
            None => {}
        }
    }
    let listener = match server_listener {
        Some(listener) => listener,
        None => match tokio::net::TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], args.port))).await {
            Ok(listener) => listener,
            Err(err) => {
                eprintln!("podcode-core: cannot listen on 127.0.0.1:{}: {err}", args.port);
                std::process::exit(1);
            }
        },
    };
    let bound = listener.local_addr().map(|a| a.port()).unwrap_or(args.port);
    // A family with work of its own starts it now, once the front door listens and before it serves
    // anything, with the front door's port known: R12d's LAN listener when switched on (ACH-373), and
    // under core=rust the process family's push guard (ACH-381). One loop, here only.
    if let Some(front) = &front {
        front.context.set_public_port(bound);
        if let Some(core) = front.context.core() {
            core.set_public_port(bound);
            // TypeScript's port is PodCode too: the browser never opens it (ACH-445).
            core.browser.set_upstream(front.upstream);
        }
        // Under core=rust the core holds the browser sign-in (ACH-454): with no desktop app to hold
        // the key, it prints the one-time link, as server/index.ts did; each use prints the next. The
        // page is this port when the app is built here, else the dev web server's (config.ts).
        if let (Some(core), false) = (front.context.core(), args.desktop_channel) {
            let built = front.context.assets.as_ref().is_some_and(|a| a.dist.join("index.html").is_file());
            core.sessions.print_first(if built { bound } else { DEV_WEB_PORT });
        }
        for family in &front.families {
            family.boot(front);
        }
    }
    let listening = match &front {
        Some(front) if front.upstream == proxy::NO_TYPESCRIPT => format!("podcode-core listening on 127.0.0.1:{bound} (front door, no TypeScript server behind it; {} µs)", started.elapsed().as_micros()),
        Some(front) => format!("podcode-core listening on 127.0.0.1:{bound} (front door to 127.0.0.1:{}; {} µs)", front.upstream, started.elapsed().as_micros()),
        None => format!("podcode-core listening on 127.0.0.1:{bound} ({} µs)", started.elapsed().as_micros()),
    };
    // Over the desktop channel stdout is the protocol alone: the line goes to stderr.
    if desktop.is_some() { eprintln!("{listening}") } else { println!("{listening}") }
    let serve = proxy::serve(listener, front.clone());
    // Under core=rust, the Store's last changes are written before the process ends (ACH-342).
    let core = front.as_ref().and_then(|f| f.context.core().cloned());
    let flush_core = || async {
        if let Some(core) = &core {
            if let Err(err) = core.flush().await { eprintln!("podcode-core: could not save state.json on the way out: {err}"); }
        }
    };
    // The contract harness gone (ACH-495): its parent pipe ended. TERM's way out, then.
    let harness_gone = async move {
        match parent_pipe.filter(|_| core_runtime::wakeups::contract_run()) {
            Some(ended) => {
                let _ = ended.await;
                eprintln!("podcode-core: the contract harness is gone");
            }
            None => std::future::pending::<()>().await,
        }
    };
    if let Some(mut ts) = typescript {
        // The server mode: no parent pipe (stdin may be closed from the start); TERM ends both, and the
        // TypeScript server ending ends this too, with its code. A contract run's harness gone too.
        let stop = async {
            tokio::select! {
                _ = &mut terminated => {}
                _ = harness_gone => {}
            }
        };
        tokio::select! {
            _ = serve => {}
            status = ts.wait() => {
                let code = status.ok().and_then(|s| s.code()).unwrap_or(1);
                eprintln!("podcode-core: the TypeScript server exited ({code})");
                stop_families(front.as_deref());
                flush_core().await;
                drop(_lock);
                std::process::exit(if code == 0 { 1 } else { code });
            }
            _ = stop => {
                if let Some(core) = &core { core.shutdown(); }
                // It stops its agents on TERM (server/index.ts); KILL after 4 s.
                if let Some(pid) = ts.id() { signal(pid, SIGTERM); }
                if tokio::time::timeout(std::time::Duration::from_secs(4), ts.wait()).await.is_err() { let _ = ts.kill().await; }
            }
        }
        stop_families(front.as_deref());
        flush_core().await;
        return;
    }
    // The server mode with no TypeScript server behind it (ACH-446, a contract run): no parent pipe and
    // no child to wait for, so TERM ends it, as it ends the server mode with one.
    let parent_watched = !args.serve;
    // The parent gone: the desktop channel's end, or (started otherwise) stdin's end.
    let parent = async {
        if !parent_watched { return std::future::pending::<()>().await; }
        match &desktop {
            Some(desktop) => { desktop.closed().await; }
            None => parent_gone(front.clone()).await,
        }
    };
    tokio::select! {
        _ = serve => {}
        _ = parent => {}
        _ = &mut terminated => {}
        _ = harness_gone => {}
    }
    if let Some(core) = &core { core.shutdown(); }
    stop_families(front.as_deref());
    flush_core().await;
    // The lock file goes with the process. Then it ends here (ACH-421): after a SIGTERM the parent's
    // pipe may still be open, and tokio's stdin reader holds a blocking thread the runtime would wait
    // on until that pipe closed.
    drop(_lock);
    std::process::exit(0);
}

/// Each family's own stop (R12d: close the LAN listener, write remote.json's last-seen times).
fn stop_families(front: Option<&proxy::Front>) {
    for family in front.map(|f| f.families.as_slice()).unwrap_or_default() {
        family.stop();
    }
}

const SIGTERM: i32 = 15;

#[cfg(unix)]
fn signal(pid: u32, sig: i32) {
    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    unsafe { kill(pid as i32, sig); }
}

#[cfg(not(unix))]
fn signal(_pid: u32, _sig: i32) {}

#[cfg(test)]
mod tests {
    use super::{contract_key, contract_parent_fd, contract_upstream, parse_args, typescript_command};
    use std::ffi::OsStr;

    #[cfg(unix)]
    #[test]
    fn sigterm_is_registered_before_the_shutdown_future_is_polled() {
        const CHILD: &str = "PODCODE_TEST_EARLY_SIGTERM";
        if std::env::var_os(CHILD).is_some() {
            tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
                let terminated = super::terminated();
                // With the old async fn, this kills the subprocess before its first poll.
                super::signal(std::process::id(), super::SIGTERM);
                tokio::time::timeout(std::time::Duration::from_secs(2), terminated).await.expect("queued SIGTERM reaches the shutdown waiter");
            });
            return;
        }
        // Signal handlers are process-global. Isolate this from every other test and handler.
        let result = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "tests::sigterm_is_registered_before_the_shutdown_future_is_polled", "--nocapture"])
            .env(CHILD, "1").output().unwrap();
        assert!(result.status.success(), "child exited {}: {}", result.status, String::from_utf8_lossy(&result.stderr));
    }

    #[test]
    fn core_only_requires_an_explicit_absent_upstream() {
        let argv = |list: &[&str]| list.iter().map(|a| a.to_string()).collect::<Vec<_>>();
        assert!(parse_args(argv(&["--port", "4320", "--upstream", "0", "--core-only"]), None).unwrap().core_only);
        assert!(parse_args(argv(&["--port", "4320", "--core-only"]), None).is_err());
        assert!(parse_args(argv(&["--port", "4320", "--upstream", "4001", "--core-only"]), None).is_err());
        assert!(!parse_args(Vec::new(), Some("4320".into())).unwrap().core_only);
    }

    /// ACH-500: the TypeScript server behind the core never gets the core's own parent pipe, which its
    /// usage readers would pass on (tests/contract/usage.test.ts under target=rust, core=ts).
    #[test]
    fn the_typescript_server_never_gets_the_contract_parent_pipe() {
        let command = typescript_command(4001, 4000);
        let envs: Vec<(&OsStr, Option<&OsStr>)> = command.as_std().get_envs().collect();
        assert!(envs.contains(&(OsStr::new("PODCODE_CONTRACT_PARENT_FD"), None)), "taken out: {envs:?}");
        assert!(envs.contains(&(OsStr::new("PORT"), Some(OsStr::new("4001")))));
        assert!(envs.contains(&(OsStr::new("PODCODE_PUBLIC_PORT"), Some(OsStr::new("4000")))));
        assert_eq!(command.as_std().get_args().collect::<Vec<_>>(), [OsStr::new("server/index.ts")]);
    }

    /// ACH-446: the stand-in upstream counts only in a contract run, and only as a port.
    #[test]
    fn the_contract_upstream_counts_only_in_a_contract_run() {
        assert_eq!(contract_upstream(Some("1"), Some("4321")), Some(4321));
        assert_eq!(contract_upstream(None, Some("4321")), None, "PODCODE_CONTRACT=1 is needed");
        assert_eq!(contract_upstream(Some("0"), Some("4321")), None);
        for bad in ["", "0", "x", "70000", "-1"] {
            assert_eq!(contract_upstream(Some("1"), Some(bad)), None, "{bad}");
        }
        assert_eq!(contract_upstream(Some("1"), None), None);
    }

    /// ACH-495: the parent pipe counts only in a contract run, and never as one of stdio's own.
    #[test]
    fn the_parent_pipe_counts_only_in_a_contract_run() {
        assert_eq!(contract_parent_fd(Some("1"), Some("3")), Some(3));
        assert_eq!(contract_parent_fd(None, Some("3")), None, "PODCODE_CONTRACT=1 is needed");
        for bad in ["", "0", "1", "2", "x", "-3"] {
            assert_eq!(contract_parent_fd(Some("1"), Some(bad)), None, "{bad}");
        }
        assert_eq!(contract_parent_fd(Some("1"), None), None);
    }

    #[test]
    fn electron_names_its_runtime_to_the_front_door() {
        let argv = |list: &[&str]| list.iter().map(|a| a.to_string()).collect::<Vec<_>>();
        let args = parse_args(argv(&["--port", "4320", "--upstream", "5000", "--data-dir", "/d", "--desktop-runtime", "/E/Electron"]), None).unwrap();
        assert_eq!((args.port, args.upstream, args.data_dir.as_deref(), args.desktop_runtime.as_deref(), args.serve), (4320, Some(5000), Some(std::path::Path::new("/d")), Some(std::path::Path::new("/E/Electron")), false));
        // Without it (a contract run, a plain front door): none, and the cleanup stands in with this binary.
        assert_eq!(parse_args(argv(&["--port", "1", "--upstream", "2"]), None).unwrap().desktop_runtime, None);
        assert!(parse_args(argv(&["--port", "1", "--desktop-runtime"]), None).is_err());
        assert!(parse_args(argv(&["--port", "1", "--desktop-runtime", ""]), None).is_err());
        // The server mode: no arguments, PORT set.
        let serve = parse_args(Vec::new(), Some("4321".into())).unwrap();
        assert_eq!((serve.port, serve.serve, serve.desktop_runtime), (4321, true, None));
    }

    #[test]
    fn the_contract_key_counts_only_in_the_server_mode() {
        let key = "ab".repeat(32);
        assert_eq!(contract_key(true, Some("1"), Some(&key)), Ok(Some(key.clone())));
        // Electron starts the front-door mode: a key in its environment is refused, never used.
        assert!(contract_key(false, Some("1"), Some(&key)).is_err());
        assert_eq!(contract_key(true, None, Some(&key)), Ok(None), "PODCODE_CONTRACT=1 is needed");
        assert!(contract_key(true, Some("1"), Some("short")).is_err(), "64 hex digits only");
        assert_eq!(contract_key(true, Some("true"), Some(&key)), Ok(None));
        assert_eq!(contract_key(false, None, None), Ok(None));
    }

    #[test]
    fn usage_stand_ins_count_only_in_an_accepted_contract_run() {
        use crate::usage_read::ReadOptions;
        let key = "ab".repeat(32);
        let stand_ins = |name: &str| match name {
            "PODCODE_CONTRACT_SECURITY" => Some("/tmp/run/bin/security".to_string()),
            "PODCODE_CONTRACT_CLAUDE_USAGE_URL" => Some("http://127.0.0.1:9/usage".to_string()),
            _ => None,
        };
        // As main() decides: the stand-ins only when contract_key accepted the run.
        let accepted = |serve: bool, contract: Option<&str>| contract_key(serve, contract, Some(&key)).ok().flatten().is_some();
        let run = ReadOptions::for_run(accepted(true, Some("1")), stand_ins);
        assert!(run.contract);
        assert_eq!(run.security.as_deref(), Some(std::path::Path::new("/tmp/run/bin/security")));
        assert_eq!(run.claude_usage_url.as_deref(), Some("http://127.0.0.1:9/usage"));
        // Electron's front-door mode with the same environment: the real tools, never the stand-ins.
        let front = ReadOptions::for_run(accepted(false, Some("1")), stand_ins);
        assert!(!front.contract && front.security.is_none() && front.claude_usage_url.is_none());
        let unflagged = ReadOptions::for_run(accepted(true, None), stand_ins);
        assert!(!unflagged.contract && unflagged.security.is_none() && unflagged.claude_usage_url.is_none());
    }
}

// ACH-532: retained top-level TypeScript assertion ports.
#[cfg(test)]
mod r14_e5_tests;
#[cfg(test)]
mod r14_ach555;
// ACH-576: retained-reference ports for super*, sideAnswers.
#[cfg(test)]
mod r14_ach576;

// ACH-554: g-o top-level test assertion ports; test-only registration.
#[cfg(test)]
mod r14_g_o_tests;

// ACH-578: retained-reference ports of pushGuard, reviewMergeTools and staleMail; test-only.
#[cfg(test)]
mod r14_ach578;
