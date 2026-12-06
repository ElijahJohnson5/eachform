//! Registration of page surfaces, blocks, replaceable regions (ADR-0031) and host menus
//! (ADR-0041). Regions and menus are slots with extras, served by `regions.rs` and `menus.rs`.

use serde_json::json;

use crate::error::ConfigError;
use crate::json::canonical;
use crate::names::{is_kebab, is_lower_camel, is_role};
use crate::options::{
    ComponentOptions, NavEntry, NavigationOptions, PageSurfaceOptions, RegionOptions, SlotOptions,
};
use crate::register::{
    SlotExtras, allowlist, check_catalog, commit, component_label, register_component,
    register_slot,
};
use crate::register_access::{access_classes, slot_records};
use crate::registry::{RegisteredMenu, RegisteredPageSurface, RegisteredRegion, Registry};
use crate::schema::{compile_schema, context_properties};

const DEFAULT_TIMEOUT_MS: u64 = 450;

fn fail<T>(message: String) -> Result<T, ConfigError> {
    Err(ConfigError::new(message))
}

pub(crate) fn register_page_surface<H>(
    registry: &mut Registry<H>,
    name: &str,
    options: &PageSurfaceOptions<H>,
) -> Result<(), ConfigError> {
    let label = format!("page surface {name}");
    if registry.page_surface(name).is_some() {
        return fail(format!("{label} is already registered"));
    }
    if let Some(navigation) = &options.navigation
        && !is_lower_camel(&navigation.placement)
    {
        return fail(format!(
            "{label}: navigation must be {{ placement: 'main', description: '...' }}"
        ));
    }
    let context = compile_schema(&options.context, &format!("{label} context"))?;
    let permissions = options.permissions.clone();
    let resources = allowlist(
        &label,
        "resource",
        &options.resources,
        &|n| registry.resource(n).map(|r| r.permissions.clone()),
        Some(&permissions),
    )?;
    let actions = allowlist(
        &label,
        "action",
        &options.actions,
        &|n| registry.action(n).map(|a| a.permissions.clone()),
        None,
    )?;
    let records = slot_records(&label, options.records.as_ref())?;
    let fields = context_properties(&context.json);
    if let Some(record_context) = &options.record_context
        && !fields.contains(record_context)
    {
        return fail(format!(
            "{label}: recordContext {record_context} is not a property of the context schema"
        ));
    }
    let classes = access_classes(&label, &options.access_classes, &fields)?;
    let record = RegisteredPageSurface {
        name: name.to_owned(),
        version: options.version.clone(),
        description: options.description.clone(),
        context,
        permissions,
        resources,
        actions,
        records,
        record_context: options.record_context.clone(),
        access_classes: classes,
        navigation: options.navigation.clone(),
        catalog: check_catalog(&label, options.catalog.as_ref())?,
        authorize: options.authorize.clone(),
    };
    commit(registry, &label, record, |r| &mut r.page_surfaces)
}

pub(crate) fn register_block<H>(
    registry: &mut Registry<H>,
    name: &str,
    options: &ComponentOptions,
) -> Result<(), ConfigError> {
    if !is_lower_camel(name) || name.len() > 64 {
        return fail(format!(
            "block {name}: a block name is a component name (letters and digits, starting lower-case)"
        ));
    }
    if component_label(&format!("block {name}"), options.label.as_deref())?.is_none() {
        return fail(format!("block {name}: label is required (people read it)"));
    }
    register_component(registry, name, options)
}

pub(crate) fn register_region<H>(
    registry: &mut Registry<H>,
    name: &str,
    options: &RegionOptions<H>,
) -> Result<(), ConfigError> {
    let label = format!("region {name}");
    let region_label = component_label(&label, Some(&options.label))?.unwrap_or_default();
    if options.blocks.is_empty() || options.blocks.len() > 16 {
        return fail(format!("{label}: blocks must list 1-16 blocks"));
    }
    let context = compile_schema(&options.context, &format!("{label} context"))?;
    let context_bytes = canonical(&context.json).map_err(ConfigError::new)?;
    let mut blocks: Vec<String> = Vec::new();
    for block in &options.blocks {
        if blocks.contains(block) {
            return fail(format!("{label}: block {block} is listed twice"));
        }
        let Some(component) = registry.component(block).filter(|c| c.label.is_some()) else {
            return fail(format!(
                "{label}: block {block} is not registered (block())"
            ));
        };
        if canonical(&component.props.json).ok().as_ref() != Some(&context_bytes) {
            return fail(format!(
                "{label}: block {block} must take exactly the region's context as its props"
            ));
        }
        blocks.push(block.clone());
    }
    let timeout_ms = match options.timeout_ms {
        None => DEFAULT_TIMEOUT_MS,
        Some(ms) if (100..=5000).contains(&ms) => ms,
        Some(_) => {
            return fail(format!(
                "{label}: timeoutMs must be an integer from 100 to 5000"
            ));
        }
    };
    let classes = access_classes(
        &label,
        &options.access_classes,
        &context_properties(&context.json),
    )?;
    for class in &classes {
        if let Some(operation) = class
            .operations
            .iter()
            .find(|op| *op != "list" && *op != "read")
        {
            return fail(format!(
                "{label}: access class {} allows {operation}; a region only lists and reads",
                class.name
            ));
        }
    }
    let slot = SlotOptions {
        version: options.version.clone(),
        description: options.description.clone(),
        context: options.context.clone(),
        permissions: options.permissions.clone(),
        resources: options.resources.clone(),
        actions: Vec::new(),
        records: None,
        access_classes: Vec::new(),
        catalog: options.catalog.clone(),
    };
    let region = RegisteredRegion {
        blocks,
        label: region_label,
        access_classes: classes,
        timeout_ms,
    };
    register_slot(
        registry,
        name,
        &slot,
        SlotExtras {
            region: Some(region),
            menu: None,
        },
    )
}

fn check_menu_label(at: &str, label: &str) -> Result<String, ConfigError> {
    let size = label.chars().count();
    if label.trim() != label || size == 0 || size > 32 {
        return fail(format!(
            "{at}: label must be 1-32 characters without surrounding spaces"
        ));
    }
    Ok(label.to_owned())
}

fn check_entry(
    menu: &str,
    entry: &NavEntry,
    seen: &mut Vec<String>,
) -> Result<NavEntry, ConfigError> {
    let at = format!("navigation {menu} entry {}", entry.id);
    if !is_kebab(&entry.id) || entry.id.len() > 32 {
        return fail(format!(
            "{at}: an entry id is kebab-case, at most 32 characters"
        ));
    }
    if seen.contains(&entry.id) {
        return fail(format!("{at}: listed twice"));
    }
    seen.push(entry.id.clone());
    if !entry.href.starts_with('/') || entry.href.starts_with("//") {
        return fail(format!(
            "{at}: href must be a path of the app (starting with one /)"
        ));
    }
    let roles = match &entry.roles {
        None => None,
        Some(roles) if roles.is_empty() || !roles.iter().all(|r| is_role(r)) => {
            return fail(format!("{at}: roles must list role names (or be left out)"));
        }
        Some(roles) => {
            let mut unique: Vec<String> = Vec::new();
            for role in roles {
                if !unique.contains(role) {
                    unique.push(role.clone());
                }
            }
            Some(unique)
        }
    };
    Ok(NavEntry {
        id: entry.id.clone(),
        label: check_menu_label(&at, &entry.label)?,
        href: entry.href.clone(),
        reserved: entry.reserved,
        roles,
    })
}

/// Reserved entries only lead or trail the menu.
fn check_reserved_places(menu: &str, entries: &[NavEntry]) -> Result<(), ConfigError> {
    let mut phase = 0;
    for entry in entries {
        if entry.reserved {
            if phase == 1 {
                phase = 2;
            }
        } else if phase == 2 {
            return fail(format!(
                "navigation {menu}: entry {} comes after a trailing reserved entry; reserved entries only lead or trail the menu",
                entry.id
            ));
        } else {
            phase = 1;
        }
    }
    Ok(())
}

pub(crate) fn register_navigation<H>(
    registry: &mut Registry<H>,
    name: &str,
    options: &NavigationOptions,
) -> Result<(), ConfigError> {
    let at = format!("navigation {name}");
    if options.entries.is_empty() || options.entries.len() > 24 {
        return fail(format!("{at}: entries must list 1-24 entries"));
    }
    let mut seen = Vec::new();
    let entries = options
        .entries
        .iter()
        .map(|entry| check_entry(name, entry, &mut seen))
        .collect::<Result<Vec<_>, _>>()?;
    check_reserved_places(name, &entries)?;
    let label = check_menu_label(&at, &options.label)?;
    let timeout_ms = options.timeout_ms.unwrap_or(DEFAULT_TIMEOUT_MS);
    if !(100..=5000).contains(&timeout_ms) {
        return fail(format!(
            "{at}: timeoutMs must be an integer from 100 to 5000"
        ));
    }
    if let Some(pages) = &options.pages {
        if registry
            .page_surface(&pages.surface)
            .is_none_or(|surface| surface.navigation.is_none())
        {
            return fail(format!(
                "{at}: pages.surface {} is not a page surface registered with navigation (register it first)",
                pages.surface
            ));
        }
        if !pages.href.starts_with('/') || pages.href.starts_with("//") {
            return fail(format!(
                "{at}: pages.href must give a page's link from its slug"
            ));
        }
    }
    let menu = RegisteredMenu {
        entries,
        pages: options.pages.clone(),
        label,
        timeout_ms,
    };
    let slot = SlotOptions {
        version: options.version.clone(),
        description: options.description.clone(),
        context: json!({ "type": "object", "additionalProperties": false, "properties": {} }),
        catalog: options.catalog.clone(),
        ..SlotOptions::default()
    };
    register_slot(
        registry,
        name,
        &slot,
        SlotExtras {
            region: None,
            menu: Some(menu),
        },
    )
}
