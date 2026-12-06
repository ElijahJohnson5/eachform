//! The same-origin browser routes under the base path (default `/api/eachform`): `slots` here;
//! `submit`, `pages` and `page-submit` are later work (DF-5) and answer `404` until then.
//! Never fails: every problem is a JSON error with a status, `unavailable` and `internal` with a
//! diagnostic id the end user can quote.

use bytes::Bytes;
use eachform_protocol::{
    Document, Limits, PROTOCOL_VERSION, SlotRequest, check_limits, parse_document, parse_strict,
    validate_value,
};
use http::{HeaderMap, HeaderValue, Response, StatusCode, header};
use serde_json::{Map, Value, json};

use crate::context::{ResolveContext, Resolved, host_context};
use crate::json::canonical;
use crate::names::is_primitive_name;
use crate::navigation_page::{is_navigation, navigation_page};
use crate::panels::{Scope, resolve_panels};
use crate::runtime::{CallOptions, call_runtime};
use crate::server::Inner;

/// Most bytes of a browser slot request.
const MAX_BODY_BYTES: usize = 16_384;
const MAX_BODY_DEPTH: usize = 16;
const RUNTIME_TIMEOUT_MS: u64 = 1000;
const CSRF_HEADER: &str = "x-eachform-request";

/// A route failure: the code the browser sees, the detail only logs see.
#[derive(Debug)]
pub(crate) struct RouteError {
    code: &'static str,
    log: String,
}

fn route_error(code: &'static str, log: impl Into<String>) -> RouteError {
    RouteError {
        code,
        log: log.into(),
    }
}

const fn status_of(code: &str) -> u16 {
    match code.as_bytes() {
        b"method_not_allowed" => 405,
        b"forbidden" => 403,
        b"unsupported_media_type" => 415,
        b"payload_too_large" => 413,
        b"bad_request" => 400,
        b"unknown_slot" | b"not_found" => 404,
        b"unauthenticated" => 401,
        b"unavailable" => 503,
        _ => 500,
    }
}

/// A JSON response; `charset` adds the slot route's `; charset=utf-8`.
pub(crate) fn json_response(
    status: u16,
    body: &Value,
    charset: bool,
    extra: &[(&str, &str)],
) -> Response<Bytes> {
    let mut response = Response::new(Bytes::from(serde_json::to_vec(body).unwrap_or_default()));
    *response.status_mut() =
        StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    let headers = response.headers_mut();
    let content_type = if charset {
        "application/json; charset=utf-8"
    } else {
        "application/json"
    };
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
fn route_segments(path: &str, base_path: &str) -> Option<Vec<String>> {
    let base = base_path.trim_end_matches('/');
    let rest = path.strip_prefix(base)?.strip_prefix('/')?;
    rest.split('/')
        .filter(|segment| !segment.is_empty())
        .map(percent_decode)
        .collect()
}

/// Dispatches one browser request.
pub(crate) async fn handle<H: Send + Sync>(
    inner: &Inner<H>,
    request: &http::Request<Bytes>,
    resolver: &dyn ResolveContext<H>,
) -> Response<Bytes> {
    let segments = route_segments(request.uri().path(), &inner.base_path).unwrap_or_default();
    let is_slots = segments.len() == 1 && segments.first().is_some_and(|s| s == "slots");
    if !is_slots {
        return json_response(404, &json!({"error": "not_found"}), false, &[]);
    }
    if is_navigation(request.headers()) {
        return navigation_page(request);
    }
    if request.method() != http::Method::POST {
        return json_response(
            405,
            &json!({"error": "method_not_allowed"}),
            false,
            &[("allow", "POST")],
        );
    }
    handle_slot_request(inner, request, resolver).await
}

/// The slot route: `POST { slot, slotContext }` → `{ panels }`.
pub(crate) async fn handle_slot_request<H: Send + Sync>(
    inner: &Inner<H>,
    request: &http::Request<Bytes>,
    resolver: &dyn ResolveContext<H>,
) -> Response<Bytes> {
    let trace_id = inner.ids.trace_id();
    match slot_request(inner, request, resolver, &trace_id).await {
        Ok(body) => json_response(200, &body, true, &[]),
        Err(error) => {
            let expose = error.code == "unavailable" || error.code == "internal";
            let diagnostic_id = expose.then(|| inner.ids.diagnostic_id());
            if expose {
                tracing::warn!(trace_id, diagnostic_id, code = error.code, detail = %error.log, "eachform.slot.request_failed");
            } else {
                tracing::info!(trace_id, code = error.code, detail = %error.log, "eachform.slot.request_failed");
            }
            let body = match &diagnostic_id {
                Some(id) => json!({"error": error.code, "diagnosticId": id}),
                None => json!({"error": error.code}),
            };
            let extra: &[(&str, &str)] = if error.code == "method_not_allowed" {
                &[("allow", "POST")]
            } else {
                &[]
            };
            json_response(status_of(error.code), &body, true, extra)
        }
    }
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

/// `{ slot, slotContext }`, exactly.
fn parse_body(bytes: &[u8]) -> Result<(String, Map<String, Value>), RouteError> {
    let limits = Limits {
        max_bytes: MAX_BODY_BYTES,
        max_depth: MAX_BODY_DEPTH,
    };
    check_limits(bytes, limits)
        .map_err(|e| route_error("bad_request", format!("body {:?}", e.stage())))?;
    let value = parse_strict(bytes)
        .map_err(|e| route_error("bad_request", format!("body {:?}", e.stage())))?;
    let schema = || route_error("bad_request", "body schema");
    let Value::Object(mut body) = value else {
        return Err(schema());
    };
    if body.len() != 2 {
        return Err(schema());
    }
    let slot = match body.remove("slot") {
        Some(Value::String(slot)) if is_primitive_name(&slot) => slot,
        _ => return Err(schema()),
    };
    match body.remove("slotContext") {
        Some(Value::Object(context)) => Ok((slot, context)),
        _ => Err(schema()),
    }
}

async fn slot_request<H: Send + Sync>(
    inner: &Inner<H>,
    request: &http::Request<Bytes>,
    resolver: &dyn ResolveContext<H>,
    trace_id: &str,
) -> Result<Value, RouteError> {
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
    if declared.is_some_and(|length| length > MAX_BODY_BYTES as u64)
        || request.body().len() > MAX_BODY_BYTES
    {
        return Err(route_error(
            "payload_too_large",
            format!("body over {MAX_BODY_BYTES} bytes"),
        ));
    }
    let (slot_name, slot_context) = parse_body(request.body())?;
    let resolved: Resolved<H> = match resolver.resolve(request).await {
        Ok(Some(resolved)) => resolved,
        Ok(None) => return Err(route_error("unauthenticated", "no session")),
        Err(error) => {
            return Err(route_error(
                "internal",
                format!("resolve_context failed: {error}"),
            ));
        }
    };
    let slot = inner.registry.slot(&slot_name).ok_or_else(|| {
        route_error(
            "unknown_slot",
            format!("slot {slot_name} is not registered"),
        )
    })?;
    let slot_context = Value::Object(slot_context);
    if let Some(problems) = slot.context.check(&slot_context) {
        return Err(route_error(
            "bad_request",
            format!("slotContext {}", problems.join("; ")),
        ));
    }
    let runtime = inner
        .runtime
        .as_ref()
        .ok_or_else(|| route_error("unavailable", "no runtime is configured"))?;
    let Value::Object(slot_context) = slot_context else {
        return Err(route_error("bad_request", "slotContext"));
    };
    let slot_request = SlotRequest {
        protocol: PROTOCOL_VERSION,
        slot: slot.name.clone(),
        slot_version: slot.version.clone(),
        context: host_context(
            &inner.app_id,
            &inner.environment,
            &resolved.context,
            trace_id,
        ),
        slot_context,
    };
    let body = serde_json::to_value(&slot_request)
        .map_err(|e| route_error("internal", format!("slot-request invalid: {e}")))
        .and_then(|value| {
            validate_value(Document::SlotRequest, &value)
                .map_err(|e| route_error("internal", format!("slot-request invalid: {e}")))?;
            let bytes = canonical(&value).map_err(|e| route_error("internal", e))?;
            check_limits(&bytes, Document::SlotRequest.limits())
                .map_err(|e| route_error("internal", format!("slot-request invalid: {e}")))?;
            Ok(bytes)
        })?;
    let deadline = inner.clock.deadline_ms() + RUNTIME_TIMEOUT_MS;
    let bytes = call_runtime(
        runtime,
        inner.clock.as_ref(),
        inner.ids.as_ref(),
        CallOptions {
            method: http::Method::POST,
            path: "/v1/resolve-slot",
            body: Some(body.into()),
            signed: true,
            deadline,
            max_response_bytes: Document::SlotResolution.limits().max_bytes,
        },
    )
    .await
    .map_err(|f| {
        route_error(
            "unavailable",
            format!("resolve-slot {}: {}", f.kind.as_str(), f.detail),
        )
    })?;
    let resolution = parse_document(Document::SlotResolution, &bytes)
        .map_err(|e| route_error("unavailable", format!("slot-resolution {e}")))?;
    if resolution["traceId"].as_str() != Some(trace_id) {
        return Err(route_error(
            "unavailable",
            "slot-resolution traceId does not match the request",
        ));
    }
    if let (Some(index), Some(generation)) = (&inner.index, resolution["generation"].as_u64()) {
        index.observe(generation);
    }
    let scope = Scope {
        inner,
        slot,
        context: &resolved.context,
        host: &resolved.host,
        trace_id,
    };
    let panels = resolution["panels"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    let response = json!({ "panels": resolve_panels(&scope, panels).await });
    validate_value(Document::SlotResponse, &response)
        .map_err(|e| route_error("internal", format!("slot-response invalid: {e}")))?;
    Ok(response)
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
    }
}
