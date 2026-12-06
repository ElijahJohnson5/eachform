//! Slots (runtime private API and same-origin route).

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::WireDocument;
use super::guards::HostContext;
use super::storage::CollectionDefinition;
use super::ui_tree::UiTree;
use crate::documents::Document;

/// Slot resolution request (host SDK → runtime).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SlotRequest {
    /// Protocol major version (1).
    pub protocol: u32,
    /// Slot name, e.g. `job.details.sidebar`.
    pub slot: String,
    /// Slot contract version.
    pub slot_version: String,
    /// Trusted context from the host's verified session.
    pub context: HostContext,
    /// Slot context hint; validate it against the slot's context schema.
    pub slot_context: Map<String, Value>,
}

impl WireDocument for SlotRequest {
    const DOCUMENT: Document = Document::SlotRequest;
}

/// Panels installed for one slot and tenant (runtime → host SDK).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SlotResolution {
    /// Pinned installation generation.
    pub generation: u64,
    /// W3C trace-id.
    pub trace_id: String,
    /// Panels, possibly none.
    pub panels: Vec<ResolvedPanel>,
}

impl WireDocument for SlotResolution {
    const DOCUMENT: Document = Document::SlotResolution;
}

/// One panel with what the host must resolve for it and what it may write or trigger.
///
/// On the wire, `data` maps each data key to a resource call or a record read. Like [`UiTree`],
/// this typed view splits that map in two: [`ResolvedPanel::data`] holds the resource calls and
/// [`ResolvedPanel::records`] the record reads; serializing merges them back. `collections`,
/// `forms` and `actions` are omitted on the wire when empty, so a panel without Phase 2
/// constructs has exactly the Phase 1 shape.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(from = "WireResolvedPanel", into = "WireResolvedPanel")]
pub struct ResolvedPanel {
    /// Feature ID.
    pub feature: String,
    /// Panel ID within the feature.
    pub panel_id: String,
    /// UI tree.
    pub tree: UiTree,
    /// Resource calls by data key (exactly the tree's resource sources).
    pub data: BTreeMap<String, DataRequest>,
    /// Record reads by data key (exactly the tree's record sources), ids substituted.
    pub records: BTreeMap<String, ResolvedRecord>,
    /// Queries by data key (exactly the tree's queries), values substituted.
    pub queries: BTreeMap<String, ResolvedQuery>,
    /// Declarations of the collections the tree's record sources, queries and creates name.
    pub collections: BTreeMap<String, CollectionDefinition>,
    /// What each of the tree's forms writes and triggers, by form id.
    pub forms: BTreeMap<String, ResolvedForm>,
    /// Every action the tree's forms and buttons may trigger, by name.
    pub actions: BTreeMap<String, ResolvedAction>,
}

/// A [`ResolvedPanel`] exactly as on the wire: one `data` map of both kinds of request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WireResolvedPanel {
    /// Feature ID.
    pub feature: String,
    /// Panel ID within the feature.
    pub panel_id: String,
    /// UI tree.
    pub tree: UiTree,
    /// Requests by data key.
    pub data: BTreeMap<String, PanelDataRequest>,
    /// Collection declarations (omitted when empty).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub collections: BTreeMap<String, CollectionDefinition>,
    /// Forms (omitted when empty).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub forms: BTreeMap<String, ResolvedForm>,
    /// Actions (omitted when empty).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub actions: BTreeMap<String, ResolvedAction>,
}

impl From<WireResolvedPanel> for ResolvedPanel {
    fn from(wire: WireResolvedPanel) -> Self {
        let mut data = BTreeMap::new();
        let mut records = BTreeMap::new();
        let mut queries = BTreeMap::new();
        for (key, request) in wire.data {
            match request {
                PanelDataRequest::Resource(call) => {
                    data.insert(key, call);
                }
                PanelDataRequest::Record(RecordRequest { record }) => {
                    records.insert(key, record);
                }
                PanelDataRequest::Query(QueryRequest { query }) => {
                    queries.insert(key, query);
                }
            }
        }
        Self {
            feature: wire.feature,
            panel_id: wire.panel_id,
            tree: wire.tree,
            data,
            records,
            queries,
            collections: wire.collections,
            forms: wire.forms,
            actions: wire.actions,
        }
    }
}

impl From<ResolvedPanel> for WireResolvedPanel {
    fn from(panel: ResolvedPanel) -> Self {
        let resources = panel
            .data
            .into_iter()
            .map(|(key, call)| (key, PanelDataRequest::Resource(call)));
        let records = panel
            .records
            .into_iter()
            .map(|(key, record)| (key, PanelDataRequest::Record(RecordRequest { record })));
        let queries = panel
            .queries
            .into_iter()
            .map(|(key, query)| (key, PanelDataRequest::Query(QueryRequest { query })));
        Self {
            feature: panel.feature,
            panel_id: panel.panel_id,
            tree: panel.tree,
            data: resources.chain(records).chain(queries).collect(),
            collections: panel.collections,
            forms: panel.forms,
            actions: panel.actions,
        }
    }
}

/// One request of a resolved panel.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum PanelDataRequest {
    /// `{"resource": …, "input": …}`.
    Resource(DataRequest),
    /// `{"record": {"collection": …, "id": …}}`.
    Record(RecordRequest),
    /// `{"query": {"collection": …, "where": …, "limit": …}}`.
    Query(QueryRequest),
}

/// A query for the host SDK to run on the feature's storage.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QueryRequest {
    /// The query.
    pub query: ResolvedQuery,
}

/// A query with its values substituted.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResolvedQuery {
    /// Collection name.
    pub collection: String,
    /// Equality values by indexed field (strings, numbers or booleans).
    #[serde(rename = "where")]
    pub filter: BTreeMap<String, Value>,
    /// Most records.
    pub limit: u32,
}

/// A record a form creates, with its `set` values substituted.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResolvedCreate {
    /// Collection name.
    pub collection: String,
    /// Values not taken from the form (strings, numbers or booleans).
    pub set: BTreeMap<String, Value>,
}

/// A record for the host SDK to read; a record that does not exist binds as `null`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecordRequest {
    /// Which record.
    pub record: ResolvedRecord,
}

/// A record of a declared collection, with its id substituted from the slot context.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResolvedRecord {
    /// Collection name.
    pub collection: String,
    /// Record id (`^[A-Za-z0-9_-]{1,64}$`).
    pub id: String,
}

/// What submitting one form writes and triggers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResolvedForm {
    /// The record the form writes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub save_record: Option<ResolvedRecord>,
    /// The record the form creates.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub create_record: Option<ResolvedCreate>,
    /// The action called after the write (a key of the panel's `actions`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub then_action: Option<String>,
    /// The form's action sequence, step by step.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub steps: Option<Vec<crate::sequence::ResolvedStep>>,
}

/// An action a panel may trigger.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResolvedAction {
    /// The contract's version of the action.
    pub version: String,
}

/// Resource call with concrete input.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DataRequest {
    /// Resource name.
    pub resource: String,
    /// Input; validate it against the resource's input schema.
    pub input: Map<String, Value>,
}

/// Same-origin slot route response (host SDK → browser).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SlotResponse {
    /// Panels to render, possibly none.
    pub panels: Vec<SlotPanel>,
}

impl WireDocument for SlotResponse {
    const DOCUMENT: Document = Document::SlotResponse;
}

/// One panel with resolved resource output.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SlotPanel {
    /// Feature ID.
    pub feature: String,
    /// Panel ID within the feature.
    pub panel_id: String,
    /// Correlation ID for logs and support.
    pub diagnostic_id: String,
    /// UI tree.
    pub tree: UiTree,
    /// Every data key of the tree: resource output, or a record (`feature-record` shape; `None`,
    /// serialized as `null`, when it does not exist).
    pub data: BTreeMap<String, Option<Map<String, Value>>>,
    /// Per board with moves (ADR-0038): whether the actor holds a role the access class requires
    /// for `transition`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub boards: Option<BTreeMap<String, BoardAccess>>,
    /// The request's day, for a tree that binds `now.today` (ADR-0037).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub now: Option<PanelNow>,
}

/// What a served panel says about one of its boards (ADR-0038).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BoardAccess {
    /// Whether the actor holds a role the collection's access class requires for `transition`.
    pub can_move: bool,
}

/// The request's day the host SDK computed for `now.today` (ADR-0037).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PanelNow {
    /// Calendar day `YYYY-MM-DD`.
    pub today: String,
    /// IANA time zone the day is in.
    pub time_zone: String,
}
