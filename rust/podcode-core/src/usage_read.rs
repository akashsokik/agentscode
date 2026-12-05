//! The engine usage reads (ACH-304): what server/usage.ts's fetchClaudeUsage, fetchCodexUsage and
//! fetchAntigravityUsage do, as stateless reads TypeScript asks for when rust.json gives "usage" to
//! Rust (TypeScript keeps the tracker: its cache, the limits turns note, the engine room). The same
//! messages and `unavailable` flags, so the footer shows the same thing whichever side read.
//!
//! Credentials are read only: never refreshed or written, never logged, and sent only to the service
//! that issued them. In a contract run (PODCODE_CONTRACT=1) only the run's stand-ins are asked
//! (PODCODE_CONTRACT_SECURITY, a loopback PODCODE_CONTRACT_CLAUDE_USAGE_URL); a missing one refuses.

use crate::usage::{antigravity_auth, js_trim, parse_antigravity_quota_text, parse_antigravity_usage, parse_claude_usage, parse_codex_limits, timestamp_ms, Read, UsageError};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;

const SECURITY: &str = "/usr/bin/security";
const CLAUDE_USAGE_URL: &str = "https://api.anthropic.com/api/oauth/usage";
/// What a contract run reads instead of a stand-in it was not given (server/usage.ts CONTRACT_NO_READ).
pub const CONTRACT_NO_READ: &str = "Claude usage is not read in contract runs.";

/// Where reads go: the real tools and endpoint, or a contract run's stand-ins.
#[derive(Clone, Debug, Default)]
pub struct ReadOptions {
    pub contract: bool,
    pub security: Option<PathBuf>,
    pub claude_usage_url: Option<String>,
}

/// Whether main.rs accepted this process as a contract run (the server mode, PODCODE_CONTRACT=1 and a
/// well-formed PODCODE_CONTRACT_KEY: main.rs `contract_key`). Set once, before the families are made.
static CONTRACT_RUN: std::sync::OnceLock<bool> = std::sync::OnceLock::new();

pub fn set_contract_run(accepted: bool) {
    let _ = CONTRACT_RUN.set(accepted);
}

impl ReadOptions {
    /// For this process: a contract run's stand-ins once main.rs accepted the run, else the real tools.
    pub fn this_run() -> Self {
        Self::for_run(CONTRACT_RUN.get().copied().unwrap_or(false), |name| std::env::var(name).ok())
    }

    /// The stand-ins are honoured only in an accepted contract run, as server/contract.ts takes them
    /// only with the run it accepted. Anywhere else (the front-door mode Electron starts, say) they are
    /// ignored: they could otherwise name the tool run as the Keychain, or where the user's token goes.
    pub fn for_run(contract_run: bool, var: impl Fn(&str) -> Option<String>) -> Self {
        if !contract_run {
            return ReadOptions::default();
        }
        ReadOptions {
            contract: true,
            security: var("PODCODE_CONTRACT_SECURITY").filter(|v| !v.is_empty()).map(PathBuf::from),
            claude_usage_url: var("PODCODE_CONTRACT_CLAUDE_USAGE_URL").filter(|u| loopback(u)),
        }
    }
}

/// Only a loopback http URL stands in for Claude's endpoint (server/contract.ts loopbackUrl).
fn loopback(url: &str) -> bool {
    let Some(rest) = url.strip_prefix("http://") else { return false };
    let host = rest.split(['/', '?', '#']).next().unwrap_or("");
    let name = if host.starts_with('[') { host.split(']').next().map(|h| format!("{h}]")).unwrap_or_default() } else { host.split(':').next().unwrap_or("").to_string() };
    matches!(name.as_str(), "127.0.0.1" | "localhost" | "[::1]")
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

fn home() -> PathBuf {
    std::env::var_os("HOME").map(PathBuf::from).unwrap_or_default()
}

// ---- engine binaries ---------------------------------------------------------------------------

/// A reader's child process. A contract run's settings (its user key among them) stay in this
/// process, as server/contract.ts takes them out of TypeScript's environment before anything runs.
fn command(bin: &Path) -> Command {
    let mut command = Command::new(bin);
    for (name, _) in std::env::vars_os() {
        if name.to_string_lossy().starts_with("PODCODE_CONTRACT") {
            command.env_remove(name);
        }
    }
    command.stdin(Stdio::null()).kill_on_drop(true);
    command
}

/// server/config.ts findBinary: PATH, then the install folders a GUI-launched shell may miss.
pub fn find_binary(name: &str) -> Option<PathBuf> {
    let home = home();
    let extra = [home.join(".local/bin"), home.join(".bun/bin"), home.join(".npm-global/bin"), PathBuf::from("/opt/homebrew/bin"), PathBuf::from("/usr/local/bin")];
    let path = std::env::var_os("PATH").unwrap_or_default();
    std::env::split_paths(&path).filter(|d| !d.as_os_str().is_empty()).chain(extra).map(|d| d.join(name)).find(|p| executable(p))
}

#[cfg(unix)]
fn executable(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(path).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

#[cfg(not(unix))]
fn executable(path: &Path) -> bool {
    path.is_file()
}

// ---- Claude ------------------------------------------------------------------------------------

/// Claude Code's Keychain item: one per config folder, named after a hash of it when one is set.
pub fn keychain_service(config_dir: Option<&str>) -> String {
    use sha2::{Digest, Sha256};
    use unicode_normalization::UnicodeNormalization;
    match config_dir {
        None => "Claude Code-credentials".to_string(),
        Some(dir) => {
            let digest = Sha256::digest(dir.nfc().collect::<String>().as_bytes());
            let hex: String = digest.iter().map(|b| format!("{b:02x}")).collect();
            format!("Claude Code-credentials-{}", &hex[..8])
        }
    }
}

/// The raw Keychain secret, or None when there is no item or it cannot be read (5 s, as TypeScript).
async fn read_keychain(service: &str, security: &Path) -> Option<String> {
    let run = command(security).args(["find-generic-password", "-s", service, "-w"]).stdout(Stdio::piped()).stderr(Stdio::null()).output();
    let output = tokio::time::timeout(Duration::from_secs(5), run).await.ok()?.ok()?;
    (output.status.success() && output.stdout.len() <= 1024 * 1024).then(|| String::from_utf8_lossy(&output.stdout).into_owned())
}

/// A credentials blob with a non-blank access token (server/usage.ts credentialBlob). Never echoes it.
pub fn credential_blob(raw: &str) -> Option<Value> {
    let value: Value = serde_json::from_str(js_trim(raw)).ok()?;
    let map = value.as_object()?;
    let oauth = map.get("claudeAiOauth").filter(|v| v.is_object()).unwrap_or(&value);
    oauth.get("accessToken").and_then(Value::as_str).filter(|t| !js_trim(t).is_empty())?;
    Some(value)
}

async fn claude_credentials(options: &ReadOptions) -> Option<Value> {
    let config_dir = std::env::var("CLAUDE_CONFIG_DIR").ok().filter(|d| !d.is_empty());
    // On macOS the CLI keeps its login in the Keychain; a contract run asks its stand-in on every platform.
    let security = if options.contract { options.security.clone() } else if cfg!(target_os = "macos") { Some(PathBuf::from(SECURITY)) } else { None };
    if let Some(security) = security {
        if let Some(raw) = read_keychain(&keychain_service(config_dir.as_deref()), &security).await {
            return credential_blob(&raw);
        }
    }
    let dir = config_dir.map(PathBuf::from).unwrap_or_else(|| home().join(".claude"));
    credential_blob(&std::fs::read_to_string(dir.join(".credentials.json")).ok()?)
}

/// An expired token is not a sign-out while a refresh token is there (server/usage.ts expiredError).
fn expired_error(oauth: &Value) -> UsageError {
    let renewable = oauth.get("refreshToken").and_then(Value::as_str).is_some_and(|t| !js_trim(t).is_empty());
    if renewable {
        UsageError::new("Claude usage updates after your next Claude message.", false)
    } else {
        UsageError::new("Claude sign-in expired. Run claude auth login, then refresh.", true)
    }
}

/// One HTTP client for the process, made on the first Claude read: never unless usage is Rust's.
fn client() -> Result<&'static reqwest::Client, UsageError> {
    static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    if let Some(client) = CLIENT.get() {
        return Ok(client);
    }
    // As Node's fetch: Mozilla's roots (webpki-roots), and no proxy from the environment.
    let made = reqwest::Client::builder().no_proxy().timeout(Duration::from_secs(10)).build().map_err(|_| UsageError::new("Could not reach Claude usage. Try refreshing again.", false))?;
    Ok(CLIENT.get_or_init(|| made))
}

pub async fn read_claude(options: &ReadOptions) -> Read {
    if options.contract && options.security.is_none() {
        return Err(UsageError::new(CONTRACT_NO_READ, true));
    }
    let Some(credentials) = claude_credentials(options).await else {
        return Err(UsageError::new("Sign in with claude auth login, then refresh usage.", true));
    };
    let oauth = credentials.get("claudeAiOauth").filter(|v| v.is_object()).unwrap_or(&credentials);
    let token = oauth.get("accessToken").and_then(Value::as_str).unwrap_or_default().to_string();
    let expiry = match oauth.get("expiresAt") {
        Some(Value::Number(n)) => n.as_f64(),
        Some(other) => timestamp_ms(other).map(|ms| ms as f64),
        None => None,
    };
    if expiry.is_some_and(|e| e <= now_ms() as f64) {
        return Err(expired_error(oauth));
    }
    if options.contract && options.claude_usage_url.is_none() {
        return Err(UsageError::new(CONTRACT_NO_READ, true));
    }
    let url = if options.contract { options.claude_usage_url.clone().unwrap_or_default() } else { CLAUDE_USAGE_URL.to_string() };
    let response = client()?
        .get(url)
        .header("Authorization", format!("Bearer {token}"))
        .header("anthropic-beta", "oauth-2025-04-20")
        .header("User-Agent", "claude-code/2.1.0")
        .send()
        .await
        .map_err(|_| UsageError::new("Could not reach Claude usage. Try refreshing again.", false))?;
    let status = response.status().as_u16();
    if status == 401 {
        return Err(expired_error(oauth));
    }
    if status == 403 {
        return Err(UsageError::new("Claude usage is unavailable for this account.", true));
    }
    if !response.status().is_success() {
        return Err(UsageError::new(format!("Claude usage request failed ({status})."), false));
    }
    let body = response.bytes().await.map(|b| String::from_utf8_lossy(&b).into_owned()).unwrap_or_default();
    if body.is_empty() || body.encode_utf16().count() > 1024 * 1024 {
        return Err(UsageError::new("Could not read Claude usage response.", false));
    }
    let value: Value = serde_json::from_str(&body).map_err(|_| UsageError::new("Claude usage response was not JSON.", false))?;
    parse_claude_usage(&value)
}

// ---- Codex -------------------------------------------------------------------------------------

/// JavaScript's String(value) for a JSON value (an error message Codex sent as something else).
fn js_string(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Null => "null".to_string(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => match n.as_f64() {
            Some(f) if f.fract() == 0.0 && f.abs() < 1e21 => format!("{}", f as i128),
            Some(f) => f.to_string(),
            None => n.to_string(),
        },
        Value::Array(items) => items.iter().map(|v| if v.is_null() { String::new() } else { js_string(v) }).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".to_string(),
    }
}

/// server/usage.ts codexError: a sign-in problem says what to do; anything else as Codex said it.
fn codex_error(message: &str) -> UsageError {
    let lower = message.to_lowercase();
    if ["not installed", "not signed in", "not authenticated", "authentication required", "not logged in"].iter().any(|s| lower.contains(s)) {
        return UsageError::new("Sign in with codex login, then refresh usage.", true);
    }
    let units: Vec<u16> = message.encode_utf16().collect();
    let text = if units.len() > 200 { format!("{}...", String::from_utf16_lossy(&units[..199])) } else if message.is_empty() { "Codex usage request failed.".to_string() } else { message.to_string() };
    UsageError::new(text, false)
}

/// A short-lived `codex app-server`, asked for the account's rate limits over its JSON-RPC lines.
pub async fn read_codex(bin: Option<&Path>, timeout: Duration) -> Read {
    let Some(bin) = bin else { return Err(UsageError::new("Codex is not installed.", true)) };
    let mut child = match command(bin).arg("app-server").stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn() {
        Ok(child) => child,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Err(UsageError::new("Codex is not installed.", true)),
        Err(_) => return Err(UsageError::new("Could not start Codex.", false)),
    };
    let mut stdin = child.stdin.take().expect("piped stdin");
    let mut stdout = child.stdout.take().expect("piped stdout");
    let session = async {
        let line_of = |message: Value| format!("{message}\n");
        let _ = stdin.write_all(line_of(json!({ "id": 1, "method": "initialize", "params": { "clientInfo": { "name": "podcode", "version": "0.1.0" }, "capabilities": { "experimentalApi": true } } })).as_bytes()).await;
        let (mut buffer, mut chunk) = (Vec::<u8>::new(), vec![0u8; 64 * 1024]);
        loop {
            let read = stdout.read(&mut chunk).await.unwrap_or(0);
            if read == 0 {
                return Err(UsageError::new("Codex exited before reporting usage.", false));
            }
            buffer.extend_from_slice(&chunk[..read]);
            while let Some(at) = buffer.iter().position(|&b| b == b'\n') {
                let raw: Vec<u8> = buffer.drain(..=at).collect();
                let text = String::from_utf8_lossy(&raw[..raw.len() - 1]).into_owned();
                let line = js_trim(&text);
                if line.is_empty() {
                    continue;
                }
                let Some(map) = serde_json::from_str::<Value>(line).ok().and_then(|m| m.as_object().cloned()) else { continue };
                let failure = map.get("error").and_then(Value::as_object).map(|e| match e.get("message") {
                    None | Some(Value::Null) => "Codex usage request failed.".to_string(),
                    Some(message) => js_string(message),
                });
                // A request from the server: answer the clock, decline the rest.
                if let (Some(method), Some(id)) = (map.get("method").and_then(Value::as_str), map.get("id")) {
                    let reply = if method == "currentTime/read" {
                        json!({ "id": id, "result": { "currentTimeAt": now_ms().div_euclid(1000) } })
                    } else {
                        json!({ "id": id, "error": { "code": -32601, "message": "Unsupported method" } })
                    };
                    let _ = stdin.write_all(line_of(reply).as_bytes()).await;
                    continue;
                }
                let id = map.get("id").and_then(Value::as_f64);
                if id == Some(1.0) {
                    if let Some(failure) = failure {
                        return Err(codex_error(&failure));
                    }
                    let _ = stdin.write_all(line_of(json!({ "method": "initialized" })).as_bytes()).await;
                    let _ = stdin.write_all(line_of(json!({ "id": 2, "method": "account/rateLimits/read", "params": {} })).as_bytes()).await;
                } else if id == Some(2.0) {
                    if let Some(failure) = failure {
                        return Err(codex_error(&failure));
                    }
                    let windows = parse_codex_limits(map.get("result").unwrap_or(&Value::Null));
                    if windows.is_empty() {
                        return Err(UsageError::new("No Codex subscription usage available for this account.", true));
                    }
                    return Ok(windows);
                }
            }
            if buffer.len() > 4 * 1024 * 1024 {
                return Err(UsageError::new("Codex usage response was too large.", false));
            }
        }
    };
    let result = tokio::time::timeout(timeout, session).await.unwrap_or_else(|_| Err(UsageError::new("Codex usage request timed out.", false)));
    let _ = child.start_kill();
    result
}

// ---- Antigravity -------------------------------------------------------------------------------

/// A pipe read to its end, keeping what arrives while under `cap` (TypeScript appends whole chunks
/// until the cap, then drops the rest but keeps reading).
async fn read_capped(mut pipe: impl AsyncRead + Unpin, cap: usize) -> Vec<u8> {
    let (mut kept, mut chunk) = (Vec::new(), vec![0u8; 64 * 1024]);
    while let Ok(read) = pipe.read(&mut chunk).await {
        if read == 0 {
            break;
        }
        if kept.len() < cap {
            kept.extend_from_slice(&chunk[..read]);
        }
    }
    kept
}

/// Antigravity's plan limits from read-only `agy usage --json` (stdin closed, ACH-151).
pub async fn read_antigravity(bin: Option<&Path>, timeout: Duration) -> Read {
    let Some(bin) = bin else { return Err(UsageError::new("Antigravity is not installed.", true)) };
    let mut child = match command(bin).args(["usage", "--json"]).env("NO_COLOR", "1").stdout(Stdio::piped()).stderr(Stdio::piped()).spawn() {
        Ok(child) => child,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Err(UsageError::new("Antigravity is not installed.", true)),
        Err(_) => return Err(UsageError::new("Could not start Antigravity.", false)),
    };
    let (out, err) = (child.stdout.take().expect("piped stdout"), child.stderr.take().expect("piped stderr"));
    let run = async {
        let (stdout, stderr) = tokio::join!(read_capped(out, 1024 * 1024), read_capped(err, 64 * 1024));
        let status = child.wait().await.ok();
        (String::from_utf8_lossy(&stdout).into_owned(), String::from_utf8_lossy(&stderr).into_owned(), status.and_then(|s| s.code()))
    };
    let Ok((stdout, stderr, code)) = tokio::time::timeout(timeout, run).await else {
        return Err(UsageError::new("Antigravity usage request timed out.", false));
    };
    let combined = format!("{stderr}\n{stdout}");
    if antigravity_auth(&combined) {
        return Err(UsageError::new("Antigravity is not signed in. Run `agy` in a terminal once, then refresh usage.", true));
    }
    let trimmed = js_trim(&stdout);
    if trimmed.is_empty() {
        return Err(UsageError::new(if code == Some(0) { "Antigravity usage response was empty." } else { "Could not reach Antigravity usage. Try refreshing again." }, false));
    }
    let Ok(parsed) = serde_json::from_str::<Value>(trimmed) else {
        // At the quota, agy may print its quota line instead: that is the state to show.
        if let Some(reached) = parse_antigravity_quota_text(&combined, now_ms()) {
            return Ok(vec![reached]);
        }
        return Err(UsageError::new(if code == Some(0) { "Antigravity usage response was not JSON." } else { "Could not reach Antigravity usage. Try refreshing again." }, false));
    };
    parse_antigravity_usage(&parsed)
}

/// The executable an engine's read runs, when it runs one (Claude's reads a login and an endpoint).
pub fn binary_of(engine: &str) -> Option<&'static str> {
    match engine {
        "codex" => Some("codex"),
        "antigravity" => Some("agy"),
        _ => None,
    }
}

/// One engine's read, by its PodCode name; None for an engine with no reader (TypeScript answers).
pub async fn read(engine: &str, options: &ReadOptions) -> Option<Read> {
    const ENGINE_MS: Duration = Duration::from_secs(20);
    Some(match engine {
        "claude" => read_claude(options).await,
        "codex" => read_codex(find_binary("codex").as_deref(), ENGINE_MS).await,
        "antigravity" => read_antigravity(find_binary("agy").as_deref(), ENGINE_MS).await,
        _ => return None,
    })
}

#[cfg(test)]
#[path = "usage_read_tests.rs"]
mod tests;
