//! `board` nodes (ADR-0037): the list query a board shows, its columns and the moves a card may
//! make, and the `boards` member of a served panel. Mirrored in
//! `packages/protocol/src/semantic-board.ts`.

use std::collections::BTreeSet;

use serde_json::{Map, Value};

use super::{array, str_of};

/// Most boards in one UI tree.
pub const MAX_BOARDS: usize = 2;
/// Cards a board shows per column before folding the rest, when its tree sets no `columnLimit`.
pub const DEFAULT_COLUMN_LIMIT: u32 = 6;

/// One `board` node: its source is a list query (not an aggregate) of the tree; column values are
/// unique; each move goes to a column from other columns, and no two moves go to the same column.
pub(super) fn check_board_node(data: &Map<String, Value>, node: &Value) -> Result<(), String> {
    let id = str_of(node, "id");
    let source = str_of(node, "source");
    let query = data.get(source).and_then(|source| source.get("query"));
    if query.is_none_or(|query| query.get("aggregate").is_some()) {
        return Err(format!(
            "board `{id}`: source `{source}` is not a list query of the tree"
        ));
    }
    let mut columns = BTreeSet::new();
    for column in array(node.get("columns")) {
        let value = str_of(column, "value");
        if !columns.insert(value) {
            return Err(format!("board `{id}`: column `{value}` is listed twice"));
        }
    }
    let mut targets = BTreeSet::new();
    for step in array(node.get("moves")) {
        let to = str_of(step, "to");
        if !columns.contains(to) {
            return Err(format!(
                "board `{id}`: a move goes to unknown column `{to}`"
            ));
        }
        if !targets.insert(to) {
            return Err(format!("board `{id}`: two moves go to column `{to}`"));
        }
        for from in array(step.get("from")) {
            let value = from.as_str().unwrap_or_default();
            if !columns.contains(value) {
                return Err(format!(
                    "board `{id}`: a move comes from unknown column `{value}`"
                ));
            }
            if value == to {
                return Err(format!("board `{id}`: a move to `{to}` also comes from it"));
            }
        }
    }
    Ok(())
}

/// The ids of a tree's boards that declare moves.
fn movable_boards<'a>(node: &'a Value, out: &mut BTreeSet<&'a str>) {
    if str_of(node, "type") == "board" && node.get("moves").is_some_and(Value::is_array) {
        out.insert(str_of(node, "id"));
    }
    for child in array(node.get("children")) {
        movable_boards(child, out);
    }
    for key in ["then", "else", "item"] {
        if let Some(child) = node.get(key) {
            movable_boards(child, out);
        }
    }
}

/// A served panel's `boards` names only boards of its tree that declare moves.
pub(super) fn check_panel_boards(panel: &Value, tree: &Value) -> Result<(), String> {
    let Some(boards) = panel.get("boards").and_then(Value::as_object) else {
        return Ok(());
    };
    let mut movable = BTreeSet::new();
    movable_boards(tree.get("root").unwrap_or(&Value::Null), &mut movable);
    for id in boards.keys() {
        if !movable.contains(id.as_str()) {
            return Err(format!(
                "boards names `{id}`, which is not a board of the tree with moves"
            ));
        }
    }
    Ok(())
}
