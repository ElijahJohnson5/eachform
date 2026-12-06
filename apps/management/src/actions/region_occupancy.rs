//! One layout per replaceable region per tenant (ADR-0031). Two installed features that both
//! replace a region cannot both be shown, and which one wins must never depend on install order;
//! the runtime refuses such a snapshot, so publishing and installing refuse it first, in words
//! a tenant admin can act on.

use eachform_protocol::ContractBundle;
use laravel::str::Uuid;

use crate::actions::{catalogs, contracts, studio_base};
use crate::models::{Artifact, Environment, Feature, Installation};
use crate::support::json;

/// The regions `artifact` replaces: its manifest's `ui` slots the active contract declares as
/// regions.
fn regions(bundle: &ContractBundle, artifact: &Artifact) -> Vec<String> {
    artifact.manifest["ui"].as_object().map_or_else(Vec::new, |ui| {
        ui.keys()
            .filter(|slot| {
                bundle
                    .slots
                    .get(slot.as_str())
                    .is_some_and(|definition| definition.region.is_some())
            })
            .cloned()
            .collect()
    })
}

/// How people know a region: its catalog label ("The job page"), else its name.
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

/// Why `artifact` of feature `feature_id` cannot be this tenant's: another of its installed
/// features (enabled or turned off; turning one on again must not make two) already replaces a
/// region it replaces. `None` when nothing is in the way. The feature in the way is named as
/// Studio Home and the Console show it, never by its id.
pub async fn conflict(
    environment: &Environment,
    tenant_id: Uuid,
    feature_id: Uuid,
    artifact: &Artifact,
    reader: Reader,
) -> laravel::Result<Option<String>> {
    // Boxed: install, publish and restore futures stay small (`large_futures`).
    Box::pin(find_conflict(environment, tenant_id, feature_id, artifact, reader)).await
}

async fn find_conflict(
    environment: &Environment,
    tenant_id: Uuid,
    feature_id: Uuid,
    artifact: &Artifact,
    reader: Reader,
) -> laravel::Result<Option<String>> {
    let Some(contract) = contracts::active(environment).await? else {
        return Ok(None);
    };
    let bundle: ContractBundle = json::from_value(contract.bundle.clone())?;
    let wanted = regions(&bundle, artifact);
    if wanted.is_empty() {
        return Ok(None);
    }
    let others = Installation::query()
        .filter(
            Installation::environment_id.eq(environment.id)
                & Installation::tenant_id.eq(tenant_id)
                & Installation::feature_id.ne(feature_id),
        )
        .get()
        .await?;
    for installation in others {
        let Some(installed) = Artifact::find(installation.artifact_id).await? else {
            continue;
        };
        let held = regions(&bundle, &installed);
        let Some(region) = wanted.iter().find(|region| held.contains(region)) else {
            continue;
        };
        let holder = Feature::find(installation.feature_id).await?;
        let label = region_label(environment, &contract.digest, region).await?;
        let name = holder.as_ref().and_then(studio_base::feature_name);
        // A feature missing from the records is named as the organization's, never the provider's.
        let own = holder.as_ref().is_none_or(|feature| feature.owner_tenant_id.is_some());
        return Ok(Some(message(name.as_deref(), own, &lower_first(&label), reader)));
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
            "{name} already rearranges {place} for your organization, {one}. Change the layout in {name}, or give {place} its usual layout there first."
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
    use super::{Reader, lower_first, message};

    #[test]
    fn tenants_read_the_name_they_see_and_where_to_change_it() {
        assert_eq!(
            message(Some("Equipment management"), false, "the job page", Reader::Tenant),
            "“Equipment management”, from your provider, already rearranges the job page for your organization, and a page has one layout at a time. Change the layout in “Equipment management”, or give the job page its usual layout there first."
        );
        assert_eq!(
            message(Some("Crew board"), true, "the job page", Reader::Tenant),
            "“Crew board” already rearranges the job page for your organization, and a page has one layout at a time. Change the layout in “Crew board”, or give the job page its usual layout there first."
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
