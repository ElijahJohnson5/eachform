//! The DF-4 probe answer (`packages/cli/eachform-probe.schema.json`): what `eachform check`,
//! `contracts sync` and `doctor` learn about the Console, printed by the `eachform-describe`
//! binary. It needs no database, runtime or running app: the registrations are built without a
//! runtime and exported. Names and booleans only, never a URL, key or secret.

use std::collections::BTreeSet;

use serde_json::{Value, json};

use crate::config::console_features::ConsoleFeatures;
use crate::eachform::host;

/// The probe answer for the Console as `config` (and `app_url`) configure it. `EACHFORM_APP`
/// and `EACHFORM_ENVIRONMENT`, when the CLI sets them, are passed as `app_id`/`environment`.
///
/// # Errors
///
/// The registrations do not build (the message names the registration).
pub fn probe_answer(config: &ConsoleFeatures, app_url: &str) -> Result<Value, String> {
    config.switch()?;
    let origins = config.origins(app_url);
    let server = host::build(host::builder(&config.app_id, &config.environment, &origins))?;
    let contract = server.export_contract().map_err(|error| error.to_string())?;
    let catalog = server.export_catalog().map_err(|error| error.to_string())?;
    let describe = json!({
        "appId": config.app_id,
        "environment": config.environment,
        "basePath": host::BASE_PATH,
        "resolver": "resolveContext",
        "origins": origins,
        "runtime": config.missing_runtime_settings().is_empty(),
        "storage": false,
        "audit": false,
        "installationIndex": false,
        "guardFleet": [],
        "studio": { "enabled": false, "custom": false, "environment": false },
        "registrations": registrations(&contract.bundle, &catalog.catalog),
    });
    Ok(json!({
        "probeVersion": 1,
        "describe": describe,
        "contract": contract.bundle,
        "catalog": catalog.catalog,
    }))
}

fn names<'a>(names: impl Iterator<Item = &'a str>) -> Vec<String> {
    names.map(str::to_owned).collect::<BTreeSet<_>>().into_iter().collect()
}

fn keys(section: &Value) -> Vec<String> {
    names(
        section
            .as_object()
            .into_iter()
            .flat_map(|map| map.keys().map(String::as_str)),
    )
}

/// Registered names by kind, each sorted, as `describe()` of the TS SDK lists them.
fn registrations(contract: &Value, catalog: &Value) -> Value {
    let slots = contract["slots"].as_object().into_iter().flatten();
    let blocks = slots
        .clone()
        .flat_map(|(_, slot)| slot["region"]["blocks"].as_array().into_iter().flatten())
        .filter_map(Value::as_str);
    let menus = slots
        .clone()
        .filter(|(_, slot)| slot.get("menu").is_some())
        .map(|(name, _)| name.as_str());
    let menu_pages = slots.filter_map(|(_, slot)| slot["menu"]["pages"].as_str());
    let navigable = catalog["capabilities"]
        .as_object()
        .into_iter()
        .flatten()
        .filter(|(_, capability)| capability["kind"] == "navigation")
        .filter_map(|(_, capability)| capability["name"].as_str());
    json!({
        "slots": keys(&contract["slots"]),
        "resources": keys(&contract["resources"]),
        "actions": keys(&contract["actions"]),
        "hooks": keys(&contract["hooks"]),
        "pageSurfaces": keys(&contract["pageSurfaces"]),
        "components": keys(&contract["components"]),
        "blocks": names(blocks),
        "menus": names(menus),
        "menuPages": names(menu_pages),
        "navigablePages": names(navigable),
        "permissions": keys(&contract["permissions"]),
    })
}
