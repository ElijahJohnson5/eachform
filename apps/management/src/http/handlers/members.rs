use laravel::auth::Authenticated;
use laravel::inertia::{self, Page};
use laravel::prelude::*;
use serde::Serialize;

use crate::actions::access::{Member, Trace};
use crate::actions::invitations::{self, PendingView};
use crate::actions::members::{self, MemberView};
use crate::config::registry::Registry;
use crate::http::handlers::console_nav;
use crate::http::web::{self, OrgContext};
use crate::models::{Organization, Role, User};

#[laravel::input]
#[validate(authenticated)]
#[derive(Debug)]
pub struct NewMember {
    #[transform(lowercase)]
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

/// An invitation just made, with its link when `EACHFORM_SHOW_INVITE_LINKS` is set.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Invited {
    pub email: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub link: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexProps {
    pub org: OrgContext,
    pub members: Vec<MemberView>,
    pub invitations: Vec<PendingView>,
    pub current_user_id: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub invited: Option<Invited>,
}

/// `GET /orgs/{org}/members`.
pub async fn index(user: Authenticated<User>, Params(org): Params<String>) -> laravel::Result<Page> {
    let (member, organization) = web::member(&user, &org).await?;
    page(&member, &organization, user.id, None).await
}

/// `POST /orgs/{org}/members` (owners): invites the email with the role (P3X-1). The answer is
/// the same whether or not an account has the email. The invitation's link is shown here only
/// when `EACHFORM_SHOW_INVITE_LINKS` is set; it is rendered directly instead of flashed, and
/// reloading the URL is a plain `GET` of the list.
pub async fn store(
    user: Authenticated<User>,
    Params(org): Params<String>,
    Valid(form): Valid<NewMember>,
) -> laravel::Result<Page> {
    let (member, organization) = web::member(&user, &org).await?;
    let invited = web::on_field(
        invitations::invite(&member, &Trace::new(), &form.email, form.role).await,
        "email",
    )?;
    let show_link = laravel::config().section::<Registry>().show_invite_links;
    let shown = Invited {
        email: invited.invitation.email.clone(),
        link: show_link.then(|| invited.link()),
    };

    Ok(page(&member, &organization, user.id, Some(shown))
        .await?
        .flash("toast", format!("Invitation sent to {}.", invited.invitation.email))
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
    console_nav::share(member).await?;
    Ok(inertia::render(
        "members/Index",
        IndexProps {
            org: web::context(member, organization),
            members: members::list(member).await?,
            invitations: if member.role == Role::Owner {
                invitations::pending(member).await?
            } else {
                Vec::new()
            },
            current_user_id,
            invited,
        },
    ))
}
