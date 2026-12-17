//! UserSessions against server/userAuth.ts's UserKey: the sign-in code is good once and only the last
//! one; a session lasts 12 hours, then is pruned; safeNext keeps a sign-in on this server.
use super::*;
use std::sync::atomic::{AtomicU64, Ordering};

static NOW: AtomicU64 = AtomicU64::new(1_000_000);
fn clock() -> u64 { NOW.load(Ordering::SeqCst) }

#[test]
fn the_sign_in_code_works_once_and_only_the_last_one() {
    let s = UserSessions::with_clock(clock);
    assert!(!s.redeem_login_code(Some("")), "no code made yet");
    let first = s.new_login_code();
    assert_eq!(first.len(), 32);
    assert!(first.bytes().all(|b| b.is_ascii_hexdigit()));
    let second = s.new_login_code();
    assert!(!s.redeem_login_code(Some(&first)), "an older code stops working");
    assert!(!s.redeem_login_code(None));
    assert!(!s.redeem_login_code(Some(&second[..31])), "a shorter code");
    assert!(s.redeem_login_code(Some(&second)));
    assert!(!s.redeem_login_code(Some(&second)), "once");
}

#[test]
fn a_session_lasts_twelve_hours() {
    let s = UserSessions::with_clock(clock);
    NOW.store(5_000_000, Ordering::SeqCst);
    let token = s.new_browser_session();
    assert_eq!(token.len(), 64);
    assert!(s.allows(&token));
    assert!(!s.allows(""), "nothing is not a session");
    assert!(!s.allows(&token[..63]));
    assert!(!s.allows(&"0".repeat(300)), "too long");
    NOW.store(5_000_000 + LOGIN_MAX_AGE_S * 1000 - 1, Ordering::SeqCst);
    assert!(s.allows(&token), "a millisecond before it ends");
    NOW.store(5_000_000 + LOGIN_MAX_AGE_S * 1000, Ordering::SeqCst);
    assert!(!s.allows(&token), "expired at 12 hours, as `expires <= Date.now()` prunes it");
    assert_ne!(s.new_browser_session(), token, "a new one each time");
}

#[test]
fn a_sign_in_goes_only_to_a_path_on_this_server() {
    for (to, want) in [
        (Some("/agents/a1"), "/agents/a1"),
        (Some("/"), "/"),
        (Some("//evil.example"), "/"),
        (Some("/\\evil.example"), "/"),
        (Some("https://evil.example"), "/"),
        (Some("/a b"), "/"),
        (Some("/a\u{7f}"), "/"),
        (Some("/a\tb"), "/"),
        (Some(""), "/"),
        (None, "/"),
    ] {
        assert_eq!(safe_next(to), want, "{to:?}");
    }
}

/// tests/userAuth.test.ts:168-185, its session lines (R14 final, ACH-556): a browser session is
/// allowed when made, and not 12 hours and a millisecond later (the original moved Date.now by
/// 12 * 60 * 60 * 1000 + 1).
#[test]
fn browser_sessions_expire() {
    static AT: AtomicU64 = AtomicU64::new(9_000_000);
    let s = UserSessions::with_clock(|| AT.load(Ordering::SeqCst));
    let session = s.new_browser_session();
    assert!(s.allows(&session));
    AT.store(9_000_000 + 12 * 60 * 60 * 1000 + 1, Ordering::SeqCst);
    assert!(!s.allows(&session));
}
