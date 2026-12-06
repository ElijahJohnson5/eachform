//! Page facts: added and removed pages, their audiences against the roles the catalog says the
//! page surface admits, title and navigation changes, and what each changed page tree does.

use std::collections::BTreeSet;

use serde_json::{Value, json};

use super::manifest::{Requires, unclassified};
use super::signature::labels;
use super::storage::SchemaChanges;
use super::{AudienceChange, Context, Fact, PageView, PresentationChange, Side};

/// What the rest of the change already explains.
pub(super) struct Changes<'a> {
    pub schema: &'a SchemaChanges,
    /// Collections whose `records.operations` changed.
    pub operations: &'a BTreeSet<String>,
    pub requires: &'a Requires,
}

fn surface_roles(context: &Context, surface: &str) -> Option<Vec<String>> {
    context
        .catalog
        .capabilities
        .get(&format!("pageSurface:{surface}"))
        .and_then(|capability| capability.roles.clone())
}

/// Every role is one the surface admits; a page without an audience is within its surface.
fn within(roles: Option<&Vec<String>>, admitted: Option<&Vec<String>>) -> bool {
    roles.is_none_or(|roles| {
        admitted.is_some_and(|admitted| roles.iter().all(|role| admitted.contains(role)))
    })
}

fn audience(page: &PageView) -> Option<Vec<String>> {
    page.meta
        .audience
        .as_ref()
        .map(|audience| audience.roles.clone())
}

pub(super) fn facts(
    installed: &Side,
    candidate: &Side,
    changes: &Changes<'_>,
    context: &Context,
    out: &mut Vec<Fact>,
) {
    for (id, page) in &candidate.pages {
        match installed.pages.get(id) {
            None => {
                added(id, page, context, out);
                super::boards::new_moves(id, None, page, installed, out);
            }
            Some(old) => {
                meta(id, old, page, context, out);
                tree(id, old, page, installed, changes, out);
            }
        }
        undeclared(id, installed.pages.get(id), page, candidate, out);
    }
    for (id, old) in &installed.pages {
        if !candidate.pages.contains_key(id) {
            out.push(Fact::PageRemoved {
                page: id.clone(),
                slug: old.meta.slug.clone(),
                title: old.meta.title.clone(),
            });
        }
    }
}

fn added(id: &str, page: &PageView, context: &Context, out: &mut Vec<Fact>) {
    let meta = &page.meta;
    let roles = audience(page);
    let admitted = surface_roles(context, &meta.surface);
    out.push(Fact::PageAdded {
        page: id.to_owned(),
        slug: meta.slug.clone(),
        title: meta.title.clone(),
        surface: meta.surface.clone(),
        navigation: meta.navigation.clone(),
    });
    out.push(Fact::AudienceInitial {
        page: id.to_owned(),
        surface: meta.surface.clone(),
        within_surface: within(roles.as_ref(), admitted.as_ref()),
        roles,
        surface_roles: admitted,
    });
    if let Some(entry) = &meta.navigation {
        out.push(Fact::Presentation {
            change: PresentationChange::PageNavigation,
            page: Some(id.to_owned()),
            before: Value::Null,
            after: json!(entry),
        });
    }
}

fn meta(id: &str, old: &PageView, page: &PageView, context: &Context, out: &mut Vec<Fact>) {
    let (before, after) = (&old.meta, &page.meta);
    if before.surface != after.surface {
        out.push(unclassified(
            "page.surface",
            after.surface.clone(),
            Some(id),
        ));
    }
    if before.slug != after.slug {
        out.push(unclassified("page.slug", after.slug.clone(), Some(id)));
    }
    let mut present = |change, old: Value, new: Value| {
        out.push(Fact::Presentation {
            change,
            page: Some(id.to_owned()),
            before: old,
            after: new,
        });
    };
    if before.title != after.title {
        present(
            PresentationChange::PageTitle,
            json!(before.title),
            json!(after.title),
        );
    }
    if before.navigation != after.navigation {
        present(
            PresentationChange::PageNavigation,
            json!(before.navigation),
            json!(after.navigation),
        );
    }
    let (from, to) = (audience(old), audience(page));
    if from == to {
        return;
    }
    let admitted = surface_roles(context, &after.surface);
    let all = |roles: &Option<Vec<String>>| -> BTreeSet<String> {
        match roles {
            Some(roles) => roles.iter().cloned().collect(),
            None => admitted.iter().flatten().cloned().collect(),
        }
    };
    let (old_set, new_set) = (all(&from), all(&to));
    let change = |roles: BTreeSet<String>| AudienceChange {
        page: id.to_owned(),
        surface: after.surface.clone(),
        roles: roles.into_iter().collect(),
        before: from.clone(),
        after: to.clone(),
        surface_roles: admitted.clone(),
        within_surface: within(to.as_ref(), admitted.as_ref()),
    };
    let widened: BTreeSet<String> = new_set.difference(&old_set).cloned().collect();
    let narrowed: BTreeSet<String> = old_set.difference(&new_set).cloned().collect();
    // Removing an audience widens the page to its surface, adding one narrows it, even when the
    // catalog declares no surface roles to name.
    if !widened.is_empty() || (from.is_some() && to.is_none()) {
        out.push(Fact::AudienceWidened(change(widened)));
    }
    if !narrowed.is_empty() || (from.is_none() && to.is_some()) {
        out.push(Fact::AudienceNarrowed(change(narrowed)));
    }
}

/// Classifies what changed in an existing page's tree. Reads and action uses the change newly
/// requires, operations whose grant changed and fields whose schema changed are reported by
/// those facts (which name the page); a read or action use the feature already had elsewhere is
/// a reuse; any other read, action or transition change is unclassified. A page with none of
/// these changed only in presentation.
fn tree(
    id: &str,
    old: &PageView,
    page: &PageView,
    installed: &Side,
    changes: &Changes<'_>,
    out: &mut Vec<Fact>,
) {
    if old.tree == page.tree {
        return;
    }
    let (before, after) = (&old.signature, &page.signature);
    let reuse = |actions: bool, value: &String| {
        installed.pages.values().any(|other| {
            let map = if actions {
                &other.signature.actions
            } else {
                &other.signature.reads
            };
            map.values().any(|uses| uses.contains(value))
        })
    };
    let mut attributed = false;
    for actions in [false, true] {
        let (old_map, new_map, new_names, removed_names, reason, removed_reason) = if actions {
            (
                &before.actions,
                &after.actions,
                &changes.requires.new_actions,
                &changes.requires.removed_actions,
                "page.action",
                "action.removed",
            )
        } else {
            (
                &before.reads,
                &after.reads,
                &changes.requires.new_resources,
                &changes.requires.removed_resources,
                "page.read",
                "resource.removed",
            )
        };
        let names: BTreeSet<&String> = old_map.keys().chain(new_map.keys()).collect();
        for name in names {
            let empty = BTreeSet::new();
            let was = old_map.get(name).unwrap_or(&empty);
            let is = new_map.get(name).unwrap_or(&empty);
            for value in is.difference(was) {
                if new_names.contains(name) {
                    attributed = true;
                } else if !reuse(actions, value) {
                    out.push(unclassified(reason, name.clone(), Some(id)));
                    attributed = true;
                }
            }
            if was.difference(is).next().is_some() && removed_names.contains(name) {
                out.push(unclassified(removed_reason, name.clone(), Some(id)));
                attributed = true;
            }
        }
    }
    let collections: BTreeSet<&String> = before
        .transitions
        .keys()
        .chain(after.transitions.keys())
        .collect();
    for collection in collections {
        if before.transitions.get(collection) != after.transitions.get(collection) {
            if !changes.operations.contains(collection) {
                out.push(unclassified(
                    "page.transition",
                    collection.clone(),
                    Some(id),
                ));
            }
            attributed = true;
        }
    }
    if super::boards::new_moves(id, Some(old), page, installed, out) {
        attributed = true;
    }
    let collections: BTreeSet<&String> = before
        .operations
        .keys()
        .chain(after.operations.keys())
        .collect();
    if collections.into_iter().any(|c| {
        before.operations.get(c) != after.operations.get(c) && changes.operations.contains(c)
    }) {
        attributed = true;
    }
    if before
        .fields
        .symmetric_difference(&after.fields)
        .any(|(collection, field)| changes.schema.touches(collection, field))
    {
        attributed = true;
    }
    if !attributed {
        out.push(Fact::Presentation {
            change: PresentationChange::PageContent,
            page: Some(id.to_owned()),
            before: json!(labels(&old.tree["root"])),
            after: json!(labels(&page.tree["root"])),
        });
    }
}

/// A page that newly reads or writes a collection the candidate does not declare with a page
/// access class: the runtime would ignore it, and no fact explains it.
fn undeclared(
    id: &str,
    old: Option<&PageView>,
    page: &PageView,
    candidate: &Side,
    out: &mut Vec<Fact>,
) {
    let used = |page: &PageView| -> BTreeSet<String> {
        page.signature
            .operations
            .keys()
            .chain(
                page.signature
                    .fields
                    .iter()
                    .map(|(collection, _)| collection),
            )
            .cloned()
            .collect()
    };
    let before = old.map(used).unwrap_or_default();
    for collection in used(page) {
        let declared = candidate
            .storage
            .collections
            .get(&collection)
            .is_some_and(|definition| definition.access.is_some());
        if !declared && !before.contains(&collection) {
            out.push(unclassified("page.records", collection, Some(id)));
        }
    }
}
