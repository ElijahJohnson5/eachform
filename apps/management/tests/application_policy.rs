//! Role checks the signed-in UI uses (`ApplicationPolicy`), and the same rules for domain calls
//! made on behalf of a session user (`Member::of`).

use app::actions::access::Member;
use app::models::{Ability, ApplicationPolicy, HostApplication, Membership, Role, User};
use laravel::model::create;
use laravel::testing::prelude::*;

async fn member_with(role: Role, application: &HostApplication) -> laravel::Result<User> {
    let user = User::factory().create().await?;
    create!(Membership {
        organization_id: application.organization_id,
        user_id: user.id,
        role
    })
    .await?;
    Ok(user)
}

#[laravel::test]
async fn roles_map_to_abilities(_app: Application) -> laravel::Result<()> {
    let application = HostApplication::factory().create().await?;
    let engineer = member_with(Role::Engineer, &application).await?;
    let publisher = member_with(Role::Publisher, &application).await?;
    let viewer = member_with(Role::Viewer, &application).await?;
    let owner = member_with(Role::Owner, &application).await?;
    let stranger = User::factory().create().await?;

    assert!(engineer.can(ApplicationPolicy::push_drafts, &application).await?);
    assert!(engineer.can(ApplicationPolicy::start_builds, &application).await?);
    assert!(!engineer.can(ApplicationPolicy::approve, &application).await?);
    assert!(!engineer.can(ApplicationPolicy::install, &application).await?);
    assert!(publisher.can(ApplicationPolicy::approve, &application).await?);
    assert!(publisher.can(ApplicationPolicy::install, &application).await?);
    assert!(!publisher.can(ApplicationPolicy::push_drafts, &application).await?);
    assert!(viewer.can(ApplicationPolicy::view, &application).await?);
    assert!(!viewer.can(ApplicationPolicy::register_contracts, &application).await?);
    assert!(owner.can(ApplicationPolicy::manage_credentials, &application).await?);
    assert!(
        !publisher
            .can(ApplicationPolicy::manage_credentials, &application)
            .await?
    );
    assert!(!stranger.can(ApplicationPolicy::view, &application).await?);

    Ok(())
}

#[laravel::test]
async fn session_members_have_their_roles_without_token_limits(_app: Application) -> laravel::Result<()> {
    let application = HostApplication::factory().create().await?;
    let publisher = member_with(Role::Publisher, &application).await?;
    let stranger = User::factory().create().await?;

    let member = Member::of(&publisher, application.organization_id).await?;
    assert!(member.can(Ability::Install) && member.can(Ability::ActivateContracts));
    assert!(!member.can(Ability::PushDrafts));
    assert_eq!(member.application(&application.slug).await?.id, application.id);

    let error = Member::of(&stranger, application.organization_id)
        .await
        .err()
        .or_abort(500)?;
    assert_eq!(error.status(), StatusCode::NOT_FOUND);

    Ok(())
}
