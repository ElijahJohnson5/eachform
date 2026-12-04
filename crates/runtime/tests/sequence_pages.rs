//! Action sequences on page forms (rule 14, ADR-0018): a page form's `steps` load with the
//! `transition` operation and their actions checked like a `thenAction`; the page is withheld
//! without the installation's `transition` grant; slot trees cannot run sequences; a resolved
//! page carries each step with its substituted record or action name.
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

const RESOLVE_PAGE: &str = "features/installation-compliance/pages/item-resolve.json";
const SLOT_TREE: &str = "features/installation-compliance/ui/inspection-panel.json";
const PAGE: &str = "/v1/resolve-page";

/// One item by the route's record id, and a form marking it broken, then recording an
/// inspection of its job.
fn resolve_tree() -> Value {
    json!({
        "protocol": 1,
        "data": { "item": { "record": { "collection": "items", "id": { "bind": "slot.recordId" } } } },
        "root": {
            "type": "form",
            "id": "resolve",
            "submit": {
                "steps": [
                    { "id": "mark", "transition": { "record": "item", "field": "state", "from": ["ok"], "to": "broken" } },
                    {
                        "id": "inspect",
                        "action": {
                            "name": "jobs.recordInspection",
                            "input": { "jobId": { "bind": "data.item.body.jobId" }, "complete": { "bind": "form.done" } }
                        }
                    }
                ]
            },
            "children": [{ "type": "checkbox", "name": "done", "label": "Done" }]
        }
    })
}

/// The phase 2 installation plus a `custom.page` surface, an anchored `items` collection and
/// the `item-resolve` page; tenant A is granted `items` with `operations`.
fn fixture(operations: &Value) -> Fixture {
    let fixture = Fixture::phase2();
    fixture.edit_json("contract.json", |contract| {
        contract["schemas"]["PageContext"] = json!({
            "type": "object",
            "additionalProperties": false,
            "properties": { "recordId": { "type": "string", "minLength": 1, "maxLength": 64 } }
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
    fixture.edit_json(&format!("{BUNDLE}/storage.json"), |storage| {
        storage["collections"]["items"] = json!({
            "version": 1,
            "record": {
                "type": "object",
                "additionalProperties": false,
                "required": ["jobId", "state"],
                "properties": {
                    "jobId": { "type": "string", "maxLength": 128 },
                    "state": { "type": "string", "enum": ["ok", "broken"] }
                }
            },
            "indexes": ["jobId"],
            "maxRecordBytes": 4096,
            "maxRecordsPerTenant": 1000,
            "access": { "class": "job-anchored", "anchor": "jobId" }
        });
    });
    fixture.write_json(RESOLVE_PAGE, &resolve_tree());
    fixture.edit_json(&format!("{BUNDLE}/manifest.json"), |manifest| {
        manifest["requires"]["pageSurfaces"] = json!({ "custom.page": "^1.0.0" });
        manifest["pages"] = json!({
            "item-resolve": {
                "surface": "custom.page",
                "slug": "item-resolve",
                "title": "Resolve item",
                "ui": { "path": "pages/item-resolve.json", "digest": "" }
            }
        });
    });
    fixture.edit_json("eachform.local.json", |config| {
        let tenant_a = &mut config["installations"][0];
        tenant_a["collections"] = json!(["inspections", "items"]);
        tenant_a["collectionOperations"] = json!({ "items": operations });
    });
    fixture.refresh_digests();
    fixture
}

fn load(fixture: &Fixture) -> Result<Installations, String> {
    Installations::load(&fixture.config_path(), engine()).map_err(|e| e.to_string())
}

#[test]
fn a_sequence_page_needs_read_and_transition_and_checks_its_actions() {
    let fixture = fixture(&json!(["read", "transition"]));
    let installations = load(&fixture).unwrap();
    let install = &installations.installations("tenant-a")[0];
    let (_, _, panel) = install.pages_on("custom.page").next().unwrap();
    let operations: Vec<&str> = panel.operations["items"]
        .iter()
        .map(|op| op.name())
        .collect();
    assert_eq!(operations, ["read", "transition"]);
    assert!(panel.actions.contains_key("jobs.recordInspection"));

    // An action step is checked like a thenAction: requested by the manifest.
    let fixture = self::fixture(&json!(["read", "transition"]));
    fixture.edit_json(RESOLVE_PAGE, |tree| {
        tree["root"]["submit"]["steps"][1]["action"]["name"] = json!("jobs.addNote");
    });
    fixture.refresh_digests();
    let error = load(&fixture).unwrap_err();
    assert!(
        error.contains(
            "form `resolve` step `inspect`: action `jobs.addNote` is not in requires.actions"
        ),
        "{error}"
    );
}

#[test]
fn a_slot_tree_cannot_run_an_action_sequence() {
    let fixture = fixture(&json!(["read", "transition"]));
    fixture.edit_json(SLOT_TREE, |tree| {
        tree["root"] = resolve_tree()["root"].clone();
        tree["data"]["item"] =
            json!({ "record": { "collection": "inspections", "id": { "bind": "slot.jobId" } } });
        tree["root"]["submit"]["steps"][0]["transition"] =
            json!({ "record": "item", "field": "result", "from": ["pass"], "to": "fail" });
    });
    fixture.refresh_digests();
    let error = load(&fixture).unwrap_err();
    assert!(
        error.contains("form `resolve`: a slot tree cannot run action sequences (pages only)"),
        "{error}"
    );
}

#[tokio::test]
async fn a_sequence_page_resolves_its_steps_and_is_withheld_without_transition() {
    let server = Server::start(fixture(&json!(["read", "transition"]))).await;
    let page = server
        .post_ok(
            PAGE,
            &page_request("tenant-a", "item-resolve", &json!({ "recordId": "rec_1" })),
        )
        .await;
    let panel = &page["page"]["panel"];
    assert_eq!(
        panel["forms"],
        json!({ "resolve": { "steps": [
            { "id": "mark", "transition": { "collection": "items", "id": "rec_1" } },
            { "id": "inspect", "action": "jobs.recordInspection" }
        ] } })
    );
    assert_eq!(
        panel["actions"],
        json!({ "jobs.recordInspection": { "version": "1.0.0" } })
    );
    server.stop().await;

    // `read` alone: the page that moves a record is withheld like an unknown page.
    let server = Server::start(fixture(&json!(["read"]))).await;
    let page = server
        .post_ok(
            PAGE,
            &page_request("tenant-a", "item-resolve", &json!({ "recordId": "rec_1" })),
        )
        .await;
    assert_eq!(
        page,
        json!({ "generation": support::GENERATION, "traceId": support::TRACE_ID })
    );
    server.stop().await;
}
