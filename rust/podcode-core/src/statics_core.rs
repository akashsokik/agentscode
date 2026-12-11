//! ACH-456: Express's static responses without a TypeScript fallback.
use crate::statics::{self, AssetRoots};
use axum::{
    body::{to_bytes, Body},
    http::{header, HeaderMap, HeaderValue, Method, StatusCode, Uri},
    response::Response,
};
use sha1::{Digest, Sha1};
use std::{fs, path::Path};

fn html(status: StatusCode, title: &str, message: &str) -> Response {
    let text = format!("<!DOCTYPE html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<title>{title}</title>\n</head>\n<body>\n<pre>{message}</pre>\n</body>\n</html>\n");
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
        .header(header::CONTENT_LENGTH, text.len())
        .header(header::CONTENT_SECURITY_POLICY, "default-src 'none'")
        .header("x-content-type-options", "nosniff")
        .body(Body::from(text))
        .unwrap()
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
        let text = serde_json::json!({"error": message}).to_string();
        *original.status_mut() = status;
        let media = text_header(original.headers(), "content-type")
            .unwrap_or("application/json")
            .split(';')
            .next()
            .unwrap();
        let media = format!("{media}; charset=utf-8");
        original
            .headers_mut()
            .insert(header::CONTENT_TYPE, media.parse().unwrap());
        original
            .headers_mut()
            .insert(header::CONTENT_LENGTH, text.len().into());
        *original.body_mut() = if method == Method::HEAD {
            Body::empty()
        } else {
            Body::from(text)
        };
        return original;
    }
    let mut error = html(status, "Error", message);
    let headers = error.headers().clone();
    *error.headers_mut() = original.headers().clone();
    error.headers_mut().remove(header::CONTENT_ENCODING);
    error.headers_mut().remove(header::CONTENT_LANGUAGE);
    error.headers_mut().remove(header::CONTENT_RANGE);
    error.headers_mut().extend(headers);
    if method == Method::HEAD {
        *error.body_mut() = Body::empty();
    }
    error
}
fn escape(text: &str) -> String {
    text.replace('&', "&amp;")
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

fn initial(assets: Option<&AssetRoots>, method: &Method, uri: &Uri) -> Response {
    let path = uri.path();
    let demo = path == "/demos" || path.starts_with("/demos/");
    if demo {
        let root = assets
            .map(|a| a.demos.as_path())
            .unwrap_or(Path::new("/__podcode_no_demos__"));
        let stripped = path.get(6..).filter(|s| !s.is_empty()).unwrap_or("/");
        return statics::demo(
            root,
            &stripped.parse().unwrap(),
            if method == Method::HEAD {
                &Method::GET
            } else {
                method
            },
        );
    }
    let Some(assets) = assets else {
        if path == "/" && (method == Method::GET || method == Method::HEAD) {
            return Response::builder().header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
                .header(header::CONTENT_SECURITY_POLICY, "frame-ancestors 'self'")
                .body(Body::from("PodCode API is running. Run `npm run dev` for the Vite dev server, or `npm start` to build and serve the app here.")).unwrap();
        }
        return not_found(method, uri);
    };
    if path == "/browser-auth-sw.js" || path == "/browser-auth-sw.js/" {
        return statics::browser_auth_sw(
            &assets.public,
            &assets.dist,
            if method == Method::HEAD {
                &Method::GET
            } else {
                method
            },
        );
    }
    if (method == Method::GET || method == Method::HEAD) && assets.dist.join("index.html").is_file()
    {
        if let Ok(parts) = statics::path_parts(uri) {
            let named = assets
                .dist
                .join(parts.iter().collect::<std::path::PathBuf>());
            if let Ok(meta) = fs::metadata(&named) {
                if meta.is_file() {
                    // express.static follows symlinks, but uses the URL filename's media type.
                    return statics::serve_file(&named, false, Some("frame-ancestors 'self'"), &[]);
                }
                if meta.is_dir() && !path.ends_with('/') {
                    let location = format!(
                        "{path}/{}",
                        uri.query().map(|q| format!("?{q}")).unwrap_or_default()
                    );
                    let mut r = html(
                        StatusCode::MOVED_PERMANENTLY,
                        "Redirecting",
                        &format!("Redirecting to {}", escape(&location)),
                    );
                    r.headers_mut().insert(
                        header::CONTENT_TYPE,
                        HeaderValue::from_static("text/html; charset=UTF-8"),
                    );
                    r.headers_mut()
                        .insert(header::LOCATION, HeaderValue::from_str(&location).unwrap());
                    return r;
                }
            }
        }
        if method == Method::GET {
            return statics::spa(&assets.dist, method).unwrap();
        }
    }
    if path == "/"
        && (method == Method::GET || method == Method::HEAD)
        && !assets.dist.join("index.html").is_file()
    {
        return initial(None, method, uri);
    }
    not_found(method, uri)
}

/// Complete static response including send's conditional and single/coalesced range semantics.
pub async fn serve(
    assets: Option<&AssetRoots>,
    uri: &Uri,
    method: &Method,
    request: &HeaderMap,
) -> Response {
    let mut res = initial(assets, method, uri);
    let bytes = to_bytes(std::mem::replace(res.body_mut(), Body::empty()), usize::MAX)
        .await
        .unwrap_or_default();
    if !res.headers().contains_key(header::CONTENT_LENGTH) {
        res.headers_mut()
            .insert(header::CONTENT_LENGTH, bytes.len().into());
    }
    // res.send(text) adds a weak content ETag. sendFile already has its stat ETag; finalhandler does not.
    if !res.headers().contains_key(header::ETAG)
        && text_header(res.headers(), "content-type") == Some("text/plain; charset=utf-8")
    {
        let hash = data_encoding::BASE64_NOPAD.encode(&Sha1::digest(&bytes));
        res.headers_mut().insert(
            header::ETAG,
            format!("W/\"{:x}-{hash}\"", bytes.len()).parse().unwrap(),
        );
    }
    if method != Method::GET && method != Method::HEAD {
        *res.body_mut() = Body::from(bytes);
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
                            .then(|| v.parse::<usize>().ok())
                            .flatten()
                    };
                    let end = bytes.len().saturating_sub(1);
                    let range = if first.is_empty() {
                        let Some(n) = number(last) else {
                            malformed = true;
                            break;
                        };
                        bytes.len().checked_sub(n).map(|start| (start, end))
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
                        range.filter(|(start, end)| start <= end && *start < bytes.len())
                    {
                        ranges.push((start, end));
                    }
                }
                ranges.sort_unstable();
                let mut merged: Vec<(usize, usize)> = Vec::new();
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
                    r.headers_mut().insert(
                        header::CONTENT_RANGE,
                        format!("bytes */{}", bytes.len()).parse().unwrap(),
                    );
                    return r;
                }
                if !malformed && merged.len() == 1 {
                    let (start, end) = merged[0];
                    *res.status_mut() = StatusCode::PARTIAL_CONTENT;
                    res.headers_mut().insert(
                        header::CONTENT_RANGE,
                        format!("bytes {start}-{end}/{}", bytes.len())
                            .parse()
                            .unwrap(),
                    );
                    res.headers_mut()
                        .insert(header::CONTENT_LENGTH, (end - start + 1).into());
                    if method != Method::HEAD {
                        *res.body_mut() = Body::from(bytes.slice(start..=end));
                    }
                    return res;
                }
            }
        }
    }
    if method != Method::HEAD {
        *res.body_mut() = Body::from(bytes);
    }
    res
}
