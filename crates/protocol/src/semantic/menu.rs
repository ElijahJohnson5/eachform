//! Menu profiles (ADR-0041): the context-free shape of a UI tree with a `menu` node, and of a
//! contract's menu declarations. Mirrored in `packages/protocol/src/semantic-menu.ts`. What needs
//! the contract (the menu's entries, reserved ones, its page surface) is
//! [`crate::check_menu_tree`].

use std::collections::BTreeSet;

use serde_json::{Map, Value};

use super::{array, str_of};

/// Most groups in one menu profile.
pub const MAX_MENU_GROUPS: usize = 6;
/// Most entries and pages one menu profile names (items, group items and hidden together).
pub const MAX_MENU_NAMES: usize = 64;

/// The child nodes of `node` that are UI nodes, in document order.
fn child_nodes(node: &Value) -> impl Iterator<Item = &Value> {
    array(node.get("children")).iter().chain(
        ["then", "else", "item"]
            .into_iter()
            .filter_map(|key| node.get(key))
            .filter(|child| child.is_object()),
    )
}

/// Whether a `menu` node is anywhere under (or at) `node`.
fn has_menu(node: &Value) -> bool {
    str_of(node, "type") == "menu" || child_nodes(node).any(has_menu)
}

/// What a link or reference names, as a comparable key (`entry:<id>` or `page:<slug>`).
fn reference(value: &Value) -> String {
    match value.get("entry").and_then(Value::as_str) {
        Some(entry) => format!("entry:{entry}"),
        None => format!("page:{}", str_of(value, "page")),
    }
}

/// The rules of a profile (a `menu` node, or a plan's profile): every entry and page named at
/// most once across items, groups and `hidden`, unique group labels ignoring case, at most
/// [`MAX_MENU_GROUPS`] groups and [`MAX_MENU_NAMES`] names, and at least one name.
pub(crate) fn check_menu_profile(profile: &Value) -> Result<(), String> {
    let mut names = BTreeSet::new();
    let mut groups = BTreeSet::new();
    let mut count = 0usize;
    let mut name = |value: &Value| -> Result<(), String> {
        let key = reference(value);
        count += 1;
        if names.insert(key.clone()) {
            Ok(())
        } else {
            let (kind, id) = key.split_once(':').unwrap_or(("", ""));
            Err(format!("{kind} `{id}` is named twice in the menu"))
        }
    };
    for item in array(profile.get("items")) {
        if let Some(group) = item.get("group").and_then(Value::as_str) {
            if !groups.insert(group.to_lowercase()) {
                return Err(format!("group `{group}` is in the menu twice"));
            }
            for link in array(item.get("items")) {
                name(link)?;
            }
        } else {
            name(item)?;
        }
    }
    for hidden in array(profile.get("hidden")) {
        name(hidden)?;
    }
    if groups.len() > MAX_MENU_GROUPS {
        return Err(format!("more than {MAX_MENU_GROUPS} groups in the menu"));
    }
    if count > MAX_MENU_NAMES {
        return Err(format!("the menu names more than {MAX_MENU_NAMES} links"));
    }
    if count == 0 {
        return Err("the menu names no link".to_owned());
    }
    Ok(())
}

/// The shape of a menu tree: a `menu` node only as the root, with no `data`; then the profile
/// rules. A tree without a `menu` node passes.
pub(super) fn check_menu_tree_shape(tree: &Value) -> Result<(), String> {
    let root = tree.get("root").unwrap_or(&Value::Null);
    if str_of(root, "type") != "menu" {
        if has_menu(root) {
            return Err("a menu node is only the root of a menu tree".to_owned());
        }
        return Ok(());
    }
    if tree
        .get("data")
        .and_then(Value::as_object)
        .is_some_and(|data| !data.is_empty())
    {
        return Err("a menu tree reads no data".to_owned());
    }
    check_menu_profile(root)
}

/// A contract's menu declarations: unique entry ids, reserved entries only before or after every
/// customizable one, `pages` a declared page surface, and never a region too.
pub(super) fn check_contract_menus(
    slots: &Map<String, Value>,
    page_surfaces: &Map<String, Value>,
) -> Result<(), String> {
    for (name, slot) in slots {
        let Some(menu) = slot.get("menu") else {
            continue;
        };
        if slot.get("region").is_some() {
            return Err(format!("slots.{name} is both a region and a menu"));
        }
        let mut ids = BTreeSet::new();
        // 0: leading reserved entries, 1: customizable ones, 2: trailing reserved entries.
        let mut phase = 0u8;
        for entry in array(menu.get("entries")) {
            let id = str_of(entry, "id");
            if !ids.insert(id) {
                return Err(format!("slots.{name}.menu declares entry `{id}` twice"));
            }
            let reserved = entry.get("reserved").and_then(Value::as_bool) == Some(true);
            phase = match (phase, reserved) {
                (0, true) => 0,
                (0 | 1, false) => 1,
                (1 | 2, true) => 2,
                _ => {
                    return Err(format!(
                        "slots.{name}.menu: entry `{id}` sits between reserved entries; reserved entries only lead or trail the menu"
                    ));
                }
            };
        }
        if let Some(pages) = menu.get("pages").and_then(Value::as_str)
            && !page_surfaces.contains_key(pages)
        {
            return Err(format!(
                "slots.{name}.menu.pages names `{pages}`, which is not a page surface"
            ));
        }
    }
    Ok(())
}
