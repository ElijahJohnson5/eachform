//! Local installations (Phase 1): `eachform.local.json`, its contract bundle and feature bundles.
//!
//! [`Installations::load`] reads and verifies everything up front and refuses on the first
//! inconsistency; nothing is loaded lazily, so a loaded value is a complete, verified state for
//! one generation (spec §5.2: one generation pinned per request). Signed snapshots replace this
//! file in Phase 3.
//!
//! Checks, in order (the protocol's `local-installation-config` rules first, then the runtime's):
//!
//! 1. The config decodes as a protocol `local-installation-config` (shape, names, bounds, path
//!    syntax, installations of configured features, each listed once).
//! 2. Every path resolves (after symlinks) inside the config file's directory; every bundle file
//!    inside its bundle directory. Files are opened without following a final symlink and
//!    without blocking (`O_NOFOLLOW | O_NONBLOCK`), must be regular files (checked on the open
//!    descriptor), must still be inside their directory as opened (the descriptor's own path,
//!    which closes the race between resolving and opening), and are size-capped before and while
//!    they are read (WP-P1R finding 8).
//! 3. The contract bundle decodes as a protocol `contract-bundle` for the same app and
//!    environment, and every embedded schema compiles offline.
//! 4. Each manifest decodes as a protocol `feature-manifest` whose `id` is its config key; every
//!    referenced file matches its sha256 digest; every `requires` entry exists in the contract and
//!    its range admits the declared version; requested permissions are declared by the contract.
//! 5. Guard modules load through [`SandboxEngine::load`] (shape pre-check + compile budget probe).
//!    UI trees decode as protocol `ui-tree` documents, their data resources are in
//!    `requires.resources`, and the panel built from each (id from the file name, canonical size)
//!    is a valid `slot-resolution` panel.
//! 6. Grants are a subset of the manifest's permissions and the contract's permissions; granted
//!    collections (`collections`, absent = none) are declared by the feature's storage.
//!
//! Phase 2 additions (the protocol's canonical Phase 2 documents):
//!
//! 7. When the config pins them, the contract's and each manifest's canonical digest
//!    (`contractDigest`, `manifestDigest`) match; otherwise the configuration is refused.
//! 8. A manifest's `storage` file is a valid protocol `feature-storage` document (after its
//!    digest check).
//! 9. Every UI tree fits its feature's storage (`check_tree_storage`: record sources and
//!    `saveRecord`s name declared collections, each saving form's fields are properties of a
//!    matching type and cover the required ones) and the runtime's stricter text-input rules
//!    (no text input on an enumerated property, none longer than the property's `maxLength`);
//!    every action a form (`thenAction`) or button triggers is in `requires.actions` and the
//!    contract, every permission it needs is requested by the manifest (so an installation can
//!    be granted it), and its input names fields of the action's closed input schema and covers
//!    the required ones. The panel as it will be served (record reads, collections, forms and
//!    actions) passes the protocol's `slot-resolution` checks. Whether an installation's grants
//!    cover the actions is decided per request by `resolve-slot`, which withholds the panel
//!    otherwise (as for resources).
//!
//! M2 slice 3 additions (pages, ADR-0015):
//!
//! 10. Every page's UI tree decodes as a protocol `ui-tree` with the rule 9 checks, has no form
//!     or button (the page submit path does not exist yet), and the page as it will be served is
//!     a valid `page-resolution`. `requires.pageSurfaces` entries are checked like rule 4.
//! 11. Per tenant, no two installed pages share a slug on one page surface.
//!
//! M2 slice 4 additions (feature-owned collections on pages, ADR-0016):
//!
//! 12. In a slot tree, a `query` source lists only a collection with an access class, and a
//!     `link` (or a board card or summary tile link) opens only a page of the same feature;
//!     `createRecord` forms and action sequences are refused (pages only). A page tree has no button; each of its forms saves or creates a record
//!     and triggers no host action; every collection it reads, lists or writes has a page
//!     access class (`access`); every link opens a page of the same feature on the same surface.
//!     (This replaces rule 10's "no form".)
//! 13. `collectionOperations` name granted collections. Per request, a panel that performs an
//!     operation on a collection with `access` that the installation's `collectionOperations`
//!     do not list is withheld (not found), like an ungranted collection.
//!
//! M3 slice 2 additions (action sequences, ADR-0018):
//!
//! 14. A page form may run an action sequence (`steps`) instead of writing a record; slot trees
//!     cannot. Each action step is checked like a `thenAction` (requested, declared, grantable,
//!     input fields of its schema), and a transition step is the `transition` operation on the
//!     collection of the record source it moves, so per request the page is withheld unless the
//!     installation's `collectionOperations` grant it (rule 13) and its grants cover every action.
//!
//! The build worker (`crates/build-worker`) checks the artifacts it builds with the same rules:
//! [`verify_feature_bundle`] runs rules 4, 5, 8 and 9 on one bundle directory, and
//! [`contract_schemas`] compiles a contract's schemas as the runtime does.
//!
//! [`SandboxEngine::load`]: crate::sandbox::SandboxEngine::load

mod bundle;
mod files;
mod guard_set;
mod load;
mod page_place;
mod panels;
mod steps;
mod trees;

pub use bundle::verify_feature_bundle;
pub use load::contract_schemas;
pub use page_place::{PagePlace, page_place};

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use eachform_protocol::{
    CollectionDefinition, ContractBundle, DataRequest, DataRequestTemplate, Expression,
    FeatureManifest, FeaturePage, FeatureStorage, RecordLocator, RecordOperation, ResolvedAction,
    ResolvedCreate, ResolvedForm, ResolvedPanel, ResolvedQuery, ResolvedRecord, TreeTrigger,
    UiTree,
};
use jsonschema::Validator;
use serde_json::{Map, Value};

use crate::sandbox::GuardModule;

/// Largest `tests` file whose digest is checked.
const MAX_AUX_FILE_BYTES: u64 = 1024 * 1024;
/// Largest number of schema errors quoted in a diagnostic.
const MAX_REPORTED_ERRORS: usize = 3;

/// Why the configuration was refused. The message names the file and the rule; it never quotes
/// key material (there is none in these files) and quotes at most names and paths.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{0}")]
pub struct ConfigError(String);

impl ConfigError {
    pub(crate) fn new(message: impl Into<String>) -> Self {
        Self(message.into())
    }
}

fn fail<T>(message: impl Into<String>) -> Result<T, ConfigError> {
    Err(ConfigError::new(message))
}

/// A fully loaded and verified installation state for one generation.
#[derive(Debug)]
pub struct Installations {
    app_id: String,
    environment: String,
    generation: u64,
    digest: String,
    contract: ContractBundle,
    schemas: BTreeMap<String, Validator>,
    tenants: BTreeMap<String, Vec<Installation>>,
}

/// A verified feature bundle.
#[derive(Debug)]
pub struct LoadedFeature {
    manifest: FeatureManifest,
    /// sha256 of the manifest file's bytes (its own digests bind every other bundle file).
    manifest_digest: String,
    guards: BTreeMap<String, GuardModule>,
    panels: BTreeMap<String, LoadedPanel>,
    /// Page panels by page id (each panel's id is its page id).
    pages: BTreeMap<String, LoadedPanel>,
    /// The verified `feature-storage` declaration, if the manifest has one.
    storage: Option<FeatureStorage>,
}

impl LoadedFeature {
    /// The verified manifest.
    #[must_use]
    pub fn manifest(&self) -> &FeatureManifest {
        &self.manifest
    }

    /// The loaded guard module for `hook` (none when verified without an engine).
    #[must_use]
    pub fn guard(&self, hook: &str) -> Option<&GuardModule> {
        self.guards.get(hook)
    }

    /// The feature's panel for `slot`, if it has one.
    #[must_use]
    pub fn panel(&self, slot: &str) -> Option<&LoadedPanel> {
        self.panels.get(slot)
    }

    /// The feature's panel for page `id`, if it has that page.
    #[must_use]
    pub fn page_panel(&self, id: &str) -> Option<&LoadedPanel> {
        self.pages.get(id)
    }
}

/// A feature's UI for one slot.
#[derive(Debug)]
pub struct LoadedPanel {
    /// The UI tree file's name without extension.
    pub panel_id: String,
    /// The decoded protocol `ui-tree`.
    pub tree: UiTree,
    /// Declarations of the collections the tree's record sources, queries and record forms name
    /// (empty without any).
    pub collections: BTreeMap<String, CollectionDefinition>,
    /// The record operations the tree performs per collection: a record source reads, a query
    /// lists, `saveRecord` updates (or, outside an access class, writes), `createRecord` creates.
    pub operations: BTreeMap<String, BTreeSet<RecordOperation>>,
    /// Every action the tree's forms and buttons trigger, with the contract's version.
    pub actions: BTreeMap<String, ResolvedAction>,
}

impl LoadedPanel {
    /// The panel as served for one request: each resource call's input from `input`, each
    /// record read's and `saveRecord`'s id from `record_id`, each query `where` and
    /// `createRecord` `set` value from `scalar`, plus the panel's collections, forms and
    /// actions. The first error a closure returns withholds the panel.
    ///
    /// # Errors
    ///
    /// The first error of `input`, `record_id` or `scalar`.
    pub fn resolve<E>(
        &self,
        feature: &str,
        mut input: impl FnMut(&DataRequestTemplate) -> Result<Map<String, Value>, E>,
        mut record_id: impl FnMut(&Expression) -> Result<String, E>,
        mut scalar: impl FnMut(&Expression) -> Result<Value, E>,
    ) -> Result<ResolvedPanel, E> {
        let mut data = BTreeMap::new();
        for (key, template) in &self.tree.data {
            let request = DataRequest {
                resource: template.resource.clone(),
                input: input(template)?,
            };
            data.insert(key.clone(), request);
        }
        let mut record = |locator: &RecordLocator| -> Result<ResolvedRecord, E> {
            Ok(ResolvedRecord {
                collection: locator.collection.clone(),
                id: record_id(&locator.id)?,
            })
        };
        let mut records = BTreeMap::new();
        for (key, locator) in &self.tree.records {
            records.insert(key.clone(), record(locator)?);
        }
        let mut values = |expressions: Option<&BTreeMap<String, Expression>>| {
            let mut out = BTreeMap::new();
            for (field, expression) in expressions.into_iter().flatten() {
                out.insert(field.clone(), scalar(expression)?);
            }
            Ok::<_, E>(out)
        };
        let mut queries = BTreeMap::new();
        for (key, query) in &self.tree.queries {
            let resolved = ResolvedQuery {
                collection: query.collection.clone(),
                filter: values(query.filter.as_ref())?,
                limit: query.effective_limit(),
            };
            queries.insert(key.clone(), resolved);
        }
        let mut forms = BTreeMap::new();
        for trigger in self.tree.triggers() {
            if let TreeTrigger::Form { id, submit } = trigger {
                let save_record = submit.save_record.as_ref().map(&mut record).transpose()?;
                let create_record = match &submit.create_record {
                    Some(create) => Some(ResolvedCreate {
                        collection: create.collection.clone(),
                        set: values(create.set.as_ref())?,
                    }),
                    None => None,
                };
                let then_action = submit.then_action.as_ref().map(|call| call.name.clone());
                let steps = steps::resolve(&self.tree, submit, &mut record)?;
                forms.insert(
                    id.to_owned(),
                    ResolvedForm {
                        save_record,
                        create_record,
                        then_action,
                        steps,
                    },
                );
            }
        }
        Ok(ResolvedPanel {
            feature: feature.to_owned(),
            panel_id: self.panel_id.clone(),
            tree: self.tree.clone(),
            data,
            records,
            queries,
            collections: self.collections.clone(),
            forms,
            actions: self.actions.clone(),
        })
    }
}

/// One feature installed for one tenant.
#[derive(Debug, Clone)]
pub struct Installation {
    feature: Arc<LoadedFeature>,
    /// Managed mode: the artifact descriptor digest this installation runs (ADR-0021).
    artifact: Option<String>,
    grants: BTreeSet<String>,
    /// Storage collections granted to this installation (each declared by the feature).
    collections: BTreeSet<String>,
    /// Record operations granted per collection, for collections with a page access class.
    operations: BTreeMap<String, BTreeSet<RecordOperation>>,
}

impl Installation {
    /// Feature id.
    #[must_use]
    pub fn feature_id(&self) -> &str {
        &self.feature.manifest.id
    }

    /// The feature's manifest.
    #[must_use]
    pub fn manifest(&self) -> &FeatureManifest {
        &self.feature.manifest
    }

    /// The exact artifact this installation runs: the artifact descriptor digest in managed mode,
    /// the manifest digest in local mode. A guard set names guards by it (ADR-0021).
    #[must_use]
    pub fn artifact(&self) -> &str {
        self.artifact
            .as_deref()
            .unwrap_or(&self.feature.manifest_digest)
    }

    /// Permissions granted to this installation.
    #[must_use]
    pub fn grants(&self) -> &BTreeSet<String> {
        &self.grants
    }

    /// The feature's panel for `slot`, if it has one.
    #[must_use]
    pub fn panel(&self, slot: &str) -> Option<&LoadedPanel> {
        self.feature.panels.get(slot)
    }

    /// The feature's pages on `surface`: page id, page and its panel, in page-id order.
    pub fn pages_on<'a>(
        &'a self,
        surface: &'a str,
    ) -> impl Iterator<Item = (&'a str, &'a FeaturePage, &'a LoadedPanel)> + 'a {
        self.feature
            .manifest
            .pages
            .iter()
            .filter(move |(_, page)| page.surface == surface)
            .filter_map(|(id, page)| Some((id.as_str(), page, self.feature.pages.get(id)?)))
    }

    /// The feature's declaration of collection `name`, if its storage declares it.
    #[must_use]
    pub fn collection(&self, name: &str) -> Option<&CollectionDefinition> {
        self.feature.storage.as_ref()?.collections.get(name)
    }

    /// Storage collections granted to this installation.
    #[must_use]
    pub fn granted_collections(&self) -> &BTreeSet<String> {
        &self.collections
    }

    /// Whether this installation may read and write collection `name`: the feature's storage
    /// declares it **and** the installation grants it (`collections` in the
    /// `local-installation-config`; spec §4.5, "a feature cannot authorize itself"). Absent
    /// grants mean none (WP-P2R finding 2).
    #[must_use]
    pub fn collection_granted(&self, name: &str) -> bool {
        self.collection(name).is_some() && self.collections.contains(name)
    }

    /// Whether this installation may perform `operation` on collection `name`: the collection
    /// is granted, and when it has a page access class (`access`), the installation's
    /// `collectionOperations` list the operation (absent means none; ADR-0016).
    #[must_use]
    pub fn operation_granted(&self, name: &str, operation: RecordOperation) -> bool {
        let Some(collection) = self.collection(name) else {
            return false;
        };
        self.collections.contains(name)
            && (collection.access.is_none()
                || self
                    .operations
                    .get(name)
                    .is_some_and(|granted| granted.contains(&operation)))
    }
}

/// What identifies one generation's state.
#[derive(Debug, Clone)]
pub(crate) struct Header {
    /// Application id (local) or slug (managed) served.
    pub(crate) app_id: String,
    /// Environment name served.
    pub(crate) environment: String,
    /// Generation.
    pub(crate) generation: u64,
    /// Content digest (local) or snapshot object digest (managed).
    pub(crate) digest: String,
}

/// One installation to assemble: a local config entry or a snapshot entry.
#[derive(Debug)]
pub(crate) struct InstallationEntry {
    /// Where it came from, for errors.
    pub(crate) at: String,
    /// External tenant id.
    pub(crate) tenant: String,
    /// The verified feature.
    pub(crate) feature: Arc<LoadedFeature>,
    /// Granted permissions.
    pub(crate) grants: Vec<String>,
    /// Granted collections.
    pub(crate) collections: Vec<String>,
    /// Granted record operations per collection.
    pub(crate) operations: BTreeMap<String, Vec<RecordOperation>>,
    /// Managed mode: the artifact descriptor digest.
    pub(crate) artifact: Option<String>,
}
