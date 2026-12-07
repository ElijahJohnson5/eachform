//! What a host registers: contract data (names, versions, descriptions, JSON Schemas,
//! permissions, allowlists) and, for resources, the host's own resolver. Schemas are
//! `serde_json::Value` JSON Schema 2020-12 objects; [`crate::protocol_schema`] gives a protocol
//! document's schema to register as it is.
//!
//! Everything here is data plus the host's own rules (resource handlers; record, access-class and
//! page authorizers), so later work can add fields without breaking callers that start from
//! `..Default::default()`. A missing authorizer refuses (fail closed). An action's handler is
//! registered beside its options ([`crate::EachformServerBuilder::action_with`]).

use std::fmt;
use std::sync::Arc;

use serde_json::Value;

use crate::authorize::{AccessAuthorizer, PageAuthorizer, RecordAuthorizer};
use crate::resource::ResourceHandler;

/// `Clone`, `Default` and `Debug` for an options struct generic over the host's session type,
/// without bounds on it (the host type only appears behind `Arc<dyn …>`).
macro_rules! host_options {
    ($name:ident { $($field:ident),* $(,)? }) => {
        impl<H> Clone for $name<H> {
            fn clone(&self) -> Self {
                Self { $($field: self.$field.clone()),* }
            }
        }
        impl<H> Default for $name<H> {
            fn default() -> Self {
                Self { $($field: Default::default()),* }
            }
        }
        impl<H> fmt::Debug for $name<H> {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.debug_struct(stringify!($name)).finish_non_exhaustive()
            }
        }
    };
}

/// Provider metadata for the Capability Catalog (what feature authoring may use).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CatalogOptions {
    /// Offer this capability to feature authoring (once its permissions and meaning are
    /// reviewed).
    pub authorable: Option<bool>,
    /// What the data means where the schema cannot say (1-2000 characters).
    pub meaning: Option<String>,
    /// Entities that fields of the schemas name (at most 16).
    pub relationships: Vec<CatalogRelationship>,
    /// Actions: what the action changes (1-2000 characters).
    pub effect: Option<String>,
    /// Roles this capability is for (1-16 distinct role names).
    pub roles: Option<Vec<String>>,
}

/// A `names` relationship: `field` (a JSON Pointer into the schemas) names an `entity`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CatalogRelationship {
    /// JSON Pointer, e.g. `/items/id`.
    pub field: String,
    /// Lower camel-case entity name, e.g. `job`.
    pub entity: String,
    /// The capability the entity can be read with, e.g. `resource:jobs.get`.
    pub target: Option<String>,
    /// The sibling field holding a display label, e.g. `/items/title`.
    pub label: Option<String>,
    /// Free text.
    pub description: Option<String>,
}

/// A host resource: typed read-only data a feature's panel may show.
#[derive(Clone)]
pub struct ResourceOptions<H> {
    /// Contract version (semver).
    pub version: String,
    /// What it returns.
    pub description: String,
    /// Input JSON Schema.
    pub input: Value,
    /// Output JSON Schema; the resolver's value must match it.
    pub output: Value,
    /// Permissions that guard it (each declared on the server).
    pub permissions: Vec<String>,
    /// Catalog metadata.
    pub catalog: Option<CatalogOptions>,
    /// The host's authorization and resolver.
    pub handler: Arc<dyn ResourceHandler<H>>,
}

impl<H> ResourceOptions<H> {
    /// A resource without permissions or catalog metadata.
    pub fn new(
        version: impl Into<String>,
        description: impl Into<String>,
        input: Value,
        output: Value,
        handler: impl ResourceHandler<H> + 'static,
    ) -> Self {
        Self {
            version: version.into(),
            description: description.into(),
            input,
            output,
            permissions: Vec::new(),
            catalog: None,
            handler: Arc::new(handler),
        }
    }
}

impl<H> fmt::Debug for ResourceOptions<H> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ResourceOptions")
            .field("version", &self.version)
            .field("description", &self.description)
            .field("permissions", &self.permissions)
            .finish_non_exhaustive()
    }
}

/// A host action's contract. Its handler and timeout are an [`crate::ActionRunner`], given to
/// [`crate::EachformServerBuilder::action_with`]; registered with
/// [`crate::EachformServerBuilder::action`] alone, every call answers `action_unavailable`.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ActionOptions {
    /// Contract version (semver).
    pub version: String,
    /// What it does.
    pub description: String,
    /// Input JSON Schema.
    pub input: Value,
    /// Output JSON Schema.
    pub output: Value,
    /// Permissions that guard it.
    pub permissions: Vec<String>,
    /// Catalog metadata (`effect` makes it usable as a plan step).
    pub catalog: Option<CatalogOptions>,
}

/// Problem codes for a guard's denial and unavailability (`^[a-z][a-z0-9_.]{0,63}$`).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct GuardErrorCodes {
    /// Default `guard_denied`.
    pub denied: Option<String>,
    /// Default `guard_unavailable`.
    pub unavailable: Option<String>,
}

/// A guard hook: installed features' guards decide on a host-built input snapshot inside the
/// host's authoritative mutation. Mode `guard`, failure policy `deny`.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct HookOptions {
    /// Contract version (semver).
    pub version: String,
    /// Where the host calls it.
    pub description: String,
    /// Input snapshot JSON Schema.
    pub input: Value,
    /// Deadline for the whole evaluation, 1-100 ms.
    pub deadline_ms: u64,
    /// Problem codes.
    pub error_codes: GuardErrorCodes,
    /// Catalog metadata.
    pub catalog: Option<CatalogOptions>,
}

/// A slot's feature-owned records: which collections of which features its panels may read and
/// save, and the host's rule for each record. Without storage, panels that need records are left
/// out.
pub struct SlotRecords<H> {
    /// Feature id → collection names; `None` allows every collection (subject to `authorize`).
    pub collections: Option<Vec<(String, Vec<String>)>>,
    /// May this actor read or write this record? `None` refuses every record.
    pub authorize: Option<Arc<dyn RecordAuthorizer<H>>>,
}

host_options!(SlotRecords {
    collections,
    authorize
});

/// The entity an access class anchors records to.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Anchor {
    /// Lower camel-case entity name, e.g. `job`.
    pub entity: String,
    /// The context property holding the entity id, e.g. `jobId`.
    pub context: Option<String>,
}

/// Which anchor values take no writes (ADR-0039).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct WritableAnchor {
    /// Field of the anchored entity, e.g. `status`.
    pub field: String,
    /// Values that refuse writes (1-8 distinct).
    pub not: Vec<String>,
    /// Why (1-500 characters).
    pub description: String,
}

/// A class of feature records and who may do what with them (ADR-0016).
pub struct AccessClassOptions<H> {
    /// What the records are.
    pub description: String,
    /// The entity records are anchored to.
    pub anchor: Anchor,
    /// `read`, `list`, `create`, `update` and/or `transition`, each once.
    pub operations: Vec<String>,
    /// Operation → role names that may perform it (each one of `operations`).
    pub roles: Vec<(String, Vec<String>)>,
    /// Anchor values that take no writes.
    pub writable: Option<WritableAnchor>,
    /// May this actor perform the operation on records with this anchor (after `roles`)?
    /// `None` refuses every operation.
    pub authorize: Option<Arc<dyn AccessAuthorizer<H>>>,
}

host_options!(AccessClassOptions {
    description,
    anchor,
    operations,
    roles,
    writable,
    authorize,
});

/// A slot: a place in the host UI where installed features render panels.
pub struct SlotOptions<H> {
    /// Contract version (semver).
    pub version: String,
    /// Where it is.
    pub description: String,
    /// Slot context JSON Schema (what the page passes, e.g. `{ jobId }`).
    pub context: Value,
    /// Permissions every panel here needs, whatever it reads or calls; may be empty.
    pub permissions: Vec<String>,
    /// Resources panels may read (registered before the slot). Each keeps its own permissions,
    /// which need not be among the slot's: the runtime withholds a panel reading a resource
    /// whose permissions its installation was not granted.
    pub resources: Vec<String>,
    /// Actions panels may trigger (registered before the slot; their permissions as for
    /// resources).
    pub actions: Vec<String>,
    /// Feature-owned records.
    pub records: Option<SlotRecords<H>>,
    /// Access classes, by kebab-case name.
    pub access_classes: Vec<(String, AccessClassOptions<H>)>,
    /// Catalog metadata.
    pub catalog: Option<CatalogOptions>,
}

host_options!(SlotOptions {
    version,
    description,
    context,
    permissions,
    resources,
    actions,
    records,
    access_classes,
    catalog,
});

/// Where a page surface appears in the host's navigation.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PageNavigation {
    /// Lower camel-case placement, e.g. `main`.
    pub placement: String,
    /// What the navigation is.
    pub description: String,
}

/// A page surface: whole feature pages under a host route.
pub struct PageSurfaceOptions<H> {
    /// Contract version (semver).
    pub version: String,
    /// What the pages are.
    pub description: String,
    /// Page context JSON Schema.
    pub context: Value,
    /// Permissions every page here needs, whatever it reads or calls; may be empty.
    pub permissions: Vec<String>,
    /// Resources pages may read. Each keeps its own permissions, which need not be among the
    /// surface's: the runtime withholds a page reading a resource whose permissions its
    /// installation was not granted.
    pub resources: Vec<String>,
    /// Actions pages may trigger (their permissions as for resources).
    pub actions: Vec<String>,
    /// Feature-owned records.
    pub records: Option<SlotRecords<H>>,
    /// The context property naming the record a page shows.
    pub record_context: Option<String>,
    /// Access classes, by kebab-case name.
    pub access_classes: Vec<(String, AccessClassOptions<H>)>,
    /// Its navigation entry, if any.
    pub navigation: Option<PageNavigation>,
    /// Catalog metadata.
    pub catalog: Option<CatalogOptions>,
    /// May this actor see this page (`navigate`: list it; `open`: render and submit it)?
    /// `None` refuses every page.
    pub authorize: Option<Arc<dyn PageAuthorizer<H>>>,
}

host_options!(PageSurfaceOptions {
    version,
    description,
    context,
    permissions,
    resources,
    actions,
    records,
    record_context,
    access_classes,
    navigation,
    catalog,
    authorize,
});

/// A host component a feature's tree may place (`hostBlock`), or a block a region places.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ComponentOptions {
    /// Contract version (semver).
    pub version: String,
    /// What it shows.
    pub description: String,
    /// Short name people read (1-64 characters; required for a block).
    pub label: Option<String>,
    /// Props JSON Schema.
    pub props: Value,
    /// Catalog metadata.
    pub catalog: Option<CatalogOptions>,
}

/// A replaceable region (ADR-0031): a slot whose layout features may replace with the host's
/// blocks.
pub struct RegionOptions<H> {
    /// Contract version (semver).
    pub version: String,
    /// Where it is.
    pub description: String,
    /// Short name people read (1-64 characters).
    pub label: String,
    /// Region context JSON Schema; every block takes exactly it as props.
    pub context: Value,
    /// Registered blocks a layout may place (1-16).
    pub blocks: Vec<String>,
    /// Permissions every layout here needs, whatever it reads; may be empty.
    pub permissions: Vec<String>,
    /// Resources a layout may read (each with its own permissions, as for slots).
    pub resources: Vec<String>,
    /// Access classes (list and read only).
    pub access_classes: Vec<(String, AccessClassOptions<H>)>,
    /// Resolution budget, 100-5000 ms (default 450).
    pub timeout_ms: Option<u64>,
    /// Catalog metadata.
    pub catalog: Option<CatalogOptions>,
}

host_options!(RegionOptions {
    version,
    description,
    label,
    context,
    blocks,
    permissions,
    resources,
    access_classes,
    timeout_ms,
    catalog,
});

/// One entry of a host menu.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct NavEntry {
    /// Kebab-case id, at most 32 characters.
    pub id: String,
    /// 1-32 characters without surrounding spaces.
    pub label: String,
    /// App path starting with one `/`.
    pub href: String,
    /// Reserved entries only lead or trail the menu and are never hidden.
    pub reserved: bool,
    /// Roles that see it; `None` for everyone.
    pub roles: Option<Vec<String>>,
}

/// The feature pages a menu lists.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct NavPages {
    /// A page surface registered with navigation.
    pub surface: String,
    /// A page's link, with `{slug}` replaced by its slug, e.g. `/custom/{slug}`.
    pub href: String,
}

/// A host menu (ADR-0041), resolved by [`crate::EachformServer::resolve_navigation`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct NavigationOptions {
    /// Contract version (semver).
    pub version: String,
    /// Where it is.
    pub description: String,
    /// 1-32 characters.
    pub label: String,
    /// 1-24 entries.
    pub entries: Vec<NavEntry>,
    /// The feature pages it lists.
    pub pages: Option<NavPages>,
    /// Resolution budget, 100-5000 ms (default 450).
    pub timeout_ms: Option<u64>,
    /// Catalog metadata.
    pub catalog: Option<CatalogOptions>,
}
