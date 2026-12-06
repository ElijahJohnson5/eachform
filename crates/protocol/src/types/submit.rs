//! Submit route and actions.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::WireDocument;
use super::slots::SlotPanel;
use crate::documents::Document;

/// Body of the same-origin submit route (browser → host SDK).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum SubmitRequest {
    /// A form submit.
    Form(FormSubmission),
    /// A button press.
    Button(ButtonPress),
}

impl WireDocument for SubmitRequest {
    const DOCUMENT: Document = Document::SubmitRequest;
}

/// A form submit.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FormSubmission {
    /// Slot name.
    pub slot: String,
    /// Slot context the panel was rendered with (a hint).
    pub slot_context: Map<String, Value>,
    /// Feature ID.
    pub feature: String,
    /// Panel ID within the feature.
    pub panel_id: String,
    /// Form id.
    pub form_id: String,
    /// Submitted values by field name: strings, numbers and booleans.
    pub values: BTreeMap<String, Value>,
    /// Version of the record the form showed; `Some(None)` (`null`) creates it. Absent when the
    /// form has no `saveRecord`.
    #[serde(default, skip_serializing_if = "Option::is_none", with = "nullable")]
    pub expected_version: Option<Option<u64>>,
    /// Per-attempt idempotency key.
    pub idempotency_key: String,
}

/// Body of the same-origin page submit route (browser → host SDK): a form of a feature page.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PageSubmitRequest {
    /// Page surface name.
    pub surface: String,
    /// Page slug.
    pub slug: String,
    /// Route context the page was rendered with (a hint).
    pub page_context: Map<String, Value>,
    /// Feature ID.
    pub feature: String,
    /// Page ID within the feature.
    pub page_id: String,
    /// Form id.
    pub form_id: String,
    /// Submitted values by field name: strings, numbers and booleans.
    pub values: BTreeMap<String, Value>,
    /// Version of the record the form showed; absent for a form that creates a record.
    #[serde(default, skip_serializing_if = "Option::is_none", with = "nullable")]
    pub expected_version: Option<Option<u64>>,
    /// Per-attempt idempotency key.
    pub idempotency_key: String,
    /// A board move (ADR-0038): the card's record and the column it goes to.
    #[serde(default, rename = "move", skip_serializing_if = "Option::is_none")]
    pub board_move: Option<BoardMoveRequest>,
}

/// A board move of a page submit (ADR-0038).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BoardMoveRequest {
    /// The card's record id (a hint the host SDK checks against the board it re-resolves).
    pub record: String,
    /// The column value it goes to.
    pub to: String,
}

impl WireDocument for PageSubmitRequest {
    const DOCUMENT: Document = Document::PageSubmitRequest;
}

/// A button press.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ButtonPress {
    /// Slot name.
    pub slot: String,
    /// Slot context the panel was rendered with (a hint).
    pub slot_context: Map<String, Value>,
    /// Feature ID.
    pub feature: String,
    /// Panel ID within the feature.
    pub panel_id: String,
    /// Button id.
    pub button_id: String,
    /// Per-attempt idempotency key.
    pub idempotency_key: String,
}

/// Distinguishes an absent member (`None`) from an explicit `null` (`Some(None)`).
mod nullable {
    use serde::{Deserialize, Deserializer, Serialize, Serializer};

    pub(super) fn serialize<T: Serialize, S: Serializer>(
        value: &Option<Option<T>>,
        serializer: S,
    ) -> Result<S::Ok, S::Error> {
        match value {
            Some(inner) => inner.serialize(serializer),
            None => serializer.serialize_none(),
        }
    }

    pub(super) fn deserialize<'de, T: Deserialize<'de>, D: Deserializer<'de>>(
        deserializer: D,
    ) -> Result<Option<Option<T>>, D::Error> {
        Option::<T>::deserialize(deserializer).map(Some)
    }
}

/// `200` body of the submit route.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SubmitResponse {
    /// The refreshed panel, or `None` (`null`) when it no longer renders.
    pub panel: Option<SlotPanel>,
    /// A form's action sequence: every step, all succeeded (ADR-0018).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub steps: Option<Vec<crate::sequence::StepOutcome>>,
}

impl WireDocument for SubmitResponse {
    const DOCUMENT: Document = Document::SubmitResponse;
}

/// Non-`200` body of the submit route (RFC 9457 problem details).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SubmitProblem {
    /// Problem type URI, usually `about:blank`.
    #[serde(rename = "type")]
    pub kind: String,
    /// Short summary.
    pub title: String,
    /// HTTP status.
    pub status: u16,
    /// Explanation for the user.
    pub detail: String,
    /// Stable code.
    pub code: String,
    /// W3C trace-id.
    pub trace_id: String,
    /// Correlation ID for support.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diagnostic_id: Option<String>,
    /// The refreshed panel; `Some(None)` is an explicit `null`.
    #[serde(default, skip_serializing_if = "Option::is_none", with = "nullable")]
    pub panel: Option<Option<SlotPanel>>,
    /// With `version_conflict`: the stored record; `Some(None)` when it was deleted.
    #[serde(default, skip_serializing_if = "Option::is_none", with = "nullable")]
    pub current: Option<Option<CurrentRecord>>,
    /// With `invalid_values`: per-field errors.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub errors: Option<Vec<FieldError>>,
    /// With `action_blocked`: the guard denials.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasons: Option<Vec<BlockReason>>,
    /// With `sequence_incomplete`: `partial` or `unresolved` (ADR-0018).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<String>,
    /// With `sequence_incomplete`: each step's outcome.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub steps: Option<Vec<crate::sequence::StepOutcome>>,
}

impl WireDocument for SubmitProblem {
    const DOCUMENT: Document = Document::SubmitProblem;
}

/// A record as stored now.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CurrentRecord {
    /// Stored version.
    pub version: u64,
    /// Stored body.
    pub value: Map<String, Value>,
}

/// Why one submitted field was refused.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FieldError {
    /// Field name.
    pub field: String,
    /// Plain-text message.
    pub message: String,
}

/// One guard denial in a submit problem.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BlockReason {
    /// Feature whose guard denied.
    pub feature: String,
    /// Reason code.
    pub code: String,
    /// Plain-text message.
    pub message: String,
}

/// One host action invocation, as reported to the host's `onAudit` callback.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ActionAuditEvent {
    /// Application ID.
    pub app_id: String,
    /// Environment name.
    pub environment: String,
    /// External tenant ID.
    pub tenant_id: String,
    /// Acting user ID.
    pub actor_id: String,
    /// Action name.
    pub action: String,
    /// Action contract version.
    pub action_version: String,
    /// The panel control that invoked it; absent when host code called the action.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trigger: Option<ActionTrigger>,
    /// Digest of the canonical input.
    pub input_digest: String,
    /// Idempotency key.
    pub idempotency_key: String,
    /// Outcome.
    pub outcome: ActionOutcome,
    /// Problem code of a refused or failed call.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    /// W3C trace-id.
    pub trace_id: String,
    /// When the call finished (RFC 3339, milliseconds, UTC).
    pub at: String,
    /// Milliseconds from receiving the call to its outcome.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    /// Server log entry of a failure.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diagnostic_id: Option<String>,
}

impl WireDocument for ActionAuditEvent {
    const DOCUMENT: Document = Document::ActionAuditEvent;
}

/// The panel control that invoked an action.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ActionTrigger {
    /// Feature ID.
    pub feature: String,
    /// Slot name.
    pub slot: String,
    /// Panel ID.
    pub panel_id: String,
    /// Form or button.
    pub kind: TriggerKind,
    /// Form or button id.
    pub id: String,
}

/// Kind of panel control.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TriggerKind {
    /// A form submit.
    Form,
    /// A button press.
    Button,
    /// A board card move (ADR-0038; submit audit events only).
    Board,
}

/// One outcome of the submit route, as reported to the host's `onSubmitAudit` callback.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SubmitAuditEvent {
    /// Application ID.
    pub app_id: String,
    /// Environment name.
    pub environment: String,
    /// External tenant ID.
    pub tenant_id: String,
    /// Acting user ID.
    pub actor_id: String,
    /// Slot submitted to.
    pub slot: String,
    /// Feature of the panel, once found.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub feature: Option<String>,
    /// Panel id, once found.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub panel_id: Option<String>,
    /// Page slug, for a page form (then `slot` is the page surface).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page: Option<String>,
    /// The form or button, once found.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trigger: Option<SubmitTrigger>,
    /// The record the form saves.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub record: Option<AuditedRecord>,
    /// Idempotency key of the attempt.
    pub idempotency_key: String,
    /// Outcome.
    pub outcome: SubmitOutcome,
    /// Problem code of a refusal.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    /// W3C trace-id.
    pub trace_id: String,
    /// When the route answered (RFC 3339, milliseconds, UTC).
    pub at: String,
}

impl WireDocument for SubmitAuditEvent {
    const DOCUMENT: Document = Document::SubmitAuditEvent;
}

/// The form or button a submit named.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SubmitTrigger {
    /// `form`, `button` or `board`.
    pub kind: TriggerKind,
    /// Form or button id.
    pub id: String,
}

/// A record a submit wrote or would have written.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AuditedRecord {
    /// Collection name.
    pub collection: String,
    /// Record id.
    pub id: String,
    /// Version written.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<u64>,
}

/// Outcome of a submit.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SubmitOutcome {
    /// The record was written.
    Written,
    /// A transport retry of the same attempt found its write done.
    Replayed,
    /// The route refused the submit and wrote nothing.
    Refused,
}

/// Outcome of an action invocation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ActionOutcome {
    /// `run` returned valid output.
    Succeeded,
    /// A stored result for the idempotency key was returned without running.
    Replayed,
    /// `authorize` refused.
    Denied,
    /// The input failed the action's input schema.
    InvalidInput,
    /// A guard blocked it.
    Blocked,
    /// `authorize` or `run` threw, timed out or returned invalid output.
    Failed,
}
