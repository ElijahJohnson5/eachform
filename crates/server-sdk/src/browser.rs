//! What every same-origin browser route shares (the TS SDK's `browser-route.ts`): the route error,
//! JSON responses, and the preamble that runs before anything is parsed: method, CSRF header,
//! same origin, content type and size, then the host's own session (`resolve_context`) before
//! any lookup.

use bytes::Bytes;
use http::{HeaderMap, HeaderValue, Response, StatusCode, header};
use serde_json::{Map, Value};

use crate::context::{ResolveContext, Resolved};
use crate::server::Inner;

const CSRF_HEADER: &str = "x-eachform-request";

/// A route failure: the code the browser sees, the detail only logs see, and extra members of
/// a submit problem (`errors`, `current`, `panel`).
#[derive(Debug)]
pub(crate) struct RouteError {
    pub(crate) code: &'static str,
    pub(crate) log: String,
    pub(crate) extra: Map<String, Value>,
}

pub(crate) fn route_error(code: &'static str, log: impl Into<String>) -> RouteError {
    RouteError {
        code,
        log: log.into(),
        extra: Map::new(),
    }
}

impl RouteError {
    pub(crate) fn with_extra(mut self, extra: Map<String, Value>) -> Self {
        self.extra = extra;
        self
    }

    /// Whether the browser gets a diagnostic id for it (`busy` only on the submit routes).
    pub(crate) fn exposes_diagnostic(&self, busy: bool) -> bool {
        self.code == "unavailable" || self.code == "internal" || (busy && self.code == "busy")
    }
}

pub(crate) const fn status_of(code: &str) -> u16 {
    match code.as_bytes() {
        b"method_not_allowed" => 405,
        b"forbidden" => 403,
        b"unsupported_media_type" => 415,
        b"payload_too_large" => 413,
        b"bad_request" => 400,
        b"unknown_slot" | b"not_found" => 404,
        b"unauthenticated" => 401,
        b"invalid_values" => 422,
        b"version_conflict"
        | b"record_limit"
        | b"transition_not_allowed"
        | b"idempotency_conflict"
        | b"sequence_in_progress" => 409,
        b"busy" | b"unavailable" => 503,
        _ => 500,
    }
}

/// A JSON response with the routes' security headers. `content_type` defaults to
/// `application/json`.
pub(crate) fn json_response(
    status: u16,
    body: &Value,
    content_type: &'static str,
    extra: &[(&str, &str)],
) -> Response<Bytes> {
    let mut response = Response::new(Bytes::from(serde_json::to_vec(body).unwrap_or_default()));
    *response.status_mut() =
        StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    let headers = response.headers_mut();
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    for (name, value) in extra {
        if let (Ok(name), Ok(value)) = (
            header::HeaderName::try_from(*name),
            HeaderValue::try_from(*value),
        ) {
            headers.insert(name, value);
        }
    }
    response
}

pub(crate) const JSON: &str = "application/json";
pub(crate) const JSON_UTF8: &str = "application/json; charset=utf-8";
pub(crate) const PROBLEM_JSON: &str = "application/problem+json";

/// `allow: POST` for a 405.
pub(crate) fn allow_header(code: &str) -> &'static [(&'static str, &'static str)] {
    if code == "method_not_allowed" {
        &[("allow", "POST")]
    } else {
        &[]
    }
}

/// A header's values joined with `, ` (as the Fetch API reads them), `None` when absent.
pub(crate) fn header_text(headers: &HeaderMap, name: &str) -> Option<String> {
    let values: Vec<&str> = headers
        .get_all(name)
        .iter()
        .map(|value| value.to_str().unwrap_or("\u{fffd}"))
        .collect();
    if values.is_empty() {
        None
    } else {
        Some(values.join(", "))
    }
}

fn percent_decode(segment: &str) -> Option<String> {
    let bytes = segment.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while let Some(&byte) = bytes.get(index) {
        if byte == b'%' {
            let hex = segment.get(index + 1..index + 3)?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            index += 3;
        } else {
            out.push(byte);
            index += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// The path segments below `base_path`, or `None` when the path is not below it.
pub(crate) fn route_segments(path: &str, base_path: &str) -> Option<Vec<String>> {
    let base = base_path.trim_end_matches('/');
    let rest = path.strip_prefix(base)?.strip_prefix('/')?;
    rest.split('/')
        .filter(|segment| !segment.is_empty())
        .map(percent_decode)
        .collect()
}

fn check_same_origin<H>(inner: &Inner<H>, headers: &HeaderMap) -> Result<(), RouteError> {
    if header_text(headers, CSRF_HEADER).as_deref() != Some("1") {
        return Err(route_error(
            "forbidden",
            format!("missing {CSRF_HEADER} header"),
        ));
    }
    if let Some(site) = header_text(headers, "sec-fetch-site")
        && site != "same-origin"
    {
        return Err(route_error(
            "forbidden",
            "sec-fetch-site is not same-origin",
        ));
    }
    let Some(origin) = header_text(headers, "origin") else {
        return Ok(());
    };
    match &inner.allowed_origins {
        None => Err(route_error(
            "forbidden",
            "allowed_origins is not configured; refusing a browser request",
        )),
        Some(allowed) if allowed.contains(&origin) => Ok(()),
        Some(_) => Err(route_error("forbidden", "origin not allowed")),
    }
}

fn is_json_content_type(value: Option<&str>) -> bool {
    let Some(value) = value else {
        return false;
    };
    let mut parts = value
        .split(';')
        .map(|part| part.trim().to_ascii_lowercase());
    if parts.next().as_deref() != Some("application/json") {
        return false;
    }
    parts.all(|parameter| !parameter.starts_with("charset=") || parameter == "charset=utf-8")
}

/// Method, CSRF header, same origin, content type and size, in that order; the raw body.
/// Nothing is parsed and no host code runs before all of them pass.
pub(crate) fn read_browser_post<'r, H>(
    inner: &Inner<H>,
    request: &'r http::Request<Bytes>,
    max_bytes: usize,
) -> Result<&'r [u8], RouteError> {
    if request.method() != http::Method::POST {
        return Err(route_error("method_not_allowed", request.method().as_str()));
    }
    let headers = request.headers();
    check_same_origin(inner, headers)?;
    if !is_json_content_type(header_text(headers, "content-type").as_deref()) {
        return Err(route_error(
            "unsupported_media_type",
            "content-type is not application/json",
        ));
    }
    let declared =
        header_text(headers, "content-length").and_then(|v| v.trim().parse::<u64>().ok());
    if declared.is_some_and(|length| length > max_bytes as u64) || request.body().len() > max_bytes
    {
        return Err(route_error(
            "payload_too_large",
            format!("body over {max_bytes} bytes"),
        ));
    }
    Ok(request.body())
}

/// Tenant and actor from the host's session. Runs before any lookup, so an anonymous caller
/// gets the same 401 for registered and unknown names. The body never contributes identity.
pub(crate) async fn authenticate<H>(
    resolver: &dyn ResolveContext<H>,
    request: &http::Request<Bytes>,
) -> Result<Resolved<H>, RouteError> {
    match resolver.resolve(request).await {
        Ok(Some(resolved)) => Ok(resolved),
        Ok(None) => Err(route_error("unauthenticated", "no session")),
        Err(error) => Err(route_error(
            "internal",
            format!("resolve_context failed: {error}"),
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn segments_and_content_types() {
        assert_eq!(
            route_segments("/api/eachform/slots", "/api/eachform"),
            Some(vec!["slots".to_owned()])
        );
        assert_eq!(
            route_segments("/api/eachformx/slots", "/api/eachform"),
            None
        );
        assert_eq!(
            route_segments("/api/eachform/slots/x", "/api/eachform").map(|s| s.len()),
            Some(2)
        );
        assert!(is_json_content_type(Some(
            "application/json; charset=UTF-8"
        )));
        assert!(!is_json_content_type(Some(
            "application/json; charset=latin1"
        )));
        assert!(!is_json_content_type(Some("text/plain")));
        assert_eq!(status_of("invalid_values"), 422);
        assert_eq!(status_of("record_limit"), 409);
    }
}
