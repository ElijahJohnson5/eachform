//! UI tree rules: slot and page trees (rules 10 and 12), page slugs (rule 11) and text inputs
//! (rule 9).

use std::collections::BTreeMap;

use eachform_protocol::{
    ContractBundle, FeatureManifest, FeaturePage, FeatureStorage, FieldSchema, InputType, UiNode,
    UiTree,
};

use super::{ConfigError, Installation, fail};

/// Every node of `root`, depth first in document order.
fn nodes(root: &UiNode) -> Vec<&UiNode> {
    fn walk<'a>(node: &'a UiNode, out: &mut Vec<&'a UiNode>) {
        out.push(node);
        match node {
            UiNode::Stack { children, .. }
            | UiNode::Columns { children }
            | UiNode::Form { children, .. } => {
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

/// A slot tree (rule 12, as amended for panels feature plans place on host pages): a `query`
/// source only over a collection with an access class (the host lists records in a slot only
/// through one); links, board card links and summary tile links only to a page of the same
/// feature, and so does where a form goes after a save; no `createRecord` form and no form with
/// `steps` (those stay on pages).
pub(super) fn check_slot_tree(
    manifest: &FeatureManifest,
    tree: &UiTree,
    storage: Option<&FeatureStorage>,
) -> Result<(), String> {
    for (key, query) in &tree.queries {
        let has_access = storage
            .and_then(|storage| storage.collections.get(&query.collection))
            .is_some_and(|collection| collection.access.is_some());
        if !has_access {
            return Err(format!(
                "data `{key}`: collection `{}` has no access class; a slot lists records only through one",
                query.collection
            ));
        }
    }
    for node in nodes(&tree.root) {
        match node {
            UiNode::Link { page: slug, .. } => opens_own_page(manifest, slug)?,
            UiNode::Board { links, .. } => {
                for link in links.iter().flatten() {
                    opens_own_page(manifest, &link.page)?;
                }
            }
            UiNode::Summary { tiles, .. } => {
                for link in tiles.iter().flatten().filter_map(|tile| tile.link.as_ref()) {
                    opens_own_page(manifest, &link.page)?;
                }
            }
            UiNode::Form { id, submit, .. } if submit.create_record.is_some() => {
                return Err(format!(
                    "form `{id}`: a slot tree cannot create records (pages only)"
                ));
            }
            // Where a save leads (ADR-0039) follows the rule for links.
            UiNode::Form {
                done: Some(done), ..
            } => opens_own_page(manifest, &done.page)?,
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

/// A replaceable region's tree (ADR-0031): it reads feature records like a page, so every
/// collection it reads or queries has an access class (`access`) on the region; it writes
/// nothing ([`eachform_protocol::check_region_tree`] refused forms, buttons and links).
pub(super) fn check_region_access(
    tree: &UiTree,
    storage: Option<&FeatureStorage>,
) -> Result<(), String> {
    let has_access = |name: &str| {
        storage
            .and_then(|storage| storage.collections.get(name))
            .is_none_or(|collection| collection.access.is_some())
    };
    let read = tree
        .records
        .iter()
        .map(|(key, locator)| (key, &locator.collection))
        .chain(
            tree.queries
                .iter()
                .map(|(key, query)| (key, &query.collection)),
        );
    for (key, collection) in read {
        if !has_access(collection) {
            return Err(format!(
                "data `{key}`: collection `{collection}` has no access class; a region reads records only through one"
            ));
        }
    }
    Ok(())
}

/// A page tree (rule 12): no buttons; every form writes a record (`saveRecord` or
/// `createRecord`) and triggers no host action, or runs an action sequence (`steps`, rule 14,
/// ADR-0018); every collection the tree reads, lists or
/// writes has a page access class (`access`), so the host's rule applies to each record; every
/// link, and where every form goes after a save (ADR-0039), opens a page of the same feature on
/// the same surface.
pub(super) fn check_page_tree(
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
            UiNode::Form {
                id, submit, done, ..
            } => {
                // Where a save leads (ADR-0039) follows the rule for links.
                if let Some(done) = done {
                    opens_feature_page(manifest, page, &done.page)?;
                }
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
            UiNode::Link { page: slug, .. } => opens_feature_page(manifest, page, slug)?,
            // A board's card links (ADR-0038) follow the same rule as link nodes.
            UiNode::Board { links, .. } => {
                for link in links.iter().flatten() {
                    opens_feature_page(manifest, page, &link.page)?;
                }
            }
            // A summary's tile links (ADR-0036) follow the same rule as link nodes.
            UiNode::Summary { tiles, .. } => {
                for link in tiles.iter().flatten().filter_map(|tile| tile.link.as_ref()) {
                    opens_feature_page(manifest, page, &link.page)?;
                }
            }
            _ => {}
        }
    }
    Ok(())
}

/// A link from a slot panel may open only a page of the same feature (the host maps its slug).
fn opens_own_page(manifest: &FeatureManifest, slug: &str) -> Result<(), String> {
    if manifest.pages.values().any(|page| page.slug == slug) {
        Ok(())
    } else {
        Err(format!("link to `{slug}`: not a page of this feature"))
    }
}

/// A link from `page` may open only a page of the same feature on the same surface.
fn opens_feature_page(
    manifest: &FeatureManifest,
    page: &FeaturePage,
    slug: &str,
) -> Result<(), String> {
    let known = manifest
        .pages
        .values()
        .any(|other| other.surface == page.surface && other.slug == slug);
    if known {
        Ok(())
    } else {
        Err(format!(
            "link to `{slug}`: not a page of this feature on `{}`",
            page.surface
        ))
    }
}

/// Per tenant, no two installed pages share a slug on one page surface (rule 11), so a slug
/// names at most one page and resolving it never depends on install order.
pub(super) fn check_page_slugs(at: &str, installs: &[Installation]) -> Result<(), ConfigError> {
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

/// Per tenant, at most one installed feature replaces a region (ADR-0031) or arranges a menu
/// (ADR-0041): two layouts of one region, or two profiles of one menu, cannot both be shown, and
/// which one won must never depend on install order.
pub(super) fn check_exclusive_occupants(
    at: &str,
    installs: &[Installation],
    contract: &ContractBundle,
) -> Result<(), ConfigError> {
    let mut seen: BTreeMap<&str, &str> = BTreeMap::new();
    for install in installs {
        let exclusive = install.manifest().ui.keys().filter_map(|slot| {
            let definition = contract.slots.get(slot.as_str())?;
            match (&definition.region, &definition.menu) {
                (Some(_), _) => Some((slot, false)),
                (None, Some(_)) => Some((slot, true)),
                (None, None) => None,
            }
        });
        for (slot, menu) in exclusive {
            if let Some(other) = seen.insert(slot, install.feature_id())
                && other != install.feature_id()
            {
                let feature = install.feature_id();
                return fail(if menu {
                    format!(
                        "{at}: menu `{slot}` is arranged by both `{other}` and `{feature}`; a menu has one profile per tenant"
                    )
                } else {
                    format!(
                        "{at}: region `{slot}` is replaced by both `{other}` and `{feature}`; a region has one replacement per tenant"
                    )
                });
            }
        }
    }
    Ok(())
}
/// Most code points a text input accepts without its own `maxLength` (`protocol/README.md`).
const DEFAULT_TEXT_MAX_LENGTH: u32 = 500;
/// Most code points a text area accepts without its own `maxLength` (ADR-0035).
const DEFAULT_TEXT_AREA_MAX_LENGTH: u32 = 2000;
/// Text inputs and text areas of forms that save a record, beyond `check_tree_storage`: neither
/// edits an enumerated (`enum`/`const`) property (a select does), and neither accepts more code
/// points than the property's `maxLength` (500 for a text input and 2,000 for a text area when
/// it sets none), so the browser, the host SDK and the runtime agree on what fits.
pub(super) fn check_text_inputs(node: &UiNode, storage: &FeatureStorage) -> Result<(), String> {
    fn inputs<'a>(nodes: &'a [UiNode], out: &mut Vec<(&'a str, u32, &'static str)>) {
        for node in nodes {
            match node {
                UiNode::Input {
                    name,
                    input_type: InputType::Text,
                    max_length,
                    ..
                } => out.push((
                    name,
                    max_length.unwrap_or(DEFAULT_TEXT_MAX_LENGTH),
                    "text input",
                )),
                UiNode::TextArea {
                    name, max_length, ..
                } => out.push((
                    name,
                    max_length.unwrap_or(DEFAULT_TEXT_AREA_MAX_LENGTH),
                    "text area",
                )),
                UiNode::Stack { children, .. } | UiNode::Columns { children } => {
                    inputs(children, out);
                }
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
            for (name, accepted, what) in found {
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
                        "form `{id}`: {what} `{name}` edits an enumerated property; use a select"
                    ));
                }
                if let Some(limit) = max_length
                    && accepted > *limit
                {
                    return Err(format!(
                        "form `{id}`: {what} `{name}` allows {accepted} characters, the property at most {limit}"
                    ));
                }
            }
            Ok(())
        }
        UiNode::Stack { children, .. } | UiNode::Columns { children } => children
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
