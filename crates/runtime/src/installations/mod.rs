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
//! 12. Page-only constructs (`query` sources, `link` nodes, `createRecord` forms) are refused
//!     in slot trees. A page tree has no button; each of its forms saves or creates a record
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

use eachform_protocol::semver;

use std::collections::{BTreeMap, BTreeSet};
use std::fs::File;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

use eachform_protocol::{
    CollectionDefinition, ContractBundle, DataRequest, DataRequestTemplate, Document, Expression,
    FeatureManifest, FeaturePage, FeatureStorage, FieldSchema, FileRef, HookDefinition, InputType,
    Literal, LocalInstallationConfig, OperationDefinition, PROTOCOL_VERSION, PageResolution,
    PageSurfaceDefinition, RecordLocator, RecordOperation, ResolvedAction, ResolvedCreate,
    ResolvedForm, ResolvedPage, ResolvedPanel, ResolvedQuery, ResolvedRecord, SlotDefinition,
    SlotResolution, TreeTrigger, UiNode, UiTree, canonical_json, check_tree_storage, decode,
    digest_bytes, parse_strict, validate_value,
};
use jsonschema::{Draft, Validator};
use serde_json::{Map, Value};

use crate::sandbox::{GuardModule, MAX_MODULE_BYTES, SandboxEngine};

mod steps;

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
}

impl Installations {
    /// Loads and verifies `config_path` and everything it references. Guard modules are compiled
    /// through `engine` (budget-probed, cached by digest). Blocking: reads files and compiles.
    ///
    /// # Errors
    ///
    /// The first inconsistency found; see the module docs for the rules.
    pub fn load(config_path: &Path, engine: &SandboxEngine) -> Result<Self, ConfigError> {
        let shown = config_path.display().to_string();
        let config_file = std::fs::canonicalize(config_path)
            .map_err(|e| ConfigError::new(format!("{shown}: {e}")))?;
        let root = config_file
            .parent()
            .ok_or_else(|| ConfigError::new(format!("{shown}: no parent directory")))?
            .to_path_buf();
        let bytes = read_file(
            &root,
            &config_file,
            max_bytes(Document::LocalInstallationConfig),
        )
        .map_err(|e| ConfigError::new(format!("{shown}: {e}")))?;
        let config: LocalInstallationConfig =
            decode(&bytes).map_err(|e| ConfigError::new(format!("{shown}: {e}")))?;
        let mut content = vec![json_digest(&bytes)];

        let (contract, schemas, contract_digest) = load_contract(&root, &config)?;
        content.push(contract_digest);
        let mut features = BTreeMap::new();
        for (id, source) in &config.features {
            let feature = load_feature(
                &root,
                id,
                &source.bundle,
                source.manifest_digest.as_deref(),
                &contract,
                config.generation,
                engine,
            )
            .map_err(|e| ConfigError::new(format!("feature `{id}`: {e}")))?;
            content.push(format!("{id} {}", feature.manifest_digest));
            features.insert(id.clone(), Arc::new(feature));
        }

        let mut entries = Vec::with_capacity(config.installations.len());
        for (index, entry) in config.installations.iter().enumerate() {
            // The protocol's semantic stage already checked this; the lookup cannot fail.
            let Some(feature) = features.get(&entry.feature) else {
                return fail(format!(
                    "installations[{index}] (tenant `{}`): feature `{}` is not configured",
                    entry.tenant_id, entry.feature
                ));
            };
            entries.push(InstallationEntry {
                at: format!("installations[{index}] (tenant `{}`)", entry.tenant_id),
                tenant: entry.tenant_id.clone(),
                feature: Arc::clone(feature),
                grants: entry.grants.clone(),
                collections: entry.granted_collections().to_vec(),
                operations: entry.collection_operations.clone().unwrap_or_default(),
            });
        }
        Self::assemble(
            Header {
                app_id: config.app_id,
                environment: config.environment,
                generation: config.generation,
                digest: digest_bytes(content.join("\n").as_bytes())
                    .as_str()
                    .to_owned(),
            },
            contract,
            schemas,
            entries,
        )
    }

    /// The verified state of one generation from verified features and the installations that
    /// use them, after checking every installation's grants and collections (module docs, rule
    /// 6). Local mode ([`Self::load`]) and managed mode (signed snapshots) both end here.
    ///
    /// # Errors
    ///
    /// The first installation whose grants or collections are not allowed.
    pub(crate) fn assemble(
        header: Header,
        contract: ContractBundle,
        schemas: BTreeMap<String, Validator>,
        entries: Vec<InstallationEntry>,
    ) -> Result<Self, ConfigError> {
        let mut tenants: BTreeMap<String, Vec<Installation>> = BTreeMap::new();
        for entry in entries {
            let InstallationEntry {
                at,
                tenant,
                feature,
                grants,
                collections,
                operations,
            } = entry;
            let id = &feature.manifest.id;
            for grant in &grants {
                if !feature.manifest.permissions.contains(grant) {
                    return fail(format!(
                        "{at}: grant `{grant}` is not requested by the `{id}` manifest"
                    ));
                }
                if !contract.permissions.contains_key(grant) {
                    return fail(format!(
                        "{at}: grant `{grant}` is not declared by the contract"
                    ));
                }
            }
            for collection in &collections {
                let declared = feature
                    .storage
                    .as_ref()
                    .is_some_and(|storage| storage.collections.contains_key(collection));
                if !declared {
                    return fail(format!(
                        "{at}: collection `{collection}` is not declared by the `{id}` feature's storage"
                    ));
                }
            }
            for collection in operations.keys() {
                if !collections.contains(collection) {
                    return fail(format!(
                        "{at}: collectionOperations names `{collection}`, which is not a granted collection"
                    ));
                }
            }
            let installs = tenants.entry(tenant).or_default();
            installs.push(Installation {
                feature,
                grants: grants.into_iter().collect(),
                collections: collections.into_iter().collect(),
                operations: operations
                    .into_iter()
                    .map(|(name, granted)| (name, granted.into_iter().collect()))
                    .collect(),
            });
            // Stable order everywhere: by feature id.
            installs.sort_by(|a, b| a.feature_id().cmp(b.feature_id()));
            check_page_slugs(&at, installs)?;
        }

        Ok(Self {
            app_id: header.app_id,
            environment: header.environment,
            generation: header.generation,
            digest: header.digest,
            contract,
            schemas,
            tenants,
        })
    }

    /// Whether any tenant has feature `id` installed with at least one guard.
    #[must_use]
    pub fn has_guarded_feature(&self, id: &str) -> bool {
        self.tenants
            .values()
            .flatten()
            .any(|install| install.feature_id() == id && !install.manifest().logic.is_empty())
    }

    /// Application id served.
    #[must_use]
    pub fn app_id(&self) -> &str {
        &self.app_id
    }

    /// Environment served.
    #[must_use]
    pub fn environment(&self) -> &str {
        &self.environment
    }

    /// Installation generation.
    #[must_use]
    pub fn generation(&self) -> u64 {
        self.generation
    }

    /// Digest of everything loaded: the config file, the contract file and each feature's
    /// manifest file (each in canonical JSON form; the manifests' digests bind every other
    /// bundle file). The runtime refuses to activate different content under a generation it
    /// has already activated.
    #[must_use]
    pub fn content_digest(&self) -> &str {
        &self.digest
    }

    /// The hook's contract definition.
    #[must_use]
    pub fn hook(&self, name: &str) -> Option<&HookDefinition> {
        self.contract.hooks.get(name)
    }

    /// The slot's contract definition.
    #[must_use]
    pub fn slot(&self, name: &str) -> Option<&SlotDefinition> {
        self.contract.slots.get(name)
    }

    /// The resource's required permissions and input schema key.
    #[must_use]
    pub fn resource(&self, name: &str) -> Option<&OperationDefinition> {
        self.contract.resources.get(name)
    }

    /// The page surface's contract definition.
    #[must_use]
    pub fn page_surface(&self, name: &str) -> Option<&PageSurfaceDefinition> {
        self.contract.page_surfaces.get(name)
    }

    /// The action's version, required permissions and input schema key.
    #[must_use]
    pub fn action(&self, name: &str) -> Option<&OperationDefinition> {
        self.contract.actions.get(name)
    }

    /// Validates `value` against the contract schema `key`.
    ///
    /// # Errors
    ///
    /// Up to three schema errors (instance paths, with instance values masked), or an unknown
    /// key.
    pub fn validate(&self, key: &str, value: &Value) -> Result<(), String> {
        let validator = self
            .schemas
            .get(key)
            .ok_or_else(|| format!("unknown schema `{key}`"))?;
        let errors: Vec<String> = validator
            .iter_errors(value)
            .take(MAX_REPORTED_ERRORS)
            .map(|error| format!("at `{}`: {}", error.instance_path(), error.masked()))
            .collect();
        if errors.is_empty() {
            Ok(())
        } else {
            Err(errors.join("; "))
        }
    }

    /// Features installed for `tenant`, in feature-id order. Empty for unknown tenants: with a
    /// loaded configuration that is a known "nothing installed" state.
    #[must_use]
    pub fn installations(&self, tenant: &str) -> &[Installation] {
        self.tenants.get(tenant).map_or(&[], Vec::as_slice)
    }

    /// The guards to evaluate for `tenant` on `hook` at contract version `hook_version`: every
    /// installed feature whose manifest provides the hook in `logic` and whose
    /// `requires.hooks` range admits the version.
    #[must_use]
    pub fn guards(&self, tenant: &str, hook: &str, hook_version: &str) -> Vec<GuardModule> {
        self.installations(tenant)
            .iter()
            .filter(|install| {
                install
                    .manifest()
                    .requires
                    .hooks
                    .get(hook)
                    .is_some_and(|range| semver::satisfies(range, hook_version))
            })
            .filter_map(|install| install.feature.guards.get(hook).cloned())
            .collect()
    }
}

fn load_contract(
    root: &Path,
    config: &LocalInstallationConfig,
) -> Result<(ContractBundle, BTreeMap<String, Validator>, String), ConfigError> {
    let at = format!("contract `{}`", config.contract);
    let bytes = read_inside(root, &config.contract, max_bytes(Document::ContractBundle))
        .map_err(|e| ConfigError::new(format!("{at}: {e}")))?;
    let digest = json_digest(&bytes);
    check_pin("contractDigest", config.contract_digest.as_deref(), &digest)
        .map_err(|e| ConfigError::new(format!("{at}: {e}")))?;
    let contract: ContractBundle =
        decode(&bytes).map_err(|e| ConfigError::new(format!("{at}: {e}")))?;
    if contract.app_id != config.app_id || contract.environment != config.environment {
        return fail(format!(
            "{at}: is for app `{}` environment `{}`, the config serves `{}` `{}`",
            contract.app_id, contract.environment, config.app_id, config.environment
        ));
    }
    let schemas =
        contract_schemas(&contract).map_err(|e| ConfigError::new(format!("{at}: {e}")))?;
    Ok((contract, schemas, digest))
}

/// Compiles every schema of `contract` the way the runtime validates against them (draft
/// 2020-12, offline, formats not asserted), by key.
///
/// # Errors
///
/// The first schema that does not compile.
pub fn contract_schemas(
    contract: &ContractBundle,
) -> Result<BTreeMap<String, Validator>, ConfigError> {
    let mut schemas = BTreeMap::new();
    for (key, schema) in &contract.schemas {
        let validator = jsonschema::options()
            .with_draft(Draft::Draft202012)
            .offline()
            .should_validate_formats(false)
            .build(&Value::Object(schema.clone()))
            .map_err(|e| ConfigError::new(format!("schema `{key}` does not compile: {e}")))?;
        schemas.insert(key.clone(), validator);
    }
    Ok(schemas)
}

/// Verifies one feature bundle directory (a `manifest.json` and the files it pins) against
/// `contract`, with exactly the checks [`Installations::load`] applies to each configured
/// feature (rules 4, 5, 8 and 9 of the module docs). The build worker uses it to check the
/// artifacts it builds before they are published.
///
/// With `engine`, every guard module loads through [`SandboxEngine::load`] (shape pre-check and
/// compile budget probe). Without it, the `logic` files are not read at all, so a build can check
/// its manifest, UI trees and storage before anything is compiled.
///
/// # Errors
///
/// The first inconsistency found.
pub fn verify_feature_bundle(
    dir: &Path,
    id: &str,
    contract: &ContractBundle,
    engine: Option<&SandboxEngine>,
) -> Result<LoadedFeature, ConfigError> {
    let dir = std::fs::canonicalize(dir)
        .map_err(|e| ConfigError::new(format!("bundle directory: {e}")))?;
    if !dir.is_dir() {
        return fail("bundle is not a directory");
    }
    load_feature_dir(&dir, id, None, contract, 1, engine)
}

fn load_feature(
    root: &Path,
    id: &str,
    bundle: &str,
    manifest_pin: Option<&str>,
    contract: &ContractBundle,
    generation: u64,
    engine: &SandboxEngine,
) -> Result<LoadedFeature, ConfigError> {
    let dir = resolve_inside(root, bundle).map_err(|e| ConfigError::new(format!("bundle: {e}")))?;
    if !dir.is_dir() {
        return fail("bundle is not a directory");
    }
    load_feature_dir(&dir, id, manifest_pin, contract, generation, Some(engine))
}

/// [`load_feature`] on a resolved (canonical) bundle directory. `engine: None` skips the guards.
fn load_feature_dir(
    dir: &Path,
    id: &str,
    manifest_pin: Option<&str>,
    contract: &ContractBundle,
    generation: u64,
    engine: Option<&SandboxEngine>,
) -> Result<LoadedFeature, ConfigError> {
    let dir = dir.to_path_buf();
    let bytes = read_inside(&dir, "manifest.json", max_bytes(Document::FeatureManifest))
        .map_err(|e| ConfigError::new(format!("manifest.json: {e}")))?;
    let manifest_digest = json_digest(&bytes);
    check_pin("manifestDigest", manifest_pin, &manifest_digest)
        .map_err(|e| ConfigError::new(format!("manifest.json: {e}")))?;
    let manifest: FeatureManifest =
        decode(&bytes).map_err(|e| ConfigError::new(format!("manifest.json: {e}")))?;
    if manifest.id != id {
        return fail(format!("manifest id is `{}`", manifest.id));
    }
    check_requirements(&manifest, contract)?;
    for permission in &manifest.permissions {
        if !contract.permissions.contains_key(permission) {
            return fail(format!(
                "manifest permission `{permission}` is not declared by the contract"
            ));
        }
    }

    let mut guards = BTreeMap::new();
    // Without an engine (a build's pre-check) the guards are not built yet: they are skipped.
    if let Some(engine) = engine {
        for (hook, file) in &manifest.logic {
            let wasm = read_pinned(&dir, file, MAX_MODULE_BYTES as u64)
                .map_err(|e| ConfigError::new(format!("logic `{hook}`: {e}")))?;
            let module = engine
                .load(id, &wasm)
                .map_err(|e| ConfigError::new(format!("logic `{hook}`: module rejected: {e}")))?;
            guards.insert(hook.clone(), module);
        }
    }

    let storage = match &manifest.storage {
        Some(file) => {
            let bytes = read_pinned(&dir, file, max_bytes(Document::FeatureStorage))
                .map_err(|e| ConfigError::new(format!("storage: {e}")))?;
            let storage: FeatureStorage = decode(&bytes)
                .map_err(|e| ConfigError::new(format!("storage `{}`: {e}", file.path)))?;
            Some(storage)
        }
        None => None,
    };

    let mut panels = BTreeMap::new();
    for (slot, file) in &manifest.ui {
        let at = format!("ui `{slot}`");
        let bytes = read_pinned(&dir, file, max_bytes(Document::UiTree))
            .map_err(|e| ConfigError::new(format!("{at}: {e}")))?;
        let mut panel = load_panel(panel_id(&file.path), &bytes)
            .map_err(|e| ConfigError::new(format!("{at}: {e}")))?;
        check_slot_tree(&panel.tree).map_err(|e| ConfigError::new(format!("{at}: {e}")))?;
        check_references(&manifest, storage.as_ref(), contract, &mut panel)
            .map_err(|e| ConfigError::new(format!("{at}: {e}")))?;
        check_servable(id, &panel, generation).map_err(|e| {
            ConfigError::new(format!(
                "{at}: panel `{}` (id from the file name) cannot be served: {e}",
                panel.panel_id
            ))
        })?;
        panels.insert(slot.clone(), panel);
    }

    let mut pages = BTreeMap::new();
    for (page_id, page) in &manifest.pages {
        let at = format!("page `{page_id}`");
        let bytes = read_pinned(&dir, &page.ui, max_bytes(Document::UiTree))
            .map_err(|e| ConfigError::new(format!("{at}: {e}")))?;
        let mut panel = load_panel(page_id.clone(), &bytes)
            .map_err(|e| ConfigError::new(format!("{at}: {e}")))?;
        check_page_tree(&manifest, page, &panel.tree, storage.as_ref())
            .map_err(|e| ConfigError::new(format!("{at}: {e}")))?;
        check_references(&manifest, storage.as_ref(), contract, &mut panel)
            .map_err(|e| ConfigError::new(format!("{at}: {e}")))?;
        check_servable_page(id, page, &panel, generation)
            .map_err(|e| ConfigError::new(format!("{at}: cannot be served: {e}")))?;
        pages.insert(page_id.clone(), panel);
    }

    if let Some(file) = &manifest.tests {
        read_pinned(&dir, file, MAX_AUX_FILE_BYTES)
            .map_err(|e| ConfigError::new(format!("`{}`: {e}", file.path)))?;
    }

    Ok(LoadedFeature {
        manifest,
        manifest_digest,
        guards,
        panels,
        pages,
        storage,
    })
}

/// Every node of `root`, depth first in document order.
fn nodes(root: &UiNode) -> Vec<&UiNode> {
    fn walk<'a>(node: &'a UiNode, out: &mut Vec<&'a UiNode>) {
        out.push(node);
        match node {
            UiNode::Stack { children, .. } | UiNode::Form { children, .. } => {
                children.iter().for_each(|child| walk(child, out));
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
            _ => {}
        }
    }
    let mut out = Vec::new();
    walk(root, &mut out);
    out
}

/// A slot tree has none of the page-only constructs (rule 12): no `query` source, no `link`
/// node, no `createRecord` form and no form with `steps` (records reached through access classes
/// exist on pages only).
fn check_slot_tree(tree: &UiTree) -> Result<(), String> {
    if let Some(key) = tree.queries.keys().next() {
        return Err(format!(
            "data `{key}`: a slot tree cannot query records (pages only)"
        ));
    }
    for node in nodes(&tree.root) {
        match node {
            UiNode::Link { .. } => {
                return Err("a slot tree cannot have links (pages only)".to_owned());
            }
            UiNode::Form { id, submit, .. } if submit.create_record.is_some() => {
                return Err(format!(
                    "form `{id}`: a slot tree cannot create records (pages only)"
                ));
            }
            UiNode::Form { id, submit, .. } if submit.steps.is_some() => {
                return Err(format!(
                    "form `{id}`: a slot tree cannot run action sequences (pages only)"
                ));
            }
            _ => {}
        }
    }
    Ok(())
}

/// A page tree (rule 12): no buttons; every form writes a record (`saveRecord` or
/// `createRecord`) and triggers no host action, or runs an action sequence (`steps`, rule 14,
/// ADR-0018); every collection the tree reads, lists or
/// writes has a page access class (`access`), so the host's rule applies to each record; every
/// link opens a page of the same feature on the same surface.
fn check_page_tree(
    manifest: &FeatureManifest,
    page: &FeaturePage,
    tree: &UiTree,
    storage: Option<&FeatureStorage>,
) -> Result<(), String> {
    let has_access = |name: &str| {
        storage
            .and_then(|storage| storage.collections.get(name))
            .is_none_or(|collection| collection.access.is_some())
    };
    for (key, locator) in &tree.records {
        if !has_access(&locator.collection) {
            return Err(format!(
                "data `{key}`: collection `{}` has no access class; a page reads records only through one",
                locator.collection
            ));
        }
    }
    for node in nodes(&tree.root) {
        match node {
            UiNode::Button { id, .. } => {
                return Err(format!("button `{id}`: a page tree cannot have buttons"));
            }
            UiNode::Form { id, submit, .. } => {
                if submit.then_action.is_some() {
                    return Err(format!(
                        "form `{id}`: a page form cannot trigger a host action"
                    ));
                }
                if let Some(steps) = &submit.steps {
                    // The protocol checked that a transition moves one of the tree's record
                    // sources, whose collection has an access class (checked above).
                    if steps.is_empty() {
                        return Err(format!("form `{id}`: an empty action sequence"));
                    }
                    continue;
                }
                let target = submit
                    .save_record
                    .as_ref()
                    .map(|locator| &locator.collection)
                    .or_else(|| {
                        submit
                            .create_record
                            .as_ref()
                            .map(|create| &create.collection)
                    });
                let Some(target) = target else {
                    return Err(format!(
                        "form `{id}`: a page form must save or create a record"
                    ));
                };
                if !has_access(target) {
                    return Err(format!(
                        "form `{id}`: collection `{target}` has no access class; a page writes records only through one"
                    ));
                }
            }
            UiNode::Link { page: slug, .. } => {
                let known = manifest
                    .pages
                    .values()
                    .any(|other| other.surface == page.surface && other.slug == *slug);
                if !known {
                    return Err(format!(
                        "link to `{slug}`: not a page of this feature on `{}`",
                        page.surface
                    ));
                }
            }
            _ => {}
        }
    }
    Ok(())
}

/// Per tenant, no two installed pages share a slug on one page surface (rule 11), so a slug
/// names at most one page and resolving it never depends on install order.
fn check_page_slugs(at: &str, installs: &[Installation]) -> Result<(), ConfigError> {
    let mut seen: BTreeMap<(&str, &str), &str> = BTreeMap::new();
    for install in installs {
        for page in install.manifest().pages.values() {
            let key = (page.surface.as_str(), page.slug.as_str());
            if let Some(other) = seen.insert(key, install.feature_id())
                && other != install.feature_id()
            {
                return fail(format!(
                    "{at}: page slug `{}` on `{}` is used by both `{other}` and `{}`",
                    page.slug,
                    page.surface,
                    install.feature_id()
                ));
            }
        }
    }
    Ok(())
}

/// Most code points a text input accepts without its own `maxLength` (`protocol/README.md`).
const DEFAULT_TEXT_MAX_LENGTH: u32 = 500;

/// Decodes a UI tree file as a protocol `ui-tree` (all four stages, Phase 1 and Phase 2 nodes
/// alike). What the panel reads, writes and triggers is filled in by [`check_references`].
fn load_panel(panel_id: String, bytes: &[u8]) -> Result<LoadedPanel, String> {
    let tree: UiTree = decode(bytes).map_err(|e| e.to_string())?;
    Ok(LoadedPanel {
        panel_id,
        tree,
        collections: BTreeMap::new(),
        operations: BTreeMap::new(),
        actions: BTreeMap::new(),
    })
}

/// The panel's references to the manifest, the feature's storage and the contract, and what the
/// panel will serve: resources in `requires.resources`; the tree fits the feature's storage
/// (`check_tree_storage`: record sources and `saveRecord`s on declared collections, form fields
/// compatible with the saved collection) plus the runtime's stricter text-input rules; every
/// action requested, declared, grantable and given an input its schema accepts. Fills in the
/// panel's `collections` and `actions`.
fn check_references(
    manifest: &FeatureManifest,
    storage: Option<&FeatureStorage>,
    contract: &ContractBundle,
    panel: &mut LoadedPanel,
) -> Result<(), String> {
    let tree = &panel.tree;
    for (key, template) in &tree.data {
        if !manifest.requires.resources.contains_key(&template.resource) {
            return Err(format!(
                "data `{key}` uses resource `{}`, which is not in requires.resources",
                template.resource
            ));
        }
    }
    let triggers = tree.triggers();
    let saves = triggers.iter().any(|trigger| {
        matches!(trigger, TreeTrigger::Form { submit, .. }
            if submit.save_record.is_some() || submit.create_record.is_some())
    });
    let no_storage = FeatureStorage {
        protocol: PROTOCOL_VERSION,
        collections: BTreeMap::new(),
    };
    let declared = match storage {
        Some(storage) => storage,
        None if saves || !tree.records.is_empty() || !tree.queries.is_empty() => {
            return Err(
                "the tree reads or saves records, but the manifest declares no storage".into(),
            );
        }
        None => &no_storage,
    };
    let issues = check_tree_storage(tree, declared);
    if !issues.is_empty() {
        let issues: Vec<String> = issues.iter().map(ToString::to_string).collect();
        return Err(format!(
            "the tree does not fit the feature's storage: {}",
            issues.join("; ")
        ));
    }
    check_text_inputs(&tree.root, declared)?;

    let mut operations: BTreeMap<String, BTreeSet<RecordOperation>> = BTreeMap::new();
    let mut operation = |name: &str, op: RecordOperation| {
        operations.entry(name.to_owned()).or_default().insert(op);
    };
    for locator in tree.records.values() {
        operation(&locator.collection, RecordOperation::Read);
    }
    for query in tree.queries.values() {
        operation(&query.collection, RecordOperation::List);
    }
    for trigger in &triggers {
        if let TreeTrigger::Form { submit, .. } = trigger {
            if let Some(target) = &submit.save_record {
                operation(&target.collection, RecordOperation::Update);
            }
            if let Some(create) = &submit.create_record {
                operation(&create.collection, RecordOperation::Create);
            }
            for collection in steps::transitions(tree, submit) {
                operation(collection, RecordOperation::Transition);
            }
        }
    }
    let mut collections = BTreeMap::new();
    for name in operations.keys() {
        if let Some(collection) = declared.collections.get(name) {
            collections.insert(name.clone(), collection.clone());
        }
    }
    let mut actions = BTreeMap::new();
    for trigger in &triggers {
        let (name, version) = match trigger {
            TreeTrigger::Form { id, submit } => {
                steps::check_actions(manifest, contract, id, submit, &mut actions)?;
                let Some(call) = &submit.then_action else {
                    continue;
                };
                let version = check_action(manifest, contract, &call.name, &call.input)
                    .map_err(|e| format!("form `{id}` thenAction: {e}"))?;
                (call.name.clone(), version)
            }
            TreeTrigger::Button {
                id, action, input, ..
            } => {
                let version = check_action(manifest, contract, action, input)
                    .map_err(|e| format!("button `{id}`: {e}"))?;
                ((*action).to_owned(), version)
            }
        };
        actions.insert(name, ResolvedAction { version });
    }
    panel.collections = collections;
    panel.operations = operations;
    panel.actions = actions;
    Ok(())
}

/// Text inputs of forms that save a record, beyond `check_tree_storage`: a text input never
/// edits an enumerated (`enum`/`const`) property (a select does), and never accepts more code
/// points than the property's `maxLength` (500 when the input sets none).
fn check_text_inputs(node: &UiNode, storage: &FeatureStorage) -> Result<(), String> {
    fn inputs<'a>(nodes: &'a [UiNode], out: &mut Vec<(&'a str, u32)>) {
        for node in nodes {
            match node {
                UiNode::Input {
                    name,
                    input_type: InputType::Text,
                    max_length,
                    ..
                } => out.push((name, max_length.unwrap_or(DEFAULT_TEXT_MAX_LENGTH))),
                UiNode::Stack { children, .. } => inputs(children, out),
                UiNode::When {
                    then, otherwise, ..
                } => {
                    inputs(std::slice::from_ref(&**then), out);
                    if let Some(otherwise) = otherwise {
                        inputs(std::slice::from_ref(&**otherwise), out);
                    }
                }
                _ => {}
            }
        }
    }
    match node {
        UiNode::Form {
            id,
            submit,
            children,
            ..
        } => {
            let target = submit
                .save_record
                .as_ref()
                .map(|locator| &locator.collection)
                .or_else(|| {
                    submit
                        .create_record
                        .as_ref()
                        .map(|create| &create.collection)
                });
            let Some(collection) = target.and_then(|name| storage.collections.get(name)) else {
                return Ok(());
            };
            let mut found = Vec::new();
            inputs(children, &mut found);
            for (name, accepted) in found {
                let Some(FieldSchema::String {
                    allowed,
                    constant,
                    max_length,
                    ..
                }) = collection.record.properties.get(name)
                else {
                    continue;
                };
                if allowed.is_some() || constant.is_some() {
                    return Err(format!(
                        "form `{id}`: text input `{name}` edits an enumerated property; use a select"
                    ));
                }
                if let Some(limit) = max_length
                    && accepted > *limit
                {
                    return Err(format!(
                        "form `{id}`: text input `{name}` allows {accepted} characters, the property at most {limit}"
                    ));
                }
            }
            Ok(())
        }
        UiNode::Stack { children, .. } => children
            .iter()
            .try_for_each(|child| check_text_inputs(child, storage)),
        UiNode::When {
            then, otherwise, ..
        } => {
            check_text_inputs(then, storage)?;
            otherwise
                .as_deref()
                .map_or(Ok(()), |otherwise| check_text_inputs(otherwise, storage))
        }
        UiNode::List { item, .. } => check_text_inputs(item, storage),
        _ => Ok(()),
    }
}

/// An action a panel triggers: in `requires.actions`, declared by the contract, every permission
/// it needs requested by the manifest, and an input that names only fields of the action's input
/// schema (when that schema is closed) and covers its required ones. Returns the contract's
/// version of the action.
fn check_action(
    manifest: &FeatureManifest,
    contract: &ContractBundle,
    name: &str,
    input: &BTreeMap<String, Expression>,
) -> Result<String, String> {
    if !manifest.requires.actions.contains_key(name) {
        return Err(format!("action `{name}` is not in requires.actions"));
    }
    let Some(action) = contract.actions.get(name) else {
        return Err(format!("action `{name}` is not declared by the contract"));
    };
    for permission in &action.permissions {
        if !manifest.permissions.contains(permission) {
            return Err(format!(
                "action `{name}` needs permission `{permission}`, which the manifest does not request"
            ));
        }
    }
    let Some(schema) = contract.schemas.get(&action.input) else {
        return Err(format!(
            "action `{name}` input schema `{}` is not in the contract",
            action.input
        ));
    };
    if let Some(properties) = schema.get("properties").and_then(Value::as_object)
        && schema.get("additionalProperties") == Some(&Value::Bool(false))
        && let Some(field) = input.keys().find(|field| !properties.contains_key(*field))
    {
        return Err(format!(
            "action `{name}` input field `{field}` is not in its input schema"
        ));
    }
    let required = schema
        .get("required")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default();
    if let Some(missing) = required
        .iter()
        .filter_map(Value::as_str)
        .find(|field| !input.contains_key(*field))
    {
        return Err(format!(
            "action `{name}` input does not set required field `{missing}`"
        ));
    }
    Ok(action.version.clone())
}

/// Every `requires` entry must name a contract primitive whose declared version is in range.
fn check_requirements(
    manifest: &FeatureManifest,
    contract: &ContractBundle,
) -> Result<(), ConfigError> {
    fn versions<T>(map: &BTreeMap<String, T>, version: fn(&T) -> &str) -> BTreeMap<&str, &str> {
        map.iter()
            .map(|(name, def)| (name.as_str(), version(def)))
            .collect()
    }
    let requires = &manifest.requires;
    let sections = [
        (
            "slots",
            &requires.slots,
            versions(&contract.slots, |d| &d.version),
        ),
        (
            "resources",
            &requires.resources,
            versions(&contract.resources, |d| &d.version),
        ),
        (
            "actions",
            &requires.actions,
            versions(&contract.actions, |d| &d.version),
        ),
        (
            "hooks",
            &requires.hooks,
            versions(&contract.hooks, |d| &d.version),
        ),
        (
            "components",
            &requires.components,
            versions(&contract.components, |d| &d.version),
        ),
        (
            "pageSurfaces",
            &requires.page_surfaces,
            versions(&contract.page_surfaces, |d| &d.version),
        ),
    ];
    for (section, required, declared) in &sections {
        for (name, range) in *required {
            let Some(version) = declared.get(name.as_str()) else {
                return fail(format!("requires.{section}.{name}: not in the contract"));
            };
            if !semver::satisfies(range, version) {
                return fail(format!(
                    "requires.{section}.{name}: range `{range}` does not admit the contract's {version}"
                ));
            }
        }
    }
    Ok(())
}

/// Validates the panel as it will be served as a protocol `slot-resolution` (all four stages):
/// the panel id pattern, the tree's canonical size, and requests, collections, forms and actions
/// matching the tree (including `check_tree_storage` against the carried collections). Resource
/// inputs are left empty and bound record ids get a placeholder; only those vary per request,
/// and the served panel is built by the same [`LoadedPanel::resolve`].
fn check_servable(feature: &str, panel: &LoadedPanel, generation: u64) -> Result<(), String> {
    let probe = panel.resolve(
        feature,
        |_| Ok::<_, String>(Map::new()),
        |id| match id {
            Expression::Literal(Literal::String(id)) => Ok(id.clone()),
            Expression::Literal(_) => Err("a record id literal is not a string".to_owned()),
            Expression::Bind(_) => Ok("probe".to_owned()),
        },
        probe_scalar,
    )?;
    let probe = SlotResolution {
        generation,
        trace_id: "0".repeat(32),
        panels: vec![probe],
    };
    let value = serde_json::to_value(&probe).map_err(|e| e.to_string())?;
    validate_value(Document::SlotResolution, &value).map_err(|e| e.to_string())
}

/// A query `where` or `createRecord` `set` value in a probe: its literal, or a placeholder for a
/// binding (only literals are compared with the tree).
fn probe_scalar(expression: &Expression) -> Result<Value, String> {
    match expression {
        Expression::Literal(Literal::Null) => Err("a query or set value cannot be null".to_owned()),
        Expression::Literal(Literal::Bool(value)) => Ok(Value::Bool(*value)),
        Expression::Literal(Literal::Number(value)) => Ok(Value::Number(value.clone())),
        Expression::Literal(Literal::String(value)) => Ok(Value::String(value.clone())),
        Expression::Bind(_) => Ok(Value::String("probe".to_owned())),
    }
}

/// [`check_servable`] for a page: the page as it will be served passes the protocol's
/// `page-resolution` checks.
fn check_servable_page(
    feature: &str,
    page: &FeaturePage,
    panel: &LoadedPanel,
    generation: u64,
) -> Result<(), String> {
    let probe = panel.resolve(
        feature,
        |_| Ok::<_, String>(Map::new()),
        |id| match id {
            Expression::Literal(Literal::String(id)) => Ok(id.clone()),
            Expression::Literal(_) => Err("a record id literal is not a string".to_owned()),
            Expression::Bind(_) => Ok("probe".to_owned()),
        },
        probe_scalar,
    )?;
    let probe = PageResolution {
        generation,
        trace_id: "0".repeat(32),
        page: Some(ResolvedPage {
            slug: page.slug.clone(),
            title: page.title.clone(),
            navigation: page.navigation.clone(),
            audience: page.audience.clone(),
            panel: probe,
        }),
    };
    let value = serde_json::to_value(&probe).map_err(|e| e.to_string())?;
    validate_value(Document::PageResolution, &value).map_err(|e| e.to_string())
}

/// A digest pin from the local config: absent pins pass (optional in v1), present ones must
/// equal the file's canonical digest.
fn check_pin(member: &str, pin: Option<&str>, digest: &str) -> Result<(), String> {
    match pin {
        Some(pin) if pin != digest => Err(format!(
            "does not match the config's {member} (pinned {pin}, file is {digest})"
        )),
        _ => Ok(()),
    }
}

/// sha256 of a JSON file's RFC 8785 canonical form (so reformatting does not change it), or of
/// its raw bytes if it does not parse (never the case after a successful decode).
fn json_digest(bytes: &[u8]) -> String {
    parse_strict(bytes)
        .ok()
        .and_then(|value| canonical_json(&value).ok())
        .map_or_else(|| digest_bytes(bytes), |canonical| digest_bytes(&canonical))
        .as_str()
        .to_owned()
}

/// The protocol's pre-parse byte limit of `doc`, the cap for reading its file.
fn max_bytes(doc: Document) -> u64 {
    doc.limits().max_bytes as u64
}

/// `ui/inspection-panel.json` → `inspection-panel`.
fn panel_id(path: &str) -> String {
    let name = path.rsplit('/').next().unwrap_or(path);
    name.split('.').next().unwrap_or(name).to_owned()
}

/// Reads a bundle file and checks it against its manifest digest.
///
/// The digest is sha256 over the raw bytes. JSON files are also accepted when the digest is over
/// their RFC 8785 canonical form, which is how `protocol/schemas/common.schema.json` defines the
/// digest of a JSON document; both bind the content.
fn read_pinned(dir: &Path, file: &FileRef, max_bytes: u64) -> Result<Vec<u8>, String> {
    let bytes = read_inside(dir, &file.path, max_bytes)?;
    if digest_bytes(&bytes).as_str() == file.digest {
        return Ok(bytes);
    }
    let canonical = parse_strict(&bytes)
        .ok()
        .and_then(|value| canonical_json(&value).ok());
    if canonical.is_some_and(|canonical| digest_bytes(&canonical).as_str() == file.digest) {
        return Ok(bytes);
    }
    Err(format!(
        "`{}` does not match its manifest digest",
        file.path
    ))
}

/// Joins a relative path onto `base` and resolves symlinks; the result must stay inside `base`.
///
/// Every path given here has already matched the protocol's path pattern (`relativePath` in the
/// config, `bundlePath` in manifests). This function's own job is containment: only plain
/// segments, and the resolved path (after symlinks) under `base`.
fn resolve_inside(base: &Path, relative: &str) -> Result<PathBuf, String> {
    let plain = Path::new(relative)
        .components()
        .all(|component| matches!(component, Component::Normal(_)));
    if relative.is_empty() || !plain {
        return Err(format!("`{relative}` is not a plain relative path"));
    }
    let base = std::fs::canonicalize(base).map_err(|e| format!("{}: {e}", base.display()))?;
    let path =
        std::fs::canonicalize(base.join(relative)).map_err(|e| format!("`{relative}`: {e}"))?;
    if !path.starts_with(&base) {
        return Err(format!("`{relative}` resolves outside its directory"));
    }
    Ok(path)
}

/// [`resolve_inside`] then [`read_file`].
fn read_inside(base: &Path, relative: &str, max_bytes: u64) -> Result<Vec<u8>, String> {
    let path = resolve_inside(base, relative)?;
    read_file(base, &path, max_bytes)
}

/// Reads `path` (already resolved inside `base`) as a regular file of at most `max_bytes`.
///
/// The checks are on the opened descriptor, not on the path, so swapping a path component for
/// a symlink or a special file between resolving and opening cannot redirect or stall the read:
///
/// - Opened with `O_NOFOLLOW | O_NONBLOCK`: a final symlink fails, and a FIFO or device opens
///   without blocking (WP-P1R finding 8: a FIFO used to hang the reload forever).
/// - `fstat` on the descriptor: a regular file, at most `max_bytes` (checked again while
///   reading).
/// - Containment of the descriptor itself ([`opened_inside`]).
fn read_file(base: &Path, path: &Path, max_bytes: u64) -> Result<Vec<u8>, String> {
    let file = open_no_follow(path).map_err(|e| e.to_string())?;
    let metadata = file.metadata().map_err(|e| e.to_string())?;
    if !metadata.is_file() {
        return Err("not a regular file".into());
    }
    if metadata.len() > max_bytes {
        return Err(format!("{} bytes, limit is {max_bytes}", metadata.len()));
    }
    opened_inside(base, path, &file, &metadata)?;
    let mut bytes = Vec::new();
    file.take(max_bytes + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() as u64 > max_bytes {
        return Err(format!("larger than {max_bytes} bytes"));
    }
    Ok(bytes)
}

/// Opens `path` read-only without following a final symlink and without blocking.
#[cfg(unix)]
fn open_no_follow(path: &Path) -> std::io::Result<File> {
    use rustix::fs::{Mode, OFlags};
    let flags =
        OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC | OFlags::NOCTTY;
    Ok(File::from(rustix::fs::open(path, flags, Mode::empty())?))
}

#[cfg(not(unix))]
fn open_no_follow(path: &Path) -> std::io::Result<File> {
    File::open(path)
}

/// Checks that the opened `file` is inside `base` (canonical). Where the platform names the
/// descriptor's path (`/proc/self/fd` on Linux, `F_GETPATH` on Apple platforms), that path must
/// be inside `base`; otherwise the file at `path` must still resolve to itself and be the same
/// inode as the descriptor.
fn opened_inside(
    base: &Path,
    path: &Path,
    file: &File,
    metadata: &std::fs::Metadata,
) -> Result<(), String> {
    let outside =
        || Err("was replaced while it was opened (resolves outside its directory)".into());
    let base = std::fs::canonicalize(base).map_err(|e| format!("{}: {e}", base.display()))?;
    if let Some(opened) = descriptor_path(file) {
        return if opened.starts_with(&base) {
            Ok(())
        } else {
            outside()
        };
    }
    let resolved = std::fs::canonicalize(path).map_err(|e| e.to_string())?;
    let current = std::fs::symlink_metadata(&resolved).map_err(|e| e.to_string())?;
    if resolved == path && resolved.starts_with(&base) && same_file(metadata, &current) {
        Ok(())
    } else {
        outside()
    }
}

#[cfg(target_os = "linux")]
fn descriptor_path(file: &File) -> Option<PathBuf> {
    use std::os::fd::AsRawFd;
    std::fs::read_link(format!("/proc/self/fd/{}", file.as_raw_fd())).ok()
}

#[cfg(any(target_os = "macos", target_os = "ios"))]
fn descriptor_path(file: &File) -> Option<PathBuf> {
    use std::os::unix::ffi::OsStrExt;
    let path = rustix::fs::getpath(file).ok()?;
    Some(Path::new(std::ffi::OsStr::from_bytes(path.as_bytes())).to_path_buf())
}

#[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "ios")))]
fn descriptor_path(_file: &File) -> Option<PathBuf> {
    None
}

#[cfg(unix)]
fn same_file(a: &std::fs::Metadata, b: &std::fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    a.dev() == b.dev() && a.ino() == b.ino()
}

#[cfg(not(unix))]
fn same_file(a: &std::fs::Metadata, b: &std::fs::Metadata) -> bool {
    a.len() == b.len() && a.modified().ok() == b.modified().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn panel_ids_come_from_file_names() {
        assert_eq!(panel_id("ui/inspection-panel.json"), "inspection-panel");
        assert_eq!(panel_id("panel.json"), "panel");
    }

    #[cfg(unix)]
    #[test]
    fn paths_resolve_inside_their_base_only() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().join("base");
        std::fs::create_dir_all(base.join("a")).unwrap();
        std::fs::write(dir.path().join("outside"), b"x").unwrap();
        assert!(resolve_inside(&base, "a").is_ok());
        for escape in ["", "../outside", "a/../../outside", "/etc", "./a"] {
            assert!(resolve_inside(&base, escape).is_err(), "{escape}");
        }
        std::os::unix::fs::symlink(dir.path().join("outside"), base.join("link")).unwrap();
        let error = resolve_inside(&base, "link").unwrap_err();
        assert!(error.contains("outside its directory"), "{error}");
    }

    #[cfg(unix)]
    #[test]
    fn only_regular_files_inside_the_base_are_read() {
        let dir = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(dir.path()).unwrap();
        let base = root.join("base");
        std::fs::create_dir_all(&base).unwrap();
        std::fs::write(base.join("file"), b"ok").unwrap();
        std::fs::write(root.join("outside"), b"secret").unwrap();
        assert_eq!(read_inside(&base, "file", 2).unwrap(), b"ok");
        assert!(read_inside(&base, "file", 1).is_err());

        // A symlink inside the base to a file inside it is resolved first, then read.
        std::os::unix::fs::symlink(base.join("file"), base.join("alias")).unwrap();
        assert_eq!(read_inside(&base, "alias", 2).unwrap(), b"ok");

        // The resolved path is opened without following a symlink: if the file was swapped for
        // one after it was resolved (simulated by calling `read_file` directly), the open fails.
        std::os::unix::fs::symlink(root.join("outside"), base.join("swapped")).unwrap();
        let error = read_file(&base, &base.join("swapped"), 100).unwrap_err();
        assert!(!error.is_empty());

        // A directory component swapped for a symlink to outside the base after resolving: the
        // open follows it, but the descriptor's own path is outside, so nothing is read.
        std::fs::create_dir_all(root.join("elsewhere")).unwrap();
        std::fs::write(root.join("elsewhere/file"), b"secret").unwrap();
        std::os::unix::fs::symlink(root.join("elsewhere"), base.join("sub")).unwrap();
        let error = read_file(&base, &base.join("sub/file"), 100).unwrap_err();
        assert!(error.contains("outside"), "{error}");

        // Special files are refused without blocking.
        let fifo = base.join("fifo");
        assert!(
            std::process::Command::new("mkfifo")
                .arg(&fifo)
                .status()
                .unwrap()
                .success()
        );
        let error = read_inside(&base, "fifo", 100).unwrap_err();
        assert_eq!(error, "not a regular file");
        std::fs::create_dir_all(base.join("dir")).unwrap();
        assert_eq!(
            read_inside(&base, "dir", 100).unwrap_err(),
            "not a regular file"
        );
    }
}
