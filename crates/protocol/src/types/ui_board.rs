//! The parts of a `board` node (ADR-0038), and the boards of a tree.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use super::ui_nodes::UiNode;
use super::ui_tree::{Expression, UiTree};

/// One column of a board: the cards whose field holds `value`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BoardColumn {
    /// The field value.
    pub value: String,
    /// Heading.
    pub label: String,
}

/// A transition a card may make: from a column in `from` to column `to`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BoardMove {
    /// Column values the card may come from.
    pub from: Vec<String>,
    /// The column it goes to.
    pub to: String,
}

/// A card's link to another page of the feature.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BoardLink {
    /// Label.
    pub label: String,
    /// Target page slug.
    pub page: String,
    /// Route context values (literals or bindings, `item.*` reads the card's record).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context: Option<BTreeMap<String, Expression>>,
}

/// A board of a tree, as [`UiTree::boards`] lists them.
#[derive(Debug, Clone, Copy)]
pub struct TreeBoard<'a> {
    /// Board id (unique among the tree's forms, buttons and boards).
    pub id: &'a str,
    /// Data key of the list query it shows.
    pub source: &'a str,
    /// The field its columns group by.
    pub field: &'a str,
    /// Its columns, in order.
    pub columns: &'a [BoardColumn],
    /// Its moves (empty: read only).
    pub moves: &'a [BoardMove],
    /// Its card links.
    pub links: &'a [BoardLink],
}

impl UiTree {
    /// The tree's boards, in document order.
    #[must_use]
    pub fn boards(&self) -> Vec<TreeBoard<'_>> {
        fn walk<'a>(node: &'a UiNode, out: &mut Vec<TreeBoard<'a>>) {
            match node {
                UiNode::Board {
                    id,
                    source,
                    field,
                    columns,
                    moves,
                    links,
                    ..
                } => out.push(TreeBoard {
                    id,
                    source,
                    field,
                    columns,
                    moves: moves.as_deref().unwrap_or_default(),
                    links: links.as_deref().unwrap_or_default(),
                }),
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
        walk(&self.root, &mut out);
        out
    }

    /// The collections whose records a board of the tree moves (the `transition` operation):
    /// the collection of each board with moves whose source is a query of the tree.
    #[must_use]
    pub fn board_transitions(&self) -> Vec<&str> {
        self.boards()
            .into_iter()
            .filter(|board| !board.moves.is_empty())
            .filter_map(|board| self.queries.get(board.source))
            .map(|query| query.collection.as_str())
            .collect()
    }
}
