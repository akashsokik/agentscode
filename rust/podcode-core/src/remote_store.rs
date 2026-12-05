//! The remote-access stores (ACH-328, R12a, library only): ports of server/machineStore.ts
//! (machines.json, the PodCodes this one is paired with, and their device tokens) and
//! server/remoteAccess.ts (remote.json: the remote switch, address and port, the paired devices,
//! the one pairing code and its rate limit). Nothing here is registered yet (R12).
//!
//! Files (PLAN.md §4.5): pretty JSON as `JSON.stringify(x, null, 2)` writes it, no trailing
//! newline, mode 0600, written whole through `<file>.tmp` and a rename. A file TypeScript wrote
//! reads back byte-identical, fixed up the way TypeScript fixes it (names cleaned, bad records
//! dropped, numbers coerced). Unlike TypeScript, keys this build does not know survive a round
//! trip (§4.5 rule 3), after the known ones; the Rust side adds none of its own.
//!
//! Randomness (device ids, secrets, pairing codes, the instance id) and the clock are injected,
//! so the TS oracle (fixtures/remote-store/oracle.ts) can be replayed exactly. Tokens are sealed
//! at rest through a [`Sealer`]: [`PlainSealer`] now; the desktop one comes with R13a (ACH-331).
//!
//! Known limit: a file with an escaped lone surrogate (`"\ud800"`) does not parse in Rust and is
//! set aside, where TypeScript reads it.

use data_encoding::BASE64URL_NOPAD;
use hmac::{Hmac, Mac};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs,
    future::Future,
    io::{self, Write},
    net::Ipv6Addr,
    path::{Path, PathBuf},
    pin::Pin,
};

pub const MACHINES_FILE: &str = "machines.json";
pub const REMOTE_FILE: &str = "remote.json";
pub const DEFAULT_REMOTE_PORT: u16 = 4330;
pub const PAIRING_TTL_MS: f64 = 10.0 * 60.0 * 1000.0;
/// Pairing attempts allowed per peer address, and from everyone together, per window.
pub const PAIR_LIMIT_PER_PEER: usize = 5;
pub const PAIR_LIMIT_TOTAL: usize = 20;
pub const PAIR_WINDOW_MS: f64 = 60.0 * 1000.0;
pub const MAX_DEVICES: usize = 50;
/// Last-seen times are written to disk at most this often per device.
const SEEN_WRITE_MS: f64 = 60.0 * 1000.0;

/// Random bytes: `n` of them per call.
pub type Entropy = Box<dyn FnMut(usize) -> Vec<u8> + Send>;
/// The clock, in ms since the epoch.
pub type Clock = Box<dyn Fn() -> f64 + Send + Sync>;
/// Hears each revoked device's id.
pub type RevokeListener = Box<dyn Fn(&str) + Send + Sync>;

/// The operating system's random bytes.
pub fn os_entropy() -> Entropy {
    Box::new(|n| {
        let mut bytes = vec![0; n];
        getrandom::fill(&mut bytes).expect("the operating system's random source");
        bytes
    })
}

pub fn system_clock() -> Clock {
    Box::new(|| std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0))
}

fn hex(bytes: &[u8]) -> String { bytes.iter().map(|b| format!("{b:02x}")).collect() }

fn unhex(text: &str) -> Vec<u8> {
    (0..text.len() / 2).filter_map(|i| u8::from_str_radix(text.get(i * 2..i * 2 + 2)?, 16).ok()).collect()
}

fn sha256(text: &str) -> [u8; 32] { Sha256::digest(text.as_bytes()).into() }

/// Constant-time comparison of two digests.
fn same_digest(a: &[u8], b: &[u8]) -> bool { a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0 }

// ---- JavaScript rules -------------------------------------------------------------------------

/// JavaScript's WhiteSpace and LineTerminator (`\s`, `trim`).
fn is_js_space(c: char) -> bool {
    matches!(c, '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

/// `s.slice(0, n)` in UTF-16 units, never cutting a character in two.
fn slice_utf16(s: &str, n: usize) -> &str {
    let mut units = 0;
    for (i, c) in s.char_indices() {
        units += c.len_utf16();
        if units > n { return &s[..i]; }
    }
    s
}

/// `Number(x)`: strings are trimmed and read as decimal or 0x/0o/0b, "" is 0, true is 1, null 0.
fn js_number(v: Option<&Value>) -> f64 {
    match v {
        Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        Some(Value::Bool(b)) => f64::from(u8::from(*b)),
        Some(Value::Null) => 0.0,
        Some(Value::String(s)) => {
            let t = s.trim_matches(is_js_space);
            if t.is_empty() { return 0.0; }
            for (prefix, radix) in [("0x", 16), ("0X", 16), ("0o", 8), ("0O", 8), ("0b", 2), ("0B", 2)] {
                if let Some(digits) = t.strip_prefix(prefix) {
                    return u64::from_str_radix(digits, radix).map(|n| n as f64).unwrap_or(f64::NAN);
                }
            }
            match t {
                "Infinity" | "+Infinity" => f64::INFINITY,
                "-Infinity" => f64::NEG_INFINITY,
                _ if t.chars().all(|c| c.is_ascii_digit() || matches!(c, '.' | 'e' | 'E' | '+' | '-')) => t.parse().unwrap_or(f64::NAN),
                _ => f64::NAN,
            }
        }
        _ => f64::NAN,
    }
}

/// A number as JSON.stringify writes it: integers without a fraction.
fn js_num(x: f64) -> Value {
    if x.is_finite() && x.fract() == 0.0 && x.abs() < 9_007_199_254_740_992.0 { json!(x as i64) } else { json!(x) }
}

/// `x || 0` for a number.
fn or_zero(x: f64) -> f64 { if x.is_nan() || x == 0.0 { 0.0 } else { x } }

fn str_field<'a>(o: &'a Value, key: &str) -> Option<&'a str> { o.get(key).and_then(Value::as_str) }

/// `String(x)` for the id checks: only a string can match their patterns.
fn string_of(v: Option<&Value>) -> String { v.and_then(Value::as_str).unwrap_or("").to_string() }

fn matches_id(text: &str, prefix: &str, hex_len: usize) -> bool {
    text.strip_prefix(prefix).map(|rest| rest.len() == hex_len && rest.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))).unwrap_or(false)
}

fn base64url_chars(text: &str, min: usize, max: usize) -> bool {
    (min..=max).contains(&text.len()) && text.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Writes `value` as `JSON.stringify(value, null, 2)`, mode 0600, through `<file>.tmp`.
fn write_pretty(file: &Path, value: &Value) -> io::Result<()> {
    if let Some(dir) = file.parent() { fs::create_dir_all(dir)?; }
    let tmp = PathBuf::from(format!("{}.tmp", file.display()));
    let body = serde_json::to_string_pretty(value).map_err(io::Error::other)?;
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(&tmp)?.write_all(body.as_bytes())?;
    // The mode above applies only when the file is created.
    #[cfg(unix)]
    fs::set_permissions(&tmp, std::os::unix::fs::PermissionsExt::from_mode(0o600))?;
    fs::rename(&tmp, file)
}

/// Sets a damaged file aside as `<file>.corrupt-<ms>`.
fn set_aside(file: &Path, ms: f64, what: &str, err: &str) {
    let aside = PathBuf::from(format!("{}.corrupt-{}", file.display(), ms as i64));
    let _ = fs::rename(file, &aside);
    eprintln!("[{what}] {} could not be read; kept as {}. {err}", file.file_name().and_then(|n| n.to_str()).unwrap_or(""), aside.file_name().and_then(|n| n.to_str()).unwrap_or(""));
}

/// The keys of `raw` not in `known`, in their order, for the round trip.
fn unknown(raw: &Value, known: &[&str]) -> Map<String, Value> {
    raw.as_object().map(|o| o.iter().filter(|(k, _)| !known.contains(&k.as_str())).map(|(k, v)| (k.clone(), v.clone())).collect()).unwrap_or_default()
}

// ---- machines.json ----------------------------------------------------------------------------

/// How a token is kept at rest.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SealKind {
    /// Sealed by the desktop app (Electron safeStorage, keyed in the macOS Keychain).
    SafeStorage,
    /// Kept as it is; the 0600 file is the protection.
    None,
}

impl SealKind {
    pub fn as_str(self) -> &'static str { match self { SealKind::SafeStorage => "safeStorage", SealKind::None => "none" } }
}

pub type SealFuture<'a> = Pin<Box<dyn Future<Output = Option<String>> + Send + 'a>>;

/// Seals tokens at rest; `seal` and `open` give None when they cannot (no desktop app, no Keychain).
pub trait Sealer: Send + Sync {
    fn kind(&self) -> SealKind;
    fn seal<'a>(&'a self, text: &'a str) -> SealFuture<'a>;
    fn open<'a>(&'a self, sealed: &'a str) -> SealFuture<'a>;
}

/// No sealing: the 0600 file is the protection (a server the desktop app did not start).
pub struct PlainSealer;

impl Sealer for PlainSealer {
    fn kind(&self) -> SealKind { SealKind::None }
    fn seal<'a>(&'a self, _text: &'a str) -> SealFuture<'a> { Box::pin(async { None }) }
    fn open<'a>(&'a self, _sealed: &'a str) -> SealFuture<'a> { Box::pin(async { None }) }
}

/// A paired machine, as list() gives it: never its token.
#[derive(Debug, Clone, PartialEq)]
pub struct MachineRecord {
    pub id: String,
    pub name: String,
    pub host: String,
    pub port: u16,
    /// This device's id on that machine.
    pub device_id: String,
    pub added_at: f64,
    /// That PodCode's stable instance id, from its hello.
    pub instance_id: Option<String>,
}

impl MachineRecord {
    /// The record as TypeScript's MachineRecord JSON, in its key order.
    pub fn to_json(&self) -> Value {
        let mut o = Map::new();
        o.insert("id".into(), json!(self.id));
        o.insert("name".into(), json!(self.name));
        o.insert("host".into(), json!(self.host));
        o.insert("port".into(), json!(self.port));
        o.insert("deviceId".into(), json!(self.device_id));
        o.insert("addedAt".into(), js_num(self.added_at));
        if let Some(i) = &self.instance_id { o.insert("instanceId".into(), json!(i)); }
        Value::Object(o)
    }
}

/// `dev_<16 hex>.<43 base64url>`.
pub fn valid_token(token: &str) -> bool {
    token.split_once('.').map(|(id, secret)| matches_id(id, "dev_", 16) && base64url_chars(secret, 43, 43)).unwrap_or(false)
}

/// `inst_<16 hex>`.
pub fn valid_instance_id(id: &str) -> bool { matches_id(id, "inst_", 16) }

/// `mach_<8 hex>` (shared/machines.ts MACHINE_ID).
pub fn valid_machine_id(id: &str) -> bool { matches_id(id, "mach_", 8) }

pub fn new_machine_id(entropy: &mut Entropy) -> String { format!("mach_{}", hex(&entropy(4))) }

/// Controls to spaces, runs of spaces to one, trimmed, at most 64 UTF-16 units.
pub fn clean_machine_name(name: Option<&Value>) -> String { clean_name(name, false) }

fn clean_name(name: Option<&Value>, line_separators: bool) -> String {
    let Some(text) = name.and_then(Value::as_str) else { return String::new() };
    let mut out = String::new();
    let mut gap = false;
    for c in text.chars() {
        let control = (c as u32) < 0x20 || (0x7f..=0x9f).contains(&(c as u32)) || (line_separators && matches!(c, '\u{2028}' | '\u{2029}'));
        if control || is_js_space(c) {
            if !gap { out.push(' '); }
            gap = true;
        } else {
            out.push(c);
            gap = false;
        }
    }
    slice_utf16(out.trim_matches(is_js_space), 64).to_string()
}

/// machines.json: the machines this PodCode is paired with. Opened tokens stay in memory only.
pub struct MachineStore {
    pub file: PathBuf,
    sealer: Box<dyn Sealer>,
    /// Each machine as stored, in its key order, with keys this build does not know after them.
    machines: indexmap::IndexMap<String, Map<String, Value>>,
    /// The file's own keys besides version and machines.
    extra: Map<String, Value>,
    opened: HashMap<String, String>,
    now: Clock,
}

const MACHINE_KEYS: [&str; 9] = ["id", "name", "host", "port", "deviceId", "addedAt", "instanceId", "seal", "token"];

impl MachineStore {
    pub fn new(data_dir: &Path, sealer: Box<dyn Sealer>, now: Clock) -> MachineStore {
        MachineStore { file: data_dir.join(MACHINES_FILE), sealer, machines: indexmap::IndexMap::new(), extra: Map::new(), opened: HashMap::new(), now }
    }

    /// Reads machines.json; bad records are left out, and a file that cannot be read is set aside.
    pub fn load(&mut self) {
        let Ok(raw) = fs::read_to_string(&self.file) else { return };
        let data = match serde_json::from_str::<Value>(&raw) {
            Ok(Value::Null) => return set_aside(&self.file, (self.now)(), "machines", "null"),
            Ok(data) => data,
            Err(err) => return set_aside(&self.file, (self.now)(), "machines", &err.to_string()),
        };
        self.extra = unknown(&data, &["version", "machines"]);
        for m in data.get("machines").and_then(Value::as_array).into_iter().flatten() {
            let (Some(id), Some(host), Some(token)) = (str_field(m, "id"), str_field(m, "host"), str_field(m, "token")) else { continue };
            if !valid_machine_id(id) || token.is_empty() { continue; }
            let port = js_number(m.get("port"));
            if port.fract() != 0.0 || !(1.0..=65535.0).contains(&port) { continue; }
            let name = clean_machine_name(m.get("name"));
            let mut o = Map::new();
            o.insert("id".into(), json!(id));
            o.insert("name".into(), json!(if name.is_empty() { host.to_string() } else { name }));
            o.insert("host".into(), json!(host));
            o.insert("port".into(), json!(port as u16));
            o.insert("deviceId".into(), json!(str_field(m, "deviceId").unwrap_or("")));
            o.insert("addedAt".into(), js_num(or_zero(js_number(m.get("addedAt")))));
            if let Some(i) = str_field(m, "instanceId").filter(|i| valid_instance_id(i)) { o.insert("instanceId".into(), json!(i)); }
            o.insert("seal".into(), json!(if str_field(m, "seal") == Some("safeStorage") { "safeStorage" } else { "none" }));
            o.insert("token".into(), json!(token));
            o.extend(unknown(m, &MACHINE_KEYS));
            self.machines.insert(id.to_string(), o);
        }
    }

    fn save(&self) -> io::Result<()> {
        let mut data = Map::new();
        data.insert("version".into(), json!(1));
        data.insert("machines".into(), Value::Array(self.machines.values().cloned().map(Value::Object).collect()));
        data.extend(self.extra.clone());
        write_pretty(&self.file, &Value::Object(data))
    }

    fn record(m: &Map<String, Value>) -> MachineRecord {
        let s = |k: &str| m.get(k).and_then(Value::as_str).unwrap_or("").to_string();
        MachineRecord {
            id: s("id"), name: s("name"), host: s("host"),
            port: m.get("port").and_then(Value::as_u64).unwrap_or(0) as u16,
            device_id: s("deviceId"),
            added_at: m.get("addedAt").and_then(Value::as_f64).unwrap_or(0.0),
            instance_id: m.get("instanceId").and_then(Value::as_str).map(String::from),
        }
    }

    /// The machines, oldest first.
    pub fn list(&self) -> Vec<MachineRecord> {
        let mut list: Vec<MachineRecord> = self.machines.values().map(Self::record).collect();
        list.sort_by(|a, b| a.added_at.partial_cmp(&b.added_at).unwrap_or(std::cmp::Ordering::Equal));
        list
    }

    pub fn get(&self, id: &str) -> Option<MachineRecord> { self.list().into_iter().find(|m| m.id == id) }

    pub fn find_by_instance(&self, instance_id: &str) -> Option<MachineRecord> {
        self.list().into_iter().find(|m| m.instance_id.as_deref() == Some(instance_id))
    }

    /// Records a machine's instance id when it has none yet; never changes one.
    pub fn set_instance(&mut self, id: &str, instance_id: &str) -> io::Result<()> {
        let Some(m) = self.machines.get_mut(id) else { return Ok(()) };
        if m.contains_key("instanceId") || !valid_instance_id(instance_id) { return Ok(()); }
        m.insert("instanceId".into(), json!(instance_id));
        self.save()
    }

    pub fn find_by_address(&self, host: &str, port: u16) -> Option<MachineRecord> {
        self.list().into_iter().find(|m| m.host == host && m.port == port)
    }

    /// How a machine's token is kept.
    pub fn seal_of(&self, id: &str) -> Option<SealKind> {
        self.machines.get(id).map(|m| if m.get("seal").and_then(Value::as_str) == Some("safeStorage") { SealKind::SafeStorage } else { SealKind::None })
    }

    /// Adds or replaces a machine and its token; sealed when the sealer can.
    pub async fn put(&mut self, record: &MachineRecord, token: &str) -> io::Result<()> {
        if !valid_token(token) { return Err(io::Error::new(io::ErrorKind::InvalidInput, "Not a device token.")); }
        let sealed = if self.sealer.kind() == SealKind::SafeStorage { self.sealer.seal(token).await.filter(|s| !s.is_empty()) } else { None };
        let Value::Object(mut o) = record.to_json() else { unreachable!() };
        o.insert("seal".into(), json!(if sealed.is_some() { "safeStorage" } else { "none" }));
        o.insert("token".into(), json!(sealed.unwrap_or_else(|| token.to_string())));
        self.machines.insert(record.id.clone(), o);
        self.opened.insert(record.id.clone(), token.to_string());
        self.save()
    }

    pub fn rename(&mut self, id: &str, name: &str) -> io::Result<()> {
        let Some(m) = self.machines.get_mut(id) else { return Ok(()) };
        m.insert("name".into(), json!(name));
        self.save()
    }

    pub fn remove(&mut self, id: &str) -> io::Result<bool> {
        self.opened.remove(id);
        if self.machines.shift_remove(id).is_none() { return Ok(false); }
        self.save()?;
        Ok(true)
    }

    /// The machine's token, opened once and kept in memory; None when it cannot be opened here.
    pub async fn token(&mut self, id: &str) -> Option<String> {
        if let Some(known) = self.opened.get(id) { return Some(known.clone()); }
        let m = self.machines.get(id)?;
        let stored = m.get("token").and_then(Value::as_str).unwrap_or("").to_string();
        let token = if m.get("seal").and_then(Value::as_str) == Some("safeStorage") { self.sealer.open(&stored).await? } else { stored };
        if !valid_token(&token) { return None; }
        self.opened.insert(id.into(), token.clone());
        Some(token)
    }
}

// ---- remote.json ------------------------------------------------------------------------------

/// The remote listener's switch, address (canonical, None until chosen) and port.
#[derive(Debug, Clone, PartialEq)]
pub struct RemoteConfig {
    pub enabled: bool,
    pub address: Option<String>,
    pub port: u16,
}

impl RemoteConfig {
    pub fn to_json(&self) -> Value { json!({ "enabled": self.enabled, "address": self.address, "port": self.port }) }
}

/// A paired device as the Settings page sees it: never its token or hash.
#[derive(Debug, Clone, PartialEq)]
pub struct RemoteDevice {
    pub id: String,
    pub name: String,
    pub created_at: f64,
    pub last_seen_at: Option<f64>,
    pub last_address: Option<String>,
}

impl RemoteDevice {
    pub fn to_json(&self) -> Value {
        json!({ "id": self.id, "name": self.name, "createdAt": js_num(self.created_at), "lastSeenAt": self.last_seen_at.map(js_num), "lastAddress": self.last_address })
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum PairResult {
    Paired { token: String, device: RemoteDevice },
    Invalid,
    Expired,
    Full,
}

impl PairResult {
    /// TypeScript's PairResult JSON.
    pub fn to_json(&self) -> Value {
        match self {
            PairResult::Paired { token, device } => json!({ "ok": true, "token": token, "device": device.to_json() }),
            PairResult::Invalid => json!({ "ok": false, "reason": "invalid" }),
            PairResult::Expired => json!({ "ok": false, "reason": "expired" }),
            PairResult::Full => json!({ "ok": false, "reason": "full" }),
        }
    }
}

/// Proof that a PodCode holds a device's secret: HMAC-SHA256 keyed with the SHA-256 of the
/// secret (hex, as remote.json keeps it) over the answering address and the asker's nonce.
pub fn device_proof(secret_hash_hex: &str, host: &str, nonce: &str) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(&unhex(secret_hash_hex)).expect("HMAC takes a key of any length");
    mac.update(format!("podcode-prove|{}|{nonce}", host.to_lowercase()).as_bytes());
    BASE64URL_NOPAD.encode(&mac.finalize().into_bytes())
}

/// The SHA-256 of a device token's secret (after its first dot), hex.
pub fn token_secret_hash(token: &str) -> String {
    let secret = token.find('.').map(|i| &token[i + 1..]).unwrap_or(token);
    hex(&sha256(secret))
}

/// A port the remote listener may use: an integer from 1024 to 65535.
pub fn valid_port(port: Option<&Value>) -> Option<u16> {
    let x = port.and_then(Value::as_f64)?;
    (x.fract() == 0.0 && (1024.0..=65535.0).contains(&x)).then_some(x as u16)
}

/// A device name for the list: printable, one line, at most 64 characters, else "Unnamed device".
pub fn clean_device_name(name: Option<&Value>) -> String {
    let clean = clean_name(name, true);
    if clean.is_empty() { "Unnamed device".into() } else { clean }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AddressKind { Tailscale, Lan }

/// A bind address that passed: its canonical form, family (4 or 6) and kind.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BindAddress { pub address: String, pub family: u8, pub kind: AddressKind }

/// server/remoteAddress.ts checkBindAddress: only a Tailscale or private-LAN IP literal of this
/// machine, never a wildcard, loopback, link-local, mapped or public address; Err is the reason.
pub fn check_bind_address(input: Option<&Value>) -> Result<BindAddress, String> {
    let input = match input.and_then(Value::as_str) { Some(s) if !s.is_empty() => s, _ => return Err("Choose an address.".into()) };
    if input != input.trim_matches(is_js_space) { return Err("That is not an IP address.".into()); }
    if input.contains('%') { return Err("Zone ids (such as %en0) are refused; link-local addresses cannot be used.".into()); }
    let with_port = |s: &str| s.rsplit_once(':').map(|(head, port)| !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()) && !head.is_empty() && head.bytes().all(|b| b.is_ascii_digit() || b == b'.')).unwrap_or(false);
    let bracket_port = input.starts_with('[') && input.rsplit_once("]:").map(|(_, port)| !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit())).unwrap_or(false);
    if with_port(input) || bracket_port { return Err("Give the address without a port; the port is set separately.".into()); }
    let bare = if input.starts_with('[') && input.ends_with(']') && input.len() >= 2 { &input[1..input.len() - 1] } else { input };
    if bare.contains(':') { check_v6(bare) } else { check_v4(bare) }
}

fn check_v4(address: &str) -> Result<BindAddress, String> {
    let parts: Vec<&str> = address.split('.').collect();
    let part_ok = |p: &&str| !p.is_empty() && p.len() <= 3 && p.bytes().all(|b| b.is_ascii_digit()) && (p.len() == 1 || !p.starts_with('0')) && p.parse::<u16>().map(|n| n <= 255).unwrap_or(false);
    if parts.len() != 4 || !parts.iter().all(part_ok) { return Err("Use a plain IPv4 address such as 100.101.102.103.".into()); }
    let o: Vec<u8> = parts.iter().map(|p| p.parse().unwrap()).collect();
    if address == "0.0.0.0" { return Err("A wildcard address would listen on every network, public ones included.".into()); }
    if address.starts_with("127.") { return Err("Loopback is the local window's address. Choose a Tailscale or LAN address.".into()); }
    let ok = |kind| Ok(BindAddress { address: address.to_string(), family: 4, kind });
    if o[0] == 100 && (64..=127).contains(&o[1]) { return ok(AddressKind::Tailscale); }
    if o[0] == 10 || (o[0] == 172 && (16..=31).contains(&o[1])) || (o[0] == 192 && o[1] == 168) { return ok(AddressKind::Lan); }
    Err("Only a Tailscale (100.64.0.0/10) or private LAN (10/8, 172.16/12, 192.168/16) address can be used.".into())
}

fn check_v6(address: &str) -> Result<BindAddress, String> {
    const MAPPED: &str = "IPv4-mapped and embedded IPv4 addresses are refused. Use the IPv4 address itself.";
    if address.contains('.') { return Err(MAPPED.into()); }
    let Ok(ip) = address.parse::<Ipv6Addr>() else { return Err("That is not an IP address.".into()) };
    let g = ip.segments();
    if g.iter().all(|&x| x == 0) { return Err("A wildcard address would listen on every network, public ones included.".into()); }
    if g[..7].iter().all(|&x| x == 0) && g[7] == 1 { return Err("Loopback is the local window's address. Choose a Tailscale or LAN address.".into()); }
    if g[..5].iter().all(|&x| x == 0) && (g[5] == 0xffff || g[5] == 0) { return Err(MAPPED.into()); }
    if g[0] == 0xfd7a && g[1] == 0x115c && g[2] == 0xa1e0 { return Ok(BindAddress { address: ip.to_string(), family: 6, kind: AddressKind::Tailscale }); }
    Err("Only Tailscale's IPv6 range (fd7a:115c:a1e0::/48) can be used; other IPv6 addresses are refused.".into())
}

/// Sliding-window counter of attempts, per key and in total.
struct RateLimit {
    by_key: HashMap<String, Vec<f64>>,
    all: Vec<f64>,
}

impl RateLimit {
    /// Counts an attempt; None when allowed, else the seconds until the next one would be.
    fn take(&mut self, key: &str, now: f64) -> Option<u64> {
        let since = now - PAIR_WINDOW_MS;
        self.all.retain(|&t| t > since);
        let mut mine: Vec<f64> = self.by_key.get(key).cloned().unwrap_or_default().into_iter().filter(|&t| t > since).collect();
        if self.by_key.len() > 1000 { self.by_key.retain(|_, times| times.iter().any(|&t| t > since)); }
        let full = if mine.len() >= PAIR_LIMIT_PER_PEER { Some(mine[0]) } else if self.all.len() >= PAIR_LIMIT_TOTAL { Some(self.all[0]) } else { None };
        if let Some(first) = full {
            self.by_key.insert(key.into(), mine);
            return Some((((first + PAIR_WINDOW_MS - now) / 1000.0).ceil()).max(1.0) as u64);
        }
        mine.push(now);
        self.all.push(now);
        self.by_key.insert(key.into(), mine);
        None
    }
}

const DEVICE_KEYS: [&str; 6] = ["id", "name", "secretHash", "createdAt", "lastSeenAt", "lastAddress"];

/// remote.json and the pairing state. The file is read once, at start.
pub struct RemoteAccess {
    pub file: PathBuf,
    config: RemoteConfig,
    instance: Option<String>,
    /// Each device as stored, in its key order, with unknown keys after.
    stored: indexmap::IndexMap<String, Map<String, Value>>,
    extra: Map<String, Value>,
    pairing: Option<([u8; 32], f64)>,
    limit: RateLimit,
    revoke_listeners: Vec<(usize, RevokeListener)>,
    next_listener: usize,
    seen_written: HashMap<String, f64>,
    now: Clock,
    entropy: Entropy,
}

fn default_config() -> RemoteConfig { RemoteConfig { enabled: false, address: None, port: DEFAULT_REMOTE_PORT } }

impl RemoteAccess {
    pub fn new(data_dir: &Path, now: Clock, entropy: Entropy) -> RemoteAccess {
        RemoteAccess {
            file: data_dir.join(REMOTE_FILE), config: default_config(), instance: None, stored: indexmap::IndexMap::new(), extra: Map::new(), pairing: None,
            limit: RateLimit { by_key: HashMap::new(), all: Vec::new() }, revoke_listeners: Vec::new(), next_listener: 0, seen_written: HashMap::new(), now, entropy,
        }
    }

    /// Reads remote.json. A damaged file is set aside and remote access starts off, with no devices.
    pub fn load(&mut self) {
        let Ok(raw) = fs::read_to_string(&self.file) else { return };
        let data = match serde_json::from_str::<Value>(&raw) {
            Ok(Value::Null) => return self.damaged("null"),
            Ok(data) => data,
            Err(err) => return self.damaged(&err.to_string()),
        };
        if let Some(i) = str_field(&data, "instanceId").filter(|i| valid_instance_id(i)) { self.instance = Some(i.into()); }
        let address = match data.get("address") { None | Some(Value::Null) => None, a => check_bind_address(a).ok().map(|a| a.address) };
        self.config = RemoteConfig { enabled: data.get("enabled") == Some(&Value::Bool(true)), address, port: valid_port(data.get("port")).unwrap_or(DEFAULT_REMOTE_PORT) };
        self.extra = unknown(&data, &["version", "instanceId", "enabled", "address", "port", "devices"]);
        for d in data.get("devices").and_then(Value::as_array).into_iter().flatten() {
            let id = string_of(d.get("id"));
            let hash = string_of(d.get("secretHash"));
            if !matches_id(&id, "dev_", 16) || hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) { continue; }
            let mut o = Map::new();
            o.insert("id".into(), json!(id));
            o.insert("name".into(), json!(clean_device_name(d.get("name"))));
            o.insert("secretHash".into(), json!(hash));
            o.insert("createdAt".into(), js_num(or_zero(js_number(d.get("createdAt")))));
            o.insert("lastSeenAt".into(), d.get("lastSeenAt").and_then(Value::as_f64).map(js_num).unwrap_or(Value::Null));
            o.insert("lastAddress".into(), str_field(d, "lastAddress").map(|a| json!(slice_utf16(a, 64))).unwrap_or(Value::Null));
            o.extend(unknown(d, &DEVICE_KEYS));
            self.stored.insert(id, o);
        }
    }

    fn damaged(&mut self, err: &str) {
        set_aside(&self.file, (self.now)(), "remote", &format!("Remote access is off. {err}"));
        self.config = default_config();
        self.stored.clear();
    }

    fn save(&self) -> io::Result<()> {
        let mut data = Map::new();
        data.insert("version".into(), json!(1));
        if let Some(i) = &self.instance { data.insert("instanceId".into(), json!(i)); }
        if let Value::Object(config) = self.config.to_json() { data.extend(config); }
        data.insert("devices".into(), Value::Array(self.stored.values().cloned().map(Value::Object).collect()));
        data.extend(self.extra.clone());
        write_pretty(&self.file, &Value::Object(data))
    }

    /// This PodCode's instance id: random, made on first use and kept in remote.json.
    pub fn instance_id(&mut self) -> io::Result<String> {
        if self.instance.is_none() {
            self.instance = Some(format!("inst_{}", hex(&(self.entropy)(8))));
            self.save()?;
        }
        Ok(self.instance.clone().unwrap())
    }

    pub fn settings(&self) -> RemoteConfig { self.config.clone() }

    /// Changes the switch, address or port; the caller has checked them.
    pub fn configure(&mut self, next: RemoteConfig) -> io::Result<()> {
        self.config = next;
        self.save()
    }

    fn view(d: &Map<String, Value>) -> RemoteDevice {
        RemoteDevice {
            id: d.get("id").and_then(Value::as_str).unwrap_or("").into(),
            name: d.get("name").and_then(Value::as_str).unwrap_or("").into(),
            created_at: d.get("createdAt").and_then(Value::as_f64).unwrap_or(0.0),
            last_seen_at: d.get("lastSeenAt").and_then(Value::as_f64),
            last_address: d.get("lastAddress").and_then(Value::as_str).map(String::from),
        }
    }

    /// The paired devices, oldest first.
    pub fn devices(&self) -> Vec<RemoteDevice> {
        let mut list: Vec<RemoteDevice> = self.stored.values().map(Self::view).collect();
        list.sort_by(|a, b| a.created_at.partial_cmp(&b.created_at).unwrap_or(std::cmp::Ordering::Equal));
        list
    }

    // ---- pairing ------------------------------------------------------------------------------

    /// A new one-time pairing code (kept hashed, in memory only); the previous one stops working.
    pub fn create_pairing(&mut self) -> (String, f64) {
        let code = BASE64URL_NOPAD.encode(&(self.entropy)(32));
        let expires_at = (self.now)() + PAIRING_TTL_MS;
        self.pairing = Some((sha256(&code), expires_at));
        (code, expires_at)
    }

    pub fn cancel_pairing(&mut self) { self.pairing = None; }

    /// The active code's expiry, never the code.
    pub fn pairing_info(&mut self) -> Option<f64> {
        if self.pairing.map(|(_, at)| at <= (self.now)()).unwrap_or(false) { self.pairing = None; }
        self.pairing.map(|(_, at)| at)
    }

    /// Counts a pairing attempt from a peer: None when allowed, else seconds to wait.
    pub fn pair_attempt(&mut self, peer: &str) -> Option<u64> { self.limit.take(peer, (self.now)()) }

    /// Trades the pairing code for a new device and its token. Works once.
    pub fn redeem(&mut self, code: Option<&Value>, name: Option<&Value>, peer: Option<&str>) -> io::Result<PairResult> {
        let Some((hash, expires_at)) = self.pairing else { return Ok(PairResult::Invalid) };
        let Some(code) = code.and_then(Value::as_str).filter(|c| base64url_chars(c, 43, 43)) else { return Ok(PairResult::Invalid) };
        if !same_digest(&sha256(code), &hash) { return Ok(PairResult::Invalid); }
        self.pairing = None; // single use, whatever happens next
        if expires_at <= (self.now)() { return Ok(PairResult::Expired); }
        if self.stored.len() >= MAX_DEVICES { return Ok(PairResult::Full); }
        let id = format!("dev_{}", hex(&(self.entropy)(8)));
        let secret = BASE64URL_NOPAD.encode(&(self.entropy)(32));
        let now = (self.now)();
        let mut o = Map::new();
        o.insert("id".into(), json!(id));
        o.insert("name".into(), json!(clean_device_name(name)));
        o.insert("secretHash".into(), json!(hex(&sha256(&secret))));
        o.insert("createdAt".into(), js_num(now));
        o.insert("lastSeenAt".into(), js_num(now));
        o.insert("lastAddress".into(), peer.map(|p| json!(p)).unwrap_or(Value::Null));
        let device = Self::view(&o);
        self.stored.insert(id.clone(), o);
        self.seen_written.insert(id.clone(), now);
        self.save()?;
        Ok(PairResult::Paired { token: format!("{id}.{secret}"), device })
    }

    // ---- tokens -------------------------------------------------------------------------------

    /// The device a token belongs to, or None. Records when and from where it was used.
    pub fn verify(&mut self, token: Option<&Value>, peer: Option<&str>) -> io::Result<Option<RemoteDevice>> {
        let Some(token) = token.and_then(Value::as_str) else { return Ok(None) };
        let Some((id, secret)) = token.split_once('.') else { return Ok(None) };
        if !matches_id(id, "dev_", 16) || !base64url_chars(secret, 43, 43) { return Ok(None); }
        // The same work for an unknown id, so timing does not tell which ids exist.
        let expected = match self.stored.get(id) { Some(d) => unhex(d.get("secretHash").and_then(Value::as_str).unwrap_or("")), None => sha256("no such device").to_vec() };
        if !same_digest(&sha256(secret), &expected) || !self.stored.contains_key(id) { return Ok(None); }
        let now = (self.now)();
        let device = self.stored.get_mut(id).unwrap();
        let moved = peer.is_some() && peer != device.get("lastAddress").and_then(Value::as_str);
        device.insert("lastSeenAt".into(), js_num(now));
        if let Some(p) = peer { device.insert("lastAddress".into(), json!(p)); }
        let view = Self::view(device);
        if moved || now - self.seen_written.get(id).copied().unwrap_or(0.0) >= SEEN_WRITE_MS {
            self.seen_written.insert(id.into(), now);
            self.save()?;
        }
        Ok(Some(view))
    }

    /// device_proof for one of this PodCode's devices, answering as `host`; None for an unknown
    /// device or a bad nonce.
    pub fn prove(&self, device_id: Option<&Value>, host: &str, nonce: Option<&Value>) -> Option<String> {
        let (Some(id), Some(nonce)) = (device_id.and_then(Value::as_str), nonce.and_then(Value::as_str)) else { return None };
        if !base64url_chars(nonce, 22, 128) { return None; }
        let hash = self.stored.get(id)?.get("secretHash").and_then(Value::as_str)?;
        Some(device_proof(hash, host, nonce))
    }

    /// Forgets a device's token; its connections and terminals are ended by the listeners.
    pub fn revoke(&mut self, id: &str) -> io::Result<bool> {
        if self.stored.shift_remove(id).is_none() { return Ok(false); }
        self.seen_written.remove(id);
        self.save()?;
        for (_, listener) in &self.revoke_listeners { listener(id); }
        Ok(true)
    }

    /// Calls `listener` with each revoked device's id; the number undoes it with off_revoke.
    pub fn on_revoke(&mut self, listener: RevokeListener) -> usize {
        self.next_listener += 1;
        self.revoke_listeners.push((self.next_listener, listener));
        self.next_listener
    }

    pub fn off_revoke(&mut self, id: usize) { self.revoke_listeners.retain(|(n, _)| *n != id); }

    /// Writes last-seen times not yet on disk (when PodCode stops).
    pub fn flush(&self) -> io::Result<()> {
        if self.stored.is_empty() { Ok(()) } else { self.save() }
    }
}

#[cfg(test)]
#[path = "remote_store_tests.rs"]
mod tests;
