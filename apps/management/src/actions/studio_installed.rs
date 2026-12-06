//! What Studio says about the tenant's installation of a feature beyond its revision (ADR-0043):
//! who turned it off and when (and whether it was this admin), whether the app's runtimes run
//! its current state yet, where it shows in the app (in the catalog's words, never slot ids), and
//! when it was turned off and on. Names only, never trees, records or actor ids.

use eachform_protocol::ContractBundle;
use serde_json::{Value, json};

use crate::actions::{catalogs, contracts, installation_history, snapshots};
use crate::models::{
    Artifact, CatalogSnapshot, DeploymentSnapshot, DesiredState, Environment, Installation, TurnedOffBy,
};
use crate::support::json;

/// Generations searched for the one that carried an installation's change.
const GENERATIONS_SEARCHED: u64 = 200;
/// Turn-off and turn-on events shown in History.
const SWITCHES_SHOWN: usize = 10;

/// What every feature of one `GET features` answer is read against: the active contract, its
/// newest catalog, the environment's recent generations, and the asking admin's actor id.
#[derive(Debug)]
pub struct Context {
    bundle: Option<ContractBundle>,
    catalog: Option<CatalogSnapshot>,
    generations: Vec<DeploymentSnapshot>,
    actor: String,
}

impl Context {
    pub async fn of(environment: &Environment, actor: String) -> laravel::Result<Self> {
        let contract = contracts::active(environment).await?;
        let catalog = match &contract {
            Some(contract) => catalogs::latest_for_contract(environment, &contract.digest).await?,
            None => None,
        };
        let bundle = match contract {
            Some(contract) => Some(json::from_value::<ContractBundle>(contract.bundle)?),
            None => None,
        };
        Ok(Self {
            bundle,
            catalog,
            generations: snapshots::recent(environment, GENERATIONS_SEARCHED).await?,
            actor,
        })
    }

    /// `turnedOff` (`null` while enabled), `settled` (the runtimes run the current state) and
    /// `places`, to merge into the `active` view.
    pub fn extras(&self, installation: &Installation, artifact: &Artifact) -> Value {
        let turned_off = match installation.turned_off_by {
            Some(by) => json!({
                "by": by,
                "at": installation.turned_off_at,
                "you": by == TurnedOffBy::Tenant
                    && installation.turned_off_actor.as_deref() == Some(self.actor.as_str()),
            }),
            None => Value::Null,
        };
        let settled = snapshots::carried_by(&self.generations, installation.updated_at)
            .is_some_and(|carried| installation.observed_generation.is_some_and(|seen| seen >= carried));
        json!({
            "turnedOff": turned_off,
            "settled": settled,
            "places": self.places(artifact),
        })
    }

    /// Where a revision shows: the regions it lays out and menus it arranges, by their catalog
    /// labels, its panels, and its pages by title.
    fn places(&self, artifact: &Artifact) -> Vec<Value> {
        let mut out = Vec::new();
        if let Some(ui) = artifact.manifest["ui"].as_object() {
            for slot in ui.keys() {
                let definition = self.bundle.as_ref().and_then(|bundle| bundle.slots.get(slot.as_str()));
                let kind = match definition {
                    Some(definition) if definition.region.is_some() => "region",
                    Some(definition) if definition.menu.is_some() => "menu",
                    _ => "panel",
                };
                let label = self.catalog.as_ref().and_then(|catalog| {
                    catalog.catalog["capabilities"][format!("slot:{slot}")]["label"]
                        .as_str()
                        .map(str::to_owned)
                });
                out.push(json!({ "kind": kind, "label": label }));
            }
        }
        let titles: Vec<&str> = artifact.manifest["pages"]
            .as_object()
            .map(|pages| pages.values().filter_map(|page| page["title"].as_str()).collect())
            .unwrap_or_default();
        if !titles.is_empty() {
            out.push(json!({ "kind": "pages", "titles": titles }));
        }
        out
    }
}

/// When the installation was turned off and on, newest first: `{ state, by, at }`, where `by` is
/// `tenant` (in Studio) or `provider`.
pub async fn switches(installation: &Installation) -> laravel::Result<Vec<Value>> {
    let revisions = installation_history::revisions(installation.id).await?;
    let mut out = Vec::new();
    let mut previous = DesiredState::Enabled;
    for revision in &revisions {
        if revision.desired_state != previous {
            let by = if revision.cause.starts_with("studio.") {
                "tenant"
            } else {
                "provider"
            };
            out.push(json!({
                "state": revision.desired_state,
                "by": by,
                "at": revision.created_at,
            }));
        }
        previous = revision.desired_state;
    }
    out.reverse();
    out.truncate(SWITCHES_SHOWN);
    Ok(out)
}
