//! One layout per replaceable region per tenant (ADR-0031), and one profile per host menu
//! (ADR-0041). Two enabled features that both replace a region, or both arrange a menu, cannot
//! both be shown, and which one wins must never depend on install order; the runtime refuses such
//! a snapshot, so publishing, installing, rolling back, restoring and turning on refuse it first,
//! in words a tenant admin can act on (`region_occupied`, `navigation_occupied`). A turned-off
//! installation holds no place (ADR-0043): its layout or menu is gone for the team, so another
//! customization may take the place, and turning the first on again is then refused.

use eachform_protocol::ContractBundle;
use laravel::str::Uuid;

use crate::actions::{catalogs, contracts, studio_base};
use crate::models::{Artifact, DesiredState, Environment, Feature, Installation};
use crate::support::errors::Refusal;
use crate::support::json;

/// What a tenant has one of per slot.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Place {
    /// A replaceable region's layout (ADR-0031).
    Region,
    /// A host menu's profile (ADR-0041).
    Menu,
}

impl Place {
    /// The refusal code.
    pub const fn code(self) -> &'static str {
        match self {
            Self::Region => "region_occupied",
            Self::Menu => "navigation_occupied",
        }
    }
}

/// A refusal: which kind of place is taken, and the words for `reader`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Occupied {
    pub place: Place,
    pub message: String,
}

impl Occupied {
    /// The refusal as an action error.
    pub fn refusal(self) -> laravel::Error {
        Refusal::plain(self.place.code(), self.message)
    }
}

/// The regions and menus `artifact` takes: its manifest's `ui` slots the active contract
/// declares as regions or menus.
fn places(bundle: &ContractBundle, artifact: &Artifact) -> Vec<(String, Place)> {
    artifact.manifest["ui"].as_object().map_or_else(Vec::new, |ui| {
        ui.keys()
            .filter_map(|slot| {
                let definition = bundle.slots.get(slot.as_str())?;
                if definition.region.is_some() {
                    Some((slot.clone(), Place::Region))
                } else if definition.menu.is_some() {
                    Some((slot.clone(), Place::Menu))
                } else {
                    None
                }
            })
            .collect()
    })
}

/// How people know a region or menu: its catalog label ("The job page"), else its name.
async fn region_label(environment: &Environment, contract_digest: &str, region: &str) -> laravel::Result<String> {
    let label = catalogs::latest_for_contract(environment, contract_digest)
        .await?
        .and_then(|snapshot| {
            snapshot.catalog["capabilities"][format!("slot:{region}")]["label"]
                .as_str()
                .map(str::to_owned)
        });
    Ok(label.unwrap_or_else(|| region.to_owned()))
}

/// Who reads a refusal, which decides how it names the feature in the way and what to do.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reader {
    /// A tenant admin in Studio (publish, restore).
    Tenant,
    /// The provider in the Console or the CLI (install, rollback, approval).
    Provider,
}

/// Why `artifact` of feature `feature_id` cannot be this tenant's: another of its enabled
/// features already replaces a region it replaces, or arranges a menu it arranges (a turned-off
/// one holds nothing; turning it on again runs this check). `None` when nothing is in the way. The
/// feature in the way is named as Studio Home and the Console show it, never by its id.
pub async fn conflict(
    environment: &Environment,
    tenant_id: Uuid,
    feature_id: Uuid,
    artifact: &Artifact,
    reader: Reader,
) -> laravel::Result<Option<Occupied>> {
    // Boxed: install, publish and restore futures stay small (`large_futures`).
    Box::pin(find_conflict(environment, tenant_id, feature_id, artifact, reader)).await
}

async fn find_conflict(
    environment: &Environment,
    tenant_id: Uuid,
    feature_id: Uuid,
    artifact: &Artifact,
    reader: Reader,
) -> laravel::Result<Option<Occupied>> {
    let Some(contract) = contracts::active(environment).await? else {
        return Ok(None);
    };
    let bundle: ContractBundle = json::from_value(contract.bundle.clone())?;
    let wanted = places(&bundle, artifact);
    if wanted.is_empty() {
        return Ok(None);
    }
    let others = Installation::query()
        .filter(
            Installation::environment_id.eq(environment.id)
                & Installation::tenant_id.eq(tenant_id)
                & Installation::feature_id.ne(feature_id)
                & Installation::desired_state.eq(DesiredState::Enabled),
        )
        .get()
        .await?;
    for installation in others {
        let Some(installed) = Artifact::find(installation.artifact_id).await? else {
            continue;
        };
        let held = places(&bundle, &installed);
        let Some((region, place)) = wanted.iter().find(|wanted| held.contains(wanted)) else {
            continue;
        };
        let holder = Feature::find(installation.feature_id).await?;
        let label = region_label(environment, &contract.digest, region).await?;
        let name = holder.as_ref().and_then(studio_base::feature_name);
        // A feature missing from the records is named as the organization's, never the provider's.
        let own = holder.as_ref().is_none_or(|feature| feature.owner_tenant_id.is_some());
        let message = match place {
            Place::Region => message(name.as_deref(), own, &lower_first(&label), reader),
            Place::Menu => menu_message(name.as_deref(), own, &lower_first(&label), reader),
        };
        return Ok(Some(Occupied { place: *place, message }));
    }
    Ok(None)
}

/// The refusal: who holds `place` (the feature `name`, the organization's `own` or the
/// provider's), that a page has one layout at a time, and what `reader` can do about it.
fn message(name: Option<&str>, own: bool, place: &str, reader: Reader) -> String {
    let one = "and a page has one layout at a time";
    let name = name.map(|name| format!("\u{201c}{name}\u{201d}"));
    match (reader, name, own) {
        (Reader::Tenant, Some(name), false) => format!(
            "{name}, from your provider, already rearranges {place} for your organization, {one}. Change the layout in {name}, or give {place} its usual layout there first."
        ),
        (Reader::Tenant, Some(name), true) => format!(
            "{name} already rearranges {place} for your organization, {one}. Turn {name} off first, or change the layout there."
        ),
        (Reader::Tenant, None, _) => format!(
            "Another of your organization\u{2019}s customizations already rearranges {place}, {one}. Change the layout there, or give {place} its usual layout first."
        ),
        (Reader::Provider, Some(name), false) => format!(
            "{name} already rearranges {place} for this organization, {one}. Install a version of {name} without that layout first."
        ),
        (Reader::Provider, Some(name), true) => format!(
            "{name}, this organization\u{2019}s own customization, already rearranges {place} for them, {one}. They change or remove that layout in Studio."
        ),
        (Reader::Provider, None, _) => format!(
            "Another of this organization\u{2019}s customizations already rearranges {place} for them, {one}. They change or remove that layout in Studio."
        ),
    }
}

/// The menu refusal: who arranges `menu`, that a menu has one arrangement at a time, and what
/// `reader` can do about it (worded like [`message`]).
fn menu_message(name: Option<&str>, own: bool, menu: &str, reader: Reader) -> String {
    let one = "and a menu has one arrangement at a time";
    let name = name.map(|name| format!("\u{201c}{name}\u{201d}"));
    match (reader, name, own) {
        (Reader::Tenant, Some(name), false) => format!(
            "{name}, from your provider, already arranges {menu} for your organization, {one}. Change the menu in {name}, or give {menu} its usual order there first."
        ),
        (Reader::Tenant, Some(name), true) => format!(
            "{name} already arranges {menu} for your organization, {one}. Turn {name} off first, or change the menu there."
        ),
        (Reader::Tenant, None, _) => format!(
            "Another of your organization\u{2019}s customizations already arranges {menu}, {one}. Change the menu there, or give {menu} its usual order first."
        ),
        (Reader::Provider, Some(name), false) => format!(
            "{name} already arranges {menu} for this organization, {one}. Install a version of {name} without that arrangement first."
        ),
        (Reader::Provider, Some(name), true) => format!(
            "{name}, this organization\u{2019}s own customization, already arranges {menu} for them, {one}. They change or remove that arrangement in Studio."
        ),
        (Reader::Provider, None, _) => format!(
            "Another of this organization\u{2019}s customizations already arranges {menu} for them, {one}. They change or remove that arrangement in Studio."
        ),
    }
}

/// "The job page" reads "the job page" mid-sentence.
fn lower_first(label: &str) -> String {
    let mut chars = label.chars();
    match (chars.next(), chars.clone().next()) {
        (Some(first), Some(second)) if first.is_uppercase() && second.is_lowercase() => {
            first.to_lowercase().chain(chars).collect()
        }
        _ => label.to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::{Reader, lower_first, menu_message, message};

    #[test]
    fn menus_read_like_regions_in_their_own_words() {
        assert_eq!(
            menu_message(Some("Team menu"), true, "the main menu", Reader::Tenant),
            "“Team menu” already arranges the main menu for your organization, and a menu has one arrangement at a time. Turn “Team menu” off first, or change the menu there."
        );
        assert_eq!(
            menu_message(Some("Equipment management"), false, "the main menu", Reader::Provider),
            "“Equipment management” already arranges the main menu for this organization, and a menu has one arrangement at a time. Install a version of “Equipment management” without that arrangement first."
        );
        assert!(
            menu_message(None, true, "the main menu", Reader::Tenant)
                .starts_with("Another of your organization’s customizations already arranges the main menu")
        );
    }

    #[test]
    fn tenants_read_the_name_they_see_and_where_to_change_it() {
        assert_eq!(
            message(Some("Equipment management"), false, "the job page", Reader::Tenant),
            "“Equipment management”, from your provider, already rearranges the job page for your organization, and a page has one layout at a time. Change the layout in “Equipment management”, or give the job page its usual layout there first."
        );
        assert_eq!(
            message(Some("Crew board"), true, "the job page", Reader::Tenant),
            "“Crew board” already rearranges the job page for your organization, and a page has one layout at a time. Turn “Crew board” off first, or change the layout there."
        );
        assert_eq!(
            message(None, true, "the job page", Reader::Tenant),
            "Another of your organization’s customizations already rearranges the job page, and a page has one layout at a time. Change the layout there, or give the job page its usual layout first."
        );
    }

    #[test]
    fn providers_read_what_they_can_do_about_it() {
        assert_eq!(
            message(Some("Equipment management"), false, "the job page", Reader::Provider),
            "“Equipment management” already rearranges the job page for this organization, and a page has one layout at a time. Install a version of “Equipment management” without that layout first."
        );
        assert_eq!(
            message(Some("Crew board"), true, "the job page", Reader::Provider),
            "“Crew board”, this organization’s own customization, already rearranges the job page for them, and a page has one layout at a time. They change or remove that layout in Studio."
        );
        assert!(
            message(None, true, "the job page", Reader::Provider)
                .starts_with("Another of this organization’s customizations")
        );
    }

    #[test]
    fn labels_read_mid_sentence() {
        assert_eq!(lower_first("The job page"), "the job page");
        assert_eq!(lower_first("CRM sidebar"), "CRM sidebar");
        assert_eq!(lower_first(""), "");
    }
}
