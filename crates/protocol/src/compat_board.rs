//! A board's field against its collection (ADR-0037), part of [`crate::check_tree_storage`].
//! Mirrors `packages/protocol/src/compat-board.ts`.

use crate::compat::{Issue, IssueCode};
use crate::types::{FeatureStorage, FieldSchema, UiTree};

/// Every board, in document order, at `board.<id>`: its field is a declared property
/// (`unknown_field`) of type `string` (`field_type_mismatch`), not the anchor (`anchor_field`),
/// whose `enum`/`const` allow every column value (`option_not_allowed`). A board whose source is
/// not a declared query is reported by the data checks.
pub(crate) fn check_boards(tree: &UiTree, storage: &FeatureStorage, issues: &mut Vec<Issue>) {
    for board in tree.boards() {
        let Some(query) = tree.queries.get(board.source) else {
            continue;
        };
        let Some(collection) = storage.collections.get(&query.collection) else {
            continue;
        };
        let at = format!("board.{}", board.id);
        let anchor = collection
            .access
            .as_ref()
            .map(|access| access.anchor.as_str());
        match collection.record.properties.get(board.field) {
            None => issues.push(Issue::new(IssueCode::UnknownField, at)),
            Some(FieldSchema::String {
                allowed, constant, ..
            }) => {
                if Some(board.field) == anchor {
                    issues.push(Issue::new(IssueCode::AnchorField, at));
                } else if !board.columns.iter().all(|column| {
                    allowed
                        .as_ref()
                        .is_none_or(|values| values.contains(&column.value))
                        && constant
                            .as_ref()
                            .is_none_or(|constant| *constant == column.value)
                }) {
                    issues.push(Issue::new(IssueCode::OptionNotAllowed, at));
                }
            }
            Some(_) => issues.push(Issue::new(IssueCode::FieldTypeMismatch, at)),
        }
    }
}
