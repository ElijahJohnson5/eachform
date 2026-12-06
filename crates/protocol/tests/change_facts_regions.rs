//! ADR-0031: a revision that adds, changes or removes its layout of a replaceable region gets a
//! `region.replace` fact in plain terms (rows of labelled blocks and content, hidden blocks), its
//! region and block requirements are explained by it, and every preset reviews it (the floor).

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::collections::BTreeMap;
use std::path::PathBuf;

use eachform_protocol::{
    Authority, ChangeFacts, Document, Outcome, PolicyInputs, Revision, derive_change_facts,
    digest_json, evaluate_policy, recommended_policy, validate_value,
};
use serde_json::{Value, json};

const REGION: &str = "job.details.main";

fn read(path: &str) -> Value {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../protocol/fixtures")
        .join(path);
    serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap()
}

/// The reference contract plus the `job.details.main` region, and its catalog with labels.
fn authority() -> (Value, Value) {
    let mut contract = read("change-facts/contract.json");
    for (name, description) in [
        ("jobSummary", "The job's summary card."),
        ("jobChecklist", "The inspection checklist."),
        ("jobPhotos", "Photos taken on site."),
    ] {
        contract["components"][name] = json!({
            "version": "1.0.0", "description": description,
            "props": "slot.job.details.sidebar.context"
        });
    }
    contract["slots"][REGION] = json!({
        "version": "1.0.0",
        "description": "Main column of the job page.",
        "context": "slot.job.details.sidebar.context",
        "permissions": [],
        "region": { "modes": ["replace"], "blocks": ["jobSummary", "jobChecklist", "jobPhotos"] }
    });
    let mut catalog = read("change-facts/catalog.json");
    catalog["contract"] = json!(digest_json(&contract).unwrap().as_str());
    catalog["capabilities"][format!("slot:{REGION}")] = json!({
        "kind": "slot", "name": REGION, "version": "1.0.0",
        "description": "Main column of the job page.", "label": "The job page",
        "authorable": true, "permissions": [],
        "schemas": { "context": "slot.job.details.sidebar.context" },
        "relationships": [
            { "type": "places", "target": "component:jobSummary" },
            { "type": "places", "target": "component:jobChecklist" },
            { "type": "places", "target": "component:jobPhotos" }
        ]
    });
    for (name, label) in [
        ("jobSummary", "Summary"),
        ("jobChecklist", "Inspection"),
        ("jobPhotos", "Photos"),
    ] {
        catalog["capabilities"][format!("component:{name}")] = json!({
            "kind": "component", "name": name, "version": "1.0.0",
            "description": label, "label": label, "authorable": false, "permissions": [],
            "schemas": { "props": "slot.job.details.sidebar.context" }, "relationships": []
        });
    }
    (contract, catalog)
}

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
        Self {
            manifest,
            pages,
            ui: BTreeMap::new(),
            storage,
        }
    }

    /// Installs `tree` as the region's layout, requiring the region and `blocks`.
    fn with_layout(mut self, tree: &Value, blocks: &[&str]) -> Self {
        validate_value(Document::UiTree, tree).unwrap();
        let digest = digest_json(tree).unwrap();
        self.manifest["ui"][REGION] =
            json!({ "path": "regions/job-details-main.json", "digest": digest.as_str() });
        self.manifest["requires"]["slots"][REGION] = json!("^1.0.0");
        for block in blocks {
            self.manifest["requires"]["components"][*block] = json!("^1.0.0");
        }
        self.ui.insert(REGION.to_owned(), tree.clone());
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
    let (contract, catalog) = authority();
    let facts = derive_change_facts(
        Some(installed.revision()),
        candidate.revision(),
        Authority {
            contract: &contract,
            catalog: &catalog,
        },
    )
    .unwrap();
    validate_value(
        Document::ChangeFacts,
        &serde_json::to_value(&facts).unwrap(),
    )
    .unwrap();
    facts
}

/// Checklist first with the equipment beside it, then the photos; the summary hidden.
fn workbench() -> Value {
    json!({
        "protocol": 1,
        "data": {},
        "root": {
            "type": "stack",
            "children": [
                {
                    "type": "columns",
                    "children": [
                        { "type": "hostBlock", "block": "jobChecklist" },
                        { "type": "stack", "children": [
                            { "type": "text", "value": "Equipment on site", "tone": "strong" }
                        ] }
                    ]
                },
                { "type": "hostBlock", "block": "jobPhotos" }
            ]
        }
    })
}

fn region_facts(facts: &ChangeFacts) -> Vec<Value> {
    facts
        .facts
        .iter()
        .map(|fact| serde_json::to_value(fact).unwrap())
        .filter(|fact| fact["fact"] != "limits")
        .collect()
}

#[test]
fn adding_a_layout_is_one_plain_region_fact() {
    let candidate = Built::base().with_layout(&workbench(), &["jobChecklist", "jobPhotos"]);
    let facts = derive(&Built::base(), &candidate);
    assert_eq!(
        region_facts(&facts),
        vec![json!({
            "fact": "region.replace",
            "region": REGION,
            "label": "The job page",
            "change": "added",
            "rows": [
                [{ "block": "jobChecklist", "label": "Inspection" }, { "content": "Equipment on site" }],
                [{ "block": "jobPhotos", "label": "Photos" }]
            ],
            "hidden": [{ "block": "jobSummary", "label": "Summary" }]
        })],
        "the region and block requirements are explained by the region fact"
    );
}

#[test]
fn changing_and_removing_a_layout_say_so() {
    let installed = Built::base().with_layout(&workbench(), &["jobChecklist", "jobPhotos"]);
    let mut photos_first = workbench();
    photos_first["root"]["children"]
        .as_array_mut()
        .unwrap()
        .reverse();
    let changed = Built::base().with_layout(&photos_first, &["jobChecklist", "jobPhotos"]);
    let facts = region_facts(&derive(&installed, &changed));
    assert_eq!(facts.len(), 1, "{facts:#?}");
    assert_eq!(facts[0]["change"], "changed");
    assert_eq!(facts[0]["rows"][0][0]["block"], "jobPhotos");

    let removed = region_facts(&derive(&installed, &Built::base()));
    assert_eq!(
        removed,
        vec![json!({
            "fact": "region.replace", "region": REGION, "label": "The job page",
            "change": "removed", "rows": [], "hidden": []
        })]
    );
}

#[test]
fn every_preset_reviews_a_region_change() {
    let candidate = Built::base().with_layout(&workbench(), &["jobChecklist", "jobPhotos"]);
    let facts = derive(&Built::base(), &candidate);
    let inputs = PolicyInputs {
        tenant: "tenant-a".to_owned(),
        other_pages: 0,
        other_collections: 0,
        auto_publishes_last_hour: 0,
        guarded: false,
        slots: BTreeMap::new(),
    };
    let decision = evaluate_policy(&recommended_policy(Vec::new()), &facts, &inputs);
    assert_eq!(decision.outcome, Outcome::Review, "{decision:#?}");
    let reason = format!("{:?}", decision.reasons);
    assert!(reason.contains("Rearranges the job page"), "{reason}");
}
