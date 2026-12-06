//! Feature bundles: loading and verifying one bundle directory (rules 4, 5, 8 and 9).

use std::collections::BTreeMap;
use std::path::Path;

use eachform_protocol::{
    ContractBundle, Document, FeatureManifest, FeatureStorage, check_menu_tree,
    check_page_not_menu, check_page_not_region, check_region_tree, decode, semver,
};

use super::files::{
    check_pin, json_digest, max_bytes, panel_id, read_inside, read_pinned, resolve_inside,
};
use super::panels::{check_references, check_servable, check_servable_page, load_panel};
use super::trees::{check_page_tree, check_region_access, check_slot_tree};
use super::{ConfigError, LoadedFeature, MAX_AUX_FILE_BYTES, fail};
use crate::sandbox::{MAX_MODULE_BYTES, SandboxEngine};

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
///
/// [`Installations::load`]: super::Installations::load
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

pub(super) fn load_feature(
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
        // A replaceable region's tree (ADR-0031) reads records like a page (records and queries
        // through the region's access classes) and never writes; a slot's lists records through
        // access classes and has no page-only constructs (ADR-0040).
        let region = contract
            .slots
            .get(slot)
            .is_some_and(|definition| definition.region.is_some());
        if region {
            check_region_access(&panel.tree, storage.as_ref())
        } else {
            check_slot_tree(&manifest, &panel.tree, storage.as_ref())
        }
        .map_err(|e| ConfigError::new(format!("{at}: {e}")))?;
        check_region_tree(contract, &manifest, slot, &panel.tree)
            .map_err(|e| ConfigError::new(format!("{at}: {e}")))?;
        // A menu takes only a menu profile, and a profile only a menu (ADR-0041).
        check_menu_tree(contract, slot, &panel.tree)
            .map_err(|e| ConfigError::new(format!("{at}: {e}")))?;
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
        check_page_not_region(&panel.tree).map_err(|e| ConfigError::new(format!("{at}: {e}")))?;
        check_page_not_menu(&panel.tree).map_err(|e| ConfigError::new(format!("{at}: {e}")))?;
        check_page_tree(&manifest, page, &panel.tree, storage.as_ref())
            .map_err(|e| ConfigError::new(format!("{at}: {e}")))?;
        check_references(&manifest, storage.as_ref(), contract, &mut panel)
            .map_err(|e| ConfigError::new(format!("{at}: {e}")))?;
        check_servable_page(id, &manifest.pages, page_id, page, &panel, generation)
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
