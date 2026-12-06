//! A page's place among its feature's pages (ADR-0039): the pages above it, for breadcrumbs, and
//! the parent of every page of the feature on its surface, so the host can build any of their
//! paths. The protocol's manifest checks already hold: parents are pages of the feature on the
//! same surface, without cycles, at most three pages deep.

use std::collections::BTreeMap;

use eachform_protocol::{FeaturePage, PageTrailItem};

/// `trail` and `parents` of a resolved page: each `None` when empty.
pub type PagePlace = (Option<Vec<PageTrailItem>>, Option<BTreeMap<String, String>>);

/// The place of page `id` among `pages` (a manifest's pages).
#[must_use]
pub fn page_place(pages: &BTreeMap<String, FeaturePage>, id: &str) -> PagePlace {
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
        trail.push(PageTrailItem {
            slug: above.slug.clone(),
            title: above.title.clone(),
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

    #[test]
    fn a_top_page_has_no_trail_and_lists_every_parent() {
        let (trail, parents) = page_place(&pages(), "board");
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
    fn a_page_two_deep_has_its_trail_top_first() {
        let (trail, _) = page_place(&pages(), "return");
        let trail = trail.unwrap();
        let slugs: Vec<&str> = trail.iter().map(|item| item.slug.as_str()).collect();
        assert_eq!(slugs, ["equipment", "equipment-checkout"]);
        assert_eq!(trail[1].title, "Check out equipment");
    }

    #[test]
    fn pages_without_parents_have_no_place() {
        let mut pages = pages();
        for page in pages.values_mut() {
            page.parent = None;
        }
        assert_eq!(page_place(&pages, "return"), (None, None));
    }
}
