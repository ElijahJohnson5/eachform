//! Boards of a page panel (ADR-0038; the TS SDK's `panel-boards.ts`): the collections their
//! moves transition, and what a served panel tells the browser about each board with moves.

use eachform_protocol::{TreeBoard, UiTree};
use serde_json::{Map, Value, json};

use crate::panel_checks::{CheckedPanel, roles_allow};
use crate::panels::Scope;

/// The boards with moves whose source is a list query (not an aggregate), with its collection.
pub(crate) fn movable_boards(tree: &UiTree) -> Vec<(TreeBoard<'_>, &str)> {
    tree.boards()
        .into_iter()
        .filter(|board| !board.moves.is_empty())
        .filter_map(|board| {
            let query = tree.queries.get(board.source)?;
            if query.aggregate.is_some() {
                return None;
            }
            Some((board, query.collection.as_str()))
        })
        .collect()
}

/// The board with `id`.
pub(crate) fn find_board<'a>(tree: &'a UiTree, id: &str) -> Option<TreeBoard<'a>> {
    tree.boards().into_iter().find(|board| board.id == id)
}

/// `{ <board id>: { canMove } }` for each board with moves: whether the viewer's roles allow the
/// access class's `transition` (the host's per-record rule still decides each move). `None`
/// without such a board.
pub(crate) fn board_access<H>(
    scope: &Scope<'_, H>,
    tree: &UiTree,
    checked: &CheckedPanel<'_, H>,
) -> Option<Value> {
    let boards: Map<String, Value> = movable_boards(tree)
        .into_iter()
        .map(|(board, collection)| {
            let can_move = checked.access.get(collection).is_some_and(|access| {
                access.class.operations.iter().any(|op| op == "transition")
                    && roles_allow(scope, access.class, "transition")
            });
            (board.id.to_owned(), json!({ "canMove": can_move }))
        })
        .collect();
    (!boards.is_empty()).then_some(Value::Object(boards))
}
