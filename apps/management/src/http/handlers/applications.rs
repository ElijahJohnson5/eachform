use eachform_server::RegionResolution;
use laravel::auth::Authenticated;
use laravel::inertia::{self, Page};
use laravel::prelude::*;
use laravel::validation::invalid;
use serde::Serialize;

use crate::actions::access::Trace;
use crate::actions::console_activity::{self, ActivityEntry, Filters};
use crate::actions::console_overview::{self, AttentionItem};
use crate::actions::console_setup::{self, Setup};
use crate::actions::{drafts, environments};
use crate::eachform::layout;
use crate::http::handlers::console_nav;
use crate::http::handlers::dashboard::{self, EnvironmentOverview};
use crate::http::web::{self, AppRef, EnvironmentRef, OrgContext};
use crate::models::{Feature, User};

#[laravel::input]
#[validate(authenticated)]
#[derive(Debug)]
pub struct NewApplication {
    #[validate(required, max_length(255))]
    name: String,
    #[validate(required, max_length(63))]
    slug: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShowProps {
    pub org: OrgContext,
    pub app: AppRef,
    pub environments: Vec<EnvironmentRef>,
    pub features: Vec<Feature>,
    pub attention: Vec<AttentionItem>,
    /// Each environment's published generation against what its runtimes acknowledged.
    pub health: Vec<EnvironmentOverview>,
    pub activity: Vec<ActivityEntry>,
    /// Checklists of the environments not yet set up (none once they all are).
    pub setup: Vec<Setup>,
    /// The overview's body as the organization's features lay it out (`overview.main`), with
    /// Console features on; the page renders its own default without it.
    pub region: Option<RegionResolution>,
}

/// Recent tenant activity entries on the overview (the activity page has the rest).
const RECENT_ACTIVITY: usize = 6;

/// `POST /orgs/{org}/applications` (owners).
pub async fn store(
    user: Authenticated<User>,
    Params(org): Params<String>,
    Valid(form): Valid<NewApplication>,
) -> laravel::Result<Redirect> {
    let (member, _) = web::member(&user, &org).await?;
    if member.application(&form.slug).await.is_ok() {
        invalid!(slug => "An application with this slug exists.");
    }
    let application = web::on_field(
        environments::create_application(&member, &Trace::new(), &form.name, &form.slug).await,
        "slug",
    )?;
    inertia::flash("toast", format!("Application {} created.", application.slug))?;
    Ok(Redirect::to(format!("/orgs/{org}/apps/{}", application.slug)))
}

/// `GET /orgs/{org}/apps/{app}`: the application's overview: what needs the provider's attention
/// (waiting reviews, blocked rollouts, failing runtimes, failed builds) and recent tenant activity.
pub async fn show(user: Authenticated<User>, Params((org, app)): Params<(String, String)>) -> laravel::Result<Page> {
    let (member, organization) = web::member(&user, &org).await?;
    let application = member.application(&app).await?;
    let environments = environments::list(&application).await?;
    let features = drafts::features(&application).await?;
    let attention = console_overview::attention(&member, &application).await?;
    let activity = console_activity::activity(&member, &application, &Filters::default(), RECENT_ACTIVITY).await?;
    let mut health = Vec::new();
    for environment in &environments {
        health.push(dashboard::environment_overview(environment).await?);
    }
    let setup = console_setup::unfinished(&environments).await?;
    let region = layout::overview(&member, &organization, &application.slug).await;
    console_nav::share(&member).await?;

    Ok(inertia::render(
        "applications/Show",
        ShowProps {
            org: web::context(&member, &organization),
            app: AppRef::from(&application),
            environments: environments.iter().map(EnvironmentRef::from).collect(),
            features,
            attention,
            health,
            activity,
            setup,
            region,
        },
    ))
}
