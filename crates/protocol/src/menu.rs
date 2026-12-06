//! Host menus (ADR-0041): the checks of a menu profile against the contract, shared by the
//! runtime (and so the build worker) and the change facts. Mirrored in
//! `packages/protocol/src/menu-tree.ts`.
//!
//! A menu is a slot the contract marks `menu`. Whatever one feature installs into it is that
//! tenant's profile of the menu: a UI tree whose root (and only node) is a `menu` node (the
//! protocol's semantic stage checks that shape). Against the contract:
//!
//! - a menu tree only in a menu slot, and a menu slot takes nothing but a menu tree;
//! - every entry the profile names is one the menu declares and does not reserve (a reserved
//!   entry keeps its place, label and visibility);
//! - pages only when the menu lists a page surface.
//!
//! The profile never grants anything: the host shows each link only to people it would show it
//! to, whatever the profile says.

use crate::types::{ContractBundle, MenuDefinition, MenuItem, MenuLink, MenuRef, UiNode, UiTree};

/// Whether `tree` is a menu profile (its root is a `menu` node).
#[must_use]
pub fn is_menu_tree(tree: &UiTree) -> bool {
    matches!(tree.root, UiNode::Menu { .. })
}

/// The links and hidden references of a menu tree's profile, if it is one.
#[must_use]
pub fn menu_names(tree: &UiTree) -> Vec<MenuRef> {
    let UiNode::Menu { items, hidden } = &tree.root else {
        return Vec::new();
    };
    let links = items.iter().flat_map(|item| match item {
        MenuItem::Link(link) => vec![link.reference()],
        MenuItem::Group { items, .. } => items.iter().map(MenuLink::reference).collect(),
    });
    links.chain(hidden.iter().flatten().cloned()).collect()
}

fn check_names(menu: &MenuDefinition, slot: &str, tree: &UiTree) -> Result<(), String> {
    for name in menu_names(tree) {
        match name {
            MenuRef::Entry { entry } => match menu.entry(&entry) {
                None => {
                    return Err(format!("menu `{slot}` has no entry `{entry}`"));
                }
                Some(definition) if definition.reserved => {
                    return Err(format!(
                        "entry `{entry}` of menu `{slot}` is reserved: a profile cannot move, rename or hide it"
                    ));
                }
                Some(_) => {}
            },
            MenuRef::Page { page } => {
                if menu.pages.is_none() {
                    return Err(format!(
                        "menu `{slot}` lists no feature pages, so page `{page}` cannot be placed"
                    ));
                }
            }
        }
    }
    Ok(())
}

/// Checks the UI tree a feature installs into `slot` against the contract's menu rules (see the
/// module). An ordinary slot's tree passes unless it is a menu tree.
///
/// # Errors
///
/// What is wrong, naming the entry or construct.
pub fn check_menu_tree(contract: &ContractBundle, slot: &str, tree: &UiTree) -> Result<(), String> {
    let menu = contract
        .slots
        .get(slot)
        .and_then(|definition| definition.menu.as_ref());
    match menu {
        None if is_menu_tree(tree) => Err(format!(
            "`{slot}` is not a menu; only a menu takes a menu profile"
        )),
        None => Ok(()),
        Some(_) if !is_menu_tree(tree) => Err(format!(
            "menu `{slot}` takes only a menu profile (a tree whose root is a menu node)"
        )),
        Some(menu) => check_names(menu, slot, tree),
    }
}

/// Checks that a page's tree is not a menu profile.
///
/// # Errors
///
/// When it is.
pub fn check_page_not_menu(tree: &UiTree) -> Result<(), String> {
    if is_menu_tree(tree) {
        Err("a page cannot be a menu profile (menu slots only)".to_owned())
    } else {
        Ok(())
    }
}
