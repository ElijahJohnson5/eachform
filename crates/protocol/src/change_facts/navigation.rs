//! `navigation.arrange` and `navigation.hide` facts (ADR-0041): a candidate that adds, changes or
//! drops its profile of a host menu says so in plain terms: the menu before and after as
//! sketches (host entries by label, feature pages the profile names, groups), the links shown
//! under another label and the links it hides. Hiding a host entry is also its own fact
//! (`navigation.hide`), so a policy can review it while arranging goes live: hiding is
//! presentation (the host still enforces access to every page), but it changes what the whole
//! team can find in the provider's product.

use std::collections::BTreeSet;

use super::types::{
    MenuEntryLabel, MenuFactLink, MenuRename, MenuSketchItem, NavigationArrange, NavigationHide,
    RegionChange,
};
use super::{Context, Fact, Side};
use crate::types::{MenuDefinition, MenuItem, MenuLink, MenuProfile, MenuRef, UiNode, UiTree};

/// The menu slots `side` has a tree in.
fn menu_slots<'a>(side: &'a Side, context: &'a Context) -> impl Iterator<Item = &'a String> {
    side.manifest
        .ui
        .keys()
        .filter(|slot| menu_of(slot, context).is_some())
}

fn menu_of<'a>(slot: &str, context: &'a Context) -> Option<&'a MenuDefinition> {
    context
        .contract
        .slots
        .get(slot)
        .and_then(|definition| definition.menu.as_ref())
}

/// The menu slots whose profile differs between the two sides; `manifest.rs` leaves them out of
/// its `manifest.ui` facts (the profile explains requiring the slot).
pub(super) fn changed_menus(before: &Side, after: &Side, context: &Context) -> BTreeSet<String> {
    menu_slots(before, context)
        .chain(menu_slots(after, context))
        .filter(|slot| {
            before.manifest.ui.get(*slot).map(|file| &file.digest)
                != after.manifest.ui.get(*slot).map(|file| &file.digest)
        })
        .cloned()
        .collect()
}

/// The profile in `side`'s tree for `menu`, if it has a menu tree there.
fn profile(side: &Side, menu: &str) -> Option<MenuProfile> {
    let tree: UiTree = serde_json::from_value(side.ui.get(menu)?.clone()).ok()?;
    match tree.root {
        UiNode::Menu { items, hidden } => Some(MenuProfile { items, hidden }),
        _ => None,
    }
}

/// A page's slug in words: `scheduled-jobs` is "Scheduled jobs".
#[must_use]
pub fn slug_words(slug: &str) -> String {
    let words = slug.replace('-', " ");
    let mut chars = words.chars();
    chars.next().map_or_else(String::new, |first| {
        first.to_uppercase().chain(chars).collect()
    })
}

/// A link as a fact link, with the label it shows.
fn fact_link(link: &MenuLink, menu: &MenuDefinition) -> MenuFactLink {
    match link {
        MenuLink::Entry { entry, label } => MenuFactLink::Entry {
            entry: entry.clone(),
            label: label
                .clone()
                .or_else(|| menu.entry(entry).map(|e| e.label.clone()))
                .unwrap_or_else(|| entry.clone()),
            reserved: false,
        },
        MenuLink::Page { page, label } => MenuFactLink::Page {
            page: page.clone(),
            label: label.clone().unwrap_or_else(|| slug_words(page)),
        },
    }
}

fn reference_link(reference: &MenuRef, menu: &MenuDefinition) -> MenuFactLink {
    match reference {
        MenuRef::Entry { entry } => fact_link(
            &MenuLink::Entry {
                entry: entry.clone(),
                label: None,
            },
            menu,
        ),
        MenuRef::Page { page } => fact_link(
            &MenuLink::Page {
                page: page.clone(),
                label: None,
            },
            menu,
        ),
    }
}

/// The menu as `profile` leaves it (the host's usual menu without one): leading reserved
/// entries, the profile's items, the customizable entries it does not name in the host's order,
/// then trailing reserved entries. Feature pages it does not name are not in the sketch.
fn sketch(menu: &MenuDefinition, profile: Option<&MenuProfile>) -> Vec<MenuSketchItem> {
    let reserved = |id: &str, label: &str| {
        MenuSketchItem::Link(MenuFactLink::Entry {
            entry: id.to_owned(),
            label: label.to_owned(),
            reserved: true,
        })
    };
    let first_customizable = menu.entries.iter().position(|e| !e.reserved);
    let (leading, rest) = menu
        .entries
        .split_at(first_customizable.unwrap_or(menu.entries.len()));
    let mut out: Vec<MenuSketchItem> = leading
        .iter()
        .map(|entry| reserved(&entry.id, &entry.label))
        .collect();
    let named: BTreeSet<MenuRef> = profile
        .map(|p| {
            p.links()
                .into_iter()
                .map(MenuLink::reference)
                .chain(p.hidden().iter().cloned())
                .collect()
        })
        .unwrap_or_default();
    for item in profile.map_or(&[][..], |p| p.items.as_slice()) {
        out.push(match item {
            MenuItem::Link(link) => MenuSketchItem::Link(fact_link(link, menu)),
            MenuItem::Group { group, items } => MenuSketchItem::Group {
                group: group.clone(),
                items: items.iter().map(|link| fact_link(link, menu)).collect(),
            },
        });
    }
    for entry in rest.iter().filter(|entry| !entry.reserved) {
        let reference = MenuRef::Entry {
            entry: entry.id.clone(),
        };
        if !named.contains(&reference) {
            out.push(MenuSketchItem::Link(reference_link(&reference, menu)));
        }
    }
    out.extend(
        rest.iter()
            .filter(|entry| entry.reserved)
            .map(|entry| reserved(&entry.id, &entry.label)),
    );
    out
}

/// How people know the menu: the catalog's label, else the contract's description.
fn menu_label(menu: &str, context: &Context) -> String {
    let capability = context.catalog.capabilities.get(&format!("slot:{menu}"));
    capability
        .and_then(|capability| capability.label.clone())
        .or_else(|| capability.map(|capability| capability.description.clone()))
        .or_else(|| {
            context
                .contract
                .slots
                .get(menu)
                .map(|definition| definition.description.clone())
        })
        .unwrap_or_else(|| menu.to_owned())
}

/// The host entries `profile` hides.
fn hidden_entries(profile: Option<&MenuProfile>) -> BTreeSet<String> {
    profile
        .map(|p| {
            p.hidden()
                .iter()
                .filter_map(|reference| match reference {
                    MenuRef::Entry { entry } => Some(entry.clone()),
                    MenuRef::Page { .. } => None,
                })
                .collect()
        })
        .unwrap_or_default()
}

/// Facts for every changed menu.
pub(super) fn facts(before: &Side, after: &Side, context: &Context, out: &mut Vec<Fact>) {
    for name in changed_menus(before, after, context) {
        let Some(menu) = menu_of(&name, context) else {
            continue;
        };
        let old = profile(before, &name);
        let new = profile(after, &name);
        let change = match (
            before.manifest.ui.contains_key(&name),
            after.manifest.ui.contains_key(&name),
        ) {
            (false, _) => RegionChange::Added,
            (true, true) => RegionChange::Changed,
            (true, false) => RegionChange::Removed,
        };
        let renamed = new
            .as_ref()
            .map(|p| {
                p.links()
                    .into_iter()
                    .filter_map(|link| {
                        let to = link.label()?;
                        let reference = link.reference();
                        let own = reference_link(&reference, menu);
                        let (entry, page) = match reference {
                            MenuRef::Entry { entry } => (Some(entry), None),
                            MenuRef::Page { page } => (None, Some(page)),
                        };
                        (own.label() != to).then(|| MenuRename {
                            entry,
                            page,
                            from: own.label().to_owned(),
                            to: to.to_owned(),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        let hidden = new
            .as_ref()
            .map(|p| p.hidden().iter().map(|r| reference_link(r, menu)).collect())
            .unwrap_or_default();
        let label = menu_label(&name, context);
        let was_hidden = hidden_entries(old.as_ref());
        let newly: Vec<MenuEntryLabel> = hidden_entries(new.as_ref())
            .into_iter()
            .filter(|entry| !was_hidden.contains(entry))
            .map(|entry| MenuEntryLabel {
                label: menu
                    .entry(&entry)
                    .map_or_else(|| entry.clone(), |e| e.label.clone()),
                entry,
            })
            .collect();
        // Newly hidden entries in the host's order.
        let mut newly = newly;
        newly.sort_by_key(|hidden| {
            menu.entries
                .iter()
                .position(|entry| entry.id == hidden.entry)
                .unwrap_or(usize::MAX)
        });
        if !newly.is_empty() {
            out.push(Fact::NavigationHide(NavigationHide {
                menu: name.clone(),
                label: label.clone(),
                entries: newly,
            }));
        }
        out.push(Fact::NavigationArrange(NavigationArrange {
            before: sketch(menu, old.as_ref()),
            after: sketch(menu, new.as_ref()),
            menu: name,
            label,
            change,
            renamed,
            hidden,
        }));
    }
}
