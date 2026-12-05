//! `POST /v1/resolve-slot`: the panels installed for a slot, with static withholding and slot
//! binding substitution.

use std::time::Instant;

use eachform_protocol::{
    Binding, DataRequest, DataRequestTemplate, Document, Expression, Literal, ResolvedPanel,
    SlotRequest, SlotResolution, decode, semver,
};
use hyper::{Response, StatusCode};
use serde_json::{Map, Value};
use tracing::{debug, info, warn};

use super::{ResponseBody, elapsed_ms, error, json};
use crate::api::{Runtime, Serving};
use crate::installations::{Installation, Installations, LoadedPanel};

/// Most panels in one `slot-resolution`: the schema's `maxItems` for `panels`
/// (`protocol/schemas/slot-resolution.schema.json`; a test pins the two together).
const MAX_PANELS: usize = 16;

/// Largest serialized `slot-resolution`: the protocol's pre-parse limit, less room for the
/// envelope (generation and trace id).
const MAX_RESOLUTION_BYTES: usize = Document::SlotResolution.limits().max_bytes - 1024;

impl Runtime {
    pub(super) fn resolve_slot(
        &self,
        installations: &Installations,
        body: &[u8],
    ) -> Response<ResponseBody> {
        let started = Instant::now();
        let request: SlotRequest = match decode(body) {
            Ok(request) => request,
            Err(invalid) => {
                debug!(stage = %invalid.stage(), "slot request rejected");
                return error(StatusCode::BAD_REQUEST, "invalid_slot_request");
            }
        };
        let trace_id = request.context.trace_id.clone();
        let rejected = |code: &'static str| {
            info!(%trace_id, slot = %request.slot, reason = code, "slot request rejected");
            error(StatusCode::BAD_REQUEST, code)
        };
        if request.context.app_id != installations.app_id()
            || request.context.environment != installations.environment()
        {
            return rejected("context_mismatch");
        }
        let Some(slot) = installations.slot(&request.slot) else {
            return rejected("unknown_slot");
        };
        if slot.version != request.slot_version {
            return rejected("slot_version_mismatch");
        }
        let slot_context = Value::Object(request.slot_context.clone());
        if installations
            .validate(&slot.context, &slot_context)
            .is_err()
        {
            return rejected("invalid_slot_context");
        }

        let kill_switch = self.kill_switch();
        let tenant = &request.context.tenant_id;
        let mut panels: Vec<ResolvedPanel> = if kill_switch.denies_everything() {
            Vec::new()
        } else {
            installations
                .installations(tenant)
                .iter()
                .filter(|install| !kill_switch.disables(tenant, install))
                .filter_map(|install| {
                    panel_for(installations, install, &request, &slot.permissions)
                })
                .collect()
        };
        if panels.len() > MAX_PANELS {
            warn!(
                %trace_id,
                slot = %request.slot,
                installed = panels.len(),
                "more panels than a slot resolution may carry; keeping the first by feature id"
            );
            panels.truncate(MAX_PANELS);
        }
        // Phase 2 panels carry collection declarations, so sixteen of them could exceed the
        // receiver's byte limit; keep the first that fit, like the panel cap.
        let fitting = fitting_panels(&panels, MAX_RESOLUTION_BYTES);
        if fitting < panels.len() {
            warn!(
                %trace_id,
                slot = %request.slot,
                installed = panels.len(),
                kept = fitting,
                "panels exceed the slot resolution byte limit; keeping the first by feature id"
            );
            panels.truncate(fitting);
        }
        info!(
            %trace_id,
            slot = %request.slot,
            generation = installations.generation(),
            panels = panels.len(),
            elapsed_ms = elapsed_ms(started),
            "slot resolved"
        );
        let resolution = SlotResolution {
            generation: installations.generation(),
            trace_id,
            panels,
        };
        json(StatusCode::OK, &resolution)
    }
}

/// Managed mode without a servable generation: a valid slot request resolves to no panels.
pub(super) fn slot_without_state(serving: &Serving, body: &[u8]) -> Response<ResponseBody> {
    let request: SlotRequest = match decode(body) {
        Ok(request) => request,
        Err(_) => return error(StatusCode::BAD_REQUEST, "invalid_slot_request"),
    };
    let generation = match serving {
        Serving::Expired(active) => active.installations().generation(),
        _ => 0,
    };
    warn!(
        trace_id = %request.context.trace_id,
        slot = %request.slot,
        generation,
        expired = matches!(serving, Serving::Expired(_)),
        "slot resolves to nothing: no servable snapshot"
    );
    json(
        StatusCode::OK,
        &SlotResolution {
            generation,
            trace_id: request.context.trace_id,
            panels: Vec::new(),
        },
    )
}

/// How many of `panels`, from the first, fit in `max_bytes` of serialized resolution.
fn fitting_panels(panels: &[ResolvedPanel], max_bytes: usize) -> usize {
    let mut total = 0_usize;
    for (index, panel) in panels.iter().enumerate() {
        // A panel that cannot be serialized cannot be sent either.
        let size = serde_json::to_vec(panel).map_or(usize::MAX, |bytes| bytes.len() + 1);
        total = total.saturating_add(size);
        if total > max_bytes {
            return index;
        }
    }
    panels.len()
}

/// The feature's panel for the requested slot, or `None` if it has none or must be withheld:
///
/// - its manifest's slot range does not admit the version, or the installation lacks a
///   permission the slot needs;
/// - an action a form or button triggers is not admitted by `requires.actions`, is not in the
///   contract, or needs a permission the installation lacks;
/// - a collection the panel reads or saves is not granted (declared by the feature's storage and
///   listed in the installation's `collections`), so a resolution carries only granted
///   collections;
/// - a data resource is not in `requires.resources`, needs a permission the installation lacks,
///   or its substituted input does not match the resource's input schema;
/// - a record source's or `saveRecord`'s substituted id is not a record id (also when the slot
///   value is missing or `null`).
///
/// The panel is built by [`LoadedPanel::resolve`](crate::installations::LoadedPanel::resolve),
/// the same function whose output was validated as a protocol `slot-resolution` at load.
fn panel_for(
    installations: &Installations,
    install: &Installation,
    request: &SlotRequest,
    slot_permissions: &[String],
) -> Option<ResolvedPanel> {
    let panel = install.panel(&request.slot)?;
    let feature = install.feature_id();
    let withheld = |reason: &str| {
        warn!(
            trace_id = %request.context.trace_id,
            slot = %request.slot,
            feature,
            reason,
            "panel withheld"
        );
        None
    };
    let manifest = install.manifest();
    let admits = manifest
        .requires
        .slots
        .get(&request.slot)
        .is_some_and(|range| semver::satisfies(range, &request.slot_version));
    if !admits {
        return withheld("slot version not admitted by the manifest");
    }
    if !slot_permissions
        .iter()
        .all(|p| install.grants().contains(p))
    {
        return withheld("slot permission not granted");
    }
    match build_panel(installations, install, panel, &request.slot_context) {
        Ok(panel) => Some(panel),
        Err(reason) => withheld(reason),
    }
}

/// The withholding checks that do not depend on a request's context (see [`panel_for`]):
/// actions, collections and resources admitted, declared and granted.
pub(super) fn static_withhold_reason(
    installations: &Installations,
    install: &Installation,
    panel: &LoadedPanel,
) -> Result<(), &'static str> {
    let manifest = install.manifest();
    let granted = |permissions: &[String]| permissions.iter().all(|p| install.grants().contains(p));
    for name in panel.actions.keys() {
        let Some(action) = installations.action(name) else {
            return Err("action not in the contract");
        };
        let admitted = manifest
            .requires
            .actions
            .get(name)
            .is_some_and(|range| semver::satisfies(range, &action.version));
        if !admitted {
            return Err("action not admitted by requires.actions");
        }
        if !granted(&action.permissions) {
            return Err("action permission not granted");
        }
    }
    if !panel
        .collections
        .keys()
        .all(|name| install.collection_granted(name))
    {
        return Err("collection not granted");
    }
    let operations_granted = panel.operations.iter().all(|(name, operations)| {
        operations
            .iter()
            .all(|operation| install.operation_granted(name, *operation))
    });
    if !operations_granted {
        return Err("collection operation not granted");
    }
    for template in panel.tree.data.values() {
        if !manifest.requires.resources.contains_key(&template.resource) {
            return Err("resource not in requires.resources");
        }
        let Some(resource) = installations.resource(&template.resource) else {
            return Err("resource not in the contract");
        };
        if !granted(&resource.permissions) {
            return Err("resource permission not granted");
        }
    }
    Ok(())
}

/// A slot or page panel as served for one request: the static checks, then each resource input
/// and record id substituted from `context` (the slot or page route context, read through
/// `slot.*` bindings) and checked.
pub(super) fn build_panel(
    installations: &Installations,
    install: &Installation,
    panel: &LoadedPanel,
    context: &Map<String, Value>,
) -> Result<ResolvedPanel, &'static str> {
    static_withhold_reason(installations, install, panel)?;
    panel.resolve(
        install.feature_id(),
        |template| {
            let Some(resource) = installations.resource(&template.resource) else {
                return Err("resource not in the contract");
            };
            let input = Value::Object(substitute_slot_bindings(template, context).input);
            if installations.validate(&resource.input, &input).is_err() {
                return Err("resource input does not match its schema");
            }
            match input {
                Value::Object(input) => Ok(input),
                _ => Err("resource input is not an object"),
            }
        },
        |id| match expression_value(id, context) {
            Value::String(id) if is_record_id(&id) => Ok(id),
            _ => Err("record id does not match the record id pattern"),
        },
        |expression| match expression_value(expression, context) {
            Value::String(value) if value.chars().count() <= MAX_SCALAR_CHARS => {
                Ok(Value::String(value))
            }
            value @ (Value::Bool(_) | Value::Number(_)) => Ok(value),
            _ => Err("query or create value is not a string, number or boolean"),
        },
    )
}

/// Longest string a query `where` or `createRecord` `set` value may hold (`slot-resolution`
/// `scalarValue`).
const MAX_SCALAR_CHARS: usize = 500;

/// Whether `id` is a protocol record id (`^[A-Za-z0-9_-]{1,64}$`).
fn is_record_id(id: &str) -> bool {
    (1..=64).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// A literal, or a `slot.*` binding looked up in the slot context (missing gives `null`).
fn expression_value(expression: &Expression, slot_context: &Map<String, Value>) -> Value {
    match expression {
        Expression::Bind(Binding { bind }) => slot_value(bind, slot_context),
        Expression::Literal(literal) => literal_value(literal),
        // The schema admits no computation in inputs, ids or query values.
        Expression::Compute(_) => Value::Null,
    }
}

/// The resource call of a UI tree data template, with its `{"bind": "slot.<field>…"}` inputs
/// looked up in `slot_context` (`protocol/README.md`, "UI trees"): each segment reads an object
/// member, and a missing member or a non-object on the way gives `null`. The `ui-tree` schema
/// admits only literals and `slot.*` bindings here.
fn substitute_slot_bindings(
    template: &DataRequestTemplate,
    slot_context: &Map<String, Value>,
) -> DataRequest {
    let input = template
        .input
        .iter()
        .map(|(field, expression)| {
            let value = match expression {
                Expression::Bind(Binding { bind }) => slot_value(bind, slot_context),
                Expression::Literal(literal) => literal_value(literal),
                // The schema admits no computation in resource inputs.
                Expression::Compute(_) => Value::Null,
            };
            (field.clone(), value)
        })
        .collect();
    DataRequest {
        resource: template.resource.clone(),
        input,
    }
}

fn slot_value(path: &str, slot_context: &Map<String, Value>) -> Value {
    let Some(path) = path.strip_prefix("slot.") else {
        return Value::Null;
    };
    let mut segments = path.split('.');
    let mut current = segments.next().and_then(|key| slot_context.get(key));
    for key in segments {
        current = current.and_then(|value| value.as_object()?.get(key));
    }
    current.cloned().unwrap_or(Value::Null)
}

fn literal_value(literal: &Literal) -> Value {
    match literal {
        Literal::Null => Value::Null,
        Literal::Bool(value) => Value::Bool(*value),
        Literal::Number(value) => Value::Number(value.clone()),
        Literal::String(value) => Value::String(value.clone()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn substitutes_slot_bindings() {
        let template: DataRequestTemplate = serde_json::from_value(serde_json::json!({
            "resource": "jobs.get",
            "input": {
                "jobId": { "bind": "slot.jobId" },
                "deep": { "bind": "slot.a.b" },
                "throughArray": { "bind": "slot.list.length" },
                "missing": { "bind": "slot.nope" },
                "lit": 3,
                "text": "x",
                "none": null
            }
        }))
        .unwrap();
        let context = serde_json::json!({ "jobId": "job_123", "a": { "b": true }, "list": [1] });
        let call = substitute_slot_bindings(&template, context.as_object().unwrap());
        assert_eq!(call.resource, "jobs.get");
        assert_eq!(
            Value::Object(call.input),
            serde_json::json!({
                "jobId": "job_123",
                "deep": true,
                "throughArray": null,
                "missing": null,
                "lit": 3,
                "text": "x",
                "none": null
            })
        );
    }

    #[test]
    fn max_panels_is_the_schema_bound() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../protocol/schemas/slot-resolution.schema.json");
        let schema: Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        assert_eq!(
            schema["properties"]["panels"]["maxItems"],
            serde_json::json!(MAX_PANELS)
        );
    }
}
