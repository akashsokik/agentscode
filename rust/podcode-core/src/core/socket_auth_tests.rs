//! The socket tickets and the /ws handshake's own checks (ACH-452), as server/userAuth.ts,
//! server/app.ts and `ws` have them.

use super::*;

#[test]
fn a_ticket_lets_one_handshake_of_its_path_from_its_origin_in() {
    let tickets = SocketTickets::default();
    let origin = "http://127.0.0.1:4000";
    let ticket = tickets.issue("/ws", origin);
    assert_eq!(ticket.len(), 64, "32 random bytes as hex");
    assert!(ticket.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()));
    assert_ne!(tickets.issue("/ws", origin), ticket, "each one new");
    assert!(!tickets.redeem(&ticket, "/ws/terminal/t1", Some(origin)), "another path");
    assert!(!tickets.redeem(&ticket, "/ws", Some("http://localhost:4000")), "another Origin");
    assert!(!tickets.redeem(&ticket, "/ws", None), "no Origin");
    assert!(tickets.redeem(&ticket, "/ws", Some(origin)), "a refused try leaves it usable");
    assert!(!tickets.redeem(&ticket, "/ws", Some(origin)), "once only");
    assert!(!tickets.redeem("", "/ws", Some(origin)));
}

#[test]
fn a_ticket_lasts_thirty_seconds_and_expired_ones_are_dropped() {
    let tickets = SocketTickets::default();
    let at = Instant::now();
    let fresh = tickets.issue_at("/ws", "http://127.0.0.1:1", at);
    let late = tickets.issue_at("/ws", "http://127.0.0.1:1", at);
    assert!(tickets.redeem_at(&fresh, "/ws", Some("http://127.0.0.1:1"), at + TICKET_LIFE - Duration::from_millis(1)));
    assert!(!tickets.redeem_at(&late, "/ws", Some("http://127.0.0.1:1"), at + TICKET_LIFE), "expired at 30 s");
    assert_eq!(tickets.len(), 0, "the expired one was dropped");
    tickets.issue_at("/ws", "http://127.0.0.1:1", at);
    tickets.issue_at("/ws", "http://127.0.0.1:1", at + TICKET_LIFE);
    assert_eq!(tickets.len(), 1, "issuing drops the expired too");
}

#[test]
fn ticket_paths_are_app_ts_s() {
    for ok in ["/ws", "/ws/terminal/t1", "/ws/browser/mach_1--tab-2", &format!("/ws/terminal/{}", "a".repeat(80))] {
        assert!(ticket_path(ok), "{ok}");
    }
    for bad in ["", "/", "/ws/", "/WS", "/ws/terminal/", "/ws/terminal", "/ws/other/t1", "/ws/terminal/t1/", "/ws/terminal/a.b", "/ws/terminal/é", "/ws/terminal/t%31", "/ws?x=1", &format!("/ws/browser/{}", "a".repeat(81))] {
        assert!(!ticket_path(bad), "{bad}");
    }
}

#[test]
fn the_offered_ticket_is_the_protocol_header_without_its_prefix() {
    let mut headers = HeaderMap::new();
    assert_eq!(offered_ticket(&headers), "");
    headers.insert(header::SEC_WEBSOCKET_PROTOCOL, "podcode-ticket.abc".parse().unwrap());
    assert_eq!(offered_ticket(&headers), "abc");
    headers.insert(header::SEC_WEBSOCKET_PROTOCOL, "abc".parse().unwrap());
    assert_eq!(offered_ticket(&headers), "abc", "the prefix is optional, as app.ts's replace");
    headers.insert(header::SEC_WEBSOCKET_PROTOCOL, "podcode-ticket.abc, other".parse().unwrap());
    assert_eq!(offered_ticket(&headers), "abc, other", "the whole header: a second protocol spoils it");
    headers.insert(header::SEC_WEBSOCKET_PROTOCOL, "podcode-ticket.abc".parse().unwrap());
    headers.append(header::SEC_WEBSOCKET_PROTOCOL, "x".parse().unwrap());
    assert_eq!(offered_ticket(&headers), "abc, x", "repeated headers joined as Node joins them");
}

#[test]
fn subprotocols_parse_as_ws_parses_them() {
    assert_eq!(subprotocols("a"), Some(vec!["a".to_string()]));
    assert_eq!(subprotocols("a, b,c\t, d"), Some(vec!["a".into(), "b".into(), "c".into(), "d".into()]));
    assert_eq!(subprotocols("podcode-ticket.0f"), Some(vec!["podcode-ticket.0f".to_string()]));
    for bad in ["", " a", "a ", "a,", ",a", "a,,b", "a b", "a,a", "a;b", "a, b, a", "\ta"] {
        assert_eq!(subprotocols(bad), None, "{bad:?}");
    }
}

fn upgrade(protocol: Option<&str>) -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert(header::UPGRADE, "websocket".parse().unwrap());
    headers.insert(header::CONNECTION, "Upgrade".parse().unwrap());
    headers.insert(header::SEC_WEBSOCKET_KEY, "dGhlIHNhbXBsZSBub25jZQ==".parse().unwrap());
    headers.insert(header::SEC_WEBSOCKET_VERSION, "13".parse().unwrap());
    if let Some(protocol) = protocol { headers.insert(header::SEC_WEBSOCKET_PROTOCOL, protocol.parse().unwrap()); }
    headers
}

#[test]
fn the_handshake_echoes_the_first_subprotocol_offered() {
    let answer = handshake(&Method::GET, &upgrade(Some("podcode-ticket.abc, other"))).ok().unwrap();
    assert_eq!(answer.status(), StatusCode::SWITCHING_PROTOCOLS);
    let h = answer.headers();
    assert_eq!(h[header::SEC_WEBSOCKET_ACCEPT], "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=", "RFC 6455's example key");
    assert_eq!(h[header::UPGRADE], "websocket");
    assert_eq!(h[header::CONNECTION], "Upgrade");
    assert_eq!(h[header::SEC_WEBSOCKET_PROTOCOL], "podcode-ticket.abc");
    assert!(!h.contains_key(header::SEC_WEBSOCKET_EXTENSIONS), "no compression: the hub writes plain frames");
    let plain = handshake(&Method::GET, &upgrade(None)).ok().unwrap();
    assert!(!plain.headers().contains_key(header::SEC_WEBSOCKET_PROTOCOL), "none offered, none echoed");
}

#[test]
fn a_malformed_handshake_gets_ws_s_refusals() {
    let refused = |method: Method, headers: HeaderMap| handshake(&method, &headers).err().map(|r| r.status());
    assert_eq!(refused(Method::POST, upgrade(None)), Some(StatusCode::METHOD_NOT_ALLOWED));
    let mut h = upgrade(None);
    h.insert(header::UPGRADE, "h2c".parse().unwrap());
    assert_eq!(refused(Method::GET, h), Some(StatusCode::BAD_REQUEST));
    let mut h = upgrade(None);
    h.insert(header::SEC_WEBSOCKET_KEY, "short".parse().unwrap());
    assert_eq!(refused(Method::GET, h), Some(StatusCode::BAD_REQUEST));
    let mut h = upgrade(None);
    h.insert(header::SEC_WEBSOCKET_VERSION, "12".parse().unwrap());
    let version = handshake(&Method::GET, &h).err().unwrap();
    assert_eq!(version.status(), StatusCode::BAD_REQUEST);
    assert_eq!(version.headers()[header::SEC_WEBSOCKET_VERSION], "13, 8");
    let mut h = upgrade(None);
    h.insert(header::SEC_WEBSOCKET_VERSION, "8".parse().unwrap());
    assert!(handshake(&Method::GET, &h).is_ok(), "version 8 too, as ws takes it");
    assert_eq!(refused(Method::GET, upgrade(Some("a,,b"))), Some(StatusCode::BAD_REQUEST));
}

#[test]
fn page_sockets_are_the_paths_app_ts_takes() {
    assert_eq!(page_socket("/ws/terminal/term_1"), Some(PageSocket::Terminal("term_1".into())));
    assert_eq!(page_socket("/ws/terminal/mach_0123abcd--term_1"), Some(PageSocket::Terminal("mach_0123abcd--term_1".into())), "a paired machine's terminal");
    assert_eq!(page_socket(&format!("/ws/terminal/{}", "a".repeat(64))), Some(PageSocket::Terminal("a".repeat(64))));
    assert_eq!(page_socket("/ws/browser/mach_0123abcd--tab_1"), Some(PageSocket::Browser("mach_0123abcd--tab_1".into())));
    for none in [
        "/ws", "/ws/terminal/", "/ws/terminal/a.b", "/ws/terminal/t1/", "/ws/terminal/é", &format!("/ws/terminal/{}", "a".repeat(65)),
        "/ws/browser/tab_1", "/ws/browser/mach_0123ABCD--tab", "/ws/browser/mach_0123abcd--", &format!("/ws/browser/mach_0123abcd--{}", "a".repeat(80)), "/ws/other/x",
    ] {
        assert_eq!(page_socket(none), None, "{none}");
    }
}

/// tests/userAuth.test.ts:168-185, its ticket lines (R14 final, ACH-556): socket tickets are
/// short-lived, single-use, path and Origin bound. The original's own paths and Origins.
#[test]
fn socket_tickets_are_short_lived_single_use_path_and_origin_bound() {
    let tickets = SocketTickets::default();
    let ticket = tickets.issue("/ws", "http://127.0.0.1:5174");
    assert!(!tickets.redeem(&ticket, "/ws/terminal/x", Some("http://127.0.0.1:5174")));
    assert!(!tickets.redeem(&ticket, "/ws", Some("http://127.0.0.1:9999")));
    assert!(!tickets.redeem(&ticket, "/ws", None));
    assert!(tickets.redeem(&ticket, "/ws", Some("http://127.0.0.1:5174")));
    assert!(!tickets.redeem(&ticket, "/ws", Some("http://127.0.0.1:5174")));
    // 12 hours and a millisecond later, as the original moved its clock.
    let at = Instant::now();
    let expires = tickets.issue_at("/ws", "http://localhost:5174", at);
    assert!(!tickets.redeem_at(&expires, "/ws", Some("http://localhost:5174"), at + Duration::from_millis(12 * 60 * 60 * 1000 + 1)));
}
