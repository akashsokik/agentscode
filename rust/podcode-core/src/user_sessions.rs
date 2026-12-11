//! Browser sign-in sessions and the one-time sign-in code, as server/userAuth.ts's UserKey keeps
//! them (ACH-454, the R13 gate's fourth follow-up). The desktop app's run key stays in the front
//! door's Context; this holds what a browser without the desktop app gets instead:
//!
//! - the sign-in code: 16 random bytes as hex, printed in a link; only the last one made works, once
//!   (newLoginCode, redeemLoginCode); using it makes the next one, so the server can print it;
//! - a session: 32 random bytes as hex, good for LOGIN_MAX_AGE_S (12 hours) from sign-in, given in
//!   `x-podcode-user` like the run key, pruned once it has expired (newBrowserSession, allows);
//! - whether a window has signed in yet this run (windowSignedIn, GET /api/health's `window`).
//!
//! Sessions live in memory only, as TypeScript's do: a restart signs browsers out.
use std::collections::HashMap;
use std::sync::Mutex;

/// userAuth.ts LOGIN_MAX_AGE_S: how long a browser's sign-in lasts, half a day.
pub const LOGIN_MAX_AGE_S: u64 = 12 * 60 * 60;

/// Milliseconds since the epoch, as `Date.now()` reads them.
pub type Clock = fn() -> u64;

fn wall_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn random_hex(bytes: usize) -> String {
    let mut b = vec![0u8; bytes];
    getrandom::fill(&mut b).expect("the system's random source");
    b.iter().map(|x| format!("{x:02x}")).collect()
}

#[derive(Default)]
struct State {
    login_code: Option<String>,
    /// Session token to the time it expires, in ms.
    sessions: HashMap<String, u64>,
}

pub struct UserSessions {
    state: Mutex<State>,
    clock: Clock,
    /// Where the sign-in link points (server/index.ts `page`): set when the core prints the first
    /// one, outside the desktop app; unset, no link is printed.
    page: std::sync::OnceLock<u16>,
}

impl Default for UserSessions {
    fn default() -> Self { Self::with_clock(wall_ms) }
}

impl UserSessions {
    pub fn with_clock(clock: Clock) -> Self { UserSessions { state: Mutex::new(State::default()), clock, page: std::sync::OnceLock::new() } }

    /// The sign-in link's line, as server/index.ts prints it, with a fresh code (newLoginCode).
    pub fn link_line(&self, page: u16) -> String {
        format!("Sign in a browser (one use, lasts 12 h; the desktop app needs none): http://127.0.0.1:{page}/login?code={}", self.new_login_code())
    }

    /// No desktop app holds the key (server/index.ts): print the first sign-in link, pointing at
    /// `page`; each use of it prints the next (print_next).
    pub fn print_first(&self, page: u16) {
        if self.page.set(page).is_ok() { println!("{}", self.link_line(page)); }
    }

    /// After a sign-in code was used (onLoginUsed): the next link, for another browser. Nothing in the
    /// desktop app, which printed none.
    pub fn print_next(&self) {
        if let Some(page) = self.page.get() { println!("{}", self.link_line(*page)); }
    }

    fn prune(&self, state: &mut State) {
        let now = (self.clock)();
        state.sessions.retain(|_, expires| *expires > now);
    }

    /// Whether `token` is a live browser session (userAuth.ts allows, its session half).
    pub fn allows(&self, token: &str) -> bool {
        if token.is_empty() || token.len() > 256 { return false; }
        let mut state = self.state.lock().unwrap();
        self.prune(&mut state);
        state.sessions.contains_key(token)
    }

    /// A new session for a browser that signed in (newBrowserSession).
    pub fn new_browser_session(&self) -> String {
        let mut state = self.state.lock().unwrap();
        self.prune(&mut state);
        let token = random_hex(32);
        state.sessions.insert(token.clone(), (self.clock)() + LOGIN_MAX_AGE_S * 1000);
        token
    }

    /// A fresh one-time sign-in code; the last one stops working (newLoginCode).
    pub fn new_login_code(&self) -> String {
        let code = random_hex(16);
        self.state.lock().unwrap().login_code = Some(code.clone());
        code
    }

    /// Uses the sign-in code: true once, for the code last made (redeemLoginCode). The caller prints
    /// the next link (onLoginUsed).
    pub fn redeem_login_code(&self, given: Option<&str>) -> bool {
        let mut state = self.state.lock().unwrap();
        let Some(code) = state.login_code.as_deref() else { return false };
        let Some(given) = given else { return false };
        if !crate::family::same(code.as_bytes(), given.as_bytes()) { return false; }
        state.login_code = None;
        true
    }
}

/// userAuth.ts safeNext: where a sign-in may send the browser next, a path on this server only
/// (never `//host` or `/\host`, nor anything with a control character or space), else `/`.
pub fn safe_next(to: Option<&str>) -> &str {
    match to {
        Some(t) if t.starts_with('/') && !t[1..].starts_with(['/', '\\']) && !t.chars().any(|c| (c as u32) <= 0x20 || c as u32 == 0x7f) => t,
        _ => "/",
    }
}

#[cfg(test)]
#[path = "user_sessions_tests.rs"]
mod tests;
