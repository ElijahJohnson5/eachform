//! Phase 0 smoke tests: policies keep one organization's records away from another's members.

use app::models::{Membership, Organization, OrganizationPolicy, User};
use laravel::model::create;
use laravel::testing::prelude::*;

#[laravel::test]
async fn members_can_view_their_organization(app: Application) -> laravel::Result<()> {
    let membership = Membership::factory().create().await?;
    let user = User::find_or_fail(membership.user_id).await?;

    app.get(format!("/organizations/{}", membership.organization_id))
        .acting_as(&user)
        .await
        .assert_ok();

    Ok(())
}

#[laravel::test]
async fn members_of_another_organization_get_not_found(app: Application) -> laravel::Result<()> {
    let ours = Membership::factory().create().await?;
    let theirs = Organization::factory().create().await?;
    let user = User::find_or_fail(ours.user_id).await?;

    app.get(format!("/organizations/{}", theirs.id))
        .acting_as(&user)
        .await
        .assert_not_found();

    Ok(())
}

#[laravel::test]
async fn the_policy_denies_cross_organization_access(_app: Application) -> laravel::Result<()> {
    let user = User::factory().create().await?;
    let ours = Organization::factory().create().await?;
    let theirs = Organization::factory().create().await?;

    create!(Membership::factory() { organization: &ours, user: &user }).await?;

    assert!(user.can(OrganizationPolicy::view, &ours).await?);
    assert!(!user.can(OrganizationPolicy::view, &theirs).await?);

    Ok(())
}

#[laravel::test]
async fn guests_cannot_view_organizations(app: Application) -> laravel::Result<()> {
    let organization = Organization::factory().create().await?;

    app.get(format!("/organizations/{}", organization.id))
        .await
        .assert_redirect_to("/login");

    Ok(())
}
