//! Static service worker, demo files and SPA fallback response helpers (unmounted until R1).
use super::files::ApiError;
use axum::{
    body::Body,
    http::{header, HeaderValue, Method, StatusCode, Uri},
    response::Response,
};
use std::{
    fs,
    path::{Path, PathBuf},
};

const CSP_SPA: &str = "frame-ancestors 'self'";
const CSP_DEMO: &str = "sandbox allow-scripts allow-popups; frame-ancestors 'self'";

fn response(status: StatusCode, content_type: &str, body: impl Into<Body>) -> Response {
    let mut res = Response::new(body.into());
    *res.status_mut() = status;
    res.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_str(content_type).unwrap(),
    );
    res
}
fn csp(mut res: Response, value: &str) -> Response {
    res.headers_mut().insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_bytes(value.as_bytes()).expect("CSP constant is valid"),
    );
    res
}
fn path_parts(uri: &Uri) -> Result<Vec<String>, ApiError> {
    let raw = uri.path();
    let decoded = percent_decode(raw)?;
    if decoded.contains('\0') {
        return Err(ApiError {
            status: 400,
            message: "Not a valid path.".into(),
        });
    }
    let parts: Vec<String> = decoded
        .split('/')
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .collect();
    if parts.iter().any(|p| p == ".." || p.starts_with('.')) {
        return Err(ApiError {
            status: 403,
            message: "Only files inside docs/demos are served.".into(),
        });
    }
    Ok(parts)
}
fn percent_decode(raw: &str) -> Result<String, ApiError> {
    let b = raw.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            if i + 2 >= b.len() {
                return Err(ApiError {
                    status: 400,
                    message: "Not a valid path.".into(),
                });
            }
            let h = hex(b[i + 1]).ok_or_else(|| ApiError {
                status: 400,
                message: "Not a valid path.".into(),
            })?;
            let l = hex(b[i + 2]).ok_or_else(|| ApiError {
                status: 400,
                message: "Not a valid path.".into(),
            })?;
            out.push((h << 4) | l);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| ApiError {
        status: 400,
        message: "Not a valid path.".into(),
    })
}
fn hex(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}
fn contained(root: &Path, parts: &[String], directory_index: bool) -> Result<PathBuf, ApiError> {
    let base = fs::canonicalize(root).map_err(|_| ApiError {
        status: 404,
        message: "No demos here.".into(),
    })?;
    let target = base.join(parts.iter().collect::<PathBuf>());
    let mut file = fs::canonicalize(&target).map_err(|_| ApiError {
        status: 404,
        message: "No such demo file.".into(),
    })?;
    if fs::metadata(&file).map(|m| m.is_dir()).unwrap_or(false) && directory_index {
        file = fs::canonicalize(file.join("index.html")).map_err(|_| ApiError {
            status: 404,
            message: "No such demo file.".into(),
        })?;
    }
    if !file.starts_with(&base) {
        return Err(ApiError {
            status: 403,
            message: "Only files inside docs/demos are served.".into(),
        });
    }
    if !fs::metadata(&file).map(|m| m.is_file()).unwrap_or(false) {
        return Err(ApiError {
            status: 404,
            message: "No such demo file.".into(),
        });
    }
    Ok(file)
}
fn mime(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|x| x.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "txt" | "md" => "text/plain; charset=utf-8",
        "woff2" => "font/woff2",
        _ => "application/octet-stream",
    }
}
fn serve_file(
    file: &Path,
    head: bool,
    csp_header: Option<&str>,
    extra: &[(&'static str, &'static str)],
) -> Response {
    let body = if head {
        Vec::new()
    } else {
        fs::read(file).unwrap_or_default()
    };
    let mut res = response(StatusCode::OK, mime(file), body);
    if let Some(value) = csp_header {
        res.headers_mut().insert(
            header::CONTENT_SECURITY_POLICY,
            HeaderValue::from_bytes(value.as_bytes()).expect("header constant is valid"),
        );
    }
    for (k, v) in extra {
        res.headers_mut().insert(*k, HeaderValue::from_static(v));
    }
    res
}
fn error(err: ApiError) -> Response {
    let status = StatusCode::from_u16(err.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    response(status, "text/plain; charset=utf-8", err.message)
}

/// `/browser-auth-sw.js` is an explicit file response (no SPA fallback), with no-cache.
pub fn browser_auth_sw(public_dir: &Path, dist_dir: &Path, method: &Method) -> Response {
    if method != Method::GET && method != Method::HEAD {
        return error(ApiError {
            status: 404,
            message: "Not found.".into(),
        });
    }
    let public = public_dir.join("browser-auth-sw.js");
    let file = if public.is_file() {
        public
    } else {
        dist_dir.join("browser-auth-sw.js")
    };
    let mut res = match fs::read(&file) {
        Ok(bytes) => response(
            StatusCode::OK,
            "text/javascript; charset=utf-8",
            if method == Method::HEAD {
                Vec::new()
            } else {
                bytes
            },
        ),
        Err(_) => error(ApiError {
            status: 404,
            message: "Not found.".into(),
        }),
    };
    res.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    res
}

/// `/demos/*`: read-only, no listing/dot paths, canonical path must remain below canonical root.
pub fn demo(root: &Path, uri: &Uri, method: &Method) -> Response {
    if method != Method::GET && method != Method::HEAD {
        let mut r = error(ApiError {
            status: 405,
            message: "Demos are read-only.".into(),
        });
        r.headers_mut()
            .insert(header::ALLOW, HeaderValue::from_static("GET, HEAD"));
        return r;
    }
    let parts = match path_parts(uri) {
        Ok(p) => p,
        Err(e) => return error(e),
    };
    let file = match contained(root, &parts, true) {
        Ok(p) => p,
        Err(e) => return error(e),
    };
    csp(
        serve_file(
            &file,
            method == Method::HEAD,
            Some(CSP_DEMO),
            &[
                ("access-control-allow-origin", "*"),
                ("x-content-type-options", "nosniff"),
            ],
        ),
        CSP_DEMO,
    )
}

/// Static dist asset; caller's router decides whether a missing path proceeds to SPA fallback.
pub fn static_asset(dist: &Path, uri: &Uri, method: &Method) -> Option<Response> {
    if method != Method::GET && method != Method::HEAD {
        return None;
    }
    let parts = match path_parts(uri) {
        Ok(p) => p,
        Err(_) => return None,
    };
    let file = contained(dist, &parts, false).ok()?;
    Some(csp(
        serve_file(&file, method == Method::HEAD, Some(CSP_SPA), &[]),
        CSP_SPA,
    ))
}

/// SPA catch-all: GET only, index.html plus frame-ancestors CSP.
pub fn spa(dist: &Path, method: &Method) -> Option<Response> {
    if method != Method::GET {
        return None;
    }
    let index = dist.join("index.html");
    if !index.is_file() {
        return None;
    }
    Some(csp(serve_file(&index, false, Some(CSP_SPA), &[]), CSP_SPA))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, os::unix::fs::symlink};
    use tempfile::tempdir;
    #[test]
    fn demos_contain_realpaths_and_status_codes() {
        let d = tempdir().unwrap();
        let root = d.path().join("demos");
        fs::create_dir_all(root.join("A")).unwrap();
        fs::write(root.join("A/index.html"), "demo").unwrap();
        fs::write(d.path().join("outside"), "x").unwrap();
        symlink(d.path().join("outside"), root.join("A/link")).unwrap();
        assert_eq!(
            demo(&root, &"/A/".parse().unwrap(), &Method::GET).status(),
            StatusCode::OK
        );
        assert_eq!(
            demo(&root, &"/missing".parse().unwrap(), &Method::GET).status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            demo(&root, &"/../outside".parse().unwrap(), &Method::GET).status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            demo(&root, &"/A/link".parse().unwrap(), &Method::GET).status(),
            StatusCode::FORBIDDEN
        );
    }
    #[test]
    fn csp_is_only_on_static_and_spa() {
        let d = tempdir().unwrap();
        fs::write(d.path().join("index.html"), "spa").unwrap();
        fs::write(d.path().join("a.js"), "x").unwrap();
        assert_eq!(
            spa(d.path(), &Method::GET).unwrap().headers()[header::CONTENT_SECURITY_POLICY],
            CSP_SPA
        );
        assert_eq!(
            static_asset(d.path(), &"/a.js".parse().unwrap(), &Method::GET)
                .unwrap()
                .headers()[header::CONTENT_SECURITY_POLICY],
            CSP_SPA
        );
        assert!(static_asset(d.path(), &"/missing".parse().unwrap(), &Method::GET).is_none());
        assert!(spa(d.path(), &Method::POST).is_none());
    }
    #[test]
    fn browser_service_worker_is_no_cache_and_static_only() {
        let p = tempdir().unwrap();
        let d = tempdir().unwrap();
        fs::write(p.path().join("browser-auth-sw.js"), "sw").unwrap();
        let r = browser_auth_sw(p.path(), d.path(), &Method::GET);
        assert_eq!(r.status(), StatusCode::OK);
        assert_eq!(r.headers()[header::CACHE_CONTROL], "no-cache");
        assert!(browser_auth_sw(p.path(), d.path(), &Method::POST)
            .status()
            .is_client_error());
    }
}
