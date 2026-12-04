//! Invitations (security review P3X-1). Accounts are platform-wide, so an owner never creates
//! one or learns its password: they invite an email address with a role, and the membership
//! exists only once someone holding the invitation's link accepts it, either signed in as that
//! email's account or by creating the account with their own password.
//!
//! Tokens are 44 random alphanumerics; only their SHA-256 is stored. An invitation is single use
//! and expires after [`INVITATION_DAYS`]. Inviting answers the same whether or not an account
//! has the email. The link is emailed (the configured mailer; `log` in development) and is shown
//! to the inviting owner only when `EACHFORM_SHOW_INVITE_LINKS` is set, for development without
//! a mailer.

use laravel::db;
use laravel::mail::{self, Message};
use laravel::model::{create, update};
use laravel::str::{self, Uuid};
use laravel::time::{Dates, Timestamp, ToSpan};
use serde::Serialize;
use serde_json::json;

use crate::actions::access::{Actor, Member, Trace};
use crate::actions::audit;
use crate::models::{Invitation, Membership, Organization, Role, User};
use crate::support::digest;
use crate::support::errors::{OrNotFound, RegistryError};

pub const INVITATION_DAYS: i64 = 7;
const MAX_TOKEN_LENGTH: usize = 128;

/// An invitation just made, with its token (never stored).
#[derive(Debug)]
pub struct Invited {
    pub invitation: Invitation,
    pub token: String,
}

impl Invited {
    /// The link the invitee opens.
    pub fn link(&self) -> String {
        link(&self.token)
    }
}

/// A pending invitation as the members page lists it.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingView {
    pub id: Uuid,
    pub email: String,
    pub role: Role,
    pub expires_at: Timestamp,
}

/// An open invitation as its link shows it.
#[derive(Debug)]
pub struct Open {
    pub invitation: Invitation,
    pub organization: Organization,
}

pub fn link(token: &str) -> String {
    let base = laravel::config().app.url.trim_end_matches('/').to_owned();
    format!("{base}/invitations/{token}")
}

/// Invites `email` into the member's organization with `role` (owners, signed in). A pending
/// invitation of the same email is replaced. The answer does not depend on whether an account
/// has the email; only an existing member of this organization is refused.
pub async fn invite(member: &Member, trace: &Trace, email: &str, role: Role) -> laravel::Result<Invited> {
    require_owner(member)?;
    let email = email.trim().to_lowercase();
    if email.is_empty() || email.len() > 255 || !email.contains('@') {
        return Err(RegistryError::invalid("Enter a valid email address."));
    }

    let token = str::random(44);
    let invited = db::transaction(async |_| {
        let organization_id = member.organization_id;
        let already = db::query!(
            "SELECT 1 FROM memberships m JOIN users u ON u.id = m.user_id
             WHERE m.organization_id = {organization_id} AND lower(u.email) = {email}"
        )
        .select()
        .await?;
        if !already.is_empty() {
            return Err(RegistryError::invalid("This person is already a member."));
        }

        let now = laravel::now().timestamp();
        update!(Invitation::query().filter(
            Invitation::organization_id.eq(organization_id)
                & Invitation::email.eq(email.as_str())
                & Invitation::accepted_at.is_null()
                & Invitation::revoked_at.is_null()
        ) {
            revoked_at: now,
        })
        .await?;
        let invitation = create!(Invitation {
            organization_id,
            email: email.as_str(),
            role,
            token_hash: digest::secret_hash(&token),
            invited_by: Some(member.user_id),
            expires_at: laravel::now().plus(INVITATION_DAYS.days()).timestamp(),
        })
        .await?;
        audit::record(
            &member.actor(),
            trace,
            audit::Change {
                action: "invitation.created",
                subject_type: "invitation",
                subject_id: invitation.id.to_string(),
                organization_id: Some(organization_id),
                current: Some(json!({ "email": invitation.email, "role": role, "expiresAt": invitation.expires_at })),
                ..Default::default()
            },
        )
        .await?;
        Ok(Invited { invitation, token })
    })
    .await?;

    let organization = Organization::find(member.organization_id).await?.or_not_found()?;
    mail::to(invited.invitation.email.as_str())
        .send(
            Message::new()
                .subject(format!("You are invited to {} on Eachform", organization.name))
                .text(format!(
                    "You are invited to join {} as {}.\n\nOpen this link within {INVITATION_DAYS} days to accept:\n{}\n\nIf you did not expect this, ignore this email.",
                    organization.name,
                    format!("{:?}", invited.invitation.role).to_lowercase(),
                    invited.link()
                )),
        )
        .await?;
    Ok(invited)
}

/// The organization's pending invitations, newest first.
pub async fn pending(member: &Member) -> laravel::Result<Vec<PendingView>> {
    let now = laravel::now().timestamp();
    Ok(Invitation::query()
        .filter(
            Invitation::organization_id.eq(member.organization_id)
                & Invitation::accepted_at.is_null()
                & Invitation::revoked_at.is_null()
                & Invitation::expires_at.gt(now),
        )
        .order_by(Invitation::created_at.desc())
        .get()
        .await?
        .into_iter()
        .map(|invitation| PendingView {
            id: invitation.id,
            email: invitation.email,
            role: invitation.role,
            expires_at: invitation.expires_at,
        })
        .collect())
}

/// Revokes a pending invitation (owners).
pub async fn revoke(member: &Member, trace: &Trace, id: Uuid) -> laravel::Result<()> {
    require_owner(member)?;
    db::transaction(async |_| {
        let mut invitation = Invitation::query()
            .filter(Invitation::id.eq(id) & Invitation::organization_id.eq(member.organization_id))
            .first()
            .await?
            .or_not_found()?;
        if invitation.accepted_at.is_some() || invitation.revoked_at.is_some() {
            return Ok(());
        }
        update!(invitation {
            revoked_at: laravel::now().timestamp()
        })
        .await?;
        audit::record(
            &member.actor(),
            trace,
            audit::Change {
                action: "invitation.revoked",
                subject_type: "invitation",
                subject_id: invitation.id.to_string(),
                organization_id: Some(invitation.organization_id),
                previous: Some(json!({ "email": invitation.email, "role": invitation.role })),
                ..Default::default()
            },
        )
        .await?;
        Ok(())
    })
    .await
}

/// The open invitation a token names; 404 for an unknown, used, revoked or expired one alike.
pub async fn open(token: &str) -> laravel::Result<Open> {
    let invitation = by_token(token).await?;
    let organization = Organization::find(invitation.organization_id).await?.or_not_found()?;
    Ok(Open {
        invitation,
        organization,
    })
}

/// Accepts an invitation as a signed-in user, whose email must be the invited one.
pub async fn accept(user: &User, token: &str, trace: &Trace) -> laravel::Result<Membership> {
    db::transaction(async |_| {
        let invitation = lock_open(token).await?;
        if !user.email.eq_ignore_ascii_case(&invitation.email) {
            return Err(RegistryError::Forbidden(
                "This invitation is for another email address. Sign out and open the link again.",
            )
            .into());
        }
        join(user, invitation, trace).await
    })
    .await
}

/// Accepts an invitation by creating the invited email's account with the invitee's own name
/// and password. Refused when an account already has the email: its owner signs in to accept.
pub async fn accept_with_new_account(
    token: &str,
    name: &str,
    password: &str,
    trace: &Trace,
) -> laravel::Result<(User, Membership)> {
    db::transaction(async |_| {
        let invitation = lock_open(token).await?;
        if User::first_where(User::email.eq(invitation.email.as_str()))
            .await?
            .is_some()
        {
            return Err(RegistryError::conflict(
                "An account with this email already exists. Sign in to accept the invitation.",
            ));
        }
        let user = create!(User {
            name: name.trim(),
            email: invitation.email.as_str(),
            email_verified_at: laravel::now(),
            password,
        })
        .await?;
        let membership = join(&user, invitation, trace).await?;
        Ok((user, membership))
    })
    .await
}

async fn join(user: &User, mut invitation: Invitation, trace: &Trace) -> laravel::Result<Membership> {
    let now = laravel::now().timestamp();
    update!(invitation {
        accepted_at: Some(now),
        accepted_by: Some(user.id),
    })
    .await?;
    let actor = Actor::user(user.id);
    let existing = Membership::query()
        .filter(Membership::organization_id.eq(invitation.organization_id) & Membership::user_id.eq(user.id))
        .first()
        .await?;
    let membership = match existing {
        Some(membership) => membership,
        None => {
            let membership = create!(Membership {
                organization_id: invitation.organization_id,
                user_id: user.id,
                role: invitation.role,
            })
            .await?;
            audit::record(
                &actor,
                trace,
                audit::Change {
                    action: "membership.created",
                    subject_type: "membership",
                    subject_id: membership.id.to_string(),
                    organization_id: Some(invitation.organization_id),
                    current: Some(json!({ "userId": user.id, "role": membership.role, "invitation": invitation.id })),
                    ..Default::default()
                },
            )
            .await?;
            membership
        }
    };
    audit::record(
        &actor,
        trace,
        audit::Change {
            action: "invitation.accepted",
            subject_type: "invitation",
            subject_id: invitation.id.to_string(),
            organization_id: Some(invitation.organization_id),
            current: Some(json!({ "userId": user.id, "role": invitation.role })),
            ..Default::default()
        },
    )
    .await?;
    Ok(membership)
}

async fn by_token(token: &str) -> laravel::Result<Invitation> {
    if token.is_empty() || token.len() > MAX_TOKEN_LENGTH {
        return Err(RegistryError::not_found());
    }
    let hash = digest::secret_hash(token);
    let invitation = Invitation::first_where(Invitation::token_hash.eq(hash.as_str()))
        .await?
        .or_not_found()?;
    if !digest::constant_time_eq(&invitation.token_hash, &hash) || !invitation.is_open() {
        return Err(RegistryError::not_found());
    }
    Ok(invitation)
}

/// [`by_token`] under a row lock, so an invitation is accepted once.
async fn lock_open(token: &str) -> laravel::Result<Invitation> {
    let id = by_token(token).await?.id;
    db::query!("SELECT id FROM invitations WHERE id = {id} FOR UPDATE")
        .select_one()
        .await?
        .or_not_found()?;
    let invitation = Invitation::find(id).await?.or_not_found()?;
    if !invitation.is_open() {
        return Err(RegistryError::not_found());
    }
    Ok(invitation)
}

fn require_owner(member: &Member) -> laravel::Result<()> {
    if member.role == Role::Owner && member.token.is_none() {
        Ok(())
    } else {
        Err(RegistryError::Forbidden("Only owners manage members.").into())
    }
}
