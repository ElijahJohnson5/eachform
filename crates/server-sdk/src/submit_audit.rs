//! What the submit routes answer when they refuse (`submit-problem`, RFC 9457, the TS SDK's
//! `submit-problems.ts`) and what they tell the host's audit sink (`submit-audit.ts`).

use std::sync::Arc;

use bytes::Bytes;
use eachform_protocol::{Document, SubmitAuditEvent, validate_value};
use http::Response;
use serde_json::{Map, Value, json};

use crate::browser::{PROBLEM_JSON, RouteError, allow_header, json_response, status_of};
use crate::context::TrustedContext;
use crate::effects::BoxFuture;
use crate::error::HostError;
use crate::server::Inner;
use crate::storage::iso_instant;

/// Where the host records submit outcomes (written, replayed, refused). A failing sink is logged
/// and never changes the answer.
pub trait SubmitAuditSink: Send + Sync {
    fn record<'a>(&'a self, event: &'a SubmitAuditEvent) -> BoxFuture<'a, Result<(), HostError>>;
}

impl<F> SubmitAuditSink for F
where
    F: Fn(&SubmitAuditEvent) -> Result<(), HostError> + Send + Sync,
{
    fn record<'a>(&'a self, event: &'a SubmitAuditEvent) -> BoxFuture<'a, Result<(), HostError>> {
        let answer = self(event);
        Box::pin(std::future::ready(answer))
    }
}

/// A shared sink.
pub(crate) type AuditSink = Arc<dyn SubmitAuditSink>;

fn title(code: &str) -> &'static str {
    match code {
        "method_not_allowed" => "Method not allowed",
        "forbidden" => "Forbidden",
        "unsupported_media_type" => "Unsupported media type",
        "payload_too_large" => "Payload too large",
        "bad_request" => "Bad request",
        "unknown_slot" | "not_found" => "Not found",
        "unauthenticated" => "Not signed in",
        "invalid_values" => "Invalid values",
        "version_conflict" => "Changed by someone else",
        "record_limit" => "Limit reached",
        "transition_not_allowed" => "Not allowed in this state",
        "idempotency_conflict" => "Request key reused",
        "sequence_in_progress" => "In progress",
        "busy" => "Busy",
        "unavailable" => "Unavailable",
        _ => "Internal error",
    }
}

fn detail(code: &str) -> &'static str {
    match code {
        "method_not_allowed" => "Use POST.",
        "forbidden" => "This request is not allowed.",
        "unsupported_media_type" => "Send application/json.",
        "payload_too_large" => "The request is too large.",
        "bad_request" => "The request is malformed.",
        "unknown_slot" | "not_found" => "This form or button does not exist.",
        "unauthenticated" => "Sign in and try again.",
        "invalid_values" => "Some values are not valid.",
        "version_conflict" => {
            "This record was changed after you opened it. Review the current values."
        }
        "record_limit" => "No more records can be saved here.",
        "transition_not_allowed" => {
            "This record is no longer in a state that allows this. Reload it."
        }
        "idempotency_conflict" => "This request key was already used for a different request.",
        "sequence_in_progress" => "The same request is still being processed. Try again shortly.",
        "busy" => "Too many changes at once. Try again.",
        "unavailable" => "This cannot be done right now. Try again later.",
        _ => "Something went wrong.",
    }
}

/// The `submit-problem` response of a refused submit, its extra members after the standard ones.
pub(crate) fn problem(
    error: &RouteError,
    trace_id: &str,
    diagnostic_id: Option<&str>,
) -> Response<Bytes> {
    let status = status_of(error.code);
    let mut body = json!({
        "type": "about:blank",
        "title": title(error.code),
        "status": status,
        "detail": detail(error.code),
        "code": error.code,
        "traceId": trace_id,
    });
    if let (Some(id), Value::Object(members)) = (diagnostic_id, &mut body) {
        members.insert("diagnosticId".to_owned(), Value::String(id.to_owned()));
    }
    if let Value::Object(members) = &mut body {
        for (key, value) in &error.extra {
            members.insert(key.clone(), value.clone());
        }
    }
    json_response(status, &body, PROBLEM_JSON, allow_header(error.code))
}

/// What a submit has established so far, for its audit event.
#[derive(Debug, Default)]
pub(crate) struct SubmitTrail {
    pub(crate) context: Option<TrustedContext>,
    pub(crate) slot: Option<String>,
    pub(crate) page: Option<String>,
    pub(crate) idempotency_key: Option<String>,
    pub(crate) feature: Option<String>,
    pub(crate) panel_id: Option<String>,
    pub(crate) trigger: Option<(&'static str, String)>,
    /// Collection, id and the version written.
    pub(crate) record: Option<(String, String, Option<u64>)>,
}

/// Tells the host's sink, when one is set and the submit got far enough to name its tenant,
/// slot and key. A failing sink is logged.
pub(crate) async fn audit_submit<H>(
    inner: &Inner<H>,
    trail: &SubmitTrail,
    trace_id: &str,
    outcome: &str,
    code: Option<&str>,
) {
    let (Some(sink), Some(context), Some(slot), Some(key)) = (
        &inner.audit,
        &trail.context,
        &trail.slot,
        &trail.idempotency_key,
    ) else {
        return;
    };
    let mut event = Map::new();
    let mut put = |key: &str, value: Value| {
        event.insert(key.to_owned(), value);
    };
    put("appId", json!(inner.app_id));
    put("environment", json!(inner.environment));
    put("tenantId", json!(context.tenant_id));
    put("actorId", json!(context.actor.id));
    put("slot", json!(slot));
    if let Some(page) = &trail.page {
        put("page", json!(page));
    }
    if let Some(feature) = &trail.feature {
        put("feature", json!(feature));
    }
    if let Some(panel_id) = &trail.panel_id {
        put("panelId", json!(panel_id));
    }
    if let Some((kind, id)) = &trail.trigger {
        put("trigger", json!({"kind": kind, "id": id}));
    }
    if let Some((collection, id, version)) = &trail.record {
        let mut record = json!({"collection": collection, "id": id});
        if let (Some(version), Value::Object(members)) = (version, &mut record) {
            members.insert("version".to_owned(), json!(version));
        }
        put("record", record);
    }
    put("idempotencyKey", json!(key));
    put("outcome", json!(outcome));
    if let Some(code) = code {
        put("code", json!(code));
    }
    put("traceId", json!(trace_id));
    put("at", json!(iso_instant(inner.clock.unix_ms())));
    let event = Value::Object(event);
    let typed = validate_value(Document::SubmitAuditEvent, &event)
        .map_err(|e| e.to_string())
        .and_then(|()| {
            serde_json::from_value::<SubmitAuditEvent>(event).map_err(|e| e.to_string())
        });
    let result = match typed {
        Ok(event) => sink.record(&event).await.map_err(|e| e.to_string()),
        Err(error) => Err(error),
    };
    if let Err(detail) = result {
        tracing::error!(trace_id, outcome, detail, "eachform.submit.audit_failed");
    }
}

/// The answer of a failed submit: logged, audited as refused, then the problem.
pub(crate) async fn refuse<H>(
    inner: &Inner<H>,
    trail: &SubmitTrail,
    trace_id: &str,
    error: &RouteError,
    event: &str,
) -> Response<Bytes> {
    let diagnostic_id = error
        .exposes_diagnostic(true)
        .then(|| inner.ids.diagnostic_id());
    let (tenant, actor) = trail
        .context
        .as_ref()
        .map_or(("", ""), |c| (c.tenant_id.as_str(), c.actor.id.as_str()));
    if diagnostic_id.is_some() {
        tracing::warn!(trace_id, diagnostic_id, tenant, actor, code = error.code, detail = %error.log, event);
    } else {
        tracing::info!(trace_id, tenant, actor, code = error.code, detail = %error.log, event);
    }
    audit_submit(inner, trail, trace_id, "refused", Some(error.code)).await;
    problem(error, trace_id, diagnostic_id.as_deref())
}
