use laravel::auth::Authenticated;
use laravel::inertia::{self, Page};
use laravel::prelude::*;
use laravel::time::Timestamp;
use serde::Serialize;

use crate::actions::access::Trace;
use crate::actions::console_reviews::TenantRef;
use crate::actions::console_vocabulary::{self, Vocabulary};
use crate::actions::installations::{self, DesiredInstallation};
use crate::actions::{drafts, environments, feature_status, releases, snapshots};
use crate::http::handlers::{console_nav, installation_disables};
use crate::http::web::{self, AppRef, EnvironmentRef, OrgContext};
use crate::models::{Artifact, DesiredState, ExternalTenant, Installation, TurnedOffBy, User};
use crate::support::names::Names;

#[laravel::input]
#[validate(authenticated)]
#[derive(Debug)]
pub struct InstallForm {
    #[validate(required, max_length(71))]
    artifact_digest: String,
    #[serde(default)]
    #[validate(max_items(64))]
    grants: Vec<String>,
    #[serde(default)]
    #[validate(max_items(64))]
    collections: Vec<String>,
    #[validate(max_length(1000))]
    reason: Option<String>,
}

/// An approved artifact a publisher can install, and whether the active contract satisfies it.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Installable {
    pub digest: String,
    pub version: String,
    pub permissions: Names,
    pub collections: Names,
    pub compatible: bool,
    pub approved_at: Option<Timestamp>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FeatureColumn {
    pub slug: String,
    /// A tenant's own feature (ADR-0033): its display name and the tenant that made it.
    pub name: Option<String>,
    pub made_by: Option<TenantRef>,
    pub installable: Vec<Installable>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Cell {
    pub tenant: String,
    pub feature: String,
    pub artifact_digest: String,
    pub version: String,
    pub previous_artifact: Option<String>,
    pub grants: Names,
    pub collections: Names,
    pub desired_state: DesiredState,
    pub observed_generation: Option<i64>,
    pub observed_artifact: Option<String>,
    pub observed_at: Option<Timestamp>,
    pub changed_at: Timestamp,
    /// The generation that first published the current desired state; `None` while pending.
    pub carried_by: Option<i64>,
    /// Who turned it off (ADR-0043), when it is off.
    pub turned_off: Option<TurnedOff>,
}

/// Who turned an installation off and when: the tenant in Studio, or someone at the provider
/// (by name when the Console knows them).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnedOff {
    pub by: TurnedOffBy,
    pub at: Option<Timestamp>,
    pub who: Option<String>,
}

impl TurnedOff {
    async fn of(installation: &Installation) -> laravel::Result<Option<Self>> {
        let Some(by) = installation.turned_off_by else {
            return Ok(None);
        };
        // A provider's actor id is the user's id (`<user>` or `<user>:<token>`).
        let user = installation
            .turned_off_actor
            .as_deref()
            .filter(|_| by == TurnedOffBy::Provider)
            .and_then(|actor| actor.split(':').next())
            .and_then(|id| id.parse::<i64>().ok());
        let who = match user {
            Some(id) => User::find(id).await?.map(|user| user.name),
            None => None,
        };
        Ok(Some(Self {
            by,
            at: installation.turned_off_at,
            who,
        }))
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexProps {
    pub org: OrgContext,
    pub app: AppRef,
    pub environment: EnvironmentRef,
    pub tenants: Vec<ExternalTenant>,
    pub features: Vec<FeatureColumn>,
    pub installations: Vec<Cell>,
    pub desired_generation: Option<i64>,
    pub pending_publications: u64,
    /// The host's descriptions of permissions and capabilities, to phrase grants.
    pub vocabulary: Vocabulary,
}

/// Generations searched for the one that carried each change.
const GENERATIONS_SEARCHED: u64 = 200;

/// `GET …/environments/{environment}/installations`: tenant × feature, desired and observed.
pub async fn index(
    user: Authenticated<User>,
    Params((org, app, name)): Params<(String, String, String)>,
) -> laravel::Result<Page> {
    let (member, organization) = web::member(&user, &org).await?;
    let (application, environment) = member.environment(&app, &name).await?;
    let tenants = environments::tenants(&environment).await?;
    // A tenant's own feature (ADR-0033) belongs to the environment it was made in.
    let features: Vec<_> = drafts::console_features(&application)
        .await?
        .into_iter()
        .filter(|feature| feature.owner_environment_id.is_none_or(|id| id == environment.id))
        .collect();
    let installed = installations::for_environment(&environment).await?;
    let generations = snapshots::recent(&environment, GENERATIONS_SEARCHED).await?;

    let mut columns = Vec::new();
    for feature in &features {
        let mut installable = Vec::new();
        for artifact in releases::artifacts(feature.id).await? {
            // A Studio draft build (ADR-0024) is installed only through its tenant's request.
            if !artifact.is_approved() || artifact.scope_tenant_id.is_some() {
                continue;
            }
            let compatible = installations::require_compatible(&environment, &artifact).await.is_ok();
            installable.push(Installable {
                permissions: artifact.requested_permissions(),
                digest: artifact.digest,
                version: artifact.version,
                collections: artifact.collections,
                compatible,
                approved_at: artifact.approved_at,
            });
        }
        columns.push(FeatureColumn {
            slug: feature.slug.clone(),
            name: feature.display_name.clone(),
            made_by: feature_status::made_by(feature).await?,
            installable,
        });
    }

    let mut cells = Vec::new();
    for installation in installed {
        let (Some(tenant), Some(feature)) = (
            tenants.iter().find(|tenant| tenant.id == installation.tenant_id),
            features.iter().find(|feature| feature.id == installation.feature_id),
        ) else {
            continue;
        };
        let Some(artifact) = Artifact::find(installation.artifact_id).await? else {
            continue;
        };
        let previous_artifact = match installation.previous_artifact_id {
            Some(id) => Artifact::find(id).await?.map(|artifact| artifact.digest),
            None => None,
        };
        let turned_off = TurnedOff::of(&installation).await?;
        cells.push(Cell {
            turned_off,
            tenant: tenant.external_id.clone(),
            feature: feature.slug.clone(),
            artifact_digest: artifact.digest,
            version: artifact.version,
            previous_artifact,
            grants: installation.grants,
            collections: installation.collections,
            desired_state: installation.desired_state,
            observed_generation: installation.observed_generation,
            observed_artifact: installation.observed_artifact_digest,
            observed_at: installation.observed_at,
            changed_at: installation.updated_at,
            carried_by: snapshots::carried_by(&generations, installation.updated_at),
        });
    }

    console_nav::share(&member).await?;
    Ok(inertia::render(
        "installations/Index",
        IndexProps {
            org: web::context(&member, &organization),
            app: AppRef::from(&application),
            environment: EnvironmentRef::from(&environment),
            desired_generation: generations.first().map(|snapshot| snapshot.generation),
            pending_publications: snapshots::pending(&environment).await?,
            vocabulary: console_vocabulary::of(&environment).await?,
            tenants,
            features: columns,
            installations: cells,
        },
    ))
}

/// `PUT …/installations/{tenant}/{feature}` (publishers and owners): installs or moves the
/// feature for the tenant at an approved artifact with a subset of its requested grants.
pub async fn update(
    user: Authenticated<User>,
    Params((org, app, name, tenant, feature)): Params<(String, String, String, String, String)>,
    Valid(form): Valid<InstallForm>,
) -> laravel::Result<Redirect> {
    let (member, _) = web::member(&user, &org).await?;
    let installation = web::on_field(
        installations::put_with_reason(
            &member,
            &Trace::new(),
            (&app, &name, &tenant, &feature),
            DesiredInstallation {
                artifact_digest: form.artifact_digest,
                grants: form.grants,
                collections: form.collections,
                // The install form does not show record-operation grants yet: keep the current
                // ones for the collections still granted (ADR-0017).
                collection_operations: None,
            },
            form.reason.as_deref(),
        )
        .await,
        "artifact_digest",
    )?;
    let version = Artifact::find(installation.artifact_id)
        .await?
        .map(|artifact| artifact.version)
        .unwrap_or_default();
    inertia::flash(
        "toast",
        format!(
            "Saved. {} gets version {version} with the next generation.",
            installation_disables::tenant_words(&installation).await?
        ),
    )?;
    Ok(Redirect::to(format!(
        "/orgs/{org}/apps/{app}/environments/{name}/installations"
    )))
}
