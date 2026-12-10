//! What a paired device may reach (ACH-329, R12b of docs/rust-migration/PLAN.md), library only: nothing
//! registers it yet (R12c mounts the remote listener). Ported from TypeScript:
//!
//! - server/remoteRoutes.ts: the route lists (REMOTE_ROUTES, REMOTE_OWN_ROUTES, LOCAL_ONLY_ROUTES with
//!   their texts, the sockets, REMOTE_EVENTS), the classes, and the event and view filters
//!   (remoteEvent, remoteDream(s), remoteSettings, remoteSnapshot);
//! - a matcher for a concrete request, as Express routes it with app.ts's settings: case-sensitive,
//!   strict routing off (one trailing slash), `:param` as one non-empty segment, decoded with
//!   decodeURIComponent (a bad escape is a 400, even from a route of another method), HEAD as GET;
//! - server/remoteServer.ts's socket gate, on the pathname its `new URL(req.url, base)` gives;
//! - server/remoteFolders.ts: checkRemoteFolder and listRemoteFolders, refusals verbatim;
//! - server/remoteAddress.ts: checkBindAddress, hostFor and candidateAddresses' choice and order.
//!
//! fixtures/remote-routes/ holds TypeScript's own answers (oracle.mjs makes them;
//! tests/remoteRoutesOracle.test.ts fails when they are stale); the tests below match every one.
//!
//! Where it does less than TypeScript, it refuses: a request target that parseurl hands to the legacy
//! url.parse (one with whitespace, `#`, NBSP or a BOM in it) is no route here; folder names outside
//! printable ASCII sort after it by code point, where Intl.Collator orders them by their letters.

use serde_json::{json, Map, Value};
use std::cmp::Ordering;
use std::net::Ipv6Addr;
use std::path::{Component, Path, PathBuf};

/// REMOTE_ROUTES: what the remote listener serves with a device token, in TypeScript's order.
pub const REMOTE_ROUTES: &[&str] = &[
    "GET /api/state",
    "GET /api/agents/:id/entries",
    "POST /api/agents/:id/messages",
    "POST /api/agents/:id/attachments",
    "GET /api/agents/:id/attachments/:file",
    "GET /api/agents/:id/browser-shots/:file",
    "POST /api/agents/:id/stop",
    "POST /api/agents/:id/seen",
    "POST /api/agents/:id/new-session",
    "POST /api/agents",
    "DELETE /api/agents/:id",
    "POST /api/projects",
    "GET /api/agents/:id/memory",
    "PATCH /api/agents/:id/memory/:entryId",
    "DELETE /api/agents/:id/memory/:entryId",
    "GET /api/agents/:id/dreams",
    "POST /api/agents/:id/dream",
    "POST /api/agents/:id/dreams/:dreamId/undo",
    "POST /api/agents/:id/soul-proposal",
    "PATCH /api/agents/:id",
    "DELETE /api/agents/:id/walkthroughs/:wid",
    "GET /api/agents/:id/commands",
    "GET /api/agents/:id/produced",
    "GET /api/agents/:id/walkthroughs",
    "GET /api/agents/:id/walkthroughs/:wid",
    "GET /api/agents/:id/walkthroughs/:wid/markdown",
    "GET /api/agents/:id/walkthroughs/:wid/images/:file",
    "POST /api/approvals/:id",
    "POST /api/conversations/:id/stop",
    "GET /api/channels/:id/posts",
    "POST /api/channels/:id/posts",
    "POST /api/channels/:id/attachments",
    "GET /api/channels/:id/attachments/:file",
    "POST /api/channels/:id/seen",
    "GET /api/terminals",
    "POST /api/terminals",
    "GET /api/terminals/busy",
    "DELETE /api/terminals/:id",
    "GET /api/git/status",
    "GET /api/git/diff",
    "GET /api/files/tree",
    "GET /api/files/read",
    "GET /api/files/list",
    "GET /api/work",
    "GET /api/work/changes",
    "GET /api/work/diff",
    "POST /api/work/cleanup",
    "PATCH /api/projects/:id",
    "DELETE /api/projects/:id",
    "POST /api/models/refresh",
    "GET /api/archive/agents",
    "GET /api/github/prs",
    "GET /api/github/prs/detail",
    "GET /api/usage/:engine",
    "POST /api/usage/:engine/refresh",
    "GET /api/browser/tabs",
    "GET /api/refs",
    "GET /api/refs/search",
    "GET /api/refs/:id",
];

/// REMOTE_OWN_ROUTES: routes only the remote listener has (pairing, the token check, the folder picker, peer mail).
pub const REMOTE_OWN_ROUTES: &[&str] = &[
    "POST /api/remote/pair",
    "GET /api/remote/hello",
    "POST /api/remote/prove",
    "GET /api/remote/folders",
    "POST /api/remote/messages",
    "GET /api/remote/messages/pending",
    "POST /api/remote/messages/:id/collected",
];

/// LOCAL_ONLY_ROUTES: every other route of the app, with why it stays on this Mac (TypeScript's texts).
pub const LOCAL_ONLY_ROUTES: &[(&str, &str)] = &[
    ("GET /api/internal/browser/tabs", "podcode-core reads main's browser tabs under core=rust; the local run key only (ACH-378)"),
    ("GET /api/internal/paired-mail", "podcode-core reads the paired machines for mail under core=rust; the local run key only (ACH-375)"),
    ("POST /api/internal/paired-mail/send", "podcode-core sends mail to a paired Mac's agent under core=rust; the local run key only (ACH-375)"),
    ("POST /api/internal/work/:operation", "Rust Work live inputs and cache require the local run key (ACH-353)"),
    ("POST /api/internal/machines/:operation", "podcode-core's bridge to the desktop app's safeStorage and LAN relays, and paired mail, require the local run key (ACH-376)"),
    ("POST /api/internal/refs/:operation", "Rust refs metadata and tool results require the local run key; paired devices never call this bridge (ACH-265)"),
    ("POST /api/front/check", "podcode-core asks it, on this Mac, whether a request passes the guards (ACH-266); a paired device never needs it"),
    ("GET /api/remote", "remote access settings"),
    ("PATCH /api/remote", "remote access settings"),
    ("POST /api/remote/pairing", "pairing codes: a paired device can never pair others"),
    ("DELETE /api/remote/pairing", "pairing codes"),
    ("GET /api/remote/devices", "paired devices"),
    ("GET /api/machines", "paired machines (ACH-88)"),
    ("POST /api/machines", "pairs with another machine (ACH-88)"),
    ("PATCH /api/machines/:id", "paired machines (ACH-88)"),
    ("DELETE /api/machines/:id", "paired machines (ACH-88)"),
    ("POST /api/machines/:id/reconnect", "paired machines (ACH-88)"),
    ("GET /api/machines/:id/archive", "a paired machine's archive of removed agents, passed on to its GET /api/archive/agents (ACH-94)"),
    ("GET /api/machines/:id/prs", "a paired machine's Pull requests, passed on to its GET /api/github/prs (ACH-97)"),
    ("GET /api/machines/:id/prs/detail", "a paired machine's PR detail, passed on to its GET /api/github/prs/detail (ACH-97)"),
    ("GET /api/machines/:id/usage/:engine", "a paired machine's engine usage, passed on to its GET /api/usage/:engine (ACH-97)"),
    ("POST /api/machines/:id/usage/:engine/refresh", "a paired machine's engine usage, read again (ACH-97)"),
    ("GET /api/machines/:id/folders", "a paired machine's folder picker, passed on to its GET /api/remote/folders (ACH-92)"),
    ("GET /api/remote/local-network", "probes this machine's Local Network permission (ACH-D124)"),
    ("DELETE /api/remote/devices/:id", "revoke"),
    ("GET /login", "the local sign-in code"),
    ("GET /browser-auth-sw.js", "origin-scoped local browser authentication worker"),
    ("POST /api/auth/socket-ticket", "local browser session socket credentials"),
    ("GET /api/storage", "storage settings"),
    ("GET /api/internal/storage/source", "local core bridge: storage inputs and cleanup generation (ACH-305)"),
    ("POST /api/storage/refresh", "storage settings"),
    ("POST /api/storage/reveal", "desktop only: opens Finder"),
    ("GET /api/storage/cleanup/candidates", "storage cleanup"),
    ("POST /api/storage/cleanup", "storage cleanup: deletes"),
    ("POST /api/storage/backups/empty", "storage cleanup: deletes"),
    ("GET /api/health", "scripts on this machine"),
    ("POST /api/update/local", "this Mac's own app: rebuilds and restarts it (ACH-239)"),
    ("GET /api/update/local", "this Mac's own app update (ACH-239)"),
    ("POST /api/comms", "agents' tool calls, with their own tokens"),
    ("POST /api/push-guard/redeem", "the git push guard in agents' shells"),
    ("POST /api/push-guard/check", "the git push guard in agents' shells"),
    ("GET /api/fs", "lists any folder on disk"),
    ("POST /api/fs/mkdir", "creates folders anywhere"),
    ("PATCH /api/settings", "app settings, autonomy and cost caps"),
    ("POST /api/channels", "creates channels"),
    ("PATCH /api/channels/:id", "changes channel members"),
    ("DELETE /api/channels/:id", "removes channels"),
    ("GET /api/dream-stats", "dreaming stats across every agent here"),
    ("GET /api/profile", "user.md"),
    ("POST /api/profile", "user.md"),
    ("PATCH /api/profile/:entryId", "user.md"),
    ("DELETE /api/profile/:entryId", "user.md"),
    ("POST /api/profile/proposals/:proposalId", "user.md"),
    ("GET /api/super", "the SuperAgent"),
    ("POST /api/super", "sets up the SuperAgent"),
    ("POST /api/super/asks/:askId", "answers the SuperAgent as the user"),
    ("PATCH /api/projects/:id/lead", "a project's lead: the user's pick, on this machine only (ACH-138, ALL-D18)"),
    ("POST /api/super/issues", "issues"),
    ("PATCH /api/super/issues/:issueId", "issues"),
    ("DELETE /api/super/issues/:issueId", "issues"),
    ("POST /api/super/issues/:issueId/move", "issues"),
    ("POST /api/super/issues/:issueId/retry", "issues (the Board's row actions, ACH-133)"),
    ("POST /api/super/issues/:issueId/release", "issues (the Board's row actions, ACH-133)"),
    ("POST /api/super/issues/:issueId/cancel", "issues (the Board's row actions, ACH-133)"),
    ("POST /api/super/goals", "issues (old name)"),
    ("PATCH /api/super/goals/:issueId", "issues (old name)"),
    ("DELETE /api/super/goals/:issueId", "issues (old name)"),
    ("POST /api/super/goals/:issueId/move", "issues (old name)"),
    ("POST /api/super/routines", "scheduled routines"),
    ("PATCH /api/super/routines/:routineId", "scheduled routines"),
    ("DELETE /api/super/routines/:routineId", "scheduled routines"),
    ("POST /api/super/log/:actionId/undo", "undoes SuperAgent actions"),
    ("GET /api/refs/:id/issues", "issue keys and titles (the SuperAgent's issues)"),
    ("GET /api/notes/:id/issues", "issue keys and titles (the SuperAgent's issues)"),
    ("GET /api/issues/:issueId/decisions", "the SuperAgent's issues"),
];

/// REMOTE_SOCKETS and LOCAL_ONLY_SOCKETS: the WebSocket paths a paired device may open, and the one it never may.
pub const REMOTE_SOCKETS: &[&str] = &["/ws", "/ws/terminal/:id", "/ws/browser/:tabId"];
pub const LOCAL_ONLY_SOCKETS: &[&str] = &["/browser-bridge"];

/// REMOTE_EVENTS: the feed events a remote socket receives after its first snapshot.
pub const REMOTE_EVENTS: &[&str] = &[
    "agent",
    "agentRemoved",
    "project",
    "projectRemoved",
    "entry",
    "message",
    "conversation",
    "channel",
    "channelRemoved",
    "post",
    "approval",
    "approvalResolved",
    "terminals",
    "models",
    "refs",
    "memory",
    "dream",
    "soulProposal",
    "browserTabs",
];

// ---- classes ------------------------------------------------------------------------------------

/// Where TypeScript files a route key.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Class {
    /// In REMOTE_ROUTES: the remote listener serves it with a device token.
    Remote,
    /// In REMOTE_OWN_ROUTES: only the remote listener has it.
    RemoteOwn,
    /// In LOCAL_ONLY_ROUTES: never on the remote listener.
    LocalOnly,
    /// In no list: the remote listener answers it 404 until it is listed.
    Neither,
}

impl Class {
    pub fn as_str(self) -> &'static str {
        match self {
            Class::Remote => "remote",
            Class::RemoteOwn => "remote-own",
            Class::LocalOnly => "local-only",
            Class::Neither => "neither",
        }
    }
    /// Whether a paired device may reach a route of this class.
    pub fn reachable(self) -> bool {
        matches!(self, Class::Remote | Class::RemoteOwn)
    }
}

/// routeKey: the method in upper case, a space, the route's path.
pub fn route_key(method: &str, path: &str) -> String {
    format!("{} {path}", method.to_uppercase())
}

/// A route (its method and Express path, `:id` and all) by the lists, as TypeScript files it.
pub fn classify(method: &str, path: &str) -> Class {
    let key = route_key(method, path);
    if REMOTE_ROUTES.contains(&key.as_str()) {
        Class::Remote
    } else if REMOTE_OWN_ROUTES.contains(&key.as_str()) {
        Class::RemoteOwn
    } else if LOCAL_ONLY_ROUTES.iter().any(|(k, _)| *k == key) {
        Class::LocalOnly
    } else {
        Class::Neither
    }
}

/// isRemoteRoute.
pub fn is_remote_route(method: &str, path: &str) -> bool {
    classify(method, path) == Class::Remote
}

/// Why a local-only route stays on this Mac (LOCAL_ONLY_ROUTES' text), by its key.
pub fn local_only_reason(key: &str) -> Option<&'static str> {
    LOCAL_ONLY_ROUTES.iter().find(|(k, _)| *k == key).map(|(_, why)| *why)
}

// ---- a concrete request ---------------------------------------------------------------------------

/// The route a request reached, with its parameters decoded, in the route's order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Matched {
    pub key: &'static str,
    pub class: Class,
    pub params: Vec<(String, String)>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RouteMatch {
    Route(Matched),
    /// A route's path matched but a parameter is not valid percent-encoded UTF-8: Express answers 400
    /// with this message, whatever the method.
    BadParam(String),
    NoRoute,
}

/// Every listed route in the order a request is tried: REMOTE_ROUTES, REMOTE_OWN_ROUTES, then
/// LOCAL_ONLY_ROUTES, each in TypeScript's order (machines.ts's router tries remote before local-only).
fn listed() -> impl Iterator<Item = (&'static str, Class)> {
    REMOTE_ROUTES
        .iter()
        .map(|k| (*k, Class::Remote))
        .chain(REMOTE_OWN_ROUTES.iter().map(|k| (*k, Class::RemoteOwn)))
        .chain(LOCAL_ONLY_ROUTES.iter().map(|(k, _)| (*k, Class::LocalOnly)))
}

/// parseurl's pathname for a request target, where it takes its fast path: a target that starts with
/// `/` and holds none of tab, LF, FF, CR, space, `#`, NBSP or a BOM, up to its first `?`. None for
/// any other (parseurl hands those to url.parse): no route, so a paired device reaches nothing by one.
pub fn pathname(target: &str) -> Option<&str> {
    if !target.starts_with('/') || target[1..].chars().any(|c| matches!(c, '\t' | '\n' | '\u{c}' | '\r' | ' ' | '#' | '\u{a0}' | '\u{feff}')) {
        return None;
    }
    target.split('?').next()
}

/// A route path's `:params` against a pathname, as path-to-regexp 8 matches with `sensitive`,
/// `end` and `trailing` (strict routing off): the same segments, one trailing slash allowed, each
/// parameter one non-empty segment. The parameters raw, not decoded.
fn segments<'a>(pattern: &'static str, path: &'a str) -> Option<Vec<(&'static str, &'a str)>> {
    let path = path.strip_suffix('/').unwrap_or(path);
    let want = pattern.split('/');
    let got: Vec<&str> = path.split('/').collect();
    if want.clone().count() != got.len() {
        return None;
    }
    let mut params = Vec::new();
    for (w, g) in want.zip(got) {
        if let Some(name) = w.strip_prefix(':') {
            if g.is_empty() {
                return None;
            }
            params.push((name, g));
        } else if w != g {
            return None;
        }
    }
    Some(params)
}

/// decodeURIComponent: every `%XX` decoded, the result valid UTF-8, else None (a URIError).
pub fn decode_uri_component(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = bytes.get(i + 1..i + 3)?;
            if !hex.iter().all(u8::is_ascii_hexdigit) {
                return None;
            }
            out.push(u8::from_str_radix(std::str::from_utf8(hex).ok()?, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// The route a request reaches among the listed ones, as Express's router walks them: the first whose
/// path and method match. A path that matches with a parameter that will not decode stops the walk at
/// the end with a 400, even when that route was another method's (router/index.js holds the error).
pub fn match_request(method: &str, target: &str) -> RouteMatch {
    let Some(path) = pathname(target) else { return RouteMatch::NoRoute };
    let mut method = method.to_lowercase();
    if method == "head" {
        method = "get".into(); // none of these routes has its own HEAD
    }
    let mut held: Option<String> = None;
    for (key, class) in listed() {
        let (route_method, pattern) = key.split_once(' ').expect("a route key is a method and a path");
        let Some(raw) = segments(pattern, path) else { continue };
        let mut params = Vec::with_capacity(raw.len());
        let mut failed = None;
        for (name, value) in raw {
            match decode_uri_component(value) {
                Some(decoded) => params.push((name.to_string(), decoded)),
                None => {
                    failed = Some(format!("Failed to decode param '{value}'"));
                    break;
                }
            }
        }
        if let Some(error) = failed {
            held.get_or_insert(error);
            continue;
        }
        if held.is_none() && route_method.eq_ignore_ascii_case(&method) {
            return RouteMatch::Route(Matched { key, class, params });
        }
    }
    held.map_or(RouteMatch::NoRoute, RouteMatch::BadParam)
}

/// Whether a paired device may reach this request: a remote route or one of the remote listener's own.
pub fn device_may_reach(method: &str, target: &str) -> bool {
    matches!(match_request(method, target), RouteMatch::Route(m) if m.class.reachable())
}

// ---- sockets --------------------------------------------------------------------------------------

/// A socket the remote listener opens to a paired device.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Socket {
    /// /ws, the event feed.
    Feed,
    /// /ws/terminal/<id>.
    Terminal(String),
    /// /ws/browser/<tabId>, an agent's browser tab.
    Browser(String),
}

/// remoteServer.ts's upgrade gate: `/ws`, or `/ws/terminal/` or `/ws/browser/` and an id of 1 to 64 of
/// `[A-Za-z0-9_-]` (its /^\/ws\/terminal\/([\w-]{1,64})$/), on the pathname `new URL(req.url, base)`
/// gives. Anything else, /browser-bridge included, is refused (404).
pub fn remote_socket(pathname: &str) -> Option<Socket> {
    if pathname == "/ws" {
        return Some(Socket::Feed);
    }
    let id = |id: &str| (1..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    if let Some(rest) = pathname.strip_prefix("/ws/terminal/") {
        return id(rest).then(|| Socket::Terminal(rest.to_string()));
    }
    if let Some(rest) = pathname.strip_prefix("/ws/browser/") {
        return id(rest).then(|| Socket::Browser(rest.to_string()));
    }
    None
}

// ---- events and views ---------------------------------------------------------------------------------

/// shared/remote.ts's PEER_PREFIX: an agent on a paired device is `remote:<device>:<agent>`.
pub const PEER_PREFIX: &str = "remote:";

/// splitPeerId: the device and the agent of a peer id, or None for this Mac's own ids.
pub fn split_peer_id(id: &str) -> Option<(&str, &str)> {
    let rest = id.strip_prefix(PEER_PREFIX)?;
    let at = rest.find(':')?;
    if at == 0 || at + 1 == rest.len() {
        return None;
    }
    Some((&rest[..at], &rest[at + 1..]))
}

/// An id that is an agent on a device other than `device` (any device, with none).
fn other_device(id: Option<&Value>, device: Option<&str>) -> bool {
    id.and_then(Value::as_str).and_then(split_peer_id).is_some_and(|(of, _)| Some(of) != device)
}

/// messageFor: mail to or from another device's agent is not this device's to see (ACH-112).
pub fn message_for(message: &Value, device: Option<&str>) -> bool {
    !other_device(message.get("fromAgentId"), device) && !other_device(message.get("toAgentId"), device)
}

/// conversationFor: a conversation another device's agent started is not this device's to see.
pub fn conversation_for(conversation: &Value, device: Option<&str>) -> bool {
    !other_device(conversation.get("startedBy"), device)
}

/// remoteDream: a dream without `profile` (what it learned about the user stays on this Mac).
pub fn remote_dream(dream: &Value) -> Value {
    let mut dream = dream.clone();
    if let Some(fields) = dream.as_object_mut() {
        fields.shift_remove("profile");
    }
    dream
}

/// remoteDreams: the view with every dream as remoteDream gives it.
pub fn remote_dreams(view: &Value) -> Value {
    let mut view = view.clone();
    if let Some(Value::Array(dreams)) = view.get_mut("dreams") {
        for dream in dreams.iter_mut() {
            *dream = remote_dream(dream);
        }
    }
    view
}

/// remoteSettings: the settings without the SuperAgent's (every key that starts with `super`).
pub fn remote_settings(settings: &Value) -> Value {
    let mut settings = settings.clone();
    if let Some(fields) = settings.as_object_mut() {
        fields.retain(|key, _| !key.starts_with("super"));
    }
    settings
}

/// remoteSnapshot: no profile, no SuperAgent state or settings, no other device's mail. The other keys
/// keep their order; messages, conversations and settings come last, as TypeScript's spread puts them.
pub fn remote_snapshot(snapshot: &Value, device: Option<&str>) -> Value {
    let Some(fields) = snapshot.as_object() else { return snapshot.clone() };
    let mut out: Map<String, Value> = fields.iter().filter(|(k, _)| !matches!(k.as_str(), "profile" | "super" | "settings" | "messages" | "conversations")).map(|(k, v)| (k.clone(), v.clone())).collect();
    let kept = |name: &str, keep: &dyn Fn(&Value) -> bool| Value::Array(fields.get(name).and_then(Value::as_array).map(|items| items.iter().filter(|item| keep(item)).cloned().collect()).unwrap_or_default());
    out.insert("messages".into(), kept("messages", &|m| message_for(m, device)));
    out.insert("conversations".into(), kept("conversations", &|c| conversation_for(c, device)));
    out.insert("settings".into(), remote_settings(fields.get("settings").unwrap_or(&Value::Null)));
    Value::Object(out)
}

/// remoteEvent: what a remote socket gets of a feed event. The event when its type is in
/// REMOTE_EVENTS (a dream without its profile part, not another device's mail), else None.
pub fn remote_event(event: &Value, device: Option<&str>) -> Option<Value> {
    let kind = event.get("type").and_then(Value::as_str)?;
    if !REMOTE_EVENTS.contains(&kind) {
        return None;
    }
    match kind {
        "message" if !message_for(event.get("message").unwrap_or(&Value::Null), device) => None,
        "conversation" if !conversation_for(event.get("conversation").unwrap_or(&Value::Null), device) => None,
        "dream" => {
            let mut event = event.clone();
            if let Some(dream) = event.get_mut("dream") {
                *dream = remote_dream(dream);
            }
            Some(event)
        }
        _ => Some(event.clone()),
    }
}

// ---- folders ------------------------------------------------------------------------------------------------

/// shared/remote.ts's REMOTE_FOLDERS_MAX: the most folders one listing holds.
pub const REMOTE_FOLDERS_MAX: usize = 500;

/// FolderRules: this Mac user's home, and PodCode's data folder (refused wherever it is).
#[derive(Debug, Clone)]
pub struct FolderRules {
    pub home: PathBuf,
    pub data_dir: PathBuf,
}

/// A folder refused: its status (404 for `folder-not-found`, else 400), code and text, as TypeScript's.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FolderRefusal {
    pub status: u16,
    pub code: &'static str,
    pub error: &'static str,
}

impl FolderRefusal {
    pub fn to_json(&self) -> Value {
        json!({ "ok": false, "status": self.status, "code": self.code, "error": self.error })
    }
}

fn refuse(code: &'static str, error: &'static str) -> FolderRefusal {
    FolderRefusal { status: if code == "folder-not-found" { 404 } else { 400 }, code, error }
}

/// The folders in one folder of the home, for the picker: names and real paths, never files.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FolderListing {
    pub path: PathBuf,
    /// None at the home folder.
    pub parent: Option<PathBuf>,
    pub dirs: Vec<(String, PathBuf)>,
    pub truncated: bool,
}

impl FolderListing {
    pub fn to_json(&self) -> Value {
        json!({
            "path": text(&self.path),
            "parent": self.parent.as_deref().map(text),
            "dirs": self.dirs.iter().map(|(name, path)| json!({ "name": name, "path": text(path) })).collect::<Vec<_>>(),
            "truncated": self.truncated,
        })
    }
}

/// Folder names differ only in case on macOS's and Windows' usual disks, not on Linux's.
const CASE_FOLDS: bool = cfg!(any(target_os = "macos", target_os = "windows"));
const SEP: char = std::path::MAIN_SEPARATOR;

fn text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

fn fold(path: &str) -> String {
    if CASE_FOLDS { path.to_lowercase() } else { path.to_string() }
}

fn inside(parent: &str, child: &str) -> bool {
    child == parent || if parent.ends_with(SEP) { child.starts_with(parent) } else { child.strip_prefix(parent).is_some_and(|rest| rest.starts_with(SEP)) }
}

/// fs.realpathSync.native: the OS's realpath (on Windows without the `\\?\` that canonicalize adds).
fn realpath(path: &Path) -> std::io::Result<PathBuf> {
    let real = std::fs::canonicalize(path)?;
    #[cfg(windows)]
    if let Some(rest) = real.to_str().and_then(|s| s.strip_prefix(r"\\?\")) {
        return Ok(match rest.strip_prefix(r"UNC\") {
            Some(unc) => PathBuf::from(format!(r"\\{unc}")),
            None => PathBuf::from(rest),
        });
    }
    Ok(real)
}

/// path.resolve: absolute, with `.` and `..` taken out by name.
fn resolve(path: &str) -> PathBuf {
    let joined = if Path::new(path).is_absolute() { PathBuf::from(path) } else { std::env::current_dir().unwrap_or_default().join(path) };
    let mut out = PathBuf::new();
    for part in joined.components() {
        match part {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other),
        }
    }
    out
}

/// dataDir.ts's realPathThroughParents: the real path of the nearest part that exists, the rest as named.
fn real_path_through_parents(path: &Path) -> PathBuf {
    let abs = resolve(&text(path));
    if let Ok(real) = realpath(&abs) {
        return real;
    }
    match (abs.parent(), abs.file_name()) {
        (Some(parent), Some(name)) => real_path_through_parents(parent).join(name),
        _ => abs,
    }
}

/// path.isAbsolute for this platform.
fn is_absolute(input: &str) -> bool {
    if cfg!(windows) {
        let b = input.as_bytes();
        b.first().is_some_and(|c| *c == b'/' || *c == b'\\') || (b.len() > 2 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'/' || b[2] == b'\\'))
    } else {
        input.starts_with('/')
    }
}

/// Why a place is refused, or None, by where it is (so the answer is the same whether a folder, a file
/// or nothing is there): outside the home, the home itself (unless `allow_home`), hidden, ~/Library
/// (in any case) or PodCode's data folder, inside it or holding it.
fn refusal(real: &str, rules: &FolderRules, home: &str, allow_home: bool) -> Option<FolderRefusal> {
    let (home_f, real_f) = (fold(home), fold(real));
    if !inside(&home_f, &real_f) {
        return Some(refuse("folder-outside-home", "Only folders inside the home folder can be used."));
    }
    let rel = if real_f == home_f { "" } else if home_f.ends_with(SEP) { &real_f[home_f.len()..] } else { &real_f[home_f.len() + 1..] };
    if rel.is_empty() {
        return if allow_home { None } else { Some(refuse("folder-is-home", "Choose a folder inside the home folder, not the home folder itself.")) };
    }
    let parts: Vec<&str> = rel.split(SEP).collect();
    if parts.iter().any(|part| part.starts_with('.')) {
        return Some(refuse("folder-hidden", "Hidden folders cannot be used."));
    }
    if parts[0].to_lowercase() == "library" {
        return Some(refuse("folder-library", "The Library folder cannot be used."));
    }
    let data = text(&real_path_through_parents(&rules.data_dir));
    let same = |a: &str, b: &str| inside(&a.to_lowercase(), &b.to_lowercase());
    if same(&data, real) || same(real, &data) {
        return Some(refuse("folder-data-dir", "PodCode\u{2019}s own data folder cannot be used."));
    }
    None
}

/// checkRemoteFolder: a folder a device names, by its real path, or why not. `allow_home`: the home
/// folder itself is fine (the picker starts there), but not as a project. `input` None is a value that
/// was not given. Err only when the home folder itself cannot be resolved (TypeScript throws: a 500).
pub fn check_remote_folder(input: Option<&Value>, rules: &FolderRules, allow_home: bool) -> std::io::Result<Result<PathBuf, FolderRefusal>> {
    let input = match input {
        Some(Value::String(s)) if !s.is_empty() && s.encode_utf16().count() <= 4096 && !s.contains('\0') => s.as_str(),
        _ => return Ok(Err(refuse("path-not-absolute", "Give a folder\u{2019}s full path."))),
    };
    if !is_absolute(input) {
        return Ok(Err(refuse("path-not-absolute", "Give a folder\u{2019}s full path, starting with /.")));
    }
    let home = text(&realpath(&rules.home)?);
    // Refused by place before existence; a missing path is placed by its nearest existing parent.
    let real = realpath(Path::new(input)).ok();
    let place = real.clone().unwrap_or_else(|| real_path_through_parents(Path::new(input)));
    if let Some(refused) = refusal(&text(&place), rules, &home, allow_home) {
        return Ok(Err(refused));
    }
    let Some(real) = real else { return Ok(Err(refuse("folder-not-found", "That folder does not exist."))) };
    if !std::fs::metadata(&real).is_ok_and(|m| m.is_dir()) {
        return Ok(Err(refuse("not-a-folder", "That is a file, not a folder.")));
    }
    Ok(Ok(real))
}

/// listRemoteFolders: the folders in one folder of the home (the home when `input` is None or empty),
/// sorted as `localeCompare(…, { sensitivity: 'base' })` sorts them, at most `max`.
pub fn list_remote_folders(input: Option<&Value>, rules: &FolderRules, max: usize) -> std::io::Result<Result<FolderListing, FolderRefusal>> {
    let home = text(&realpath(&rules.home)?);
    let at_home = Value::String(home.clone());
    let named = match input {
        None => Some(&at_home),
        Some(Value::String(s)) if s.is_empty() => Some(&at_home),
        other => other,
    };
    let dir = match check_remote_folder(named, rules, true)? {
        Ok(dir) => dir,
        Err(refused) => return Ok(Err(refused)),
    };
    let Ok(read) = std::fs::read_dir(&dir) else { return Ok(Err(refuse("folder-unreadable", "That folder cannot be read."))) };
    let mut entries: Vec<(String, std::fs::FileType)> = read.filter_map(Result::ok).filter_map(|e| Some((e.file_name().to_string_lossy().into_owned(), e.file_type().ok()?))).collect();
    entries.sort_by(|a, b| collate(&a.0, &b.0));
    let (mut dirs, mut truncated) = (Vec::new(), false);
    for (name, kind) in entries {
        if name.starts_with('.') || !(kind.is_dir() || kind.is_symlink()) {
            continue;
        }
        let Ok(real) = realpath(&dir.join(&name)) else { continue };
        if !std::fs::metadata(&real).is_ok_and(|m| m.is_dir()) {
            continue;
        }
        if refusal(&text(&real), rules, &home, false).is_some() {
            continue; // a link out of the home, into a hidden folder or the data folder
        }
        if dirs.len() >= max {
            truncated = true;
            break;
        }
        dirs.push((name, real));
    }
    let parent = if text(&dir) == home { None } else { dir.parent().map(Path::to_path_buf) };
    Ok(Ok(FolderListing { path: dir, parent, dirs, truncated }))
}

/// Printable ASCII in Intl.Collator's root order at base strength (fixtures/remote-routes/collation.json):
/// a letter's two cases weigh the same.
const ASCII_ORDER: &str = " _-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$0123456789AaBbCcDdEeFfGgHhIiJjKkLlMmNnOoPpQqRrSsTtUuVvWwXxYyZz";

fn weight(c: char) -> Option<u32> {
    if c.is_ascii_control() {
        return None; // ignorable
    }
    let c = c.to_ascii_uppercase();
    Some(match ASCII_ORDER.find(c) {
        Some(at) => at as u32,
        None => 0x1000 + c.to_lowercase().next().map_or(c as u32, |l| l as u32),
    })
}

/// a.localeCompare(b, undefined, { sensitivity: 'base' }) for printable ASCII names (case and nothing
/// else ignored); other characters after them, by code point.
pub fn collate(a: &str, b: &str) -> Ordering {
    a.chars().filter_map(weight).cmp(b.chars().filter_map(weight))
}

// ---- bind addresses -------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AddressKind {
    Tailscale,
    Lan,
}

impl AddressKind {
    pub fn as_str(self) -> &'static str {
        match self {
            AddressKind::Tailscale => "tailscale",
            AddressKind::Lan => "lan",
        }
    }
}

/// An address the remote listener may bind: its canonical spelling, family (4 or 6) and kind.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BindAddress {
    pub address: String,
    pub family: u8,
    pub kind: AddressKind,
}

const NOT_AN_IP: &str = "That is not an IP address.";
const WILDCARD: &str = "A wildcard address would listen on every network, public ones included.";
const LOOPBACK: &str = "Loopback is the local window's address. Choose a Tailscale or LAN address.";
const MAPPED: &str = "IPv4-mapped and embedded IPv4 addresses are refused. Use the IPv4 address itself.";

/// JavaScript's trim set: WhiteSpace (with every Zs and the BOM) and LineTerminator.
fn js_space(c: char) -> bool {
    matches!(c, '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

/// One part of DOTTED_QUAD: 0 to 255 in ASCII digits, no leading zero.
fn octet(part: &str) -> Option<u8> {
    let ok = !part.is_empty() && part.len() <= 3 && part.bytes().all(|b| b.is_ascii_digit()) && (part.len() == 1 || !part.starts_with('0'));
    ok.then(|| part.parse::<u8>().ok()).flatten()
}

fn check_v4(address: &str) -> Result<BindAddress, &'static str> {
    let parts: Vec<Option<u8>> = address.split('.').map(octet).collect();
    if parts.len() != 4 || parts.iter().any(Option::is_none) {
        return Err("Use a plain IPv4 address such as 100.101.102.103.");
    }
    if address == "0.0.0.0" {
        return Err(WILDCARD);
    }
    if address.starts_with("127.") {
        return Err(LOOPBACK);
    }
    let (a, b) = (parts[0].unwrap_or(0), parts[1].unwrap_or(0));
    let ok = |kind| Ok(BindAddress { address: address.to_string(), family: 4, kind });
    if a == 100 && (64..=127).contains(&b) {
        return ok(AddressKind::Tailscale);
    }
    if a == 10 || (a == 172 && (16..=31).contains(&b)) || (a == 192 && b == 168) {
        return ok(AddressKind::Lan);
    }
    Err("Only a Tailscale (100.64.0.0/10) or private LAN (10/8, 172.16/12, 192.168/16) address can be used.")
}

fn check_v6(address: &str) -> Result<BindAddress, &'static str> {
    // A dotted tail is an IPv4 address in IPv6 clothing (::ffff:10.0.0.1, ::10.0.0.1, 64:ff9b::10.0.0.1).
    if address.contains('.') {
        return Err(MAPPED);
    }
    let Ok(ip) = address.parse::<Ipv6Addr>() else { return Err(NOT_AN_IP) };
    let g = ip.segments();
    if g.iter().all(|x| *x == 0) {
        return Err(WILDCARD);
    }
    if g[..7].iter().all(|x| *x == 0) && g[7] == 1 {
        return Err(LOOPBACK);
    }
    // ::ffff:a00:1 is 10.0.0.1 written in hex: refused like its dotted form, and ::a00:1 with it.
    if g[..5].iter().all(|x| *x == 0) && (g[5] == 0xffff || g[5] == 0) {
        return Err(MAPPED);
    }
    if g[..3] == [0xfd7a, 0x115c, 0xa1e0] {
        // Lower case with the longest run of zeros compressed, as the URL standard spells it.
        return Ok(BindAddress { address: ip.to_string(), family: 6, kind: AddressKind::Tailscale });
    }
    Err("Only Tailscale's IPv6 range (fd7a:115c:a1e0::/48) can be used; other IPv6 addresses are refused.")
}

/// `^[\d.]+:\d+$`: an IPv4-ish address with a port.
fn v4_with_port(input: &str) -> bool {
    input.split_once(':').is_some_and(|(a, p)| !a.is_empty() && a.bytes().all(|b| b.is_ascii_digit() || b == b'.') && !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
}

/// `^\[.*\]:\d+$`, where `.` is anything but a line terminator: a bracketed address with a port.
fn bracketed_with_port(input: &str) -> bool {
    let Some(rest) = input.strip_prefix('[') else { return false };
    let Some(at) = rest.rfind("]:") else { return false };
    let (inner, port) = (&rest[..at], &rest[at + 2..]);
    !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()) && !inner.chars().any(|c| matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}'))
}

/// checkBindAddress: whether the remote listener may bind this address, and its canonical form, or why
/// not (TypeScript's text). Only a Tailscale or private-LAN IP literal: no wildcard, loopback,
/// link-local, mapped or public address, host name, zone id, port, or octal or shortened IPv4.
pub fn check_bind_address(input: &Value) -> Result<BindAddress, &'static str> {
    let input = match input {
        Value::String(s) if !s.is_empty() => s.as_str(),
        _ => return Err("Choose an address."),
    };
    if input.starts_with(js_space) || input.ends_with(js_space) {
        return Err(NOT_AN_IP);
    }
    if input.contains('%') {
        return Err("Zone ids (such as %en0) are refused; link-local addresses cannot be used.");
    }
    if v4_with_port(input) || bracketed_with_port(input) {
        return Err("Give the address without a port; the port is set separately.");
    }
    let bare = if input.len() >= 2 && input.starts_with('[') && input.ends_with(']') { &input[1..input.len() - 1] } else { input };
    if bare.contains(':') { check_v6(bare) } else { check_v4(bare) }
}

/// hostFor: how the address appears in a URL and in the Host header (IPv6 in brackets).
pub fn host_for(address: &str, port: u16) -> String {
    if address.contains(':') { format!("[{address}]:{port}") } else { format!("{address}:{port}") }
}

/// One of this Mac's addresses the remote listener could bind, for the Settings picker.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Candidate {
    pub address: String,
    pub family: u8,
    pub kind: AddressKind,
    pub encrypted: bool,
    pub interface: String,
}

impl Candidate {
    pub fn to_json(&self) -> Value {
        json!({ "address": self.address, "family": self.family, "kind": self.kind.as_str(), "encrypted": self.encrypted, "interface": self.interface })
    }
}

/// candidateAddresses' choice and order, from the interfaces in os.networkInterfaces()' order (each an
/// address and whether it is internal): those checkBindAddress allows, once each, Tailscale first,
/// IPv4 before IPv6 within a kind, otherwise in the order found.
pub fn candidate_addresses(interfaces: &[(String, Vec<(String, bool)>)]) -> Vec<Candidate> {
    let mut found: Vec<Candidate> = Vec::new();
    for (name, infos) in interfaces {
        for (address, internal) in infos {
            if *internal {
                continue;
            }
            let Ok(ok) = check_bind_address(&Value::String(address.clone())) else { continue };
            if found.iter().any(|c| c.address == ok.address) {
                continue;
            }
            found.push(Candidate { encrypted: ok.kind == AddressKind::Tailscale, address: ok.address, family: ok.family, kind: ok.kind, interface: name.clone() });
        }
    }
    let rank = |c: &Candidate| (if c.kind == AddressKind::Tailscale { 0 } else { 2 }) + u8::from(c.family != 4);
    found.sort_by_key(rank);
    found
}

impl BindAddress {
    pub fn to_json(&self) -> Value {
        json!({ "ok": true, "address": self.address, "family": self.family, "kind": self.kind.as_str() })
    }
}

#[cfg(test)]
#[path = "remote_routes_tests.rs"]
mod tests;
