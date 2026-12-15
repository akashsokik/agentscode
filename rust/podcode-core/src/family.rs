//! Route families (docs/rust-migration/PLAN.md sections 4.1 and 4.6): each later slice (R3 files,
//! R4 transcripts, ...) moves a family of routes into Rust as one `Family`. The front door asks the
//! families rust.json gives to Rust, in order, whether a request is theirs; the first that owns it
//! answers, and anything no Rust family owns goes to the TypeScript server unchanged.
//!
//! A family lives in its own module (src/families/<name>.rs) and is listed in `all()`. It never
//! touches the proxy or main.rs.
//!
//! Rust serves only what it can prove (ACH-N198). The front door hands a request to a family only
//! when its Host is local and its x-podcode-user equals the user key podcode-core was given
//! (constant-time). Everything else goes to TypeScript unchanged, which keeps rendering every 401,
//! 403 and 404. With no key yet, no family sees anything. A family that cannot confirm the rest (the
//! agent or transcript it names exists) declines, handing the request back to go to TypeScript.

#[path = "families/files.rs"]
pub(crate) mod files;

use std::sync::RwLock;

use crate::proxy::Body;
use hyper::{body::Incoming, Request, Response};
use std::{future::Future, path::PathBuf, pin::Pin, sync::Arc};

/// What a family handler is given besides the request.
#[allow(dead_code)] // read by the families that land later (R3 on)
pub struct Context {
    /// The data dir (its rust.json, the files the family owns while switched to Rust).
    pub data_dir: PathBuf,
    /// The TypeScript server's port, for a family that must still ask it something.
    pub upstream: u16,
    /// Only the standalone launch serves the Vite development page.
    pub dev_web: bool,
    /// Absolute asset paths supplied by the process that started this core.
    pub assets: Option<podcode_core::statics::AssetRoots>,
    /// The user's key: from Electron over stdin, or PODCODE_CONTRACT_KEY in a contract run. None: no family serves.
    user_key: RwLock<Option<String>>,
    /// The core runtime, set only under `"core": "rust"` (ACH-339); the front door asks it first.
    core: std::sync::OnceLock<Arc<crate::core_runtime::Runtime>>,
    /// The front door's own port once it listens (main.rs): the one TypeScript calls PUBLIC_PORT.
    public_port: std::sync::OnceLock<u16>,
    /// The desktop app's runtime, Electron's executable (`--desktop-runtime`, main.rs): what the
    /// TypeScript server runs as PODCODE_NODE. The storage cleanup protects the running app from it, as
    /// storageAppProtection does (ACH-385). Unset outside the desktop app: this binary stands in.
    desktop_runtime: std::sync::OnceLock<PathBuf>,
}

impl Context {
    pub fn new(data_dir: PathBuf, upstream: u16, user_key: Option<String>) -> Self {
        Context { data_dir, upstream, dev_web: false, assets: podcode_core::statics::AssetRoots::from_env(), user_key: RwLock::new(user_key.filter(|k| !k.is_empty())), core: std::sync::OnceLock::new(), public_port: std::sync::OnceLock::new(), desktop_runtime: std::sync::OnceLock::new() }
    }
    /// Makes this front door the core's (ACH-339, `"core": "rust"` only); once.
    pub fn set_core(&self, core: Arc<crate::core_runtime::Runtime>) {
        let _ = self.core.set(core);
    }
    pub fn core(&self) -> Option<&Arc<crate::core_runtime::Runtime>> {
        self.core.get()
    }
    /// Records the port the front door listens on (main.rs, once it does); once.
    pub fn set_public_port(&self, port: u16) {
        let _ = self.public_port.set(port);
    }
    /// The front door's port, once it listens: where the hooks and tools reach PodCode.
    pub fn public_port(&self) -> Option<u16> {
        self.public_port.get().copied().filter(|p| *p != 0)
    }
    /// Records the desktop app's runtime (main.rs, from `--desktop-runtime`); once.
    pub fn set_desktop_runtime(&self, runtime: PathBuf) {
        let _ = self.desktop_runtime.set(runtime);
    }
    /// The desktop app's runtime, when Electron started this core.
    pub fn desktop_runtime(&self) -> Option<&std::path::Path> {
        self.desktop_runtime.get().map(PathBuf::as_path)
    }
    pub fn set_user_key(&self, key: Option<String>) {
        *self.user_key.write().unwrap() = key.filter(|k| !k.is_empty());
    }
    pub fn has_user_key(&self) -> bool {
        self.user_key.read().unwrap().is_some()
    }
    /// The run key for the loopback-only R6 bridge; never returned to a client or logged.
    pub(crate) fn bridge_key(&self) -> Option<String> {
        self.user_key.read().unwrap().clone()
    }
    /// What the front door proves before a family sees a request: a local Host and the user's key.
    pub fn authorized(&self, req: &Request<Incoming>) -> bool {
        let key = self.user_key.read().unwrap();
        let Some(key) = key.as_deref() else { return false };
        let given = req.headers().get("x-podcode-user").map(|v| v.as_bytes()).unwrap_or(b"");
        local_host(req) && same(given, key.as_bytes())
    }
    /// Under core=rust the core holds browser sessions (ACH-454): a live one in x-podcode-user, from a
    /// local Host, stands for the user, as server/userAuth.ts allows takes the run key or a session.
    /// The front door puts the run key in its place before anything answers, so families, core
    /// routes and the TypeScript server behind all see the user. Never on a key-only path (the core
    /// bridges under /api/internal/, the front door's own /__core/): there a session stays a session.
    /// On one of TypeScript's bridges, which pass a session through `allows` and then refuse it with
    /// `allowsCore`, the answer is that refusal (`Session::Refused`).
    pub fn take_session<B>(&self, req: &mut Request<B>) -> Session {
        let Some(core) = self.core() else { return Session::None };
        let local = req.headers().get(hyper::header::HOST).and_then(|h| h.to_str().ok()).map(is_local_host).unwrap_or(false);
        if !local { return Session::None; }
        let Some(key) = self.user_key.read().unwrap().clone() else { return Session::None };
        let Some(given) = req.headers().get(USER_HEADER).and_then(|v| v.to_str().ok()) else { return Session::None };
        if same(given.as_bytes(), key.as_bytes()) || !core.sessions.allows(given) { return Session::None; }
        let path = req.uri().path();
        if key_only_path(path) {
            return bridge_refusal(req.method(), path).map_or(Session::None, Session::Refused);
        }
        let Ok(value) = hyper::header::HeaderValue::from_str(&key) else { return Session::None };
        req.headers_mut().insert(USER_HEADER, value);
        Session::Swapped
    }
    /// The front door's part for a family that proves its caller itself (`Family::checks_caller`,
    /// R6's Bearer calls to /api/comms, ACH-265): a local Host, and a core that has the user's key,
    /// which the family needs to ask TypeScript who the caller is (ACH-N198). Everything else is the family's.
    pub fn caller_gate(&self, req: &Request<Incoming>) -> bool {
        self.has_user_key() && local_host(req)
    }
}

/// TypeScript's routes behind `allowsCore` (coreBrowser.ts, coreRefs.ts, coreWork.ts,
/// desktopChannel.ts, rustMachines.ts): a browser session passes `allows` there, then gets this
/// refusal. Method and path as Express routes them: case-sensitive, one segment for `:operation`, one
/// trailing slash allowed. Any other key-only path is not one of them.
pub fn bridge_refusal(method: &hyper::Method, path: &str) -> Option<&'static str> {
    const CORE: &str = "The core bridge requires the run key.";
    let path = path.strip_suffix('/').unwrap_or(path);
    let operation = |prefix: &str| path.strip_prefix(prefix).is_some_and(|op| !op.is_empty() && !op.contains('/'));
    match *method {
        hyper::Method::GET if path == "/api/internal/browser/bridge-token" => Some(CORE),
        hyper::Method::POST if path == "/api/internal/renderer-error" => Some(CORE),
        hyper::Method::POST if operation("/api/internal/refs/") || operation("/api/internal/work/") => Some(CORE),
        hyper::Method::POST if operation("/api/internal/machines/") => Some("The machines bridge requires the run key."),
        _ => None,
    }
}

/// What the front door made of a browser session (Context::take_session).
#[derive(Debug, PartialEq, Eq)]
pub enum Session {
    /// None in the request, or not one the core issued: the request goes on as it came.
    None,
    /// A live session on a user route: the run key is in its place now.
    Swapped,
    /// A live session on one of TypeScript's key-only bridges: 403 with this, as allowsCore answers.
    Refused(&'static str),
}

/// The header the user's key (or a browser session) comes in.
const USER_HEADER: &str = "x-podcode-user";

/// Whether a path takes the run key only, never a browser session (ACH-454): TypeScript's core
/// bridges (/api/internal/*, `allowsCore`) and the front door's own routes (/__core/*). Read
/// generously, so no spelling of one passes as a user route: percent-decoded, lower-cased, with
/// repeated slashes as one.
pub fn key_only_path(path: &str) -> bool {
    let mut decoded = Vec::with_capacity(path.len());
    let bytes = path.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let hex = |b: u8| (b as char).to_digit(16);
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(h), Some(l)) = (hex(bytes[i + 1]), hex(bytes[i + 2])) {
                decoded.push((h * 16 + l) as u8);
                i += 3;
                continue;
            }
        }
        decoded.push(bytes[i]);
        i += 1;
    }
    let lower = String::from_utf8_lossy(&decoded).to_ascii_lowercase().replace('\\', "/");
    let mut squeezed = String::with_capacity(lower.len());
    for c in lower.chars() {
        if c == '/' && squeezed.ends_with('/') { continue; }
        squeezed.push(c);
    }
    squeezed.starts_with("/__core") || squeezed.starts_with("/api/internal")
}

/// Whether the request's Host is this machine's loopback (the shared half of both gates).
fn local_host(req: &Request<Incoming>) -> bool {
    req.headers().get(hyper::header::HOST).and_then(|h| h.to_str().ok()).map(is_local_host).unwrap_or(false)
}

/// 127.0.0.1, localhost or [::1], with any port (server/app.ts isLocalHost).
pub fn is_local_host(host: &str) -> bool {
    let name = if let Some(rest) = host.strip_prefix('[') { rest.split(']').next().map(|h| format!("[{h}]")).unwrap_or_default() } else { host.split(':').next().unwrap_or("").to_string() };
    matches!(name.to_ascii_lowercase().as_str(), "127.0.0.1" | "localhost" | "[::1]")
}

/// Equal in constant time for equal lengths (the length itself is not secret: keys are 64 hex digits).
pub(crate) fn same(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// A family's answer: the response, or the request handed back (`Err`) to go to TypeScript unchanged.
pub type Reply<'a> = Pin<Box<dyn Future<Output = Result<Response<Body>, Request<Incoming>>> + Send + 'a>>;

pub trait Family: Send + Sync {
    /// Its name in rust.json's "families" (say "files"); it answers only while that says "rust".
    fn name(&self) -> &'static str;
    /// Whether the request is this family's, from its method and path (cheap: called per request).
    fn owns(&self, req: &Request<Incoming>) -> bool;
    /// Answers a request it owns, which the front door has proved local and keyed; or hands it back
    /// (`Err(req)`) when it cannot prove the rest, and TypeScript answers.
    fn handle<'a>(&'a self, req: Request<Incoming>, ctx: &'a Context) -> Reply<'a>;
    /// Whether this request carries a caller the family proves itself, without the user's key (R6:
    /// an agent's Bearer token on POST /api/comms, ACH-265). Headers only, never the body. The front
    /// door still requires `Context::caller_gate`; the family must hand the request back (fail closed)
    /// whenever it cannot prove the caller. Default: no; only the user's key opens a family.
    fn checks_caller(&self, _req: &Request<Incoming>) -> bool {
        false
    }
    /// Its part in /ws (events.rs): the frames it patches and the events it adds. main.rs combines the
    /// enabled families' hooks. R7's terminals rewrite the `terminals` frames (ACH-266).
    fn event_hooks(&self) -> Option<Arc<dyn crate::events::EventHooks>> {
        None
    }
    /// Called once the front door listens, before it serves anything (main.rs), for a family with
    /// work of its own to start: R12d's LAN listener (ACH-373); under core=rust, the process family
    /// describes the push guard itself (ACH-381). The context has the front door's port by then.
    /// Default: nothing.
    fn boot(&self, _front: &Arc<crate::proxy::Front>) {}
    /// Called once when podcode-core stops, on every way out. Default: nothing.
    fn stop(&self) {}
    /// Under `"core": "rust"` the core removed a project (DELETE /api/projects/:id, ACH-345): what
    /// the family keeps for it ends (the terminals family's shells).
    fn project_removed(&self, _id: &str) {}
    /// Under `"core": "rust"`, once the core is up: the family takes what it needs from the core
    /// runtime and gives it what it keeps (the terminals' list in the snapshot, their changes on the
    /// hub), in place of TypeScript (ACH-364).
    fn attach_core(&self, _core: &Arc<crate::core_runtime::Runtime>) {}
    /// A paired device's terminal socket under `"core": "rust"` (ACH-427), its handshake already
    /// answered by the remote listener: the terminals family serves it as a page's, held to a device's
    /// limits. Default: not this family's.
    fn serve_device_terminal(&self, _id: String, _io: hyper::upgrade::Upgraded) -> Option<std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>>> {
        None
    }
    /// Under `"core": "rust"` (ACH-455): whether this family serves a page's socket the core checked
    /// (`/ws/terminal/<id>`, `/ws/browser/<id>`); asked before the core answers its handshake.
    /// Default: no.
    fn takes_page_socket(&self, _req: &Request<Incoming>) -> bool {
        false
    }
    /// Serves that socket once the core answered its handshake (its 101 sent).
    fn serve_page_socket(&self, _path: String, _io: hyper::upgrade::Upgraded) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> {
        Box::pin(async {})
    }
}

/// Every family this build has. A slice adds its own here.
pub fn all() -> Vec<Arc<dyn Family>> {
    // R12d's listener and R12e2's machines share remote access's one Local Network check (ACH-376).
    let remote = Arc::new(crate::families::remote::RemoteFamily::new());
    vec![
        // R12e2 (ACH-376): the paired machines. First: a request naming a machine's object is that
        // machine's before any family that would read it as this machine's (terminals, files, work).
        Arc::new(crate::families::machines::MachinesFamily::with_remote(remote.clone())),
        // R4 (ACH-263): GET /api/agents/:id/entries.
        Arc::new(crate::families::transcripts::Transcripts::default()),
        // R7 (ACH-266): the terminal routes, /ws/terminal/:id, and the terminals frames on /ws.
        Arc::new(crate::families::terminals::TerminalsFamily::new()),
        // R5b (ACH-303): read-only PR lists/details; issue-sensitive reads stay with TypeScript.
        Arc::new(crate::prs::Prs::default()),
        // R3 (ACH-262): the guarded file and static family.
        Arc::new(files::Files),
        Arc::new(crate::families::refs::Refs),
        // R5d (ACH-305): read-only allocated-byte storage scans; cleanup stays TypeScript's.
        Arc::new(crate::families::storage::Storage::default()),
        // R5c (ACH-304): GET /api/usage/:engine/read, the engine usage reads TypeScript's tracker asks for.
        Arc::new(crate::families::usage::family()),
        // R5a (ACH-264): GET /api/work, for the projects src/work proves; the rest goes to TypeScript.
        Arc::new(crate::families::work::WorkFamily::default()),
        // R9a (ACH-268): the force-push guard's files and tokens.
        Arc::new(crate::families::process::ProcessFamily::default()),
        // R12d (ACH-373): remote access's LAN listener and Settings > Remote access.
        remote,
        // R11-16 (ACH-378): screenshots and the browser tabs under core=rust (TypeScript's otherwise).
        Arc::new(crate::families::browser::Browser),
    ]
}

/// The enabled families' event hooks as one: NoHooks when none has any.
pub fn hooks(families: &[Arc<dyn Family>]) -> Arc<dyn crate::events::EventHooks> {
    let hooks: Vec<_> = families.iter().filter_map(|f| f.event_hooks()).collect();
    match hooks.len() {
        0 => Arc::new(crate::events::NoHooks),
        1 => hooks.into_iter().next().unwrap(),
        _ => Arc::new(crate::events::Combined(hooks)),
    }
}

/// The families rust.json switches to Rust, in `all()` order. Under `"core": "rust"` every family:
/// TypeScript no longer owns their data then (ACH-355), so each one's own switch no longer decides
/// (ACH-345).
pub fn enabled(switches: &crate::switches::Switches) -> Vec<Arc<dyn Family>> {
    if switches.core == "rust" {
        return all();
    }
    let on = switches.rust_families();
    all().into_iter().filter(|f| on.iter().any(|name| name == f.name())).collect()
}

/// A family made of an axum router (R3 on: `files::router()`, `statics::router(config)`), for the
/// requests `owns` picks. The router sees the request exactly as it came.
#[allow(dead_code)] // built by R3 and later slices
pub struct AxumFamily {
    pub name: &'static str,
    pub owns: fn(&Request<Incoming>) -> bool,
    pub router: axum::Router,
}

impl Family for AxumFamily {
    fn name(&self) -> &'static str {
        self.name
    }
    fn owns(&self, req: &Request<Incoming>) -> bool {
        (self.owns)(req)
    }
    fn handle<'a>(&'a self, req: Request<Incoming>, _ctx: &'a Context) -> Reply<'a> {
        use http_body_util::BodyExt;
        use tower::ServiceExt;
        let router = self.router.clone();
        Box::pin(async move {
            let response = router.oneshot(req).await.unwrap_or_else(|never| match never {});
            Ok(response.map(|body| body.map_err(|e| -> crate::proxy::BoxError { e.into() }).boxed_unsync()))
        })
    }
}
