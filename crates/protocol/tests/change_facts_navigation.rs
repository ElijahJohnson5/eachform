//! ADR-0041: a revision that adds, changes or drops its profile of a host menu gets a
//! `navigation.arrange` fact in plain terms (the menu before and after, renamed and hidden
//! links), hiding a host entry is also a `navigation.hide` fact, the menu requirement is
//! explained by them, and Recommended publishes arranging while it reviews hiding a host entry.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::collections::BTreeMap;
use std::path::PathBuf;

use eachform_protocol::{
    Authority, ChangeFacts, ContractBundle, Document, Outcome, PolicyInputs, Revision, UiTree,
    check_menu_tree, decode, derive_change_facts, digest_json, evaluate_policy, open_policy,
    recommended_policy, review_everything_policy, validate_value,
};
use serde_json::{Value, json};

const MENU: &str = "app.navigation";

fn read(path: &str) -> Value {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../protocol/fixtures")
        .join(path);
    serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap()
}

fn menu() -> Value {
    json!({
        "entries": [
            { "id": "jobs", "label": "Jobs", "reserved": true },
            { "id": "team", "label": "Team" },
            { "id": "customers", "label": "Customers" },
            { "id": "customize", "label": "Customize", "reserved": true }
        ],
        "pages": "custom.page"
    })
}

/// The reference contract plus the main menu, and its catalog with the menu's label.
fn authority() -> (Value, Value) {
    let mut contract = read("change-facts/contract.json");
    contract["slots"][MENU] = json!({
        "version": "1.0.0",
        "description": "The app's main menu.",
        "context": "slot.job.details.sidebar.context",
        "permissions": [],
        "menu": menu()
    });
    let mut catalog = read("change-facts/catalog.json");
    catalog["contract"] = json!(digest_json(&contract).unwrap().as_str());
    let mut entries = menu()["entries"].clone();
    for entry in entries.as_array_mut().unwrap() {
        if entry.get("reserved").is_none() {
            entry["reserved"] = json!(false);
        }
    }
    catalog["capabilities"][format!("slot:{MENU}")] = json!({
        "kind": "slot", "name": MENU, "version": "1.0.0",
        "description": "The app's main menu.", "label": "The main menu",
        "authorable": true, "permissions": [],
        "schemas": { "context": "slot.job.details.sidebar.context" },
        "relationships": [],
        "menu": { "entries": entries, "pages": "custom.page" }
    });
    (contract, catalog)
}

struct Built {
    manifest: Value,
    ui: BTreeMap<String, Value>,
}

impl Built {
    /// A feature with only a menu profile (no pages, no storage).
    fn profile(root: &Value) -> Self {
        let tree = json!({ "protocol": 1, "data": {}, "root": root });
        validate_value(Document::UiTree, &tree).unwrap();
        let digest = digest_json(&tree).unwrap();
        let manifest = json!({
            "protocol": 1,
            "id": "acme-menu",
            "version": "1.0.0",
            "requires": {
                "slots": { MENU: "^1.0.0" }, "resources": {}, "actions": {}, "hooks": {},
                "components": {}
            },
            "permissions": [],
            "ui": { MENU: { "path": "navigation/app-navigation.json", "digest": digest.as_str() } },
            "logic": {}
        });
        validate_value(Document::FeatureManifest, &manifest).unwrap();
        let mut ui = BTreeMap::new();
        ui.insert(MENU.to_owned(), tree);
        Self { manifest, ui }
    }

    fn revision<'a>(&'a self, pages: &'a BTreeMap<String, Value>) -> Revision<'a> {
        Revision {
            manifest: &self.manifest,
            pages,
            ui: &self.ui,
            storage: None,
        }
    }
}

fn derive(installed: Option<&Built>, candidate: &Built) -> ChangeFacts {
    let (contract, catalog) = authority();
    let pages = BTreeMap::new();
    let facts = derive_change_facts(
        installed.map(|built| built.revision(&pages)),
        candidate.revision(&pages),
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

fn named(facts: &ChangeFacts) -> Vec<Value> {
    facts
        .facts
        .iter()
        .map(|fact| serde_json::to_value(fact).unwrap())
        .filter(|fact| fact["fact"] != "limits" && fact["fact"] != "feature.added")
        .collect()
}

/// Equipment first, Team as Crew, Customers and Issues under Tools, Scheduled jobs hidden.
fn tools() -> Value {
    json!({
        "type": "menu",
        "items": [
            { "page": "equipment" },
            { "entry": "team", "label": "Crew" },
            { "group": "Tools", "items": [{ "entry": "customers" }, { "page": "issues" }] }
        ],
        "hidden": [{ "page": "scheduled-jobs" }]
    })
}

fn inputs() -> PolicyInputs {
    PolicyInputs {
        tenant: "tenant-a".to_owned(),
        other_pages: 0,
        other_collections: 0,
        auto_publishes_last_hour: 0,
        guarded: false,
        slots: BTreeMap::new(),
    }
}

#[test]
fn a_first_profile_is_one_plain_arrange_fact() {
    let facts = derive(None, &Built::profile(&tools()));
    assert_eq!(
        named(&facts),
        vec![json!({
            "fact": "navigation.arrange",
            "menu": MENU,
            "label": "The main menu",
            "change": "added",
            "before": [
                { "entry": "jobs", "label": "Jobs", "reserved": true },
                { "entry": "team", "label": "Team" },
                { "entry": "customers", "label": "Customers" },
                { "entry": "customize", "label": "Customize", "reserved": true }
            ],
            "after": [
                { "entry": "jobs", "label": "Jobs", "reserved": true },
                { "page": "equipment", "label": "Equipment" },
                { "entry": "team", "label": "Crew" },
                { "group": "Tools", "items": [
                    { "entry": "customers", "label": "Customers" },
                    { "page": "issues", "label": "Issues" }
                ] },
                { "entry": "customize", "label": "Customize", "reserved": true }
            ],
            "renamed": [{ "entry": "team", "from": "Team", "to": "Crew" }],
            "hidden": [{ "page": "scheduled-jobs", "label": "Scheduled jobs" }]
        })],
        "the menu requirement is explained by the arrange fact"
    );
    // Arranging and hiding the tenant's own page are presentation: Recommended publishes it.
    let decision = evaluate_policy(&recommended_policy(Vec::new()), &facts, &inputs());
    assert_eq!(decision.outcome, Outcome::Permit, "{decision:#?}");
    assert!(decision.rules.contains(&"presentation".to_owned()));
}

#[test]
fn hiding_a_host_entry_is_its_own_fact_and_recommended_reviews_it() {
    let installed = Built::profile(&tools());
    let mut hide = tools();
    hide["items"].as_array_mut().unwrap().remove(1);
    hide["hidden"]
        .as_array_mut()
        .unwrap()
        .push(json!({ "entry": "team" }));
    let facts = derive(Some(&installed), &Built::profile(&hide));
    let kinds: Vec<Value> = named(&facts).iter().map(|f| f["fact"].clone()).collect();
    assert_eq!(
        kinds,
        vec![json!("navigation.arrange"), json!("navigation.hide")]
    );
    assert_eq!(
        named(&facts)[1],
        json!({
            "fact": "navigation.hide", "menu": MENU, "label": "The main menu",
            "entries": [{ "entry": "team", "label": "Team" }]
        })
    );
    let recommended = evaluate_policy(&recommended_policy(Vec::new()), &facts, &inputs());
    assert_eq!(recommended.outcome, Outcome::Review, "{recommended:#?}");
    let reasons = format!("{:?}", recommended.reasons);
    assert!(
        reasons.contains("Hides \u{201c}Team\u{201d} from the main menu"),
        "{reasons}"
    );
    assert_eq!(
        evaluate_policy(&open_policy(), &facts, &inputs()).outcome,
        Outcome::Permit,
        "no floor: Open publishes it"
    );
    assert_eq!(
        evaluate_policy(&review_everything_policy(), &facts, &inputs()).outcome,
        Outcome::Review
    );
    // Showing it again is presentation only.
    let shown = derive(Some(&Built::profile(&hide)), &installed);
    assert!(
        named(&shown)
            .iter()
            .all(|fact| fact["fact"] == "navigation.arrange")
    );
}

#[test]
fn a_profile_back_in_the_host_order_sketches_the_usual_menu() {
    let installed = Built::profile(&tools());
    let usual = Built::profile(&json!({
        "type": "menu",
        "items": [{ "entry": "team" }, { "entry": "customers" }]
    }));
    let facts = derive(Some(&installed), &usual);
    let arranged = named(&facts);
    assert_eq!(arranged.len(), 1, "{arranged:#?}");
    assert_eq!(arranged[0]["change"], "changed");
    assert_eq!(
        arranged[0]["before"],
        derive(None, &installed)
            .facts
            .iter()
            .map(|f| serde_json::to_value(f).unwrap())
            .find(|f| f["fact"] == "navigation.arrange")
            .unwrap()["after"]
    );
    assert_eq!(
        arranged[0]["after"],
        json!([
            { "entry": "jobs", "label": "Jobs", "reserved": true },
            { "entry": "team", "label": "Team" },
            { "entry": "customers", "label": "Customers" },
            { "entry": "customize", "label": "Customize", "reserved": true }
        ])
    );
    let decision = evaluate_policy(&recommended_policy(Vec::new()), &facts, &inputs());
    assert_eq!(decision.outcome, Outcome::Permit);
    assert!(
        format!("{:?}", decision.facts).contains("arranges the main menu"),
        "{decision:#?}"
    );
}

#[test]
fn the_contract_keeps_reserved_entries_and_other_slots_out_of_a_profile() {
    let (contract, _) = authority();
    let contract: ContractBundle = decode(&serde_json::to_vec(&contract).unwrap()).unwrap();
    let tree = |root: Value| -> UiTree {
        serde_json::from_value(json!({ "protocol": 1, "data": {}, "root": root })).unwrap()
    };
    assert!(check_menu_tree(&contract, MENU, &tree(tools())).is_ok());
    let reserved = check_menu_tree(
        &contract,
        MENU,
        &tree(json!({ "type": "menu", "items": [{ "entry": "jobs", "label": "Work" }] })),
    );
    assert!(reserved.unwrap_err().contains("reserved"));
    let unknown = check_menu_tree(
        &contract,
        MENU,
        &tree(json!({ "type": "menu", "items": [{ "entry": "reports" }] })),
    );
    assert!(unknown.unwrap_err().contains("no entry `reports`"));
    let elsewhere = check_menu_tree(&contract, "job.details.sidebar", &tree(tools()));
    assert!(elsewhere.unwrap_err().contains("not a menu"));
    let not_menu = check_menu_tree(
        &contract,
        MENU,
        &tree(json!({ "type": "text", "value": "Hello" })),
    );
    assert!(not_menu.unwrap_err().contains("only a menu profile"));
}
