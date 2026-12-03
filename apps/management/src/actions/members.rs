//! Organization membership (spec §6 roles): owners invite members (`actions::invitations`),
//! change roles and remove them. An organization always keeps at least one owner.

use laravel::db;
use laravel::model::update;
use serde::Serialize;
use serde_json::json;

use crate::actions::access::{Member, Trace};
use crate::actions::audit;
use crate::models::{Credential, CredentialKind, Membership, Role, User};
use crate::support::errors::{OrNotFound, RegistryError};

/// A member as the members page lists them.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberView {
    pub id: i64,
    pub user_id: i64,
    pub name: String,
    pub email: String,
    pub role: Role,
}

/// The organization's members, by name.
pub async fn list(member: &Member) -> laravel::Result<Vec<MemberView>> {
    let memberships = Membership::query()
        .filter(Membership::organization_id.eq(member.organization_id))
        .get()
        .await?;
    let users = User::query()
        .filter(User::id.is_in(memberships.iter().map(|m| m.user_id).collect::<Vec<_>>()))
        .get()
        .await?;

    let mut views: Vec<MemberView> = memberships
        .into_iter()
        .filter_map(|membership| {
            let user = users.iter().find(|user| user.id == membership.user_id)?;
            Some(MemberView {
                id: membership.id,
                user_id: user.id,
                name: user.name.clone(),
                email: user.email.clone(),
                role: membership.role,
            })
        })
        .collect();
    views.sort_by(|a, b| a.name.cmp(&b.name).then(a.id.cmp(&b.id)));
    Ok(views)
}

/// Changes a member's role. The last owner cannot stop being one.
pub async fn change_role(
    member: &Member,
    trace: &Trace,
    membership_id: i64,
    role: Role,
) -> laravel::Result<Membership> {
    require_owner(member)?;

    db::transaction(async |_| {
        let mut target = lock_members(member, membership_id).await?;
        let previous = target.role;
        if previous == role {
            return Ok(target);
        }
        if previous == Role::Owner && owner_count(member).await? <= 1 {
            return Err(RegistryError::conflict("An organization needs at least one owner."));
        }

        update!(target { role }).await?;
        audit::record(
            &member.actor(),
            trace,
            audit::Change {
                action: "membership.role_changed",
                subject_type: "membership",
                subject_id: target.id.to_string(),
                organization_id: Some(member.organization_id),
                previous: Some(json!({ "userId": target.user_id, "role": previous })),
                current: Some(json!({ "userId": target.user_id, "role": role })),
                ..Default::default()
            },
        )
        .await?;
        Ok(target)
    })
    .await
}

/// Removes a member and revokes their CLI tokens for the organization. The last owner stays.
pub async fn remove(member: &Member, trace: &Trace, membership_id: i64) -> laravel::Result<()> {
    require_owner(member)?;

    db::transaction(async |_| {
        let target = lock_members(member, membership_id).await?;
        if target.role == Role::Owner && owner_count(member).await? <= 1 {
            return Err(RegistryError::conflict("An organization needs at least one owner."));
        }

        let now = laravel::now().timestamp();
        update!(Credential::query().filter(
            Credential::kind.eq(CredentialKind::UserToken)
                & Credential::organization_id.eq(member.organization_id)
                & Credential::user_id.eq(target.user_id)
                & Credential::revoked_at.is_null()
        ) {
            revoked_at: now,
        })
        .await?;
        let (id, user_id, role) = (target.id, target.user_id, target.role);
        target.delete().await?;
        audit::record(
            &member.actor(),
            trace,
            audit::Change {
                action: "membership.removed",
                subject_type: "membership",
                subject_id: id.to_string(),
                organization_id: Some(member.organization_id),
                previous: Some(json!({ "userId": user_id, "role": role })),
                ..Default::default()
            },
        )
        .await?;
        Ok(())
    })
    .await
}

/// Membership is administered in the signed-in UI by owners only; tokens never do it.
fn require_owner(member: &Member) -> laravel::Result<()> {
    if member.role == Role::Owner && member.token.is_none() {
        Ok(())
    } else {
        Err(RegistryError::Forbidden("Only owners manage members.").into())
    }
}

/// Locks the organization's memberships (so two owners cannot demote each other at once) and
/// returns the one being changed; 404 unless it belongs to the member's organization.
async fn lock_members(member: &Member, membership_id: i64) -> laravel::Result<Membership> {
    let organization_id = member.organization_id;
    db::query!("SELECT id FROM memberships WHERE organization_id = {organization_id} FOR UPDATE")
        .select()
        .await?;
    Membership::query()
        .filter(Membership::organization_id.eq(organization_id) & Membership::id.eq(membership_id))
        .first()
        .await?
        .or_not_found()
}

async fn owner_count(member: &Member) -> laravel::Result<u64> {
    Membership::query()
        .filter(Membership::organization_id.eq(member.organization_id) & Membership::role.eq(Role::Owner))
        .count()
        .await
}
