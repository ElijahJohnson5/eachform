//! What a browser sees if it navigates to an Eachform route itself (a form sent before the
//! page's script ran, a route URL opened in a tab): a short page in words, never raw JSON.

use bytes::Bytes;
use http::{HeaderMap, HeaderValue, Response, StatusCode, header};

use crate::browser::header_text;

/// Whether the request is a top-level browser navigation rather than the SDK's own fetch.
pub(crate) fn is_navigation(headers: &HeaderMap) -> bool {
    if let Some(mode) = header_text(headers, "sec-fetch-mode") {
        return mode == "navigate";
    }
    // Browsers without Fetch Metadata: the SDK always sends its header and asks for JSON.
    header_text(headers, "x-eachform-request").is_none()
        && header_text(headers, "accept").is_some_and(|accept| accept.contains("text/html"))
}

/// Path and query of `url` when it is an absolute URL whose origin is `origin`.
fn same_origin_path<'a>(url: &'a str, origin: &str) -> Option<&'a str> {
    let rest = url.strip_prefix(origin)?;
    if rest.is_empty() {
        return Some("/");
    }
    let path = rest.strip_prefix('/').map(|_| rest)?;
    Some(path.split('#').next().unwrap_or(path))
}

/// The same-origin page the browser came from, if it says so.
fn came_from(request: &http::Request<Bytes>) -> Option<String> {
    let referer = header_text(request.headers(), "referer")?;
    let host = header_text(request.headers(), "host")
        .or_else(|| request.uri().authority().map(ToString::to_string))?;
    let scheme = request.uri().scheme_str().unwrap_or("https");
    same_origin_path(&referer, &format!("{scheme}://{host}")).map(str::to_owned)
}

fn escape_html(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '&' | '<' | '>' | '"' | '\'' => out.push_str(&format!("&#{};", u32::from(c))),
            _ => out.push(c),
        }
    }
    out
}

/// A 400 page that says nothing was saved and leads back to the page the browser came from.
pub(crate) fn navigation_page(request: &http::Request<Bytes>) -> Response<Bytes> {
    let link = came_from(request).map_or_else(
        || "<a href=\"/\">Go to the start page</a>".to_owned(),
        |back| format!("<a href=\"{}\">Go back to the page</a>", escape_html(&back)),
    );
    let body = format!(
        "<!DOCTYPE html>\n<html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n<title>Nothing was saved</title>\n<style>body{{font:16px/1.5 system-ui,sans-serif;max-width:36rem;margin:4rem auto;padding:0 1rem;color:#0f172a}}a{{color:#1d4ed8}}@media (prefers-color-scheme:dark){{body{{background:#0f172a;color:#e2e8f0}}a{{color:#93c5fd}}}}</style>\n</head><body><main><h1>Nothing was saved</h1>\n<p>The page wasn\u{2019}t ready when this was sent, so nothing was saved. Go back, wait for the page to load and try again.</p>\n<p>{link}</p></main></body></html>"
    );
    let mut response = Response::new(Bytes::from(body));
    *response.status_mut() = StatusCode::BAD_REQUEST;
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/html; charset=utf-8"),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("default-src 'none'; style-src 'unsafe-inline'"),
    );
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn navigations_and_escaping() {
        let mut headers = HeaderMap::new();
        headers.insert("accept", HeaderValue::from_static("text/html"));
        assert!(is_navigation(&headers));
        headers.insert("x-eachform-request", HeaderValue::from_static("1"));
        assert!(!is_navigation(&headers));
        assert_eq!(escape_html("<a\">"), "&#60;a&#34;&#62;");
        assert_eq!(
            same_origin_path("https://a.test/x?y#z", "https://a.test"),
            Some("/x?y")
        );
        assert_eq!(
            same_origin_path("https://a.testx/x", "https://a.test"),
            None
        );
    }
}
