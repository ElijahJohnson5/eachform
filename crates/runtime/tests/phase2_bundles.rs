//! Phase 2 bundles (P2-C): feature storage declarations, record sources, forms and action
//! triggers. Loading refuses every inconsistency; `resolve-slot` includes records, forms and
//! actions, withholds a panel whose actions the installation is not granted, and leaves other
//! tenants exactly as they were.
#![allow(
    clippy::expect_used,
    clippy::panic,
    clippy::unwrap_used,
    reason = "integration tests; clippy.toml's allow-*-in-tests only covers #[test] fns"
)]

mod support;

use std::sync::OnceLock;

use eachform_protocol::{SlotResolution, TreeTrigger, decode};
use eachform_runtime::installations::Installations;
use eachform_runtime::sandbox::SandboxEngine;
use serde_json::{Value, json};
use support::{BUNDLE, Fixture, Server};

fn engine() -> &'static SandboxEngine {
    static ENGINE: OnceLock<SandboxEngine> = OnceLock::new();
    ENGINE.get_or_init(|| SandboxEngine::new(support::engine_config()).expect("engine"))
}

const MANIFEST: &str = "features/installation-compliance/manifest.json";
const PANEL: &str = "features/installation-compliance/ui/inspection-panel.json";
const STORAGE: &str = "features/installation-compliance/storage.json";

/// `/root/children/2`: the form in the Phase 2 fixture tree.
fn form(tree: &mut Value) -> &mut Value {
    &mut tree["root"]["children"][2]
}

/// `/root/children/3`: the button.
fn button(tree: &mut Value) -> &mut Value {
    &mut tree["root"]["children"][3]
}

#[test]
fn the_phase2_fixture_loads() {
    let fixture = Fixture::phase2();
    let installations = Installations::load(&fixture.config_path(), engine()).unwrap();
    let install = &installations.installations("tenant-a")[0];
    assert!(install.collection_granted("inspections"));
    assert!(!install.collection_granted("drafts"));
    let panel = install.panel("job.details.sidebar").unwrap();
    let triggers = panel.tree.triggers();
    assert!(matches!(
        triggers[0],
        TreeTrigger::Form {
            id: "inspection",
            ..
        }
    ));
    assert!(matches!(
        triggers[1],
        TreeTrigger::Button {
            id: "mark-inspected",
            ..
        }
    ));
    assert_eq!(triggers.len(), 2);
    assert_eq!(
        panel.actions.keys().collect::<Vec<_>>(),
        ["jobs.recordInspection"]
    );
    assert_eq!(
        panel.collections.keys().collect::<Vec<_>>(),
        ["inspections"]
    );
    // The guard still loads next to the UI.
    assert_eq!(
        installations
            .guards("tenant-a", "job.beforeComplete", "1.0.0")
            .len(),
        1
    );
}

#[test]
fn inconsistent_phase2_bundles_are_refused() {
    type Edit = Box<dyn Fn(&Fixture)>;
    // Edits a bundle file, then re-pins every digest (the inconsistency is the content).
    let edit = |path: &'static str, change: fn(&mut Value)| -> Edit {
        Box::new(move |f: &Fixture| {
            f.edit_json(path, change);
            f.refresh_digests();
        })
    };
    let cases: Vec<(&str, Edit, &str)> = vec![
        (
            "storage digest mismatch",
            Box::new(|f: &Fixture| {
                f.edit_json(STORAGE, |s| {
                    s["collections"]["inspections"]["version"] = json!(2);
                });
            }),
            "storage: `storage.json` does not match its manifest digest",
        ),
        (
            "storage not a feature-storage document",
            edit(STORAGE, |s| s["collections"]["Bad-Name"] = json!({})),
            "storage `storage.json`: schema: /collections/Bad-Name",
        ),
        (
            "index on a non-scalar field",
            edit(STORAGE, |s| {
                s["collections"]["inspections"]["record"]["properties"]["tags"] =
                    json!({ "type": "array" });
                s["collections"]["inspections"]["indexes"] = json!(["tags"]);
            }),
            "storage `storage.json`: schema: /collections/inspections/record/properties/tags",
        ),
        // WP-P2R finding 1: no regular-expression keyword in a record schema, at any depth.
        (
            "string field with a pattern",
            edit(STORAGE, |s| {
                s["collections"]["inspections"]["record"]["properties"]["notes"]["pattern"] =
                    json!("^(a+)+$");
            }),
            "storage `storage.json`: schema: /collections/inspections/record/properties/notes",
        ),
        (
            "array item with a pattern",
            edit(STORAGE, |s| {
                s["collections"]["inspections"]["record"]["properties"]["tags"] = json!({ "type": "array", "items": { "type": "string", "pattern": "(x+x+)+y" } });
            }),
            "storage `storage.json`: schema: /collections/inspections/record/properties/tags",
        ),
        (
            "string field with a format",
            edit(STORAGE, |s| {
                s["collections"]["inspections"]["record"]["properties"]["notes"]["format"] =
                    json!("email");
            }),
            "storage `storage.json`: schema: /collections/inspections/record/properties/notes",
        ),
        (
            "record with propertyNames",
            edit(STORAGE, |s| {
                s["collections"]["inspections"]["record"]["propertyNames"] =
                    json!({ "pattern": "^(a+)+$" });
            }),
            "storage `storage.json`: schema: /collections/inspections/record",
        ),
        (
            "collection grant the feature does not declare",
            edit("eachform.local.json", |c| {
                c["installations"][0]["collections"] = json!(["inspections", "payroll"]);
            }),
            "installations[0] (tenant `tenant-a`): collection `payroll` is not declared by the `installation-compliance` feature's storage",
        ),
        (
            "collection grant without any storage",
            Box::new(|f: &Fixture| {
                f.edit_json(MANIFEST, |m| {
                    m.as_object_mut().unwrap().remove("storage");
                });
                f.write_json(
                    PANEL,
                    &json!({ "protocol": 1, "data": {}, "root": { "type": "text", "value": "Inspections" } }),
                );
                f.refresh_digests();
            }),
            "collection `inspections` is not declared by the `installation-compliance` feature's storage",
        ),
        (
            "record source on an undeclared collection",
            edit(PANEL, |t| {
                t["data"]["draft"] = json!({ "record": { "collection": "drafts", "id": "fixed" } });
            }),
            "the tree does not fit the feature's storage: unknown_collection at data.draft",
        ),
        (
            "record source without any storage",
            edit(MANIFEST, |m| {
                m.as_object_mut().unwrap().remove("storage");
            }),
            "the tree reads or saves records, but the manifest declares no storage",
        ),
        (
            "saveRecord on an undeclared collection",
            edit(PANEL, |t| {
                t["data"]["inspection"]["record"]["collection"] = json!("drafts");
                form(t)["submit"]["saveRecord"]["collection"] = json!("drafts");
            }),
            "unknown_collection at data.inspection; unknown_collection at form.inspection",
        ),
        (
            "form field missing from the record schema",
            edit(PANEL, |t| {
                form(t)["children"][2]["name"] = json!("remarks");
            }),
            "unknown_field at form.inspection.remarks",
        ),
        (
            "checkbox on a string property",
            edit(STORAGE, |s| {
                s["collections"]["inspections"]["record"]["properties"]["photos"] =
                    json!({ "type": "string" });
            }),
            "field_type_mismatch at form.inspection.photos",
        ),
        (
            "text input longer than the property",
            edit(PANEL, |t| form(t)["children"][2]["maxLength"] = json!(500)),
            "",
        ),
        (
            "text input on a shorter property",
            edit(STORAGE, |s| {
                s["collections"]["inspections"]["record"]["properties"]["notes"]["maxLength"] =
                    json!(100);
            }),
            "text input `notes` allows 200 characters, the property at most 100",
        ),
        (
            "text input on an enumerated property",
            edit(PANEL, |t| {
                form(t)["children"][3] = json!({
                    "type": "input", "name": "result", "label": "Result", "inputType": "text"
                });
            }),
            "text input `result` edits an enumerated property; use a select",
        ),
        (
            "text input without maxLength on a shorter property",
            Box::new(|f: &Fixture| {
                f.edit_json(PANEL, |t| {
                    form(t)["children"][2]
                        .as_object_mut()
                        .unwrap()
                        .remove("maxLength");
                });
                f.edit_json(STORAGE, |s| {
                    s["collections"]["inspections"]["record"]["properties"]["notes"]["maxLength"] =
                        json!(200);
                });
                f.refresh_digests();
            }),
            "text input `notes` allows 500 characters, the property at most 200",
        ),
        (
            "text area on a shorter property",
            edit(PANEL, |t| {
                form(t)["children"][2] = json!({
                    "type": "textArea", "name": "notes", "label": "Notes", "maxLength": 1000
                });
            }),
            "text area `notes` allows 1000 characters, the property at most 500",
        ),
        (
            "text area without maxLength on a shorter property",
            edit(PANEL, |t| {
                form(t)["children"][2] = json!({
                    "type": "textArea", "name": "notes", "label": "Notes"
                });
            }),
            "text area `notes` allows 2000 characters, the property at most 500",
        ),
        (
            "text area within the property",
            edit(PANEL, |t| {
                form(t)["children"][2] = json!({
                    "type": "textArea", "name": "notes", "label": "Notes", "maxLength": 200
                });
            }),
            "",
        ),
        (
            "select option outside the enum",
            edit(PANEL, |t| {
                form(t)["children"][3]["options"][1]["value"] = json!("skipped");
            }),
            "option_not_allowed at form.inspection.result",
        ),
        (
            "required property without a field",
            edit(PANEL, |t| {
                form(t)["children"].as_array_mut().unwrap().remove(1);
                form(t)["submit"]["thenAction"]["input"]["complete"] = json!(true);
            }),
            "required_field_missing at form.inspection.wiring",
        ),
        (
            "thenAction not in requires.actions",
            edit(MANIFEST, |m| m["requires"]["actions"] = json!({})),
            "form `inspection` thenAction: action `jobs.recordInspection` is not in requires.actions",
        ),
        (
            "button action not in requires.actions",
            edit(PANEL, |t| button(t)["action"] = json!("jobs.approve")),
            "button `mark-inspected`: action `jobs.approve` is not in requires.actions",
        ),
        (
            "action required but not declared by the contract",
            edit(MANIFEST, |m| {
                m["requires"]["actions"]["jobs.approve"] = json!("^1.0.0");
            }),
            "requires.actions.jobs.approve: not in the contract",
        ),
        (
            "action permission the manifest does not request",
            Box::new(|f: &Fixture| {
                f.edit_json(MANIFEST, |m| m["permissions"] = json!(["jobs.read"]));
                f.edit_json("eachform.local.json", |c| {
                    for installation in c["installations"].as_array_mut().unwrap() {
                        installation["grants"] = json!([]);
                    }
                });
                f.refresh_digests();
            }),
            "action `jobs.recordInspection` needs permission `inspections.write`, which the manifest does not request",
        ),
        (
            "action input field outside its schema",
            edit(PANEL, |t| button(t)["input"]["force"] = json!(true)),
            "button `mark-inspected`: action `jobs.recordInspection` input field `force` is not in its input schema",
        ),
        (
            "action input missing a required field",
            edit(PANEL, |t| {
                form(t)["submit"]["thenAction"]["input"]
                    .as_object_mut()
                    .unwrap()
                    .remove("complete");
            }),
            "action `jobs.recordInspection` input does not set required field `complete`",
        ),
        (
            "form binding to a field the form lacks",
            edit(PANEL, |t| {
                form(t)["submit"]["thenAction"]["input"]["complete"] =
                    json!({ "bind": "form.done" });
            }),
            "semantic: form `inspection` binds `form.done`, which is not one of its fields",
        ),
        (
            "field outside a form",
            edit(PANEL, |t| {
                let field = form(t)["children"][0].clone();
                t["root"]["children"].as_array_mut().unwrap().push(field);
            }),
            "semantic: field `photos` is outside a form",
        ),
        (
            "unknown node type",
            edit(PANEL, |t| {
                t["root"]["children"]
                    .as_array_mut()
                    .unwrap()
                    .push(json!({ "type": "iframe", "src": "https://example.com" }));
            }),
            "ui `job.details.sidebar`: schema: /root",
        ),
    ];
    let mut failures = Vec::new();
    for (label, edit, expected) in cases {
        let fixture = Fixture::phase2();
        edit(&fixture);
        let result = Installations::load(&fixture.config_path(), engine());
        // An empty expectation marks a change that must still load.
        match (result, expected.is_empty()) {
            (Ok(_), true) => {}
            (Ok(_), false) => failures.push(format!("{label}: accepted")),
            (Err(error), true) => failures.push(format!("{label}: refused: {error}")),
            (Err(error), false) if error.to_string().contains(expected) => {}
            (Err(error), false) => {
                failures.push(format!("{label}: expected `{expected}`, got `{error}`"));
            }
        }
    }
    assert!(failures.is_empty(), "{failures:#?}");
}

#[test]
fn the_binary_refuses_to_start_on_an_inconsistent_phase2_bundle() {
    let fixture = Fixture::phase2();
    fixture.edit_json(PANEL, |t| {
        t["data"]["inspection"]["record"]["collection"] = json!("drafts");
        form(t)["submit"]["saveRecord"]["collection"] = json!("drafts");
    });
    fixture.refresh_digests();
    let output = std::process::Command::new(env!("CARGO_BIN_EXE_eachform-runtime"))
        .args(["serve", "--listen", "127.0.0.1:0", "--config"])
        .arg(fixture.config_path())
        .env("EACHFORM_RUNTIME_KEYS", support::keys_spec())
        .output()
        .unwrap();
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("refusing to start"), "{stderr}");
    assert!(stderr.contains("unknown_collection"), "{stderr}");
}

#[tokio::test]
async fn a_reload_onto_an_inconsistent_phase2_bundle_is_refused() {
    let server = Server::start(Fixture::phase2()).await;
    server
        .fixture
        .edit_json(PANEL, |t| button(t)["action"] = json!("jobs.approve"));
    server
        .fixture
        .edit_json("eachform.local.json", |c| c["generation"] = json!(8));
    server.fixture.refresh_digests();
    let error = server.reload().await.unwrap_err();
    assert!(error.contains("jobs.approve"), "{error}");
    server.stop().await;
}

/// A signed `resolve-slot` whose 200 body carries a valid MAC, decoded as the protocol's
/// `slot-resolution` (all four stages, so every member matches its tree).
async fn resolve(server: &Server, tenant: &str, slot_context: &Value) -> (SlotResolution, Value) {
    let body = support::slot_request(tenant, slot_context);
    let (signing, reply) = server.post_signed("/v1/resolve-slot", &body).await;
    assert_eq!(reply.status, 200, "{}", reply.text());
    assert!(
        support::response_mac_valid(&signing, &reply),
        "response MAC"
    );
    let resolution: SlotResolution = decode(&reply.body).unwrap();
    assert_eq!(resolution.generation, support::GENERATION);
    (resolution, reply.json())
}

#[tokio::test]
async fn resolutions_include_records_forms_and_granted_actions() {
    let server = Server::start(Fixture::phase2()).await;
    let (resolution, body) = resolve(&server, "tenant-a", &json!({ "jobId": "job_123" })).await;
    assert_eq!(resolution.panels.len(), 1);
    let panel = &body["panels"][0];
    assert_eq!(panel["panelId"], "inspection-panel");
    assert_eq!(
        panel["data"],
        json!({
            "job": { "resource": "jobs.get", "input": { "jobId": "job_123" } },
            "inspection": { "record": { "collection": "inspections", "id": "job_123" } }
        })
    );
    assert_eq!(
        panel["forms"],
        json!({
            "inspection": {
                "saveRecord": { "collection": "inspections", "id": "job_123" },
                "thenAction": "jobs.recordInspection"
            }
        })
    );
    assert_eq!(
        panel["actions"],
        json!({ "jobs.recordInspection": { "version": "1.0.0" } })
    );
    let storage = server.fixture.json(&format!("{BUNDLE}/storage.json"));
    assert_eq!(
        panel["collections"]["inspections"],
        storage["collections"]["inspections"]
    );
    // The tree is served as loaded: bindings stay bindings for the SDK and the renderer.
    let tree = server.fixture.json(PANEL);
    assert_eq!(panel["tree"], tree);
    server.stop().await;
}

#[tokio::test]
async fn panels_are_withheld_without_action_grants_or_with_an_invalid_record_id() {
    let server = Server::start(Fixture::phase2()).await;
    // Tenant D may read jobs but is not granted `inspections.write`, which the form's
    // thenAction and the button need.
    let (resolution, _) = resolve(&server, "tenant-d", &json!({ "jobId": "job_123" })).await;
    assert!(resolution.panels.is_empty());
    // Tenant C has no grants at all (Phase 1 rule: the slot permission).
    let (resolution, _) = resolve(&server, "tenant-c", &json!({ "jobId": "job_123" })).await;
    assert!(resolution.panels.is_empty());
    // A slot context that substitutes into an invalid record id withholds the panel (it would
    // be a valid resource input).
    let (resolution, _) = resolve(&server, "tenant-a", &json!({ "jobId": "job/../x" })).await;
    assert!(resolution.panels.is_empty());
    let (resolution, _) = resolve(&server, "tenant-a", &json!({ "jobId": "j".repeat(65) })).await;
    assert!(resolution.panels.is_empty());
    server.stop().await;
}

#[tokio::test]
async fn tenant_b_is_unaffected_by_phase2_bundles() {
    let server = Server::start(Fixture::phase2()).await;
    // No installation: no panels, in exactly the Phase 1 shape.
    let body = server
        .post_ok(
            "/v1/resolve-slot",
            &support::slot_request("tenant-b", &json!({ "jobId": "job_123" })),
        )
        .await;
    assert_eq!(body["panels"], json!([]));
    // Its guarded operations run the host's logic alone; tenant A's guard still denies.
    let denied = support::denied_input();
    let outcome = server
        .post_ok(
            "/v1/evaluate-guard",
            &support::envelope("tenant-b", &denied),
        )
        .await;
    assert_eq!(outcome["outcome"], "allowed");
    let outcome = server
        .post_ok(
            "/v1/evaluate-guard",
            &support::envelope("tenant-a", &denied),
        )
        .await;
    assert_eq!(outcome["outcome"], "denied");
    server.stop().await;
}

#[tokio::test]
async fn phase1_panels_keep_the_phase1_resolution_shape() {
    // The Phase 1 fixture: `post_ok` decodes the body as the protocol's `slot-resolution`, so
    // no Phase 2 member may appear.
    let server = Server::start(Fixture::new()).await;
    let body = server
        .post_ok(
            "/v1/resolve-slot",
            &support::slot_request("tenant-a", &json!({ "jobId": "job_123" })),
        )
        .await;
    let panel = body["panels"][0].as_object().unwrap();
    let mut keys: Vec<&str> = panel.keys().map(String::as_str).collect();
    keys.sort_unstable();
    assert_eq!(keys, ["data", "feature", "panelId", "tree"]);
    // Resource calls only, and the tree exactly as loaded.
    assert_eq!(
        panel["data"],
        json!({ "job": { "resource": "jobs.get", "input": { "jobId": "job_123" } } })
    );
    assert_eq!(
        panel["tree"],
        server
            .fixture
            .json("features/installation-compliance/ui/inspection-panel.json")
    );
    server.stop().await;
}

/// The static e2e fixture (`tests/fixtures/phase2-local`) loads with its committed digests and
/// config pins, and serves the canonical Phase 2 panel: record read, collection, form and both
/// actions for tenant A, nothing for tenant D (no action grants) or tenant B (not installed).
#[tokio::test]
async fn the_static_phase2_fixture_serves_the_canonical_panel() {
    let fixture = Fixture::phase2_local();
    let config = fixture.json("eachform.local.json");
    assert!(config["contractDigest"].is_string());
    assert!(config["features"]["installation-compliance"]["manifestDigest"].is_string());
    let server = Server::start(fixture).await;
    let request = |tenant: &str| support::slot_request(tenant, &json!({ "jobId": "job_123" }));
    let body = server
        .post_ok("/v1/resolve-slot", &request("tenant-a"))
        .await;
    assert_eq!(body["generation"], 1);
    let panel = &body["panels"][0];
    assert_eq!(panel["feature"], "installation-compliance");
    assert_eq!(panel["panelId"], "inspection-panel");
    assert_eq!(
        panel["data"]["inspection"],
        json!({ "record": { "collection": "inspections", "id": "job_123" } })
    );
    assert_eq!(
        panel["forms"],
        json!({
            "inspection": {
                "saveRecord": { "collection": "inspections", "id": "job_123" },
                "thenAction": "jobs.recordInspection"
            }
        })
    );
    assert_eq!(
        panel["actions"],
        json!({
            "jobs.recordInspection": { "version": "1.0.0" },
            "jobs.requestApproval": { "version": "1.0.0" }
        })
    );
    let declared = server
        .fixture
        .json("features/installation-compliance/storage.json");
    assert_eq!(
        panel["collections"]["inspections"],
        declared["collections"]["inspections"]
    );
    for tenant in ["tenant-b", "tenant-d"] {
        let body = server.post_ok("/v1/resolve-slot", &request(tenant)).await;
        assert_eq!(body["panels"], json!([]), "{tenant}");
    }
    // A slot value that is not a record id withholds the panel.
    let invalid = support::slot_request("tenant-a", &json!({ "jobId": "job 123" }));
    let body = server.post_ok("/v1/resolve-slot", &invalid).await;
    assert_eq!(body["panels"], json!([]));
    server.stop().await;
}
