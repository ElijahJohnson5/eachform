//! The same-origin page route (`POST {base}/pages`, the TS SDK's `page-browser-route.ts`): a
//! client-side page load, `{ surface, slug, pageContext }` → `{ page }`, with the slot route's
//! protections and a uniform 404 `{ "error": "not_found" }` for no page, a refused page and a
//! page whose data could not be served.

use bytes::Bytes;
use eachform_protocol::{Document, Limits, check_limits, parse_strict, validate_value};
use http::Response;
use serde_json::{Map, Value, json};

use crate::browser::{
    JSON_UTF8, RouteError, authenticate, json_response, read_browser_post, route_error,
};
use crate::context::ResolveContext;
use crate::handler::error_response;
use crate::names::is_primitive_name;
use crate::pages::{is_page_slug, look_up_surface, resolve_page_for};
use crate::server::Inner;

const LIMITS: Limits = Limits {
    max_bytes: 16_384,
    max_depth: 16,
};

/// `{ surface, slug, pageContext }`, exactly.
fn parse_body(bytes: &[u8]) -> Result<(String, String, Map<String, Value>), RouteError> {
    check_limits(bytes, LIMITS)
        .map_err(|e| route_error("bad_request", format!("body {:?}", e.stage())))?;
    let value = parse_strict(bytes)
        .map_err(|e| route_error("bad_request", format!("body {:?}", e.stage())))?;
    let schema = || route_error("bad_request", "body schema");
    let Value::Object(mut body) = value else {
        return Err(schema());
    };
    if body.len() != 3 {
        return Err(schema());
    }
    let surface = match body.remove("surface") {
        Some(Value::String(name)) if is_primitive_name(&name) => name,
        _ => return Err(schema()),
    };
    let slug = match body.remove("slug") {
        Some(Value::String(slug)) if is_page_slug(&slug) => slug,
        _ => return Err(schema()),
    };
    match body.remove("pageContext") {
        Some(Value::Object(context)) => Ok((surface, slug, context)),
        _ => Err(schema()),
    }
}

async fn page_request<H: Send + Sync>(
    inner: &Inner<H>,
    request: &http::Request<Bytes>,
    resolver: &dyn ResolveContext<H>,
    trace_id: &str,
) -> Result<Value, RouteError> {
    let bytes = read_browser_post(inner, request, LIMITS.max_bytes)?;
    let (surface, slug, page_context) = parse_body(bytes)?;
    let resolved = authenticate(resolver, request).await?;
    let surface = look_up_surface(inner, &surface, &page_context)?;
    let page = resolve_page_for(inner, &resolved, surface, &slug, &page_context, trace_id)
        .await?
        .ok_or_else(|| route_error("not_found", format!("no page {slug} for this actor")))?;
    let response = json!({ "page": page });
    validate_value(Document::PageResponse, &response)
        .map_err(|e| route_error("internal", format!("page-response invalid: {e}")))?;
    Ok(response)
}

pub(crate) async fn handle_page_request<H: Send + Sync>(
    inner: &Inner<H>,
    request: &http::Request<Bytes>,
    resolver: &dyn ResolveContext<H>,
) -> Response<Bytes> {
    let trace_id = inner.ids.trace_id();
    match page_request(inner, request, resolver, &trace_id).await {
        Ok(body) => json_response(200, &body, JSON_UTF8, &[]),
        Err(error) => error_response(inner, &error, &trace_id, "eachform.page.request_failed"),
    }
}
