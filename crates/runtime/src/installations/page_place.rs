//! A page's place among its feature's pages (ADR-0039): the pages above it, for breadcrumbs, and
//! the parent of every page of the feature on its surface, so the host can build any of their
//! paths. The protocol's manifest checks already hold: parents are pages of the feature on the
//! same surface, without cycles, at most three pages deep.

use std::collections::{BTreeMap, BTreeSet};

use eachform_protocol::{FeaturePage, PageTrailItem};
use serde_json::Value;

/// `trail` and `parents` of a resolved page: each `None` when empty.
pub type PagePlace = (Option<Vec<PageTrailItem>>, Option<BTreeMap<String, String>>);

/// The place of page `id` among `pages` (a manifest's pages). `trees` gives a page's UI tree by
/// page id, for the route-context fields a breadcrumb link to it carries.
#[must_use]
pub fn page_place(
    pages: &BTreeMap<String, FeaturePage>,
    id: &str,
    trees: impl Fn(&str) -> Option<Value>,
) -> PagePlace {
    let Some(page) = pages.get(id) else {
        return (None, None);
    };
    let mut trail = Vec::new();
    let mut up = page.parent.as_deref();
    // The manifest checks bound the chain; the limit keeps a bad manifest from looping.
    while let Some(parent) = up.filter(|_| trail.len() < pages.len()) {
        let Some(above) = pages.get(parent) else {
            break;
        };
        let reads = trees(parent)
            .map(|tree| context_reads(&tree))
            .unwrap_or_default();
        trail.push(PageTrailItem {
            slug: above.slug.clone(),
            title: above.title.clone(),
            context: (!reads.is_empty()).then(|| reads.into_iter().take(8).collect()),
        });
        up = above.parent.as_deref();
    }
    trail.reverse();
    let parents: BTreeMap<String, String> = pages
        .values()
        .filter(|other| other.surface == page.surface)
        .filter_map(|other| {
            let parent = pages.get(other.parent.as_deref()?)?;
            Some((other.slug.clone(), parent.slug.clone()))
        })
        .collect();
    (
        (!trail.is_empty()).then_some(trail),
        (!parents.is_empty()).then_some(parents),
    )
}

/// The route-context fields a tree reads: the first segment after `slot.` of every binding.
fn context_reads(tree: &Value) -> BTreeSet<String> {
    fn walk(value: &Value, out: &mut BTreeSet<String>) {
        match value {
            Value::Object(members) => {
                if let Some(Value::String(path)) = members.get("bind")
                    && let Some(rest) = path.strip_prefix("slot.")
                {
                    let key = rest.split('.').next().unwrap_or_default();
                    if !key.is_empty() {
                        out.insert(key.to_owned());
                    }
                }
                members.values().for_each(|child| walk(child, out));
            }
            Value::Array(items) => items.iter().for_each(|child| walk(child, out)),
            _ => {}
        }
    }
    let mut out = BTreeSet::new();
    walk(tree, &mut out);
    out
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;
    use serde_json::json;

    fn pages() -> BTreeMap<String, FeaturePage> {
        let page = |slug: &str, title: &str, parent: Option<&str>| {
            let mut page = json!({
                "surface": "custom.page", "slug": slug, "title": title,
                "ui": { "path": format!("pages/{slug}.json"), "digest": format!("sha256:{}", "a".repeat(64)) }
            });
            if let Some(parent) = parent {
                page["parent"] = json!(parent);
            }
            serde_json::from_value::<FeaturePage>(page).unwrap()
        };
        BTreeMap::from([
            ("board".to_owned(), page("equipment", "Equipment", None)),
            (
                "out".to_owned(),
                page("equipment-checkout", "Check out equipment", Some("board")),
            ),
            (
                "return".to_owned(),
                page("checkout-return", "Return equipment", Some("out")),
            ),
        ])
    }

    /// `out` reads the route's `jobId`; `board` reads nothing from the route.
    fn trees(id: &str) -> Option<Value> {
        (id == "out").then(|| {
            json!({ "data": { "job": { "resource": "jobs.get", "input": { "jobId": { "bind": "slot.jobId" } } } } })
        })
    }

    #[test]
    fn a_top_page_has_no_trail_and_lists_every_parent() {
        let (trail, parents) = page_place(&pages(), "board", trees);
        assert!(trail.is_none());
        assert_eq!(
            parents.unwrap(),
            BTreeMap::from([
                (
                    "checkout-return".to_owned(),
                    "equipment-checkout".to_owned()
                ),
                ("equipment-checkout".to_owned(), "equipment".to_owned()),
            ])
        );
    }

    #[test]
    fn a_page_two_deep_has_its_trail_top_first_with_what_each_reads() {
        let (trail, _) = page_place(&pages(), "return", trees);
        let trail = trail.unwrap();
        let slugs: Vec<&str> = trail.iter().map(|item| item.slug.as_str()).collect();
        assert_eq!(slugs, ["equipment", "equipment-checkout"]);
        assert_eq!(trail[1].title, "Check out equipment");
        assert_eq!(trail[0].context, None);
        assert_eq!(trail[1].context, Some(vec!["jobId".to_owned()]));
    }

    #[test]
    fn pages_without_parents_have_no_place() {
        let mut pages = pages();
        for page in pages.values_mut() {
            page.parent = None;
        }
        assert_eq!(page_place(&pages, "return", trees), (None, None));
    }
}
