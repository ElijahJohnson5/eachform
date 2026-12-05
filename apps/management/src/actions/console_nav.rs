//! What the Console's navigation shows on every organization page: the member's applications,
//! each with its environments (for the environment switcher) and how many tenant requests wait
//! for review. Read-only; everything is scoped to the member's organization.

use laravel::str::Uuid;
use serde::Serialize;

use crate::actions::access::Member;
use crate::actions::environments;
use crate::models::{Environment, HostApplication, PublicationRequest, PublicationState};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OrgNav {
    pub apps: Vec<AppNav>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppNav {
    pub slug: String,
    pub name: String,
    pub environments: Vec<NavEnvironment>,
    pub pending_reviews: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NavEnvironment {
    pub name: String,
    pub is_test: bool,
}

/// The navigation of the member's organization.
pub async fn of(member: &Member) -> laravel::Result<OrgNav> {
    let mut apps = Vec::new();
    for application in environments::applications(member).await? {
        apps.push(app_nav(&application).await?);
    }
    Ok(OrgNav { apps })
}

async fn app_nav(application: &HostApplication) -> laravel::Result<AppNav> {
    let environment_list = environments::list(application).await?;
    Ok(AppNav {
        slug: application.slug.clone(),
        name: application.name.clone(),
        pending_reviews: pending_reviews(&environment_list).await?,
        environments: environment_list
            .iter()
            .map(|environment| NavEnvironment {
                name: environment.name.clone(),
                is_test: environment.is_test,
            })
            .collect(),
    })
}

/// Requests awaiting a provider decision in any of `environments`.
pub async fn pending_reviews(environments: &[Environment]) -> laravel::Result<u64> {
    let ids: Vec<Uuid> = environments.iter().map(|environment| environment.id).collect();
    if ids.is_empty() {
        return Ok(0);
    }
    PublicationRequest::query()
        .filter(
            PublicationRequest::environment_id.is_in(ids)
                & PublicationRequest::state.eq(PublicationState::AwaitingApproval),
        )
        .count()
        .await
}
