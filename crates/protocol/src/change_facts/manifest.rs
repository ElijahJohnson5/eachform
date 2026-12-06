//! Manifest facts: newly required resources and actions, guards, slot UI, permissions and the
//! feature description. A requirement or permission change no fact explains is `unclassified`.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::json;

use super::{CapabilityUse, Context, Fact, GuardChange, PresentationChange, Side};
use crate::types::FileRef;

/// The resources and actions the candidate newly requires or no longer requires.
#[derive(Debug, Default)]
pub(super) struct Requires {
    pub new_resources: BTreeSet<String>,
    pub new_actions: BTreeSet<String>,
    pub removed_resources: BTreeSet<String>,
    pub removed_actions: BTreeSet<String>,
}

pub(super) fn unclassified(reason: &str, subject: impl Into<String>, page: Option<&str>) -> Fact {
    Fact::Unclassified {
        reason: reason.to_owned(),
        subject: subject.into(),
        page: page.map(str::to_owned),
    }
}

/// Keys added to and removed from a requirement map, and kept keys whose range changed.
fn diff(
    before: &BTreeMap<String, String>,
    after: &BTreeMap<String, String>,
) -> (BTreeSet<String>, BTreeSet<String>, BTreeSet<String>) {
    let added = after
        .keys()
        .filter(|key| !before.contains_key(*key))
        .cloned()
        .collect();
    let removed = before
        .keys()
        .filter(|key| !after.contains_key(*key))
        .cloned()
        .collect();
    let ranged = after
        .iter()
        .filter(|(key, range)| before.get(*key).is_some_and(|old| old != *range))
        .map(|(key, _)| key.clone())
        .collect();
    (added, removed, ranged)
}

/// Pages of `side` whose trees use resource (or, with `actions`, action) `name`.
fn users(side: &Side, name: &str, actions: bool) -> Vec<String> {
    side.pages
        .iter()
        .filter(|(_, page)| {
            let map = if actions {
                &page.signature.actions
            } else {
                &page.signature.reads
            };
            map.contains_key(name)
        })
        .map(|(id, _)| id.clone())
        .collect()
}

pub(super) fn facts(
    installed: &Side,
    candidate: &Side,
    has_installed: bool,
    context: &Context,
    out: &mut Vec<Fact>,
) -> Requires {
    let before = &installed.manifest;
    let after = &candidate.manifest;
    let mut requires = Requires::default();

    let (added, removed, ranged) = diff(&before.requires.resources, &after.requires.resources);
    for name in added {
        match context.contract.resources.get(&name) {
            Some(definition) => out.push(Fact::ResourceRead(CapabilityUse {
                name: name.clone(),
                description: definition.description.clone(),
                pages: users(candidate, &name, false),
            })),
            None => out.push(unclassified(
                "capability.unknown",
                format!("resource:{name}"),
                None,
            )),
        }
        requires.new_resources.insert(name);
    }
    requires.removed_resources = removed;
    for name in ranged {
        out.push(unclassified(
            "manifest.requires",
            format!("resource:{name}"),
            None,
        ));
    }

    let (added, removed, ranged) = diff(&before.requires.actions, &after.requires.actions);
    for name in added {
        match context.contract.actions.get(&name) {
            Some(definition) => out.push(Fact::ActionUse(CapabilityUse {
                name: name.clone(),
                description: definition.description.clone(),
                pages: users(candidate, &name, true),
            })),
            None => out.push(unclassified(
                "capability.unknown",
                format!("action:{name}"),
                None,
            )),
        }
        requires.new_actions.insert(name);
    }
    requires.removed_actions = removed;
    for name in ranged {
        out.push(unclassified(
            "manifest.requires",
            format!("action:{name}"),
            None,
        ));
    }
    // A requirement no installed page used cannot be explained by a page change.
    for name in &requires.removed_resources {
        if users(installed, name, false).is_empty() {
            out.push(unclassified("resource.removed", name.clone(), None));
        }
    }
    for name in &requires.removed_actions {
        if users(installed, name, true).is_empty() {
            out.push(unclassified("action.removed", name.clone(), None));
        }
    }

    surfaces(installed, candidate, out);
    // A region's layout has its own fact (`regions.rs`), which explains requiring the region and
    // the blocks it places; a panel added to or removed from a slot is its own fact too, said
    // once with the slot it requires; any other requirement or slot tree change is unclassified.
    // A menu's profile (ADR-0041) has its own facts (`navigation.rs`), which explain requiring
    // the menu slot, like a region's layout.
    let mut regions = super::regions::changed_regions(installed, candidate, context);
    regions.extend(super::navigation::changed_menus(
        installed, candidate, context,
    ));
    let blocks = super::regions::blocks_of(&regions, context);
    let panels = panels(&before.ui, &after.ui, &regions, out);
    for (kind, before_map, after_map, explained) in [
        (
            "slot",
            &before.requires.slots,
            &after.requires.slots,
            &regions,
        ),
        (
            "component",
            &before.requires.components,
            &after.requires.components,
            &blocks,
        ),
    ] {
        let (added, removed, ranged) = diff(before_map, after_map);
        for name in added.iter().chain(&removed).chain(&ranged) {
            if explained.contains(name)
                || (kind == "slot" && panels.contains(name) && !ranged.contains(name))
            {
                continue;
            }
            out.push(unclassified(
                "manifest.requires",
                format!("{kind}:{name}"),
                None,
            ));
        }
    }
    let guards = guards(installed, candidate, out);
    if before.tests != after.tests && !guards {
        out.push(unclassified("manifest.tests", "tests", None));
    }
    permissions(installed, candidate, context, out);
    if before.protocol != after.protocol {
        out.push(unclassified(
            "manifest.protocol",
            after.protocol.to_string(),
            None,
        ));
    }
    if has_installed && before.description != after.description {
        out.push(Fact::Presentation {
            change: PresentationChange::FeatureDescription,
            page: None,
            before: json!(before.description),
            after: json!(after.description),
        });
    }
    requires
}

/// Page surfaces: a new one is explained by a new page on it, a removed one by its pages being
/// removed; anything else (and every range change) is unclassified.
fn surfaces(installed: &Side, candidate: &Side, out: &mut Vec<Fact>) {
    // Whether a page of `side` on `surface` is missing from `other` (added or removed).
    let on = |side: &Side, surface: &str, other: &Side| {
        side.pages
            .iter()
            .any(|(id, page)| page.meta.surface == surface && !other.pages.contains_key(id))
    };
    let (added, removed, ranged) = diff(
        &installed.manifest.requires.page_surfaces,
        &candidate.manifest.requires.page_surfaces,
    );
    for surface in added {
        if !on(candidate, &surface, installed) {
            out.push(unclassified(
                "manifest.requires",
                format!("pageSurface:{surface}"),
                None,
            ));
        }
    }
    for surface in removed {
        if !on(installed, &surface, candidate) {
            out.push(unclassified(
                "manifest.requires",
                format!("pageSurface:{surface}"),
                None,
            ));
        }
    }
    for surface in ranged {
        out.push(unclassified(
            "manifest.requires",
            format!("pageSurface:{surface}"),
            None,
        ));
    }
}

/// Slot UI facts: a panel added to a slot (`panel.added`), taken out of one (`panel.removed`), or
/// changed (`manifest.ui`); a region's layout is its own fact (`regions.rs`). Returns the slots
/// that gained or lost their panel.
fn panels(
    before: &BTreeMap<String, FileRef>,
    after: &BTreeMap<String, FileRef>,
    regions: &BTreeSet<String>,
    out: &mut Vec<Fact>,
) -> BTreeSet<String> {
    let mut moved = BTreeSet::new();
    for slot in changed_files(before, after) {
        if regions.contains(&slot) {
            continue;
        }
        let reason = match (before.contains_key(&slot), after.contains_key(&slot)) {
            (false, _) => "panel.added",
            (_, false) => "panel.removed",
            _ => "manifest.ui",
        };
        if reason != "manifest.ui" {
            moved.insert(slot.clone());
        }
        out.push(unclassified(reason, slot, None));
    }
    moved
}

/// Keys whose file is added, removed or has another digest.
fn changed_files(
    before: &BTreeMap<String, FileRef>,
    after: &BTreeMap<String, FileRef>,
) -> BTreeSet<String> {
    before
        .keys()
        .chain(after.keys())
        .filter(|key| before.get(*key).map(|f| &f.digest) != after.get(*key).map(|f| &f.digest))
        .cloned()
        .collect()
}

/// Guard facts per hook module; hook requirements without a matching module change are
/// unclassified. Returns whether any guard changed.
fn guards(installed: &Side, candidate: &Side, out: &mut Vec<Fact>) -> bool {
    let before = &installed.manifest.logic;
    let after = &candidate.manifest.logic;
    let changed = changed_files(before, after);
    for hook in &changed {
        let change = GuardChange {
            hook: hook.clone(),
            before: before.get(hook).map(|file| file.digest.clone()),
            after: after.get(hook).map(|file| file.digest.clone()),
        };
        out.push(match (&change.before, &change.after) {
            (None, _) => Fact::GuardAdded(change),
            (_, None) => Fact::GuardRemoved(change),
            _ => Fact::GuardChanged(change),
        });
    }
    let (added, removed, ranged) = diff(
        &installed.manifest.requires.hooks,
        &candidate.manifest.requires.hooks,
    );
    for hook in added.iter().chain(&removed) {
        if !changed.contains(hook) {
            out.push(unclassified(
                "manifest.requires",
                format!("hook:{hook}"),
                None,
            ));
        }
    }
    for hook in ranged {
        out.push(unclassified(
            "manifest.requires",
            format!("hook:{hook}"),
            None,
        ));
    }
    !changed.is_empty()
}

/// The permissions the contract says the capabilities a manifest requires need, by capability.
fn needs<'a>(side: &'a Side, context: &'a Context) -> BTreeMap<String, BTreeSet<&'a str>> {
    let contract = &context.contract;
    let requires = &side.manifest.requires;
    let mut out: BTreeMap<String, BTreeSet<&str>> = BTreeMap::new();
    let mut need = |capability: String, permissions: &'a [String]| {
        out.entry(capability)
            .or_default()
            .extend(permissions.iter().map(String::as_str));
    };
    for name in requires.resources.keys() {
        if let Some(definition) = contract.resources.get(name) {
            need(format!("resource:{name}"), &definition.permissions);
        }
    }
    for name in requires.actions.keys() {
        if let Some(definition) = contract.actions.get(name) {
            need(format!("action:{name}"), &definition.permissions);
        }
    }
    for name in requires.page_surfaces.keys() {
        if let Some(definition) = contract.page_surfaces.get(name) {
            need(format!("pageSurface:{name}"), &definition.permissions);
        }
    }
    for name in requires.slots.keys() {
        if let Some(definition) = contract.slots.get(name) {
            need(format!("slot:{name}"), &definition.permissions);
        }
    }
    out
}

/// A new permission is explained when a newly required capability needs it; a dropped one when
/// a capability that is no longer required needed it and no remaining capability does.
fn permissions(installed: &Side, candidate: &Side, context: &Context, out: &mut Vec<Fact>) {
    let before: BTreeSet<&String> = installed.manifest.permissions.iter().collect();
    let after: BTreeSet<&String> = candidate.manifest.permissions.iter().collect();
    let old = needs(installed, context);
    let new = needs(candidate, context);
    for permission in after.difference(&before) {
        let explained = new.iter().any(|(capability, set)| {
            !old.contains_key(capability) && set.contains(permission.as_str())
        });
        if !explained {
            out.push(unclassified(
                "manifest.permission",
                (*permission).clone(),
                None,
            ));
        }
    }
    for permission in before.difference(&after) {
        let still_needed = new.values().any(|set| set.contains(permission.as_str()));
        let dropped_with = old.iter().any(|(capability, set)| {
            !new.contains_key(capability) && set.contains(permission.as_str())
        });
        if still_needed || !dropped_with {
            out.push(unclassified(
                "manifest.permission",
                (*permission).clone(),
                None,
            ));
        }
    }
}
