//! Change facts (ADR-0027): the adaptive experience plan's §6.3 worked example and change table,
//! a restore across a schema change, unclassified differences and determinism, over feature
//! bundles built from the reference equipment-management plan
//! (`protocol/fixtures/change-facts/`). `EACHFORM_BLESS=1` rewrites the expected documents.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::collections::BTreeMap;
use std::path::PathBuf;

use eachform_protocol::{
    Authority, ChangeFacts, Document, Revision, change_facts_digest, check_storage_compatibility,
    derive_change_facts, validate_value,
};
use serde_json::{Value, json};

fn dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../protocol/fixtures")
}

fn read(path: &str) -> Value {
    let bytes = std::fs::read(dir().join(path)).unwrap_or_else(|err| panic!("{path}: {err}"));
    serde_json::from_slice(&bytes).unwrap()
}

/// A built revision's manifest, page trees and storage.
struct Built {
    manifest: Value,
    pages: BTreeMap<String, Value>,
    ui: BTreeMap<String, Value>,
    storage: Option<Value>,
}

impl Built {
    fn load(name: &str) -> Self {
        let root = format!("change-facts/revisions/{name}");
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
        let storage = manifest["storage"]["path"]
            .as_str()
            .map(|path| read(&format!("{root}/{path}")));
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

    fn revision(&self) -> Revision<'_> {
        Revision {
            manifest: &self.manifest,
            pages: &self.pages,
            ui: &self.ui,
            storage: self.storage.as_ref(),
        }
    }
}

fn authority() -> (Value, Value) {
    (
        read("change-facts/contract.json"),
        read("change-facts/catalog.json"),
    )
}

fn derive(installed: Option<&Built>, candidate: &Built) -> ChangeFacts {
    let (contract, catalog) = authority();
    let facts = derive_change_facts(
        installed.map(Built::revision),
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

fn change(installed: &str, candidate: &str) -> Vec<Value> {
    let facts = derive(Some(&Built::load(installed)), &Built::load(candidate));
    serde_json::to_value(&facts.facts)
        .unwrap()
        .as_array()
        .unwrap()
        .clone()
}

/// The facts besides `limits`, which every document has.
fn without_limits(facts: Vec<Value>) -> Vec<Value> {
    facts
        .into_iter()
        .filter(|fact| fact["fact"] != "limits")
        .collect()
}

#[test]
fn every_case_derives_its_expected_document() {
    let cases = read("change-facts/cases.json");
    let bless = std::env::var_os("EACHFORM_BLESS").is_some();
    for (name, case) in cases["cases"].as_object().unwrap() {
        let installed = case["installed"].as_str().map(Built::load);
        let candidate = Built::load(case["candidate"].as_str().unwrap());
        let actual = serde_json::to_value(derive(installed.as_ref(), &candidate)).unwrap();
        let path = case["expected"].as_str().unwrap();
        if bless {
            let text = serde_json::to_string_pretty(&actual).unwrap() + "\n";
            std::fs::write(dir().join(path), text).unwrap();
        }
        assert_eq!(actual, read(path), "{name}");
    }
}

#[test]
fn the_worked_example_first_publish_has_exactly_the_listed_facts() {
    let facts = derive(None, &Built::load("base"));
    let facts = serde_json::to_value(&facts.facts).unwrap();
    let audience = |page: &str| {
        json!({ "fact": "audience.initial", "page": page, "surface": "custom.page",
                "roles": ["supervisor", "admin"], "surfaceRoles": ["supervisor", "admin"],
                "withinSurface": true })
    };
    let page = |page: &str, title: &str, navigation: Option<Value>| {
        let mut fact = json!({ "fact": "page.added", "page": page, "slug": page, "title": title,
                               "surface": "custom.page" });
        if let Some(navigation) = navigation {
            fact["navigation"] = navigation;
        }
        fact
    };
    let navigation = |page: &str, label: &str, order: u32| {
        json!({ "fact": "presentation", "change": "page.navigation", "page": page,
                "before": null, "after": { "label": label, "order": order } })
    };
    assert_eq!(
        facts,
        json!([
            { "fact": "feature.added", "feature": "equipment-management", "version": "1.0.0" },
            page("equipment", "Equipment", Some(json!({ "label": "Equipment", "order": 20 }))),
            page(
                "equipment-attention",
                "Equipment needing attention",
                Some(json!({ "label": "Equipment needing attention", "order": 21 }))
            ),
            page("equipment-edit", "Edit equipment", None),
            page("job-equipment", "Job equipment", None),
            audience("equipment"),
            audience("equipment-attention"),
            audience("equipment-edit"),
            audience("job-equipment"),
            navigation("equipment", "Equipment", 20),
            navigation("equipment-attention", "Equipment needing attention", 21),
            {
                "fact": "collection.added", "collection": "equipment",
                "description": "One piece of equipment used on a job.", "version": 1,
                "access": { "class": "job-anchored", "anchor": "jobId" },
                "fields": ["jobId", "name", "notes", "serial", "status"],
                "required": ["jobId", "name", "serial", "status"]
            },
            // The plan's table lists `list, create, update`; the edit page's record read is
            // `read`, which the binding grants too.
            { "fact": "records.operations", "collection": "equipment", "before": [],
              "after": ["create", "list", "read", "update"] },
            { "fact": "resource.read", "name": "jobs.list", "pages": ["equipment"],
              "description": read("change-facts/contract.json")["resources"]["jobs.list"]["description"] },
            { "fact": "limits", "pages": 4, "collections": 1 }
        ])
    );
}

#[test]
fn renaming_and_moving_a_field_is_presentation() {
    let facts = without_limits(change("base", "rename-serial"));
    assert!(!facts.is_empty());
    for fact in &facts {
        assert_eq!(fact["fact"], "presentation", "{fact}");
        assert_eq!(fact["change"], "page.content", "{fact}");
    }
    let edit = facts
        .iter()
        .find(|fact| fact["page"] == "equipment-edit")
        .unwrap();
    assert_eq!(edit["before"][1], "Serial number");
    assert_eq!(edit["after"][0], "Serial / asset tag");
}

/// A summary (ADR-0036) over a collection the feature already lists counts only what those lists
/// show the same viewer: its tiles and labels are presentation. (A summary that made the feature
/// list a collection it did not list before changes `records.operations`, like a new list would.)
#[test]
fn a_summary_over_a_listed_collection_is_presentation() {
    let facts = without_limits(change("base", "summary-glance"));
    assert_eq!(facts.len(), 1, "{facts:#?}");
    assert_eq!(facts[0]["fact"], "presentation");
    assert_eq!(facts[0]["change"], "page.content");
    assert_eq!(facts[0]["page"], "equipment");
    assert_eq!(facts[0]["after"][1], "Needing attention");
}

#[test]
fn an_optional_field_is_schema_additive() {
    assert_eq!(
        without_limits(change("base", "purchase-date")),
        vec![json!({
            "fact": "schema.additive", "collection": "equipment", "fromVersion": 1, "toVersion": 2,
            "fields": ["purchaseDate"], "indexes": [], "changes": [],
            "pages": ["equipment-edit", "job-equipment"]
        })]
    );
}

#[test]
fn a_new_action_step_is_action_use() {
    for (variant, action) in [
        ("internal-note", "jobs.addInternalNote"),
        ("record-inspection", "jobs.recordInspection"),
    ] {
        let facts = without_limits(change("base", variant));
        assert_eq!(facts.len(), 1, "{variant}: {facts:#?}");
        assert_eq!(facts[0]["fact"], "action.use");
        assert_eq!(facts[0]["name"], action);
        assert_eq!(facts[0]["pages"], json!(["equipment-edit"]));
    }
}

#[test]
fn a_role_the_surface_does_not_admit_widens_outside_the_surface() {
    assert_eq!(
        without_limits(change("base", "technician-audience")),
        vec![json!({
            "fact": "audience.widened", "page": "equipment", "surface": "custom.page",
            "roles": ["technician"], "before": ["supervisor", "admin"],
            "after": ["technician", "supervisor", "admin"],
            "surfaceRoles": ["supervisor", "admin"], "withinSurface": false
        })]
    );
}

#[test]
fn a_new_required_field_on_an_existing_collection_is_breaking() {
    assert_eq!(
        without_limits(change("base", "required-notes")),
        vec![json!({
            "fact": "schema.breaking", "collection": "equipment",
            "issues": [{ "code": "required_added", "at": "equipment.notes" }],
            "fields": [], "pages": []
        })]
    );
}

/// A restore is derived like a publish. Storage does not keep fields an older schema lacks: the
/// collection's record schema is closed (`additionalProperties: false`), the page submit route
/// validates the stored body merged with the form's values against the installed revision's
/// schema (`packages/server-sdk/src/page-submit.ts`), and management refuses a revision whose
/// storage cannot take every layout the tenant's records may have (`version_decreased`).
#[test]
fn restoring_across_a_schema_change_is_breaking_because_storage_does_not_retain() {
    assert_eq!(
        without_limits(change("purchase-date", "base")),
        vec![json!({
            "fact": "schema.breaking", "collection": "equipment",
            "issues": [{ "code": "version_decreased", "at": "equipment" }],
            "fields": ["purchaseDate"], "pages": ["equipment-edit", "job-equipment"]
        })]
    );

    let older = Built::load("base").storage.unwrap();
    let newer = Built::load("purchase-date").storage.unwrap();
    let issues = check_storage_compatibility(
        &serde_json::from_value(newer).unwrap(),
        &serde_json::from_value(older.clone()).unwrap(),
    );
    assert_eq!(issues.len(), 1);
    assert_eq!(issues[0].code.as_str(), "version_decreased");

    let schema = &older["collections"]["equipment"]["record"];
    assert_eq!(schema["additionalProperties"], false);
    let validator = jsonschema::validator_for(schema).unwrap();
    // `{ ...stored.body, ...values }`: a record saved under 1.1.0, edited with the 1.0.0 form.
    let mut merged = json!({ "jobId": "job_1", "name": "Ladder", "serial": "L-1", "status": "ok",
                             "purchaseDate": "2026-12-01" });
    merged["notes"] = json!("checked");
    assert!(
        !validator.is_valid(&merged),
        "an older form's update keeping the unknown field must be refused, not stored"
    );
}

fn base_with(edit: impl Fn(&mut Built)) -> Vec<Value> {
    let base = Built::load("base");
    let mut changed = Built::load("base");
    edit(&mut changed);
    let facts = derive(Some(&base), &changed);
    without_limits(
        serde_json::to_value(&facts.facts)
            .unwrap()
            .as_array()
            .unwrap()
            .clone(),
    )
}

/// ADR-0035: a choice field that only gains a value keeps every saved record valid, so it is
/// `schema.additive` with the new values; dropping or renaming a value stays breaking.
#[test]
fn a_new_choice_value_is_additive_and_a_dropped_one_breaking() {
    let widened = base_with(|built| {
        let equipment = &mut built.storage.as_mut().unwrap()["collections"]["equipment"];
        equipment["version"] = json!(2);
        equipment["record"]["properties"]["status"]["enum"] =
            json!(["ok", "needs_attention", "retired", "out_of_service"]);
    });
    let additive: Vec<&Value> = widened
        .iter()
        .filter(|fact| fact["fact"] == "schema.additive")
        .collect();
    assert_eq!(additive.len(), 1, "{widened:#?}");
    assert_eq!(additive[0]["fields"], json!([]));
    assert_eq!(
        additive[0]["choices"],
        json!([{ "field": "status", "values": ["retired"] }])
    );
    assert!(
        widened.iter().all(|fact| fact["fact"] != "schema.breaking"),
        "{widened:#?}"
    );

    let narrowed = base_with(|built| {
        let equipment = &mut built.storage.as_mut().unwrap()["collections"]["equipment"];
        equipment["version"] = json!(2);
        equipment["record"]["properties"]["status"]["enum"] = json!(["ok", "out_of_service"]);
    });
    assert_eq!(
        narrowed
            .iter()
            .filter(|fact| fact["fact"] == "schema.breaking")
            .map(|fact| fact["issues"].clone())
            .collect::<Vec<_>>(),
        vec![json!([{ "code": "property_changed", "at": "equipment.status" }])]
    );
}

#[test]
fn differences_the_deriver_does_not_recognize_are_unclassified() {
    let slug = base_with(|built| {
        built.manifest["pages"]["equipment-attention"]["slug"] = json!("attention");
    });
    assert_eq!(
        slug,
        vec![
            json!({ "fact": "unclassified", "reason": "page.slug", "subject": "attention",
                     "page": "equipment-attention" })
        ]
    );

    let input = base_with(|built| {
        built.pages.get_mut("equipment").unwrap()["data"]["view"]["input"] =
            json!({ "status": "open" });
    });
    assert_eq!(
        input,
        vec![
            json!({ "fact": "unclassified", "reason": "page.read", "subject": "jobs.list",
                     "page": "equipment" })
        ]
    );

    let slot = base_with(|built| {
        built.manifest["ui"] = json!({ "job.details.sidebar": {
            "path": "ui/sidebar.json",
            "digest": "sha256:0000000000000000000000000000000000000000000000000000000000000000"
        }});
        built.ui.insert(
            "job.details.sidebar".to_owned(),
            json!({ "protocol": 1, "data": {}, "root": { "type": "text", "value": "Hi" } }),
        );
    });
    assert_eq!(
        slot,
        vec![
            json!({ "fact": "unclassified", "reason": "panel.added", "subject": "job.details.sidebar" })
        ]
    );
    // The slot a new panel needs is part of the panel's fact, not a second one.
    let with_slot = base_with(|built| {
        built.manifest["ui"] = json!({ "job.details.sidebar": {
            "path": "ui/sidebar.json",
            "digest": "sha256:0000000000000000000000000000000000000000000000000000000000000000"
        }});
        built.manifest["requires"]["slots"] = json!({ "job.details.sidebar": "^1.0.0" });
        built.ui.insert(
            "job.details.sidebar".to_owned(),
            json!({ "protocol": 1, "data": {}, "root": { "type": "text", "value": "Hi" } }),
        );
    });
    assert_eq!(slot, with_slot);

    let permission = base_with(|built| {
        built.manifest["permissions"] = json!(["inspections.write", "jobs.read"]);
    });
    assert_eq!(
        permission,
        vec![
            json!({ "fact": "unclassified", "reason": "manifest.permission",
                     "subject": "inspections.write" })
        ]
    );
}

#[test]
fn guards_and_removed_pages_have_their_own_facts() {
    let guard = base_with(|built| {
        built.manifest["requires"]["hooks"] = json!({ "job.beforeComplete": "^1.0.0" });
        built.manifest["logic"] = json!({ "job.beforeComplete": {
            "path": "logic/guard.wasm",
            "digest": "sha256:1111111111111111111111111111111111111111111111111111111111111111"
        }});
    });
    assert_eq!(
        guard,
        vec![
            json!({ "fact": "guard.added", "hook": "job.beforeComplete", "before": null,
                     "after": "sha256:1111111111111111111111111111111111111111111111111111111111111111" })
        ]
    );

    let removed = base_with(|built| {
        built.manifest["pages"]
            .as_object_mut()
            .unwrap()
            .remove("equipment-attention");
        built.pages.remove("equipment-attention");
    });
    assert_eq!(
        removed,
        vec![
            json!({ "fact": "page.removed", "page": "equipment-attention",
                    "slug": "equipment-attention", "title": "Equipment needing attention" }),
            // Navigation does not change on another page, and equipment is still listed elsewhere.
        ]
    );
}

#[test]
fn equal_inputs_give_an_equal_digest() {
    let base = Built::load("base");
    let candidate = Built::load("purchase-date");
    let first = change_facts_digest(&derive(Some(&base), &candidate)).unwrap();
    let second = change_facts_digest(&derive(Some(&base), &candidate)).unwrap();
    assert_eq!(first, second);
    let other = change_facts_digest(&derive(Some(&base), &Built::load("rename-serial"))).unwrap();
    assert_ne!(first, other);
}

#[test]
fn inputs_that_are_not_verified_documents_are_refused() {
    let base = Built::load("base");
    let (contract, mut catalog) = authority();
    catalog["contract"] =
        json!("sha256:2222222222222222222222222222222222222222222222222222222222222222");
    let refused = derive_change_facts(
        None,
        base.revision(),
        Authority {
            contract: &contract,
            catalog: &catalog,
        },
    );
    assert!(refused.is_err(), "a catalog of another contract");

    let (contract, catalog) = authority();
    let mut missing = Built::load("base");
    missing.pages.remove("equipment");
    let refused = derive_change_facts(
        Some(base.revision()),
        missing.revision(),
        Authority {
            contract: &contract,
            catalog: &catalog,
        },
    );
    assert!(
        refused.is_err(),
        "page trees that are not the manifest's pages"
    );
}

/// A board (ADR-0038) grouping the attention list by status: `moves` turn the cards into writes.
fn attention_board(built: &mut Built, moves: Option<Value>, label: &str) {
    let page = built.pages.get_mut("equipment-attention").unwrap();
    page["data"]["view"]["query"]
        .as_object_mut()
        .unwrap()
        .remove("where");
    let mut board = json!({
        "type": "board", "id": "equipment", "source": "view", "field": "status",
        "columns": [
            { "value": "ok", "label": "OK" },
            { "value": "needs_attention", "label": label },
            { "value": "out_of_service", "label": "Out of service" }
        ],
        "title": { "bind": "item.body.name" },
        "fields": [{ "label": "Serial", "value": { "bind": "item.body.serial" } }]
    });
    if let Some(moves) = moves {
        board["moves"] = moves;
    }
    page["root"] = board;
}

fn fact_kinds(facts: &[Value]) -> Vec<(String, String)> {
    facts
        .iter()
        .map(|fact| {
            let detail = fact["reason"]
                .as_str()
                .or_else(|| fact["change"].as_str())
                .unwrap_or_default();
            (fact["fact"].as_str().unwrap().to_owned(), detail.to_owned())
        })
        .collect()
}

fn facts_between(installed: &Built, candidate: &Built) -> Vec<Value> {
    let facts = derive(Some(installed), candidate);
    without_limits(
        serde_json::to_value(&facts.facts)
            .unwrap()
            .as_array()
            .unwrap()
            .clone(),
    )
}

/// A board over a collection the feature already lists, without moves, only presents those
/// records; a board whose moves no installed page allows is reviewed (`page.transition`), and
/// one that only repeats moves the installed feature already allows is presentation again.
#[test]
fn a_board_is_presentation_until_it_allows_a_new_move() {
    let read_only = base_with(|built| attention_board(built, None, "Needs attention"));
    assert_eq!(
        fact_kinds(&read_only),
        vec![("presentation".to_owned(), "page.content".to_owned())],
        "{read_only:#?}"
    );

    let moves = json!([
        { "from": ["needs_attention"], "to": "ok" },
        { "from": ["ok", "needs_attention"], "to": "out_of_service" }
    ]);
    let movable = base_with(|built| attention_board(built, Some(moves.clone()), "Needs attention"));
    let kinds = fact_kinds(&movable);
    assert!(
        kinds.contains(&("unclassified".to_owned(), "page.transition".to_owned())),
        "{movable:#?}"
    );
    assert!(
        movable
            .iter()
            .any(|fact| fact["fact"] == "records.operations"),
        "{movable:#?}"
    );

    // Installed with those moves: relabelling a column and dropping a move asks nothing new.
    let mut installed = Built::load("base");
    attention_board(&mut installed, Some(moves), "Needs attention");
    let mut relabelled = Built::load("base");
    attention_board(
        &mut relabelled,
        Some(json!([{ "from": ["needs_attention"], "to": "ok" }])),
        "Needs a look",
    );
    let facts = facts_between(&installed, &relabelled);
    assert_eq!(
        fact_kinds(&facts),
        vec![("presentation".to_owned(), "page.content".to_owned())],
        "{facts:#?}"
    );

    // A move from a value the installed board never moved from is reviewed again.
    let mut wider = Built::load("base");
    attention_board(
        &mut wider,
        Some(json!([
            { "from": ["needs_attention", "out_of_service"], "to": "ok" },
            { "from": ["ok", "needs_attention"], "to": "out_of_service" }
        ])),
        "Needs attention",
    );
    assert_eq!(
        facts_between(&installed, &wider),
        vec![
            json!({ "fact": "unclassified", "reason": "page.transition", "subject": "equipment",
                     "page": "equipment-attention" })
        ]
    );
}
