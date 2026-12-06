//! ADR-0037: conditions and computed values over a feature's own fields change what a page
//! shows, not what it reads, writes or triggers, so change facts report them as `presentation`
//! (`page.content`) and the Recommended preset publishes them without review. That includes
//! removing a `requiredWhen` (a field becoming less required): storage never enforced it. A
//! computed value still names the fields it reads, so a new schema field it shows is attributed
//! to the page like any other shown field.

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
        let storage = Some(read(&format!("{root}/storage.json")));
        let ui = manifest["ui"]
            .as_object()
            .unwrap()
            .iter()
            .map(|(slot, file)| {
                let path = file["path"].as_str().unwrap();
                (slot.clone(), read(&format!("{root}/{path}")))
            })
            .collect();
        Self {
            manifest,
            pages,
            ui,
            storage,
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
    derive_change_facts(Some(installed.revision()), candidate.revision(), authority).unwrap()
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

/// The equipment edit form's controls.
fn controls(tree: &mut Value) -> &mut Vec<Value> {
    tree["root"]["children"][0]["children"]
        .as_array_mut()
        .unwrap()
}

/// The job equipment list's first key-value node (Name, Serial) in each row.
fn row_values(tree: &mut Value) -> &mut Vec<Value> {
    tree["root"]["children"][0]["children"][1]["item"]["children"][0]["children"][0]["items"]
        .as_array_mut()
        .unwrap()
}

fn notes_shown_when_needing_attention(tree: &mut Value) {
    let notes = controls(tree).remove(3);
    controls(tree).push(json!({
        "type": "when",
        "test": { "eq": [{ "bind": "form.status" }, "needs_attention"] },
        "then": notes
    }));
}

fn notes_required_when_needing_attention(tree: &mut Value) {
    controls(tree)[3]["requiredWhen"] =
        json!({ "eq": [{ "bind": "form.status" }, "needs_attention"] });
}

fn serial_only_when_out_of_service(tree: &mut Value) {
    row_values(tree)[1]["when"] =
        json!({ "eq": [{ "bind": "item.body.status" }, "out_of_service"] });
}

fn days_on_record(tree: &mut Value) {
    row_values(tree).push(json!({
        "label": "Days on record",
        "value": { "days": [{ "bind": "item.createdAt" }, { "bind": "now.today" }] }
    }));
}

fn assert_presentation_only(name: &str, facts: &[Value], pages: &[&str]) {
    assert_eq!(facts.len(), pages.len(), "{name}: {facts:#?}");
    for (fact, page) in facts.iter().zip(pages) {
        assert_eq!(fact["fact"], "presentation", "{name}: {fact}");
        assert_eq!(fact["change"], "page.content", "{name}: {fact}");
        assert_eq!(fact["page"], *page, "{name}: {fact}");
    }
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

#[test]
fn conditions_and_computed_values_are_presentation_and_publish_under_recommended() {
    type Case = (&'static str, &'static str, fn(&mut Value));
    let cases: [Case; 4] = [
        (
            "a condition around a control",
            "equipment-edit",
            notes_shown_when_needing_attention,
        ),
        (
            "a requiredWhen",
            "equipment-edit",
            notes_required_when_needing_attention,
        ),
        (
            "a key-value row's when",
            "job-equipment",
            serial_only_when_out_of_service,
        ),
        ("a computed key-value row", "job-equipment", days_on_record),
    ];
    for (name, page, edit) in cases {
        let changed = Built::base().page(page, edit);
        let derived = derive(&Built::base(), &changed);
        assert_presentation_only(name, &facts(&derived), &[page]);
        assert_eq!(recommended(&derived), Outcome::Permit, "{name}");
    }
}

#[test]
fn a_field_becoming_less_required_is_presentation() {
    let required = Built::base().page("equipment-edit", notes_required_when_needing_attention);
    let derived = derive(&required, &Built::base());
    assert_presentation_only(
        "removing requiredWhen",
        &facts(&derived),
        &["equipment-edit"],
    );
    assert_eq!(recommended(&derived), Outcome::Permit);
}

/// A computed value over a field the schema newly adds is attributed to the page through the
/// bindings inside the computation: the `schema.additive` fact names the page, and there is no
/// separate presentation fact for it.
#[test]
fn a_computed_value_over_a_new_field_names_its_page() {
    let mut changed = Built::base().page("job-equipment", |tree| {
        row_values(tree).push(json!({
            "label": "Replacement value",
            "value": { "round": { "mul": [{ "bind": "item.body.costCents" }, 1.2] } },
            "format": { "kind": "money", "currency": "USD" }
        }));
    });
    let storage = changed.storage.as_mut().unwrap();
    let equipment = &mut storage["collections"]["equipment"];
    equipment["version"] = json!(2);
    equipment["record"]["properties"]["costCents"] =
        json!({ "type": "integer", "kind": "money", "currency": "USD" });
    let digest = digest_json(&*storage).unwrap();
    changed.manifest["storage"]["digest"] = json!(digest.as_str());
    let all = facts(&derive(&Built::base(), &changed));
    assert_eq!(all.len(), 1, "{all:#?}");
    assert_eq!(all[0]["fact"], "schema.additive");
    assert_eq!(all[0]["fields"], json!(["costCents"]));
    assert_eq!(all[0]["pages"], json!(["job-equipment"]));
}
