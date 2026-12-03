use laravel::auth::Authenticated;
use laravel::inertia::{self, Page};
use laravel::prelude::*;
use laravel::validation::invalid;
use serde::Serialize;

use crate::actions::access::Trace;
use crate::actions::{drafts, environments};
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
}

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

/// `GET /orgs/{org}/apps/{app}`: environments and features.
pub async fn show(user: Authenticated<User>, Params((org, app)): Params<(String, String)>) -> laravel::Result<Page> {
    let (member, organization) = web::member(&user, &org).await?;
    let application = member.application(&app).await?;
    let environments = environments::list(&application).await?;
    let features = drafts::features(&application).await?;

    Ok(inertia::render(
        "applications/Show",
        ShowProps {
            org: web::context(&member, &organization),
            app: AppRef::from(&application),
            environments: environments.iter().map(EnvironmentRef::from).collect(),
            features,
        },
    ))
}
