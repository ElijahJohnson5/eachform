//! Phase 0 smoke tests: migrations with FK + unique constraints, transactions, factories.

use app::models::{HostApplication, Membership, Organization, Role, User};
use laravel::db;
use laravel::model::create;
use laravel::str::{self, Uuid};
use laravel::testing::prelude::*;

#[laravel::test]
async fn the_organizations_migration_has_run(app: Application) {
    app.command("migrate:status")
        .await
        .assert_successful()
        .assert_output_contains("2026_12_02_000000_create_organizations_tables");
}

#[laravel::test]
async fn factories_build_related_models(_app: Application) -> laravel::Result<()> {
    let membership = Membership::factory().create().await?;

    let organization = Organization::find_or_fail(membership.organization_id).await?;
    let user = User::find_or_fail(membership.user_id).await?;

    assert_eq!(membership.role, Role::Engineer);
    assert!(!organization.slug.is_empty());
    assert!(user.email.contains('@'));

    Ok(())
}

#[laravel::test]
async fn a_user_can_join_an_organization_only_once(app: Application) -> laravel::Result<()> {
    let membership = Membership::factory().create().await?;
    let (organization_id, user_id) = (membership.organization_id, membership.user_id);

    let duplicate = db::transaction(async |tx| {
        db::query!(
            tx,
            "INSERT INTO memberships (organization_id, user_id, role) VALUES ({organization_id}, {user_id}, 'viewer')"
        )
        .insert()
        .await
    })
    .await;

    let error = duplicate
        .err()
        .ok_or_else(|| laravel::Error::msg("duplicate membership was accepted"))?;
    assert!(
        db::is_unique_violation(&error),
        "expected a unique violation, got: {error}"
    );

    app.assert_database_count("memberships", 1).await;

    Ok(())
}

#[laravel::test]
async fn memberships_must_reference_an_existing_organization(app: Application) -> laravel::Result<()> {
    let user = User::factory().create().await?;
    let (missing_organization, user_id): (Uuid, i64) = (str::uuid(), user.id);

    let orphan = db::transaction(async |tx| {
        db::query!(
            tx,
            "INSERT INTO memberships (organization_id, user_id, role) VALUES ({missing_organization}, {user_id}, 'viewer')"
        )
        .insert()
        .await
    })
    .await;

    let error = orphan
        .err()
        .ok_or_else(|| laravel::Error::msg("orphan membership was accepted"))?;
    assert!(
        db::is_foreign_key_violation(&error),
        "expected a foreign key violation, got: {error}"
    );

    app.assert_database_empty("memberships").await;

    Ok(())
}

#[laravel::test]
async fn application_slugs_are_unique_per_organization(_app: Application) -> laravel::Result<()> {
    let first = HostApplication::factory().create().await?;
    let other_organization = Organization::factory().create().await?;

    create!(HostApplication::factory() {
        organization: &other_organization,
        slug: first.slug.as_str(),
    })
    .await?;

    let clash = db::transaction(async |_tx| {
        create!(HostApplication {
            organization_id: first.organization_id,
            name: "Clash",
            slug: first.slug.as_str(),
        })
        .await
    })
    .await;

    let error = clash
        .err()
        .ok_or_else(|| laravel::Error::msg("duplicate slug was accepted"))?;
    assert!(
        db::is_unique_violation(&error),
        "expected a unique violation, got: {error}"
    );

    Ok(())
}

#[laravel::test]
async fn organizations_with_applications_cannot_be_deleted(_app: Application) -> laravel::Result<()> {
    let application = HostApplication::factory().create().await?;
    let organization = Organization::find_or_fail(application.organization_id).await?;

    let deleted = db::transaction(async |_tx| organization.delete().await).await;

    let error = deleted
        .err()
        .ok_or_else(|| laravel::Error::msg("restricted delete succeeded"))?;
    assert!(
        db::is_foreign_key_violation(&error),
        "expected a foreign key violation, got: {error}"
    );

    Ok(())
}

#[laravel::test]
async fn a_failed_transaction_rolls_back_every_write(app: Application) -> laravel::Result<()> {
    let result: laravel::Result<()> = db::transaction(async |_tx| {
        let organization = create!(Organization {
            name: "Acme",
            slug: "acme"
        })
        .await?;

        create!(HostApplication {
            organization_id: organization.id,
            name: "Field service",
            slug: "field-service",
        })
        .await?;

        Err(laravel::Error::msg("approval was rejected"))
    })
    .await;

    assert!(result.is_err());

    app.assert_database_missing("organizations", json!({ "slug": "acme" }))
        .await;
    app.assert_database_missing("applications", json!({ "slug": "field-service" }))
        .await;

    Ok(())
}

#[laravel::test]
async fn a_successful_transaction_commits(app: Application) -> laravel::Result<()> {
    let organization = db::transaction(async |_tx| {
        let organization = create!(Organization {
            name: "Acme",
            slug: "acme"
        })
        .await?;

        create!(HostApplication {
            organization_id: organization.id,
            name: "Field service",
            slug: "field-service",
        })
        .await?;

        Ok(organization)
    })
    .await?;

    app.assert_model_exists(&organization).await;
    app.assert_database_has("applications", json!({ "slug": "field-service" }))
        .await;

    Ok(())
}
