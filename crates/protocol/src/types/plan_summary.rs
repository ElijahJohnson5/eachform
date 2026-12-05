//! The tiles and groups of a plan `summary` view (ADR-0036).

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use super::plans::{PlanConstant, PlanLink};
use super::ui_summary::NumberFormat;
use super::ui_tree::MeasureOp;

/// One labelled number of a summary view.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanSummaryTile {
    /// Stable id within the view (the measure key).
    pub id: String,
    /// Label.
    pub label: String,
    /// `count` or `sum`.
    pub op: MeasureOp,
    /// The numeric field a `sum` adds up.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub field: Option<String>,
    /// Only records whose indexed fields equal these literals.
    #[serde(default, rename = "where", skip_serializing_if = "Option::is_none")]
    pub filter: Option<BTreeMap<String, PlanConstant>>,
    /// Number format.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub format: Option<NumberFormat>,
    /// ISO 4217 code (money only).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub currency: Option<String>,
    /// A link to another page of the plan.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub link: Option<PlanLink>,
}

/// One labelled breakdown of a summary view.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanSummaryGroup {
    /// Stable id within the view (the measure key).
    pub id: String,
    /// Label.
    pub label: String,
    /// `count` or `sum`.
    pub op: MeasureOp,
    /// The numeric field a `sum` adds up.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub field: Option<String>,
    /// The indexed field to group by.
    pub by: String,
    /// Most groups shown (1-12; 6 when absent).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub top: Option<u32>,
    /// Number format.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub format: Option<NumberFormat>,
    /// ISO 4217 code (money only).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub currency: Option<String>,
    /// Labels of group values.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<BTreeMap<String, String>>,
}
