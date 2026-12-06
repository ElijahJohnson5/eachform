//! Computed values and conditional fields in installed trees (ADR-0037): the runtime loads and
//! serves trees with `form.*`/`now.today` bindings, computations, `requiredWhen` and key-value
//! `when` exactly as written, and refuses ones that break the placement rules. It never
//! evaluates them (no clock, no form values): the renderer and the host SDK do.
#![allow(
    clippy::expect_used,
    clippy::panic,
    clippy::unwrap_used,
    reason = "integration tests; clippy.toml's allow-*-in-tests only covers #[test] fns"
)]

mod support;

use std::sync::OnceLock;

use eachform_protocol::{SlotResolution, decode};
use eachform_runtime::installations::Installations;
use eachform_runtime::sandbox::SandboxEngine;
use serde_json::{Value, json};
use support::{Fixture, Server};

fn engine() -> &'static SandboxEngine {
    static ENGINE: OnceLock<SandboxEngine> = OnceLock::new();
    ENGINE.get_or_init(|| SandboxEngine::new(support::engine_config()).expect("engine"))
}

const PANEL: &str = "features/installation-compliance/ui/inspection-panel.json";

/// The Phase 2 inspection form with a note shown (and required) only while wiring is not
/// checked, a computed fee shown only for a failed result, and days since the job's start.
fn with_expressions(tree: &mut Value) {
    let form = &mut tree["root"]["children"][2];
    form["children"][2] = json!({
        "type": "when",
        "test": { "eq": [{ "bind": "form.wiring" }, false] },
        "then": {
            "type": "input",
            "inputType": "text",
            "name": "notes",
            "label": "Why is the wiring not checked?",
            "maxLength": 200,
            "requiredWhen": { "eq": [{ "bind": "form.wiring" }, false] }
        }
    });
    form["children"].as_array_mut().unwrap().push(json!({
        "type": "keyValue",
        "items": [{
            "label": "Re-inspection fee",
            "value": { "round": { "mul": [{ "bind": "data.job.valueCents" }, 0.015] } },
            "format": { "kind": "money", "currency": "USD" },
            "when": { "eq": [{ "bind": "form.result" }, "fail"] }
        }]
    }));
    tree["root"]["children"].as_array_mut().unwrap().insert(
        1,
        json!({
            "type": "keyValue",
            "items": [{
                "label": "Days since start",
                "value": { "days": [{ "bind": "data.job.startDate" }, { "bind": "now.today" }] }
            }]
        }),
    );
}

#[test]
fn a_tree_with_conditions_and_computations_loads() {
    let fixture = Fixture::phase2();
    fixture.edit_json(PANEL, with_expressions);
    fixture.refresh_digests();
    let installations = Installations::load(&fixture.config_path(), engine()).unwrap();
    let install = &installations.installations("tenant-a")[0];
    let panel = install.panel("job.details.sidebar").unwrap();
    let served = serde_json::to_value(&panel.tree).unwrap();
    assert_eq!(served, fixture.json(PANEL));
}

#[tokio::test]
async fn the_tree_is_served_as_written() {
    let fixture = Fixture::phase2();
    fixture.edit_json(PANEL, with_expressions);
    fixture.refresh_digests();
    let server = Server::start(fixture).await;
    let body = support::slot_request("tenant-a", &json!({ "jobId": "job_123" }));
    let (_, reply) = server.post_signed("/v1/resolve-slot", &body).await;
    assert_eq!(reply.status, 200, "{}", reply.text());
    let resolution: SlotResolution = decode(&reply.body).unwrap();
    assert_eq!(resolution.panels.len(), 1);
    let json = reply.json();
    assert_eq!(json["panels"][0]["tree"], server.fixture.json(PANEL));
    server.stop().await;
}

#[test]
fn trees_breaking_the_placement_rules_are_refused() {
    type Case = (&'static str, fn(&mut Value), &'static str);
    let cases: Vec<Case> = vec![
        (
            "a form value outside the form",
            |t| t["root"]["children"][0]["value"] = json!({ "bind": "form.wiring" }),
            "outside a form",
        ),
        (
            "a when test reading a field after it",
            |t| {
                with_expressions(t);
                t["root"]["children"][3]["children"][2]["test"] =
                    json!({ "eq": [{ "bind": "form.result" }, "fail"] });
            },
            "not a field before it",
        ),
        (
            "requiredWhen naming a field the form does not have",
            |t| {
                t["root"]["children"][2]["children"][3]["requiredWhen"] =
                    json!({ "truthy": { "bind": "form.colour" } });
            },
            "not one of its fields",
        ),
        (
            "computations nested seven deep",
            |t| {
                let mut value = json!(1);
                for _ in 0..7 {
                    value = json!({ "round": value });
                }
                t["root"]["children"][0]["value"] = value;
            },
            "computation nesting exceeds 6",
        ),
    ];
    for (name, change, expected) in cases {
        let fixture = Fixture::phase2();
        fixture.edit_json(PANEL, change);
        fixture.refresh_digests();
        let Err(error) = Installations::load(&fixture.config_path(), engine()) else {
            panic!("{name}: loaded");
        };
        let error = error.to_string();
        assert!(error.contains(expected), "{name}: {error}");
    }
}
