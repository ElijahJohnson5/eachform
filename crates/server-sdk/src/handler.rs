//! The same-origin browser routes under the base path (default `/api/eachform`): `slots` here,
//! `submit` (`submit.rs`), `pages` (`page_route.rs`) and `page-submit` (`page_submit.rs`).
//! Never fails: every problem is a JSON error with a status, `unavailable` and `internal` with a
//! diagnostic id the end user can quote.
//!
//! Also the signed runtime calls the routes share: `resolve-slot`, `resolve-page` and
//! `resolve-navigation`, each request validated before it leaves and each answer's MAC, document
//! and trace id checked before anything in it is used.

use bytes::Bytes;
use eachform_protocol::{
    Document, Limits, PROTOCOL_VERSION, SlotRequest, check_limits, parse_document, parse_strict,
    validate_value,
};
use http::Response;
use serde_json::{Map, Value, json};

use crate::body::EachformBody;
use crate::browser::{
    JSON, JSON_UTF8, RouteError, allow_header, authenticate, json_response, read_browser_post,
    route_error, route_segments, status_of,
};
use crate::context::{ResolveContext, TrustedContext, host_context};
use crate::json::canonical;
use crate::names::is_primitive_name;
use crate::navigation_page::{is_navigation, navigation_page};
use crate::panels::{Scope, resolve_panels};
use crate::registry::RegisteredSlot;
use crate::runtime::{CallOptions, call_runtime};
use crate::server::Inner;
use crate::studio::{self, ServerPreview};

/// Most bytes of a browser slot request.
const MAX_BODY_BYTES: usize = 16_384;
const MAX_BODY_DEPTH: usize = 16;
pub(crate) const RUNTIME_TIMEOUT_MS: u64 = 1000;
const ROUTES: [&str; 4] = ["slots", "submit", "pages", "page-submit"];

/// Dispatches one browser request, the Studio relay's (`studio/...`) included.
pub(crate) async fn handle_streaming<H: Send + Sync>(
    inner: &Inner<H>,
    request: &http::Request<Bytes>,
    resolver: &dyn ResolveContext<H>,
) -> Response<EachformBody> {
    let segments = route_segments(request.uri().path(), &inner.base_path).unwrap_or_default();
    if let Some((first, rest)) = segments.split_first()
        && first == "studio"
    {
        let Some(relay) = &inner.studio else {
            return studio::not_configured();
        };
        if request.method() != http::Method::GET && request.method() != http::Method::POST {
            return studio::method_not_allowed();
        }
        let preview = ServerPreview {
            inner,
            resolver,
            authorable: &relay.authorable,
        };
        return studio::handle(relay, request, rest, &preview).await;
    }
    let (parts, body) = handle(inner, request, resolver).await.into_parts();
    Response::from_parts(parts, EachformBody::full(body))
}

/// Dispatches one browser request to the routes other than Studio's.
async fn handle<H: Send + Sync>(
    inner: &Inner<H>,
    request: &http::Request<Bytes>,
    resolver: &dyn ResolveContext<H>,
) -> Response<Bytes> {
    let segments = route_segments(request.uri().path(), &inner.base_path).unwrap_or_default();
    let route = match segments.as_slice() {
        [only] if ROUTES.contains(&only.as_str()) => only.as_str(),
        _ => return json_response(404, &json!({"error": "not_found"}), JSON, &[]),
    };
    if is_navigation(request.headers()) {
        return navigation_page(request);
    }
    if request.method() != http::Method::POST {
        return json_response(
            405,
            &json!({"error": "method_not_allowed"}),
            JSON,
            &[("allow", "POST")],
        );
    }
    match route {
        "submit" => crate::submit::handle_submit_request(inner, request, resolver).await,
        "pages" => crate::page_route::handle_page_request(inner, request, resolver).await,
        "page-submit" => {
            crate::page_submit::handle_page_submit_request(inner, request, resolver).await
        }
        _ => handle_slot_request(inner, request, resolver).await,
    }
}

/// The slot route: `POST { slot, slotContext }` → `{ panels }`.
pub(crate) async fn handle_slot_request<H: Send + Sync>(
    inner: &Inner<H>,
    request: &http::Request<Bytes>,
    resolver: &dyn ResolveContext<H>,
) -> Response<Bytes> {
    let trace_id = inner.ids.trace_id();
    match slot_request(inner, request, resolver, &trace_id).await {
        Ok(body) => json_response(200, &body, JSON_UTF8, &[]),
        Err(error) => error_response(inner, &error, &trace_id, "eachform.slot.request_failed"),
    }
}

/// `{ error, diagnosticId? }` for the slot and page routes.
pub(crate) fn error_response<H>(
    inner: &Inner<H>,
    error: &RouteError,
    trace_id: &str,
    event: &str,
) -> Response<Bytes> {
    let expose = error.exposes_diagnostic(false);
    let diagnostic_id = expose.then(|| inner.ids.diagnostic_id());
    if expose {
        tracing::warn!(trace_id, diagnostic_id, code = error.code, detail = %error.log, event);
    } else {
        tracing::info!(trace_id, code = error.code, detail = %error.log, event);
    }
    let body = match &diagnostic_id {
        Some(id) => json!({"error": error.code, "diagnosticId": id}),
        None => json!({"error": error.code}),
    };
    json_response(
        status_of(error.code),
        &body,
        JSON_UTF8,
        allow_header(error.code),
    )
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

/// The registered slot for a browser-named slot, with its context hint validated.
pub(crate) fn look_up_slot<'a, H>(
    inner: &'a Inner<H>,
    name: &str,
    slot_context: &Map<String, Value>,
) -> Result<&'a RegisteredSlot<H>, RouteError> {
    let slot = inner
        .registry
        .slot(name)
        .ok_or_else(|| route_error("unknown_slot", format!("slot {name} is not registered")))?;
    if let Some(problems) = slot.context.check(&Value::Object(slot_context.clone())) {
        return Err(route_error(
            "bad_request",
            format!("slotContext {}", problems.join("; ")),
        ));
    }
    Ok(slot)
}

/// A signed call of a runtime route: the request validated as `request_doc`, the answer's MAC
/// checked, parsed as `response_doc` and its trace id matched; the generation observed.
/// `timeout_ms` shortens the runtime timeout (a region's or a menu's budget).
pub(crate) async fn call_route<H>(
    inner: &Inner<H>,
    path: &'static str,
    request: &Value,
    documents: (Document, Document),
    trace_id: &str,
    timeout_ms: Option<u64>,
) -> Result<Value, RouteError> {
    let (request_doc, response_doc) = documents;
    let runtime = inner
        .runtime
        .as_ref()
        .ok_or_else(|| route_error("unavailable", "no runtime is configured"))?;
    let invalid = |e: String| route_error("internal", format!("{request_doc:?} invalid: {e}"));
    validate_value(request_doc, request).map_err(|e| invalid(e.to_string()))?;
    let bytes = canonical(request).map_err(invalid)?;
    check_limits(&bytes, request_doc.limits()).map_err(|e| invalid(e.to_string()))?;
    let budget = timeout_ms.map_or(RUNTIME_TIMEOUT_MS, |ms| ms.min(RUNTIME_TIMEOUT_MS));
    let answer = call_runtime(
        runtime,
        inner.clock.as_ref(),
        inner.ids.as_ref(),
        CallOptions {
            method: http::Method::POST,
            path,
            body: Some(bytes.into()),
            signed: true,
            deadline: inner.clock.deadline_ms() + budget,
            max_response_bytes: response_doc.limits().max_bytes,
        },
    )
    .await
    .map_err(|f| {
        route_error(
            "unavailable",
            format!("{path} {}: {}", f.kind.as_str(), f.detail),
        )
    })?;
    let resolution = parse_document(response_doc, &answer)
        .map_err(|e| route_error("unavailable", format!("{response_doc:?} {e}")))?;
    if resolution["traceId"].as_str() != Some(trace_id) {
        return Err(route_error(
            "unavailable",
            format!("{response_doc:?} traceId does not match the request"),
        ));
    }
    if let (Some(index), Some(generation)) = (&inner.index, resolution["generation"].as_u64()) {
        index.observe(generation);
    }
    Ok(resolution)
}

/// The authoritative panels of a slot: a signed `resolve-slot` with the trusted context.
pub(crate) async fn resolve_slot<H>(
    inner: &Inner<H>,
    slot: &RegisteredSlot<H>,
    context: &TrustedContext,
    slot_context: &Map<String, Value>,
    trace_id: &str,
    timeout_ms: Option<u64>,
) -> Result<Value, RouteError> {
    let request = SlotRequest {
        protocol: PROTOCOL_VERSION,
        slot: slot.name.clone(),
        slot_version: slot.version.clone(),
        context: host_context(&inner.app_id, &inner.environment, context, trace_id),
        slot_context: slot_context.clone(),
    };
    let request = serde_json::to_value(&request)
        .map_err(|e| route_error("internal", format!("slot-request invalid: {e}")))?;
    call_route(
        inner,
        "/v1/resolve-slot",
        &request,
        (Document::SlotRequest, Document::SlotResolution),
        trace_id,
        timeout_ms,
    )
    .await
}

async fn slot_request<H: Send + Sync>(
    inner: &Inner<H>,
    request: &http::Request<Bytes>,
    resolver: &dyn ResolveContext<H>,
    trace_id: &str,
) -> Result<Value, RouteError> {
    let bytes = read_browser_post(inner, request, MAX_BODY_BYTES)?;
    let (slot_name, slot_context) = parse_body(bytes)?;
    let resolved = authenticate(resolver, request).await?;
    let slot = look_up_slot(inner, &slot_name, &slot_context)?;
    let resolution = resolve_slot(
        inner,
        slot,
        &resolved.context,
        &slot_context,
        trace_id,
        None,
    )
    .await?;
    let scope = Scope::slot(inner, slot, &resolved, trace_id);
    let panels = resolution["panels"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    let response = json!({ "panels": resolve_panels(&scope, panels).await });
    validate_value(Document::SlotResponse, &response)
        .map_err(|e| route_error("internal", format!("slot-response invalid: {e}")))?;
    Ok(response)
}
