//! Board moves (ADR-0037). A board makes every card it shows one gesture away from a write, so a
//! move the installed feature does not already allow (through a transition step or another
//! board, on the same collection and field, from the same value to the same value) is reported
//! as `unclassified` (`page.transition`), which every policy reviews, whether or not the
//! collection's `records.operations` change too. A board whose moves the feature already allows,
//! over a collection it already lists, changes nothing but presentation.

use std::collections::BTreeSet;

use super::manifest::unclassified;
use super::{Fact, PageView, Side};

/// Reports the board moves page `id` newly allows (on top of `old`, the installed page, if any)
/// that no installed page allows. Returns whether it reported any.
pub(super) fn new_moves(
    id: &str,
    old: Option<&PageView>,
    page: &PageView,
    installed: &Side,
    out: &mut Vec<Fact>,
) -> bool {
    let mut reported = false;
    for (collection, edges) in &page.signature.board_edges {
        let before = old.and_then(|old| old.signature.board_edges.get(collection));
        let granted = |edge: &String| {
            installed.pages.values().any(|other| {
                other
                    .signature
                    .edges
                    .get(collection)
                    .is_some_and(|known| known.contains(edge))
            })
        };
        let fresh: BTreeSet<&String> = edges
            .iter()
            .filter(|edge| before.is_none_or(|before| !before.contains(*edge)))
            .filter(|edge| !granted(edge))
            .collect();
        if !fresh.is_empty() {
            out.push(unclassified(
                "page.transition",
                collection.clone(),
                Some(id),
            ));
            reported = true;
        }
    }
    reported
}
