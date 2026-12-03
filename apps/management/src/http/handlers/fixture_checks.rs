use laravel::auth::Authenticated;
use laravel::inertia;
use laravel::prelude::*;
use serde_json::{Map, Value, json};

use crate::actions::previews;
use crate::http::web;
use crate::models::User;
use crate::support::errors::RegistryError;
use crate::support::json;

/// Bytes of fixture JSON per field: fixtures are synthetic, small documents.
const MAX_FIXTURE_JSON: usize = 256 * 1024;

#[laravel::input]
#[validate(authenticated)]
#[derive(Debug)]
pub struct FixtureCheck {
    /// Resource outputs by resource name, as JSON text.
    #[validate(required, max_length(262_144))]
    resources: String,
    /// Slot contexts by slot name, as JSON text.
    #[validate(required, max_length(262_144))]
    slots: String,
}

/// `POST …/environments/{environment}/fixture-checks`: validates preview fixtures against the
/// active contract and flashes the result to the preview page. It changes nothing. The fixtures
/// arrive as JSON text and are parsed strictly (I-JSON, bounded) before any schema sees them.
pub async fn store(
    user: Authenticated<User>,
    Params((org, app, name)): Params<(String, String, String)>,
    Valid(form): Valid<FixtureCheck>,
) -> laravel::Result<Redirect> {
    let (member, _) = web::member(&user, &org).await?;
    let (_, environment) = member.environment(&app, &name).await?;
    let resources = web::on_field(object(&form.resources), "fixtures")?;
    let slots = web::on_field(object(&form.slots), "fixtures")?;
    let issues = web::on_field(
        previews::check_fixtures(&member, &environment, &resources, &slots).await,
        "fixtures",
    )?;
    inertia::flash("fixtureCheck", json!({ "ok": issues.is_empty(), "issues": issues }))?;
    Ok(Redirect::back())
}

fn object(text: &str) -> laravel::Result<Map<String, Value>> {
    match json::parse(text.as_bytes(), MAX_FIXTURE_JSON)? {
        Value::Object(map) => Ok(map),
        _ => Err(RegistryError::invalid("Fixtures are a JSON object by name.")),
    }
}
