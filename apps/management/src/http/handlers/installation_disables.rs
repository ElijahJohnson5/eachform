use laravel::auth::Authenticated;
use laravel::inertia;
use laravel::prelude::*;
use laravel::validation::InvalidInput;

use crate::actions::access::Trace;
use crate::actions::installations::{self, Reason};
use crate::http::web;
use crate::models::{ExternalTenant, Installation, User};
use crate::support::errors::PreconditionFailed;

/// A rollback or turn-off from Tenants & installs: why, and the artifact the person saw installed.
#[laravel::input]
#[validate(authenticated)]
#[derive(Debug)]
pub struct ReasonForm {
    #[validate(required, max_length(1000))]
    pub reason: String,
    /// The change applies only while this artifact is still the installed one (E7-d).
    #[validate(required, max_length(71))]
    pub expected_artifact: String,
}

impl ReasonForm {
    pub fn into_reason(self) -> Reason {
        Reason {
            reason: self.reason,
            expected_artifact: Some(self.expected_artifact),
        }
    }
}

/// An installation that moved since the page was opened, as an error on `expected_artifact`
/// (the dialog then offers only to look again); other refusals as an error on `reason`.
pub fn on_moved(result: laravel::Result<Installation>) -> laravel::Result<Installation> {
    let result = result.map_err(|error| {
        if error
            .downcast_ref::<PreconditionFailed>()
            .is_some_and(|failed| failed.code == "installation_moved")
        {
            let mut errors = InvalidInput::new();
            errors.add(
                "expected_artifact",
                "Someone changed this installation after you opened the page, so it now runs another revision.",
            );
            return errors.into();
        }
        error
    });
    web::on_field(result, "reason")
}

/// How the toast names the tenant: its name, else its id in the host.
pub async fn tenant_words(installation: &Installation) -> laravel::Result<String> {
    Ok(ExternalTenant::find(installation.tenant_id)
        .await?
        .map(|tenant| tenant.name.unwrap_or(tenant.external_id))
        .unwrap_or_default())
}

/// `POST …/installations/{tenant}/{feature}/disable` (publishers and owners).
pub async fn store(
    user: Authenticated<User>,
    Params((org, app, name, tenant, feature)): Params<(String, String, String, String, String)>,
    Valid(form): Valid<ReasonForm>,
) -> laravel::Result<Redirect> {
    let (member, _) = web::member(&user, &org).await?;
    let installation = on_moved(
        installations::disable(
            &member,
            &Trace::new(),
            (&app, &name, &tenant, &feature),
            form.into_reason(),
        )
        .await,
    )?;
    inertia::flash(
        "toast",
        format!(
            "Turned off for {}. It leaves their app with the next generation.",
            tenant_words(&installation).await?
        ),
    )?;
    Ok(Redirect::to(format!(
        "/orgs/{org}/apps/{app}/environments/{name}/installations"
    )))
}
