//! The parts of a `summary` node (ADR-0036).

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use super::ui_tree::Literal;

/// How a summary number shows.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum NumberFormat {
    /// Grouped digits.
    Number,
    /// An integer amount in the minor units of the item's `currency`.
    Money,
}

/// One labelled number of a summary.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SummaryTile {
    /// The (ungrouped) measure of the source query it shows.
    pub measure: String,
    /// Label.
    pub label: String,
    /// Number format.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub format: Option<NumberFormat>,
    /// ISO 4217 code (money only).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub currency: Option<String>,
    /// A link to another page of the feature.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub link: Option<SummaryLink>,
}

/// One labelled breakdown of a summary.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SummaryGroup {
    /// The (grouped) measure of the source query it shows.
    pub measure: String,
    /// Label.
    pub label: String,
    /// Number format.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub format: Option<NumberFormat>,
    /// ISO 4217 code (money only).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub currency: Option<String>,
    /// Labels of group keys.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<BTreeMap<String, String>>,
}

/// A tile's link: like a `link` node, with literal context values.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SummaryLink {
    /// Link text.
    pub label: String,
    /// Target page slug.
    pub page: String,
    /// Route context of the target.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context: Option<BTreeMap<String, Literal>>,
}
