//! Whether a waiting publication request still matches what it was bound to (ADR-0020), for the
//! Console's review page: the same derivation a provider approval repeats, without marking the
//! request stale (only an approval does). A request from an offer re-derives its binding; a
//! restore repeats the restore's checks (the tenant still runs the revision it restored from, and
//! the earlier revision still fits the contract and the records saved since).

use serde::Serialize;

use crate::actions::{publication_binding, studio_rollbacks};
use crate::models::{Artifact, Environment, ExternalTenant, Feature, PublicationKind, PublicationRequest, StudioOffer};
use crate::support::errors::{OrNotFound, Refusal};

/// Whether the request still matches what it was bound to, without marking it (approval does).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Freshness {
    pub current: bool,
    /// The binding members (or the failed check: build, contract, storage, checks) that changed.
    pub changed: Vec<String>,
}

/// Whether `request` (waiting) still derives the binding it was made with, and if not, what changed.
pub async fn of(
    environment: &Environment,
    tenant: &ExternalTenant,
    request: &PublicationRequest,
) -> laravel::Result<Freshness> {
    let stale = |changed: Vec<String>| Freshness {
        current: false,
        changed,
    };
    if request.kind == PublicationKind::Rollback {
        return restore_freshness(environment, tenant, request).await;
    }
    let Some(offer) = (match request.offer_id {
        Some(id) => StudioOffer::find(id).await?,
        None => None,
    }) else {
        return Ok(stale(vec!["offer".to_owned()]));
    };
    let subject = match publication_binding::subject(environment, tenant, offer).await {
        Ok(subject) => subject,
        Err(error) => return Ok(stale(vec![failed_check(error)?])),
    };
    Ok(match publication_binding::derive(&subject).await {
        Ok((_, digest)) if digest == request.binding_digest => Freshness {
            current: true,
            changed: Vec::new(),
        },
        Ok((binding, _)) => stale(publication_binding::differences(&request.binding, &binding)),
        Err(error) => stale(vec![failed_check(error)?]),
    })
}

/// A restore is fresh while the same checks a provider approval repeats give the same binding:
/// the tenant still runs the revision it restored from, and the earlier one still fits.
async fn restore_freshness(
    environment: &Environment,
    tenant: &ExternalTenant,
    request: &PublicationRequest,
) -> laravel::Result<Freshness> {
    let feature = Feature::find(request.feature_id).await?.or_not_found()?;
    let base = match request.base_artifact_id {
        Some(id) => Artifact::find(id).await?.or_not_found()?.digest,
        None => String::new(),
    };
    let target = request.binding["artifact"].as_str().unwrap_or_default();
    Ok(
        match studio_rollbacks::prepare(environment, tenant, feature, target, &base).await {
            Ok(restore) if restore.binding_digest == request.binding_digest => Freshness {
                current: true,
                changed: Vec::new(),
            },
            Ok(restore) => Freshness {
                current: false,
                changed: publication_binding::differences(&request.binding, &restore.binding),
            },
            Err(error) => {
                let Some(refusal) = error.downcast_ref::<Refusal>() else {
                    return Err(error);
                };
                Freshness {
                    current: false,
                    changed: vec![
                        if refusal.code == "stale_revision" {
                            "base"
                        } else {
                            "checks"
                        }
                        .to_owned(),
                    ],
                }
            }
        },
    )
}

/// The member a refused check stands for, as the approval names it; other errors pass through.
fn failed_check(error: laravel::Error) -> laravel::Result<String> {
    let Some(code) = error.downcast_ref::<Refusal>().map(|refusal| refusal.code) else {
        return Err(error);
    };
    Ok(match code {
        "stale_build" => "build",
        "stale_contract" => "contract",
        "incompatible_storage" => "storage",
        _ => "checks",
    }
    .to_owned())
}
