//! ACH-456/ACH-464: Express static responses, streamed from an opened file handle.
use crate::{
    files::ApiError,
    statics::{self, AssetRoots},
};
use axum::{
    body::Body,
    http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode, Uri},
    response::Response,
};
use sha1::{Digest, Sha1};
use std::{
    fs, io,
    path::{Path, PathBuf},
};
use tokio::{
    fs::File,
    io::{AsyncReadExt, AsyncSeekExt},
};

const CHUNK_BYTES: usize = 64 * 1024;
const CSP_SPA: &str = "frame-ancestors 'self'";
const CSP_DEMO: &str = "sandbox allow-scripts allow-popups; frame-ancestors 'self'";
const DEMO_HEADERS: &[(&str, &str)] = &[
    ("access-control-allow-origin", "*"),
    ("x-content-type-options", "nosniff"),
    ("cache-control", "no-store"),
];

fn put(
    res: &mut Response,
    name: HeaderName,
    value: &str,
) -> Result<(), axum::http::header::InvalidHeaderValue> {
    res.headers_mut()
        .insert(name, HeaderValue::from_str(value)?);
    Ok(())
}
fn head(mut res: Response, method: &Method) -> Response {
    if method == Method::HEAD {
        *res.body_mut() = Body::empty();
    }
    res
}
fn internal_error(method: &Method) -> Response {
    let mut res = Response::new(Body::from("Could not serve file."));
    *res.status_mut() = StatusCode::INTERNAL_SERVER_ERROR;
    res.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    res.headers_mut()
        .insert(header::CONTENT_LENGTH, 21usize.into());
    head(res, method)
}
fn text(status: StatusCode, value: &str) -> Response {
    let mut res = Response::new(Body::from(value.to_owned()));
    *res.status_mut() = status;
    res.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    res.headers_mut()
        .insert(header::CONTENT_LENGTH, value.len().into());
    let hash = data_encoding::BASE64_NOPAD.encode(&Sha1::digest(value.as_bytes()));
    if put(
        &mut res,
        header::ETAG,
        &format!("W/\"{:x}-{hash}\"", value.len()),
    )
    .is_err()
    {
        return internal_error(&Method::GET);
    }
    res
}
fn api_error(err: ApiError) -> Response {
    text(
        StatusCode::from_u16(err.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
        &err.message,
    )
}
fn html(status: StatusCode, title: &str, message: &str) -> Response {
    let value = format!("<!DOCTYPE html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<title>{title}</title>\n</head>\n<body>\n<pre>{message}</pre>\n</body>\n</html>\n");
    let length = value.len();
    let mut res = Response::new(Body::from(value));
    *res.status_mut() = status;
    res.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/html; charset=utf-8"),
    );
    res.headers_mut()
        .insert(header::CONTENT_LENGTH, length.into());
    res.headers_mut().insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("default-src 'none'"),
    );
    res.headers_mut().insert(
        "x-content-type-options",
        HeaderValue::from_static("nosniff"),
    );
    res
}
// sendFile in createApp reaches apiError; express.static in createServer reaches finalhandler.
fn send_error(
    mut original: Response,
    uri: &Uri,
    method: &Method,
    status: StatusCode,
    message: &str,
) -> Response {
    let path = uri.path();
    if path == "/demos"
        || path.starts_with("/demos/")
        || path == "/browser-auth-sw.js"
        || path == "/browser-auth-sw.js/"
    {
        let value = serde_json::json!({"error": message}).to_string();
        *original.status_mut() = status;
        let media = text_header(original.headers(), "content-type")
            .unwrap_or("application/json")
            .split(';')
            .next()
            .unwrap_or("application/json");
        let media = format!("{media}; charset=utf-8");
        if put(&mut original, header::CONTENT_TYPE, &media).is_err() {
            return internal_error(method);
        }
        original
            .headers_mut()
            .insert(header::CONTENT_LENGTH, value.len().into());
        *original.body_mut() = Body::from(value);
        return head(original, method);
    }
    let mut error = html(status, "Error", message);
    let headers = error.headers().clone();
    *error.headers_mut() = original.headers().clone();
    error.headers_mut().remove(header::CONTENT_ENCODING);
    error.headers_mut().remove(header::CONTENT_LANGUAGE);
    error.headers_mut().remove(header::CONTENT_RANGE);
    error.headers_mut().extend(headers);
    head(error, method)
}
fn escape(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}
fn text_header<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name)?.to_str().ok()
}
fn weak_equal(a: &str, b: &str) -> bool {
    a.trim().trim_start_matches("W/") == b.trim().trim_start_matches("W/")
}
fn date_at_most(a: &str, b: &str) -> bool {
    match (httpdate::parse_http_date(a), httpdate::parse_http_date(b)) {
        (Ok(a), Ok(b)) => a <= b,
        _ => false,
    }
}
fn not_found(method: &Method, uri: &Uri) -> Response {
    html(
        StatusCode::NOT_FOUND,
        "Error",
        &format!("Cannot {method} {}", escape(uri.path())),
    )
}

// Selection does no content reads. Keeping opening separate also makes a removal race reproducible.
enum Selected {
    Inline(Response),
    File {
        path: PathBuf,
        csp: Option<&'static str>,
        extra: &'static [(&'static str, &'static str)],
    },
}
fn selected_file(
    path: PathBuf,
    csp: Option<&'static str>,
    extra: &'static [(&'static str, &'static str)],
) -> Selected {
    Selected::File { path, csp, extra }
}
fn select(assets: Option<&AssetRoots>, method: &Method, uri: &Uri) -> Selected {
    let path = uri.path();
    if path == "/demos" || path.starts_with("/demos/") {
        if method != Method::GET && method != Method::HEAD {
            let mut res = text(StatusCode::METHOD_NOT_ALLOWED, "Demos are read-only.");
            res.headers_mut()
                .insert(header::ALLOW, HeaderValue::from_static("GET, HEAD"));
            return Selected::Inline(res);
        }
        let root = assets
            .map(|a| a.demos.as_path())
            .unwrap_or(Path::new("/__podcode_no_demos__"));
        let stripped = path.get(6..).filter(|s| !s.is_empty()).unwrap_or("/");
        let stripped = match stripped.parse::<Uri>() {
            Ok(uri) => uri,
            Err(_) => return Selected::Inline(text(StatusCode::BAD_REQUEST, "Not a valid path.")),
        };
        let file =
            statics::path_parts(&stripped).and_then(|parts| statics::contained(root, &parts, true));
        return match file {
            Ok(file) => selected_file(file, Some(CSP_DEMO), DEMO_HEADERS),
            Err(e) => Selected::Inline(api_error(e)),
        };
    }
    let Some(assets) = assets else {
        if path == "/" && (method == Method::GET || method == Method::HEAD) {
            let mut res = text(StatusCode::OK, "PodCode API is running. Run `npm run dev` for the Vite dev server, or `npm start` to build and serve the app here.");
            res.headers_mut().insert(
                header::CONTENT_SECURITY_POLICY,
                HeaderValue::from_static(CSP_SPA),
            );
            return Selected::Inline(res);
        }
        return Selected::Inline(not_found(method, uri));
    };
    if path == "/browser-auth-sw.js" || path == "/browser-auth-sw.js/" {
        if method != Method::GET && method != Method::HEAD {
            return Selected::Inline(text(StatusCode::NOT_FOUND, "Not found."));
        }
        let public = assets.public.join("browser-auth-sw.js");
        let file = if public.is_file() {
            public
        } else {
            assets.dist.join("browser-auth-sw.js")
        };
        return selected_file(file, None, &[("cache-control", "no-cache")]);
    }
    if (method == Method::GET || method == Method::HEAD) && assets.dist.join("index.html").is_file()
    {
        if let Ok(parts) = statics::path_parts(uri) {
            let named = assets.dist.join(parts.iter().collect::<PathBuf>());
            if let Ok(meta) = fs::metadata(&named) {
                if meta.is_file() {
                    return selected_file(named, Some(CSP_SPA), &[]);
                }
                if meta.is_dir() && !path.ends_with('/') {
                    let location = format!(
                        "{path}/{}",
                        uri.query().map(|q| format!("?{q}")).unwrap_or_default()
                    );
                    let mut res = html(
                        StatusCode::MOVED_PERMANENTLY,
                        "Redirecting",
                        &format!("Redirecting to {}", escape(&location)),
                    );
                    res.headers_mut().insert(
                        header::CONTENT_TYPE,
                        HeaderValue::from_static("text/html; charset=UTF-8"),
                    );
                    if put(&mut res, header::LOCATION, &location).is_err() {
                        return Selected::Inline(internal_error(method));
                    }
                    return Selected::Inline(res);
                }
            }
        }
        if method == Method::GET {
            return selected_file(assets.dist.join("index.html"), Some(CSP_SPA), &[]);
        }
    }
    if path == "/"
        && (method == Method::GET || method == Method::HEAD)
        && !assets.dist.join("index.html").is_file()
    {
        return select(None, method, uri);
    }
    Selected::Inline(not_found(method, uri))
}

async fn open_file(
    path: &Path,
    csp: Option<&str>,
    extra: &[(&'static str, &'static str)],
) -> Result<(Response, File, u64), ApiError> {
    // ACH-464: a file may disappear after selection. Return an HTTP error, never unwrap this open.
    let file = File::open(path)
        .await
        .map_err(|_| ApiError::new(404, "Not found."))?;
    let meta = file
        .metadata()
        .await
        .map_err(|_| ApiError::new(404, "Not found."))?;
    if !meta.is_file() {
        return Err(ApiError::new(404, "Not found."));
    }
    let mut res = Response::new(Body::empty());
    *res.headers_mut() = statics::file_headers(path, &meta, csp, extra)?;
    Ok((res, file, meta.len()))
}
async fn attach_body(
    mut res: Response,
    file: Option<File>,
    start: u64,
    length: u64,
    method: &Method,
) -> Response {
    if let Some(mut file) = file {
        if method == Method::HEAD {
            return head(res, method);
        }
        if start != 0 && file.seek(io::SeekFrom::Start(start)).await.is_err() {
            return internal_error(method);
        }
        // One bounded read per requested frame. The handle and remaining range are dropped on disconnect.
        *res.body_mut() = Body::from_stream(futures_util::stream::try_unfold(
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
        ));
    }
    head(res, method)
}

/// Complete static response, including send's conditional and single/coalesced ranges.
pub async fn serve(
    assets: Option<&AssetRoots>,
    uri: &Uri,
    method: &Method,
    request: &HeaderMap,
) -> Response {
    serve_selected(select(assets, method, uri), uri, method, request).await
}
async fn serve_selected(
    selected: Selected,
    uri: &Uri,
    method: &Method,
    request: &HeaderMap,
) -> Response {
    let (mut res, file, length) = match selected {
        Selected::Inline(res) => (res, None, 0),
        Selected::File { path, csp, extra } => match open_file(&path, csp, extra).await {
            Ok((res, file, length)) => (res, Some(file), length),
            Err(e) => return head(api_error(e), method),
        },
    };
    if method != Method::GET && method != Method::HEAD {
        return res;
    }
    if res.status() == StatusCode::OK {
        let tag = text_header(res.headers(), "etag");
        let modified = text_header(res.headers(), "last-modified");
        let failed = if let Some(value) = text_header(request, "if-match").filter(|v| !v.is_empty())
        {
            tag.is_none()
                || (value != "*"
                    && !value
                        .split(',')
                        .any(|t| tag.is_some_and(|tag| weak_equal(t, tag))))
        } else {
            text_header(request, "if-unmodified-since")
                .and_then(|v| httpdate::parse_http_date(v).ok())
                .is_some_and(|limit| {
                    modified
                        .and_then(|m| httpdate::parse_http_date(m).ok())
                        .is_none_or(|time| time > limit)
                })
        };
        if failed && res.headers().contains_key(header::ACCEPT_RANGES) {
            return send_error(
                res,
                uri,
                method,
                StatusCode::PRECONDITION_FAILED,
                "Precondition Failed",
            );
        }
        let match_tag = text_header(request, "if-none-match");
        let since = text_header(request, "if-modified-since");
        let fresh = (match_tag.is_some() || since.is_some())
            && !text_header(request, "cache-control")
                .is_some_and(|v| v.split(',').any(|s| s.trim() == "no-cache"))
            && match_tag.is_none_or(|v| {
                v == "*"
                    || v.split(',')
                        .any(|t| tag.is_some_and(|tag| weak_equal(t, tag)))
            })
            && since.is_none_or(|v| modified.is_some_and(|m| date_at_most(m, v)));
        if fresh {
            *res.status_mut() = StatusCode::NOT_MODIFIED;
            for h in [
                header::CONTENT_TYPE,
                header::CONTENT_LENGTH,
                header::TRANSFER_ENCODING,
            ] {
                res.headers_mut().remove(h);
            }
            *res.body_mut() = Body::empty();
            return res;
        }
        let range_fresh = text_header(request, "if-range").is_none_or(|v| {
            if v.contains('"') {
                tag.is_some_and(|t| v.contains(t))
            } else {
                modified.is_some_and(|m| date_at_most(m, v))
            }
        });
        if res.headers().contains_key(header::ACCEPT_RANGES) && range_fresh {
            if let Some(raw) = text_header(request, "range")
                .and_then(|v| v.trim_start_matches(' ').strip_prefix("bytes="))
            {
                let mut ranges = Vec::new();
                let mut malformed = false;
                for entry in raw.split(',') {
                    let Some((first, last)) = entry.trim().split_once('-') else {
                        malformed = true;
                        break;
                    };
                    let first = first.trim();
                    let last = last.trim();
                    let number = |v: &str| {
                        (!v.is_empty() && v.bytes().all(|b| b.is_ascii_digit()))
                            .then(|| v.parse::<u64>().ok())
                            .flatten()
                    };
                    let end = length.saturating_sub(1);
                    let range = if first.is_empty() {
                        let Some(n) = number(last) else {
                            malformed = true;
                            break;
                        };
                        length.checked_sub(n).map(|start| (start, end))
                    } else {
                        let Some(start) = number(first) else {
                            malformed = true;
                            break;
                        };
                        let end = if last.is_empty() {
                            end
                        } else {
                            let Some(n) = number(last) else {
                                malformed = true;
                                break;
                            };
                            n.min(end)
                        };
                        Some((start, end))
                    };
                    if let Some((start, end)) =
                        range.filter(|(start, end)| start <= end && *start < length)
                    {
                        ranges.push((start, end));
                    }
                }
                ranges.sort_unstable();
                let mut merged: Vec<(u64, u64)> = Vec::new();
                for (start, end) in ranges {
                    if let Some(last) = merged
                        .last_mut()
                        .filter(|last| start <= last.1.saturating_add(1))
                    {
                        last.1 = last.1.max(end);
                    } else {
                        merged.push((start, end));
                    }
                }
                if !malformed && merged.is_empty() {
                    let mut r = send_error(
                        res,
                        uri,
                        method,
                        StatusCode::RANGE_NOT_SATISFIABLE,
                        "Range Not Satisfiable",
                    );
                    if put(&mut r, header::CONTENT_RANGE, &format!("bytes */{length}")).is_err() {
                        return internal_error(method);
                    }
                    return r;
                }
                if !malformed && merged.len() == 1 {
                    let (start, end) = merged[0];
                    *res.status_mut() = StatusCode::PARTIAL_CONTENT;
                    if put(
                        &mut res,
                        header::CONTENT_RANGE,
                        &format!("bytes {start}-{end}/{length}"),
                    )
                    .is_err()
                    {
                        return internal_error(method);
                    }
                    res.headers_mut()
                        .insert(header::CONTENT_LENGTH, (end - start + 1).into());
                    return attach_body(res, file, start, end - start + 1, method).await;
                }
            }
        }
    }
    attach_body(res, file, 0, length, method).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::to_bytes;
    use http_body_util::BodyExt;

    fn fixture() -> (tempfile::TempDir, AssetRoots) {
        let root = tempfile::tempdir().unwrap();
        let assets = AssetRoots {
            dist: root.path().join("dist"),
            public: root.path().join("public"),
            demos: root.path().join("demos"),
        };
        for dir in [&assets.dist, &assets.public, &assets.demos] {
            fs::create_dir_all(dir).unwrap();
        }
        fs::write(assets.dist.join("index.html"), "<main>shell</main>").unwrap();
        (root, assets)
    }

    #[tokio::test]
    async fn statics_stream_bounded_frames_without_reading_contents_before_poll() {
        let (_root, assets) = fixture();
        let file = assets.dist.join("large.bin");
        let length = 2 * 1024 * 1024 + 19;
        fs::write(&file, vec![b'a'; length]).unwrap();
        let response = serve(
            Some(&assets),
            &"/large.bin".parse().unwrap(),
            &Method::GET,
            &HeaderMap::new(),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response.headers()[header::CONTENT_LENGTH],
            length.to_string()
        );
        // Same open inode, same length: only a lazy file reader sees these new bytes.
        let expected: Vec<u8> = (0..length).map(|i| (i % 251) as u8).collect();
        fs::write(file, &expected).unwrap();
        let mut body = response.into_body();
        let mut actual = Vec::new();
        while let Some(frame) = body.frame().await {
            let data = frame.unwrap().into_data().unwrap();
            assert!(
                data.len() <= CHUNK_BYTES,
                "file bodies must not arrive as one allocation"
            );
            actual.extend_from_slice(&data);
        }
        assert_eq!(actual, expected);
    }

    #[tokio::test]
    async fn selected_spa_removed_before_open_returns_http_error() {
        let (_root, assets) = fixture();
        let uri: Uri = "/client/route".parse().unwrap();
        let selected = select(Some(&assets), &Method::GET, &uri);
        assert!(matches!(selected, Selected::File { .. }));
        fs::remove_file(assets.dist.join("index.html")).unwrap();
        let response = serve_selected(selected, &uri, &Method::GET, &HeaderMap::new()).await;
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        assert_eq!(
            to_bytes(response.into_body(), 1024).await.unwrap(),
            "Not found."
        );
    }

    #[tokio::test]
    async fn truncated_file_reports_body_error_and_head_never_reads_contents() {
        let (_root, assets) = fixture();
        let file = assets.dist.join("asset.txt");
        fs::write(&file, "some contents").unwrap();
        let uri: Uri = "/asset.txt".parse().unwrap();
        let get = serve(Some(&assets), &uri, &Method::GET, &HeaderMap::new()).await;
        let head = serve(Some(&assets), &uri, &Method::HEAD, &HeaderMap::new()).await;
        fs::write(&file, "").unwrap();
        assert!(to_bytes(get.into_body(), 1024).await.is_err());
        assert_eq!(head.headers()[header::CONTENT_LENGTH], "13");
        assert!(to_bytes(head.into_body(), 1024).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn invalid_file_header_returns_http_error() {
        let (_root, assets) = fixture();
        let uri: Uri = "/index.html".parse().unwrap();
        let selected = Selected::File {
            path: assets.dist.join("index.html"),
            csp: Some("invalid\nheader"),
            extra: &[],
        };
        let response = serve_selected(selected, &uri, &Method::GET, &HeaderMap::new()).await;
        assert_eq!(response.status(), StatusCode::INTERNAL_SERVER_ERROR);
        assert_eq!(
            to_bytes(response.into_body(), 1024).await.unwrap(),
            "Invalid file response header."
        );
    }
}
