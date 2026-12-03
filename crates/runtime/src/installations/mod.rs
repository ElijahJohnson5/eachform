//! Local installations (Phase 1): `adaptive.local.json`, its contract bundle and feature bundles.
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
//! 6. Grants are a subset of the manifest's permissions and the contract's permissions.

pub mod semver;

use std::collections::{BTreeMap, BTreeSet};
use std::fs::File;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

use adaptive_protocol::{
    ContractBundle, DataRequest, Document, FeatureManifest, FileRef, HookDefinition,
    LocalInstallationConfig, ResolvedPanel, SlotDefinition, SlotResolution, UiTree, canonical_json,
    decode, digest_bytes, parse_strict, validate_value,
};
use jsonschema::{Draft, Validator};
use serde_json::{Map, Value};

use crate::sandbox::{GuardModule, MAX_MODULE_BYTES, SandboxEngine};

/// Largest `storage` or `tests` file whose digest is checked.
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
}

/// A feature's UI for one slot.
#[derive(Debug)]
pub struct LoadedPanel {
    /// The UI tree file's name without extension.
    pub panel_id: String,
    /// The decoded `ui-tree`.
    pub tree: UiTree,
}

/// One feature installed for one tenant.
#[derive(Debug, Clone)]
pub struct Installation {
    feature: Arc<LoadedFeature>,
    grants: BTreeSet<String>,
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
                &contract,
                config.generation,
                engine,
            )
            .map_err(|e| ConfigError::new(format!("feature `{id}`: {e}")))?;
            content.push(format!("{id} {}", feature.manifest_digest));
            features.insert(id.clone(), Arc::new(feature));
        }

        let mut tenants: BTreeMap<String, Vec<Installation>> = BTreeMap::new();
        for (index, entry) in config.installations.iter().enumerate() {
            let at = format!("installations[{index}] (tenant `{}`)", entry.tenant_id);
            // The protocol's semantic stage already checked this; the lookup cannot fail.
            let Some(feature) = features.get(&entry.feature) else {
                return fail(format!(
                    "{at}: feature `{}` is not configured",
                    entry.feature
                ));
            };
            for grant in &entry.grants {
                if !feature.manifest.permissions.contains(grant) {
                    return fail(format!(
                        "{at}: grant `{grant}` is not requested by the `{}` manifest",
                        entry.feature
                    ));
                }
                if !contract.permissions.contains_key(grant) {
                    return fail(format!(
                        "{at}: grant `{grant}` is not declared by the contract"
                    ));
                }
            }
            let installs = tenants.entry(entry.tenant_id.clone()).or_default();
            installs.push(Installation {
                feature: Arc::clone(feature),
                grants: entry.grants.iter().cloned().collect(),
            });
            // Stable order everywhere: by feature id.
            installs.sort_by(|a, b| a.feature_id().cmp(b.feature_id()));
        }

        Ok(Self {
            app_id: config.app_id,
            environment: config.environment,
            generation: config.generation,
            digest: digest_bytes(content.join("\n").as_bytes())
                .as_str()
                .to_owned(),
            contract,
            schemas,
            tenants,
        })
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
    pub fn resource(&self, name: &str) -> Option<&adaptive_protocol::OperationDefinition> {
        self.contract.resources.get(name)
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
    let contract: ContractBundle =
        decode(&bytes).map_err(|e| ConfigError::new(format!("{at}: {e}")))?;
    if contract.app_id != config.app_id || contract.environment != config.environment {
        return fail(format!(
            "{at}: is for app `{}` environment `{}`, the config serves `{}` `{}`",
            contract.app_id, contract.environment, config.app_id, config.environment
        ));
    }
    let mut schemas = BTreeMap::new();
    for (key, schema) in &contract.schemas {
        let validator = jsonschema::options()
            .with_draft(Draft::Draft202012)
            .offline()
            .should_validate_formats(false)
            .build(&Value::Object(schema.clone()))
            .map_err(|e| ConfigError::new(format!("{at}: schema `{key}` does not compile: {e}")))?;
        schemas.insert(key.clone(), validator);
    }
    Ok((contract, schemas, digest))
}

fn load_feature(
    root: &Path,
    id: &str,
    bundle: &str,
    contract: &ContractBundle,
    generation: u64,
    engine: &SandboxEngine,
) -> Result<LoadedFeature, ConfigError> {
    let dir = resolve_inside(root, bundle).map_err(|e| ConfigError::new(format!("bundle: {e}")))?;
    if !dir.is_dir() {
        return fail("bundle is not a directory");
    }
    let bytes = read_inside(&dir, "manifest.json", max_bytes(Document::FeatureManifest))
        .map_err(|e| ConfigError::new(format!("manifest.json: {e}")))?;
    let manifest_digest = json_digest(&bytes);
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
    for (hook, file) in &manifest.logic {
        let wasm = read_pinned(&dir, file, MAX_MODULE_BYTES as u64)
            .map_err(|e| ConfigError::new(format!("logic `{hook}`: {e}")))?;
        let module = engine
            .load(id, &wasm)
            .map_err(|e| ConfigError::new(format!("logic `{hook}`: module rejected: {e}")))?;
        guards.insert(hook.clone(), module);
    }

    let mut panels = BTreeMap::new();
    for (slot, file) in &manifest.ui {
        let at = format!("ui `{slot}`");
        let bytes = read_pinned(&dir, file, max_bytes(Document::UiTree))
            .map_err(|e| ConfigError::new(format!("{at}: {e}")))?;
        let tree: UiTree = decode(&bytes).map_err(|e| ConfigError::new(format!("{at}: {e}")))?;
        for (key, template) in &tree.data {
            if !manifest.requires.resources.contains_key(&template.resource) {
                return fail(format!(
                    "{at}: data `{key}` uses resource `{}`, which is not in requires.resources",
                    template.resource
                ));
            }
        }
        let panel = LoadedPanel {
            panel_id: panel_id(&file.path),
            tree,
        };
        check_servable(id, &panel, generation).map_err(|e| {
            ConfigError::new(format!(
                "{at}: panel `{}` (id from the file name) cannot be served: {e}",
                panel.panel_id
            ))
        })?;
        panels.insert(slot.clone(), panel);
    }

    for file in [&manifest.storage, &manifest.tests].into_iter().flatten() {
        read_pinned(&dir, file, MAX_AUX_FILE_BYTES)
            .map_err(|e| ConfigError::new(format!("`{}`: {e}", file.path)))?;
    }

    Ok(LoadedFeature {
        manifest,
        manifest_digest,
        guards,
        panels,
    })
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

/// Validates the panel as it will be served, with every resource input still empty, as a
/// protocol `slot-resolution`: the panel id pattern, the tree's canonical size, and data keys and
/// resources matching the tree. Only the substituted inputs vary per request.
fn check_servable(feature: &str, panel: &LoadedPanel, generation: u64) -> Result<(), String> {
    let data = panel
        .tree
        .data
        .iter()
        .map(|(key, template)| {
            let request = DataRequest {
                resource: template.resource.clone(),
                input: Map::new(),
            };
            (key.clone(), request)
        })
        .collect();
    let probe = SlotResolution {
        generation,
        trace_id: "0".repeat(32),
        panels: vec![ResolvedPanel {
            feature: feature.to_owned(),
            panel_id: panel.panel_id.clone(),
            tree: panel.tree.clone(),
            data,
        }],
    };
    let value = serde_json::to_value(&probe).map_err(|e| e.to_string())?;
    validate_value(Document::SlotResolution, &value).map_err(|e| e.to_string())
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
