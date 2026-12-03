use laravel::auth::Authenticated;
use laravel::inertia::{self, Page};
use laravel::prelude::*;
use serde::Serialize;

use crate::actions::access::{Member, Trace};
use crate::actions::members::{self, MemberView};
use crate::http::web::{self, OrgContext};
use crate::models::{Organization, Role, User};

#[laravel::input]
#[validate(authenticated)]
#[derive(Debug)]
pub struct NewMember {
    #[validate(max_length(255))]
    name: Option<String>,
    #[validate(required, email, max_length(255))]
    email: String,
    role: Role,
}

#[laravel::input]
#[validate(authenticated)]
#[derive(Debug)]
pub struct RoleChange {
    role: Role,
}

/// A user created by an owner, with the password shown once.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Invited {
    pub email: String,
    pub password: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexProps {
    pub org: OrgContext,
    pub members: Vec<MemberView>,
    pub current_user_id: i64,
    pub can_create_users: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub invited: Option<Invited>,
}

/// `GET /orgs/{org}/members`.
pub async fn index(user: Authenticated<User>, Params(org): Params<String>) -> laravel::Result<Page> {
    let (member, organization) = web::member(&user, &org).await?;
    page(&member, &organization, user.id, None).await
}

/// `POST /orgs/{org}/members` (owners). A user created here gets a random password, which this
/// response shows once: it is rendered directly instead of flashed through the session, and
/// reloading the URL is a plain `GET` of the list.
pub async fn store(
    user: Authenticated<User>,
    Params(org): Params<String>,
    Valid(form): Valid<NewMember>,
) -> laravel::Result<Page> {
    let (member, organization) = web::member(&user, &org).await?;
    let added = web::on_field(
        members::add(
            &member,
            &Trace::new(),
            form.name.as_deref().unwrap_or_default(),
            &form.email,
            form.role,
        )
        .await,
        "email",
    )?;
    let invited = added.password.map(|password| Invited {
        email: added.user.email.clone(),
        password,
    });

    Ok(page(&member, &organization, user.id, invited)
        .await?
        .flash("toast", format!("{} added.", added.user.email))
        .encrypt_history(true))
}

/// `PUT /orgs/{org}/members/{membership}` (owners).
pub async fn update(
    user: Authenticated<User>,
    Params((org, membership)): Params<(String, i64)>,
    Valid(form): Valid<RoleChange>,
) -> laravel::Result<Redirect> {
    let (member, _) = web::member(&user, &org).await?;
    web::on_field(
        members::change_role(&member, &Trace::new(), membership, form.role).await,
        "role",
    )?;
    inertia::flash("toast", "Role changed.")?;
    Ok(Redirect::to(format!("/orgs/{org}/members")))
}

/// `DELETE /orgs/{org}/members/{membership}` (owners).
pub async fn destroy(
    user: Authenticated<User>,
    Params((org, membership)): Params<(String, i64)>,
) -> laravel::Result<Redirect> {
    let (member, _) = web::member(&user, &org).await?;
    web::on_field(members::remove(&member, &Trace::new(), membership).await, "member")?;
    inertia::flash("toast", "Member removed.")?;
    Ok(Redirect::to(format!("/orgs/{org}/members")))
}

async fn page(
    member: &Member,
    organization: &Organization,
    current_user_id: i64,
    invited: Option<Invited>,
) -> laravel::Result<Page> {
    Ok(inertia::render(
        "members/Index",
        IndexProps {
            org: web::context(member, organization),
            members: members::list(member).await?,
            current_user_id,
            can_create_users: !laravel::config().app.env.is_production(),
            invited,
        },
    ))
}
