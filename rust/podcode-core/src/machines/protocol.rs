//! The remote API's shared names, as shared/remote.ts and server/remoteServer.ts give them, and the
//! URL helpers machines.ts uses (encodeURIComponent, URLSearchParams, `new URL`).

use url::Url;

/// shared/remote.ts REMOTE_API_VERSION.
pub const REMOTE_API_VERSION: i64 = 1;
/// shared/remote.ts REMOTE_CAPABILITIES, in its order (hello's list is filtered into this order).
pub const REMOTE_CAPABILITIES: [&str; 14] = [
    "agents:create", "agents:delete", "projects:add", "folders",
    "agents:edit", "projects:edit", "walkthroughs:delete", "work:cleanup", "models:refresh",
    "archive",
    "prs", "usage",
    "browser",
    "messages",
];
/// shared/remote.ts REMOTE_SUPER_FIELDS: what a PATCH may change without `agents:edit`.
pub const REMOTE_SUPER_FIELDS: [&str; 3] = ["model", "effort", "serviceTier"];
/// shared/remote.ts REMOTE_PROTOCOL: the WebSocket subprotocol of every remote socket.
pub const REMOTE_PROTOCOL: &str = "podcode.v1";
/// shared/machines.ts REMOTE_NOT_ALLOWED.
pub const REMOTE_NOT_ALLOWED: &str = "remote-not-allowed";
pub const REMOTE_MESSAGES_PATH: &str = "/api/remote/messages";
pub const REMOTE_PENDING_PATH: &str = "/api/remote/messages/pending";
/// server/remoteServer.ts.
pub const PAIR_PATH: &str = "/api/remote/pair";
pub const HELLO_PATH: &str = "/api/remote/hello";
pub const PROVE_PATH: &str = "/api/remote/prove";
pub const FOLDERS_PATH: &str = "/api/remote/folders";

/// shared/remote.ts remoteCollectedPath.
pub fn remote_collected_path(id: &str) -> String {
    format!("/api/remote/messages/{}/collected", encode_uri_component(id))
}

/// A pairing link `podcode://<host>:<port>/pair#<code>` as shared/remote.ts parsePairingLink reads
/// it (WHATWG URL): the host without IPv6 brackets, a port 1 to 65535, a 43-character code.
pub fn parse_pairing_link(link: &str) -> Option<(String, u16, String)> {
    let url = Url::parse(crate::js::trim(link)).ok()?;
    let host = url.host_str().unwrap_or("");
    let port = url.port().unwrap_or(0);
    let code = url.fragment().unwrap_or("");
    let search = url.query().unwrap_or("");
    let code_ok = code.len() == 43 && code.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    if url.scheme() != "podcode" || url.path() != "/pair" || !search.is_empty() || host.is_empty() || port == 0 || !code_ok {
        return None;
    }
    let host = host.strip_prefix('[').unwrap_or(host);
    let host = host.strip_suffix(']').unwrap_or(host);
    Some((host.to_string(), port, code.to_string()))
}

/// JavaScript's encodeURIComponent.
pub fn encode_uri_component(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for b in text.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// `new URL(target, 'http://local.invalid')`: the pathname and the query's pairs as URLSearchParams
/// reads them. None when the target is no URL at all.
pub fn url_parts(target: &str) -> Option<(String, Vec<(String, String)>)> {
    let base = Url::parse("http://local.invalid").expect("a fixed base");
    let url = base.join(target).ok()?;
    let pairs = url.query_pairs().map(|(k, v)| (k.into_owned(), v.into_owned())).collect();
    Some((url.path().to_string(), pairs))
}

/// `new URLSearchParams(pairs).toString()`.
pub fn search_string(pairs: &[(String, String)]) -> String {
    let mut out = url::form_urlencoded::Serializer::new(String::new());
    for (k, v) in pairs {
        out.append_pair(k, v);
    }
    out.finish()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pairing_links_read_as_typescript_reads_them() {
        let code = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ";
        let ok = |link: &str| parse_pairing_link(link);
        assert_eq!(ok(&format!("  podcode://100.64.0.9:4330/pair#{code}  ")), Some(("100.64.0.9".into(), 4330, code.into())));
        assert_eq!(ok(&format!("PODCODE://[fd7a:115c:a1e0::5]:4330/pair#{code}")), Some(("fd7a:115c:a1e0::5".into(), 4330, code.into())));
        assert_eq!(ok(&format!("podcode://h:4330/pair?#{code}")), Some(("h".into(), 4330, code.into())), "an empty search is no search");
        for bad in [
            "nope".to_string(),
            format!("https://h:4330/pair#{code}"),
            format!("podcode://h/pair#{code}"),
            format!("podcode://h:0/pair#{code}"),
            format!("podcode://h:65536/pair#{code}"),
            format!("podcode://h:4330/pair/#{code}"),
            format!("podcode://h:4330/pair?x=1#{code}"),
            format!("podcode://h:4330/pair#{code}x"),
            format!("podcode://h:4330/pair#{}", &code[1..]),
            format!("podcode://:4330/pair#{code}"),
        ] {
            assert_eq!(ok(&bad), None, "{bad}");
        }
    }

    #[test]
    fn uri_components_and_search_strings_as_javascript_writes_them() {
        assert_eq!(encode_uri_component("a b/c~!'()*é"), "a%20b%2Fc~!'()*%C3%A9");
        assert_eq!(remote_collected_path("q 1"), "/api/remote/messages/q%201/collected");
        let pairs = vec![("path".to_string(), "/a b/c+d".to_string()), ("q".to_string(), "~!'()*✓".to_string())];
        assert_eq!(search_string(&pairs), "path=%2Fa+b%2Fc%2Bd&q=%7E%21%27%28%29*%E2%9C%93");
        let (path, query) = url_parts("/api/x/../y?a=1+2&b=%2F&c").unwrap();
        assert_eq!(path, "/api/y");
        assert_eq!(query, vec![("a".into(), "1 2".into()), ("b".into(), "/".into()), ("c".into(), String::new())]);
    }
}
