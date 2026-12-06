//! Cross-reference checks that JSON Schema cannot express. Run only on schema-valid values;
//! mirrored in `packages/protocol/src/semantic.ts`.

mod board;
mod documents;
mod field_kinds;
mod menu;
mod panels;
mod region;
mod summary;
mod tree;

use serde::de::DeserializeOwned;
use serde_json::{Map, Value};

use crate::canonical::canonical_json;
use crate::documents::Document;
use crate::error::{ProtocolError, Stage};
use crate::{checks, normalize_integers};
pub use board::{DEFAULT_COLUMN_LIMIT, MAX_BOARDS};
use documents::{
    check_capability_catalog, check_contract_bundle, check_feature_manifest, check_feature_record,
    check_feature_storage, check_local_installation_config, check_navigation_resolution,
    check_submit_problem, check_submit_response,
};
pub use menu::{MAX_MENU_GROUPS, MAX_MENU_NAMES};
use panels::{PanelKind, check_page, check_panels};
pub use summary::DEFAULT_GROUP_TOP;
pub(crate) use tree::check_form_binding;
use tree::check_ui_tree;

/// Most nodes in one UI tree.
pub const MAX_UI_TREE_NODES: usize = 200;
/// Deepest node in a UI tree; the root is depth 1.
pub const MAX_UI_TREE_DEPTH: usize = 12;
/// Deepest condition nesting in a `when` test; the test itself is depth 1.
pub const MAX_CONDITION_DEPTH: usize = 4;
/// Deepest computation nesting in one expression; the outermost computation is depth 1.
pub const MAX_COMPUTATION_DEPTH: usize = 6;
/// Largest canonical (RFC 8785) size of a UI tree embedded in a slot resolution or response.
pub const MAX_UI_TREE_BYTES: usize = 16 * 1024;
/// Most record sources in one UI tree.
pub const MAX_RECORD_SOURCES: usize = 4;
/// Most forms in one UI tree.
pub const MAX_FORMS: usize = 4;
/// Most fields in one form.
pub const MAX_FORM_FIELDS: usize = 32;
/// Most buttons in one UI tree.
pub const MAX_BUTTONS: usize = 16;
/// Most list elements a renderer renders (the rest are not shown).
pub const MAX_LIST_ITEMS: usize = 100;
/// Largest canonical (RFC 8785) size of a record body (the largest `maxRecordBytes`).
pub const MAX_RECORD_BODY_BYTES: usize = 64 * 1024;

/// Runs the semantic checks for `doc` on a schema-valid `value`.
///
/// # Errors
///
/// [`Stage::Semantic`] describing the first inconsistency found.
pub fn check_semantics(doc: Document, value: &Value) -> Result<(), ProtocolError> {
    let result = match doc {
        Document::ContractBundle => check_contract_bundle(value),
        Document::FeatureManifest => check_feature_manifest(value),
        Document::UiTree => check_ui_tree(value),
        Document::SlotResolution => check_panels(value, PanelKind::Resolution),
        Document::SlotResponse => check_panels(value, PanelKind::Response),
        Document::LocalInstallationConfig => check_local_installation_config(value),
        Document::FeatureStorage => check_feature_storage(value),
        Document::FeatureRecord => check_feature_record(value),
        Document::SubmitResponse => check_submit_response(value),
        Document::SubmitProblem => check_submit_problem(value),
        Document::SourceBundle => checks::check_source_bundle(value),
        Document::ArtifactDescriptor => checks::check_artifact_descriptor(value),
        Document::BuildReport => checks::check_build_report(value),
        Document::InstallationSnapshot => checks::check_installation_snapshot(value),
        Document::InstallationIndex => checks::check_installation_index(value),
        Document::RuntimeAck => checks::check_runtime_ack(value),
        Document::RuntimeHealth => checks::check_runtime_health(value),
        Document::SignedEnvelope => checks::check_signed_envelope(value),
        Document::KeyCertificate => checks::check_key_certificate(value),
        Document::TrustRoot => checks::check_trust_root(value),
        Document::SigningKey => checks::check_signing_key(value),
        Document::RuntimeSyncResponse => checks::check_runtime_sync_response(value),
        Document::BuildLease => checks::check_build_lease(value),
        Document::BuildHeartbeatResponse => checks::check_build_heartbeat_response(value),
        Document::BuildCompleteRequest => checks::check_build_complete_request(value),
        Document::BuildStatus => checks::check_build_status(value),
        Document::InstallationState => checks::check_installation_state(value),
        Document::NavigationResolution => check_navigation_resolution(value),
        Document::PageResolution => check_page(value, PanelKind::Resolution),
        Document::PageResponse => check_page(value, PanelKind::Response),
        Document::CapabilityCatalog => check_capability_catalog(value),
        Document::ChangeFacts => crate::change_facts::check_change_facts(value),
        Document::PublishPolicy => crate::publish_policy::check_publish_policy(value),
        Document::GuardEnvelope
        | Document::GuardResult
        | Document::EvaluationOutcome
        | Document::JobBeforeCompleteInputV1
        | Document::SlotRequest
        | Document::SubmitRequest
        | Document::ActionAuditEvent
        | Document::SubmitAuditEvent
        | Document::KillSwitchPolicy
        | Document::PublicKey
        | Document::BuildLeaseRequest
        | Document::BuildHeartbeatRequest
        | Document::ContractRegistration
        | Document::DraftCreated
        | Document::BuildRequest
        | Document::BuildCreated
        | Document::ApproveRequest
        | Document::InstallationRequest
        | Document::InstallationChangeRequest
        | Document::NavigationRequest
        | Document::PageRequest
        | Document::PageSubmitRequest
        | Document::FeaturePlan => Ok(()),
    };
    result.map_err(|message| ProtocolError::new(Stage::Semantic, message))
}

fn array(value: Option<&Value>) -> &[Value] {
    value.and_then(Value::as_array).map_or(&[], Vec::as_slice)
}

fn str_of<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

fn bind_path(expression: Option<&Value>) -> Option<&str> {
    expression
        .and_then(|e| e.get("bind"))
        .and_then(Value::as_str)
}

/// Whether two values have the same canonical form.
fn same_json(a: &Value, b: &Value) -> bool {
    matches!((canonical_json(a), canonical_json(b)), (Ok(a), Ok(b)) if a == b)
}

/// A clone of a schema-valid value as `T`, with integral floats rewritten as integers.
fn typed<T: DeserializeOwned>(value: &Value) -> Result<T, String> {
    let mut value = value.clone();
    normalize_integers(&mut value);
    serde_json::from_value(value).map_err(|err| err.to_string())
}

fn object<'a>(value: &'a Value, key: &str) -> Result<&'a Map<String, Value>, String> {
    value
        .get(key)
        .and_then(Value::as_object)
        .ok_or_else(|| format!("missing object `{key}`"))
}
