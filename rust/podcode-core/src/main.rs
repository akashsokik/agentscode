//! podcode-core (ACH-253 spike): the Rust sidecar the Electron main process starts beside the
//! TypeScript server. For now it answers GET /healthz only.
//!
//!   podcode-core --port <n>     listen on 127.0.0.1:<n> (0: a free port)
//!
//! Once it listens it prints one line, `podcode-core listening on 127.0.0.1:<port>`, so a parent that
//! passed 0 learns the port. It exits when its parent goes: its stdin is a pipe from the parent, and
//! the pipe's end (EOF) means the parent closed it or died, on every platform; SIGTERM and Ctrl-C end
//! it too.

use axum::{routing::get, Json, Router};
use std::{net::SocketAddr, time::Instant};
use tokio::io::AsyncReadExt;

fn port_from_args() -> Result<u16, String> {
    let mut args = std::env::args().skip(1);
    let mut port: Option<u16> = None;
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--port" => {
                let value = args.next().ok_or("--port needs a value")?;
                port = Some(value.parse().map_err(|_| format!("not a port: {value}"))?);
            }
            "--version" => {
                println!("podcode-core {}", env!("CARGO_PKG_VERSION"));
                std::process::exit(0);
            }
            other => return Err(format!("unknown argument: {other}")),
        }
    }
    port.ok_or_else(|| "usage: podcode-core --port <n>".to_string())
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
    let port = match port_from_args() {
        Ok(port) => port,
        Err(why) => {
            eprintln!("podcode-core: {why}");
            std::process::exit(2);
        }
    };
    let app = Router::new().route(
        "/healthz",
        get(|| async {
            Json(serde_json::json!({ "ok": true, "name": "podcode-core", "version": env!("CARGO_PKG_VERSION") }))
        }),
    );
    let listener = match tokio::net::TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], port))).await {
        Ok(listener) => listener,
        Err(err) => {
            eprintln!("podcode-core: cannot listen on 127.0.0.1:{port}: {err}");
            std::process::exit(1);
        }
    };
    let bound = listener.local_addr().map(|a| a.port()).unwrap_or(port);
    println!("podcode-core listening on 127.0.0.1:{bound} ({} µs)", started.elapsed().as_micros());
    let shutdown = async {
        tokio::select! {
            _ = parent_gone() => {}
            _ = terminated() => {}
        }
    };
    if let Err(err) = axum::serve(listener, app).with_graceful_shutdown(shutdown).await {
        eprintln!("podcode-core: {err}");
        std::process::exit(1);
    }
}
