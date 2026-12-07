//! UI an installed feature can never show, and why (DF-1): a warning, never a refusal, since a
//! feature may have other parts that work and grants can change later.
//!
//! The rule mirrors the runtime's permission withholding exactly (`crates/runtime`,
//! `api/handlers/slots.rs` `panel_for` and `api/handlers/pages.rs` `page_admitted`): a panel is
//! withheld unless the installation's grants hold every permission of its slot (a replaceable
//! region and a host menu are slots the contract marks, so the same check covers them); a page,
//! and with it its navigation entry, unless they hold every permission of its page surface.
//! Grants are always a subset of what the manifest requests (the runtime refuses a snapshot
//! otherwise, and installing refuses them), so a missing permission is either not requested by the
//! feature or requested and not granted. Derived only from the built artifact's manifest, the
//! environment's active contract and the installation's grants; never from a plan's or a model's
//! claims. Catalog labels only name things.
//!
//! Feature records count too (`records.rs`): a panel or page whose tree touches a collection
//! the installation does not grant, or performs an operation on it that the installation's
//! collection operations do not list, is withheld the same way.

mod records;

use std::collections::BTreeMap;

use eachform_protocol::{ContractBundle, FeatureManifest};
use serde::Serialize;

pub use self::records::{MissingRecords, RecordGrants, RecordNeeds};
use crate::actions::{catalogs, contracts, revision_contents};
use crate::models::{Artifact, Environment};
use crate::support::json;
use crate::support::names::Names;

/// What kind of contribution never shows.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum UiKind {
    /// A panel in a host slot.
    Slot,
    /// A layout of a replaceable region (ADR-0031).
    Region,
    /// An arrangement of a host menu (ADR-0041).
    Menu,
    /// A page on a page surface, with its navigation entry if it has one.
    Page,
}

/// Why a permission the UI needs is missing.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Cause {
    /// The feature's manifest does not request it, so no installation can grant it.
    NotRequested,
    /// The feature requests it; this installation does not grant it.
    NotGranted,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Missing {
    pub permission: String,
    pub cause: Cause,
}

/// One contribution of a feature that the runtime will always withhold.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnreachableUi {
    /// Always `unreachable_ui`, so a list of warnings can carry other kinds later.
    pub code: &'static str,
    pub feature: String,
    pub kind: UiKind,
    /// The slot name, or the page id.
    pub id: String,
    /// How people know it: the catalog's label of the slot, the page's title; else the id.
    pub label: String,
    /// Pages only: the page surface it is on.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub surface: Option<String>,
    /// Pages only: its navigation entry is withheld with it.
    pub navigation: bool,
    pub missing: Vec<Missing>,
    /// Feature records it needs that the installation does not grant.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub records: Vec<MissingRecords>,
    /// One sentence: what never shows and why.
    pub message: String,
    /// One line: what to do.
    pub remedy: String,
}

/// The code every finding carries.
pub const CODE: &str = "unreachable_ui";

/// Catalog labels by capability key (`slot:<name>`, `pageSurface:<name>`).
pub type Labels = BTreeMap<String, String>;

/// Every slot panel, region layout, menu arrangement and page of `manifest` that the runtime
/// withholds for a permission, with `grants` the installation's grants, or for the records in
/// `records`. Slots and page surfaces the contract does not declare are left out: installing such
/// an artifact is refused already.
pub fn findings(
    feature: &str,
    manifest: &FeatureManifest,
    contract: &ContractBundle,
    grants: &Names,
    labels: &Labels,
    records: &RecordNeeds,
) -> Vec<UnreachableUi> {
    let missing = |needed: &[String]| -> Vec<Missing> {
        needed
            .iter()
            .filter_map(|permission| {
                let requested = manifest.permissions.contains(permission);
                let cause = match (requested, grants.contains(permission)) {
                    (true, true) => return None,
                    (true, false) => Cause::NotGranted,
                    (false, _) => Cause::NotRequested,
                };
                Some(Missing {
                    permission: permission.clone(),
                    cause,
                })
            })
            .collect()
    };
    let mut out = Vec::new();
    for slot in manifest.ui.keys() {
        let Some(definition) = contract.slots.get(slot) else {
            continue;
        };
        let missing = missing(&definition.permissions);
        let lacking = records.slots.get(slot).cloned().unwrap_or_default();
        if missing.is_empty() && lacking.is_empty() {
            continue;
        }
        let kind = if definition.region.is_some() {
            UiKind::Region
        } else if definition.menu.is_some() {
            UiKind::Menu
        } else {
            UiKind::Slot
        };
        let label = labels.get(&format!("slot:{slot}")).cloned();
        let named = named(label.as_deref(), slot);
        let what = match kind {
            UiKind::Region => format!("Its layout of {named} never shows"),
            UiKind::Menu => format!("Its arrangement of {named} never applies"),
            _ => format!("Its panel in {named} never shows"),
        };
        let (message, remedy) = explain(&what, &missing, &lacking);
        out.push(UnreachableUi {
            code: CODE,
            feature: feature.to_owned(),
            kind,
            id: slot.clone(),
            label: label.unwrap_or_else(|| slot.clone()),
            surface: None,
            navigation: false,
            missing,
            records: lacking,
            message,
            remedy,
        });
    }
    for (id, page) in &manifest.pages {
        let Some(surface) = contract.page_surfaces.get(&page.surface) else {
            continue;
        };
        let missing = missing(&surface.permissions);
        let lacking = records.pages.get(id).cloned().unwrap_or_default();
        if missing.is_empty() && lacking.is_empty() {
            continue;
        }
        let on = labels.get(&format!("pageSurface:{}", page.surface));
        let mut what = format!(
            "Its page “{}” on {} never opens",
            page.title,
            named(on.map(String::as_str), &page.surface)
        );
        if page.navigation.is_some() {
            what.push_str(", nor its menu link");
        }
        let (message, remedy) = explain(&what, &missing, &lacking);
        out.push(UnreachableUi {
            code: CODE,
            feature: feature.to_owned(),
            kind: UiKind::Page,
            id: id.clone(),
            label: page.title.clone(),
            surface: Some(page.surface.clone()),
            navigation: page.navigation.is_some(),
            missing,
            records: lacking,
            message,
            remedy,
        });
    }
    out
}

/// The finding's sentence (`what` never shows, and why) and its one-line remedy.
fn explain(what: &str, missing: &[Missing], lacking: &[MissingRecords]) -> (String, String) {
    let mut whys = Vec::new();
    let mut remedies = Vec::new();
    if !missing.is_empty() {
        let (requested, granted) = split(missing);
        whys.push(match (requested.is_empty(), granted.is_empty()) {
            (false, true) => format!("it needs {}, which the feature does not request", list(&requested)),
            (true, false) => format!("it needs {}, which the installation does not grant", list(&granted)),
            _ => format!(
                "it needs {}, which the feature does not request, and {}, which the installation does not grant",
                list(&requested),
                list(&granted)
            ),
        });
        remedies.push(remedy(&requested, &granted));
    }
    if !lacking.is_empty() {
        whys.push(records::why(lacking));
        remedies.push(records::remedy(lacking));
    }
    (format!("{what}: {}.", whys.join("; ")), remedies.join(" "))
}

/// The permissions not requested, and those requested but not granted.
fn split(missing: &[Missing]) -> (Vec<&str>, Vec<&str>) {
    let of = |cause: Cause| {
        missing
            .iter()
            .filter(|m| m.cause == cause)
            .map(|m| m.permission.as_str())
            .collect()
    };
    (of(Cause::NotRequested), of(Cause::NotGranted))
}

fn remedy(requested: &[&str], granted: &[&str]) -> String {
    if requested.is_empty() {
        return format!("Grant {}.", list(granted));
    }
    let it = if requested.len() == 1 { "it" } else { "them" };
    if granted.is_empty() {
        return format!("Request {} in the feature, then grant {it}.", list(requested));
    }
    let all: Vec<&str> = requested.iter().chain(granted).copied().collect();
    format!("Request {} in the feature, then grant {}.", list(requested), list(&all))
}

fn list(names: &[&str]) -> String {
    match names {
        [] => String::new(),
        [one] => (*one).to_owned(),
        [init @ .., last] => format!("{} and {last}", init.join(", ")),
    }
}

/// `“Label” (id)`, or the id alone without a label.
fn named(label: Option<&str>, id: &str) -> String {
    match label {
        Some(label) if label != id => format!("“{label}” ({id})"),
        _ => id.to_owned(),
    }
}

/// The environment's active contract and the labels of its newest catalog: what [`findings`]
/// needs besides an installation. `None` without an active contract (nothing is served then).
#[derive(Debug)]
pub struct Context {
    contract: ContractBundle,
    labels: Labels,
}

impl Context {
    pub async fn of(environment: &Environment) -> laravel::Result<Option<Self>> {
        let Some(snapshot) = contracts::active(environment).await? else {
            return Ok(None);
        };
        let contract: ContractBundle = json::from_value(snapshot.bundle)?;
        let labels = catalogs::latest_for_contract(environment, &snapshot.digest)
            .await?
            .and_then(|catalog| catalog.catalog["capabilities"].as_object().cloned())
            .map(|capabilities| {
                capabilities
                    .into_iter()
                    .filter_map(|(key, capability)| Some((key, capability["label"].as_str()?.to_owned())))
                    .collect()
            })
            .unwrap_or_default();
        Ok(Some(Self { contract, labels }))
    }

    /// The findings for `artifact` of feature `feature` installed with `grants` and `records`.
    /// Reads the artifact's trees only when the feature declares storage.
    pub async fn findings(
        &self,
        feature: &str,
        artifact: &Artifact,
        grants: &Names,
        records: RecordGrants<'_>,
    ) -> laravel::Result<Vec<UnreachableUi>> {
        let manifest: FeatureManifest = json::from_value(artifact.manifest.clone())?;
        let needs = if manifest.storage.is_some() {
            RecordNeeds::of(&revision_contents::load(artifact).await?, records)?
        } else {
            RecordNeeds::default()
        };
        Ok(findings(
            feature,
            &manifest,
            &self.contract,
            grants,
            &self.labels,
            &needs,
        ))
    }
}

#[cfg(test)]
mod tests;
