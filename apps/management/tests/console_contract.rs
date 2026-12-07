//! The Console's contract (plan §4.1): the committed exports match the registrations, the
//! `eachform-describe` probe answers without an app, and D4 holds (no hook or region on a
//! recovery path). No database: these run on the registrations alone.
#![allow(clippy::unwrap_used)]

use std::process::Command;

use app::config::console_features::ConsoleFeatures;
use app::eachform::{contract, describe, host};
use eachform_server::protocol::{
    ChangeFacts, Outcome, PolicyInputs, evaluate_policy, recommended_policy, review_everything_policy,
};
use serde_json::{Value, json};

const CONTRACT: &str = include_str!("../eachform/contracts/console.contract.json");
const CATALOG: &str = include_str!("../eachform/contracts/console.catalog.json");

fn config() -> ConsoleFeatures {
    ConsoleFeatures {
        features: None,
        runtime_url: None,
        runtime_key_id: None,
        runtime_secret: None,
        runtime_ca_file: None,
        app_id: "console".to_owned(),
        environment: "development".to_owned(),
        provider: "eachform".to_owned(),
        allowed_origins: None,
        storage_database_url: None,
        environment_id: None,
        guard_fleet: None,
    }
}

fn exported() -> Value {
    let server = host::build(host::builder("console", "development", &[])).unwrap();
    server.export_contract().unwrap().bundle
}

#[test]
fn the_committed_exports_are_the_registrations() {
    // `eachform check` in apps/management says the same; this keeps `cargo test` honest too.
    let answer = describe::probe_answer(&config(), "http://127.0.0.1:8000").unwrap();
    assert_eq!(answer["probeVersion"], 1);
    assert_eq!(answer["contract"], serde_json::from_str::<Value>(CONTRACT).unwrap());
    assert_eq!(answer["catalog"], serde_json::from_str::<Value>(CATALOG).unwrap());
    assert_eq!(answer["describe"]["basePath"], "/api/eachform");
    assert_eq!(answer["describe"]["origins"], json!(["http://127.0.0.1:8000"]));
}

#[test]
fn the_contract_offers_what_the_plan_says_and_nothing_more() {
    let contract = exported();
    let names = |key: &str| -> Vec<String> {
        contract[key]
            .as_object()
            .map(|map| map.keys().cloned().collect())
            .unwrap_or_default()
    };
    assert_eq!(
        names("resources"),
        [
            "activity.list",
            "apps.list",
            "environments.list",
            "features.list",
            "installations.list",
            "members.list",
            "reviews.list"
        ]
    );
    assert_eq!(names("actions"), ["features.addNote"]);
    assert_eq!(names("hooks"), ["installation.install", "publication.approve"]);
    assert_eq!(names("pageSurfaces"), ["custom.page"]);
    assert_eq!(
        names("slots"),
        [
            "console.main",
            "feature.details.sidebar",
            "overview.attention",
            "overview.main",
            "review.request.sidebar"
        ]
    );
    // No surface asks for permissions of its own: a feature requests and is granted only what
    // it reads and calls (each resource's and action's own permission).
    for (name, slot) in contract["slots"].as_object().unwrap() {
        assert_eq!(slot["permissions"], json!([]), "{name}");
    }
    assert_eq!(contract["pageSurfaces"]["custom.page"]["permissions"], json!([]));
    for (name, resource) in contract["resources"].as_object().unwrap() {
        let permissions = resource["permissions"].as_array().unwrap();
        assert!(
            permissions.len() == 1 && permissions[0].as_str().unwrap().ends_with(".read"),
            "{name}"
        );
    }
}

#[test]
fn no_hook_or_region_sits_on_a_recovery_path() {
    // D4 on the real contract.
    contract::check_recovery_paths(&exported()).unwrap();

    // And the check catches each way it could break.
    let mut with_hook = exported();
    with_hook["hooks"]["installation.suspend"] = with_hook["hooks"]["installation.install"].clone();
    let error = contract::check_recovery_paths(&with_hook).unwrap_err();
    assert!(error.contains("installation.suspend"), "{error}");

    let mut with_region = exported();
    with_region["slots"]["members.list"] = with_region["slots"]["overview.main"].clone();
    let error = contract::check_recovery_paths(&with_region).unwrap_err();
    assert!(error.contains("region members.list"), "{error}");

    let mut extra_hook = exported();
    extra_hook["hooks"]["feature.publish"] = extra_hook["hooks"]["installation.install"].clone();
    let error = contract::check_recovery_paths(&extra_hook).unwrap_err();
    assert!(error.contains("feature.publish"), "{error}");
}

#[test]
fn where_people_manage_access_stays_the_consoles() {
    // The menu's Settings, Members and Credentials are reserved: a feature never moves or hides
    // them (D4: recovery paths stay reachable), in the contract and in what authors see.
    let reserved = |entries: &Value| -> Vec<String> {
        entries
            .as_array()
            .unwrap()
            .iter()
            .filter(|entry| entry["reserved"] == true)
            .map(|entry| entry["id"].as_str().unwrap().to_owned())
            .collect()
    };
    let contract = exported();
    let catalog: Value = serde_json::from_str(CATALOG).unwrap();
    for entries in [
        &contract["slots"]["console.main"]["menu"]["entries"],
        &catalog["capabilities"]["slot:console.main"]["menu"]["entries"],
    ] {
        assert_eq!(reserved(entries), ["settings", "members", "credentials"]);
    }
}

#[test]
fn the_probe_binary_answers_without_an_app() {
    let output = Command::new(env!("CARGO_BIN_EXE_eachform-describe"))
        .env_clear()
        .env("EACHFORM_APP", "console")
        .env("EACHFORM_ENVIRONMENT", "production")
        .env("APP_URL", "https://console.example.com")
        .output()
        .unwrap();
    assert!(output.status.success());
    assert!(output.stderr.is_empty(), "{}", String::from_utf8_lossy(&output.stderr));
    let answer: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(answer["describe"]["environment"], "production");
    assert_eq!(answer["contract"]["environment"], "production");
    assert_eq!(answer["describe"]["origins"], json!(["https://console.example.com"]));
    assert_eq!(answer["describe"]["runtime"], false);

    let output = Command::new(env!("CARGO_BIN_EXE_eachform-describe"))
        .env_clear()
        .env("EACHFORM_CONSOLE_FEATURES", "maybe")
        .output()
        .unwrap();
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
    assert!(String::from_utf8_lossy(&output.stderr).contains("EACHFORM_CONSOLE_FEATURES"));
}

/// A tenant page of `custom.page` that adds notes, as change facts.
fn page_with_notes() -> ChangeFacts {
    let sha = format!("sha256:{}", "0".repeat(64));
    serde_json::from_value(json!({
        "changeFacts": 1,
        "feature": "release-notes",
        "candidate": { "version": "1.0.0", "manifest": sha },
        "contract": sha,
        "catalog": sha,
        "facts": [
            {
                "fact": "action.use",
                "name": "features.addNote",
                "description": "Adds an internal note to a feature, visible to the organization's members.",
                "pages": ["release-notes"]
            }
        ]
    }))
    .unwrap()
}

#[test]
fn authors_may_use_add_note_but_the_consoles_policy_reviews_it() {
    let catalog: Value = serde_json::from_str(CATALOG).unwrap();
    for capability in [
        "action:features.addNote",
        "hook:publication.approve",
        "hook:installation.install",
    ] {
        assert_eq!(catalog["capabilities"][capability]["authorable"], true, "{capability}");
    }
    // Only pages call it: no slot is made to need features.notes.write.
    let page = catalog["capabilities"]["pageSurface:custom.page"]["relationships"].to_string();
    assert!(page.contains("action:features.addNote"));
    for slot in [
        "feature.details.sidebar",
        "review.request.sidebar",
        "overview.attention",
    ] {
        let slot = &catalog["capabilities"][format!("slot:{slot}")];
        assert!(!slot.to_string().contains("features.addNote"), "{slot}");
    }

    // The Console's environment starts with "Review everything"; "Recommended" lets an action
    // go live unreviewed only once a provider switches it on. Neither does for addNote.
    let inputs = PolicyInputs {
        tenant: "acme".to_owned(),
        other_pages: 0,
        other_collections: 0,
        auto_publishes_last_hour: 0,
        guarded: false,
        slots: std::collections::BTreeMap::new(),
    };
    for policy in [review_everything_policy(), recommended_policy(Vec::new())] {
        let decision = evaluate_policy(&policy, &page_with_notes(), &inputs);
        assert_eq!(decision.outcome, Outcome::Review, "{:?}", policy.preset);
    }
}
