//! Static service worker, demo files and SPA fallback responses (ACH-262).
use super::files::ApiError;
use axum::{
    body::Body,
    http::{header, HeaderValue, Method, StatusCode, Uri},
    response::Response,
};
use std::{
    fs, io,
    path::{Path, PathBuf},
};
use tokio::{fs::File, io::AsyncReadExt};

const CSP_SPA: &str = "frame-ancestors 'self'";
const CSP_DEMO: &str = "sandbox allow-scripts allow-popups; frame-ancestors 'self'";
pub(crate) const CHUNK_BYTES: usize = 64 * 1024;

/// Both static lanes read the opened handle only as the client polls, at most one bounded frame.
pub(crate) fn file_body(file: File, length: u64) -> Body {
    Body::from_stream(futures_util::stream::try_unfold(
        (file, length),
        |(mut file, remaining)| async move {
            if remaining == 0 {
                return Ok::<_, io::Error>(None);
            }
            let mut chunk = vec![0; remaining.min(CHUNK_BYTES as u64) as usize];
            let count = file.read(&mut chunk).await?;
            if count == 0 {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "Static file ended before its advertised length.",
                ));
            }
            chunk.truncate(count);
            Ok(Some((chunk, (file, remaining - count as u64))))
        },
    ))
}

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
pub(crate) fn path_parts(uri: &Uri) -> Result<Vec<String>, ApiError> {
    let raw = uri.path();
    let decoded = percent_decode(raw)?;
    if decoded.contains('\0') {
        return Err(ApiError {
            status: 403,
            message: "Only files inside docs/demos are served.".into(),
        });
    }
    let parts: Vec<String> = decoded
        .split(['/', '\\'])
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
pub(crate) fn contained(
    root: &Path,
    parts: &[String],
    directory_index: bool,
) -> Result<PathBuf, ApiError> {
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
fn mime(path: &Path) -> Option<&'static str> {
    static TYPES: std::sync::LazyLock<std::collections::HashMap<String, String>> =
        std::sync::LazyLock::new(|| {
            serde_json::from_str(include_str!("../../../tests/fixtures/statics/mime.json"))
                .expect("Express MIME table")
        });
    TYPES
        .get(&path.extension()?.to_str()?.to_ascii_lowercase())
        .map(String::as_str)
}
/// Shared metadata headers; the core opens the file first and streams that same handle.
pub(crate) fn file_headers(
    file: &Path,
    meta: &fs::Metadata,
    csp_header: Option<&str>,
    extra: &[(&'static str, &'static str)],
) -> Result<axum::http::HeaderMap, ApiError> {
    let modified = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .ok_or_else(|| ApiError::new(404, "Unknown modification time."))?;
    // Node rounds fs.Stats.mtime to milliseconds, including a carry across a second.
    let millis = (modified.as_secs() as f64 * 1000.0 + modified.subsec_nanos() as f64 / 1_000_000.0)
        .round() as u64;
    if millis >= 253_402_300_800_000 {
        return Err(ApiError::new(404, "Unknown modification time."));
    }
    let header = |s: &str| {
        HeaderValue::from_str(s).map_err(|_| ApiError::new(500, "Invalid file response header."))
    };
    let mut h = axum::http::HeaderMap::new();
    h.insert(
        header::CONTENT_TYPE,
        header(mime(file).unwrap_or("application/octet-stream"))?,
    );
    h.insert(header::CONTENT_LENGTH, meta.len().into());
    h.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    h.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("public, max-age=0"),
    );
    let rounded = std::time::UNIX_EPOCH + std::time::Duration::from_millis(millis);
    h.insert(
        header::LAST_MODIFIED,
        header(&httpdate::fmt_http_date(rounded))?,
    );
    h.insert(
        header::ETAG,
        header(&format!("W/\"{:x}-{millis:x}\"", meta.len()))?,
    );
    if let Some(value) = csp_header {
        h.insert(header::CONTENT_SECURITY_POLICY, header(value)?);
    }
    for (k, v) in extra {
        h.insert(*k, HeaderValue::from_static(v));
    }
    Ok(h)
}
pub(crate) fn serve_file(
    file: &Path,
    head: bool,
    csp_header: Option<&str>,
    extra: &[(&'static str, &'static str)],
) -> Response {
    let Ok(opened) = fs::File::open(file) else {
        return error(ApiError::new(404, "Not found."));
    };
    let Ok(meta) = opened.metadata() else {
        return error(ApiError::new(404, "Not found."));
    };
    if !meta.is_file() {
        return error(ApiError::new(404, "Not found."));
    }
    let headers = match file_headers(file, &meta, csp_header, extra) {
        Ok(headers) => headers,
        Err(e) => return error(e),
    };
    let body = if head {
        Body::empty()
    } else {
        file_body(File::from_std(opened), meta.len())
    };
    let mut res = Response::new(body);
    *res.headers_mut() = headers;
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
    let mut res = serve_file(&file, method == Method::HEAD, None, &[]);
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
                ("cache-control", "no-store"),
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
    if percent_decode(uri.path()).ok()?.contains('\\') {
        return None;
    }
    let parts = match path_parts(uri) {
        Ok(p) => p,
        Err(_) => return None,
    };
    let file = contained(dist, &parts, false).ok()?;
    let named = dist.join(parts.iter().collect::<PathBuf>());
    if named.extension() != file.extension() {
        return None;
    }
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

/// Roots belong to the spawner, never guessed from cwd, compiler paths or persistent user state.
#[derive(Clone, Debug, serde::Deserialize)]
pub struct AssetRoots {
    pub dist: PathBuf,
    pub public: PathBuf,
    pub demos: PathBuf,
}
impl AssetRoots {
    pub fn from_env() -> Option<Self> {
        Self::parse(&std::env::var("PODCODE_ASSET_ROOTS").ok()?)
    }
    pub fn parse(json: &str) -> Option<Self> {
        let roots: Self = serde_json::from_str(json).ok()?;
        let valid = [&roots.dist, &roots.public, &roots.demos]
            .iter()
            .all(|p| p.is_absolute() && !p.as_os_str().as_encoded_bytes().contains(&0));
        valid.then_some(roots)
    }
    pub fn serve(&self, uri: &Uri, method: &Method) -> Option<Response> {
        let path = uri.path();
        let response = if path.trim_end_matches('/') == "/browser-auth-sw.js" {
            browser_auth_sw(&self.public, &self.dist, method)
        } else if path == "/demos" || path.starts_with("/demos/") {
            if !self.demos.is_dir() {
                return None;
            }
            let stripped: Uri = path
                .strip_prefix("/demos")
                .filter(|p| !p.is_empty())
                .unwrap_or("/")
                .parse()
                .ok()?;
            demo(&self.demos, &stripped, method)
        } else {
            if !self.dist.join("index.html").is_file() {
                return None;
            }
            // Express redirects directories, ignores dotfiles, and serves symlinks using the
            // request name's media type. Do not turn an uncertain existing asset into an SPA page.
            let parts = path_parts(uri).ok()?;
            let named = self.dist.join(parts.iter().collect::<PathBuf>());
            match fs::symlink_metadata(&named) {
                Ok(meta) if parts.is_empty() && meta.is_dir() => spa(&self.dist, method)?,
                Ok(_) => static_asset(&self.dist, uri, method)?,
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => spa(&self.dist, method)?,
                Err(_) => return None,
            }
        };
        response.status().is_success().then_some(response)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::to_bytes;
    use http_body_util::BodyExt;
    use std::fs;
    use tempfile::tempdir;
    #[test]
    fn demos_contain_realpaths_and_status_codes() {
        let d = tempdir().unwrap();
        let root = d.path().join("demos");
        fs::create_dir_all(root.join("A")).unwrap();
        fs::write(root.join("A/index.html"), "demo").unwrap();
        fs::write(d.path().join("outside"), "x").unwrap();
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
        // A symlink out of the root is refused too. Unix only: Windows symlinks need a privilege (ACH-321).
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(d.path().join("outside"), root.join("A/link")).unwrap();
            assert_eq!(
                demo(&root, &"/A/link".parse().unwrap(), &Method::GET).status(),
                StatusCode::FORBIDDEN
            );
        }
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

    #[tokio::test]
    async fn asset_roots_stream_every_file_lazily_in_bounded_frames() {
        let root = tempdir().unwrap();
        let assets = AssetRoots {
            dist: root.path().join("dist"),
            public: root.path().join("public"),
            demos: root.path().join("demos"),
        };
        for folder in [&assets.dist, &assets.public, &assets.demos] {
            fs::create_dir_all(folder).unwrap();
        }
        fs::write(assets.dist.join("index.html"), "shell").unwrap();
        let length = 2 * 1024 * 1024 + 19;
        let expected: Vec<u8> = (0..length).map(|i| (i % 251) as u8).collect();
        for (route, file) in [
            ("/large.bin", assets.dist.join("large.bin")),
            ("/client/route", assets.dist.join("index.html")),
            ("/demos/large.bin", assets.demos.join("large.bin")),
            ("/browser-auth-sw.js", assets.public.join("browser-auth-sw.js")),
        ] {
            fs::write(&file, vec![b'a'; length]).unwrap();
            let uri = route.parse().unwrap();
            let response = assets.serve(&uri, &Method::GET).unwrap();
            assert_eq!(response.headers()[header::CONTENT_LENGTH], length.to_string());
            // A response built by buffering the file would retain the old bytes.
            fs::write(&file, &expected).unwrap();
            let mut body = response.into_body();
            let mut actual = Vec::new();
            while let Some(frame) = body.frame().await {
                let data = frame.unwrap().into_data().unwrap();
                assert!(data.len() <= CHUNK_BYTES, "{route}: unbounded frame");
                actual.extend_from_slice(&data);
            }
            assert_eq!(actual, expected, "{route}: file read before polling");
        }
        let uri = "/large.bin".parse().unwrap();
        let get = assets.serve(&uri, &Method::GET).unwrap();
        let head = assets.serve(&uri, &Method::HEAD).unwrap();
        fs::write(assets.dist.join("large.bin"), "").unwrap();
        assert!(to_bytes(get.into_body(), length).await.is_err());
        assert_eq!(head.headers()[header::CONTENT_LENGTH], length.to_string());
        assert!(to_bytes(head.into_body(), length).await.unwrap().is_empty());
    }
}
