//! Feature plan computed values and record conditions (ADR-0037).

use serde::{Deserialize, Serialize};
use serde_json::{Number, Value};

use super::PlanBinding;

/// What a displayed field shows: a binding, or a value computed from the record's fields.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum PlanDisplayValue {
    /// A bound value.
    Binding(PlanBinding),
    /// A computed value, shown and never stored.
    Computed(PlanComputedValue),
}

/// `{"compute": …}`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanComputedValue {
    /// The computation.
    pub compute: PlanComputation,
}

/// Arithmetic over a record's fields.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PlanComputation {
    /// Sum of 2-4 operands.
    Add(Vec<PlanComputeOperand>),
    /// First minus second.
    Subtract([PlanComputeOperand; 2]),
    /// Product.
    Multiply([PlanComputeOperand; 2]),
    /// Whole days from the first date or instant to the second.
    DaysBetween([PlanComputeOperand; 2]),
}

/// One operand of a computation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum PlanComputeOperand {
    /// A top-level record field.
    Field(PlanOperandField),
    /// A system field (`createdAt`, `updatedAt`).
    Record(PlanOperandRecord),
    /// A number.
    Const(PlanOperandConst),
    /// The request's day.
    Today(PlanOperandToday),
    /// A nested computation.
    Compute(Box<PlanComputation>),
}

/// `{"field": …}`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PlanOperandField {
    /// Record field.
    pub field: String,
}

/// `{"record": …}`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PlanOperandRecord {
    /// System field.
    pub record: String,
}

/// `{"const": <number>}`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PlanOperandConst {
    /// The number.
    #[serde(rename = "const")]
    pub value: Number,
}

/// `{"today": true}`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PlanOperandToday {
    /// Always `true`.
    pub today: bool,
}

/// A condition over a record's top-level fields.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum PlanRecordCondition {
    /// Every condition holds.
    All(PlanAllConditions),
    /// At least one condition holds.
    Any(PlanAnyConditions),
    /// One comparison of one field.
    Field(Box<PlanFieldComparison>),
}

/// `{"all": […]}`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PlanAllConditions {
    /// The conditions.
    pub all: Vec<PlanRecordCondition>,
}

/// `{"any": […]}`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PlanAnyConditions {
    /// The conditions.
    pub any: Vec<PlanRecordCondition>,
}

/// `{"field": …, <one comparator>}` (the schema enforces exactly one).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanFieldComparison {
    /// Record field.
    pub field: String,
    /// Equal to this value.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub equals: Option<Value>,
    /// Not equal to this value.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub not_equals: Option<Value>,
    /// One of these values.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub one_of: Option<Vec<Value>>,
    /// Has a value (`true`) or is empty (`false`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_set: Option<bool>,
    /// A number greater than this.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub greater_than: Option<Number>,
    /// A number less than this.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub less_than: Option<Number>,
    /// A date before `today` or this calendar date.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before: Option<String>,
    /// A date after `today` or this calendar date.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after: Option<String>,
}
