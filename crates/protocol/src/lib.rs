//! Canonical wire types and verification for the eachform protocol.
//!
//! The JSON Schemas in `/protocol/schemas` (draft 2020-12) are the source of truth. Every inbound
//! document goes through the same four stages as in `@eachform/protocol`:
//!
//! 1. **limits**: raw byte size and nesting depth ([`check_limits`]), before parsing;
//! 2. **parse**: strict I-JSON parsing ([`parse_strict`]): valid UTF-8, no BOM, no lone
//!    surrogates, finite numbers, no trailing data and no duplicate member names;
//! 3. **schema**: JSON Schema validation ([`validate_schema`]);
//! 4. **semantic**: cross-references JSON Schema cannot express ([`check_semantics`]).
//!
//! [`decode`] runs all four and then deserializes into a typed struct. Canonical JSON (RFC 8785)
//! and `sha256:` digests come from [`canonical_json`] and [`digest_json`].

mod api;
mod artifacts;
pub mod attestation;
mod canonical;
mod change_facts;
mod checks;
mod compat;
mod compat_board;
mod documents;
pub mod encoding;
mod error;
mod field_kinds;
mod installations;
mod json;
mod limits;
mod menu;
mod publish_policy;
mod region;
mod semantic;
pub mod semver;
mod sequence;
pub mod signature;
pub mod signing;
mod types;
pub mod utc;
mod validate;
pub mod values;

pub use api::{
    ApproveRequest, BuildCompleteRequest, BuildCreated, BuildHeartbeatRequest,
    BuildHeartbeatResponse, BuildLease, BuildLeaseRequest, BuildRequest, BuildState, BuildStatus,
    ContractRegistration, DesiredState, DraftCreated, InstallationChangeRequest,
    InstallationRequest, InstallationState, ObservedInstallation, ProviderSuite, TurnedOffBy,
};
pub use artifacts::{
    ArtifactDescriptor, BlobRef, BuildOutcome, BuildProvenance, BuildReport, BuildStage,
    Diagnostic, DigestRef, ManifestRef, Severity, SourceBundle, StageName, StageOutcome,
    SuiteEvidence, TestOutcome, TestResult,
};
pub use canonical::{
    CanonicalizeError, DIGEST_PREFIX, Digest, canonical_json, digest_bytes, digest_json,
};
pub use change_facts::{
    AddedChoices, AudienceChange, Authority, BlockLabel, CHANGE_FACTS_VERSION, CapabilityUse,
    ChangeFacts, ChangeFactsError, FACT_KINDS, Fact, GuardChange, MenuEntryLabel, MenuFactLink,
    MenuRename, MenuSketchItem, NavigationArrange, NavigationHide, PresentationChange, RegionCell,
    RegionChange, RegionContent, RegionReplace, Reserved, Revision, RevisionRef, SchemaIssue,
    change_facts_digest, derive_change_facts, slug_words,
};
pub use checks::{
    BUILT_MANIFEST_PATH, MAX_PATH_SEGMENTS, MAX_SOURCE_BUNDLE_BYTES, MAX_SOURCE_FILE_BYTES,
    SOURCE_MANIFEST_PATH,
};
pub use compat::{
    Issue, IssueCode, check_collection_compatibility, check_storage_compatibility,
    check_tree_storage,
};
pub use documents::{Document, SCHEMA_BASE_URI, embedded_schema, embedded_schema_files};
pub use error::{ProtocolError, Stage};
pub use field_kinds::{added_choices, check_order, kind_field_fits};
pub use installations::{
    AckError, DenyEntry, DisableEntry, EnvironmentRef, HealthState, IndexError, InstallationIndex,
    InstallationSnapshot, KillSwitchPolicy, KillSwitchStatus, RuntimeAck, RuntimeHealthReport,
    RuntimeMode, RuntimeState, SnapshotInstallation, TenantHooks, installation_index_for,
};
pub use json::parse_strict;
pub use limits::{Limits, check_limits};
pub use menu::{check_menu_tree, check_page_not_menu, is_menu_tree, menu_names};
pub use publish_policy::{
    AllTenants, AutoPublish, DEFAULT_LIMITS, DecisionReason, FactDecision, FactKinds,
    MANDATORY_FLOORS, NO_REVIEW_ACTIONS_RULE, Outcome, PUBLISH_POLICY_VERSION, PolicyDecision,
    PolicyFloors, PolicyInputs, PolicyLimits, PolicyMatch, PolicyPreview, PolicyRule,
    PolicyTenants, Preset, PreviewData, PublishPolicy, Publishers, evaluate_policy, matches,
    open as open_policy, preset as policy_preset, publish_policy_digest,
    recommended as recommended_policy, review_everything as review_everything_policy,
};
pub use region::{check_page_not_region, check_region_tree, is_region_layout, placed_blocks};
pub use semantic::{
    DEFAULT_COLUMN_LIMIT, DEFAULT_GROUP_TOP, MAX_BOARDS, MAX_BUTTONS, MAX_COMPUTATION_DEPTH,
    MAX_CONDITION_DEPTH, MAX_FORM_FIELDS, MAX_FORMS, MAX_LIST_ITEMS, MAX_MENU_GROUPS,
    MAX_MENU_NAMES, MAX_RECORD_BODY_BYTES, MAX_RECORD_SOURCES, MAX_UI_TREE_BYTES,
    MAX_UI_TREE_DEPTH, MAX_UI_TREE_NODES, check_semantics,
};
pub use sequence::{
    ActionEffect, ActionStep, PlanInputField, PlanStep, PlanTransition, RecordTransition,
    ResolvedStep, StepOutcome, SubmitStep, TransitionStep,
};
pub use types::*;
pub use validate::validate_schema;

use serde_json::{Number, Value};

/// Protocol major version spoken by this crate.
pub const PROTOCOL_VERSION: u32 = 1;

/// Largest single content-addressed blob, in bytes (32 MiB): an artifact file, a build report, a
/// source bundle or an envelope. The schemas' `blobRef.size` maximum is this number; management
/// refuses larger uploads, the build worker larger outputs and the runtime larger downloads and
/// modules.
pub const MAX_BLOB_BYTES: u64 = 32 * 1024 * 1024;

/// Largest integer that is exactly representable as an IEEE 754 double (2^53 - 1).
pub const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

/// Runs limits → parse → schema → semantic on raw bytes and returns the parsed value.
///
/// # Errors
///
/// A [`ProtocolError`] whose [`Stage`] says which check rejected the input.
pub fn parse_document(doc: Document, bytes: &[u8]) -> Result<Value, ProtocolError> {
    check_limits(bytes, doc.limits())?;
    let value = parse_strict(bytes)?;
    validate_value(doc, &value)?;
    Ok(value)
}

/// Runs schema and semantic validation on an already-parsed value.
///
/// # Errors
///
/// [`Stage::Schema`] or [`Stage::Semantic`].
pub fn validate_value(doc: Document, value: &Value) -> Result<(), ProtocolError> {
    validate_schema(doc, value)?;
    check_semantics(doc, value)
}

/// Validates raw bytes as `T`'s document and deserializes them.
///
/// # Errors
///
/// See [`parse_document`]; [`Stage::Decode`] only if the Rust type and the schema disagree.
pub fn decode<T: WireDocument>(bytes: &[u8]) -> Result<T, ProtocolError> {
    let mut value = parse_document(T::DOCUMENT, bytes)?;
    normalize_integers(&mut value);
    serde_json::from_value(value).map_err(|err| ProtocolError::new(Stage::Decode, err.to_string()))
}

/// Rewrites integral floats (e.g. `500000.0`) as integers, in place.
///
/// JSON Schema and RFC 8785 treat `1.0` and `1` as the same number, but serde refuses to
/// deserialize a float into an integer field. Only values within ±(2^53 - 1) are rewritten, so
/// the numeric value never changes.
pub fn normalize_integers(value: &mut Value) {
    match value {
        Value::Number(number) => {
            if let Some(float) = number.as_f64().filter(|_| number.is_f64()) {
                #[allow(clippy::cast_precision_loss)]
                let limit = MAX_SAFE_INTEGER as f64;
                if float.fract() == 0.0 && float.abs() <= limit {
                    #[allow(clippy::cast_possible_truncation)]
                    let integer = float as i64;
                    *number = Number::from(integer);
                }
            }
        }
        Value::Array(items) => items.iter_mut().for_each(normalize_integers),
        Value::Object(members) => members.values_mut().for_each(normalize_integers),
        Value::Null | Value::Bool(_) | Value::String(_) => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn protocol_major_version_is_one() {
        assert_eq!(PROTOCOL_VERSION, 1);
    }

    #[test]
    fn decodes_a_guard_result() {
        let result: GuardResult = decode(br#"{"allowed":false,"reasonCode":"x.y"}"#).unwrap();
        assert!(!result.allowed);
        assert_eq!(result.reason_code.as_deref(), Some("x.y"));
    }

    #[test]
    fn reports_the_rejecting_stage() {
        let stage = |bytes: &[u8]| decode::<GuardResult>(bytes).unwrap_err().stage();
        assert_eq!(stage(&[b' '; 16 * 1024 + 1]), Stage::Limits);
        assert_eq!(stage(b"{\"allowed\":}"), Stage::Parse);
        assert_eq!(stage(br#"{"allowed":true,"allowed":true}"#), Stage::Parse);
        assert_eq!(stage(br#"{"allowed":true,"extra":1}"#), Stage::Schema);
    }

    #[test]
    fn decodes_a_ui_tree() {
        let tree: UiTree = decode(
            br#"{"protocol":1,"data":{},"root":{"type":"when","test":{"gt":[{"bind":"slot.n"},5]},"then":{"type":"text","value":"big"}}}"#,
        )
        .unwrap();
        let UiNode::When {
            test,
            then,
            otherwise,
        } = tree.root
        else {
            panic!("expected a when node");
        };
        assert!(matches!(test, Condition::Gt(Expression::Bind(_), _)));
        assert!(matches!(
            *then,
            UiNode::Text {
                value: Expression::Literal(Literal::String(_)),
                tone: None
            }
        ));
        assert!(otherwise.is_none());
    }

    #[test]
    fn rejects_ui_trees_over_the_node_limits() {
        // Twelve nested stacks put the text node at depth 13.
        let stacks = r#"{"type":"stack","children":["#.repeat(12);
        let closing = "]}".repeat(12);
        let deep = format!(
            r#"{{"protocol":1,"data":{{}},"root":{stacks}{{"type":"text","value":1}}{closing}}}"#
        );
        let err = decode::<UiTree>(deep.as_bytes()).unwrap_err();
        assert_eq!(err.stage(), Stage::Semantic, "{err}");
    }

    #[test]
    fn integral_floats_decode_into_integer_fields() {
        let mut value = serde_json::json!({"a": [500000.0, 1.5, -0.0]});
        normalize_integers(&mut value);
        assert_eq!(value, serde_json::json!({"a": [500000, 1.5, 0]}));
    }
}
