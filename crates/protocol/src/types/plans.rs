//! Capability catalog and feature plans (authoring; compiler input).

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::WireDocument;
use super::manifest::{NavigationEntry, PageAudience};
use super::runtime::RecordOperation;
use super::storage::RecordSchema;
use crate::documents::Document;

/// Capability Catalog, version 1 (`capability-catalog`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CapabilityCatalog {
    /// Catalog format version (1).
    pub catalog_version: u32,
    /// Application ID.
    pub app_id: String,
    /// Environment name.
    pub environment: String,
    /// Digest of the contract the catalog was derived from.
    pub contract: String,
    /// Capabilities by `<kind>:<name>`.
    pub capabilities: BTreeMap<String, Capability>,
    /// Referenced contract schemas by key.
    pub schemas: BTreeMap<String, Map<String, Value>>,
    /// Renderer support.
    pub renderer: RendererSupport,
    /// Feature-owned storage support (version 2 only).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub storage: Option<StorageSupport>,
    /// Why capabilities are not (fully) authorable.
    pub diagnostics: Vec<CatalogDiagnostic>,
    /// Actor roles the host describes for authoring (declared, never a grant).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub roles: Option<BTreeMap<String, DeclaredRole>>,
}

/// One actor role the host describes for authoring.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeclaredRole {
    /// What the role means in the host.
    pub description: String,
}

/// What a plan needs to know to define collections and views over them (catalog version 2).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StorageSupport {
    /// View kinds the plan compiler supports.
    pub view_kinds: Vec<String>,
    /// Record field types a view can edit.
    pub field_types: Vec<String>,
    /// Expression features the host SDK evaluates (`conditions`, `computed`; ADR-0037).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expressions: Option<Vec<String>>,
    /// Bounds the plan compiler enforces.
    pub limits: BTreeMap<String, u64>,
    /// Per page surface: the record context field and the host's access classes.
    pub surfaces: BTreeMap<String, SurfaceStorage>,
}

/// Storage support of one page surface.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SurfaceStorage {
    /// Route-context field carrying a record id.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub record_context: Option<String>,
    /// Access classes by name.
    pub access_classes: BTreeMap<String, AccessClassSupport>,
}

/// One access class as the catalog describes it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AccessClassSupport {
    /// What the class means.
    pub description: String,
    /// The anchor entity and the route-context field naming it.
    pub anchor: AccessAnchor,
    /// Operations the class allows.
    pub operations: Vec<RecordOperation>,
    /// Roles per operation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub roles: Option<BTreeMap<RecordOperation, Vec<String>>>,
    /// Which anchor entities accept writes, as the host describes its rule (ADR-0039).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub writable: Option<WritableAnchor>,
}

/// Anchor entities whose `field` has one of the values in `not` accept no `create` or `update`
/// (ADR-0039). Catalog metadata: the host's rule still decides every write.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WritableAnchor {
    /// A top-level field of the entity, as the resource that names it lists it.
    pub field: String,
    /// The values for which the host refuses writes.
    pub not: Vec<String>,
    /// The rule in the host's words.
    pub description: String,
}

/// The host entity an access class anchors records to.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AccessAnchor {
    /// Entity name.
    pub entity: String,
    /// Route-context field naming the entity.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context: Option<String>,
}

impl WireDocument for CapabilityCatalog {
    const DOCUMENT: Document = Document::CapabilityCatalog;
}

/// One catalog capability.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Capability {
    /// `slot`, `pageSurface`, `navigation`, `resource`, `action`, `hook` or `component`.
    pub kind: String,
    /// Contract name.
    pub name: String,
    /// Declared semver.
    pub version: String,
    /// Contract description.
    pub description: String,
    /// Provider-supplied domain meaning.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub meaning: Option<String>,
    /// Whether a feature plan may use it.
    pub authorable: bool,
    /// Actions only: what it changes in the host (ADR-0018).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effect: Option<crate::sequence::ActionEffect>,
    /// Permissions an installation needs to use it.
    pub permissions: Vec<String>,
    /// Schema keys by role (`context`, `input`, `output`, `props`).
    pub schemas: BTreeMap<String, String>,
    /// Known relationships.
    pub relationships: Vec<CapabilityRelationship>,
    /// Roles the host declares may use it (declared, never a grant).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub roles: Option<Vec<String>>,
    /// Short name people read (e.g. a host block's card title).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    /// A host menu's entries (slots only, ADR-0041).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub menu: Option<super::CatalogMenu>,
}

/// A known relationship of a capability.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CapabilityRelationship {
    /// `reads`, `triggers`, `opens`, `names` or `places` (ADR-0031).
    #[serde(rename = "type")]
    pub relationship: String,
    /// Target capability id.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    /// JSON Pointer into this capability's schema instance.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub field: Option<String>,
    /// Entity the field names.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entity: Option<String>,
    /// JSON Pointer to the name people read for each named entity (ADR-0035).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    /// Plain-text explanation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

/// UI tree support of the host renderer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RendererSupport {
    /// UI tree protocol major.
    pub ui_tree: u32,
    /// Every node type.
    pub nodes: Vec<String>,
    /// Node types a page tree may use.
    pub page_nodes: Vec<String>,
}

/// Why a capability is not (fully) authorable.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CatalogDiagnostic {
    /// Stable code, e.g. `catalog.permissions_unknown`.
    pub code: String,
    /// `warning` or `info`.
    pub severity: String,
    /// Capability id.
    pub capability: String,
    /// What is wrong.
    pub message: String,
    /// How to fix it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fix: Option<String>,
}

/// FeaturePlanV1 (`feature-plan`): compiler input, never a runtime trust grant.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FeaturePlan {
    /// Plan format version (1).
    pub plan_version: u32,
    /// Feature identity.
    pub feature: PlanFeature,
    /// Catalog and contract digests the plan was written against.
    pub pins: PlanPins,
    /// Requested permissions.
    pub permissions: Vec<String>,
    /// The feature's own collections.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collections: Option<BTreeMap<String, PlanCollection>>,
    /// Pages by page id (empty in a plan that only has guards).
    pub pages: BTreeMap<String, PlanPage>,
    /// Reshaped replaceable regions by region name (ADR-0031).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub regions: Option<BTreeMap<String, PlanRegion>>,
    /// Arranged host menus by menu name (ADR-0041).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub navigation: Option<BTreeMap<String, super::MenuProfile>>,
    /// Deny-only rules by guard hook (ADR-0022).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub guards: Option<BTreeMap<String, super::PlanGuard>>,
}

/// A reshaped region in a plan (ADR-0031).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanRegion {
    /// The rows, in order.
    pub layout: Vec<PlanRegionRow>,
    /// The region's own read-only views, by id.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub views: Option<Vec<PlanView>>,
}

/// One row of a region layout.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanRegionRow {
    /// Its cells, side by side.
    pub cells: Vec<PlanRegionCell>,
}

/// One cell of a region layout: a host block or one of the region's views.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum PlanRegionCell {
    /// A host block by name.
    Block(PlanBlockCell),
    /// One of the region's views by id.
    View(PlanViewCell),
}

/// A region cell that places a host block.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanBlockCell {
    /// The block (a contract component the region offers).
    pub block: String,
}

/// A region cell that places one of the region's views.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanViewCell {
    /// The view id.
    pub view: String,
}

/// A feature-owned collection in a plan.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanCollection {
    /// Collection version (1 when absent).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<u64>,
    /// Semantic description.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Access class on the page surface.
    pub access: String,
    /// Anchor field and entity.
    pub anchor: PlanAnchor,
    /// Record schema.
    pub record: RecordSchema,
    /// Indexed fields.
    pub indexes: Vec<String>,
    /// Largest canonical record body.
    pub max_record_bytes: u32,
    /// Most records per tenant.
    pub max_records_per_tenant: u32,
}

/// Which field anchors a record to which catalog entity.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanAnchor {
    /// Record field.
    pub field: String,
    /// Catalog entity.
    pub entity: String,
}

impl WireDocument for FeaturePlan {
    const DOCUMENT: Document = Document::FeaturePlan;
}

/// Feature identity in a plan.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanFeature {
    /// Feature ID.
    pub id: String,
    /// Feature semver.
    pub version: String,
    /// Semantic description.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

/// Catalog and contract pins of a plan.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanPins {
    /// Capability catalog digest.
    pub catalog: String,
    /// Contract digest.
    pub contract: String,
}

/// One planned page.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanPage {
    /// Page surface.
    pub surface: String,
    /// URL segment.
    pub slug: String,
    /// Page heading.
    pub title: String,
    /// Navigation entry.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub navigation: Option<NavigationEntry>,
    /// Audience.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audience: Option<PageAudience>,
    /// What the page shows (exactly one of `view` and `views`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub view: Option<PlanView>,
    /// Several views, in order.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub views: Option<Vec<PlanView>>,
}

/// A page view: over a resource (`source`) or one of the plan's collections (`collection`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanView {
    /// Stable view id (required in `views`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    /// `list`, `detail`, `edit`, `create`, `action`, `summary` or `board`.
    pub kind: String,
    /// Heading.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// The resource call (resource views).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<PlanSource>,
    /// The collection (collection views).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collection: Option<String>,
    /// For resource `list`: the output field holding the array.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub items: Option<String>,
    /// Query equality bindings (collection `list`).
    #[serde(default, rename = "where", skip_serializing_if = "Option::is_none")]
    pub filter: Option<BTreeMap<String, PlanBinding>>,
    /// Most records (collection `list`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
    /// Order of the records (collection `list`, ADR-0035).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sort: Option<crate::types::QueryOrder>,
    /// Record id binding (collection `detail` and `edit`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub record: Option<PlanBinding>,
    /// Anchor binding (collection `create`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anchor: Option<PlanBinding>,
    /// Fixed record values by field (collection `create`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub set: Option<BTreeMap<String, PlanConstant>>,
    /// Displayed fields or form controls (none in a `summary` view).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub fields: Vec<PlanViewField>,
    /// Links to other pages of the plan.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub links: Option<Vec<PlanLink>>,
    /// Submit control label (`edit`, `create`, `action`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub submit_label: Option<String>,
    /// Where the person goes after the form saved (`edit`, `create`; ADR-0039): `false` stays.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after_save: Option<Value>,
    /// The sequence of an `action` view (ADR-0018).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub steps: Option<Vec<crate::sequence::PlanStep>>,
    /// The labelled numbers of a `summary` view (ADR-0036).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tiles: Option<Vec<super::PlanSummaryTile>>,
    /// The breakdowns of a `summary` view.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub groups: Option<Vec<super::PlanSummaryGroup>>,
    /// The choice field a `board` view's columns group by (ADR-0038).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_by: Option<String>,
    /// Column labels by value (`board`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<BTreeMap<String, String>>,
    /// The moves a card may make (`board`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub moves: Option<Vec<super::BoardMove>>,
    /// Cards shown per column before the rest fold (`board`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub column_limit: Option<u32>,
}

/// A displayed field or a form control.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum PlanViewField {
    /// A displayed value.
    Display(Box<PlanDisplayField>),
    /// A form control for a record field.
    Edit(Box<PlanEditField>),
    /// A form input of an `action` view's steps.
    Input(crate::sequence::PlanInputField),
}

/// A form control for a record field.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanEditField {
    /// Record field.
    pub field: String,
    /// Label.
    pub label: String,
    /// Labels of enum values.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<BTreeMap<String, String>>,
    /// Shown only when this holds (ADR-0037).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub visible_when: Option<super::PlanRecordCondition>,
    /// Required while shown and this holds (ADR-0037).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub required_when: Option<super::PlanRecordCondition>,
}

/// A link to another page of the plan.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanLink {
    /// Link text.
    pub label: String,
    /// Target page id.
    pub page: String,
    /// Route context of the target.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context: Option<BTreeMap<String, PlanBinding>>,
}

/// One resource call of a plan view.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanSource {
    /// Resource name.
    pub resource: String,
    /// Input bindings by input field.
    pub input: BTreeMap<String, PlanBinding>,
}

/// One displayed field.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanDisplayField {
    /// Label.
    pub label: String,
    /// Bound or computed value (ADR-0037).
    pub value: super::PlanDisplayValue,
    /// `text` or `badge`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display: Option<String>,
    /// How each value of a choice field reads (ADR-0035).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<BTreeMap<String, String>>,
    /// Shown only when this holds (ADR-0037).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub visible_when: Option<super::PlanRecordCondition>,
}

/// A plan binding: exactly one of `const`, `context` and `field`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub enum PlanBinding {
    /// A literal.
    Const(Value),
    /// A field of the page's route context.
    Context(String),
    /// A field of the source's output (or list element, or record body).
    Field(String),
    /// A system field of the shown record or row (`id`, `createdAt`, `updatedAt`).
    Record(String),
}

/// A fixed value of a plan: a literal.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanConstant {
    /// The literal.
    #[serde(rename = "const")]
    pub value: Value,
}

/// One stored record with its system fields.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FeatureRecord {
    /// Record id.
    pub id: String,
    /// Optimistic version, from 1.
    pub version: u64,
    /// Creation time (RFC 3339, milliseconds, UTC).
    pub created_at: String,
    /// Last write time.
    pub updated_at: String,
    /// Actor id of the last write.
    pub updated_by: String,
    /// Record fields.
    pub body: Map<String, Value>,
}

impl WireDocument for FeatureRecord {
    const DOCUMENT: Document = Document::FeatureRecord;
}
