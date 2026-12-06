//! The `change-facts` document (ADR-0027): typed view, fact order and semantic checks.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::documents::Document;
use crate::types::{CollectionAccess, NavigationEntry, RecordOperation, WireDocument};

/// Change facts format version.
pub const CHANGE_FACTS_VERSION: u32 = 1;

/// What publishing (or restoring) a revision changes for one tenant (`change-facts`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChangeFacts {
    /// Format version (1).
    pub change_facts: u32,
    /// Feature id.
    pub feature: String,
    /// The installed revision, `None` for a first publish.
    pub installed: Option<RevisionRef>,
    /// The revision being published or restored.
    pub candidate: RevisionRef,
    /// Digest of the active contract the facts were derived with.
    pub contract: String,
    /// Digest of the capability catalog the facts were derived with.
    pub catalog: String,
    /// The facts, in [`Fact::order`] order.
    pub facts: Vec<Fact>,
}

impl WireDocument for ChangeFacts {
    const DOCUMENT: Document = Document::ChangeFacts;
}

/// A built revision: feature version and canonical manifest digest.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RevisionRef {
    /// Feature semver.
    pub version: String,
    /// `sha256:` of the canonical manifest.
    pub manifest: String,
}

/// One change fact, tagged by `fact`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "fact", rename_all_fields = "camelCase")]
pub enum Fact {
    /// First publish of the feature for this tenant.
    #[serde(rename = "feature.added")]
    FeatureAdded {
        /// Feature id.
        feature: String,
        /// Feature version.
        version: String,
    },
    /// A new page.
    #[serde(rename = "page.added")]
    PageAdded {
        /// Page id.
        page: String,
        /// URL segment.
        slug: String,
        /// Heading.
        title: String,
        /// Page surface.
        surface: String,
        /// Navigation entry, if any.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        navigation: Option<NavigationEntry>,
    },
    /// A removed page.
    #[serde(rename = "page.removed")]
    PageRemoved {
        /// Page id.
        page: String,
        /// URL segment.
        slug: String,
        /// Heading.
        title: String,
    },
    /// The audience of a new page.
    #[serde(rename = "audience.initial")]
    AudienceInitial {
        /// Page id.
        page: String,
        /// Page surface.
        surface: String,
        /// Audience roles (`None`: no audience).
        roles: Option<Vec<String>>,
        /// Roles the catalog declares the surface admits.
        surface_roles: Option<Vec<String>>,
        /// Every role is admitted by the surface (or there is no audience).
        within_surface: bool,
    },
    /// Roles added to an existing page's audience.
    #[serde(rename = "audience.widened")]
    AudienceWidened(AudienceChange),
    /// Roles removed from an existing page's audience.
    #[serde(rename = "audience.narrowed")]
    AudienceNarrowed(AudienceChange),
    /// A change to how the feature looks.
    #[serde(rename = "presentation")]
    Presentation {
        /// What changed.
        change: PresentationChange,
        /// The page, for page changes.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        page: Option<String>,
        /// Before (description, title, navigation entry or labels; null when none).
        before: Value,
        /// After.
        after: Value,
    },
    /// A new collection.
    #[serde(rename = "collection.added")]
    CollectionAdded {
        /// Collection name.
        collection: String,
        /// Its description.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        description: Option<String>,
        /// Schema version.
        version: u64,
        /// Page access class and anchor (`None`: no page access).
        access: Option<CollectionAccess>,
        /// Record fields.
        fields: Vec<String>,
        /// Required record fields.
        required: Vec<String>,
    },
    /// A schema change storage accepts for saved records.
    #[serde(rename = "schema.additive")]
    SchemaAdditive {
        /// Collection name.
        collection: String,
        /// Installed version.
        from_version: u64,
        /// Candidate version.
        to_version: u64,
        /// New optional fields.
        fields: Vec<String>,
        /// New indexes.
        indexes: Vec<String>,
        /// Other changed members (`description`, `maxRecordBytes`, `maxRecordsPerTenant`).
        changes: Vec<String>,
        /// Values added to existing choice fields (ADR-0035), by field name.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        choices: Vec<AddedChoices>,
        /// Pages that show or edit a new field.
        pages: Vec<String>,
    },
    /// Reserved: a restored schema lacks fields storage keeps untouched (never emitted in v1).
    #[serde(rename = "schema.retained")]
    SchemaRetained {
        /// Collection name.
        collection: String,
        /// Fields current records may have that the schema lacks.
        fields: Vec<String>,
    },
    /// A schema change storage refuses for saved records.
    #[serde(rename = "schema.breaking")]
    SchemaBreaking {
        /// Collection name.
        collection: String,
        /// The protocol's compatibility issues.
        issues: Vec<SchemaIssue>,
        /// Fields saved records may have that the candidate's schema lacks.
        fields: Vec<String>,
        /// Pages that showed those fields.
        pages: Vec<String>,
    },
    /// Record operations the pages use on a collection, before and after.
    #[serde(rename = "records.operations")]
    RecordsOperations {
        /// Collection name.
        collection: String,
        /// Before (sorted by name).
        before: Vec<RecordOperation>,
        /// After (sorted by name).
        after: Vec<RecordOperation>,
    },
    /// A newly required host resource.
    #[serde(rename = "resource.read")]
    ResourceRead(CapabilityUse),
    /// A newly required host action.
    #[serde(rename = "action.use")]
    ActionUse(CapabilityUse),
    /// A guard added.
    #[serde(rename = "guard.added")]
    GuardAdded(GuardChange),
    /// A guard changed.
    #[serde(rename = "guard.changed")]
    GuardChanged(GuardChange),
    /// A guard removed.
    #[serde(rename = "guard.removed")]
    GuardRemoved(GuardChange),
    /// Reserved (E5): an automation and the actions it calls.
    #[serde(rename = "automation.added")]
    AutomationAdded(Reserved),
    /// A replaceable region whose layout the candidate adds, changes or removes (ADR-0031).
    #[serde(rename = "region.replace")]
    RegionReplace(RegionReplace),
    /// A host menu whose profile the candidate adds, changes or drops (ADR-0041).
    #[serde(rename = "navigation.arrange")]
    NavigationArrange(NavigationArrange),
    /// Host entries of a menu the candidate newly hides (ADR-0041).
    #[serde(rename = "navigation.hide")]
    NavigationHide(NavigationHide),
    /// An artifact difference the deriver does not recognize.
    #[serde(rename = "unclassified")]
    Unclassified {
        /// Which kind of difference.
        reason: String,
        /// What it is about.
        subject: String,
        /// The page, if any.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        page: Option<String>,
    },
    /// The feature's counts after the change.
    #[serde(rename = "limits")]
    Limits {
        /// Pages.
        pages: u32,
        /// Collections.
        collections: u32,
    },
}

/// Roles added to or removed from an existing page's audience.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AudienceChange {
    /// Page id.
    pub page: String,
    /// Page surface.
    pub surface: String,
    /// The roles added or removed.
    pub roles: Vec<String>,
    /// Audience before (`None`: no audience).
    pub before: Option<Vec<String>>,
    /// Audience after.
    pub after: Option<Vec<String>>,
    /// Roles the catalog declares the surface admits.
    pub surface_roles: Option<Vec<String>>,
    /// Every role after the change is admitted by the surface (or there is no audience).
    pub within_surface: bool,
}

/// What a presentation fact changes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum PresentationChange {
    /// The feature description.
    #[serde(rename = "feature.description")]
    FeatureDescription,
    /// A page title.
    #[serde(rename = "page.title")]
    PageTitle,
    /// A navigation entry.
    #[serde(rename = "page.navigation")]
    PageNavigation,
    /// A page's content, with unchanged reads, writes and triggers.
    #[serde(rename = "page.content")]
    PageContent,
    /// The page a page belongs under (ADR-0039): its path and breadcrumbs.
    #[serde(rename = "page.parent")]
    PageParent,
    /// Where a page's forms go after a save (ADR-0039).
    #[serde(rename = "page.done")]
    PageDone,
}

/// Values a schema change adds to the `enum` of one existing string field (ADR-0035).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AddedChoices {
    /// Record field.
    pub field: String,
    /// The new values, in the order the field declares them.
    pub values: Vec<String>,
}

/// One protocol collection compatibility issue.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SchemaIssue {
    /// Issue code (`required_added`, `version_decreased`, ...).
    pub code: String,
    /// `<collection>` or `<collection>.<field>`.
    pub at: String,
}

/// A newly required resource or action.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CapabilityUse {
    /// Resource or action name.
    pub name: String,
    /// The contract's description.
    pub description: String,
    /// Pages that use it.
    pub pages: Vec<String>,
}

/// A guard module on a hook, before and after.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GuardChange {
    /// Hook name.
    pub hook: String,
    /// Module digest before.
    pub before: Option<String>,
    /// Module digest after.
    pub after: Option<String>,
}

/// How a candidate changes a replaceable region (ADR-0031).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RegionChange {
    /// The tenant had no layout for the region from this feature.
    Added,
    /// The layout differs.
    Changed,
    /// The candidate stops replacing the region: the host's default comes back.
    Removed,
}

/// A replaceable region's layout, in plain terms.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RegionReplace {
    /// Region (slot) name.
    pub region: String,
    /// How people know the region (catalog label or description).
    pub label: String,
    /// Added, changed or removed.
    pub change: RegionChange,
    /// The candidate's rows, each row's cells side by side (empty when removed).
    pub rows: Vec<Vec<RegionCell>>,
    /// The region's host blocks the layout leaves out.
    pub hidden: Vec<BlockLabel>,
}

/// A host block and the label people read for it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BlockLabel {
    /// The block (contract component).
    pub block: String,
    /// Its label (catalog label, else the block name).
    pub label: String,
}

/// One cell of a region layout.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum RegionCell {
    /// A host block.
    Block(BlockLabel),
    /// The feature's own content.
    Content(RegionContent),
}

/// The feature's own content in a region cell.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RegionContent {
    /// The title it shows (empty without one).
    pub content: String,
}

/// One link of a menu in plain terms (ADR-0041).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged, deny_unknown_fields)]
pub enum MenuFactLink {
    /// A host entry.
    Entry {
        /// Entry id.
        entry: String,
        /// The label it shows.
        label: String,
        /// The tenant cannot change it (omitted when false).
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        reserved: bool,
    },
    /// A feature page.
    Page {
        /// Page slug.
        page: String,
        /// The label it shows.
        label: String,
    },
}

impl MenuFactLink {
    /// The label it shows.
    #[must_use]
    pub fn label(&self) -> &str {
        match self {
            Self::Entry { label, .. } | Self::Page { label, .. } => label,
        }
    }
}

/// One item of a menu sketch: a link or a named group of links.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged, deny_unknown_fields)]
pub enum MenuSketchItem {
    /// A named group.
    Group {
        /// Its label.
        group: String,
        /// Its links.
        items: Vec<MenuFactLink>,
    },
    /// A link.
    Link(MenuFactLink),
}

/// A link shown under another label.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MenuRename {
    /// The host entry, if it is one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entry: Option<String>,
    /// The page, if it is one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page: Option<String>,
    /// Its own label.
    pub from: String,
    /// The label the menu shows.
    pub to: String,
}

/// A host menu whose profile changes (ADR-0041).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NavigationArrange {
    /// Menu (slot) name.
    pub menu: String,
    /// How people know the menu.
    pub label: String,
    /// Added, changed or removed (the region change kinds).
    pub change: RegionChange,
    /// The menu before.
    pub before: Vec<MenuSketchItem>,
    /// The menu after.
    pub after: Vec<MenuSketchItem>,
    /// Links shown under another label after the change.
    pub renamed: Vec<MenuRename>,
    /// Every link hidden after the change.
    pub hidden: Vec<MenuFactLink>,
}

/// Host entries a menu profile newly hides (ADR-0041).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NavigationHide {
    /// Menu (slot) name.
    pub menu: String,
    /// How people know the menu.
    pub label: String,
    /// The entries, with their labels.
    pub entries: Vec<MenuEntryLabel>,
}

/// A host entry and its label.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MenuEntryLabel {
    /// Entry id.
    pub entry: String,
    /// Its label.
    pub label: String,
}

/// A reserved fact kind's subject.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Reserved {
    /// What it is about.
    pub subject: String,
}

/// Fact kinds in document order.
pub const FACT_KINDS: [&str; 23] = [
    "feature.added",
    "page.added",
    "page.removed",
    "audience.initial",
    "audience.widened",
    "audience.narrowed",
    "presentation",
    "collection.added",
    "schema.additive",
    "schema.retained",
    "schema.breaking",
    "records.operations",
    "resource.read",
    "action.use",
    "guard.added",
    "guard.changed",
    "guard.removed",
    "automation.added",
    "region.replace",
    "navigation.arrange",
    "navigation.hide",
    "unclassified",
    "limits",
];

impl Fact {
    /// The `fact` kind.
    #[must_use]
    pub const fn kind(&self) -> &'static str {
        match self {
            Self::FeatureAdded { .. } => "feature.added",
            Self::PageAdded { .. } => "page.added",
            Self::PageRemoved { .. } => "page.removed",
            Self::AudienceInitial { .. } => "audience.initial",
            Self::AudienceWidened(_) => "audience.widened",
            Self::AudienceNarrowed(_) => "audience.narrowed",
            Self::Presentation { .. } => "presentation",
            Self::CollectionAdded { .. } => "collection.added",
            Self::SchemaAdditive { .. } => "schema.additive",
            Self::SchemaRetained { .. } => "schema.retained",
            Self::SchemaBreaking { .. } => "schema.breaking",
            Self::RecordsOperations { .. } => "records.operations",
            Self::ResourceRead(_) => "resource.read",
            Self::ActionUse(_) => "action.use",
            Self::GuardAdded(_) => "guard.added",
            Self::GuardChanged(_) => "guard.changed",
            Self::GuardRemoved(_) => "guard.removed",
            Self::AutomationAdded(_) => "automation.added",
            Self::RegionReplace(_) => "region.replace",
            Self::NavigationArrange(_) => "navigation.arrange",
            Self::NavigationHide(_) => "navigation.hide",
            Self::Unclassified { .. } => "unclassified",
            Self::Limits { .. } => "limits",
        }
    }

    /// What the fact is about, for ordering facts of one kind: the page, collection, resource,
    /// action or hook (empty for feature-wide facts).
    #[must_use]
    pub fn subject(&self) -> String {
        match self {
            Self::FeatureAdded { feature, .. } => feature.clone(),
            Self::PageAdded { page, .. }
            | Self::PageRemoved { page, .. }
            | Self::AudienceInitial { page, .. }
            | Self::AudienceWidened(AudienceChange { page, .. })
            | Self::AudienceNarrowed(AudienceChange { page, .. }) => page.clone(),
            Self::Presentation { page, .. } => page.clone().unwrap_or_default(),
            Self::CollectionAdded { collection, .. }
            | Self::SchemaAdditive { collection, .. }
            | Self::SchemaRetained { collection, .. }
            | Self::SchemaBreaking { collection, .. }
            | Self::RecordsOperations { collection, .. } => collection.clone(),
            Self::ResourceRead(CapabilityUse { name, .. })
            | Self::ActionUse(CapabilityUse { name, .. }) => name.clone(),
            Self::GuardAdded(GuardChange { hook, .. })
            | Self::GuardChanged(GuardChange { hook, .. })
            | Self::GuardRemoved(GuardChange { hook, .. }) => hook.clone(),
            Self::AutomationAdded(Reserved { subject }) => subject.clone(),
            Self::RegionReplace(RegionReplace { region, .. }) => region.clone(),
            Self::NavigationArrange(NavigationArrange { menu, .. })
            | Self::NavigationHide(NavigationHide { menu, .. }) => menu.clone(),
            Self::Unclassified { page, .. } => page.clone().unwrap_or_default(),
            Self::Limits { .. } => String::new(),
        }
    }

    /// Position of the fact's kind in [`FACT_KINDS`].
    #[must_use]
    pub fn order(&self) -> usize {
        let kind = self.kind();
        FACT_KINDS
            .iter()
            .position(|known| *known == kind)
            .unwrap_or(FACT_KINDS.len())
    }
}

/// Semantic checks of a schema-valid `change-facts` value: exactly one `limits` fact, and a
/// `feature.added` fact exactly when `installed` is null.
pub(crate) fn check_change_facts(value: &Value) -> Result<(), String> {
    let facts = value["facts"].as_array().map_or(&[][..], Vec::as_slice);
    let count = |kind: &str| facts.iter().filter(|fact| fact["fact"] == kind).count();
    if count("limits") != 1 {
        return Err("facts must have exactly one `limits` fact".to_owned());
    }
    let first_publish = value["installed"].is_null();
    if (count("feature.added") > 0) != first_publish {
        return Err("a `feature.added` fact appears exactly when `installed` is null".to_owned());
    }
    if count("feature.added") > 1 {
        return Err("at most one `feature.added` fact".to_owned());
    }
    Ok(())
}
