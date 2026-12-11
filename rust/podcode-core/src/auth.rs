//! Host/origin and user-key guard decisions matching server/app.ts and server/userAuth.ts.
use http::Method;
use serde_json::json;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct GuardError {
    pub status: u16,
    pub message: &'static str,
}
pub fn local_host(host: Option<&str>) -> bool {
    let Some(mut h) = host else { return false };
    if let Some((name, port)) = h.rsplit_once(':') {
        if !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()) {
            h = name;
        }
    }
    h = h.strip_prefix('[').unwrap_or(h);
    h = h.strip_suffix(']').unwrap_or(h);
    matches!(h, "localhost" | "127.0.0.1" | "::1")
}

pub fn local_origin(origin: Option<&str>, ports: &[u16]) -> bool {
    let Some(o) = origin else { return true };
    let Some(rest) = o.strip_prefix("http://") else {
        return false;
    };
    let authority = rest.split('/').next().unwrap_or("");
    if !local_host(Some(authority)) {
        return false;
    }
    let port = authority
        .rsplit_once(':')
        .and_then(|(_, p)| p.parse::<u16>().ok())
        .unwrap_or(80);
    ports.contains(&port)
}
pub fn open_route(method: &Method, path: &str) -> bool {
    let m = if method == Method::HEAD {
        "GET"
    } else {
        method.as_str()
    };
    let p = path.to_ascii_lowercase();
    let p = p.trim_end_matches('/');
    let p = if p.is_empty() { "/" } else { p };
    [
        ("POST", "/api/comms"),
        ("POST", "/api/push-guard/redeem"),
        ("POST", "/api/push-guard/check"),
        ("GET", "/api/health"),
        ("GET", "/login"),
    ]
    .iter()
    .any(|(om, op)| *om == m && *op == p)
}
pub fn user_key_ok(expected: &str, given: Option<&str>) -> bool {
    let Some(v) = given else { return false };
    let a = expected.as_bytes();
    let b = v.as_bytes();
    if a.is_empty() || a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |d, (x, y)| d | (x ^ y)) == 0
}
pub fn guard(
    method: &Method,
    host: Option<&str>,
    origin: Option<&str>,
    ports: &[u16],
    path: &str,
    key: &str,
    given: Option<&str>,
) -> Result<(), GuardError> {
    if !local_host(host) {
        return Err(GuardError {
            status: 403,
            message: "PodCode only answers on localhost.",
        });
    }
    if method != Method::GET && method != Method::HEAD {
        let same = host.map(|h| format!("http://{h}"));
        if origin != same.as_deref() && !local_origin(origin, ports) {
            return Err(GuardError {
                status: 403,
                message: "Cross-origin request refused.",
            });
        }
    }
    let path = path.to_ascii_lowercase();
    if (path == "/api" || path.starts_with("/api/"))
        && !open_route(method, &path)
        && !user_key_ok(key, given)
    {
        return Err(GuardError {
            status: 401,
            message:
                "This window is not signed in to PodCode's server. Quit PodCode and open it again.",
        });
    }
    Ok(())
}
pub fn error_body(message: &str) -> serde_json::Value {
    json!({"error":message})
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn localhost() {
        assert!(local_host(Some("localhost:4320")));
        assert!(local_host(Some("[::1]:9")));
        assert!(!local_host(Some("example.com")));
    }
    #[test]
    fn origin() {
        assert!(local_origin(None, &[4320]));
        assert!(local_origin(Some("http://localhost:4320"), &[4320]));
        assert!(!local_origin(Some("https://localhost:4320"), &[4320]));
        assert!(!local_origin(Some("http://localhost:99"), &[4320]));
    }
    // ACH-527: every vector from tests/origin.test.ts, including desktop's single-port rule.
    #[test]
    fn original_origin_vectors_and_desktop_port_scope() {
        let ports = &[4320, 5174];
        assert!(local_origin(None, ports));
        for origin in [
            "http://127.0.0.1:4320",
            "http://localhost:4320",
            "http://[::1]:4320",
            "http://localhost:5174",
        ] {
            assert!(local_origin(Some(origin), ports), "{origin}");
        }
        for origin in [
            "http://localhost:3000",
            "http://127.0.0.1:8080",
            "http://localhost",
            "https://localhost:4320",
            "https://evil.example",
            "http://evil.example:4320",
            "null",
            "file://",
        ] {
            assert!(!local_origin(Some(origin), ports), "{origin}");
        }
        assert!(local_origin(Some("http://127.0.0.1:4320"), &[4320]));
        assert!(!local_origin(Some("http://localhost:5174"), &[4320]));
    }

    #[test]
    fn user_auth() {
        let get = Method::GET;
        let post = Method::POST;
        assert!(guard(
            &get,
            Some("localhost:4320"),
            None,
            &[4320],
            "/api/health",
            "secret",
            None
        )
        .is_ok());
        assert_eq!(
            guard(
                &post,
                Some("localhost:4320"),
                None,
                &[4320],
                "/api/x",
                "secret",
                None
            )
            .unwrap_err()
            .status,
            401
        );
        assert!(guard(
            &post,
            Some("localhost:4320"),
            None,
            &[4320],
            "/api/x",
            "secret",
            Some("secret")
        )
        .is_ok());
        assert_eq!(
            guard(
                &post,
                Some("remote"),
                None,
                &[4320],
                "/api/x",
                "secret",
                Some("secret")
            )
            .unwrap_err()
            .status,
            403
        );
    }
}
