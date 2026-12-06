//! Loading one generation: [`Installations::load`] and `assemble`, the accessors served from it,
//! and the contract bundle with its compiled schemas.

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Arc;

use eachform_protocol::{
    ContractBundle, Document, HookDefinition, LocalInstallationConfig, OperationDefinition,
    PageSurfaceDefinition, SlotDefinition, decode, digest_bytes, semver,
};
use jsonschema::{Draft, Validator};
use serde_json::Value;

use super::bundle::load_feature;
use super::files::{check_pin, json_digest, max_bytes, read_file, read_inside};
use super::trees::{check_exclusive_occupants, check_page_slugs};
use super::{
    ConfigError, Header, Installation, InstallationEntry, Installations, MAX_REPORTED_ERRORS, fail,
};
use crate::sandbox::{GuardModule, SandboxEngine};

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
                artifact: None,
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
                artifact,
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
                artifact,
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
            check_exclusive_occupants(&at, installs, &contract)?;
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
