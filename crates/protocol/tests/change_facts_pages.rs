//! ADR-0039: a page's parent (its path and breadcrumbs) and where its forms go after a save are
//! presentation, reported as `page.parent` and `page.done` with their before and after, and the
//! Recommended preset publishes them without review. A save destination's message is one of the
//! labels a page shows. A tree that changes beside its `done` still gets `page.content`.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::collections::BTreeMap;
use std::path::PathBuf;

use eachform_protocol::{
    Authority, ChangeFacts, Document, Outcome, PolicyInputs, Revision, derive_change_facts,
    digest_json, evaluate_policy, recommended_policy, validate_value,
};
use serde_json::{Value, json};

fn read(path: &str) -> Value {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../protocol/fixtures")
        .join(path);
    serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap()
}

/// The reference `base` revision (`protocol/fixtures/change-facts/revisions/base`).
struct Built {
    manifest: Value,
    pages: BTreeMap<String, Value>,
    ui: BTreeMap<String, Value>,
    storage: Option<Value>,
}

impl Built {
    fn base() -> Self {
        let root = "change-facts/revisions/base";
        let manifest = read(&format!("{root}/manifest.json"));
        let pages = manifest["pages"]
            .as_object()
            .unwrap()
            .iter()
            .map(|(id, page)| {
                let path = page["ui"]["path"].as_str().unwrap();
                (id.clone(), read(&format!("{root}/{path}")))
            })
            .collect();
        Self {
            manifest,
            pages,
            ui: BTreeMap::new(),
            storage: Some(read(&format!("{root}/storage.json"))),
        }
    }

    /// Edits one page tree and re-pins its digest in the manifest.
    fn page(mut self, id: &str, edit: impl Fn(&mut Value)) -> Self {
        let tree = self.pages.get_mut(id).unwrap();
        edit(tree);
        let digest = digest_json(&*tree).unwrap();
        self.manifest["pages"][id]["ui"]["digest"] = json!(digest.as_str());
        validate_value(Document::UiTree, tree).unwrap();
        self
    }

    fn parent(mut self, id: &str, parent: &str) -> Self {
        self.manifest["pages"][id]["parent"] = json!(parent);
        validate_value(Document::FeatureManifest, &self.manifest).unwrap();
        self
    }

    fn revision(&self) -> Revision<'_> {
        Revision {
            manifest: &self.manifest,
            pages: &self.pages,
            ui: &self.ui,
            storage: self.storage.as_ref(),
        }
    }
}

fn derive(installed: &Built, candidate: &Built) -> ChangeFacts {
    let (contract, catalog) = (
        read("change-facts/contract.json"),
        read("change-facts/catalog.json"),
    );
    let authority = Authority {
        contract: &contract,
        catalog: &catalog,
    };
    let facts =
        derive_change_facts(Some(installed.revision()), candidate.revision(), authority).unwrap();
    validate_value(
        Document::ChangeFacts,
        &serde_json::to_value(&facts).unwrap(),
    )
    .unwrap();
    facts
}

fn facts(facts: &ChangeFacts) -> Vec<Value> {
    serde_json::to_value(&facts.facts)
        .unwrap()
        .as_array()
        .unwrap()
        .iter()
        .filter(|fact| fact["fact"] != "limits")
        .cloned()
        .collect()
}

fn recommended(facts: &ChangeFacts) -> Outcome {
    let inputs = PolicyInputs {
        tenant: "tenant-a".to_owned(),
        other_pages: 0,
        other_collections: 0,
        auto_publishes_last_hour: 0,
        guarded: false,
        slots: BTreeMap::new(),
    };
    evaluate_policy(&recommended_policy(Vec::new()), facts, &inputs).outcome
}

/// The equipment edit form returns to the job's equipment, saying what it saved.
fn returns(message: Option<&'static str>) -> impl Fn(&mut Value) {
    move |tree| {
        let mut done = json!({
            "page": "job-equipment",
            "context": { "jobId": { "bind": "data.item.body.jobId" } }
        });
        if let Some(message) = message {
            done["message"] = json!(message);
        }
        tree["root"]["children"][0]["done"] = done;
    }
}

#[test]
fn a_page_parent_is_presentation_and_publishes_under_recommended() {
    let changed = Built::base().parent("equipment-edit", "job-equipment");
    let derived = derive(&Built::base(), &changed);
    assert_eq!(
        facts(&derived),
        vec![json!({
            "fact": "presentation", "change": "page.parent", "page": "equipment-edit",
            "before": null, "after": "job-equipment"
        })]
    );
    assert_eq!(recommended(&derived), Outcome::Permit);
    // And back: dropping the parent is the same kind of change.
    let back = derive(&changed, &Built::base());
    assert_eq!(facts(&back)[0]["after"], Value::Null);
    assert_eq!(recommended(&back), Outcome::Permit);
}

#[test]
fn where_a_form_goes_after_a_save_is_presentation() {
    let changed = Built::base().page("equipment-edit", returns(Some("Saved {name}")));
    let derived = derive(&Built::base(), &changed);
    assert_eq!(
        facts(&derived),
        vec![json!({
            "fact": "presentation", "change": "page.done", "page": "equipment-edit",
            "before": [],
            "after": [{ "form": "item", "page": "job-equipment", "message": "Saved {name}" }]
        })]
    );
    assert_eq!(recommended(&derived), Outcome::Permit);

    // A new message is the same kind of change; turning the return off is too.
    let reworded = Built::base().page("equipment-edit", returns(Some("Updated {name}")));
    let facts_reworded = facts(&derive(&changed, &reworded));
    assert_eq!(facts_reworded.len(), 1, "{facts_reworded:#?}");
    assert_eq!(facts_reworded[0]["change"], "page.done");
    let off = derive(&changed, &Built::base());
    assert_eq!(facts(&off)[0]["after"], json!([]));
    assert_eq!(recommended(&off), Outcome::Permit);
}

#[test]
fn a_tree_changed_beside_its_save_destination_also_reports_its_content() {
    let changed = Built::base().page("equipment-edit", |tree| {
        returns(None)(tree);
        tree["root"]["children"][0]["submitLabel"] = json!("Save changes");
    });
    let derived = facts(&derive(&Built::base(), &changed));
    let change = |name: &str| derived.iter().find(|fact| fact["change"] == name).unwrap();
    assert_eq!(derived.len(), 2, "{derived:#?}");
    assert_eq!(
        change("page.done")["after"],
        json!([{ "form": "item", "page": "job-equipment" }])
    );
    let labels = change("page.content")["after"].as_array().unwrap();
    assert!(labels.contains(&json!("Save changes")), "{labels:?}");
}

#[test]
fn an_unchanged_revision_has_no_page_facts() {
    let same = Built::base()
        .parent("equipment-edit", "job-equipment")
        .page("equipment-edit", returns(Some("Saved {name}")));
    let again = Built::base()
        .parent("equipment-edit", "job-equipment")
        .page("equipment-edit", returns(Some("Saved {name}")));
    assert!(facts(&derive(&same, &again)).is_empty());
}
