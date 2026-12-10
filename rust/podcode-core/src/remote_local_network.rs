//! Whether macOS lets PodCode reach the local network (ACH-D124), for Settings > Remote access: the
//! "remote" family's GET /api/remote/local-network (ACH-373, R12d), ported from server/localNetwork.ts.
//!
//! Since macOS 15 an app needs the Local Network privilege to connect to LAN addresses. There is no
//! API to read it, so the check makes one harmless TCP connection to the default gateway (from the
//! routing table) and reads the answer: connected, refused, reset or timed out is `granted`;
//! EHOSTUNREACH or ENETUNREACH is `blocked`; no LAN gateway or any other answer is `unknown`. It runs
//! only when asked, keeps a result for CACHE_MS, and runs one probe at a time: callers that come while
//! one runs get its answer, fresh or not. Nothing is logged.
//!
//! The platform, release, gateway, connect and clock are injected, so the replay
//! (remote_local_network_tests.rs, testdata/remote_admin) never touches the real network (ALL-D20).
//! In the desktop app the probe runs in Electron's main process (the LAN seam, ACH-374); that one
//! comes in as the `connect` and `gateway` of a check built here.

use serde_json::{json, Value};
use std::future::Future;
use std::pin::Pin;
use std::sync::Mutex;

use crate::js::js_num;
use crate::remote_routes::{check_bind_address, AddressKind};

pub const CACHE_MS: f64 = 30.0 * 1000.0;
pub const PROBE_TIMEOUT_MS: u64 = 1500;
/// Any port does: a refusal is as good an answer as a connection. Nothing is sent.
pub const PROBE_PORT: u16 = 80;

/// What one connection attempt came to (localNetwork.ts ProbeOutcome).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProbeOutcome {
    Connected,
    Timeout,
    /// An errno name, as Node reports it (ECONNREFUSED, EHOSTUNREACH, ...).
    Error(String),
}

/// stateForOutcome: a connect outcome as (state, reason).
pub fn state_for_outcome(outcome: &ProbeOutcome) -> (&'static str, &'static str) {
    match outcome {
        ProbeOutcome::Connected => ("granted", "connected"),
        ProbeOutcome::Timeout => ("granted", "timeout"),
        ProbeOutcome::Error(code) => match code.as_str() {
            "ECONNREFUSED" | "ECONNRESET" => ("granted", "refused"),
            "ETIMEDOUT" => ("granted", "timeout"),
            "EHOSTUNREACH" | "ENETUNREACH" => ("blocked", "unreachable"),
            // EHOSTDOWN (no ARP answer), EACCES, EPERM, ...: not clearly one or the other.
            _ => ("unknown", "ambiguous"),
        },
    }
}

/// parseDefaultGateway: the default IPv4 gateway from `route -n get default`, when it is a private
/// LAN address on a LAN interface. A default route through a VPN (utun, ipsec, ppp, tun, tap, wg) has
/// no LAN gateway to probe.
pub fn parse_default_gateway(route_output: &str) -> Option<String> {
    let field = |name: &str| {
        let pattern = regex::Regex::new(&format!(r"(?m)^\s*{name}:\s*(\S+)\s*$")).expect("a fixed pattern");
        pattern.captures(route_output).and_then(|c| c.get(1)).map(|m| m.as_str().to_string())
    };
    let gateway = field("gateway")?;
    let iface = field("interface").unwrap_or_default();
    if ["utun", "ipsec", "ppp", "tun", "tap", "wg"].iter().any(|p| iface.starts_with(p)) {
        return None;
    }
    match check_bind_address(&Value::String(gateway)) {
        Ok(ok) if ok.kind == AddressKind::Lan && ok.family == 4 => Some(ok.address),
        _ => None,
    }
}

/// Settings' line for each reason.
pub fn message(reason: &str) -> &'static str {
    match reason {
        "connected" | "refused" | "timeout" => "PodCode can reach the local network.",
        "unreachable" => "PodCode cannot reach the local network. Allow it in System Settings > Privacy & Security > Local Network, or check whether a VPN blocks LAN traffic.",
        "no-gateway" => "No local network router was found to check against (no Wi-Fi or Ethernet, or the default route goes through a VPN).",
        "not-macos" => "This system has no Local Network permission.",
        "not-required" => "This macOS version has no Local Network permission.",
        _ => "The check could not tell whether PodCode may reach the local network.",
    }
}

/// One answer: LocalNetworkStatus.
#[derive(Debug, Clone, PartialEq)]
pub struct LocalNetworkStatus {
    pub state: &'static str,
    pub reason: &'static str,
    pub checked_at: f64,
}

impl LocalNetworkStatus {
    pub fn to_json(&self) -> Value {
        json!({ "state": self.state, "reason": self.reason, "message": message(self.reason), "checkedAt": js_num(self.checked_at) })
    }
}

pub type BoxFuture<T> = Pin<Box<dyn Future<Output = T> + Send>>;
/// The default gateway, or None; Err: the lookup itself failed (both read as no gateway).
pub type GatewayFn = Box<dyn Fn() -> BoxFuture<Result<Option<String>, String>> + Send + Sync>;
/// One connection to (host, port) within a timeout in ms; Err: the attempt itself failed.
pub type ConnectFn = Box<dyn Fn(String, u16, u64) -> BoxFuture<Result<ProbeOutcome, String>> + Send + Sync>;

pub struct Options {
    /// process.platform's name: darwin, linux, win32.
    pub platform: String,
    /// os.release(): Darwin 24 is macOS 15, the first with Local Network privacy.
    pub release: String,
    pub gateway: GatewayFn,
    pub connect: ConnectFn,
    pub now: crate::remote_store::Clock,
}

struct Kept {
    last: Option<LocalNetworkStatus>,
    /// Probes finished so far: a caller that waited while one ran takes its answer.
    finished: u64,
}

/// LocalNetworkCheck: the kept result when fresh enough, else a new probe, one at a time.
pub struct LocalNetworkCheck {
    options: Options,
    kept: Mutex<Kept>,
    running: tokio::sync::Mutex<()>,
}

impl LocalNetworkCheck {
    pub fn new(options: Options) -> Self {
        LocalNetworkCheck { options, kept: Mutex::new(Kept { last: None, finished: 0 }), running: tokio::sync::Mutex::new(()) }
    }

    pub async fn check(&self, fresh: bool) -> LocalNetworkStatus {
        let seen = {
            let kept = self.kept.lock().unwrap();
            if let Some(last) = kept.last.as_ref().filter(|last| !fresh && (self.options.now)() - last.checked_at < CACHE_MS) {
                return last.clone();
            }
            kept.finished
        };
        let _one = self.running.lock().await;
        {
            let kept = self.kept.lock().unwrap();
            if kept.finished != seen {
                if let Some(last) = &kept.last {
                    return last.clone();
                }
            }
        }
        let result = self.probe().await;
        let mut kept = self.kept.lock().unwrap();
        kept.last = Some(result.clone());
        kept.finished += 1;
        result
    }

    async fn probe(&self) -> LocalNetworkStatus {
        let result = |state, reason| LocalNetworkStatus { state, reason, checked_at: (self.options.now)() };
        if self.options.platform != "darwin" {
            return result("granted", "not-macos");
        }
        if js_parse_int(&self.options.release).unwrap_or(0) < 24 {
            return result("granted", "not-required");
        }
        let gateway = (self.options.gateway)().await.unwrap_or(None).filter(|g| !g.is_empty());
        let Some(gateway) = gateway else { return result("unknown", "no-gateway") };
        match (self.options.connect)(gateway, PROBE_PORT, PROBE_TIMEOUT_MS).await {
            Ok(outcome) => {
                let (state, reason) = state_for_outcome(&outcome);
                result(state, reason)
            }
            Err(_) => result("unknown", "ambiguous"),
        }
    }
}

/// Number.parseInt(text, 10) for a release string: leading spaces, a sign, then digits; None for NaN.
fn js_parse_int(text: &str) -> Option<i64> {
    let t = text.trim_start();
    let (sign, rest) = match t.as_bytes().first() {
        Some(b'-') => (-1, &t[1..]),
        Some(b'+') => (1, &t[1..]),
        _ => (1, t),
    };
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    digits.parse::<i64>().ok().map(|n| sign * n)
}

/// This machine's check: its platform and kernel release, `route -n get default`, and a real TCP
/// connect. Only the remote family's GET /api/remote/local-network runs it, when Settings asks.
pub fn system() -> LocalNetworkCheck {
    LocalNetworkCheck::new(Options {
        platform: node_platform().to_string(),
        release: kernel_release(),
        gateway: Box::new(|| Box::pin(async { Ok(parse_default_gateway(&route_table().await)) })),
        connect: Box::new(|host, port, timeout_ms| Box::pin(tcp_probe(host, port, timeout_ms))),
        now: crate::remote_store::system_clock(),
    })
}

/// process.platform's name for this build.
pub fn node_platform() -> &'static str {
    match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    }
}

/// os.release(): the kernel release (uname -r), "" when it cannot be read.
pub fn kernel_release() -> String {
    #[cfg(unix)]
    {
        let mut name: libc::utsname = unsafe { std::mem::zeroed() };
        if unsafe { libc::uname(&mut name) } == 0 {
            let release = unsafe { std::ffi::CStr::from_ptr(name.release.as_ptr()) };
            return release.to_string_lossy().into_owned();
        }
    }
    String::new()
}

async fn route_table() -> String {
    let run = tokio::process::Command::new("/sbin/route").args(["-n", "get", "default"]).kill_on_drop(true).output();
    match tokio::time::timeout(std::time::Duration::from_millis(2000), run).await {
        Ok(Ok(output)) => String::from_utf8_lossy(&output.stdout).into_owned(),
        _ => String::new(),
    }
}

async fn tcp_probe(host: String, port: u16, timeout_ms: u64) -> Result<ProbeOutcome, String> {
    let connect = tokio::net::TcpStream::connect((host.as_str(), port));
    match tokio::time::timeout(std::time::Duration::from_millis(timeout_ms), connect).await {
        Err(_) => Ok(ProbeOutcome::Timeout),
        Ok(Ok(_stream)) => Ok(ProbeOutcome::Connected),
        Ok(Err(err)) => Ok(ProbeOutcome::Error(errno_name(&err).to_string())),
    }
}

/// The errno name Node gives a failed connect, for the ones the check reads.
fn errno_name(err: &std::io::Error) -> &'static str {
    use std::io::ErrorKind::*;
    match err.kind() {
        ConnectionRefused => "ECONNREFUSED",
        ConnectionReset => "ECONNRESET",
        TimedOut => "ETIMEDOUT",
        HostUnreachable => "EHOSTUNREACH",
        NetworkUnreachable => "ENETUNREACH",
        PermissionDenied => "EACCES",
        _ => "UNKNOWN",
    }
}

#[cfg(test)]
#[path = "remote_local_network_tests.rs"]
pub(crate) mod tests;
