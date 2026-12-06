//! Host menus (ADR-0041): a feature's tree in a menu slot is the tenant's profile of that menu.
//! It names only entries the menu declares and does not reserve; a menu takes only a profile and
//! a profile only a menu; one feature per tenant arranges a menu.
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
use support::{APP_ID, Fixture, Server, TRACE_ID};

fn engine() -> &'static SandboxEngine {
    static ENGINE: OnceLock<SandboxEngine> = OnceLock::new();
    ENGINE.get_or_init(|| SandboxEngine::new(support::engine_config()).expect("engine"))
}

const MANIFEST: &str = "features/installation-compliance/manifest.json";
const MENU_TREE: &str = "features/installation-compliance/navigation/app-navigation.json";
const SLOT_TREE: &str = "features/installation-compliance/ui/inspection-panel.json";
const MENU: &str = "app.navigation";

/// Equipment first, Team as Crew, Customers under Tools, Scheduled jobs hidden.
fn profile() -> Value {
    json!({
        "protocol": 1,
        "data": {},
        "root": {
            "type": "menu",
            "items": [
                { "page": "equipment" },
                { "entry": "team", "label": "Crew" },
                { "group": "Tools", "items": [{ "entry": "customers" }] }
            ],
            "hidden": [{ "page": "scheduled-jobs" }]
        }
    })
}

/// The test installation plus the `app.navigation` menu and the feature's profile of it.
fn menu_fixture() -> Fixture {
    let fixture = Fixture::new();
    fixture.edit_json("contract.json", |contract| {
        contract["schemas"]["MenuContext"] =
            json!({ "type": "object", "additionalProperties": false, "properties": {} });
        contract["slots"][MENU] = json!({
            "version": "1.0.0",
            "description": "The app's main menu.",
            "context": "MenuContext",
            "permissions": [],
            "menu": {
                "entries": [
                    { "id": "jobs", "label": "Jobs", "reserved": true },
                    { "id": "team", "label": "Team" },
                    { "id": "customers", "label": "Customers" },
                    { "id": "customize", "label": "Customize", "reserved": true }
                ],
                "pages": "custom.page"
            }
        });
        if contract.get("pageSurfaces").is_none() {
            contract["schemas"]["PageContext"] =
                json!({ "type": "object", "additionalProperties": false, "properties": {} });
            contract["pageSurfaces"] = json!({
                "custom.page": {
                    "version": "1.0.0", "description": "Feature pages.",
                    "context": "PageContext", "permissions": []
                }
            });
        }
    });
    fixture.write_json(MENU_TREE, &profile());
    fixture.edit_json(MANIFEST, |manifest| {
        manifest["requires"]["slots"][MENU] = json!("^1.0.0");
        manifest["ui"][MENU] = json!({ "path": "navigation/app-navigation.json", "digest": "" });
    });
    fixture.refresh_digests();
    fixture
}

fn load(fixture: &Fixture) -> Result<Installations, String> {
    Installations::load(&fixture.config_path(), engine()).map_err(|e| e.to_string())
}

fn menu_request(tenant: &str) -> Vec<u8> {
    serde_json::to_vec(&json!({
        "protocol": 1,
        "slot": MENU,
        "slotVersion": "1.0.0",
        "context": {
            "appId": APP_ID,
            "environment": "development",
            "tenantId": tenant,
            "actor": { "id": "user_123", "roles": ["supervisor"] },
            "traceId": TRACE_ID
        },
        "slotContext": {}
    }))
    .unwrap()
}

#[tokio::test]
async fn a_menu_profile_loads_and_resolves_as_the_menu_slot_s_one_panel() {
    let server = Server::start(menu_fixture()).await;
    let body = server
        .post_ok("/v1/resolve-slot", &menu_request("tenant-a"))
        .await;
    let panels = body["panels"].as_array().unwrap();
    assert_eq!(panels.len(), 1, "{body}");
    assert_eq!(panels[0]["tree"], profile(), "served exactly as signed");
    assert_eq!(panels[0]["data"], json!({}));
    server.stop().await;
}

#[test]
fn profiles_out_of_place_or_naming_reserved_entries_are_refused() {
    type Edit = Box<dyn Fn(&Fixture)>;
    let edit_profile = |edit: fn(&mut Value)| -> Edit {
        Box::new(move |f: &Fixture| {
            f.edit_json(MENU_TREE, edit);
            f.refresh_digests();
        })
    };
    let cases: Vec<(&str, Edit, &str)> = vec![
        (
            "a reserved entry moved",
            edit_profile(|t| t["root"]["items"][0] = json!({ "entry": "jobs" })),
            "entry `jobs` of menu `app.navigation` is reserved",
        ),
        (
            "a reserved entry hidden",
            edit_profile(|t| t["root"]["hidden"] = json!([{ "entry": "customize" }])),
            "entry `customize` of menu `app.navigation` is reserved",
        ),
        (
            "an entry the menu does not declare",
            edit_profile(|t| t["root"]["items"][0] = json!({ "entry": "reports" })),
            "menu `app.navigation` has no entry `reports`",
        ),
        (
            "something else in a menu",
            edit_profile(|t| t["root"] = json!({ "type": "text", "value": "Hello" })),
            "menu `app.navigation` takes only a menu profile",
        ),
        (
            "a profile in an ordinary slot",
            Box::new(|f: &Fixture| {
                f.write_json(SLOT_TREE, &profile());
                f.refresh_digests();
            }),
            "`job.details.sidebar` is not a menu",
        ),
    ];
    for (name, edit, expected) in cases {
        let fixture = menu_fixture();
        edit(&fixture);
        let error = load(&fixture).expect_err(name);
        assert!(error.contains(expected), "{name}: {error}");
    }
}

#[test]
fn a_menu_has_one_profile_per_tenant() {
    let fixture = menu_fixture();
    let tree = serde_json::to_vec_pretty(&json!({
        "protocol": 1,
        "data": {},
        "root": { "type": "menu", "items": [{ "entry": "customers" }] }
    }))
    .unwrap();
    fixture.write("features/feature-b/navigation/app-navigation.json", &tree);
    let digest = eachform_protocol::digest_bytes(&tree).as_str().to_owned();
    fixture.write_json(
        "features/feature-b/manifest.json",
        &json!({
            "protocol": 1,
            "id": "feature-b",
            "version": "1.0.0",
            "description": "A second profile of the same menu.",
            "requires": {
                "slots": { MENU: "^1.0.0" }, "resources": {}, "actions": {}, "hooks": {},
                "components": {}
            },
            "permissions": [],
            "ui": { MENU: { "path": "navigation/app-navigation.json", "digest": digest } },
            "logic": {}
        }),
    );
    fixture.edit_json("eachform.local.json", |config| {
        config["features"]["feature-b"] = json!({ "bundle": "features/feature-b" });
        config["installations"]
            .as_array_mut()
            .unwrap()
            .push(json!({ "tenantId": "tenant-c", "feature": "feature-b", "grants": [] }));
    });
    let error = load(&fixture).expect_err("two profiles");
    assert!(
        error.contains(
            "menu `app.navigation` is arranged by both `feature-b` and `installation-compliance`"
        ),
        "{error}"
    );
}
