//! The Console as an Eachform host (DF-1 spike; plan §4.1, `docs/dogfood/spike.md`): its trusted
//! context and its one slot, resolved through its own runtime. What DF-3's `crates/server-sdk`
//! will own; here by hand to prove the pieces in Laravel Rust first.
//!
//! - **Trusted context** comes from the session's user and their membership only: `tenantId` is
//!   the organization's UUID, the actor is the user id with the membership role. The path names
//!   which of the user's organizations; a non-member gets the uniform 404 (`web::member`).
//! - **Fail closed**: any runtime failure (unreachable, timeout, status, bad MAC, invalid
//!   document, wrong trace id) is `unavailable`, and the page renders the slot's default.
//! - **Spike limit**: the Console registers no resources, actions or collections yet, so a panel
//!   that asks for data or writes is dropped, as the TS SDK drops a panel whose calls it cannot
//!   serve.

use std::collections::BTreeMap;

use eachform_protocol::{
    Actor, Document, HostContext, PROTOCOL_VERSION, ResolvedPanel, SlotPanel, SlotRequest, SlotResolution,
    SlotResponse, canonical_json, check_limits, decode, validate_value,
};
use serde_json::{Map, Value};

use crate::actions::access::Member;
use crate::config::console_features::ConsoleFeatures;
use crate::services::console_runtime::{self, ConsoleRuntime, RuntimeFailure};

/// A browser-facing failure: the code goes to the browser, `log` only to the server log.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostError {
    pub code: &'static str,
    pub log: String,
}

impl HostError {
    pub fn new(code: &'static str, log: impl Into<String>) -> Self {
        Self { code, log: log.into() }
    }

    /// The HTTP status of the code, as in the TS SDK's `ROUTE_STATUS`.
    pub fn status(&self) -> u16 {
        match self.code {
            "method_not_allowed" => 405,
            "forbidden" => 403,
            "unsupported_media_type" => 415,
            "payload_too_large" => 413,
            "bad_request" => 400,
            "unknown_slot" | "not_found" => 404,
            "unauthenticated" => 401,
            "unavailable" => 503,
            _ => 500,
        }
    }
}

/// Tenant and actor, from the session's membership only. Never from the body.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Trusted {
    pub tenant_id: String,
    pub actor: Actor,
}

pub fn trusted(member: &Member) -> Trusted {
    let role = serde_json::to_value(member.role)
        .ok()
        .and_then(|value| value.as_str().map(str::to_owned))
        .unwrap_or_else(|| "viewer".to_owned());
    Trusted {
        tenant_id: member.organization_id.to_string(),
        actor: Actor {
            id: member.user_id.to_string(),
            roles: vec![role],
        },
    }
}

/// The slots the Console registers: name, contract version and the context check.
pub const SLOTS: [(&str, &str); 1] = [("feature.details.sidebar", "1.0.0")];

/// The browser's `{ slot, slotContext }` (not a protocol document), already strictly parsed.
pub fn browser_slot_request(body: &Value) -> Result<(String, Map<String, Value>), HostError> {
    let bad = |why: &str| HostError::new("bad_request", format!("body {why}"));
    let object = body.as_object().ok_or_else(|| bad("is not an object"))?;
    if object.len() != 2 {
        return Err(bad("must have exactly slot and slotContext"));
    }
    let slot = object.get("slot").and_then(Value::as_str).ok_or_else(|| bad("slot"))?;
    let context = object
        .get("slotContext")
        .and_then(Value::as_object)
        .ok_or_else(|| bad("slotContext"))?;
    Ok((slot.to_owned(), context.clone()))
}

/// The registered slot's version, after checking the context hint against its schema
/// (`slot.feature.details.sidebar.context`: exactly `{ feature: string(1..=128) }`).
pub fn look_up_slot(slot: &str, context: &Map<String, Value>) -> Result<&'static str, HostError> {
    let (_, version) = SLOTS
        .iter()
        .find(|(name, _)| *name == slot)
        .ok_or_else(|| HostError::new("unknown_slot", format!("slot {slot} is not registered")))?;
    let feature = context.get("feature").and_then(Value::as_str);
    let fits = context.len() == 1 && feature.is_some_and(|f| (1..=128).contains(&f.chars().count()));
    if !fits {
        return Err(HostError::new(
            "bad_request",
            "slotContext does not match the slot's schema",
        ));
    }
    Ok(version)
}

/// The panels of `slot` for this tenant and actor, from the runtime, fail closed.
pub async fn resolve_slot(
    config: &ConsoleFeatures,
    runtime: &ConsoleRuntime,
    trusted: &Trusted,
    slot: &str,
    version: &str,
    slot_context: Map<String, Value>,
) -> Result<SlotResponse, HostError> {
    let trace_id = console_runtime::random_hex32();
    let request = SlotRequest {
        protocol: PROTOCOL_VERSION,
        slot: slot.to_owned(),
        slot_version: version.to_owned(),
        context: HostContext {
            app_id: config.app_id.clone(),
            environment: config.environment.clone(),
            tenant_id: trusted.tenant_id.clone(),
            actor: trusted.actor.clone(),
            trace_id: trace_id.clone(),
        },
        slot_context,
    };
    let bytes = encode_slot_request(&request).map_err(|why| HostError::new("internal", why))?;
    let limit = Document::SlotResolution.limits().max_bytes;
    let body = runtime
        .post_signed("/v1/resolve-slot", bytes, limit)
        .await
        .map_err(|failure| HostError::new("unavailable", format!("resolve-slot {}", describe(&failure))))?;
    let resolution: SlotResolution =
        decode(&body).map_err(|error| HostError::new("unavailable", format!("slot-resolution {error}")))?;
    if resolution.trace_id != trace_id {
        return Err(HostError::new("unavailable", "slot-resolution traceId does not match"));
    }
    let total = resolution.panels.len();
    let panels: Vec<SlotPanel> = resolution.panels.into_iter().filter_map(static_panel).collect();
    if panels.len() < total {
        tracing::info!(
            target: "eachform.console",
            slot,
            dropped = total - panels.len(),
            "panels that need host data were dropped (the spike Console serves none)"
        );
    }
    let response = SlotResponse { panels };
    let value = serde_json::to_value(&response).map_err(|error| HostError::new("internal", error.to_string()))?;
    validate_value(Document::SlotResponse, &value)
        .map_err(|error| HostError::new("internal", format!("slot-response invalid: {error}")))?;
    Ok(response)
}

fn encode_slot_request(request: &SlotRequest) -> Result<Vec<u8>, String> {
    let value = serde_json::to_value(request).map_err(|error| error.to_string())?;
    validate_value(Document::SlotRequest, &value).map_err(|error| format!("slot-request invalid: {error}"))?;
    let bytes = canonical_json(&value).map_err(|error| error.to_string())?;
    check_limits(&bytes, Document::SlotRequest.limits()).map_err(|error| error.to_string())?;
    Ok(bytes)
}

/// A panel that reads and writes nothing, as the browser gets it; `None` for any other.
fn static_panel(panel: ResolvedPanel) -> Option<SlotPanel> {
    let reads_or_writes = !(panel.data.is_empty()
        && panel.records.is_empty()
        && panel.queries.is_empty()
        && panel.collections.is_empty()
        && panel.forms.is_empty()
        && panel.actions.is_empty());
    (!reads_or_writes).then(|| SlotPanel {
        feature: panel.feature,
        panel_id: panel.panel_id,
        diagnostic_id: console_runtime::random_hex32(),
        tree: panel.tree,
        data: BTreeMap::new(),
        boards: None,
        now: None,
    })
}

fn describe(failure: &RuntimeFailure) -> String {
    match failure {
        RuntimeFailure::Timeout => "timeout".to_owned(),
        RuntimeFailure::Unreachable(detail) => format!("unreachable: {detail}"),
        RuntimeFailure::Status(status) => format!("http_status {status}"),
        RuntimeFailure::TooLarge => "response_too_large".to_owned(),
        RuntimeFailure::Unauthenticated => "unauthenticated_response".to_owned(),
    }
}
