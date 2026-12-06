//! UI tree: the tree document, its data sources and expressions.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Number;

use super::WireDocument;
use super::ui_nodes::{FormSubmit, UiNode};
use crate::documents::Document;

/// Declarative UI tree for one feature panel.
///
/// On the wire, `data` maps each data key to a resource call or a record read. This typed view
/// splits that map in two, like [`ResolvedPanel`](super::ResolvedPanel) and [`SlotPanel`](super::SlotPanel) do: [`UiTree::data`] holds
/// the resource calls and [`UiTree::records`] the record reads. Their keys must be disjoint;
/// serializing merges them back into one `data` map.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(from = "WireUiTree", into = "WireUiTree")]
pub struct UiTree {
    /// Protocol major version (1).
    pub protocol: u32,
    /// Resource calls by data key (the wire `data` entries with `resource`).
    pub data: BTreeMap<String, DataRequestTemplate>,
    /// Record reads by data key (the wire `data` entries with `record`).
    pub records: BTreeMap<String, RecordLocator>,
    /// Record queries by data key (the wire `data` entries with `query`; page trees only).
    pub queries: BTreeMap<String, QueryTemplate>,
    /// Root node.
    pub root: UiNode,
}

impl WireDocument for UiTree {
    const DOCUMENT: Document = Document::UiTree;
}

/// A form or a button of a UI tree: what a submit request can name.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TreeTrigger<'a> {
    /// A `form` node.
    Form {
        /// Form id.
        id: &'a str,
        /// What submitting it does.
        submit: &'a FormSubmit,
    },
    /// A `button` node.
    Button {
        /// Button id.
        id: &'a str,
        /// Host action name.
        action: &'a str,
        /// Action input.
        input: &'a BTreeMap<String, Expression>,
    },
}

impl TreeTrigger<'_> {
    /// The form or button id.
    #[must_use]
    pub const fn id(&self) -> &str {
        match self {
            Self::Form { id, .. } | Self::Button { id, .. } => id,
        }
    }

    /// The actions it triggers: a form's `thenAction` or action steps, a button's action.
    #[must_use]
    pub fn actions(&self) -> Vec<&str> {
        match self {
            Self::Form { submit, .. } => submit
                .then_action
                .iter()
                .map(|a| a.name.as_str())
                .chain(
                    submit
                        .steps
                        .iter()
                        .flatten()
                        .filter_map(crate::sequence::SubmitStep::action_name),
                )
                .collect(),
            Self::Button { action, .. } => vec![action],
        }
    }
}

impl UiTree {
    /// The tree's forms and buttons, in document order.
    #[must_use]
    pub fn triggers(&self) -> Vec<TreeTrigger<'_>> {
        fn walk<'a>(node: &'a UiNode, out: &mut Vec<TreeTrigger<'a>>) {
            match node {
                UiNode::Form { id, submit, .. } => out.push(TreeTrigger::Form { id, submit }),
                UiNode::Button {
                    id, action, input, ..
                } => out.push(TreeTrigger::Button { id, action, input }),
                UiNode::Stack { children, .. } | UiNode::Columns { children } => {
                    children.iter().for_each(|c| walk(c, out));
                }
                UiNode::When {
                    then, otherwise, ..
                } => {
                    walk(then, out);
                    if let Some(otherwise) = otherwise {
                        walk(otherwise, out);
                    }
                }
                UiNode::List { item, .. } => walk(item, out),
                UiNode::Text { .. }
                | UiNode::Badge { .. }
                | UiNode::Alert { .. }
                | UiNode::KeyValue { .. }
                | UiNode::Checkbox { .. }
                | UiNode::Input { .. }
                | UiNode::Select { .. }
                | UiNode::DateInput { .. }
                | UiNode::DateTimeInput { .. }
                | UiNode::MoneyInput { .. }
                | UiNode::TextArea { .. }
                | UiNode::ReferenceSelect { .. }
                | UiNode::Link { .. }
                | UiNode::Summary { .. }
                | UiNode::Board { .. }
                | UiNode::HostBlock { .. }
                | UiNode::Menu { .. } => {}
            }
        }
        let mut out = Vec::new();
        walk(&self.root, &mut out);
        out
    }
}

/// A [`UiTree`] exactly as on the wire: one `data` map of both kinds of source.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WireUiTree {
    /// Protocol major version (1).
    pub protocol: u32,
    /// Data sources by data key.
    pub data: BTreeMap<String, DataSource>,
    /// Root node.
    pub root: UiNode,
}

impl From<WireUiTree> for UiTree {
    fn from(wire: WireUiTree) -> Self {
        let mut data = BTreeMap::new();
        let mut records = BTreeMap::new();
        let mut queries = BTreeMap::new();
        for (key, source) in wire.data {
            match source {
                DataSource::Resource(template) => {
                    data.insert(key, template);
                }
                DataSource::Record(RecordSource { record }) => {
                    records.insert(key, record);
                }
                DataSource::Query(QuerySource { query }) => {
                    queries.insert(key, query);
                }
            }
        }
        Self {
            protocol: wire.protocol,
            data,
            records,
            queries,
            root: wire.root,
        }
    }
}

impl From<UiTree> for WireUiTree {
    fn from(tree: UiTree) -> Self {
        let resources = tree
            .data
            .into_iter()
            .map(|(key, template)| (key, DataSource::Resource(template)));
        let records = tree
            .records
            .into_iter()
            .map(|(key, record)| (key, DataSource::Record(RecordSource { record })));
        let queries = tree
            .queries
            .into_iter()
            .map(|(key, query)| (key, DataSource::Query(QuerySource { query })));
        Self {
            protocol: tree.protocol,
            data: resources.chain(records).chain(queries).collect(),
            root: tree.root,
        }
    }
}

/// One data source of a UI tree.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum DataSource {
    /// `{"resource": …, "input": …}`.
    Resource(DataRequestTemplate),
    /// `{"record": {"collection": …, "id": …}}`.
    Record(RecordSource),
    /// `{"query": {"collection": …, "where": …, "limit": …}}`.
    Query(QuerySource),
}

/// Lists records of the feature's own storage (page trees only).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QuerySource {
    /// The query.
    pub query: QueryTemplate,
}

/// A bounded equality query on a collection's indexed fields.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QueryTemplate {
    /// Collection name.
    pub collection: String,
    /// Equality on indexed fields: literals or `slot.*` bindings (at most two).
    #[serde(default, rename = "where", skip_serializing_if = "Option::is_none")]
    pub filter: Option<BTreeMap<String, Expression>>,
    /// Most records (1-50); [`DEFAULT_QUERY_LIMIT`] when absent. Never with `aggregate`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
    /// Order of the records instead of creation time (ADR-0035).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub order_by: Option<QueryOrder>,
    /// Measures by key (ADR-0036): the data key binds to `{ measures, truncated }` instead of
    /// the records. Literal, so the runtime passes it through unchanged in the tree.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub aggregate: Option<BTreeMap<String, Measure>>,
}

/// The order of a query's records: by one top-level scalar field of the record body.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QueryOrder {
    /// Record field.
    pub field: String,
    /// `asc` (default) or `desc`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub direction: Option<SortDirection>,
}

/// Ascending or descending.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SortDirection {
    /// Smallest first.
    Asc,
    /// Largest first.
    Desc,
}

/// One measure of an aggregate query: a count or a sum, optionally of only the records whose
/// indexed fields equal `where`'s literals, optionally per value of an indexed field.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Measure {
    /// `count` or `sum`.
    pub op: MeasureOp,
    /// The numeric field a `sum` adds up.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub field: Option<String>,
    /// Equality on indexed fields (literals, at most two).
    #[serde(default, rename = "where", skip_serializing_if = "Option::is_none")]
    pub filter: Option<BTreeMap<String, Literal>>,
    /// The indexed field to group by.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_by: Option<String>,
    /// Most groups returned (1-12; 6 when absent).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub top: Option<u32>,
}

/// What a [`Measure`] computes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MeasureOp {
    /// The number of records.
    Count,
    /// The sum of a numeric field.
    Sum,
}

/// A query's `limit` when its tree sets none.
pub const DEFAULT_QUERY_LIMIT: u32 = 20;

impl QueryTemplate {
    /// The query's limit, or [`DEFAULT_QUERY_LIMIT`].
    #[must_use]
    pub fn effective_limit(&self) -> u32 {
        self.limit.unwrap_or(DEFAULT_QUERY_LIMIT)
    }
}

/// Reads one record of the feature's own storage.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecordSource {
    /// Which record.
    pub record: RecordLocator,
}

/// One record of a declared collection.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecordLocator {
    /// Collection name.
    pub collection: String,
    /// A literal record id or a `slot.*` binding (the schema allows nothing else here).
    pub id: Expression,
}

/// One resource call declared by a UI tree.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DataRequestTemplate {
    /// Resource name, e.g. `jobs.get`.
    pub resource: String,
    /// Input fields: literals or `slot.*` bindings (the schema allows nothing else here).
    pub input: BTreeMap<String, Expression>,
}

/// A literal, a binding or a computation (ADR-0037).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Expression {
    /// `{"bind": "data.job.status"}` (also `item.*`, `form.<field>` and `now.today`).
    Bind(Binding),
    /// Exact decimal arithmetic over expressions.
    Compute(Box<Computation>),
    /// String, number, boolean or null.
    Literal(Literal),
}

/// Pure arithmetic over expressions (ADR-0037). Renderers and the host SDK evaluate it; the
/// runtime only checks its shape and nesting.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Computation {
    /// Sum of 2-8 operands.
    Add(Vec<Expression>),
    /// First minus second.
    Sub([Expression; 2]),
    /// Product.
    Mul([Expression; 2]),
    /// Nearest integer, halves away from zero.
    Round(Expression),
    /// Whole calendar days from the first date to the second.
    Days([Expression; 2]),
}

impl Computation {
    /// The operands, in order.
    pub fn operands(&self) -> Vec<&Expression> {
        match self {
            Self::Add(items) => items.iter().collect(),
            Self::Sub(pair) | Self::Mul(pair) | Self::Days(pair) => pair.iter().collect(),
            Self::Round(item) => vec![item],
        }
    }
}

/// Lookup of a `data.*` or `slot.*` path.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Binding {
    /// Dot-separated path.
    pub bind: String,
}

/// Literal value in a UI tree.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Literal {
    /// `null`.
    Null,
    /// `true` or `false`.
    Bool(bool),
    /// Any finite number.
    Number(Number),
    /// Text under the `message` character rules.
    String(String),
}

/// Boolean test in a `when` node.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Condition {
    /// Strict JSON equality.
    Eq([Expression; 2]),
    /// Strict JSON inequality.
    Ne([Expression; 2]),
    /// Left is a number greater than the bound.
    Gt(Expression, Number),
    /// Left is a number less than the bound.
    Lt(Expression, Number),
    /// Not null, false, 0 or the empty string.
    Truthy(Expression),
    /// Negation.
    Not(Box<Condition>),
    /// Every condition holds.
    All(Vec<Condition>),
    /// At least one condition holds.
    Any(Vec<Condition>),
}
