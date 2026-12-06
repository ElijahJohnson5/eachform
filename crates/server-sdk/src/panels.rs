//! Panels of a slot resolution: each panel's resource calls are checked against the slot's
//! allowlists and the registry, then made with the host's own authorization and resolver,
//! input and output validated. A panel any of whose calls is refused, fails, finds nothing or
//! returns invalid output is dropped (and logged under its diagnostic id), never the page.
//!
//! Feature records, queries, record forms and movable boards need storage, and `now.today`
//! needs the request day: both are later work (DF-5), so such panels are dropped here.

use std::sync::atomic::{AtomicBool, Ordering};

use serde_json::{Map, Value, json};
use tokio::sync::Semaphore;

use crate::context::TrustedContext;
use crate::effects::{BoxFuture, Either, join_all, race};
use crate::json::{MAX_JSON_DEPTH, to_json_data};
use crate::registry::RegisteredSlot;
use crate::resource::{Authorization, ResourceCall};
use crate::server::Inner;

const RESOURCE_TIMEOUT_MS: u64 = 2000;
const MAX_RESOURCE_CALLS: usize = 32;
const MAX_CONCURRENT_RESOURCE_CALLS: usize = 8;

/// One request's view for its panels.
pub(crate) struct Scope<'a, H> {
    pub(crate) inner: &'a Inner<H>,
    pub(crate) slot: &'a RegisteredSlot<H>,
    pub(crate) context: &'a TrustedContext,
    pub(crate) host: &'a H,
    pub(crate) trace_id: &'a str,
}

/// Why a panel is dropped, and what it concerns.
#[derive(Debug)]
struct Dropped {
    reason: &'static str,
    subject: String,
}

fn dropped(reason: &'static str, subject: impl Into<String>) -> Dropped {
    Dropped {
        reason,
        subject: subject.into(),
    }
}

/// A checked resource call: data key, resource and input.
struct Call {
    key: String,
    resource: String,
    input: Value,
}

/// Whether a (validated) tree reads `now.today` anywhere.
fn binds_today(value: &Value) -> bool {
    match value {
        Value::Array(items) => items.iter().any(binds_today),
        Value::Object(members) => {
            members.get("bind").and_then(Value::as_str) == Some("now.today")
                || members.values().any(binds_today)
        }
        _ => false,
    }
}

fn uses_storage(panel: &Value) -> bool {
    let has_members = |key: &str| panel[key].as_object().is_some_and(|m| !m.is_empty());
    let record_forms = panel["forms"].as_object().is_some_and(|forms| {
        forms.values().any(|form| {
            form.get("saveRecord").is_some()
                || form.get("createRecord").is_some()
                || form["steps"]
                    .as_array()
                    .is_some_and(|steps| steps.iter().any(|s| s.get("transition").is_some()))
        })
    });
    has_members("collections") || record_forms
}

fn check_panel<H>(scope: &Scope<'_, H>, panel: &Value) -> Result<Vec<Call>, Dropped> {
    let registry = &scope.inner.registry;
    for (name, resolved) in panel["actions"].as_object().into_iter().flatten() {
        if !scope.slot.actions.contains(name) {
            return Err(dropped("action_not_allowed_in_slot", name.clone()));
        }
        let Some(action) = registry.action(name) else {
            return Err(dropped("unknown_action", name.clone()));
        };
        if resolved["version"].as_str() != Some(action.version.as_str()) {
            return Err(dropped("action_version_mismatch", name.clone()));
        }
    }
    let mut calls = Vec::new();
    for (key, request) in panel["data"].as_object().into_iter().flatten() {
        if request.get("record").is_some() || request.get("query").is_some() {
            return Err(dropped("storage_not_configured", key.clone()));
        }
        let resource = request["resource"].as_str().unwrap_or_default();
        if !scope.slot.resources.iter().any(|r| r == resource) {
            return Err(dropped("resource_not_allowed_in_slot", resource));
        }
        if registry.resource(resource).is_none() {
            return Err(dropped("unknown_resource", resource));
        }
        calls.push(Call {
            key: key.clone(),
            resource: resource.to_owned(),
            input: request["input"].clone(),
        });
    }
    if uses_storage(panel) {
        return Err(dropped("storage_not_configured", ""));
    }
    if binds_today(&panel["tree"]["root"]) {
        return Err(dropped("request_day_unsupported", ""));
    }
    Ok(calls)
}

async fn call_resource<H>(
    scope: &Scope<'_, H>,
    feature: &str,
    call: &Call,
) -> Result<Value, Dropped> {
    let name = call.resource.as_str();
    let resource = scope
        .inner
        .registry
        .resource(name)
        .ok_or_else(|| dropped("unknown_resource", name))?;
    let input = to_json_data(&call.input, MAX_JSON_DEPTH)
        .map_err(|_| dropped("invalid_resource_input", name))?;
    if resource.input.check(&input).is_some() {
        return Err(dropped("invalid_resource_input", name));
    }
    let args = ResourceCall {
        context: scope.context,
        host: scope.host,
        input: &input,
        feature,
        slot: &scope.slot.name,
        trace_id: scope.trace_id,
    };
    let work = async {
        match resource.handler.authorize(&args).await {
            Err(_) => return Err(dropped("authorize_failed", name)),
            Ok(Authorization::Deny) => return Err(dropped("unauthorized", name)),
            Ok(Authorization::Allow) => {}
        }
        resource
            .handler
            .resolve(&args)
            .await
            .map_err(|_| dropped("resolve_failed", name))
    };
    let clock = &scope.inner.clock;
    let deadline = clock.deadline_ms() + RESOURCE_TIMEOUT_MS;
    let value = match race(clock.sleep_until(deadline), work).await {
        Either::Left(()) => return Err(dropped("resource_timeout", name)),
        Either::Right(result) => result?,
    };
    let Some(value) = value.filter(|v| !v.is_null()) else {
        return Err(dropped("not_found", name));
    };
    let output = to_json_data(&value, MAX_JSON_DEPTH)
        .map_err(|_| dropped("invalid_resource_output", name))?;
    if !output.is_object() || resource.output.check(&output).is_some() {
        return Err(dropped("invalid_resource_output", name));
    }
    Ok(output)
}

fn log_drop(scope: &Scope<'_, impl Sized>, panel: &Value, diagnostic_id: &str, why: &Dropped) {
    tracing::warn!(
        trace_id = scope.trace_id,
        diagnostic_id,
        slot = %scope.slot.name,
        feature = panel["feature"].as_str().unwrap_or_default(),
        panel_id = panel["panelId"].as_str().unwrap_or_default(),
        reason = why.reason,
        subject = %why.subject,
        "eachform.slot.panel_dropped"
    );
}

async fn run_panel<H: Sync>(
    scope: &Scope<'_, H>,
    limiter: &Semaphore,
    panel: &Value,
    calls: Vec<Call>,
    diagnostic_id: String,
) -> Option<Value> {
    let feature = panel["feature"].as_str().unwrap_or_default();
    let failed = AtomicBool::new(false);
    let futures: Vec<BoxFuture<'_, Result<(String, Value), Dropped>>> = calls
        .iter()
        .map(|call| -> BoxFuture<'_, Result<(String, Value), Dropped>> {
            let failed = &failed;
            Box::pin(async move {
                let _permit = limiter
                    .acquire()
                    .await
                    .map_err(|_| dropped("resolve_failed", "limiter closed"))?;
                if failed.load(Ordering::Relaxed) {
                    return Err(dropped("resolve_failed", "panel dropped"));
                }
                let result = call_resource(scope, feature, call).await;
                if result.is_err() {
                    failed.store(true, Ordering::Relaxed);
                }
                result.map(|value| (call.key.clone(), value))
            })
        })
        .collect();
    let mut data = Map::new();
    for result in join_all(futures).await {
        match result {
            Ok((key, value)) => {
                data.insert(key, value);
            }
            Err(why) => {
                log_drop(scope, panel, &diagnostic_id, &why);
                return None;
            }
        }
    }
    tracing::info!(trace_id = scope.trace_id, diagnostic_id, slot = %scope.slot.name, feature, "eachform.slot.panel_served");
    Some(json!({
        "feature": panel["feature"],
        "panelId": panel["panelId"],
        "diagnosticId": diagnostic_id,
        "tree": panel["tree"],
        "data": data,
    }))
}

/// The panels to serve, in the resolution's order.
pub(crate) async fn resolve_panels<H: Sync>(scope: &Scope<'_, H>, panels: &[Value]) -> Vec<Value> {
    let mut remaining = MAX_RESOURCE_CALLS;
    let mut plans = Vec::new();
    for panel in panels {
        let diagnostic_id = scope.inner.ids.diagnostic_id();
        let checked = check_panel(scope, panel).and_then(|calls| {
            if calls.len() > remaining {
                return Err(dropped(
                    "resource_budget_exceeded",
                    format!("{} calls, {remaining} left in this request", calls.len()),
                ));
            }
            remaining -= calls.len();
            Ok(calls)
        });
        match checked {
            Ok(calls) => plans.push((panel, calls, diagnostic_id)),
            Err(why) => log_drop(scope, panel, &diagnostic_id, &why),
        }
    }
    let limiter = Semaphore::new(MAX_CONCURRENT_RESOURCE_CALLS);
    let futures: Vec<BoxFuture<'_, Option<Value>>> = plans
        .into_iter()
        .map(|(panel, calls, id)| -> BoxFuture<'_, Option<Value>> {
            Box::pin(run_panel(scope, &limiter, panel, calls, id))
        })
        .collect();
    join_all(futures).await.into_iter().flatten().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn today_bindings() {
        assert!(binds_today(
            &json!({"type": "text", "value": {"bind": "now.today"}})
        ));
        assert!(!binds_today(
            &json!({"type": "text", "value": {"bind": "slot.jobId"}})
        ));
    }
}
