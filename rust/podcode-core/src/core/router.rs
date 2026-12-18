//! The core router (ACH-339): under `"core": "rust"`, which process answers each request, and the
//! table the wiring slices register their core routes into.
//!
//! Lanes, by path alone (docs/rust-migration/R11.md has the same table):
//! 1. `/ws` (the event stream): the core hub (hub.rs). A terminal's socket and a paired machine's
//!    browser tab (`/ws/terminal/`, `/ws/browser/`): the core checks the handshake, a family serves it.
//! 2. What TypeScript still serves under core=rust ([`TYPESCRIPT`]): forwarded, as before.
//! 3. Every other `/api` path is the core's. A Rust family switched on in rust.json that owns the
//!    request answers first, behind the front door's gate (runtime.rs); what it hands back, and
//!    anything no switched-on family owns, goes to the core router: its registered handler, or 503
//!    `{"error":"core route not ported"}`. Nothing in this lane is ever forwarded, whatever its
//!    auth: TypeScript accepts callers this gate does not (device tokens, agents' Bearer tokens on
//!    /api/comms), and a forwarded write would make TypeScript a second writer of the core files
//!    (PLAN.md §4.5 rule 1). A switched-off family's routes are core routes too. No family answers
//!    the core-only paths ([`CORE_ONLY`]: the agents' tool calls), even switched on.
//! 4. Anything else (the web app, /login, /demos, a terminal's socket): the front door's usual path,
//!    a switched-on family's or TypeScript's.
//!
//! The lane takes `/api` and the TypeScript prefixes case-insensitively, as TypeScript's guards
//! read them, so `/API/state` is the core's too and never reaches TypeScript's stale Store. A
//! handler's pattern matches case-sensitively, as server/app.ts routes do (`case sensitive
//! routing`): `/API/State` finds no handler and answers 503 from the core.
//!
//! Before a core route answers, TypeScript's own guards run here, in its order (server/app.ts):
//! a localhost Host (403), a local Origin for anything but GET and HEAD (403), then the user's key
//! (401) unless the route is open (server/userAuth.ts OPEN_ROUTES). Every response the core
//! answers itself carries `x-podcode-core: rust` (the contract harness's check that the core is on).

use crate::proxy::{full, Body};
use hyper::{body::Incoming, Method, Request, Response, StatusCode};
use std::{collections::BTreeMap, future::Future, pin::Pin, sync::Arc};

/// What TypeScript still serves under core=rust, by path prefix, and why (R11.md). Nothing here
/// writes state.json, super.json or issues.json; each part reaches core state through the core.
///
/// server/coreMode.ts `TYPESCRIPT_LANE` is wider on purpose (ACH-494); do not sync the two. It is
/// what a TypeScript server answers itself under core=rust with no front door before it
/// (tests/coreRustMode.test.ts), so it keeps routes the core has since taken here: /api/machines
/// (ACH-483), /api/push-guard/ and /api/front/check (ACH-454), /api/update/local (ACH-456). A
/// declined /api/machines route is TypeScript's /api 404 from the core, since TypeScript never
/// mounts those routes under core=rust and routes.json lists none (runtime_tests.rs pins it).
pub const TYPESCRIPT: &[(&str, &str)] = &[
    ("/api/remote/", "R12: the remote listener's pairing, hello, proof and collected mail"),
    // But for the socket tickets ([`SOCKET_TICKET`], ACH-452, ACH-455), the core's.
    ("/api/auth/", "the user's key, browser sessions and socket tickets"),
];

/// Who answers a request under core=rust.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Lane {
    /// The event stream, on the core hub.
    Hub,
    /// Electron main's browser bridge (ACH-445): the core checks the token and serves it.
    Bridge,
    /// A page's terminal socket or a paired machine's browser tab (ACH-455): the core checks the
    /// handshake, and the terminals or machines family serves it.
    PageSocket,
    /// The front door's usual path: a switched-on family's, or TypeScript's.
    Typescript,
    /// The core's: a switched-on family first, then its handler, or 503; never TypeScript.
    Core,
}

/// The socket tickets' route (ACH-452): in the core's lane, although under /api/auth/. The core
/// issues every socket's ticket (socket_auth.rs), since it checks every page socket (ACH-455).
pub const SOCKET_TICKET: &str = "/api/auth/socket-ticket";

/// Whether a path is the socket tickets' route, as the lane reads paths (any casing, trailing slashes).
fn is_socket_ticket(path: &str) -> bool {
    path.to_ascii_lowercase().trim_end_matches('/') == SOCKET_TICKET
}

fn is_typescript(path: &str) -> bool {
    let path = path.to_ascii_lowercase();
    TYPESCRIPT.iter().any(|(prefix, _)| path == prefix.trim_end_matches('/') || path.starts_with(prefix))
}

/// Core paths no family answers, even switched on: the agents' tool calls (`POST /api/comms`), the
/// core's main write path. The refs family owns it under core=ts, but passes every tool it does not
/// answer to TypeScript itself, which under core=rust would make TypeScript a writer (ACH-339 B1).
/// Its citation reads move into the core with the comms wiring slice.
pub const CORE_ONLY: &[&str] = &["/api/comms"];

/// Whether no family may answer this path under core=rust (case-insensitive, as the lane).
pub fn is_core_only(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    let trimmed = lower.trim_end_matches('/');
    CORE_ONLY.contains(&trimmed)
}

/// server/userAuth.ts OPEN_ROUTES: what needs no user key (each checks its own caller).
pub const OPEN_ROUTES: &[&str] = &["POST /api/comms", "POST /api/push-guard/redeem", "POST /api/push-guard/check", "GET /api/health", "GET /login"];

/// server/userAuth.ts isOpenRoute: HEAD as GET, the path lower-cased without trailing slashes.
pub fn is_open_route(method: &Method, path: &str) -> bool {
    let method = if method == Method::HEAD { "GET".to_string() } else { method.to_string() };
    let lower = path.to_ascii_lowercase();
    let trimmed = lower.trim_end_matches('/');
    let key = format!("{method} {}", if trimmed.is_empty() { "/" } else { trimmed });
    OPEN_ROUTES.contains(&key.as_str())
}

/// The marker on every response the core answers itself.
pub const MARKER: (&str, &str) = ("x-podcode-core", "rust");

fn json_error(status: StatusCode, message: &str) -> Response<Body> {
    full(status, "application/json; charset=utf-8", serde_json::json!({ "error": message }).to_string())
}

/// A browser may write or open a socket from a PodCode page. Only standalone
/// mode also accepts the development page. Authentication is still required.
pub(crate) fn local_origin(origin: Option<&str>, host: &str, dev_web: bool) -> bool {
    let Some(origin) = origin else { return true };
    let Some(rest) = origin.strip_prefix("http://") else { return false };
    let Ok(authority) = rest.parse::<hyper::http::uri::Authority>() else { return false };
    if !matches!(authority.host(), "localhost" | "127.0.0.1" | "[::1]") || rest.contains('@') { return false; }
    let port = authority.port_u16().unwrap_or(80);
    let own = host.parse::<hyper::http::uri::Authority>().ok().and_then(|h| h.port_u16()).unwrap_or(80);
    port == own || (dev_web && port == crate::DEV_WEB_PORT)
}

/// The lane for a request, by its path alone.
pub fn lane(req: &Request<Incoming>) -> Lane {
    lane_for(req.uri().path(), crate::proxy::is_upgrade(req))
}

/// A contract run's clock, tick (ACH-344) and idle (ACH-417): the core's, as the clock its wake-ups, leases and quiet
/// hours read is. Outside a contract run they are not the core's, and TypeScript's 404 stands.
pub const CONTRACT_CORE: &[&str] = &["/__contract/clock", "/__contract/tick", "/__contract/idle"];

/// Pages outside /api the core answers (ACH-454): the browser sign-in, whose sessions are the core's.
/// Exact paths, as Express routes them (case-sensitive, one trailing slash).
pub const CORE_PAGES: &[&str] = &["/login", "/login/"];

pub fn lane_for(path: &str, upgrade: bool) -> Lane {
    if path == "/ws" && upgrade { return Lane::Hub; }
    if path == super::browser_bridge::BRIDGE_PATH && upgrade { return Lane::Bridge; }
    if upgrade && (path.starts_with("/ws/terminal/") || path.starts_with("/ws/browser/")) { return Lane::PageSocket; }
    if CORE_PAGES.contains(&path) { return Lane::Core; }
    if CONTRACT_CORE.contains(&path) && super::wakeups::contract_run() { return Lane::Core; }
    if is_socket_ticket(path) { return Lane::Core; }
    if is_typescript(path) { return Lane::Typescript; }
    let lower = path.to_ascii_lowercase();
    if lower == "/api" || lower.starts_with("/api/") { return Lane::Core; }
    Lane::Typescript
}

/// The path parameters a pattern's `:name` segments matched.
pub type Params = BTreeMap<String, String>;

/// A core request as its handler gets it, past TypeScript's guards (above). `user`: it carries the
/// user's key; false only on an open route, whose handler proves its own caller (an agent's Bearer
/// token on /api/comms) and answers 401 or 403 itself. Nothing a handler refuses goes to TypeScript.
pub struct CoreRequest {
    pub req: Request<Incoming>,
    pub params: Params,
    pub user: bool,
}

pub type HandlerFuture = Pin<Box<dyn Future<Output = Response<Body>> + Send>>;
pub type Handler = Arc<dyn Fn(CoreRequest) -> HandlerFuture + Send + Sync>;

#[derive(Debug, Clone, PartialEq, Eq)]
enum Segment {
    Fixed(String),
    Param(String),
}

fn segments(pattern: &str) -> Vec<Segment> {
    pattern.trim_matches('/').split('/').map(|s| match s.strip_prefix(':') { Some(name) => Segment::Param(name.into()), None => Segment::Fixed(s.into()) }).collect()
}

/// server/app.ts's matching: each segment case-sensitive (`case sensitive routing`), one trailing
/// slash allowed; a parameter is one non-empty segment, percent-decoded.
fn matches(pattern: &[Segment], path: &str) -> Option<Params> {
    let path = path.strip_suffix('/').filter(|p| !p.is_empty()).unwrap_or(path);
    let parts: Vec<&str> = path.trim_start_matches('/').split('/').collect();
    if parts.len() != pattern.len() { return None; }
    let mut params = Params::new();
    for (segment, part) in pattern.iter().zip(parts) {
        match segment {
            Segment::Fixed(fixed) if fixed == part => {}
            Segment::Param(name) if !part.is_empty() => { params.insert(name.clone(), percent_decode(part)?); }
            _ => return None,
        }
    }
    Some(params)
}

fn percent_decode(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = text.get(i + 1..i + 3)?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// The core routes the wiring slices registered, in registration order (the first match answers).
#[derive(Default, Clone)]
pub struct CoreRouter {
    routes: Vec<(Method, String, Vec<Segment>, Handler)>,
}

impl CoreRouter {
    /// Registers `method pattern` (`/api/agents/:id/stop`). Only `/api` paths outside TYPESCRIPT
    /// are core routes; anything else is refused, so a slice cannot take a route from another lane.
    pub fn register(&mut self, method: Method, pattern: &str, handler: Handler) -> Result<(), String> {
        if lane_for(pattern, false) != Lane::Core && !CONTRACT_CORE.contains(&pattern) { return Err(format!("{pattern} is not a core route")); }
        if self.routes.iter().any(|(m, p, _, _)| *m == method && p == pattern) { return Err(format!("{method} {pattern} is registered twice")); }
        self.routes.push((method, pattern.to_string(), segments(pattern), handler));
        Ok(())
    }

    /// The registered routes, as `METHOD pattern`.
    pub fn routes(&self) -> Vec<String> { self.routes.iter().map(|(m, p, _, _)| format!("{m} {p}")).collect() }

    /// Whether a handler is registered for `method path` (ACH-596: what a family's hand-back reaches).
    pub(crate) fn serves(&self, method: &Method, path: &str) -> bool {
        self.find(method, path).is_some()
    }

    fn find(&self, method: &Method, path: &str) -> Option<(Handler, Params)> {
        self.routes.iter().find_map(|(m, _, pattern, handler)| (m == method).then(|| matches(pattern, path).map(|params| (handler.clone(), params))).flatten())
    }

    /// Answers a core request: TypeScript's guards in its order, then the handler, or 503 when no
    /// slice has ported the route yet.
    pub async fn dispatch(&self, req: Request<Incoming>, ctx: &crate::family::Context) -> Response<Body> {
        let user = ctx.authorized(&req);
        self.dispatch_as(req, ctx, user).await
    }

    /// dispatch, with whether the caller is the user already decided (the desktop key, or a browser
    /// session TypeScript vouched for: runtime.rs `user`).
    pub async fn dispatch_as(&self, req: Request<Incoming>, ctx: &crate::family::Context, user: bool) -> Response<Body> {
        if let Some(refused) = refuse(&req, ctx, user) {
            return refused;
        }
        let path = req.uri().path().to_string();
        match self.find(req.method(), &path) {
            Some((handler, params)) => handler(CoreRequest { req, params, user }).await,
            // A route TypeScript has but no slice ported yet; any other /api path is TypeScript's
            // own answer (server/app.ts: `app.use('/api', ...)` 404), as another casing of a real
            // route is: Express matches routes case-sensitively.
            // ACH-596: the bridge routes the retired TypeScript server called (/api/internal/*) have
            // no caller left; nothing ports them, so they answer as any route the app lacks.
            None if is_typescript_route(req.method(), &path) && !retired_bridge(&path) => not_ported(),
            None => json_error(StatusCode::NOT_FOUND, "Not found."),
        }
    }
}

/// Every route the TypeScript server mounts (tests/contract/routes.json, which
/// tests/contractRoutes.test.ts keeps in step with server/app.ts), as patterns by method.
static TYPESCRIPT_ROUTES: std::sync::LazyLock<Vec<(Method, Vec<Segment>)>> = std::sync::LazyLock::new(|| {
    let oracle: serde_json::Value = serde_json::from_str(include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/contract/routes.json"))).expect("routes.json");
    oracle["routes"]
        .as_array()
        .into_iter()
        .flatten()
        // The aliases dropped at R14 are not TypeScript's any more: an unknown route here (404).
        .filter(|r| !podcode_core::core_routes::routes::dropped_at_r14(r["method"].as_str().unwrap_or(""), r["path"].as_str().unwrap_or("")))
        .filter_map(|r| Some((r["method"].as_str()?.parse().ok()?, segments(r["path"].as_str()?))))
        .collect()
});

/// Whether TypeScript has a route for this request (HEAD is a GET, as in Express).
pub fn is_typescript_route(method: &Method, path: &str) -> bool {
    let method = if method == Method::HEAD { &Method::GET } else { method };
    TYPESCRIPT_ROUTES.iter().any(|(m, pattern)| m == method && matches(pattern, path).is_some())
}

/// TypeScript's guards in its order (server/app.ts): a localhost Host, a local Origin for anything but
/// GET and HEAD, then the user (or an open route). Some refusal, or None to go on. Every request in
/// the core's lane passes here first, a family's included (ACH-364).
pub fn refuse(req: &Request<Incoming>, ctx: &crate::family::Context, user: bool) -> Option<Response<Body>> {
    let host = req.headers().get(hyper::header::HOST).and_then(|h| h.to_str().ok()).unwrap_or("");
    if !crate::family::is_local_host(host) {
        return Some(json_error(StatusCode::FORBIDDEN, "PodCode only answers on localhost."));
    }
    let origin = req.headers().get(hyper::header::ORIGIN).and_then(|o| o.to_str().ok());
    if req.method() != Method::GET && req.method() != Method::HEAD && !local_origin(origin, host, ctx.dev_web) {
        return Some(json_error(StatusCode::FORBIDDEN, "Cross-origin request refused."));
    }
    if !user && !is_open_route(req.method(), req.uri().path()) {
        let mut response = json_error(StatusCode::UNAUTHORIZED, "This window is not signed in to PodCode's server. Quit PodCode and open it again.");
        response.headers_mut().insert(hyper::header::WWW_AUTHENTICATE, hyper::header::HeaderValue::from_static("PodCode-User"));
        return Some(response);
    }
    None
}

/// The bridge routes TypeScript's server answered for podcode-core and the other way round
/// (`/api/internal/...`, ACH-579 retired that server). A family still answers the one it owns
/// (storage's source, a paired machine's operations); the rest are routes the app does not have.
pub fn retired_bridge(path: &str) -> bool {
    path.to_ascii_lowercase().starts_with("/api/internal/")
}

/// 503 `{"error":"core route not ported"}`: a core route no wiring slice has registered.
pub fn not_ported() -> Response<Body> {
    full(StatusCode::SERVICE_UNAVAILABLE, "application/json; charset=utf-8", r#"{"error":"core route not ported"}"#)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lanes_under_core_rust() {
        assert_eq!(lane_for("/ws", true), Lane::Hub);
        assert_eq!(lane_for("/ws", false), Lane::Typescript, "a plain GET /ws is not the event stream");
        assert_eq!(lane_for("/browser-bridge", true), Lane::Bridge, "main's socket is the core's (ACH-445)");
        assert_eq!(lane_for("/browser-bridge", false), Lane::Typescript, "only as an upgrade, as app.ts's upgrade handler");
        assert_eq!(lane_for("/Browser-Bridge", true), Lane::Typescript, "the path exactly, as app.ts compares it");
        assert_eq!(lane_for("/api/agents/a/entries", false), Lane::Core, "a family's route is the core's lane: the family answers there, or the core");
        assert_eq!(lane_for("/api/comms", false), Lane::Core, "the agents' tool calls never leave the core");
        assert_eq!(lane_for("/api/machines", false), Lane::Core, "the core holds the paired machines (ACH-483)");
        assert_eq!(lane_for("/api/machines/m1/folders", false), Lane::Core);
        assert_eq!(lane_for("/api/remote/pair", false), Lane::Typescript);
        assert_eq!(lane_for("/api/auth/socket-ticket", false), Lane::Core, "the core issues the socket tickets (ACH-452)");
        assert_eq!(lane_for("/API/Auth/Socket-Ticket/", false), Lane::Core, "in any casing, as the lane reads paths");
        assert_eq!(lane_for("/api/auth/socket-tickets", false), Lane::Typescript);
        assert_eq!(lane_for("/api/auth/other", false), Lane::Typescript, "the rest of /api/auth/ stays TypeScript's");
        assert_eq!(lane_for("/api/state", false), Lane::Core);
        assert_eq!(lane_for("/api/comms", false), Lane::Core);
        assert_eq!(lane_for("/api/never-heard-of", false), Lane::Core, "an unknown /api path fails closed");
        assert_eq!(lane_for("/api", false), Lane::Core);
        assert_eq!(lane_for("/apis", false), Lane::Typescript);
        assert_eq!(lane_for("/API/State", false), Lane::Core, "Express and the guards match /api case-insensitively");
        assert_eq!(lane_for("/API/Machines", false), Lane::Core);
        assert_eq!(lane_for("/API/Remote/Pair", false), Lane::Typescript, "the remote listener's, in any casing");
        assert_eq!(lane_for("/", false), Lane::Typescript);
        assert_eq!(lane_for("/login", false), Lane::Core, "the browser sign-in is the core's (ACH-454)");
        assert_eq!(lane_for("/LOGIN", false), Lane::Typescript, "only /login itself, as Express routes it");
        assert_eq!(lane_for("/api/front/check", false), Lane::Core);
        assert_eq!(lane_for("/api/push-guard/check", false), Lane::Core);
        assert_eq!(lane_for("/ws/terminal/t1", true), Lane::PageSocket, "the core checks a terminal's socket (ACH-455)");
        assert_eq!(lane_for("/ws/browser/mach_0123abcd--tab", true), Lane::PageSocket);
        assert_eq!(lane_for("/ws/terminal/t1", false), Lane::Typescript, "only as an upgrade");
        assert_eq!(lane_for("/WS/terminal/t1", true), Lane::Typescript, "app.ts's path is case-sensitive");
    }

    #[test]
    fn the_tool_calls_are_core_only() {
        assert!(is_core_only("/api/comms") && is_core_only("/API/Comms/") && !is_core_only("/api/refs"));
    }

    #[test]
    fn patterns_match_as_express_does() {
        let p = segments("/api/agents/:id/stop");
        assert_eq!(matches(&p, "/api/agents/a%20b/stop").unwrap()["id"], "a b");
        assert_eq!(matches(&p, "/api/agents/a/stop/").unwrap()["id"], "a");
        assert!(matches(&p, "/api/agents//stop").is_none());
        assert!(matches(&p, "/api/agents/a/stop/x").is_none());
        assert!(matches(&p, "/API/Agents/Ab/stop").is_none(), "case-sensitive, as server/app.ts routes");
        assert_eq!(matches(&p, "/api/agents/Ab/stop").unwrap()["id"], "Ab", "a parameter as given");
        assert!(matches(&segments("/api/state"), "/api/state").unwrap().is_empty());
    }

    #[test]
    fn open_routes_and_origins_as_typescript_has_them() {
        assert!(is_open_route(&Method::GET, "/api/health"));
        assert!(is_open_route(&Method::HEAD, "/API/Health/"));
        assert!(is_open_route(&Method::POST, "/api/comms"));
        assert!(!is_open_route(&Method::GET, "/api/comms"));
        assert!(!is_open_route(&Method::GET, "/api/state"));
        for origin in ["http://localhost:5174", "http://127.0.0.1:5174", "http://[::1]:5174"] {
            assert!(local_origin(Some(origin), "127.0.0.1:4320", true));
            assert!(!local_origin(Some(origin), "127.0.0.1:4320", false));
        }
        for origin in ["https://localhost:5174", "http://evil.example:5174", "http://localhost:5175", "http://localhost:0", "http://localhost:5174/path"] {
            assert!(!local_origin(Some(origin), "127.0.0.1:4320", true));
        }
        assert!(local_origin(None, "127.0.0.1:4320", false));
        assert!(local_origin(Some("http://127.0.0.1:4320"), "127.0.0.1:4320", false));
        assert!(!local_origin(Some("http://localhost:5000"), "127.0.0.1:4320", false));
        assert!(local_origin(Some("http://localhost:4320"), "127.0.0.1:4320", false));
        assert!(!local_origin(Some("http://localhost:9999"), "127.0.0.1:4320", false));
        assert!(!local_origin(Some("http://evil.example:4320"), "127.0.0.1:4320", false));
        assert!(!local_origin(Some("https://127.0.0.1:4320"), "127.0.0.1:4320", false));
        assert!(!local_origin(Some("null"), "127.0.0.1:4320", false));
    }

    #[test]
    fn only_core_routes_register_and_once_each() {
        let handler: Handler = Arc::new(|_| Box::pin(async { not_ported() }));
        let mut router = CoreRouter::default();
        assert!(router.register(Method::GET, "/api/state", handler.clone()).is_ok());
        assert!(router.register(Method::GET, "/api/state", handler.clone()).is_err());
        assert!(router.register(Method::POST, "/api/state", handler.clone()).is_ok());
        assert!(router.register(Method::GET, "/api/remote/hello", handler.clone()).is_err());
        assert!(router.register(Method::GET, "/issues", handler.clone()).is_err(), "a page stays TypeScript's");
        assert!(router.register(Method::GET, "/login", handler).is_ok(), "the sign-in page is the core's (ACH-454)");
        assert_eq!(router.routes(), vec!["GET /api/state", "POST /api/state", "GET /login"]);
    }

    #[test]
    fn only_a_typescript_route_is_not_ported_anything_else_is_not_found() {
        assert!(is_typescript_route(&Method::GET, "/api/state"));
        assert!(is_typescript_route(&Method::HEAD, "/api/state"), "HEAD is a GET");
        assert!(is_typescript_route(&Method::PATCH, "/api/agents/a1"));
        assert!(is_typescript_route(&Method::GET, "/api/health"));
        assert!(!is_typescript_route(&Method::GET, "/api/nope"));
        assert!(!is_typescript_route(&Method::GET, "/API/health"), "routes match case-sensitively");
        assert!(!is_typescript_route(&Method::POST, "/API/comms"));
        assert!(!is_typescript_route(&Method::DELETE, "/api/state"), "another method of a real path");
        assert!(TYPESCRIPT_ROUTES.len() > 100, "routes.json read");
    }
}
