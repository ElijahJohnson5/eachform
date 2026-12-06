//! Replaceable regions (ADR-0031): the checks of a region layout against the contract and the
//! feature's manifest, shared by the runtime (and so the build worker) and the change facts.
//! Mirrored in `packages/protocol/src/region-tree.ts`.
//!
//! A region is a slot the contract marks `region`. Whatever one feature installs into it is that
//! tenant's replacement: its UI tree is the layout (a root `stack` of rows, a row of several
//! cells a `columns` node, a host block a `hostBlock` node; the protocol's semantic stage checks
//! that shape). Against the contract:
//!
//! - a layout (a tree with `hostBlock` or `columns` nodes) only in a region, never in an ordinary
//!   slot or on a page;
//! - every placed block among the region's `blocks` and in the manifest's `requires.components`
//!   (so the runtime has checked its version);
//! - a region tree shows and never writes in v1: no forms, buttons or links, and no board moves.
//!   Feature records are read through the region's access classes, like a page's.

use crate::types::{ContractBundle, FeatureManifest, UiNode, UiTree};

/// Every node of `root`, depth first in document order.
fn nodes(root: &UiNode) -> Vec<&UiNode> {
    fn walk<'a>(node: &'a UiNode, out: &mut Vec<&'a UiNode>) {
        out.push(node);
        match node {
            UiNode::Stack { children, .. }
            | UiNode::Columns { children }
            | UiNode::Form { children, .. } => children.iter().for_each(|child| walk(child, out)),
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

/// Whether `tree` is a region layout: it has a `hostBlock` or `columns` node.
#[must_use]
pub fn is_region_layout(tree: &UiTree) -> bool {
    nodes(&tree.root)
        .iter()
        .any(|node| matches!(node, UiNode::HostBlock { .. } | UiNode::Columns { .. }))
}

/// The host blocks `tree` places, in document order.
#[must_use]
pub fn placed_blocks(tree: &UiTree) -> Vec<&str> {
    nodes(&tree.root)
        .into_iter()
        .filter_map(|node| match node {
            UiNode::HostBlock { block } => Some(block.as_str()),
            _ => None,
        })
        .collect()
}

/// Checks the UI tree a feature installs into `slot` against the contract's region rules (see
/// the module). An ordinary slot's tree passes unless it is a region layout.
///
/// # Errors
///
/// What is wrong, naming the block or construct.
pub fn check_region_tree(
    contract: &ContractBundle,
    manifest: &FeatureManifest,
    slot: &str,
    tree: &UiTree,
) -> Result<(), String> {
    let Some(region) = contract
        .slots
        .get(slot)
        .and_then(|definition| definition.region.as_ref())
    else {
        if is_region_layout(tree) {
            return Err(format!(
                "`{slot}` is not a replaceable region; only a region takes a layout of host blocks"
            ));
        }
        return Ok(());
    };
    for block in placed_blocks(tree) {
        if !region.blocks.iter().any(|known| known == block) {
            return Err(format!(
                "host block `{block}` is not one of the blocks region `{slot}` offers"
            ));
        }
        if !manifest.requires.components.contains_key(block) {
            return Err(format!(
                "host block `{block}` is not in requires.components"
            ));
        }
    }
    for node in nodes(&tree.root) {
        match node {
            UiNode::Form { id, .. } => {
                return Err(format!(
                    "form `{id}`: a region layout shows and never writes (no forms)"
                ));
            }
            UiNode::Button { id, .. } => {
                return Err(format!("button `{id}`: a region layout has no buttons"));
            }
            UiNode::Link { .. } => return Err("a region layout has no links".to_owned()),
            UiNode::Board { id, moves, .. } if moves.is_some() => {
                return Err(format!(
                    "board `{id}`: a region layout's boards are read only"
                ));
            }
            _ => {}
        }
    }
    Ok(())
}

/// Checks that a page's tree is not a region layout (pages never place host blocks).
///
/// # Errors
///
/// When it is.
pub fn check_page_not_region(tree: &UiTree) -> Result<(), String> {
    if is_region_layout(tree) {
        Err("a page cannot place host blocks or columns (region layouts only)".to_owned())
    } else {
        Ok(())
    }
}
