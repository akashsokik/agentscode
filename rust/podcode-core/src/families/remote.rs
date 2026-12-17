//! The "remote" family (ACH-373, R12d of docs/rust-migration/PLAN.md): with rust.json's `front` and
//! `families.remote` on Rust, podcode-core is remote access's network edge and remote.json's only
//! writer. TypeScript serves what a paired device may reach behind it, at /__remote on its loopback
//! port, and never binds, pairs, revokes or writes remote.json (server/index.ts, remoteServer.ts
//! createInternalRemote). Off by default; then none of this runs and TypeScript does it all as before.
//!
//! On the front door (local, behind its gate: a local Host and the user's key) it answers Settings >
//! Remote access, as server/remoteControl.ts did (remote_control.rs, replayed byte for byte):
//!
//!   GET|PATCH /api/remote, POST|DELETE /api/remote/pairing, GET /api/remote/devices,
//!   DELETE /api/remote/devices/:id, GET /api/remote/local-network
//!
//! and it refuses /__remote, which only its own LAN listener may reach (it dials TypeScript's port).
//!
//! The LAN listener binds the chosen private-network address. Each request and socket goes through
//! the edge (remote_edge.rs: Host, Origin, the device's token, pairing, hello, prove, the remote-route
//! filter, the socket gate), with the peer taken from the socket alone. What the edge lets through
//! goes to TypeScript's internal app rewritten by remote_forward.rs (the device's own caller headers
//! and token stripped, the user's key and the device's id set), with no event hooks: the front door's
//! /ws merging never touches a device's feed. With no user key yet nothing is forwarded (503).
//! Revoking a device writes remote.json and ends the device's connections and sockets here. Under
//! "core": "ts" it then tells TypeScript (POST /__remote/revoked/:id), which ends what it holds for the
//! device. Under "core": "rust" TypeScript holds nothing of a device's (the core serves its requests,
//! sockets, terminals, tabs and mail), so the core's own revoke is the whole of it and TypeScript is
//! never asked (ACH-484): a core-only PodCode revokes with no TypeScript server at all.
//!
//! Contract runs only (PODCODE_CONTRACT=1 with an accepted contract key, the server mode): with
//! PODCODE_CONTRACT_REMOTE_LOOPBACK=<a Tailscale or LAN address>, that address is the machine's only
//! one and the listener binds 127.0.0.1 in its place, so the suite can pair against it without
//! touching a real network (ALL-D20). Anywhere else the variable is ignored and loopback is never bound.

use crate::events::NoHooks;
use crate::family::{Context, Family, Reply};
use crate::proxy::{self, full, Body, BoxError, Front};
use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::{body::Incoming, header, Request, Response, StatusCode};
use hyper::{server::conn::http1, service::service_fn};
use hyper_util::rt::TokioIo;
use podcode_core::remote_control::{self, AdminAnswer, AdminRoute, Env, ListenFailure, Listener, RemoteControl, RETRY_MS};
use podcode_core::remote_edge::{self, Binding, EdgeRequest, Identity, UpgradeRequest, UpgradeVerdict, Verdict, PAIR_BODY_LIMIT, PAIR_PATH, PROVE_PATH};
use podcode_core::remote_forward::{internal_target, rewrite_headers, INTERNAL_PREFIX, USER_HEADER};
use podcode_core::remote_local_network::{self, LocalNetworkCheck};
use podcode_core::remote_routes::{check_bind_address, AddressKind, Socket};
use podcode_core::remote_store::{os_entropy, system_clock, RemoteAccess};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::Duration;
use tokio::sync::Notify;

/// The largest JSON body the local app's express.json reads.
const JSON_LIMIT: usize = 2 * 1024 * 1024;
/// How long a body may take to arrive.
const BODY_TIME: Duration = Duration::from_secs(10);

static CONTRACT_RUN: OnceLock<bool> = OnceLock::new();

/// main.rs: whether this is a contract run (its key accepted, server mode). Once.
pub fn set_contract_run(accepted: bool) {
    let _ = CONTRACT_RUN.set(accepted);
}

/// The contract-only loopback: the address that stands for this machine's, only in a contract run
/// and only a Tailscale or private-LAN one. None anywhere else: the listener never binds loopback.
pub fn contract_loopback(contract_run: bool, value: Option<&str>) -> Option<String> {
    if !contract_run {
        return None;
    }
    let ok = check_bind_address(&Value::String(value?.to_string())).ok()?;
    matches!(ok.kind, AddressKind::Tailscale | AddressKind::Lan).then_some(ok.address)
}

#[derive(Default)]
pub struct RemoteFamily {
    remote: OnceLock<Arc<Remote>>,
}

impl RemoteFamily {
    pub fn new() -> Self {
        Self::default()
    }

    /// The Local Network check Settings uses, once booted: for the machines side's classify
    /// (ACH-376), so both share one cache and one probe at a time.
    #[allow(dead_code)] // ACH-376 wires the machines side
    pub fn local_network(&self) -> Option<Arc<LocalNetworkCheck>> {
        self.remote.get().map(|remote| remote.check.clone())
    }
}

fn is_internal(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    lower == INTERNAL_PREFIX || lower.starts_with(&format!("{INTERNAL_PREFIX}/"))
}

impl Family for RemoteFamily {
    fn name(&self) -> &'static str {
        "remote"
    }

    fn owns(&self, req: &Request<Incoming>) -> bool {
        is_internal(req.uri().path()) || remote_control::admin_route(req.method().as_str(), req.uri().path()).is_some()
    }

    fn handle<'a>(&'a self, req: Request<Incoming>, ctx: &'a Context) -> Reply<'a> {
        Box::pin(async move {
            // Only this family's LAN listener reaches TypeScript's internal app, on its own port.
            if is_internal(req.uri().path()) {
                return Ok(json_response(StatusCode::NOT_FOUND, false, &json!({ "error": "Not found." }), false));
            }
            let Some(remote) = self.remote.get().cloned() else { return Err(req) };
            remote.admin(req, ctx).await
        })
    }

    fn boot(&self, front: &Arc<Front>) {
        // Once: a second call (two boot loops after a merge, say) never loads remote.json again.
        if self.remote.get().is_some() {
            return;
        }
        let loopback = contract_loopback(CONTRACT_RUN.get().copied().unwrap_or(false), std::env::var("PODCODE_CONTRACT_REMOTE_LOOPBACK").ok().as_deref());
        let remote = Remote::new(front, loopback, remote_local_network::system());
        if self.remote.set(remote.clone()).is_ok() {
            remote.start();
        }
    }

    fn stop(&self) {
        if let Some(remote) = self.remote.get() {
            remote.stop();
        }
    }
}

fn json_response(status: StatusCode, no_store: bool, body: &Value, head: bool) -> Response<Body> {
    let text = body.to_string();
    let length = text.len();
    let mut response = full(status, "application/json; charset=utf-8", if head { String::new() } else { text });
    if head {
        response.headers_mut().insert(header::CONTENT_LENGTH, length.into());
    }
    if no_store {
        response.headers_mut().insert(header::CACHE_CONTROL, header::HeaderValue::from_static("no-store"));
    }
    response
}

fn empty(status: StatusCode) -> Response<Body> {
    Response::builder().status(status).body(Full::new(Bytes::new()).map_err(|never| match never {}).boxed_unsync()).unwrap()
}

/// remote.json, the control, the listener, and what reaches TypeScript.
pub struct Remote {
    me: Weak<Remote>,
    front: Weak<Front>,
    upstream: u16,
    inner: Mutex<Inner>,
    check: Arc<LocalNetworkCheck>,
    loopback: Option<String>,
    conns: Mutex<Conns>,
    retry: Mutex<Option<tokio::task::AbortHandle>>,
    /// Under core=rust: what a device's request reaches instead of TypeScript (ACH-420).
    devices: super::remote_device::DeviceApp,
    /// The terminals of a listener that closed (device, terminal), until they are ended (ACH-569).
    ending: Mutex<Vec<(String, String)>>,
}

struct Inner {
    access: RemoteAccess,
    control: RemoteControl,
    lan: Lan,
}

impl Remote {
    fn new(front: &Arc<Front>, loopback: Option<String>, check: LocalNetworkCheck) -> Arc<Remote> {
        let mut access = RemoteAccess::new(&front.context.data_dir, system_clock(), os_entropy());
        access.load();
        Arc::new_cyclic(|me| Remote {
            me: me.clone(),
            front: Arc::downgrade(front),
            upstream: front.upstream,
            inner: Mutex::new(Inner { access, control: RemoteControl::new(), lan: Lan { remote: me.clone(), running: None, generation: 0 } }),
            check: Arc::new(check),
            loopback,
            conns: Mutex::new(Conns::default()),
            retry: Mutex::new(None),
            devices: super::remote_device::DeviceApp::default(),
            ending: Mutex::default(),
        })
    }

    fn interfaces(&self) -> Vec<(String, Vec<(String, bool)>)> {
        match &self.loopback {
            Some(address) => vec![("contract0".to_string(), vec![(address.clone(), false)])],
            None => system_interfaces(),
        }
    }

    /// Runs `f` on the control with its environment, then (re)arms the retry it may want.
    fn with_control<T>(&self, f: impl FnOnce(&mut RemoteControl, &mut Env) -> T) -> T {
        let interfaces = self.interfaces();
        let (out, retry) = {
            let mut inner = self.inner.lock().unwrap();
            let Inner { access, control, lan } = &mut *inner;
            let mut env = Env { access, interfaces: &interfaces, listener: lan };
            let out = f(control, &mut env);
            (out, control.retry_pending())
        };
        self.arm_retry(retry);
        out
    }

    fn arm_retry(&self, due: bool) {
        let mut slot = self.retry.lock().unwrap();
        if let Some(timer) = slot.take() {
            timer.abort();
        }
        if !due {
            return;
        }
        let me = self.me.clone();
        let timer = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(RETRY_MS)).await;
            if let Some(remote) = me.upgrade() {
                // This timer is the one in the slot: forget it before firing, so firing may arm the next.
                remote.retry.lock().unwrap().take();
                let _ = remote.with_control(|control, env| control.fire_retry(env));
                remote.end_closed_terminals().await;
            }
        });
        *slot = Some(timer.abort_handle());
    }

    /// At launch: listen if the user turned remote access on before.
    fn start(&self) {
        if let Err(err) = self.with_control(|control, env| control.start(env)) {
            eprintln!("[remote] {err}");
        }
    }

    /// When podcode-core stops: close the listener, keep the setting, write last-seen times.
    fn stop(&self) {
        self.with_control(|control, env| control.stop(env));
        self.end_closed_terminals_soon();
        // Every live view ends with the listener (BrowserStreams.closeAll).
        if let Some(core) = self.front.upgrade().and_then(|front| front.context.core().cloned()) { core.streams.close_all(&core); }
        if let Err(err) = self.inner.lock().unwrap().access.flush() {
            eprintln!("[remote] could not write remote.json: {err}");
        }
    }

    fn key(&self) -> Option<String> {
        self.front.upgrade().and_then(|front| front.context.bridge_key())
    }

    // ---- the admin routes, on the front door ----------------------------------------------------

    #[allow(clippy::result_large_err)] // the request handed back, as Family::handle hands it
    async fn admin(&self, req: Request<Incoming>, ctx: &Context) -> Result<Response<Body>, Request<Incoming>> {
        let method = req.method().as_str().to_string();
        let Some(route) = remote_control::admin_route(&method, req.uri().path()) else { return Err(req) };
        // TypeScript's localOnly for a write: no Origin, the page's own, or another of PodCode's ports.
        // Any other goes back to TypeScript, whose guard answers it as it always did.
        if method != "GET" && method != "HEAD" && !local_origin(&req, ctx) {
            return Err(req);
        }
        let fresh = remote_control::fresh_query(req.uri().query());
        let head = method == "HEAD";
        // express.json reads any JSON body before routing: what it would refuse, TypeScript refuses.
        let body = match json_body(req, ctx.upstream).await {
            Ok(body) => body,
            Err(answer) => return Ok(answer),
        };
        if route == AdminRoute::LocalNetwork {
            let status = self.check.check(fresh).await;
            return Ok(json_response(StatusCode::OK, false, &status.to_json(), head));
        }
        let answer = self.with_control(|control, env| remote_control::answer(control, &route, body.as_ref(), env)).expect("every route but the Local Network check");
        // A change that closed the listener: the terminals devices opened end before the answer.
        self.end_closed_terminals().await;
        if let (AdminRoute::Revoke(id), 204) = (&route, answer.status) {
            self.revoked(id);
        }
        Ok(admin_response(&answer, head))
    }

    /// A device was revoked (remote.json written): end its connections and sockets here. Under core=rust
    /// the core ends its terminals, tabs and waiting mail, and that is all (ACH-484). Under core=ts
    /// TypeScript is told, and it ends its terminals and what else it holds for the device. A failure to
    /// tell it is logged; the revoke stands (TypeScript's gate reads remote.json on every request).
    fn revoked(&self, id: &str) {
        self.conns.lock().unwrap().close_device(id);
        let terminals = self.devices.revoked(id);
        let core = self.front.upgrade().and_then(|front| front.context.core().cloned());
        // Its tabs are handed back at once and its views close (BrowserStreams.deviceRevoked).
        if let Some(core) = &core { core.streams.device_revoked(core, id); }
        let (upstream, key, id) = (self.upstream, self.key(), id.to_string());
        tokio::spawn(async move {
            let Some(key) = key else { return };
            // Under core=rust the core holds what the device had here (ACH-420): its terminals end, and
            // what still waits for its agents is cancelled.
            if let Some(core) = core {
                use super::remote_device::call;
                for terminal in terminals {
                    end_terminal(&core, &key, &id, &terminal, "a revoked device's terminal").await;
                }
                let body = Bytes::from(json!({ "deviceId": id }).to_string());
                let cancelled = call(&core, &key, &id, hyper::Method::POST, "/api/core/peer-revoked", Some((Some(header::HeaderValue::from_static("application/json")), body))).await;
                if cancelled.status() != StatusCode::NO_CONTENT {
                    eprintln!("[remote] the core did not cancel a revoked device's mail: {}", cancelled.status());
                }
                // remoteServer.ts revokeDevice's other steps are the core's here: the device's sockets and
                // HTTP connections closed above, its tabs (streams) and its conversation cap (devices).
                return;
            }
            if let Err(why) = typescript(upstream, &key, hyper::Method::POST, &format!("{INTERNAL_PREFIX}/revoked/{id}")).await.and_then(|(status, _)| if status == StatusCode::NO_CONTENT { Ok(()) } else { Err(format!("answered {status}")) }) {
                eprintln!("[remote] TypeScript did not take the revoke of a device: {why}");
            }
        });
    }

    /// The LAN listener closed: the terminals devices opened through it end with it, as their sockets
    /// do (remoteServer.ts closeAll: connections.closeDevice(id, terminals) for every device; ACH-569).
    /// Lan::close runs under the control's lock, so they are set aside here and ended by whoever asked
    /// for the close, once the lock is let go (end_closed_terminals).
    fn listener_closed(&self) {
        self.ending.lock().unwrap().extend(self.devices.listener_closed());
    }

    /// Ends the terminals a closed listener left (listener_closed), each as its own device would. The
    /// request that turned remote access off waits for this, as TypeScript's closeAll ended them before
    /// it answered. Under core=ts TypeScript holds the terminals and ends them itself.
    async fn end_closed_terminals(&self) {
        let terminals = std::mem::take(&mut *self.ending.lock().unwrap());
        if terminals.is_empty() { return }
        let Some(core) = self.front.upgrade().and_then(|front| front.context.core().cloned()) else { return };
        let Some(key) = self.key() else { return };
        for (device, terminal) in terminals {
            end_terminal(&core, &key, &device, &terminal, "a device's terminal, as remote access closed,").await;
        }
    }

    /// The same from a caller that cannot wait (PodCode stopping): in the background, if there is a
    /// runtime to run it on.
    fn end_closed_terminals_soon(&self) {
        if self.ending.lock().unwrap().is_empty() { return }
        let (Some(me), Ok(runtime)) = (self.me.upgrade(), tokio::runtime::Handle::try_current()) else { return };
        runtime.spawn(async move { me.end_closed_terminals().await });
    }

    // ---- the LAN listener's requests --------------------------------------------------------------

    /// Who answers a device. Under core=rust the core's own (core_identity); else TypeScript's
    /// /identity, asked for each pairing or hello (remote_edge::needs_identity, ACH-481) and never
    /// kept: TypeScript reads build.json on each hello (remoteServer.ts serverBuild), so a rebuild
    /// while the server runs shows at once (ACH-471).
    async fn identity(&self, key: &str) -> Result<Identity, String> {
        if let Some(front) = self.front.upgrade().filter(|f| f.context.core().is_some()) {
            return Ok(core_identity(front.context.assets.as_ref()));
        }
        let (status, body) = typescript(self.upstream, key, hyper::Method::GET, &format!("{INTERNAL_PREFIX}/identity")).await?;
        if status != StatusCode::OK {
            return Err(format!("identity: {status}"));
        }
        let value: Value = serde_json::from_slice(&body).map_err(|e| e.to_string())?;
        Ok(Identity { machine: value["machine"].as_str().unwrap_or_default().to_string(), platform: value["platform"].as_str().unwrap_or_default().to_string(), server: value["server"].clone() })
    }

    async fn lan_request(self: Arc<Self>, lan: LanConn, req: Request<Incoming>) -> Result<Response<Body>, BoxError> {
        if proxy::is_upgrade(&req) {
            return Ok(self.lan_upgrade(lan, req).await);
        }
        let Some(key) = self.key() else { return Ok(starting()) };
        let method = req.method().as_str().to_string();
        let target = req.uri().path_and_query().map(|p| p.as_str().to_string()).unwrap_or_else(|| "/".into());
        // Who answers, only for the answers that name it (pairing and hello; ACH-481).
        let identity = if remote_edge::needs_identity(&method, &target) {
            match self.identity(&key).await {
                Ok(identity) => Some(identity),
                Err(_) => return Ok(starting()),
            }
        } else {
            None
        };
        let path = target.split('?').next().unwrap_or("").to_string();
        // Only the pairing exchange and the proof read a body at the edge; every other body streams on.
        let limit = match (method.as_str(), path.as_str()) {
            ("POST", PAIR_PATH) => Some(PAIR_BODY_LIMIT),
            ("POST", p) if p == PROVE_PATH || p.strip_suffix('/') == Some(PROVE_PATH) => Some(JSON_LIMIT),
            _ => None,
        };
        let text = |name: header::HeaderName| req.headers().get(name).and_then(|v| v.to_str().ok()).map(str::to_string);
        let (host, origin, authorization, content_type) = (text(header::HOST), text(header::ORIGIN), text(header::AUTHORIZATION), text(header::CONTENT_TYPE));
        let (req, body) = match limit {
            Some(limit) => {
                let (_, incoming) = req.into_parts();
                (None, read_capped(incoming, limit).await)
            }
            None => (Some(req), Bytes::new()),
        };
        let edge = EdgeRequest { method: &method, target: &target, host: host.as_deref(), origin: origin.as_deref(), authorization: authorization.as_deref(), content_type: content_type.as_deref(), peer: Some(&lan.peer), body: &body };
        let verdict = {
            let mut inner = self.inner.lock().unwrap();
            remote_edge::request_verdict(&mut inner.access, &lan.binding, identity.as_ref(), &edge)
        };
        let device = match verdict {
            Err(err) => return Ok(json_response(StatusCode::INTERNAL_SERVER_ERROR, true, &json!({ "error": err.to_string() }), false)),
            Ok(Verdict::Answer(answer)) => return Ok(edge_answer(answer)),
            Ok(Verdict::Forward(device)) => device,
        };
        // The edge forwards nothing whose body it read (pairing and the proof are answered there).
        let Some(mut req) = req else { return Ok(json_response(StatusCode::INTERNAL_SERVER_ERROR, true, &json!({ "error": "Server error." }), false)) };
        self.conns.lock().unwrap().attach(lan.id, &device.id);
        // Under core=rust the core serves the device itself; TypeScript holds only a boot copy (ACH-420).
        if let Some(front) = self.front.upgrade() {
            if let Some(core) = front.context.core().cloned() {
                let caller = super::remote_device::Caller { core: &core, front: &front, key: &key, device: &device };
                return Ok(self.devices.serve(caller, req).await);
            }
        }
        if rewrite_headers(req.headers_mut(), &key, &device.id, self.upstream).is_err() {
            return Ok(starting());
        }
        *req.uri_mut() = match internal_target(&target).parse() {
            Ok(uri) => uri,
            Err(_) => return Ok(json_response(StatusCode::NOT_FOUND, true, &json!({ "error": "Not found." }), false)),
        };
        Ok(proxy::forward(self.upstream, Arc::new(NoHooks), req).await)
    }

    async fn lan_upgrade(&self, lan: LanConn, mut req: Request<Incoming>) -> Response<Body> {
        let Some(key) = self.key() else { return refusal(StatusCode::SERVICE_UNAVAILABLE) };
        let target = req.uri().path_and_query().map(|p| p.as_str().to_string()).unwrap_or_else(|| "/".into());
        let text = |name: header::HeaderName| req.headers().get(name).and_then(|v| v.to_str().ok()).map(str::to_string);
        let (host, origin, authorization, protocols) = (text(header::HOST), text(header::ORIGIN), text(header::AUTHORIZATION), text(header::SEC_WEBSOCKET_PROTOCOL));
        let edge = UpgradeRequest { target: &target, host: host.as_deref(), origin: origin.as_deref(), authorization: authorization.as_deref(), protocols: protocols.as_deref(), peer: Some(&lan.peer) };
        let verdict = {
            let mut inner = self.inner.lock().unwrap();
            remote_edge::upgrade_verdict(&mut inner.access, &lan.binding, &edge)
        };
        let (device, socket) = match verdict {
            Err(_) => return refusal(StatusCode::INTERNAL_SERVER_ERROR),
            Ok(UpgradeVerdict::Refuse(raw)) => return refusal(raw_status(&raw)),
            Ok(UpgradeVerdict::Forward { device, socket }) => (device, socket),
        };
        // Under core=rust the feed and a terminal are the core's (ACH-427), and so is an agent's
        // browser tab (ACH-451): only an agent's tab, within the device's limits, checked before the
        // socket opens, as remoteServer.ts asks BrowserStreams.admit.
        if let Some(front) = self.front.upgrade() {
            if let Some(core) = front.context.core().cloned() {
                if let Socket::Browser(tab) = &socket {
                    if let Some(refused) = core.streams.admit(&core, tab, &device.id).await {
                        return json_refusal(refused.status, &json!({ "error": refused.error, "code": refused.code }));
                    }
                }
                return self.device_socket(&lan, req, front, core, device, socket).await;
            }
        }
        if rewrite_headers(req.headers_mut(), &key, &device.id, self.upstream).is_err() {
            return refusal(StatusCode::SERVICE_UNAVAILABLE);
        }
        match internal_target(&target).parse() {
            Ok(uri) => *req.uri_mut() = uri,
            Err(_) => return refusal(StatusCode::NOT_FOUND),
        }
        let mut sender = match proxy::connect(self.upstream).await {
            Ok(sender) => sender,
            Err(response) => return response,
        };
        let client_side = hyper::upgrade::on(&mut req);
        let mut response = match sender.send_request(req).await {
            Ok(response) => response,
            Err(_) => return refusal(StatusCode::BAD_GATEWAY),
        };
        if response.status() != StatusCode::SWITCHING_PROTOCOLS {
            return response.map(|body| body.map_err(BoxError::from).boxed_unsync());
        }
        // The joined sockets end when the device is revoked or the listener closes.
        let cancel = self.conns.lock().unwrap().join(lan.generation, &device.id);
        let upstream_side = hyper::upgrade::on(&mut response);
        let me = self.me.clone();
        tokio::spawn(async move {
            let (Ok(client), Ok(upstream)) = tokio::join!(client_side, upstream_side) else { return };
            let (mut client, mut upstream) = (TokioIo::new(client), TokioIo::new(upstream));
            tokio::select! {
                _ = tokio::io::copy_bidirectional(&mut client, &mut upstream) => {}
                _ = cancel.1.notified() => {}
            }
            if let Some(remote) = me.upgrade() {
                remote.conns.lock().unwrap().forget(cancel.0);
            }
        });
        response.map(|body| body.map_err(BoxError::from).boxed_unsync())
    }

    /// A device's feed or terminal under core=rust (ACH-427): the handshake answered here, then the
    /// core hub's feed or the terminals family's socket, until it closes or the device is revoked.
    async fn device_socket(&self, lan: &LanConn, mut req: Request<Incoming>, front: Arc<Front>, core: Arc<crate::core_runtime::Runtime>, device: podcode_core::remote_store::RemoteDevice, socket: Socket) -> Response<Body> {
        let terminals = front.families.iter().find(|f| f.name() == "terminals").cloned();
        if matches!(socket, Socket::Terminal(_)) && terminals.is_none() {
            return refusal(StatusCode::NOT_FOUND);
        }
        let answer = match super::remote_device::handshake(req.headers()) {
            Ok(answer) => answer,
            Err(status) => return refusal(status),
        };
        let (joined, cancel) = self.conns.lock().unwrap().join(lan.generation, &device.id);
        // The feed joins the core hub before its 101 goes out, as the local /ws does (ACH-489): a
        // device whose socket is open gets every event after. The tabs first: the core's own, as
        // main last reported them (ACH-445).
        let feed = match socket {
            Socket::Feed => {
                let tabs = crate::core_runtime::browser_bridge::device_tabs(&core).await;
                let id = device.id.clone();
                Some(core.join_device(&device.id, tabs, move |not_super| super::remote_device::device_view(id, not_super)).await)
            }
            _ => None,
        };
        let upgrading = hyper::upgrade::on(&mut req);
        let me = self.me.clone();
        tokio::spawn(async move {
            let upgraded = upgrading.await;
            if let (Err(_), Some((client, _))) = (&upgraded, &feed) {
                core.hub.leave(client);
            }
            if let Ok(upgraded) = upgraded {
                match socket {
                    Socket::Feed => {
                        if let Some((client, frames)) = feed {
                            super::remote_device::serve_feed(core.hub.clone(), TokioIo::new(upgraded), client, frames, cancel).await;
                        }
                    }
                    Socket::Terminal(id) => {
                        if let Some(serving) = terminals.and_then(|family| family.serve_device_terminal(id, upgraded)) {
                            tokio::select! {
                                _ = serving => {}
                                _ = cancel.notified() => {}
                            }
                        }
                    }
                    Socket::Browser(tab) => {
                        let name = podcode_core::remote_view::friendly_machine_name(&device.name);
                        let streams = core.streams.clone();
                        let (id, out, buffered, _open) = streams.attach(&core, &tab, podcode_core::browser_streams::Device { id: device.id.clone(), name }).await;
                        let config = tokio_tungstenite::tungstenite::protocol::WebSocketConfig::default()
                            .max_message_size(Some(crate::core_runtime::browser_live::MAX_PAYLOAD))
                            .max_frame_size(Some(crate::core_runtime::browser_live::MAX_PAYLOAD));
                        let socket = tokio_tungstenite::WebSocketStream::from_raw_socket(TokioIo::new(upgraded), tokio_tungstenite::tungstenite::protocol::Role::Server, Some(config)).await;
                        crate::core_runtime::browser_live::serve(core, socket, id, out, buffered, cancel).await;
                    }
                }
            }
            if let Some(remote) = me.upgrade() {
                remote.conns.lock().unwrap().forget(joined);
            }
        });
        answer
    }

    async fn serve_lan(self: Arc<Self>, listener: tokio::net::TcpListener, binding: Binding, generation: u64) {
        loop {
            let Ok((stream, peer)) = listener.accept().await else { continue };
            let _ = stream.set_nodelay(true);
            let (id, cancel) = self.conns.lock().unwrap().open(generation);
            let lan = LanConn { id, generation, binding: binding.clone(), peer: peer.ip().to_string() };
            let me = self.clone();
            tokio::spawn(async move {
                let service = {
                    let me = me.clone();
                    service_fn(move |req| me.clone().lan_request(lan.clone(), req))
                };
                let serving = http1::Builder::new().serve_connection(TokioIo::new(stream), service).with_upgrades();
                tokio::select! {
                    _ = serving => {}
                    _ = cancel.notified() => {}
                }
                me.conns.lock().unwrap().forget(id);
            });
        }
    }
}

fn admin_response(answer: &AdminAnswer, head: bool) -> Response<Body> {
    let status = StatusCode::from_u16(answer.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    match &answer.body {
        Some(body) => json_response(status, answer.no_store, body, head),
        None => empty(status),
    }
}

fn edge_answer(answer: remote_edge::Answer) -> Response<Body> {
    let mut builder = Response::builder().status(StatusCode::from_u16(answer.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR));
    for (name, value) in &answer.headers {
        builder = builder.header(*name, value.as_str());
    }
    builder.body(Full::new(Bytes::from(answer.body.to_string())).map_err(|never| match never {}).boxed_unsync()).unwrap()
}

/// No user key yet, or TypeScript not answering who it is: nothing is forwarded, and nothing guessed.
fn starting() -> Response<Body> {
    json_response(StatusCode::SERVICE_UNAVAILABLE, true, &json!({ "error": "PodCode is starting. Try again in a moment." }), false)
}

/// A socket refused with a reason, as remoteServer.ts's refuse(status, body): Connection: close and JSON.
fn json_refusal(status: u16, body: &Value) -> Response<Body> {
    let text = body.to_string();
    let length = text.len();
    let mut response = crate::proxy::full(StatusCode::from_u16(status).unwrap_or(StatusCode::FORBIDDEN), "application/json", text);
    response.headers_mut().insert(header::CONNECTION, header::HeaderValue::from_static("close"));
    response.headers_mut().insert(header::CONTENT_LENGTH, header::HeaderValue::from(length));
    response
}

/// A socket refused as TypeScript's listener refuses one: the status, Connection: close, no body.
fn refusal(status: StatusCode) -> Response<Body> {
    let mut response = empty(status);
    response.headers_mut().insert(header::CONNECTION, header::HeaderValue::from_static("close"));
    response.headers_mut().insert(header::CONTENT_LENGTH, header::HeaderValue::from_static("0"));
    response
}

fn raw_status(raw: &str) -> StatusCode {
    raw.split(' ').nth(1).and_then(|s| s.parse::<u16>().ok()).and_then(|s| StatusCode::from_u16(s).ok()).unwrap_or(StatusCode::FORBIDDEN)
}

/// A body up to `limit` bytes; past it, `limit + 1` bytes, so the edge answers 413 as TypeScript does.
async fn read_capped(body: Incoming, limit: usize) -> Bytes {
    match tokio::time::timeout(BODY_TIME, http_body_util::Limited::new(body, limit).collect()).await {
        Ok(Ok(collected)) => collected.to_bytes(),
        Ok(Err(_)) => Bytes::from(vec![b' '; limit + 1]),
        Err(_) => Bytes::new(),
    }
}

/// TypeScript's localOnly for a write: no Origin, `http://<Host>`, or a loopback page on the front
/// door's or TypeScript's port.
fn local_origin(req: &Request<Incoming>, ctx: &Context) -> bool {
    let Some(origin) = req.headers().get(header::ORIGIN) else { return true };
    let Ok(origin) = origin.to_str() else { return false };
    let host = req.headers().get(header::HOST).and_then(|h| h.to_str().ok()).unwrap_or("");
    crate::core_runtime::router::local_origin(Some(origin), host, ctx.upstream, ctx.dev_web)
}

/// The JSON body as express.json reads it (any method, before routing): Ok(None) when there is none
/// to read; Err: TypeScript's own answer, for a body it refuses (bad JSON, too large, an encoding or
/// charset it does not take), which it gives before any route.
async fn json_body(req: Request<Incoming>, upstream: u16) -> Result<Option<Value>, Response<Body>> {
    let media = req.headers().get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).map(|t| t.to_string());
    let is_json = media.as_deref().is_some_and(|t| t.split(';').next().unwrap_or("").trim().eq_ignore_ascii_case("application/json"));
    let has_body = req.headers().contains_key(header::TRANSFER_ENCODING) || req.headers().get(header::CONTENT_LENGTH).is_some_and(|v| v != "0");
    if !is_json || !has_body {
        return Ok(None);
    }
    let plain = !req.headers().contains_key(header::CONTENT_ENCODING) && media.as_deref().is_none_or(|t| t.split(';').skip(1).all(|p| p.split_once('=').is_none_or(|(k, v)| !k.trim().eq_ignore_ascii_case("charset") || v.trim().trim_matches('"').eq_ignore_ascii_case("utf-8"))));
    let (parts, body) = req.into_parts();
    let bytes = match tokio::time::timeout(BODY_TIME, http_body_util::Limited::new(body, JSON_LIMIT).collect()).await {
        Ok(Ok(collected)) => collected.to_bytes(),
        _ => return Err(json_response(StatusCode::PAYLOAD_TOO_LARGE, false, &json!({ "error": "That upload is too large." }), false)),
    };
    let strict = bytes.iter().find(|b| !matches!(b, b' ' | b'\t' | b'\n' | b'\r')).is_none_or(|b| *b == b'{' || *b == b'[');
    if plain && strict {
        if bytes.iter().all(|b| matches!(b, b' ' | b'\t' | b'\n' | b'\r')) {
            return Ok(None);
        }
        if let Ok(value) = serde_json::from_slice::<Value>(&bytes) {
            return Ok(Some(value));
        }
    }
    Err(proxy::forward_buffered(upstream, parts, bytes).await)
}

/// A call to TypeScript's internal app with the user's key: its status and body.
async fn typescript(upstream: u16, key: &str, method: hyper::Method, path: &str) -> Result<(StatusCode, Bytes), String> {
    let mut sender = proxy::connect::<Full<Bytes>>(upstream).await.map_err(|_| "not answering".to_string())?;
    let req = Request::builder().method(method).uri(path).header(header::HOST, format!("127.0.0.1:{upstream}")).header(USER_HEADER, key).body(Full::new(Bytes::new())).map_err(|e| e.to_string())?;
    let response = tokio::time::timeout(Duration::from_secs(10), sender.send_request(req)).await.map_err(|_| "timed out".to_string())?.map_err(|e| e.to_string())?;
    let status = response.status();
    let body = response.into_body().collect().await.map_err(|e| e.to_string())?.to_bytes();
    Ok((status, body))
}

/// Ends one terminal a device opened, as the device itself would (DELETE /api/terminals/:id). One
/// that is gone already is fine.
async fn end_terminal(core: &Arc<crate::core_runtime::Runtime>, key: &str, device: &str, terminal: &str, what: &str) {
    let closed = super::remote_device::call(core, key, device, hyper::Method::DELETE, &format!("/api/terminals/{terminal}"), None).await;
    if !closed.status().is_success() && closed.status() != StatusCode::NOT_FOUND {
        eprintln!("[remote] {what} did not close: {}", closed.status());
    }
}

// ---- the listener --------------------------------------------------------------------------------

/// One connection to the LAN listener: where it came in and from whom (the socket's address only).
#[derive(Clone)]
struct LanConn {
    id: u64,
    generation: u64,
    binding: Binding,
    peer: String,
}

/// The LAN listener RemoteControl turns on and off.
struct Lan {
    remote: Weak<Remote>,
    running: Option<(Binding, u64, tokio::task::JoinHandle<()>)>,
    generation: u64,
}

impl Listener for Lan {
    fn listen(&mut self, binding: &Binding) -> Result<(), ListenFailure> {
        let Some(remote) = self.remote.upgrade() else { return Err(ListenFailure::Other("PodCode is stopping".into())) };
        // A contract run binds loopback in place of the address that stands for this machine's.
        let address = if remote.loopback.is_some() { "127.0.0.1".to_string() } else { binding.address.clone() };
        let ip: std::net::IpAddr = address.parse().map_err(|_| ListenFailure::Other(format!("not an address: {address}")))?;
        let std_listener = std::net::TcpListener::bind((ip, binding.port)).map_err(|e| ListenFailure::from_io(&e))?;
        std_listener.set_nonblocking(true).map_err(|e| ListenFailure::from_io(&e))?;
        let listener = tokio::net::TcpListener::from_std(std_listener).map_err(|e| ListenFailure::from_io(&e))?;
        self.generation += 1;
        let generation = self.generation;
        let task = tokio::spawn(remote.serve_lan(listener, binding.clone(), generation));
        self.running = Some((binding.clone(), generation, task));
        Ok(())
    }

    fn close(&mut self, binding: &Binding) {
        let Some((bound, generation, task)) = self.running.take() else { return };
        if bound.address != binding.address || bound.port != binding.port {
            self.running = Some((bound, generation, task));
            return;
        }
        task.abort();
        if let Some(remote) = self.remote.upgrade() {
            remote.conns.lock().unwrap().close_generation(generation);
            remote.listener_closed();
        }
    }
}

/// Every open LAN connection and joined socket: which listener took it, and the devices it carried,
/// so revoking a device or closing the listener ends them.
#[derive(Default)]
struct Conns {
    next: u64,
    open: HashMap<u64, Conn>,
}

struct Conn {
    generation: u64,
    devices: Vec<String>,
    cancel: Arc<Notify>,
}

impl Conns {
    fn open(&mut self, generation: u64) -> (u64, Arc<Notify>) {
        self.next += 1;
        let cancel = Arc::new(Notify::new());
        self.open.insert(self.next, Conn { generation, devices: Vec::new(), cancel: cancel.clone() });
        (self.next, cancel)
    }

    /// A joined socket: its own entry, for its device.
    fn join(&mut self, generation: u64, device: &str) -> (u64, Arc<Notify>) {
        let (id, cancel) = self.open(generation);
        self.attach(id, device);
        (id, cancel)
    }

    fn attach(&mut self, id: u64, device: &str) {
        if let Some(conn) = self.open.get_mut(&id) {
            if !conn.devices.iter().any(|d| d == device) {
                conn.devices.push(device.to_string());
            }
        }
    }

    fn forget(&mut self, id: u64) {
        self.open.remove(&id);
    }

    fn close_device(&mut self, device: &str) {
        for conn in self.open.values().filter(|c| c.devices.iter().any(|d| d == device)) {
            conn.cancel.notify_one();
        }
    }

    fn close_generation(&mut self, generation: u64) {
        for conn in self.open.values().filter(|c| c.generation == generation) {
            conn.cancel.notify_one();
        }
    }
}

// ---- the machine's addresses -----------------------------------------------------------------------

/// os.networkInterfaces(): each interface that is up and running, by name in the order first seen,
/// with its IPv4 and IPv6 addresses and whether it is loopback (libuv's uv_interface_addresses).
#[cfg(unix)]
pub fn system_interfaces() -> Vec<(String, Vec<(String, bool)>)> {
    let mut found: Vec<(String, Vec<(String, bool)>)> = Vec::new();
    let mut list: *mut libc::ifaddrs = std::ptr::null_mut();
    if unsafe { libc::getifaddrs(&mut list) } != 0 {
        return found;
    }
    let mut at = list;
    while !at.is_null() {
        let entry = unsafe { &*at };
        at = entry.ifa_next;
        let flags = entry.ifa_flags as libc::c_int;
        if entry.ifa_addr.is_null() || flags & libc::IFF_UP == 0 || flags & libc::IFF_RUNNING == 0 {
            continue;
        }
        let family = unsafe { (*entry.ifa_addr).sa_family } as libc::c_int;
        let address = match family {
            libc::AF_INET => {
                let sin = unsafe { &*(entry.ifa_addr as *const libc::sockaddr_in) };
                std::net::Ipv4Addr::from(u32::from_be(sin.sin_addr.s_addr)).to_string()
            }
            libc::AF_INET6 => {
                let sin6 = unsafe { &*(entry.ifa_addr as *const libc::sockaddr_in6) };
                std::net::Ipv6Addr::from(sin6.sin6_addr.s6_addr).to_string()
            }
            _ => continue,
        };
        let name = unsafe { std::ffi::CStr::from_ptr(entry.ifa_name) }.to_string_lossy().into_owned();
        let internal = flags & libc::IFF_LOOPBACK != 0;
        match found.iter_mut().find(|(n, _)| *n == name) {
            Some((_, addresses)) => addresses.push((address, internal)),
            None => found.push((name, vec![(address, internal)])),
        }
    }
    unsafe { libc::freeifaddrs(list) };
    found
}

/// Not read on Windows yet: no address to offer, so turning remote access on reports
/// no-private-address. The family is off by default (ACH-373's note).
#[cfg(not(unix))]
pub fn system_interfaces() -> Vec<(String, Vec<(String, bool)>)> {
    Vec::new()
}

#[cfg(test)]
#[path = "remote_tests.rs"]
mod tests;

/// ACH-456: the core owns its device identity; no internal TypeScript request or cached build stamp.
fn core_identity(assets: Option<&podcode_core::statics::AssetRoots>) -> Identity {
    let stamp = assets.and_then(|a| std::fs::read(a.dist.join("build.json")).ok())
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok()).unwrap_or(Value::Null);
    let package: Value = serde_json::from_str(include_str!("../../../../package.json")).unwrap();
    let text = |key: &str| stamp[key].as_str().filter(|s| !s.is_empty());
    let build = text("date").map(|date| format!("{}+{}@{date}", stamp["version"].as_str().unwrap_or(""), stamp["commit"].as_str().unwrap_or("")));
    Identity {
        machine: super::machines::hostname(), platform: remote_local_network::node_platform().into(),
        server: json!({"version": text("version").map(Value::from).unwrap_or_else(|| package["version"].clone()), "commit": text("commit"), "build": build}),
    }
}
