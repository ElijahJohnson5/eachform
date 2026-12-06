//! Page hierarchy (ADR-0039): a resolved page carries the pages above it (`trail`) and the
//! parents of its feature's pages on the surface (`parents`), so the host can build nested paths
//! and breadcrumbs; where a form goes after a save is a page of the same feature on the same
//! surface, like a link, and a bundle naming any other page is refused.
#![allow(
    clippy::expect_used,
    clippy::panic,
    clippy::unwrap_used,
    reason = "integration tests; clippy.toml's allow-*-in-tests only covers #[test] fns"
)]

mod support;

use std::sync::OnceLock;

use eachform_runtime::installations::Installations;
use eachform_runtime::sandbox::SandboxEngine;
use serde_json::{Value, json};
use support::{BUNDLE, Fixture, Server, page_request};

fn engine() -> &'static SandboxEngine {
    static ENGINE: OnceLock<SandboxEngine> = OnceLock::new();
    ENGINE.get_or_init(|| SandboxEngine::new(support::engine_config()).expect("engine"))
}

const MANIFEST: &str = "features/installation-compliance/manifest.json";
const EDIT_PAGE: &str = "features/installation-compliance/pages/item-edit.json";
const PAGE: &str = "/v1/resolve-page";

fn storage() -> Value {
    json!({
        "protocol": 1,
        "collections": {
            "items": {
                "version": 1,
                "record": {
                    "type": "object",
                    "additionalProperties": false,
                    "required": ["name", "jobId"],
                    "properties": {
                        "name": { "type": "string", "maxLength": 200 },
                        "jobId": { "type": "string", "maxLength": 128 }
                    }
                },
                "indexes": ["jobId"],
                "maxRecordBytes": 8192,
                "maxRecordsPerTenant": 1000,
                "access": { "class": "job-anchored", "anchor": "jobId" }
            }
        }
    })
}

/// `items`: a job's items, each linking to its edit page.
fn items_tree() -> Value {
    json!({
        "protocol": 1,
        "data": {
            "list": { "query": { "collection": "items", "where": { "jobId": { "bind": "slot.jobId" } } } }
        },
        "root": {
            "type": "list",
            "items": { "bind": "data.list.items" },
            "item": {
                "type": "link",
                "label": "Edit",
                "page": "item-edit",
                "context": { "recordId": { "bind": "item.id" } }
            }
        }
    })
}

/// `item-edit`: one item, saved and then back to the job's items.
fn edit_tree(done_page: &str) -> Value {
    json!({
        "protocol": 1,
        "data": { "item": { "record": { "collection": "items", "id": { "bind": "slot.recordId" } } } },
        "root": {
            "type": "form",
            "id": "edit",
            "submit": { "saveRecord": { "collection": "items", "id": { "bind": "slot.recordId" } } },
            "done": {
                "page": done_page,
                "context": { "jobId": { "bind": "data.item.body.jobId" } },
                "message": "Saved {name}"
            },
            "children": [
                { "type": "input", "inputType": "text", "name": "name", "label": "Name", "maxLength": 200 }
            ]
        }
    })
}

/// The test installation with `items` (top) and `item-edit` (under `items`) on `custom.page`.
fn fixture() -> Fixture {
    let fixture = Fixture::new();
    fixture.edit_json("contract.json", |contract| {
        contract["schemas"]["PageContext"] = json!({
            "type": "object",
            "additionalProperties": false,
            "properties": {
                "jobId": { "type": "string", "minLength": 1, "maxLength": 128 },
                "recordId": { "type": "string", "minLength": 1, "maxLength": 64 }
            }
        });
        contract["pageSurfaces"] = json!({
            "custom.page": {
                "version": "1.0.0",
                "description": "A feature page under /custom/<path>.",
                "context": "PageContext",
                "permissions": ["jobs.read"]
            }
        });
    });
    fixture.write_json(&format!("{BUNDLE}/storage.json"), &storage());
    fixture.write_json(
        "features/installation-compliance/pages/items.json",
        &items_tree(),
    );
    fixture.write_json(EDIT_PAGE, &edit_tree("items"));
    fixture.edit_json(MANIFEST, |manifest| {
        manifest["requires"]["pageSurfaces"] = json!({ "custom.page": "^1.0.0" });
        manifest["storage"] = json!({ "path": "storage.json", "digest": "" });
        manifest["pages"] = json!({
            "items": {
                "surface": "custom.page", "slug": "items", "title": "Items",
                "navigation": { "label": "Items", "order": 10 },
                "ui": { "path": "pages/items.json", "digest": "" }
            },
            "item-edit": {
                "surface": "custom.page", "slug": "item-edit", "title": "Edit item",
                "parent": "items",
                "ui": { "path": "pages/item-edit.json", "digest": "" }
            }
        });
    });
    fixture.refresh_digests();
    fixture.edit_json("eachform.local.json", |config| {
        let installs = config["installations"].as_array_mut().unwrap();
        let tenant_a = installs
            .iter_mut()
            .find(|install| install["tenantId"] == "tenant-a")
            .unwrap();
        tenant_a["collections"] = json!(["items"]);
        tenant_a["collectionOperations"] = json!({ "items": ["list", "read", "update"] });
    });
    fixture
}

fn load(fixture: &Fixture) -> Result<Installations, String> {
    Installations::load(&fixture.config_path(), engine()).map_err(|e| e.to_string())
}

#[tokio::test]
async fn a_page_resolves_with_its_trail_and_its_features_parents() {
    let server = Server::start(fixture()).await;
    let parents = json!({ "item-edit": "items" });

    let child = server
        .post_ok(
            PAGE,
            &page_request("tenant-a", "item-edit", &json!({ "recordId": "rec_1" })),
        )
        .await;
    assert_eq!(
        child["page"]["trail"],
        json!([{ "slug": "items", "title": "Items", "context": ["jobId"] }])
    );
    assert_eq!(child["page"]["parents"], parents);
    // The tree keeps where the form goes after a save.
    assert_eq!(
        child["page"]["panel"]["tree"]["root"]["done"]["page"],
        "items"
    );

    let top = server
        .post_ok(
            PAGE,
            &page_request("tenant-a", "items", &json!({ "jobId": "job_1" })),
        )
        .await;
    assert!(top["page"].get("trail").is_none(), "{top}");
    assert_eq!(top["page"]["parents"], parents);
    server.stop().await;
}

#[test]
fn a_save_may_lead_only_to_a_page_of_the_feature_on_its_surface() {
    let fixture = fixture();
    fixture.write_json(EDIT_PAGE, &edit_tree("somewhere-else"));
    fixture.refresh_digests();
    let error = load(&fixture).expect_err("a save leading to another page");
    assert!(
        error.contains(
            "page `item-edit`: link to `somewhere-else`: not a page of this feature on `custom.page`"
        ),
        "{error}"
    );
}

#[test]
fn a_parent_must_be_a_page_of_the_feature() {
    let fixture = fixture();
    fixture.edit_json(MANIFEST, |manifest| {
        manifest["pages"]["item-edit"]["parent"] = json!("nowhere");
    });
    fixture.refresh_digests();
    let error = load(&fixture).expect_err("a parent naming no page");
    assert!(
        error.contains("pages.item-edit.parent `nowhere` is not another page of this feature"),
        "{error}"
    );
}
