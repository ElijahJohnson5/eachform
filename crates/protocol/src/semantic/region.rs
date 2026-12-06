//! Region layouts (ADR-0031): the context-free shape of a UI tree with `hostBlock` or `columns`
//! nodes. Mirrored in `packages/protocol/src/semantic-region.ts`. What needs the contract (the
//! region's blocks, `requires.components`, no forms) is [`crate::check_region_tree`].

use std::collections::BTreeSet;

use serde_json::Value;

use super::{array, str_of};

/// Where a node sits, for the placement rules.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Parent {
    Root,
    RootStack,
    Columns,
    Other,
}

/// The child nodes of `node`, in document order.
fn child_nodes(node: &Value) -> impl Iterator<Item = &Value> {
    array(node.get("children")).iter().chain(
        ["then", "else", "item"]
            .into_iter()
            .filter_map(|key| node.get(key))
            .filter(|child| child.is_object()),
    )
}

/// Whether the tree rooted at `root` has a `hostBlock` or `columns` node (a region layout).
fn is_region_layout(root: &Value) -> bool {
    matches!(str_of(root, "type"), "hostBlock" | "columns")
        || child_nodes(root).any(is_region_layout)
}

/// The placement rules of a region layout: the root is a `stack`, a `columns` node is only a
/// child of the root stack, a `hostBlock` only a child of the root stack or of such a `columns`,
/// and no block is placed twice. A tree without region nodes passes.
pub(super) fn check_region_layout(root: &Value) -> Result<(), String> {
    fn visit<'a>(
        node: &'a Value,
        parent: Parent,
        blocks: &mut BTreeSet<&'a str>,
    ) -> Result<(), String> {
        let kind = str_of(node, "type");
        if kind == "columns" && parent != Parent::RootStack {
            return Err("a columns node is only a row of the root stack".to_owned());
        }
        if kind == "hostBlock" {
            if !matches!(parent, Parent::RootStack | Parent::Columns) {
                return Err(
                    "a host block is only a row of the root stack or a cell of a columns row"
                        .to_owned(),
                );
            }
            let block = str_of(node, "block");
            if !blocks.insert(block) {
                return Err(format!("host block `{block}` is placed twice"));
            }
        }
        let next = match (parent, kind) {
            (Parent::Root, _) => Parent::RootStack,
            (_, "columns") => Parent::Columns,
            _ => Parent::Other,
        };
        for child in child_nodes(node) {
            visit(child, next, blocks)?;
        }
        Ok(())
    }
    if !is_region_layout(root) {
        return Ok(());
    }
    if str_of(root, "type") != "stack" {
        return Err("the root of a region layout is a stack".to_owned());
    }
    visit(root, Parent::Root, &mut BTreeSet::new())
}
