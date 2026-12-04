//! The `guards` part of a feature plan (ADR-0022): deny-only rules at guard hooks, as bounded
//! conditions over the hook's input. Compiler input only: `eachform plan build` embeds the rules
//! as data of the guest SDK's generic rule evaluator, which the build worker compiles like any
//! hand-written guard.

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// The rules at one guard hook, evaluated in order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanGuard {
    /// 1 to 8 rules; the first that applies and is not met denies.
    pub rules: Vec<PlanGuardRule>,
}

/// One rule: when `when` holds (or is absent) and `require` does not, the guard denies.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanGuardRule {
    /// Stable rule id, unique per guard.
    pub id: String,
    /// When the rule applies (absent: always).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub when: Option<PlanCondition>,
    /// What must hold when it applies.
    pub require: PlanCondition,
    /// The denial.
    pub deny: PlanGuardDeny,
}

/// A rule's denial.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanGuardDeny {
    /// Machine-readable reason code.
    pub reason_code: String,
    /// Message for users (`{count:<pointer>}` is replaced by an array's length).
    pub message: String,
}

/// A deterministic predicate over the hook's input (exactly one shape; the schema enforces
/// exactly one comparator per field or count condition).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum PlanCondition {
    /// Every condition holds.
    All {
        /// 1 to 8 conditions.
        all: Vec<PlanCondition>,
    },
    /// At least one condition holds.
    Any {
        /// 1 to 8 conditions.
        any: Vec<PlanCondition>,
    },
    /// A comparison of one input field.
    Field(PlanFieldCondition),
    /// A comparison of the number of elements of an input array.
    Count(PlanCountCondition),
    /// The field exists and is not null.
    Present {
        /// JSON Pointer into the hook input.
        present: String,
    },
}

/// A comparison of one input field.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanFieldCondition {
    /// JSON Pointer into the hook input.
    pub field: String,
    /// Strict equality with a string, integer or boolean.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub equals: Option<Value>,
    /// The field is a number `>=` this.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at_least: Option<i64>,
    /// The field is a number `<=` this.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at_most: Option<i64>,
    /// The field is a number `>` this.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub greater_than: Option<i64>,
    /// The field is a number `<` this.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub less_than: Option<i64>,
}

/// A comparison of the length of one input array.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanCountCondition {
    /// JSON Pointer to an array of the hook input.
    pub count: String,
    /// Exactly this many elements.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub equals: Option<u64>,
    /// At least this many.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at_least: Option<u64>,
    /// At most this many.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at_most: Option<u64>,
    /// More than this many.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub greater_than: Option<u64>,
    /// Fewer than this many.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub less_than: Option<u64>,
}
