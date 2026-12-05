use laravel::auth::Authenticated;
use laravel::inertia::{self, Page};
use laravel::prelude::*;
use serde::Serialize;

use crate::actions::console_activity::{self, ActivityEntry, FilterOptions, Filters};
use crate::http::handlers::console_nav;
use crate::http::web::{self, AppRef, OrgContext};
use crate::models::{DecisionActor, DecisionOutcome, User};

/// Entries the activity page lists.
const ENTRIES: usize = 100;

#[laravel::query]
#[derive(Debug, Serialize)]
pub struct ActivityQuery {
    /// External tenant id.
    #[validate(max_length(255))]
    tenant: Option<String>,
    /// Feature slug.
    #[validate(max_length(128))]
    feature: Option<String>,
    /// `permit`, `review` or `deny`.
    #[validate(max_length(16))]
    outcome: Option<String>,
    /// `policy` or `provider`.
    #[validate(max_length(16))]
    decided: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexProps {
    pub org: OrgContext,
    pub app: AppRef,
    pub activity: Vec<ActivityEntry>,
    pub filters: ActivityQuery,
    pub options: FilterOptions,
}

fn outcome(value: &str) -> Option<DecisionOutcome> {
    match value {
        "permit" => Some(DecisionOutcome::Permit),
        "review" => Some(DecisionOutcome::Review),
        "deny" => Some(DecisionOutcome::Deny),
        _ => None,
    }
}

fn decider(value: &str) -> Option<DecisionActor> {
    match value {
        "policy" => Some(DecisionActor::Policy),
        "provider" => Some(DecisionActor::User),
        _ => None,
    }
}

/// `GET /orgs/{org}/apps/{app}/activity`: what tenants published (automatically or after a
/// review), restored and asked for, and what the policy or the provider refused, newest first;
/// filtered by tenant, feature, outcome and who decided. An unknown filter value matches nothing.
pub async fn index(
    user: Authenticated<User>,
    Params((org, app)): Params<(String, String)>,
    Query(query): Query<ActivityQuery>,
) -> laravel::Result<Page> {
    let (member, organization) = web::member(&user, &org).await?;
    let application = member.application(&app).await?;
    let filters = Filters {
        tenant: query.tenant.clone().filter(|tenant| !tenant.is_empty()),
        feature: query.feature.clone().filter(|feature| !feature.is_empty()),
        outcome: query
            .outcome
            .as_deref()
            .filter(|value| !value.is_empty())
            .and_then(outcome),
        decided_by: query
            .decided
            .as_deref()
            .filter(|value| !value.is_empty())
            .and_then(decider),
    };
    let unknown = query
        .outcome
        .as_deref()
        .is_some_and(|value| !value.is_empty() && filters.outcome.is_none())
        || query
            .decided
            .as_deref()
            .is_some_and(|value| !value.is_empty() && filters.decided_by.is_none());
    let activity = if unknown {
        Vec::new()
    } else {
        console_activity::activity(&member, &application, &filters, ENTRIES).await?
    };
    let options = console_activity::options(&member, &application).await?;
    console_nav::share(&member).await?;
    Ok(inertia::render(
        "activity/Index",
        IndexProps {
            org: web::context(&member, &organization),
            app: AppRef::from(&application),
            activity,
            filters: query,
            options,
        },
    ))
}
