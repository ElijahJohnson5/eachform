//! The same-origin submit route (`POST {base}/submit`, the TS SDK's `submit-handler.ts`): a user
//! submits a feature form in a slot. The body is a protocol `submit-request`; the answer a
//! `submit-response` (200) or a `submit-problem`.
//!
//! Flow: the slot route's protections → the slot and its context schema → the slot re-resolved
//! through the runtime for the authoritative tree (nothing the browser says about the tree is
//! used, only the names it picks) → the panel by (feature, panelId) → every host-side panel
//! check → the form by id → the panel must render for this user now, before anything the user
//! sent is looked at → values only for the form's own fields, typed like them, then the
//! collection's schema and size → the slot's record rule for writing → a compare-and-set write
//! (409 with the current record on conflict; a transport retry of the same attempt counts as
//! done) → 200 with the refreshed panel.
//!
//! A button press calls its host action; a form's `thenAction` is authorized before the write
//! and runs after it (`submit_actions.rs`). An action's own refusal is its problem (before the
//! write: nothing written, no panel); a failure after the write carries the refreshed panel.

use bytes::Bytes;
use eachform_protocol::values::EvalScope;
use eachform_protocol::{
    Document, ResolvedPanel, TriggerKind, UiNode, parse_document, validate_value,
};
use http::Response;
use serde_json::{Map, Value, json};

use crate::authorize::RecordAccess;
use crate::browser::{
    JSON_UTF8, RouteError, authenticate, json_response, read_browser_post, route_error,
};
use crate::context::ResolveContext;
use crate::handler::{look_up_slot, resolve_slot};
use crate::panel_checks::{CheckedPanel, authorize_record, check_panel};
use crate::panels::{Scope, log_drop, refresh_panel, typed_panel};
use crate::server::Inner;
use crate::storage::StorageErrorCode;
use crate::submit_actions::{finish, map_input, no_values, panel_call, prepare};
use crate::submit_audit::{SubmitTrail, audit_submit, refuse};
use crate::submit_values::{
    RuleScope, attempt_tag, check_submission, find_button, find_form, same_write, storage_failure,
};

/// Largest submit body: the protocol's `submit-request` pre-parse limit.
pub(crate) const SUBMIT_BODY_BYTES: usize = 16_384;

pub(crate) fn parse_body(
    bytes: &[u8],
    document: Document,
) -> Result<Map<String, Value>, RouteError> {
    match parse_document(document, bytes) {
        Ok(Value::Object(body)) => Ok(body),
        Ok(_) => Err(route_error("bad_request", "body is not an object")),
        Err(error) => Err(route_error(
            "bad_request",
            format!("body {:?}", error.stage()),
        )),
    }
}

pub(crate) fn text<'b>(body: &'b Map<String, Value>, key: &str) -> &'b str {
    body.get(key).and_then(Value::as_str).unwrap_or_default()
}

pub(crate) fn object<'b>(body: &'b Map<String, Value>, key: &str) -> &'b Map<String, Value> {
    body.get(key)
        .and_then(Value::as_object)
        .unwrap_or_else(|| no_values())
}

/// `{ panel }`, validated as a `submit-response`.
pub(crate) fn submit_response(panel: Option<&Value>) -> Result<Response<Bytes>, RouteError> {
    let body = json!({ "panel": panel });
    validate_value(Document::SubmitResponse, &body)
        .map_err(|e| route_error("internal", format!("submit-response invalid: {e}")))?;
    Ok(json_response(200, &body, JSON_UTF8, &[]))
}

/// The panel as the slot route would serve it now (validated), or `None`.
pub(crate) async fn refresh<H: Sync>(scope: &Scope<'_, H>, value: &Value) -> Option<Value> {
    let served = refresh_panel(scope, value).await?;
    match validate_value(Document::SlotResponse, &json!({ "panels": [served] })) {
        Ok(()) => Some(served),
        Err(error) => {
            tracing::error!(trace_id = scope.trace_id, detail = %error, "eachform.submit.panel_invalid");
            None
        }
    }
}

/// The host checks of the submitted panel: storage missing is `unavailable`, anything else the
/// uniform `not_found`.
pub(crate) fn checked_panel<'a, H>(
    scope: &'a Scope<'a, H>,
    panel: &ResolvedPanel,
    value: &'a Value,
) -> Result<CheckedPanel<'a, H>, RouteError> {
    check_panel(scope, panel, value).map_err(|why| {
        log_drop(scope, value, &scope.inner.ids.diagnostic_id(), &why);
        if why.reason == "storage_not_configured" {
            route_error("unavailable", "storage is not configured")
        } else {
            route_error("not_found", "the panel fails the host checks")
        }
    })
}

/// A 409 with the current record and the refreshed panel.
pub(crate) async fn conflict<H: Sync>(
    scope: &Scope<'_, H>,
    value: &Value,
    current: Option<&crate::storage::FeatureRecord>,
    expected: Option<u64>,
) -> RouteError {
    let mut extra = Map::new();
    extra.insert(
        "current".to_owned(),
        current.map_or(
            Value::Null,
            |c| json!({"version": c.version, "value": c.body}),
        ),
    );
    extra.insert(
        "panel".to_owned(),
        refresh(scope, value).await.unwrap_or(Value::Null),
    );
    route_error("version_conflict", format!("expected {expected:?}")).with_extra(extra)
}

async fn submit<H: Send + Sync>(
    inner: &Inner<H>,
    request: &http::Request<Bytes>,
    resolver: &dyn ResolveContext<H>,
    trace_id: &str,
    trail: &mut SubmitTrail,
) -> Result<Response<Bytes>, RouteError> {
    let bytes = read_browser_post(inner, request, SUBMIT_BODY_BYTES)?;
    let body = parse_body(bytes, Document::SubmitRequest)?;
    let resolved = authenticate(resolver, request).await?;
    trail.context = Some(resolved.context.clone());
    trail.idempotency_key = Some(text(&body, "idempotencyKey").to_owned());
    let slot_name = text(&body, "slot");
    if inner.registry.slot(slot_name).is_some() {
        trail.slot = Some(slot_name.to_owned());
    }
    let slot_context = object(&body, "slotContext");
    let slot = look_up_slot(inner, slot_name, slot_context)?;
    let resolution =
        resolve_slot(inner, slot, &resolved.context, slot_context, trace_id, None).await?;
    let value = resolution["panels"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|p| p["feature"] == body["feature"] && p["panelId"] == body["panelId"])
        .ok_or_else(|| route_error("not_found", "panel is not in the resolution"))?;
    let panel = typed_panel(value).map_err(|why| route_error("unavailable", why.subject))?;
    trail.feature = Some(panel.feature.clone());
    trail.panel_id = Some(panel.panel_id.clone());
    let scope = Scope::slot(inner, slot, &resolved, trace_id);
    let checked = checked_panel(&scope, &panel, value)?;
    let idempotency_key = text(&body, "idempotencyKey");
    let Some(form_id) = body.get("formId").and_then(Value::as_str) else {
        let button_id = text(&body, "buttonId");
        let Some(UiNode::Button {
            id, action, input, ..
        }) = find_button(&panel.tree.root, button_id)
        else {
            return Err(route_error("not_found", "no such button in the panel"));
        };
        trail.trigger = Some(("button", id.clone()));
        // `data.*` inputs come from the SDK's own resolution of the panel, never the browser.
        let rendered = refresh(&scope, value)
            .await
            .ok_or_else(|| route_error("not_found", "the panel does not render for this user"))?;
        let data = rendered["data"].as_object().unwrap_or(no_values());
        let input = map_input(input, &EvalScope::new(data, slot_context));
        let call = panel_call(
            &scope,
            &panel.feature,
            &panel.panel_id,
            idempotency_key,
            (TriggerKind::Button, id),
        );
        return match prepare(&scope, action, &input, call).await {
            Ok(prepared) => finish(&scope, value, Some(prepared)).await,
            Err(answer) => Ok(answer),
        };
    };
    let Some(
        form @ UiNode::Form {
            submit: form_submit,
            ..
        },
    ) = find_form(&panel.tree.root, form_id)
    else {
        return Err(route_error("not_found", "no such form in the panel"));
    };
    // Action sequences exist on pages only (the runtime refuses them in slot trees).
    if form_submit.steps.is_some() {
        return Err(route_error("not_found", "no such form in the panel"));
    }
    trail.trigger = Some(("form", form_id.to_owned()));

    let rendered = refresh(&scope, value)
        .await
        .ok_or_else(|| route_error("not_found", "the panel does not render for this user"))?;
    let values = check_submission(
        form,
        object(&body, "values"),
        rendered["data"].as_object().unwrap_or(no_values()),
        &RuleScope {
            slot: slot_context,
            now: rendered.get("now"),
        },
    )?
    .values;
    let target = panel.forms.get(form_id).and_then(|f| f.save_record.clone());
    if let Some(target) = &target {
        trail.record = Some((target.collection.clone(), target.id.clone(), None));
    }
    let expected = body.get("expectedVersion");
    let mut write = None;
    if let Some(target) = &target {
        let Some(expected) = expected else {
            return Err(route_error(
                "bad_request",
                "expectedVersion is required to save a record",
            ));
        };
        let store = checked
            .store
            .as_ref()
            .ok_or_else(|| route_error("unavailable", "storage is not configured"))?;
        let records = store
            .collection(&target.collection)
            .map_err(|e| storage_failure(&e, form))?;
        let body_values = Value::Object(values.clone());
        let validated = records
            .validate(&body_values)
            .await
            .map_err(|e| storage_failure(&e, form))?;
        let rules = checked
            .records
            .ok_or_else(|| route_error("not_found", "records are not allowed in the slot"))?;
        authorize_record(
            &scope,
            rules,
            &panel.feature,
            &target.collection,
            &target.id,
            RecordAccess::Write,
        )
        .await
        .map_err(|why| {
            if why.reason == "record_unauthorized" {
                route_error("forbidden", "records.authorize refused the write")
            } else {
                route_error("unavailable", format!("records.authorize: {}", why.reason))
            }
        })?;
        write = Some((records, body_values, validated, expected.as_u64()));
    } else if expected.is_some() {
        return Err(route_error(
            "bad_request",
            "expectedVersion without saveRecord",
        ));
    }

    // Authorize the action before anything is written: a refusal leaves no record behind.
    let mut prepared = None;
    if let Some(then) = &form_submit.then_action {
        let input = map_input(
            &then.input,
            &EvalScope::new(no_values(), slot_context).with_form(&values),
        );
        let call = panel_call(
            &scope,
            &panel.feature,
            &panel.panel_id,
            idempotency_key,
            (TriggerKind::Form, form_id),
        );
        match prepare(&scope, &then.name, &input, call).await {
            Ok(action) => prepared = Some(action),
            Err(answer) => return Ok(answer),
        }
    }

    if let (Some(target), Some((records, body_values, validated, expected))) = (&target, write) {
        let attempt = attempt_tag(idempotency_key);
        let (version, replayed) = match records
            .save(&target.id, &body_values, expected, Some(&attempt))
            .await
        {
            Ok(written) => (Some(written.version), false),
            Err(error) if error.code == StorageErrorCode::Conflict => {
                let current = error.current.as_deref();
                if !same_write(
                    current,
                    expected,
                    &resolved.context.actor.id,
                    &validated,
                    &attempt,
                ) {
                    return Err(conflict(&scope, value, current, expected).await);
                }
                (current.map(|c| c.version), true)
            }
            Err(error) => return Err(storage_failure(&error, form)),
        };
        tracing::info!(trace_id, feature = %panel.feature, form = form_id, version, replayed, "eachform.submit.record_written");
        trail.record = Some((target.collection.clone(), target.id.clone(), version));
        let outcome = if replayed { "replayed" } else { "written" };
        audit_submit(inner, trail, trace_id, outcome, None).await;
    }
    finish(&scope, value, prepared).await
}

/// The submit route handler. Never fails: refusals are `application/problem+json`.
pub(crate) async fn handle_submit_request<H: Send + Sync>(
    inner: &Inner<H>,
    request: &http::Request<Bytes>,
    resolver: &dyn ResolveContext<H>,
) -> Response<Bytes> {
    let trace_id = inner.ids.trace_id();
    let mut trail = SubmitTrail::default();
    match submit(inner, request, resolver, &trace_id, &mut trail).await {
        Ok(response) => response,
        Err(error) => {
            refuse(
                inner,
                &trail,
                &trace_id,
                &error,
                "eachform.submit.request_failed",
            )
            .await
        }
    }
}
