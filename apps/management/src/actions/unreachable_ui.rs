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

use std::collections::BTreeMap;

use eachform_protocol::{ContractBundle, FeatureManifest};
use serde::Serialize;

use crate::actions::{catalogs, contracts};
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
/// withholds for a permission, with `grants` the installation's grants. Slots and page surfaces
/// the contract does not declare are left out: installing such an artifact is refused already.
pub fn findings(
    feature: &str,
    manifest: &FeatureManifest,
    contract: &ContractBundle,
    grants: &Names,
    labels: &Labels,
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
        if missing.is_empty() {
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
        let (message, remedy) = explain(&what, &missing);
        out.push(UnreachableUi {
            code: CODE,
            feature: feature.to_owned(),
            kind,
            id: slot.clone(),
            label: label.unwrap_or_else(|| slot.clone()),
            surface: None,
            navigation: false,
            missing,
            message,
            remedy,
        });
    }
    for (id, page) in &manifest.pages {
        let Some(surface) = contract.page_surfaces.get(&page.surface) else {
            continue;
        };
        let missing = missing(&surface.permissions);
        if missing.is_empty() {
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
        let (message, remedy) = explain(&what, &missing);
        out.push(UnreachableUi {
            code: CODE,
            feature: feature.to_owned(),
            kind: UiKind::Page,
            id: id.clone(),
            label: page.title.clone(),
            surface: Some(page.surface.clone()),
            navigation: page.navigation.is_some(),
            missing,
            message,
            remedy,
        });
    }
    out
}

/// The finding's sentence (`what` never shows, and why) and its one-line remedy.
fn explain(what: &str, missing: &[Missing]) -> (String, String) {
    let (requested, granted) = split(missing);
    let why = match (requested.is_empty(), granted.is_empty()) {
        (false, true) => format!("it needs {}, which the feature does not request", list(&requested)),
        (true, false) => format!("it needs {}, which the installation does not grant", list(&granted)),
        _ => format!(
            "it needs {}, which the feature does not request, and {}, which the installation does not grant",
            list(&requested),
            list(&granted)
        ),
    };
    (format!("{what}: {why}."), remedy(&requested, &granted))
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

    /// The findings for `artifact` of feature `feature` installed with `grants`.
    pub fn findings(&self, feature: &str, artifact: &Artifact, grants: &Names) -> laravel::Result<Vec<UnreachableUi>> {
        let manifest: FeatureManifest = json::from_value(artifact.manifest.clone())?;
        Ok(findings(feature, &manifest, &self.contract, grants, &self.labels))
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use serde_json::{Value, json};

    use super::{Cause, Labels, Missing, UiKind, findings};
    use crate::support::names::Names;

    const DIGEST: &str = "sha256:0000000000000000000000000000000000000000000000000000000000000000";

    fn file(path: &str) -> Value {
        json!({ "path": path, "digest": DIGEST })
    }

    fn slot(permissions: &[&str]) -> Value {
        json!({ "version": "1.0.0", "description": "A place", "context": "ctx", "permissions": permissions })
    }

    /// The Console's slots and a page surface: a sidebar needing `features.read`, a region and a
    /// menu needing `features.write`, a free slot, and a page surface needing both.
    fn contract() -> eachform_protocol::ContractBundle {
        let mut region = slot(&["features.write"]);
        region["region"] = json!({ "modes": ["replace"], "blocks": [] });
        let mut menu = slot(&["features.write"]);
        menu["menu"] = json!({ "entries": [{ "id": "home", "label": "Home" }] });
        serde_json::from_value(json!({
            "protocolVersion": 1,
            "appId": "console",
            "environment": "development",
            "schemas": { "ctx": { "type": "object" } },
            "permissions": {
                "features.read": { "description": "Read features" },
                "features.write": { "description": "Change features" }
            },
            "slots": {
                "feature.details.sidebar": slot(&["features.read"]),
                "feature.details.main": region,
                "console.menu": menu,
                "feature.footer": slot(&[])
            },
            "resources": {}, "actions": {}, "hooks": {}, "components": {},
            "pageSurfaces": {
                "console.pages": { "version": "1.0.0", "description": "Pages", "context": "ctx",
                    "permissions": ["features.read", "features.write"] }
            }
        }))
        .unwrap()
    }

    fn manifest(permissions: &[&str], ui: &[&str], pages: &Value) -> eachform_protocol::FeatureManifest {
        let ui: serde_json::Map<String, Value> = ui
            .iter()
            .map(|slot| ((*slot).to_owned(), file(&format!("ui/{slot}.json"))))
            .collect();
        serde_json::from_value(json!({
            "protocol": 1,
            "id": "notes",
            "version": "1.0.0",
            "requires": { "slots": {}, "resources": {}, "actions": {}, "hooks": {}, "components": {} },
            "permissions": permissions,
            "ui": ui,
            "logic": {},
            "pages": pages
        }))
        .unwrap()
    }

    fn grants(names: &[&str]) -> Names {
        Names::new(names.iter().copied())
    }

    fn missing(permission: &str, cause: Cause) -> Missing {
        Missing {
            permission: permission.to_owned(),
            cause,
        }
    }

    #[test]
    fn a_slot_permission_the_feature_does_not_request_is_reported_with_its_label() {
        let labels = Labels::from([("slot:feature.details.sidebar".to_owned(), "Feature sidebar".to_owned())]);
        let found = findings(
            "notes",
            &manifest(&[], &["feature.details.sidebar"], &json!({})),
            &contract(),
            &grants(&[]),
            &labels,
        );
        assert_eq!(found.len(), 1);
        let finding = &found[0];
        assert_eq!(
            (finding.kind, finding.id.as_str()),
            (UiKind::Slot, "feature.details.sidebar")
        );
        assert_eq!(finding.label, "Feature sidebar");
        assert_eq!(finding.missing, vec![missing("features.read", Cause::NotRequested)]);
        assert_eq!(
            finding.message,
            "Its panel in “Feature sidebar” (feature.details.sidebar) never shows: it needs features.read, which the feature does not request."
        );
        assert_eq!(finding.remedy, "Request features.read in the feature, then grant it.");
    }

    #[test]
    fn a_requested_permission_the_installation_does_not_grant_is_reported() {
        let found = findings(
            "notes",
            &manifest(&["features.read"], &["feature.details.sidebar"], &json!({})),
            &contract(),
            &grants(&[]),
            &Labels::new(),
        );
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].label, "feature.details.sidebar");
        assert_eq!(found[0].missing, vec![missing("features.read", Cause::NotGranted)]);
        assert_eq!(
            found[0].message,
            "Its panel in feature.details.sidebar never shows: it needs features.read, which the installation does not grant."
        );
        assert_eq!(found[0].remedy, "Grant features.read.");
    }

    #[test]
    fn granted_and_free_slots_are_not_reported() {
        let manifest = manifest(
            &["features.read"],
            &["feature.details.sidebar", "feature.footer"],
            &json!({}),
        );
        let found = findings(
            "notes",
            &manifest,
            &contract(),
            &grants(&["features.read"]),
            &Labels::new(),
        );
        assert!(found.is_empty(), "{found:?}");
    }

    #[test]
    fn a_grant_the_feature_does_not_request_does_not_count() {
        // The runtime never holds such a grant: installing refuses it.
        let found = findings(
            "notes",
            &manifest(&[], &["feature.details.sidebar"], &json!({})),
            &contract(),
            &grants(&["features.read"]),
            &Labels::new(),
        );
        assert_eq!(found[0].missing, vec![missing("features.read", Cause::NotRequested)]);
    }

    #[test]
    fn regions_and_menus_are_slots_and_are_named_as_such() {
        let manifest = manifest(
            &["features.read", "features.write"],
            &["console.menu", "feature.details.main", "feature.details.sidebar"],
            &json!({}),
        );
        let found = findings(
            "notes",
            &manifest,
            &contract(),
            &grants(&["features.read"]),
            &Labels::new(),
        );
        let kinds: Vec<(UiKind, &str)> = found.iter().map(|f| (f.kind, f.id.as_str())).collect();
        assert_eq!(
            kinds,
            vec![(UiKind::Menu, "console.menu"), (UiKind::Region, "feature.details.main")]
        );
        assert!(
            found[0]
                .message
                .starts_with("Its arrangement of console.menu never applies")
        );
        assert!(
            found[1]
                .message
                .starts_with("Its layout of feature.details.main never shows")
        );
        assert_eq!(found[1].remedy, "Grant features.write.");
    }

    #[test]
    fn a_page_needs_its_surface_permissions_and_takes_its_menu_link_with_it() {
        let pages = json!({
            "list": { "surface": "console.pages", "slug": "notes", "title": "Notes",
                "navigation": { "label": "Notes", "order": 1 }, "ui": file("pages/list.json") },
            "detail": { "surface": "console.pages", "slug": "note", "title": "Note", "ui": file("pages/detail.json") }
        });
        let labels = Labels::from([("pageSurface:console.pages".to_owned(), "Console pages".to_owned())]);
        let found = findings(
            "notes",
            &manifest(&["features.read"], &[], &pages),
            &contract(),
            &grants(&[]),
            &labels,
        );
        assert_eq!(found.len(), 2);
        let detail = &found[0];
        assert_eq!(
            (detail.kind, detail.id.as_str(), detail.navigation),
            (UiKind::Page, "detail", false)
        );
        assert_eq!(detail.surface.as_deref(), Some("console.pages"));
        assert_eq!(
            detail.missing,
            vec![
                missing("features.read", Cause::NotGranted),
                missing("features.write", Cause::NotRequested)
            ]
        );
        assert_eq!(
            detail.message,
            "Its page “Note” on “Console pages” (console.pages) never opens: it needs features.write, which the feature does not request, and features.read, which the installation does not grant."
        );
        assert_eq!(
            detail.remedy,
            "Request features.write in the feature, then grant features.write and features.read."
        );
        let list = &found[1];
        assert!(list.navigation);
        assert!(
            list.message
                .starts_with("Its page “Notes” on “Console pages” (console.pages) never opens, nor its menu link:")
        );
    }

    #[test]
    fn slots_and_surfaces_the_contract_lacks_are_left_to_the_compatibility_check() {
        let pages = json!({ "p": { "surface": "gone.pages", "slug": "p", "title": "P", "ui": file("p.json") } });
        let found = findings(
            "notes",
            &manifest(&[], &["gone.slot"], &pages),
            &contract(),
            &grants(&[]),
            &Labels::new(),
        );
        assert!(found.is_empty());
    }
}
