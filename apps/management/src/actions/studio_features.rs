//! Features a Studio tenant admin can reach (ADR-0033): the provider's features of the
//! application, and the tenant's own features made in Studio. A tenant's own feature is allocated
//! here when an admin starts something new: owned by the session's tenant (never anything the
//! browser sends), with an immutable generated slug (`studio-tenant-<uuidv7>`, 74 random bits, so
//! collision-resistant without coordination) and an editable display name. Another tenant's own
//! feature, and an M1 fixture feature, are not found, like any id outside the session's scope.

use laravel::model::{create, update};
use laravel::str::{self, Uuid};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::actions::access::Trace;
use crate::actions::audit;
use crate::actions::publication_requests::{lock_scope, tenant_actor};
use crate::actions::studio::Principal;
use crate::models::{Feature, Installation};
use crate::support::errors::{OrNotFound, Refusal};

/// What a tenant's new feature is called until someone names it.
pub const DEFAULT_NAME: &str = "New feature";
pub const MAX_NAME_BYTES: usize = 1024;

/// `POST /api/v1/studio/features/{feature}/name`.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Rename {
    pub name: String,
}

/// The tenant's own features made in Studio (not M1 fixtures), in the session's environment.
pub fn tenant_made(principal: &Principal) -> laravel::db::Condition {
    Feature::application_id.eq(principal.application_id)
        & Feature::owner_environment_id.eq(principal.environment_id)
        & Feature::owner_tenant_id.eq(principal.tenant_id)
        & Feature::studio_fixture_key.is_null()
}

/// A provider feature of the session's application, or one of the tenant's own; else not found.
pub async fn in_scope(principal: &Principal, slug: &str) -> laravel::Result<Feature> {
    Feature::query()
        .filter(
            Feature::application_id.eq(principal.application_id)
                & Feature::slug.eq(slug)
                & (Feature::owner_tenant_id.is_null()
                    | Feature::id.is_in(
                        Feature::query()
                            .filter(tenant_made(principal))
                            .select_column(Feature::id),
                    )),
        )
        .first()
        .await?
        .or_not_found()
}

/// A display name, or the refusal that says what a name may be.
fn checked_name(name: &str) -> laravel::Result<String> {
    Feature::clean_name(name).ok_or_else(|| {
        Refusal::plain(
            "invalid_name",
            "A name is 1 to 80 characters of text, for example “Loaner tools”.",
        )
    })
}

/// Allocates a new feature owned by the principal's tenant (inside the caller's transaction,
/// which holds the tenant lock).
pub async fn allocate(principal: &Principal, name: Option<&str>) -> laravel::Result<Feature> {
    let display_name = match name {
        Some(name) => checked_name(name)?,
        None => DEFAULT_NAME.to_owned(),
    };
    create!(Feature {
        application_id: principal.application_id,
        slug: format!("{}{}", Feature::STUDIO_SLUG_PREFIX, str::uuid7().simple()),
        owner_environment_id: Some(principal.environment_id),
        owner_tenant_id: Some(principal.tenant_id),
        display_name: Some(display_name),
    })
    .await
}

/// Renames one of the tenant's own features. The slug, and with it every build, record and
/// installation, stays as it is. A provider feature or another tenant's is not found.
pub async fn rename(principal: &Principal, trace: &Trace, slug: &str, ask: Rename) -> laravel::Result<Value> {
    let name = checked_name(&ask.name)?;
    let feature = Box::pin(laravel::db::transaction(async |_| {
        lock_scope(principal).await?;
        let mut feature = Feature::query()
            .filter(tenant_made(principal) & Feature::slug.eq(slug))
            .first()
            .await?
            .or_not_found()?;
        if feature.display_name.as_deref() == Some(name.as_str()) {
            return Ok(feature);
        }
        let previous = feature.display_name.clone();
        update!(feature {
            display_name: Some(name.clone())
        })
        .await?;
        audit::record(
            &tenant_actor(principal),
            trace,
            audit::Change {
                action: "studio.feature.renamed",
                subject_type: "feature",
                subject_id: feature.id.to_string(),
                organization_id: Some(principal.organization_id),
                application_id: Some(principal.application_id),
                environment_id: Some(principal.environment_id),
                previous: Some(json!({ "name": previous })),
                current: Some(json!({ "name": name, "slug": feature.slug })),
                ..Default::default()
            },
        )
        .await?;
        Ok(feature)
    }))
    .await?;
    Ok(json!({ "feature": feature.slug, "name": feature.display_name }))
}

/// Where a feature came from for this tenant: `tenant` (made by the tenant's team), `template`
/// (a provider feature the tenant installed from Studio) or `provider` (installed by the provider).
pub fn origin(feature: &Feature, installation: Option<&Installation>, first_request: Option<Uuid>) -> &'static str {
    if feature.owner_tenant_id.is_some() {
        "tenant"
    } else if installation.is_some() && first_request.is_some() {
        "template"
    } else {
        "provider"
    }
}
