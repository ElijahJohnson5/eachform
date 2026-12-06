//! Replaceable regions (ADR-0031): a feature's tree in a region slot is the tenant's layout of
//! that region. It may place the region's host blocks and read its own records through access
//! classes, never write; layouts appear in regions only; one feature per tenant replaces a
//! region.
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
use support::{APP_ID, BUNDLE, Fixture, Server, TRACE_ID, denied_input, envelope};

fn engine() -> &'static SandboxEngine {
    static ENGINE: OnceLock<SandboxEngine> = OnceLock::new();
    ENGINE.get_or_init(|| SandboxEngine::new(support::engine_config()).expect("engine"))
}

const MANIFEST: &str = "features/installation-compliance/manifest.json";
const REGION_TREE: &str = "features/installation-compliance/regions/job-details-main.json";
const SLOT_TREE: &str = "features/installation-compliance/ui/inspection-panel.json";
const REGION: &str = "job.details.main";

/// Checklist first with the job's equipment beside it, then the photos; the summary hidden.
fn layout() -> Value {
    json!({
        "protocol": 1,
        "data": {
            "equipment": {
                "query": { "collection": "equipment", "where": { "jobId": { "bind": "slot.jobId" } } }
            }
        },
        "root": {
            "type": "stack",
            "children": [
                {
                    "type": "columns",
                    "children": [
                        { "type": "hostBlock", "block": "jobChecklist" },
                        {
                            "type": "list",
                            "items": { "bind": "data.equipment.items" },
                            "item": { "type": "text", "value": { "bind": "item.body.serial" } }
                        }
                    ]
                },
                { "type": "hostBlock", "block": "jobPhotos" }
            ]
        }
    })
}

fn storage(access: bool) -> Value {
    let mut collection = json!({
        "version": 1,
        "record": {
            "type": "object",
            "additionalProperties": false,
            "required": ["jobId", "serial"],
            "properties": {
                "jobId": { "type": "string", "maxLength": 128 },
                "serial": { "type": "string", "maxLength": 64 }
            }
        },
        "indexes": ["jobId"],
        "maxRecordBytes": 4096,
        "maxRecordsPerTenant": 1000
    });
    if access {
        collection["access"] = json!({ "class": "job-anchored", "anchor": "jobId" });
    }
    json!({ "protocol": 1, "collections": { "equipment": collection } })
}

/// The test installation plus the `job.details.main` region (blocks `jobSummary`,
/// `jobChecklist`, `jobPhotos`) and the feature's layout of it, reading its `equipment`.
fn region_fixture() -> Fixture {
    let fixture = Fixture::new();
    fixture.edit_json("contract.json", |contract| {
        for (name, description) in [
            ("jobSummary", "The job's summary card."),
            ("jobChecklist", "The inspection checklist."),
            ("jobPhotos", "Photos taken on site."),
        ] {
            contract["components"][name] =
                json!({ "version": "1.0.0", "description": description, "props": "JobRef" });
        }
        contract["slots"][REGION] = json!({
            "version": "1.0.0",
            "description": "Main column of the job page.",
            "context": "JobRef",
            "permissions": ["jobs.read"],
            "region": { "modes": ["replace"], "blocks": ["jobSummary", "jobChecklist", "jobPhotos"] }
        });
    });
    fixture.write_json(&format!("{BUNDLE}/storage.json"), &storage(true));
    fixture.write_json(REGION_TREE, &layout());
    fixture.edit_json(MANIFEST, |manifest| {
        manifest["requires"]["slots"][REGION] = json!("^1.0.0");
        manifest["requires"]["components"] =
            json!({ "jobChecklist": "^1.0.0", "jobPhotos": "^1.0.0" });
        manifest["storage"] = json!({ "path": "storage.json", "digest": "" });
        manifest["ui"][REGION] = json!({ "path": "regions/job-details-main.json", "digest": "" });
    });
    fixture.refresh_digests();
    fixture.edit_json("eachform.local.json", |config| {
        let install = config["installations"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .find(|install| install["tenantId"] == "tenant-a")
            .unwrap();
        install["collections"] = json!(["equipment"]);
        install["collectionOperations"] = json!({ "equipment": ["list", "read"] });
    });
    fixture
}

fn load(fixture: &Fixture) -> Result<Installations, String> {
    Installations::load(&fixture.config_path(), engine()).map_err(|e| e.to_string())
}

fn region_request(tenant: &str) -> Vec<u8> {
    serde_json::to_vec(&json!({
        "protocol": 1,
        "slot": REGION,
        "slotVersion": "1.0.0",
        "context": {
            "appId": APP_ID,
            "environment": "development",
            "tenantId": tenant,
            "actor": { "id": "user_123", "roles": ["technician"] },
            "traceId": TRACE_ID
        },
        "slotContext": { "jobId": "job-1" }
    }))
    .unwrap()
}

#[tokio::test]
async fn a_region_layout_loads_and_resolves_with_its_query() {
    let server = Server::start(region_fixture()).await;
    let body = server
        .post_ok("/v1/resolve-slot", &region_request("tenant-a"))
        .await;
    let panels = body["panels"].as_array().unwrap();
    assert_eq!(panels.len(), 1, "{body}");
    let tree = &panels[0]["tree"];
    assert_eq!(tree["root"]["children"][0]["type"], "columns");
    assert_eq!(tree["root"]["children"][1]["block"], "jobPhotos");
    assert_eq!(
        panels[0]["data"]["equipment"]["query"]["where"]["jobId"], "job-1",
        "the slot binding is substituted like a page query's"
    );
    // Tenant C has the feature but not the collection: the region panel is withheld.
    let body = server
        .post_ok("/v1/resolve-slot", &region_request("tenant-c"))
        .await;
    assert_eq!(body["panels"], json!([]));
    server.stop().await;
}

/// One feature lays out the region and guards completion (a plan with a layout and guards builds
/// into such a bundle): both take effect for the tenant, and a tenant without the feature gets
/// neither.
#[tokio::test]
async fn a_guarded_feature_lays_out_the_region_and_its_guard_runs() {
    let fixture = region_fixture();
    let manifest = fixture.json(MANIFEST);
    assert!(
        manifest["logic"]["job.beforeComplete"].is_object(),
        "{manifest}"
    );
    let server = Server::start(fixture).await;
    let layout = server
        .post_ok("/v1/resolve-slot", &region_request("tenant-a"))
        .await;
    assert_eq!(
        layout["panels"][0]["tree"]["root"]["children"][0]["type"], "columns",
        "{layout}"
    );
    let outcome = server
        .post_ok("/v1/evaluate-guard", &envelope("tenant-a", &denied_input()))
        .await;
    assert_eq!(outcome["outcome"], "denied", "{outcome}");

    let layout = server
        .post_ok("/v1/resolve-slot", &region_request("tenant-b"))
        .await;
    assert_eq!(layout["panels"], json!([]));
    let outcome = server
        .post_ok("/v1/evaluate-guard", &envelope("tenant-b", &denied_input()))
        .await;
    assert_eq!(outcome["outcome"], "allowed", "{outcome}");
    server.stop().await;
}

#[test]
fn unsafe_or_misplaced_layouts_are_refused() {
    type Edit = Box<dyn Fn(&Fixture)>;
    let edit_layout = |edit: fn(&mut Value)| -> Edit {
        Box::new(move |f: &Fixture| {
            f.edit_json(REGION_TREE, edit);
            f.refresh_digests();
        })
    };
    let cases: Vec<(&str, Edit, &str)> = vec![
        (
            "a block the region does not offer",
            edit_layout(|t| t["root"]["children"][1]["block"] = json!("jobNotes")),
            "host block `jobNotes` is not one of the blocks region `job.details.main` offers",
        ),
        (
            "a block missing from requires.components",
            edit_layout(|t| t["root"]["children"][1]["block"] = json!("jobSummary")),
            "host block `jobSummary` is not in requires.components",
        ),
        (
            "a form in a region",
            edit_layout(|t| {
                t["root"]["children"][1] = json!({
                    "type": "form",
                    "id": "add",
                    "submit": { "createRecord": { "collection": "equipment", "set": { "jobId": { "bind": "slot.jobId" } } } },
                    "children": [{ "type": "input", "inputType": "text", "name": "serial", "label": "Serial", "maxLength": 64 }]
                });
            }),
            "form `add`: a region layout shows and never writes (no forms)",
        ),
        (
            "a link in a region",
            edit_layout(|t| {
                t["root"]["children"][1] =
                    json!({ "type": "link", "label": "More", "page": "items", "context": {} });
            }),
            "a region layout has no links",
        ),
        (
            "a layout in an ordinary slot",
            Box::new(|f: &Fixture| {
                f.write_json(
                    SLOT_TREE,
                    &json!({
                        "protocol": 1,
                        "data": {},
        "root": { "type": "stack", "children": [{ "type": "hostBlock", "block": "jobPhotos" }] }
                    }),
                );
                f.refresh_digests();
            }),
            "`job.details.sidebar` is not a replaceable region",
        ),
        (
            "a query of a collection without an access class",
            Box::new(|f: &Fixture| {
                f.write_json(&format!("{BUNDLE}/storage.json"), &storage(false));
                f.refresh_digests();
            }),
            "collection `equipment` has no access class; a region reads records only through one",
        ),
    ];
    for (name, edit, expected) in cases {
        let fixture = region_fixture();
        edit(&fixture);
        let error = load(&fixture).expect_err(name);
        assert!(error.contains(expected), "{name}: {error}");
    }
}

#[test]
fn a_region_has_one_replacement_per_tenant() {
    let fixture = region_fixture();
    let tree = serde_json::to_vec_pretty(&json!({
        "protocol": 1,
        "data": {},
        "root": { "type": "stack", "children": [{ "type": "hostBlock", "block": "jobPhotos" }] }
    }))
    .unwrap();
    fixture.write("features/feature-b/regions/job-details-main.json", &tree);
    let digest = eachform_protocol::digest_bytes(&tree).as_str().to_owned();
    fixture.write_json(
        "features/feature-b/manifest.json",
        &json!({
            "protocol": 1,
            "id": "feature-b",
            "version": "1.0.0",
            "description": "A second layout of the same region.",
            "requires": {
                "slots": { REGION: "^1.0.0" }, "resources": {}, "actions": {}, "hooks": {},
                "components": { "jobPhotos": "^1.0.0" }
            },
            "permissions": ["jobs.read"],
            "ui": { REGION: { "path": "regions/job-details-main.json", "digest": digest } },
            "logic": {}
        }),
    );
    fixture.edit_json("eachform.local.json", |config| {
        config["features"]["feature-b"] = json!({ "bundle": "features/feature-b" });
        config["installations"].as_array_mut().unwrap().push(
            json!({ "tenantId": "tenant-c", "feature": "feature-b", "grants": ["jobs.read"] }),
        );
    });
    // Tenant C: installation-compliance and feature-b both replace the region.
    let error = load(&fixture).expect_err("two replacements");
    assert!(
        error.contains(
            "region `job.details.main` is replaced by both `feature-b` and `installation-compliance`"
        ),
        "{error}"
    );
}
