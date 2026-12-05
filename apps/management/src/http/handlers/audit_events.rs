use std::collections::BTreeMap;

use laravel::auth::Authenticated;
use laravel::inertia::{self, Page};
use laravel::pagination::SimplePaginator;
use laravel::prelude::*;
use laravel::str::Uuid;
use serde::Serialize;

use crate::actions::audit::{self, Filters};
use crate::actions::environments;
use crate::http::handlers::console_nav;
use crate::http::web::{self, OrgContext};
use crate::models::{AuditEvent, Environment, User};

#[laravel::query]
#[derive(Debug, Serialize)]
pub struct AuditQuery {
    #[validate(max_length(63))]
    app: Option<String>,
    #[validate(max_length(32))]
    environment: Option<String>,
    #[validate(max_length(64))]
    action: Option<String>,
    #[validate(max_length(80))]
    actor: Option<String>,
    #[validate(max_length(32))]
    trace: Option<String>,
}

/// An application and its environments, for the filter controls.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScopeOption {
    pub id: Uuid,
    pub slug: String,
    pub environments: Vec<EnvironmentOption>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvironmentOption {
    pub id: Uuid,
    pub name: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexProps {
    pub org: OrgContext,
    pub filters: AuditQuery,
    pub scopes: Vec<ScopeOption>,
    pub events: SimplePaginator<AuditEvent>,
    /// Display names of the users acting on this page, by user id.
    pub actors: BTreeMap<String, String>,
}

/// `GET /orgs/{org}/audit`: the organization's audit log, filtered and paginated.
pub async fn index(
    user: Authenticated<User>,
    Params(org): Params<String>,
    Query(query): Query<AuditQuery>,
) -> laravel::Result<Page> {
    let (member, organization) = web::member(&user, &org).await?;

    let mut scopes = Vec::new();
    for application in environments::applications(&member).await? {
        let environments = environments::list(&application).await?;
        scopes.push(ScopeOption {
            id: application.id,
            slug: application.slug,
            environments: environments
                .into_iter()
                .map(|Environment { id, name, .. }| EnvironmentOption { id, name })
                .collect(),
        });
    }

    // An unknown application or environment matches nothing rather than everything.
    let application = query
        .app
        .as_deref()
        .map(|slug| scopes.iter().find(|scope| scope.slug == slug));
    let environment = match (application, query.environment.as_deref()) {
        (Some(Some(scope)), Some(name)) => Some(
            scope
                .environments
                .iter()
                .find(|environment| environment.name == name)
                .map_or_else(Uuid::nil, |environment| environment.id),
        ),
        (_, Some(_)) => Some(Uuid::nil()),
        _ => None,
    };
    let filters = Filters {
        application_id: application.map(|scope| scope.map_or_else(Uuid::nil, |scope| scope.id)),
        environment_id: environment,
        action: query.action.clone(),
        actor: query.actor.clone(),
        trace_id: query.trace.clone(),
    };
    let events = audit::search(&member, &filters).await?;

    let user_ids: Vec<i64> = events
        .items()
        .iter()
        .filter_map(|event| event.actor_id.split(':').next()?.parse().ok())
        .collect();
    let actors = User::query()
        .filter(User::id.is_in(user_ids))
        .get()
        .await?
        .into_iter()
        .map(|user| (user.id.to_string(), user.name))
        .collect();

    console_nav::share(&member).await?;
    Ok(inertia::render(
        "audit/Index",
        IndexProps {
            org: web::context(&member, &organization),
            filters: query,
            scopes,
            events,
            actors,
        },
    ))
}
