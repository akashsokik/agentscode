//! podcode-core: PodCode's Rust core (ACH-251).
//!
//!   podcode-core --port <n>                                    the sidecar: GET /healthz only (ACH-253)
//!   podcode-core --port <n> --upstream <m> [--data-dir <dir>]  the front door (ACH-258): every request
//!                                                              and upgrade to 127.0.0.1:<m>
//!
//! It listens on 127.0.0.1:<n> (0: a free port) and prints one line, `podcode-core listening on
//! 127.0.0.1:<port>`, once it does. It exits when its parent goes (its stdin, a pipe from the parent,
//! ends), on SIGTERM or on Ctrl-C. As the front door it reads `<data dir>/rust.json` and holds
//! `<data dir>/rust-core.lock` while it runs (switches.rs).

mod events;
mod family;
mod proxy;
mod switches;
#[cfg(test)]
mod proxy_tests;

use std::{net::SocketAddr, path::PathBuf, sync::Arc, time::Instant};
use tokio::io::AsyncReadExt;

struct Args {
    port: u16,
    upstream: Option<u16>,
    data_dir: Option<PathBuf>,
}

fn args() -> Result<Args, String> {
    let mut it = std::env::args().skip(1);
    let (mut port, mut upstream, mut data_dir) = (None, None, None);
    let num = |name: &str, v: Option<String>| -> Result<u16, String> {
        let v = v.ok_or(format!("{name} needs a value"))?;
        v.parse().map_err(|_| format!("not a port: {v}"))
    };
    while let Some(arg) = it.next() {
        match arg.as_str() {
            "--port" => port = Some(num("--port", it.next())?),
            "--upstream" => upstream = Some(num("--upstream", it.next())?),
            "--data-dir" => data_dir = Some(PathBuf::from(it.next().ok_or("--data-dir needs a value")?)),
            "--version" => {
                println!("podcode-core {}", env!("CARGO_PKG_VERSION"));
                std::process::exit(0);
            }
            other => return Err(format!("unknown argument: {other}")),
        }
    }
    Ok(Args { port: port.ok_or("usage: podcode-core --port <n> [--upstream <m> [--data-dir <dir>]]")?, upstream, data_dir })
}

/// Resolves when the parent is gone: stdin reaches its end (or fails).
async fn parent_gone() {
    let mut stdin = tokio::io::stdin();
    let mut buf = [0u8; 256];
    loop {
        match stdin.read(&mut buf).await {
            Ok(0) | Err(_) => return,
            Ok(_) => continue,
        }
    }
}

async fn terminated() {
    #[cfg(unix)]
    {
        let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).expect("SIGTERM handler");
        tokio::select! {
            _ = term.recv() => {}
            _ = tokio::signal::ctrl_c() => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let started = Instant::now();
    let args = match args() {
        Ok(args) => args,
        Err(why) => {
            eprintln!("podcode-core: {why}");
            std::process::exit(2);
        }
    };
    // The front door's switches and lock, before it listens: a second core on the same data dir stops here.
    let mut _lock = None;
    let front = if let Some(upstream) = args.upstream {
        let dir = switches::data_dir(args.data_dir.clone());
        let (switches, warning) = switches::read(&dir);
        if let Some(warning) = warning {
            eprintln!("podcode-core: {warning}");
        }
        match switches::Lock::acquire(&dir, &switches.rust_families()) {
            Ok(lock) => _lock = Some(lock),
            Err(why) => {
                eprintln!("podcode-core: {why}");
                std::process::exit(1);
            }
        }
        let families = family::enabled(&switches);
        Some(Arc::new(proxy::Front { upstream, hooks: Arc::new(events::NoHooks), families, context: family::Context { data_dir: dir, upstream } }))
    } else {
        None
    };
    let listener = match tokio::net::TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], args.port))).await {
        Ok(listener) => listener,
        Err(err) => {
            eprintln!("podcode-core: cannot listen on 127.0.0.1:{}: {err}", args.port);
            std::process::exit(1);
        }
    };
    let bound = listener.local_addr().map(|a| a.port()).unwrap_or(args.port);
    match &front {
        Some(front) => println!("podcode-core listening on 127.0.0.1:{bound} (front door to 127.0.0.1:{}; {} µs)", front.upstream, started.elapsed().as_micros()),
        None => println!("podcode-core listening on 127.0.0.1:{bound} ({} µs)", started.elapsed().as_micros()),
    }
    let serve = proxy::serve(listener, front);
    tokio::select! {
        _ = serve => {}
        _ = parent_gone() => {}
        _ = terminated() => {}
    }
    // _lock drops here: the lock file goes with the process.
}
