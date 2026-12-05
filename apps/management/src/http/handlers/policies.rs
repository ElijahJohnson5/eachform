use laravel::auth::Authenticated;
use laravel::inertia::{self, Page};
use laravel::prelude::*;
use serde::Serialize;

use crate::actions::access::Trace;
use crate::actions::console_policy::{self, PolicyPage};
use crate::actions::publish_policies;
use crate::http::handlers::console_nav;
use crate::http::web::{self, AppRef, EnvironmentRef, OrgContext};
use crate::models::User;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShowProps {
    pub org: OrgContext,
    pub app: AppRef,
    pub environment: EnvironmentRef,
    pub page: PolicyPage,
}

/// `GET …/environments/{environment}/policy`: the environment's publish policy as presets,
/// rules, action switches, limits, tenant scope and preview data, with its revisions and whether
/// automatic publishing can work. Any member reads it; editing needs the approve ability.
pub async fn show(
    user: Authenticated<User>,
    Params((org, app, name)): Params<(String, String, String)>,
) -> laravel::Result<Page> {
    let (member, organization) = web::member(&user, &org).await?;
    let (application, environment) = member.environment(&app, &name).await?;
    let (_, page) = console_policy::page(&member, &app, &name).await?;
    console_nav::share(&member).await?;
    Ok(inertia::render(
        "policy/Show",
        ShowProps {
            org: web::context(&member, &organization),
            app: AppRef::from(&application),
            environment: EnvironmentRef::from(&environment),
            page,
        },
    ))
}

/// `PUT …/environments/{environment}/policy` (publishers and owners): the body is the
/// `publish-policy` document the page edited, stored as the next revision through the same action
/// as the API and CLI (every protocol check, the environment lock, the audit). A document the
/// protocol refuses comes back as the `policy` form error.
pub async fn update(
    user: Authenticated<User>,
    Params((org, app, name)): Params<(String, String, String)>,
    request: Request,
) -> laravel::Result<Redirect> {
    let (member, _) = web::member(&user, &org).await?;
    let body = request.content().map_or(&[][..], |bytes| bytes.as_ref());
    let (revision, created) = web::on_field(
        publish_policies::put(&member, &Trace::new(), &app, &name, body).await,
        "policy",
    )?;
    let message = if created {
        format!(
            "Saved as revision {}. New requests in {name} are decided under it.",
            revision.revision
        )
    } else {
        "Nothing changed: this is already the current policy.".to_owned()
    };
    inertia::flash("toast", message)?;
    Ok(Redirect::to(format!(
        "/orgs/{org}/apps/{app}/environments/{name}/policy"
    )))
}
