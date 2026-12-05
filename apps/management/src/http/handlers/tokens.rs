use std::collections::BTreeMap;

use laravel::auth::Authenticated;
use laravel::inertia::{self, Page};
use laravel::prelude::*;
use serde::Serialize;

use crate::actions::access::{Member, Trace};
use crate::actions::credentials::{self, DEFAULT_TOKEN_DAYS, Issued, MAX_TOKEN_DAYS};
use crate::http::handlers::console_nav;
use crate::http::web::{self, OrgContext};
use crate::models::{Credential, CredentialKind, Organization, User};

#[laravel::input]
#[validate(authenticated)]
#[derive(Debug)]
pub struct NewToken {
    #[validate(required, max_length(100))]
    name: String,
    #[validate(required, max_items(5))]
    scopes: Vec<String>,
    #[validate(min_value(1), max_value(365))]
    days: Option<i64>,
}

/// A token just issued: the only time its secret is sent to a browser.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IssuedToken {
    pub name: String,
    pub prefix: String,
    pub token: String,
}

impl From<Issued> for IssuedToken {
    fn from(issued: Issued) -> Self {
        Self {
            name: issued.credential.name,
            prefix: issued.credential.prefix,
            token: issued.token,
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexProps {
    pub org: OrgContext,
    pub tokens: Vec<Credential>,
    /// Owners see every member's tokens: their names by user id.
    pub owners: BTreeMap<String, String>,
    pub scopes: Vec<&'static str>,
    pub default_days: i64,
    pub max_days: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub issued: Option<IssuedToken>,
}

/// `GET /orgs/{org}/tokens`: the user's CLI tokens (every member's for owners).
pub async fn index(user: Authenticated<User>, Params(org): Params<String>) -> laravel::Result<Page> {
    let (member, organization) = web::member(&user, &org).await?;
    page(&member, &organization, None).await
}

/// `POST /orgs/{org}/tokens`: mints a CLI token for the signed-in user, never wider than their
/// role. The token is in this response only (rendered, not flashed through the session, with
/// history encryption); reloading the URL is a plain `GET` of the list.
pub async fn store(
    user: Authenticated<User>,
    Params(org): Params<String>,
    Valid(form): Valid<NewToken>,
) -> laravel::Result<Page> {
    let (member, organization) = web::member(&user, &org).await?;
    let issued = web::on_field(
        credentials::issue_user_token(&member, &Trace::new(), &form.name, &form.scopes, form.days).await,
        "scopes",
    )?;
    Ok(page(&member, &organization, Some(issued.into()))
        .await?
        .encrypt_history(true))
}

async fn page(member: &Member, organization: &Organization, issued: Option<IssuedToken>) -> laravel::Result<Page> {
    let tokens = credentials::user_tokens(member).await?;
    let owners = User::query()
        .filter(User::id.is_in(tokens.iter().filter_map(|token| token.user_id).collect::<Vec<_>>()))
        .get()
        .await?
        .into_iter()
        .map(|user| (user.id.to_string(), user.name))
        .collect();

    console_nav::share(member).await?;
    Ok(inertia::render(
        "tokens/Index",
        IndexProps {
            org: web::context(member, organization),
            tokens,
            owners,
            scopes: CredentialKind::UserToken
                .allowed_scopes()
                .iter()
                .map(|scope| scope.as_str())
                .collect(),
            default_days: DEFAULT_TOKEN_DAYS,
            max_days: MAX_TOKEN_DAYS,
            issued,
        },
    ))
}
