//! The host's own words for what features may use, for the Console to phrase grants and changes
//! as sentences ("Can read jobs") with the host's description beside them, and ids only under
//! Technical details. Read-only: permission descriptions come from the environment's active
//! contract, capability descriptions from the newest capability catalog registered for it
//! (ADR-0027). Either may be missing (no contract yet, a contract pushed without a catalog); the
//! page then phrases the ids alone.

use std::collections::BTreeMap;

use serde::Serialize;
use serde_json::Value;

use crate::actions::{catalogs, contracts};
use crate::models::Environment;

/// Descriptions by id. Empty maps when nothing describes them.
#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Vocabulary {
    /// Permission (`jobs.read`) → the contract's description of it.
    pub permissions: BTreeMap<String, String>,
    /// Capability (`resource:jobs.list`, `action:jobs.recordInspection`) → the catalog's
    /// description, with the provider's meaning appended when it gave one.
    pub capabilities: BTreeMap<String, String>,
}

/// What the environment's active contract and its catalog say about permissions and capabilities.
pub async fn of(environment: &Environment) -> laravel::Result<Vocabulary> {
    let Some(contract) = contracts::active(environment).await? else {
        return Ok(Vocabulary::default());
    };
    let permissions = described(&contract.bundle["permissions"], |entry| text(&entry["description"]));
    let capabilities = match catalogs::latest_for_contract(environment, &contract.digest).await? {
        Some(catalog) => described(&catalog.catalog["capabilities"], |entry| {
            let description = text(&entry["description"])?;
            Some(match text(&entry["meaning"]) {
                Some(meaning) => format!("{} {meaning}", sentence(&description)),
                None => description,
            })
        }),
        None => BTreeMap::new(),
    };
    Ok(Vocabulary {
        permissions,
        capabilities,
    })
}

fn described(entries: &Value, describe: impl Fn(&Value) -> Option<String>) -> BTreeMap<String, String> {
    entries
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(id, entry)| Some((id.clone(), describe(entry)?)))
        .collect()
}

fn text(value: &Value) -> Option<String> {
    value
        .as_str()
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_owned)
}

/// Ends a description with a full stop, so a meaning can follow it.
fn sentence(text: &str) -> String {
    if text.ends_with(['.', '!', '?']) {
        text.to_owned()
    } else {
        format!("{text}.")
    }
}
