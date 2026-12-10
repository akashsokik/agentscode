//! What podcode-core's LAN listener sends on to TypeScript for a paired device (ACH-373, R12d): the
//! trust chain's Rust half. A request or socket the edge (remote_edge.rs) let through goes to the
//! TypeScript server's internal remote app, at INTERNAL_PREFIX on 127.0.0.1, rewritten so that:
//!
//! - every header that names a caller is the front door's own: any `x-podcode-user` and
//!   `x-podcode-device` the device sent are dropped, and the real user key and the device's id (the
//!   one its token proved) are set;
//! - the device's own token goes no further: `Authorization` and `Cookie` are dropped, and a token
//!   offered as a subprotocol (`podcode.token.<token>`) is removed from `Sec-WebSocket-Protocol`;
//! - Host is the TypeScript server's (its localhost check), and the Origin, which the edge checked,
//!   is dropped.
//!
//! TypeScript serves at that prefix only with both the key and a device that is in remote.json (it
//! fails closed: server/remoteServer.ts createInternalRemote).

use hyper::header::{HeaderMap, HeaderValue, AUTHORIZATION, COOKIE, HOST, ORIGIN, SEC_WEBSOCKET_PROTOCOL};

use crate::remote_edge::REMOTE_TOKEN_PROTOCOL_PREFIX;

/// TypeScript's prefix for the internal remote app (remoteServer.ts INTERNAL_REMOTE_PREFIX).
pub const INTERNAL_PREFIX: &str = "/__remote";
/// The device a forwarded request is from (remoteServer.ts DEVICE_HEADER).
pub const DEVICE_HEADER: &str = "x-podcode-device";
/// The user's key (userAuth.ts USER_HEADER).
pub const USER_HEADER: &str = "x-podcode-user";

/// The target TypeScript gets: the internal prefix before the device's path and query.
pub fn internal_target(target: &str) -> String {
    format!("{INTERNAL_PREFIX}{target}")
}

/// Rewrites a forwarded request's headers in place (see the module notes). Err: a header value that
/// cannot be set (the key or device id with characters a header cannot carry), and then nothing may
/// be forwarded.
pub fn rewrite_headers(headers: &mut HeaderMap, user_key: &str, device_id: &str, upstream: u16) -> Result<(), String> {
    for name in [USER_HEADER, DEVICE_HEADER] {
        headers.remove(name);
    }
    headers.remove(AUTHORIZATION);
    headers.remove(COOKIE);
    headers.remove(ORIGIN);
    let offered: Vec<String> = headers.get_all(SEC_WEBSOCKET_PROTOCOL).iter().filter_map(|v| v.to_str().ok()).flat_map(|v| v.split(',')).map(str::trim).filter(|p| !p.is_empty() && !p.starts_with(REMOTE_TOKEN_PROTOCOL_PREFIX)).map(str::to_string).collect();
    headers.remove(SEC_WEBSOCKET_PROTOCOL);
    if !offered.is_empty() {
        headers.insert(SEC_WEBSOCKET_PROTOCOL, HeaderValue::from_str(&offered.join(", ")).map_err(|e| e.to_string())?);
    }
    headers.insert(HOST, HeaderValue::from_str(&format!("127.0.0.1:{upstream}")).map_err(|e| e.to_string())?);
    headers.insert(USER_HEADER, HeaderValue::from_str(user_key).map_err(|e| e.to_string())?);
    headers.insert(DEVICE_HEADER, HeaderValue::from_str(device_id).map_err(|e| e.to_string())?);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn headers(pairs: &[(&str, &str)]) -> HeaderMap {
        let mut h = HeaderMap::new();
        for (k, v) in pairs {
            h.append(hyper::header::HeaderName::from_bytes(k.as_bytes()).unwrap(), HeaderValue::from_str(v).unwrap());
        }
        h
    }

    #[test]
    fn a_device_cannot_name_itself_or_the_user_and_its_token_goes_no_further() {
        let mut h = headers(&[
            ("x-podcode-device", "dev_ffffffffffffffff"),
            ("X-PodCode-User", "a key the device made up"),
            ("authorization", "Bearer dev_0011223344556677.secret"),
            ("cookie", "podcode_user=stolen"),
            ("origin", "http://100.64.0.7:4330"),
            ("host", "100.64.0.7:4330"),
            ("content-type", "application/json"),
        ]);
        rewrite_headers(&mut h, "the-real-key", "dev_0011223344556677", 5000).unwrap();
        // The caller's own copies are gone; only the front door's are there, once each.
        assert_eq!(h.get_all(DEVICE_HEADER).iter().collect::<Vec<_>>(), vec!["dev_0011223344556677"]);
        assert_eq!(h.get_all(USER_HEADER).iter().collect::<Vec<_>>(), vec!["the-real-key"]);
        // The device's token never reaches TypeScript, in any header.
        assert!(h.get(AUTHORIZATION).is_none());
        assert!(h.get(COOKIE).is_none());
        assert!(!h.iter().any(|(_, v)| v.to_str().unwrap_or("").contains("secret")), "no header carries the token's secret");
        assert!(h.get(ORIGIN).is_none());
        assert_eq!(h.get(HOST).unwrap(), "127.0.0.1:5000");
        assert_eq!(h.get("content-type").unwrap(), "application/json", "the rest as it came");
    }

    #[test]
    fn a_socket_keeps_its_protocol_but_never_the_token_offered_as_one() {
        let mut h = headers(&[("sec-websocket-protocol", "podcode.v1, podcode.token.dev_0011223344556677.secret")]);
        rewrite_headers(&mut h, "k", "dev_0011223344556677", 5000).unwrap();
        assert_eq!(h.get(SEC_WEBSOCKET_PROTOCOL).unwrap(), "podcode.v1");
        let mut only_token = headers(&[("sec-websocket-protocol", "podcode.token.x.y")]);
        rewrite_headers(&mut only_token, "k", "dev_0011223344556677", 5000).unwrap();
        assert!(only_token.get(SEC_WEBSOCKET_PROTOCOL).is_none());
    }

    #[test]
    fn the_target_goes_under_the_internal_prefix() {
        assert_eq!(internal_target("/api/state?x=1"), "/__remote/api/state?x=1");
        assert_eq!(internal_target("/ws"), "/__remote/ws");
    }

    #[test]
    fn a_key_a_header_cannot_carry_forwards_nothing_and_leaves_no_caller_header_of_the_devices() {
        // Stripped first, before anything that can fail: even a request that is then not forwarded
        // holds no caller header the device sent, nor its token.
        let mut h = headers(&[("x-podcode-device", "dev_ffffffffffffffff"), ("x-podcode-user", "made up"), ("authorization", "Bearer t.secret")]);
        assert!(rewrite_headers(&mut h, "bad\nkey", "dev_0011223344556677", 5000).is_err());
        assert!(h.get(DEVICE_HEADER).is_none(), "the device's own x-podcode-device is gone");
        assert!(h.get(USER_HEADER).is_none(), "the device's own x-podcode-user is gone");
        assert!(h.get(AUTHORIZATION).is_none());
    }
}
