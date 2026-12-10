//! Settings > Remote access (ACH-85), ported from server/remoteControl.ts for the "remote" family
//! (ACH-373, R12d): the listener's switch, address and port, its state, the pairing link, the devices
//! and revoke. Off by default; when on it binds the chosen private-network address, or the machine's
//! Tailscale address when none is chosen. A failure to listen is a state Settings shows (port in use,
//! address not on this machine), never a crash, and is tried again after RETRY_MS (but not a
//! listen-failed), so a Tailscale that comes up after PodCode still gets its listener.
//!
//! It is sans-IO: the machine's interfaces and the listener come in through `Env`, and a retry is a
//! flag the caller turns into a timer (`retry_pending`, `fire_retry`). The routes are the local app's
//! only (the front door's gate: a local Host and the user's key), never the LAN listener's, so a
//! paired device cannot pair others or change any of this.

use serde_json::{json, Value};
use std::io;

use crate::js::js_num;
use crate::remote_edge::Binding;
use crate::remote_routes::{candidate_addresses, check_bind_address, host_for, AddressKind};
use crate::remote_store::{valid_port, RemoteAccess, RemoteConfig};

pub const RETRY_MS: u64 = 30 * 1000;

/// os.networkInterfaces(), in its order: each interface's name and its addresses (address, internal).
pub type Interfaces = [(String, Vec<(String, bool)>)];

/// Why a listen failed (Node's err.code, as remoteControl.ts listenError reads it).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ListenFailure {
    /// EADDRINUSE.
    InUse,
    /// EADDRNOTAVAIL.
    NotAvailable,
    /// Anything else, with its message.
    Other(String),
}

impl ListenFailure {
    pub fn from_io(err: &io::Error) -> ListenFailure {
        match err.kind() {
            io::ErrorKind::AddrInUse => ListenFailure::InUse,
            io::ErrorKind::AddrNotAvailable => ListenFailure::NotAvailable,
            _ => ListenFailure::Other(err.to_string()),
        }
    }
}

/// The listener RemoteControl turns on and off: at most one bound at a time.
pub trait Listener {
    /// Binds and serves `binding`.
    fn listen(&mut self, binding: &Binding) -> Result<(), ListenFailure>;
    /// Stops serving `binding` and ends its connections.
    fn close(&mut self, binding: &Binding);
}

/// What RemoteControl works with: remote.json, the machine's addresses, the listener.
pub struct Env<'a> {
    pub access: &'a mut RemoteAccess,
    pub interfaces: &'a Interfaces,
    pub listener: &'a mut dyn Listener,
}

/// A state Settings shows: `{ code, message }`.
#[derive(Debug, Clone, PartialEq)]
pub struct StateError {
    pub code: &'static str,
    pub message: String,
}

/// A refusal: an HttpError (`{ error }`) or a RemoteRefusal (400, `{ error, code }`).
#[derive(Debug, Clone, PartialEq)]
pub enum Refusal {
    Http(u16, String),
    Code(&'static str, String),
}

impl Refusal {
    pub fn status(&self) -> u16 {
        match self {
            Refusal::Http(status, _) => *status,
            Refusal::Code(..) => 400,
        }
    }
    pub fn to_json(&self) -> Value {
        match self {
            Refusal::Http(_, message) => json!({ "error": message }),
            Refusal::Code(code, message) => json!({ "error": message, "code": code }),
        }
    }
}

/// PATCH /api/remote's changes, checked: `Some` for each field the body had.
#[derive(Debug, Default, Clone, PartialEq)]
pub struct Changes {
    pub enabled: Option<bool>,
    pub address: Option<Option<String>>,
    pub port: Option<u16>,
}

fn listen_error(failure: &ListenFailure, binding: &Binding) -> StateError {
    match failure {
        ListenFailure::InUse => StateError { code: "port-in-use", message: format!("Port {} is in use on {}. Choose another port.", binding.port, binding.address) },
        ListenFailure::NotAvailable => StateError { code: "address-not-on-machine", message: format!("{} is not an address of this machine right now.", binding.address) },
        ListenFailure::Other(message) => StateError { code: "listen-failed", message: format!("Remote access could not start: {message}") },
    }
}

/// pairingLink (shared/remote.ts).
pub fn pairing_link(host: &str, port: u16, code: &str) -> String {
    format!("podcode://{}:{port}/pair#{code}", if host.contains(':') { format!("[{host}]") } else { host.to_string() })
}

/// RemoteControl: what is bound, the state's error, whether PodCode is stopping, and a retry due.
#[derive(Debug, Default)]
pub struct RemoteControl {
    bound: Option<Binding>,
    error: Option<StateError>,
    stopped: bool,
    retry: bool,
}

impl RemoteControl {
    pub fn new() -> Self {
        Self::default()
    }

    /// Where it listens now, if it does (no error).
    pub fn listening(&self) -> Option<&Binding> {
        self.bound.as_ref().filter(|_| self.error.is_none())
    }

    /// GET /api/remote.
    pub fn status(&self, access: &mut RemoteAccess, interfaces: &Interfaces) -> Value {
        let config = access.settings();
        let listening = self.listening();
        let state = if self.error.is_some() { "error" } else if listening.is_some() { "listening" } else { "off" };
        let pairing = match listening {
            Some(_) => access.pairing_info().map(|at| json!({ "expiresAt": js_num(at) })).unwrap_or(Value::Null),
            None => Value::Null,
        };
        json!({
            "enabled": config.enabled,
            "address": config.address,
            "port": config.port,
            "state": state,
            "error": self.error.as_ref().map(|e| json!({ "code": e.code, "message": e.message })),
            "url": listening.map(|b| format!("http://{}", host_for(&b.address, b.port))),
            "addresses": candidate_addresses(interfaces).iter().map(|c| c.to_json()).collect::<Vec<_>>(),
            "devices": access.devices().iter().map(|d| d.to_json()).collect::<Vec<_>>(),
            "pairing": pairing,
        })
    }

    /// At launch: listen if the user turned remote access on before.
    pub fn start(&mut self, env: &mut Env) -> io::Result<Value> {
        self.stopped = false;
        self.apply(env)
    }

    /// PATCH /api/remote's body, checked before anything changes: `{ enabled?, address?, port? }`.
    pub fn check_update(body: Option<&Value>) -> Result<Changes, Refusal> {
        let empty = serde_json::Map::new();
        let input = match body {
            Some(Value::Object(map)) => map,
            _ => &empty,
        };
        let mut changes = Changes::default();
        if let Some(enabled) = input.get("enabled") {
            changes.enabled = Some(enabled.as_bool().ok_or_else(|| Refusal::Http(400, "enabled must be true or false.".into()))?);
        }
        if let Some(address) = input.get("address") {
            changes.address = Some(match address {
                Value::Null => None,
                other => Some(check_bind_address(other).map_err(|reason| Refusal::Code("address-refused", reason.to_string()))?.address),
            });
        }
        if let Some(port) = input.get("port") {
            changes.port = Some(valid_port(Some(port)).ok_or_else(|| Refusal::Http(400, "Choose a port from 1024 to 65535.".into()))?);
        }
        Ok(changes)
    }

    /// Applies checked changes to the settings as they are now, then the state.
    pub fn update(&mut self, changes: &Changes, env: &mut Env) -> io::Result<Value> {
        let now = env.access.settings();
        let next = RemoteConfig {
            enabled: changes.enabled.unwrap_or(now.enabled),
            address: changes.address.clone().unwrap_or_else(|| now.address.clone()),
            port: changes.port.unwrap_or(now.port),
        };
        if next != now {
            env.access.configure(next)?;
        }
        self.apply(env)
    }

    fn apply(&mut self, env: &mut Env) -> io::Result<Value> {
        self.retry = false;
        let config = env.access.settings();
        if !config.enabled || self.stopped {
            self.close_server(env);
            self.error = None;
            return Ok(self.status(env.access, env.interfaces));
        }
        let candidates = candidate_addresses(env.interfaces);
        let address = match config.address.clone() {
            Some(address) => address,
            None => {
                let Some(tailscale) = candidates.iter().find(|c| c.kind == AddressKind::Tailscale) else {
                    let message = if candidates.is_empty() {
                        "This machine has no Tailscale or private LAN address. Start Tailscale, or join a private network."
                    } else {
                        "This machine has no Tailscale address. Start Tailscale, or choose one of its LAN addresses."
                    };
                    return Ok(self.fail(StateError { code: "no-private-address", message: message.into() }, env));
                };
                let address = tailscale.address.clone();
                env.access.configure(RemoteConfig { address: Some(address.clone()), ..config.clone() })?;
                address
            }
        };
        if !candidates.iter().any(|c| c.address == address) {
            let message = format!("{address} is not an address of this machine right now. Is Tailscale running?");
            return Ok(self.fail(StateError { code: "address-not-on-machine", message }, env));
        }
        let binding = Binding { address, port: config.port };
        if self.error.is_none() && self.bound.as_ref().is_some_and(|b| b.address == binding.address && b.port == binding.port) {
            return Ok(self.status(env.access, env.interfaces));
        }
        self.close_server(env);
        if let Err(failure) = env.listener.listen(&binding) {
            env.listener.close(&binding);
            return Ok(self.fail(listen_error(&failure, &binding), env));
        }
        // The address and port only: never a pairing code or token.
        println!("[remote] Remote access is on at {}.", host_for(&binding.address, binding.port));
        self.bound = Some(binding);
        self.error = None;
        Ok(self.status(env.access, env.interfaces))
    }

    fn fail(&mut self, error: StateError, env: &mut Env) -> Value {
        self.close_server(env);
        eprintln!("[remote] {}", error.message);
        self.retry = error.code != "listen-failed" && !self.stopped;
        self.error = Some(error);
        self.status(env.access, env.interfaces)
    }

    fn close_server(&mut self, env: &mut Env) {
        let bound = self.bound.take();
        env.access.cancel_pairing();
        if let Some(binding) = bound {
            env.listener.close(&binding);
        }
    }

    /// Whether a retry is due RETRY_MS after the last change.
    pub fn retry_pending(&self) -> bool {
        self.retry
    }

    /// The retry timer firing: apply again, if it is still due.
    pub fn fire_retry(&mut self, env: &mut Env) -> io::Result<Option<Value>> {
        if !self.retry {
            return Ok(None);
        }
        self.apply(env).map(Some)
    }

    /// When PodCode stops: close the listener, keep the setting for next time.
    pub fn stop(&mut self, env: &mut Env) {
        self.stopped = true;
        self.retry = false;
        self.close_server(env);
    }

    /// POST /api/remote/pairing: a new link (the last one stops working); only while listening.
    pub fn create_pairing(&self, access: &mut RemoteAccess) -> Result<Value, Refusal> {
        let Some(bound) = self.listening() else { return Err(Refusal::Http(409, "Turn remote access on first.".into())) };
        let (code, expires_at) = access.create_pairing();
        Ok(json!({ "link": pairing_link(&bound.address, bound.port, &code), "expiresAt": js_num(expires_at) }))
    }

    /// DELETE /api/remote/devices/:id. Ok(()): revoked (remote.json written).
    pub fn revoke(access: &mut RemoteAccess, id: &str) -> Result<(), Refusal> {
        match access.revoke(id) {
            Ok(true) => Ok(()),
            Ok(false) => Err(Refusal::Http(404, "No paired device with that id.".into())),
            Err(err) => Err(Refusal::Http(500, err.to_string())),
        }
    }
}

/// The admin routes, as Express matches them on the local app: case-sensitive, one trailing slash
/// allowed, HEAD as GET.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AdminRoute {
    Status,
    Update,
    CreatePairing,
    CancelPairing,
    LocalNetwork,
    Devices,
    /// The device id, percent-decoded.
    Revoke(String),
}

pub fn admin_route(method: &str, path: &str) -> Option<AdminRoute> {
    let path = path.strip_suffix('/').filter(|p| !p.is_empty()).unwrap_or(path);
    let get = method == "GET" || method == "HEAD";
    match (path, method) {
        ("/api/remote", _) if get => Some(AdminRoute::Status),
        ("/api/remote", "PATCH") => Some(AdminRoute::Update),
        ("/api/remote/pairing", "POST") => Some(AdminRoute::CreatePairing),
        ("/api/remote/pairing", "DELETE") => Some(AdminRoute::CancelPairing),
        ("/api/remote/local-network", _) if get => Some(AdminRoute::LocalNetwork),
        ("/api/remote/devices", _) if get => Some(AdminRoute::Devices),
        (other, "DELETE") => {
            let id = other.strip_prefix("/api/remote/devices/")?;
            if id.is_empty() || id.contains('/') {
                return None;
            }
            crate::remote_routes::decode_uri_component(id).map(AdminRoute::Revoke)
        }
        _ => None,
    }
}

/// Whether `?fresh=1` asks for a new Local Network probe: exactly one `fresh`, equal to "1".
pub fn fresh_query(query: Option<&str>) -> bool {
    let values: Vec<String> = query
        .unwrap_or("")
        .split('&')
        .filter_map(|pair| {
            let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
            let decode = |s: &str| crate::remote_routes::decode_uri_component(&s.replace('+', " "));
            (decode(key).as_deref() == Some("fresh")).then(|| decode(value).unwrap_or_default())
        })
        .collect();
    values.len() == 1 && values[0] == "1"
}

/// An admin answer: its status, Cache-Control when it has one, and its JSON body (None: empty, 204).
#[derive(Debug, Clone, PartialEq)]
pub struct AdminAnswer {
    pub status: u16,
    pub no_store: bool,
    pub body: Option<Value>,
}

impl AdminAnswer {
    fn json(status: u16, body: Value) -> AdminAnswer {
        AdminAnswer { status, no_store: false, body: Some(body) }
    }
    fn refused(refusal: Refusal) -> AdminAnswer {
        AdminAnswer::json(refusal.status(), refusal.to_json())
    }
}

/// Answers an admin route but the Local Network check (the caller's: it probes, asynchronously).
/// `body`: the parsed JSON body, None when there was none to parse. Ok(None): LocalNetwork.
pub fn answer(control: &mut RemoteControl, route: &AdminRoute, body: Option<&Value>, env: &mut Env) -> Option<AdminAnswer> {
    let io_error = |err: io::Error| AdminAnswer::json(500, json!({ "error": err.to_string() }));
    Some(match route {
        AdminRoute::Status => AdminAnswer::json(200, control.status(env.access, env.interfaces)),
        AdminRoute::Update => match RemoteControl::check_update(body) {
            Err(refusal) => AdminAnswer::refused(refusal),
            Ok(changes) => control.update(&changes, env).map(|status| AdminAnswer::json(200, status)).unwrap_or_else(io_error),
        },
        // Shown once: never cached, never logged, never kept on disk.
        AdminRoute::CreatePairing => {
            let mut answer = match control.create_pairing(env.access) {
                Ok(pairing) => AdminAnswer::json(201, pairing),
                Err(refusal) => AdminAnswer::refused(refusal),
            };
            answer.no_store = true;
            answer
        }
        AdminRoute::CancelPairing => {
            env.access.cancel_pairing();
            AdminAnswer { status: 204, no_store: false, body: None }
        }
        AdminRoute::Devices => AdminAnswer::json(200, Value::Array(env.access.devices().iter().map(|d| d.to_json()).collect())),
        AdminRoute::Revoke(id) => match RemoteControl::revoke(env.access, id) {
            Ok(()) => AdminAnswer { status: 204, no_store: false, body: None },
            Err(refusal) => AdminAnswer::refused(refusal),
        },
        AdminRoute::LocalNetwork => return None,
    })
}

#[cfg(test)]
#[path = "remote_control_tests.rs"]
mod tests;
