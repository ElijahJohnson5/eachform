//! `region.replace` facts (ADR-0031): a candidate that adds, changes or removes its layout of a
//! replaceable region says so in plain terms: which blocks in which rows, the feature's own
//! content by title, and which of the region's blocks the layout leaves out. Hiding is
//! presentation only (the host still decides what each block shows), but rearranging what
//! people see of a host screen is reviewed in every preset (the policy floor).

use std::collections::BTreeSet;

use serde_json::Value;

use super::types::{BlockLabel, RegionCell, RegionChange, RegionContent, RegionReplace};
use super::{Context, Fact, Side};

/// The region slots `side` has a tree in.
fn region_slots<'a>(side: &'a Side, context: &Context) -> impl Iterator<Item = &'a String> {
    side.manifest.ui.keys().filter(|slot| {
        context
            .contract
            .slots
            .get(slot.as_str())
            .is_some_and(|definition| definition.region.is_some())
    })
}

/// The region slots whose layout differs between the two sides; `manifest.rs` leaves them out of
/// its `manifest.ui` facts.
pub(super) fn changed_regions(before: &Side, after: &Side, context: &Context) -> BTreeSet<String> {
    region_slots(before, context)
        .chain(region_slots(after, context))
        .filter(|slot| {
            before.manifest.ui.get(*slot).map(|file| &file.digest)
                != after.manifest.ui.get(*slot).map(|file| &file.digest)
        })
        .cloned()
        .collect()
}

/// The host blocks the `regions` offer (their requirements are explained by the region facts).
pub(super) fn blocks_of(regions: &BTreeSet<String>, context: &Context) -> BTreeSet<String> {
    regions
        .iter()
        .filter_map(|region| context.contract.slots.get(region))
        .filter_map(|definition| definition.region.as_ref())
        .flat_map(|definition| definition.blocks.iter().cloned())
        .collect()
}

/// One fact per changed region.
pub(super) fn facts(before: &Side, after: &Side, context: &Context, out: &mut Vec<Fact>) {
    for region in changed_regions(before, after, context) {
        let change = match (
            before.manifest.ui.contains_key(&region),
            after.manifest.ui.contains_key(&region),
        ) {
            (false, _) => RegionChange::Added,
            (true, true) => RegionChange::Changed,
            (true, false) => RegionChange::Removed,
        };
        let blocks = context
            .contract
            .slots
            .get(&region)
            .and_then(|definition| definition.region.as_ref())
            .map(|definition| definition.blocks.clone())
            .unwrap_or_default();
        let rows = match (change, after.ui.get(&region)) {
            (RegionChange::Removed, _) | (_, None) => Vec::new(),
            (_, Some(tree)) => rows(&tree["root"], context),
        };
        let placed: BTreeSet<&str> = rows
            .iter()
            .flatten()
            .filter_map(|cell| match cell {
                RegionCell::Block(block) => Some(block.block.as_str()),
                RegionCell::Content(_) => None,
            })
            .collect();
        let hidden = if change == RegionChange::Removed {
            Vec::new()
        } else {
            blocks
                .iter()
                .filter(|block| !placed.contains(block.as_str()))
                .map(|block| block_label(block, context))
                .collect()
        };
        out.push(Fact::RegionReplace(RegionReplace {
            label: region_label(&region, context),
            region,
            change,
            rows,
            hidden,
        }));
    }
}

/// How people know the region: the catalog's label, else the contract's description.
fn region_label(region: &str, context: &Context) -> String {
    let capability = context.catalog.capabilities.get(&format!("slot:{region}"));
    capability
        .and_then(|capability| capability.label.clone())
        .or_else(|| capability.map(|capability| capability.description.clone()))
        .or_else(|| {
            context
                .contract
                .slots
                .get(region)
                .map(|definition| definition.description.clone())
        })
        .unwrap_or_else(|| region.to_owned())
}

fn block_label(block: &str, context: &Context) -> BlockLabel {
    let label = context
        .catalog
        .capabilities
        .get(&format!("component:{block}"))
        .and_then(|capability| capability.label.clone())
        .unwrap_or_else(|| block.to_owned());
    BlockLabel {
        block: block.to_owned(),
        label,
    }
}

/// The rows of a layout's root stack: a `columns` row's cells, or the row itself as one cell.
fn rows(root: &Value, context: &Context) -> Vec<Vec<RegionCell>> {
    root["children"]
        .as_array()
        .map_or(&[][..], Vec::as_slice)
        .iter()
        .map(|row| {
            if row["type"] == "columns" {
                row["children"]
                    .as_array()
                    .map_or(&[][..], Vec::as_slice)
                    .iter()
                    .map(|cell| cell_of(cell, context))
                    .collect()
            } else {
                vec![cell_of(row, context)]
            }
        })
        .collect()
}

fn cell_of(node: &Value, context: &Context) -> RegionCell {
    match (node["type"].as_str(), node["block"].as_str()) {
        (Some("hostBlock"), Some(block)) => RegionCell::Block(block_label(block, context)),
        _ => RegionCell::Content(RegionContent {
            content: title_of(node).unwrap_or_default(),
        }),
    }
}

/// The first literal text a cell shows (its heading, by convention), depth first.
fn title_of(node: &Value) -> Option<String> {
    let literal = |value: &Value| value.as_str().map(str::to_owned);
    match node["type"].as_str() {
        Some("text") => literal(&node["value"]),
        Some("list" | "board" | "summary" | "keyValue") if node["title"].is_string() => {
            literal(&node["title"])
        }
        _ => node["children"]
            .as_array()
            .into_iter()
            .flatten()
            .chain(
                ["then", "else", "item"]
                    .iter()
                    .filter_map(|key| node.get(*key)),
            )
            .find_map(title_of),
    }
}
