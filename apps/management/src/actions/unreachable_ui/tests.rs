#![allow(clippy::unwrap_used)]

use serde_json::{Value, json};

use super::{Cause, Labels, Missing, RecordNeeds, UiKind, findings};
use crate::support::names::Names;

const DIGEST: &str = "sha256:0000000000000000000000000000000000000000000000000000000000000000";

fn file(path: &str) -> Value {
    json!({ "path": path, "digest": DIGEST })
}

fn slot(permissions: &[&str]) -> Value {
    json!({ "version": "1.0.0", "description": "A place", "context": "ctx", "permissions": permissions })
}

/// The Console's slots and a page surface: a sidebar needing `features.read`, a region and a
/// menu needing `features.write`, a free slot, and a page surface needing both.
fn contract() -> eachform_protocol::ContractBundle {
    let mut region = slot(&["features.write"]);
    region["region"] = json!({ "modes": ["replace"], "blocks": [] });
    let mut menu = slot(&["features.write"]);
    menu["menu"] = json!({ "entries": [{ "id": "home", "label": "Home" }] });
    serde_json::from_value(json!({
        "protocolVersion": 1,
        "appId": "console",
        "environment": "development",
        "schemas": { "ctx": { "type": "object" } },
        "permissions": {
            "features.read": { "description": "Read features" },
            "features.write": { "description": "Change features" }
        },
        "slots": {
            "feature.details.sidebar": slot(&["features.read"]),
            "feature.details.main": region,
            "console.menu": menu,
            "feature.footer": slot(&[])
        },
        "resources": {}, "actions": {}, "hooks": {}, "components": {},
        "pageSurfaces": {
            "console.pages": { "version": "1.0.0", "description": "Pages", "context": "ctx",
                "permissions": ["features.read", "features.write"] }
        }
    }))
    .unwrap()
}

fn manifest(permissions: &[&str], ui: &[&str], pages: &Value) -> eachform_protocol::FeatureManifest {
    let ui: serde_json::Map<String, Value> = ui
        .iter()
        .map(|slot| ((*slot).to_owned(), file(&format!("ui/{slot}.json"))))
        .collect();
    serde_json::from_value(json!({
        "protocol": 1,
        "id": "notes",
        "version": "1.0.0",
        "requires": { "slots": {}, "resources": {}, "actions": {}, "hooks": {}, "components": {} },
        "permissions": permissions,
        "ui": ui,
        "logic": {},
        "pages": pages
    }))
    .unwrap()
}

fn grants(names: &[&str]) -> Names {
    Names::new(names.iter().copied())
}

fn missing(permission: &str, cause: Cause) -> Missing {
    Missing {
        permission: permission.to_owned(),
        cause,
    }
}

#[test]
fn a_slot_permission_the_feature_does_not_request_is_reported_with_its_label() {
    let labels = Labels::from([("slot:feature.details.sidebar".to_owned(), "Feature sidebar".to_owned())]);
    let found = findings(
        "notes",
        &manifest(&[], &["feature.details.sidebar"], &json!({})),
        &contract(),
        &grants(&[]),
        &labels,
        &RecordNeeds::default(),
    );
    assert_eq!(found.len(), 1);
    let finding = &found[0];
    assert_eq!(
        (finding.kind, finding.id.as_str()),
        (UiKind::Slot, "feature.details.sidebar")
    );
    assert_eq!(finding.label, "Feature sidebar");
    assert_eq!(finding.missing, vec![missing("features.read", Cause::NotRequested)]);
    assert_eq!(
        finding.message,
        "Its panel in “Feature sidebar” (feature.details.sidebar) never shows: it needs features.read, which the feature does not request."
    );
    assert_eq!(finding.remedy, "Request features.read in the feature, then grant it.");
}

#[test]
fn a_requested_permission_the_installation_does_not_grant_is_reported() {
    let found = findings(
        "notes",
        &manifest(&["features.read"], &["feature.details.sidebar"], &json!({})),
        &contract(),
        &grants(&[]),
        &Labels::new(),
        &RecordNeeds::default(),
    );
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].label, "feature.details.sidebar");
    assert_eq!(found[0].missing, vec![missing("features.read", Cause::NotGranted)]);
    assert_eq!(
        found[0].message,
        "Its panel in feature.details.sidebar never shows: it needs features.read, which the installation does not grant."
    );
    assert_eq!(found[0].remedy, "Grant features.read.");
}

#[test]
fn granted_and_free_slots_are_not_reported() {
    let manifest = manifest(
        &["features.read"],
        &["feature.details.sidebar", "feature.footer"],
        &json!({}),
    );
    let found = findings(
        "notes",
        &manifest,
        &contract(),
        &grants(&["features.read"]),
        &Labels::new(),
        &RecordNeeds::default(),
    );
    assert!(found.is_empty(), "{found:?}");
}

#[test]
fn a_grant_the_feature_does_not_request_does_not_count() {
    // The runtime never holds such a grant: installing refuses it.
    let found = findings(
        "notes",
        &manifest(&[], &["feature.details.sidebar"], &json!({})),
        &contract(),
        &grants(&["features.read"]),
        &Labels::new(),
        &RecordNeeds::default(),
    );
    assert_eq!(found[0].missing, vec![missing("features.read", Cause::NotRequested)]);
}

#[test]
fn regions_and_menus_are_slots_and_are_named_as_such() {
    let manifest = manifest(
        &["features.read", "features.write"],
        &["console.menu", "feature.details.main", "feature.details.sidebar"],
        &json!({}),
    );
    let found = findings(
        "notes",
        &manifest,
        &contract(),
        &grants(&["features.read"]),
        &Labels::new(),
        &RecordNeeds::default(),
    );
    let kinds: Vec<(UiKind, &str)> = found.iter().map(|f| (f.kind, f.id.as_str())).collect();
    assert_eq!(
        kinds,
        vec![(UiKind::Menu, "console.menu"), (UiKind::Region, "feature.details.main")]
    );
    assert!(
        found[0]
            .message
            .starts_with("Its arrangement of console.menu never applies")
    );
    assert!(
        found[1]
            .message
            .starts_with("Its layout of feature.details.main never shows")
    );
    assert_eq!(found[1].remedy, "Grant features.write.");
}

#[test]
fn a_page_needs_its_surface_permissions_and_takes_its_menu_link_with_it() {
    let pages = json!({
        "list": { "surface": "console.pages", "slug": "notes", "title": "Notes",
            "navigation": { "label": "Notes", "order": 1 }, "ui": file("pages/list.json") },
        "detail": { "surface": "console.pages", "slug": "note", "title": "Note", "ui": file("pages/detail.json") }
    });
    let labels = Labels::from([("pageSurface:console.pages".to_owned(), "Console pages".to_owned())]);
    let found = findings(
        "notes",
        &manifest(&["features.read"], &[], &pages),
        &contract(),
        &grants(&[]),
        &labels,
        &RecordNeeds::default(),
    );
    assert_eq!(found.len(), 2);
    let detail = &found[0];
    assert_eq!(
        (detail.kind, detail.id.as_str(), detail.navigation),
        (UiKind::Page, "detail", false)
    );
    assert_eq!(detail.surface.as_deref(), Some("console.pages"));
    assert_eq!(
        detail.missing,
        vec![
            missing("features.read", Cause::NotGranted),
            missing("features.write", Cause::NotRequested)
        ]
    );
    assert_eq!(
        detail.message,
        "Its page “Note” on “Console pages” (console.pages) never opens: it needs features.write, which the feature does not request, and features.read, which the installation does not grant."
    );
    assert_eq!(
        detail.remedy,
        "Request features.write in the feature, then grant features.write and features.read."
    );
    let list = &found[1];
    assert!(list.navigation);
    assert!(
        list.message
            .starts_with("Its page “Notes” on “Console pages” (console.pages) never opens, nor its menu link:")
    );
}

#[test]
fn slots_and_surfaces_the_contract_lacks_are_left_to_the_compatibility_check() {
    let pages = json!({ "p": { "surface": "gone.pages", "slug": "p", "title": "P", "ui": file("p.json") } });
    let found = findings(
        "notes",
        &manifest(&[], &["gone.slot"], &pages),
        &contract(),
        &grants(&[]),
        &Labels::new(),
        &RecordNeeds::default(),
    );
    assert!(found.is_empty());
}

#[test]
fn a_page_that_needs_ungranted_records_is_reported_with_both_reasons() {
    use super::MissingRecords;
    let pages = json!({
        "list": { "surface": "console.pages", "slug": "notes", "title": "Notes",
            "navigation": { "label": "Notes", "order": 1 }, "ui": file("pages/list.json") }
    });
    let records = RecordNeeds {
        pages: [(
            "list".to_owned(),
            vec![MissingRecords {
                collection: "notes".to_owned(),
                collection_granted: true,
                operations: vec!["create".to_owned()],
                granted: vec!["list".to_owned()],
            }],
        )]
        .into(),
        ..RecordNeeds::default()
    };
    let manifest = manifest(&["features.read", "features.write"], &["feature.footer"], &pages);
    let found = findings(
        "notes",
        &manifest,
        &contract(),
        &grants(&["features.read"]),
        &Labels::new(),
        &records,
    );
    assert_eq!(found.len(), 1, "{found:?}");
    assert_eq!(
        found[0].message,
        "Its page “Notes” on console.pages never opens, nor its menu link: it needs features.write, which the installation does not grant; it needs create on the notes collection, which the installation does not grant."
    );
    assert_eq!(
        found[0].remedy,
        "Grant features.write. Grant list and create on the notes collection."
    );
    assert_eq!(
        serde_json::to_value(&found[0]).unwrap()["records"][0]["collectionGranted"],
        true
    );

    // Every permission granted: the records alone keep it from showing.
    let found = findings(
        "notes",
        &manifest,
        &contract(),
        &grants(&["features.read", "features.write"]),
        &Labels::new(),
        &records,
    );
    assert_eq!(found.len(), 1);
    assert!(found[0].missing.is_empty());
    assert!(
        found[0]
            .message
            .ends_with("never opens, nor its menu link: it needs create on the notes collection, which the installation does not grant.")
    );
    // Without missing records nothing is serialized for them.
    let none = findings(
        "notes",
        &manifest,
        &contract(),
        &grants(&[]),
        &Labels::new(),
        &RecordNeeds::default(),
    );
    assert!(serde_json::to_value(&none[0]).unwrap().get("records").is_none());
}
