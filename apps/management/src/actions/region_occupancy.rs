//! One layout per replaceable region per tenant (ADR-0031). Two installed features that both
//! replace a region cannot both be shown, and which one wins must never depend on install order;
//! the runtime refuses such a snapshot, so publishing and installing refuse it first, in words
//! a tenant admin can act on.

use eachform_protocol::ContractBundle;
use laravel::str::Uuid;

use crate::actions::{catalogs, contracts};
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

/// Why `artifact` of feature `feature_id` cannot be this tenant's: another of its installed
/// features (enabled or turned off; turning one on again must not make two) already replaces a
/// region it replaces. `None` when nothing is in the way.
pub async fn conflict(
    environment: &Environment,
    tenant_id: Uuid,
    feature_id: Uuid,
    artifact: &Artifact,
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
        let (other, there) = match Feature::find(installation.feature_id).await? {
            Some(feature) => {
                let name = format!("“{}”", feature.display_name.unwrap_or(feature.slug));
                (name.clone(), format!("in {name}"))
            }
            None => ("Another customization".to_owned(), "there".to_owned()),
        };
        let label = region_label(environment, &contract.digest, region).await?;
        let place = lower_first(&label);
        return Ok(Some(format!(
            "{other} already rearranges {place} for this organization, and a page has one layout at a time. Change the layout {there}, or remove it from {place} first."
        )));
    }
    Ok(None)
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
    use super::lower_first;

    #[test]
    fn labels_read_mid_sentence() {
        assert_eq!(lower_first("The job page"), "the job page");
        assert_eq!(lower_first("CRM sidebar"), "CRM sidebar");
        assert_eq!(lower_first(""), "");
    }
}
