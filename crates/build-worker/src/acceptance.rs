//! Acceptance fixtures (`tests/acceptance.json`), run against the built artifact inside the
//! runtime's guard sandbox with production limits.
//!
//! ```json
//! {
//!   "protocol": 1,
//!   "guards": [
//!     {
//!       "name": "commercial job without photos is denied",
//!       "hook": "job.beforeComplete",
//!       "context": { "tenantId": "tenant-a", "actor": { "id": "user-1", "roles": ["technician"] } },
//!       "input": { "job": { "...": "..." }, "evidence": { "...": "..." } },
//!       "expect": { "allowed": false, "reasonCode": "compliance.photos_missing" }
//!     }
//!   ],
//!   "ui": [
//!     {
//!       "name": "the sidebar shows the inspection panel",
//!       "slot": "job.details.sidebar",
//!       "slotContext": { "jobId": "job-1" },
//!       "expect": { "panel": "inspection-panel" }
//!     }
//!   ]
//! }
//! ```
//!
//! - The document is strict I-JSON, a closed object, at most [`MAX_FIXTURE_BYTES`] and nesting
//!   depth [`MAX_FIXTURE_DEPTH`], with at most [`MAX_CASES`] cases in total. `guards` and `ui`
//!   are optional (default empty); names are 1 to 120 characters and unique.
//! - **Guard cases:** `input` must validate against the contract's input schema of `hook`
//!   (exactly as the runtime validates a real call). The envelope gets the contract's app and
//!   environment, the hook's contract version, a fixed trace id, and `context` (optional:
//!   `tenantId` defaults to `acceptance-tenant`, `actor` to `{ id: "acceptance-user", roles: [] }`).
//!   The built guard runs alone through `evaluate_hook` with the runtime's default limits capped
//!   by the hook's `deadlineMs` (the production budget). The case passes when `allowed` matches
//!   and, if `expect.reasonCode` is given, the first denial's reason code equals it. An
//!   unavailable outcome (trap, timeout, invalid output) never passes.
//! - **UI cases:** `slotContext` must validate against the slot's context schema; the case
//!   passes when the feature's panel for `slot` has the id `expect.panel` (`null`: no panel).

use std::collections::BTreeSet;

use eachform_protocol::{
    Actor, ContractBundle, GuardEnvelope, HostContext, Limits as JsonLimits, check_limits,
    parse_strict,
};
use eachform_runtime::installations::LoadedFeature;
use eachform_runtime::sandbox::{CancelToken, GuardOutcome, Limits, evaluate_hook};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::diag::{Diagnostic, sanitize_message};
use crate::report::{TestOutcome, TestResult};
use crate::source::ACCEPTANCE_FILE;

/// Largest fixture file.
pub const MAX_FIXTURE_BYTES: usize = 256 * 1024;
/// Deepest nesting.
pub const MAX_FIXTURE_DEPTH: usize = 32;
/// Most cases.
pub const MAX_CASES: usize = 100;
/// Longest case name, in characters.
const MAX_NAME_CHARS: usize = 120;
/// The trace id of every fixture envelope.
const TRACE_ID: &str = "00000000000000000000000000acce97";

/// The fixture document.
#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Fixtures {
    /// Protocol major version (1).
    pub protocol: u32,
    /// Guard cases.
    #[serde(default)]
    pub guards: Vec<GuardCase>,
    /// UI cases.
    #[serde(default)]
    pub ui: Vec<UiCase>,
}

/// One guard evaluation.
#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GuardCase {
    /// Case name.
    pub name: String,
    /// Contract hook.
    pub hook: String,
    /// Optional tenant and actor.
    #[serde(default)]
    pub context: Option<CaseContext>,
    /// Hook input.
    pub input: Map<String, Value>,
    /// Expected decision.
    pub expect: GuardExpectation,
}

/// Tenant and actor of a guard case.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CaseContext {
    /// External tenant id.
    #[serde(default)]
    pub tenant_id: Option<String>,
    /// Acting user.
    #[serde(default)]
    pub actor: Option<Actor>,
}

/// Expected decision.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GuardExpectation {
    /// Whether the guard allows.
    pub allowed: bool,
    /// The first denial's reason code.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason_code: Option<String>,
}

/// One slot resolution.
#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UiCase {
    /// Case name.
    pub name: String,
    /// Contract slot.
    pub slot: String,
    /// Slot context.
    pub slot_context: Map<String, Value>,
    /// Expected panel.
    pub expect: UiExpectation,
}

/// Expected panel id (`null`: none).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UiExpectation {
    /// Panel id.
    pub panel: Option<String>,
}

impl Fixtures {
    /// Decodes and checks a fixture file.
    ///
    /// # Errors
    ///
    /// A `tests.invalid` diagnostic on `tests/acceptance.json`.
    pub fn parse(bytes: &[u8]) -> Result<Self, Diagnostic> {
        let invalid =
            |message: String| Diagnostic::error("tests.invalid", message).in_file(ACCEPTANCE_FILE);
        check_limits(
            bytes,
            JsonLimits {
                max_bytes: MAX_FIXTURE_BYTES,
                max_depth: MAX_FIXTURE_DEPTH,
            },
        )
        .map_err(|e| invalid(e.to_string()))?;
        let value = parse_strict(bytes).map_err(|e| invalid(e.to_string()))?;
        let fixtures: Self = serde_json::from_value(value).map_err(|e| invalid(e.to_string()))?;
        if fixtures.protocol != eachform_protocol::PROTOCOL_VERSION {
            return Err(invalid(format!(
                "protocol {} is not supported",
                fixtures.protocol
            )));
        }
        if fixtures.guards.len() + fixtures.ui.len() > MAX_CASES {
            return Err(invalid(format!("more than {MAX_CASES} cases")));
        }
        let mut names = BTreeSet::new();
        let all = fixtures
            .guards
            .iter()
            .map(|case| &case.name)
            .chain(fixtures.ui.iter().map(|case| &case.name));
        for name in all {
            let length = name.chars().count();
            if length == 0 || length > MAX_NAME_CHARS {
                return Err(invalid(format!(
                    "case names are 1 to {MAX_NAME_CHARS} characters"
                )));
            }
            if !names.insert(name.as_str()) {
                return Err(invalid(format!("duplicate case name `{name}`")));
            }
        }
        Ok(fixtures)
    }

    /// Whether there is any case.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.guards.is_empty() && self.ui.is_empty()
    }
}

/// Runs every case against the verified `feature`. `schemas` are the contract's compiled schemas
/// ([`contract_schemas`](eachform_runtime::installations::contract_schemas)).
#[must_use]
pub fn run(
    fixtures: &Fixtures,
    feature: &LoadedFeature,
    contract: &ContractBundle,
    schemas: &std::collections::BTreeMap<String, jsonschema::Validator>,
) -> Vec<TestResult> {
    let validate = |key: &str, value: &Map<String, Value>| -> Result<(), String> {
        let validator = schemas
            .get(key)
            .ok_or_else(|| format!("schema `{key}` is not in the contract"))?;
        let instance = Value::Object(value.clone());
        match validator.iter_errors(&instance).next() {
            None => Ok(()),
            Some(error) => Err(format!(
                "at `{}`: {}",
                error.instance_path(),
                error.masked()
            )),
        }
    };
    let mut results = Vec::new();
    for case in &fixtures.guards {
        let expected = serde_json::to_value(&case.expect).unwrap_or(Value::Null);
        let actual = run_guard_case(case, feature, contract, &validate);
        let passed = actual.get("allowed").and_then(Value::as_bool) == Some(case.expect.allowed)
            && case.expect.reason_code.as_ref().is_none_or(|code| {
                actual.get("reasonCode").and_then(Value::as_str) == Some(code.as_str())
            });
        results.push(result(&case.name, passed, expected, actual));
    }
    for case in &fixtures.ui {
        let expected = serde_json::to_value(&case.expect).unwrap_or(Value::Null);
        let actual = match contract.slots.get(&case.slot) {
            None => json!({ "error": "the slot is not in the contract" }),
            Some(slot) => match validate(&slot.context, &case.slot_context) {
                Err(e) => {
                    json!({ "error": sanitize_message(&format!("slotContext does not match the slot's context schema: {e}")) })
                }
                Ok(()) => {
                    json!({ "panel": feature.panel(&case.slot).map(|panel| panel.panel_id.clone()) })
                }
            },
        };
        let passed = actual.get("panel") == Some(&json!(case.expect.panel));
        results.push(result(&case.name, passed, expected, actual));
    }
    results
}

fn result(name: &str, passed: bool, expected: Value, actual: Value) -> TestResult {
    // The protocol allows 1-128 code points; escaping can lengthen a 120-character name.
    let mut name: String = sanitize_message(name).chars().take(128).collect();
    if name.is_empty() {
        name.push_str("(unnamed)");
    }
    TestResult {
        name,
        outcome: if passed {
            TestOutcome::Passed
        } else {
            TestOutcome::Failed
        },
        expected: Some(expected),
        actual: Some(actual),
    }
}

/// Evaluates one guard case; the actual decision as JSON.
fn run_guard_case(
    case: &GuardCase,
    feature: &LoadedFeature,
    contract: &ContractBundle,
    validate: &impl Fn(&str, &Map<String, Value>) -> Result<(), String>,
) -> Value {
    let Some(hook) = contract.hooks.get(&case.hook) else {
        return json!({ "error": "the hook is not in the contract" });
    };
    let Some(guard) = feature.guard(&case.hook) else {
        return json!({ "error": "the feature has no guard for this hook" });
    };
    if let Err(e) = validate(&hook.input, &case.input) {
        return json!({ "error": sanitize_message(&format!("input does not match the hook's input schema: {e}")) });
    }
    let context = case.context.clone().unwrap_or(CaseContext {
        tenant_id: None,
        actor: None,
    });
    let envelope = GuardEnvelope {
        protocol: eachform_protocol::PROTOCOL_VERSION,
        hook: case.hook.clone(),
        hook_version: hook.version.clone(),
        context: HostContext {
            app_id: contract.app_id.clone(),
            environment: contract.environment.clone(),
            tenant_id: context
                .tenant_id
                .unwrap_or_else(|| "acceptance-tenant".to_owned()),
            actor: context.actor.unwrap_or_else(|| Actor {
                id: "acceptance-user".to_owned(),
                roles: Vec::new(),
            }),
            trace_id: TRACE_ID.to_owned(),
        },
        input: case.input.clone(),
    };
    let Ok(bytes) = serde_json::to_vec(&envelope) else {
        return json!({ "error": "the envelope cannot be serialized" });
    };
    // The runtime's production budget for this hook (api::handlers::hook_limits).
    let mut limits = Limits::default();
    let deadline = std::time::Duration::from_millis(u64::from(hook.deadline_ms));
    limits.total_timeout = limits.total_timeout.min(deadline);
    limits.timeout = limits.timeout.min(limits.total_timeout);
    match evaluate_hook(
        std::slice::from_ref(guard),
        &bytes,
        &limits,
        &CancelToken::new(),
    ) {
        GuardOutcome::Allowed => json!({ "allowed": true }),
        GuardOutcome::Denied { reasons } => {
            let mut actual = json!({ "allowed": false });
            if let Some(code) = reasons.first().and_then(|r| r.reason_code.clone()) {
                actual["reasonCode"] = Value::String(sanitize_message(&code));
            }
            actual
        }
        GuardOutcome::Unavailable(unavailable) => json!({
            "unavailable": unavailable.unavailability.kind,
            "detail": sanitize_message(&unavailable.detail),
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fixtures_decode_strictly() {
        let ok = br#"{"protocol":1,"guards":[{"name":"a","hook":"h","input":{},"expect":{"allowed":true}}]}"#;
        assert_eq!(Fixtures::parse(ok).unwrap().guards.len(), 1);
        for bad in [
            &br#"{"protocol":1,"guards":[],"extra":1}"#[..],
            br#"{"protocol":2}"#,
            br#"{"protocol":1,"guards":[{"name":"","hook":"h","input":{},"expect":{"allowed":true}}]}"#,
            br#"{"protocol":1,"guards":[{"name":"a","hook":"h","input":{},"expect":{"allowed":true}},{"name":"a","hook":"h","input":{},"expect":{"allowed":false}}]}"#,
            br#"{"protocol":1,"guards":[{"name":"a","hook":"h","input":{},"expect":{"allowed":true,"x":1}}]}"#,
            br#"{"protocol":1,"protocol":1}"#,
        ] {
            assert!(Fixtures::parse(bad).is_err(), "{}", String::from_utf8_lossy(bad));
        }
    }
}
