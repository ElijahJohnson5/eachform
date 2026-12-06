//! Feature-owned collections on pages (M2 slice 4, ADR-0016): page trees may query, read,
//! create and update records of their own feature's collections that have a page access class;
//! slot trees may not use the page-only constructs; a page that performs an operation the
//! installation does not grant is withheld exactly like an unknown page; a feature can never
//! name another feature's collection.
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
const ITEMS_PAGE: &str = "features/installation-compliance/pages/items.json";
const EDIT_PAGE: &str = "features/installation-compliance/pages/item-edit.json";
const SLOT_TREE: &str = "features/installation-compliance/ui/inspection-panel.json";
const PAGE: &str = "/v1/resolve-page";

/// The `items` collection: anchored to a job through `jobId`, `job-anchored` access class.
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
                        "state": { "type": "string", "enum": ["ok", "broken"] },
                        "jobId": { "type": "string", "maxLength": 128 }
                    }
                },
                "indexes": ["jobId", "state"],
                "maxRecordBytes": 8192,
                "maxRecordsPerTenant": 1000,
                "access": { "class": "job-anchored", "anchor": "jobId" }
            }
        }
    })
}

/// `items`: the job's items (query by the route's `jobId`) and a form creating one for it.
fn items_tree() -> Value {
    json!({
        "protocol": 1,
        "data": {
            "list": { "query": { "collection": "items", "where": { "jobId": { "bind": "slot.jobId" } } } }
        },
        "root": {
            "type": "stack",
            "children": [
                {
                    "type": "list",
                    "items": { "bind": "data.list.items" },
                    "item": {
                        "type": "link",
                        "label": "Edit",
                        "page": "item-edit",
                        "context": { "recordId": { "bind": "item.id" } }
                    }
                },
                {
                    "type": "form",
                    "id": "add",
                    "submit": {
                        "createRecord": { "collection": "items", "set": { "jobId": { "bind": "slot.jobId" } } }
                    },
                    "children": [{ "type": "input", "inputType": "text", "name": "name", "label": "Name", "maxLength": 200 }]
                }
            ]
        }
    })
}

/// `item-edit`: one item by the route's `recordId`, with a form updating it.
fn edit_tree() -> Value {
    json!({
        "protocol": 1,
        "data": { "item": { "record": { "collection": "items", "id": { "bind": "slot.recordId" } } } },
        "root": {
            "type": "form",
            "id": "edit",
            "submit": { "saveRecord": { "collection": "items", "id": { "bind": "slot.recordId" } } },
            "children": [
                {
                    "type": "select",
                    "name": "state",
                    "label": "State",
                    "options": [{ "value": "ok", "label": "OK" }, { "value": "broken", "label": "Broken" }]
                }
            ]
        }
    })
}

/// The test installation plus a `custom.page` surface (`jobId`, `recordId` context), the
/// `items` storage and its two pages. Tenant A is granted `jobs.read`, the `items` collection
/// and every operation on it.
fn items_fixture() -> Fixture {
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
                "description": "A feature page under /custom/<slug>.",
                "context": "PageContext",
                "permissions": ["jobs.read"]
            }
        });
    });
    fixture.write_json(&format!("{BUNDLE}/storage.json"), &storage());
    fixture.write_json(ITEMS_PAGE, &items_tree());
    fixture.write_json(EDIT_PAGE, &edit_tree());
    fixture.edit_json(MANIFEST, |manifest| {
        manifest["requires"]["pageSurfaces"] = json!({ "custom.page": "^1.0.0" });
        manifest["storage"] = json!({ "path": "storage.json", "digest": "" });
        manifest["pages"] = json!({
            "items": {
                "surface": "custom.page",
                "slug": "items",
                "title": "Items",
                "ui": { "path": "pages/items.json", "digest": "" }
            },
            "item-edit": {
                "surface": "custom.page",
                "slug": "item-edit",
                "title": "Edit item",
                "ui": { "path": "pages/item-edit.json", "digest": "" }
            }
        });
    });
    fixture.refresh_digests();
    set_tenant_a(
        &fixture,
        &json!(["items"]),
        Some(&json!({ "items": ["create", "list", "read", "update"] })),
    );
    fixture
}

/// Replaces tenant A's collections and collection operations.
fn set_tenant_a(fixture: &Fixture, collections: &Value, operations: Option<&Value>) {
    fixture.edit_json("eachform.local.json", |config| {
        let installs = config["installations"].as_array_mut().unwrap();
        let tenant_a = installs
            .iter_mut()
            .find(|install| install["tenantId"] == "tenant-a")
            .unwrap();
        tenant_a["collections"] = collections.clone();
        let install = tenant_a.as_object_mut().unwrap();
        match operations {
            Some(operations) => {
                install.insert("collectionOperations".to_owned(), operations.clone());
            }
            None => {
                install.remove("collectionOperations");
            }
        }
    });
}

fn load(fixture: &Fixture) -> Result<Installations, String> {
    Installations::load(&fixture.config_path(), engine()).map_err(|e| e.to_string())
}

/// Installs a guard-less `feature-b` for tenant A that owns a `notes` collection (with the same
/// access class) and a `notes` page listing a job's notes, and grants it.
fn add_feature_b(fixture: &Fixture) {
    let storage = serde_json::to_vec_pretty(&json!({
        "protocol": 1,
        "collections": {
            "notes": {
                "version": 1,
                "record": {
                    "type": "object",
                    "additionalProperties": false,
                    "required": ["jobId"],
                    "properties": { "jobId": { "type": "string" }, "text": { "type": "string" } }
                },
                "indexes": ["jobId"],
                "maxRecordBytes": 4096,
                "maxRecordsPerTenant": 100,
                "access": { "class": "job-anchored", "anchor": "jobId" }
            }
        }
    }))
    .unwrap();
    fixture.write("features/feature-b/storage.json", &storage);
    let digest = eachform_protocol::digest_bytes(&storage)
        .as_str()
        .to_owned();
    let page = serde_json::to_vec_pretty(&json!({
        "protocol": 1,
        "data": {
            "notes": { "query": { "collection": "notes", "where": { "jobId": { "bind": "slot.jobId" } } } }
        },
        "root": {
            "type": "list",
            "items": { "bind": "data.notes.items" },
            "item": { "type": "text", "value": { "bind": "item.body.text" } }
        }
    }))
    .unwrap();
    fixture.write("features/feature-b/pages/notes.json", &page);
    let page_digest = eachform_protocol::digest_bytes(&page).as_str().to_owned();
    fixture.write_json(
        "features/feature-b/manifest.json",
        &json!({
            "protocol": 1,
            "id": "feature-b",
            "version": "1.0.0",
            "description": "Synthetic second feature with its own collection.",
            "requires": {
                "slots": {}, "resources": {}, "actions": {}, "hooks": {}, "components": {},
                "pageSurfaces": { "custom.page": "^1.0.0" }
            },
            "permissions": ["jobs.read"],
            "ui": {},
            "logic": {},
            "storage": { "path": "storage.json", "digest": digest },
            "pages": {
                "notes": {
                    "surface": "custom.page", "slug": "notes", "title": "Notes",
                    "ui": { "path": "pages/notes.json", "digest": page_digest }
                }
            }
        }),
    );
    fixture.edit_json("eachform.local.json", |config| {
        config["features"]["feature-b"] = json!({ "bundle": "features/feature-b" });
        config["installations"].as_array_mut().unwrap().push(json!({
            "tenantId": "tenant-a",
            "feature": "feature-b",
            "grants": ["jobs.read"],
            "collections": ["notes"],
            "collectionOperations": { "notes": ["create", "list", "read", "update"] }
        }));
    });
}

#[test]
fn record_pages_load_with_their_operations() {
    let fixture = items_fixture();
    let installations = load(&fixture).unwrap();
    let install = &installations.installations("tenant-a")[0];
    let operations: Vec<(&str, Vec<&str>)> = install
        .pages_on("custom.page")
        .map(|(id, _, panel)| {
            let ops = panel.operations["items"]
                .iter()
                .map(|op| op.name())
                .collect();
            (id, ops)
        })
        .collect();
    assert_eq!(
        operations,
        [
            ("item-edit", vec!["read", "update"]),
            ("items", vec!["list", "create"])
        ]
    );
}

/// Adds a summary of the job's items (ADR-0036) to the items page, its tile linking to `slug`.
fn add_summary(fixture: &Fixture, slug: &str) {
    fixture.edit_json(ITEMS_PAGE, |t| {
        t["data"]["glance"] = json!({ "query": {
            "collection": "items",
            "where": { "jobId": { "bind": "slot.jobId" } },
            "aggregate": { "count": { "op": "count" } }
        } });
        t["root"]["children"].as_array_mut().unwrap().push(json!({
            "type": "summary",
            "source": "glance",
            "tiles": [{ "measure": "count", "label": "Items", "link": { "label": "Edit", "page": slug } }]
        }));
    });
    fixture.refresh_digests();
}

#[test]
fn a_summary_tile_may_link_to_a_page_of_the_feature() {
    let fixture = items_fixture();
    add_summary(&fixture, "item-edit");
    load(&fixture).unwrap();
}

/// Adds a board of the job's items by state (ADR-0038) to the items page, its cards linking to
/// `slug`, with a move from `ok` to `broken` when `moves`.
fn add_board(fixture: &Fixture, slug: &str, moves: bool) {
    fixture.edit_json(ITEMS_PAGE, |t| {
        let mut board = json!({
            "type": "board",
            "id": "states",
            "source": "list",
            "field": "state",
            "columns": [{ "value": "ok", "label": "OK" }, { "value": "broken", "label": "Broken" }],
            "title": { "bind": "item.body.name" },
            "links": [{ "label": "Edit", "page": slug, "context": { "recordId": { "bind": "item.id" } } }]
        });
        if moves {
            board["moves"] = json!([{ "from": ["ok"], "to": "broken" }]);
        }
        t["root"]["children"].as_array_mut().unwrap().push(board);
    });
    fixture.refresh_digests();
}

#[test]
fn a_board_with_moves_needs_the_transition_operation() {
    let fixture = items_fixture();
    add_board(&fixture, "item-edit", true);
    // Not granted `transition`: the page is loaded, but withheld for tenant A.
    let installations = load(&fixture).unwrap();
    let install = &installations.installations("tenant-a")[0];
    let (_, _, panel) = install
        .pages_on("custom.page")
        .find(|(id, _, _)| *id == "items")
        .unwrap();
    let ops: Vec<&str> = panel.operations["items"]
        .iter()
        .map(|op| op.name())
        .collect();
    assert_eq!(ops, ["list", "create", "transition"]);
    assert!(!install.operation_granted("items", eachform_protocol::RecordOperation::Transition));
}

#[test]
fn a_read_only_board_needs_only_the_list() {
    let fixture = items_fixture();
    add_board(&fixture, "item-edit", false);
    let installations = load(&fixture).unwrap();
    let install = &installations.installations("tenant-a")[0];
    let (_, _, panel) = install
        .pages_on("custom.page")
        .find(|(id, _, _)| *id == "items")
        .unwrap();
    let ops: Vec<&str> = panel.operations["items"]
        .iter()
        .map(|op| op.name())
        .collect();
    assert_eq!(ops, ["list", "create"]);
}

/// A panel a feature plan places on a host page: this job's records through the access class,
/// and a link to the feature's own page.
#[test]
fn a_slot_tree_lists_records_with_an_access_class_and_links_to_its_pages() {
    let fixture = items_fixture();
    fixture.edit_json(SLOT_TREE, |t| {
        t["data"]["list"] = json!({
            "query": { "collection": "items", "where": { "jobId": { "bind": "slot.jobId" } } }
        });
        let root = t["root"].take();
        t["root"] = json!({
            "type": "stack",
            "children": [root, { "type": "link", "label": "Items", "page": "items" }]
        });
    });
    fixture.refresh_digests();
    let installations = load(&fixture).unwrap();
    assert_eq!(installations.installations("tenant-a").len(), 1);
}

#[test]
fn page_only_constructs_and_unsafe_pages_are_refused() {
    type Edit = Box<dyn Fn(&Fixture)>;
    let cases: Vec<(&str, Edit, &str)> = vec![
        (
            "a slot tree listing a collection without an access class",
            Box::new(|f: &Fixture| {
                f.edit_json(SLOT_TREE, |t| {
                    t["data"]["list"] = json!({ "query": { "collection": "inspections" } });
                });
                f.refresh_digests();
            }),
            "data `list`: collection `inspections` has no access class; a slot lists records only through one",
        ),
        (
            "a slot tree linking to a page the feature does not have",
            Box::new(|f: &Fixture| {
                f.edit_json(SLOT_TREE, |t| {
                    let root = t["root"].take();
                    t["root"] = json!({
                        "type": "stack",
                        "children": [root, { "type": "link", "label": "Items", "page": "elsewhere" }]
                    });
                });
                f.refresh_digests();
            }),
            "link to `elsewhere`: not a page of this feature",
        ),
        (
            "a page tree with a button",
            Box::new(|f: &Fixture| {
                f.write_json(
                    ITEMS_PAGE,
                    &json!({
                        "protocol": 1,
                        "data": {},
                        "root": { "type": "button", "id": "go", "label": "Go", "action": "jobs.get", "input": {} }
                    }),
                );
                f.refresh_digests();
            }),
            "page `items`: button `go`: a page tree cannot have buttons",
        ),
        (
            "a page form that calls a host action",
            Box::new(|f: &Fixture| {
                f.edit_json(ITEMS_PAGE, |t| {
                    t["root"]["children"][1]["submit"] =
                        json!({ "thenAction": { "name": "jobs.recordInspection", "input": {} } });
                });
                f.refresh_digests();
            }),
            "page `items`: form `add`: a page form cannot trigger a host action",
        ),
        (
            "a collection without an access class",
            Box::new(|f: &Fixture| {
                f.edit_json(&format!("{BUNDLE}/storage.json"), |s| {
                    s["collections"]["items"]
                        .as_object_mut()
                        .unwrap()
                        .remove("access");
                });
                f.refresh_digests();
            }),
            "page `item-edit`: data `item`: collection `items` has no access class",
        ),
        (
            "a link to a page the feature does not have",
            Box::new(|f: &Fixture| {
                f.edit_json(ITEMS_PAGE, |t| {
                    t["root"]["children"][0]["item"]["page"] = json!("elsewhere");
                });
                f.refresh_digests();
            }),
            "page `items`: link to `elsewhere`: not a page of this feature on `custom.page`",
        ),
        (
            "a board card linking to a page the feature does not have",
            Box::new(|f: &Fixture| add_board(f, "elsewhere", false)),
            "page `items`: link to `elsewhere`: not a page of this feature on `custom.page`",
        ),
        (
            "a summary tile linking to a page the feature does not have",
            Box::new(|f: &Fixture| add_summary(f, "elsewhere")),
            "page `items`: link to `elsewhere`: not a page of this feature on `custom.page`",
        ),
        (
            "a create that does not set the anchor",
            Box::new(|f: &Fixture| {
                f.edit_json(ITEMS_PAGE, |t| {
                    t["root"]["children"][1]["submit"]["createRecord"] =
                        json!({ "collection": "items" });
                });
                f.refresh_digests();
            }),
            "anchor_missing at form.add",
        ),
        (
            "a query on a field that is not indexed",
            Box::new(|f: &Fixture| {
                f.edit_json(ITEMS_PAGE, |t| {
                    t["data"]["list"]["query"]["where"] = json!({ "name": "x" });
                });
                f.refresh_digests();
            }),
            "not_indexed at data.list.name",
        ),
        (
            "operations for a collection that is not granted",
            Box::new(|f: &Fixture| {
                set_tenant_a(f, &json!([]), Some(&json!({ "items": ["read"] })));
            }),
            "collectionOperations.items is not a granted collection",
        ),
    ];
    for (name, edit, expected) in cases {
        let fixture = items_fixture();
        edit(&fixture);
        let error = load(&fixture).expect_err(name);
        assert!(error.contains(expected), "{name}: {error}");
    }
}

#[test]
fn a_feature_cannot_name_another_features_collection() {
    // feature-b owns `notes` and is installed and granted for the same tenant; a page of
    // installation-compliance that queries `notes` is still refused: collections are per feature.
    let fixture = items_fixture();
    add_feature_b(&fixture);
    load(&fixture).unwrap();
    fixture.edit_json(ITEMS_PAGE, |t| {
        t["data"]["list"]["query"]["collection"] = json!("notes");
    });
    fixture.refresh_digests();
    let error = load(&fixture).unwrap_err();
    assert!(
        error.contains("page `items`: the tree does not fit the feature's storage: unknown_collection at data.list"),
        "{error}"
    );

    // Granting feature-b's collection to installation-compliance is refused as well.
    let fixture = items_fixture();
    add_feature_b(&fixture);
    set_tenant_a(&fixture, &json!(["items", "notes"]), None);
    let error = load(&fixture).unwrap_err();
    assert!(
        error.contains(
            "collection `notes` is not declared by the `installation-compliance` feature's storage"
        ),
        "{error}"
    );
}

#[tokio::test]
async fn record_pages_resolve_with_substituted_queries_and_creates() {
    let server = Server::start(items_fixture()).await;
    let page = server
        .post_ok(
            PAGE,
            &page_request("tenant-a", "items", &json!({ "jobId": "job_1" })),
        )
        .await;
    let panel = &page["page"]["panel"];
    assert_eq!(
        panel["data"],
        json!({ "list": { "query": { "collection": "items", "where": { "jobId": "job_1" }, "limit": 20 } } })
    );
    assert_eq!(
        panel["forms"],
        json!({ "add": { "createRecord": { "collection": "items", "set": { "jobId": "job_1" } } } })
    );
    assert_eq!(
        panel["collections"]["items"]["access"],
        json!({ "class": "job-anchored", "anchor": "jobId" })
    );

    let page = server
        .post_ok(
            PAGE,
            &page_request("tenant-a", "item-edit", &json!({ "recordId": "rec_1" })),
        )
        .await;
    let panel = &page["page"]["panel"];
    assert_eq!(
        panel["data"],
        json!({ "item": { "record": { "collection": "items", "id": "rec_1" } } })
    );
    assert_eq!(
        panel["forms"],
        json!({ "edit": { "saveRecord": { "collection": "items", "id": "rec_1" } } })
    );
    server.stop().await;
}

#[tokio::test]
async fn pages_without_their_context_or_operations_are_not_found() {
    let not_found = json!({ "generation": support::GENERATION, "traceId": support::TRACE_ID });

    // No anchor in the route context: the query and the create cannot be substituted.
    let server = Server::start(items_fixture()).await;
    for (slug, context) in [
        ("items", json!({})),
        ("item-edit", json!({ "jobId": "job_1" })),
    ] {
        let page = server
            .post_ok(PAGE, &page_request("tenant-a", slug, &context))
            .await;
        assert_eq!(page, not_found, "{slug}");
    }
    server.stop().await;

    // Only `read` and `list` granted: the page that creates and the page that updates are
    // withheld; so is every page of a tenant without the collection.
    let fixture = items_fixture();
    set_tenant_a(
        &fixture,
        &json!(["items"]),
        Some(&json!({ "items": ["list", "read"] })),
    );
    let server = Server::start(fixture).await;
    for (tenant, slug, context) in [
        ("tenant-a", "items", json!({ "jobId": "job_1" })),
        ("tenant-a", "item-edit", json!({ "recordId": "rec_1" })),
        ("tenant-c", "items", json!({ "jobId": "job_1" })),
        ("tenant-b", "items", json!({ "jobId": "job_1" })),
    ] {
        let page = server
            .post_ok(PAGE, &page_request(tenant, slug, &context))
            .await;
        assert_eq!(page, not_found, "{tenant} {slug}");
    }
    server.stop().await;

    // The collection granted without operations: nothing is served.
    let fixture = items_fixture();
    set_tenant_a(&fixture, &json!(["items"]), None);
    let server = Server::start(fixture).await;
    let page = server
        .post_ok(
            PAGE,
            &page_request("tenant-a", "items", &json!({ "jobId": "job_1" })),
        )
        .await;
    assert_eq!(page, not_found);
    server.stop().await;
}
