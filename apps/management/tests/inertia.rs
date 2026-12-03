//! Phase 0 smoke tests: an Inertia page rendered from a typed (Serialize struct) prop set.

use app::models::{HostApplication, Membership, User};
use laravel::model::create;
use laravel::testing::prelude::*;

#[laravel::test]
async fn the_organization_page_receives_typed_props(app: Application) -> laravel::Result<()> {
    let membership = Membership::factory().create().await?;
    let user = User::find_or_fail(membership.user_id).await?;
    let organization_id = membership.organization_id;

    create!(HostApplication::factory() { organization_id, slug: "field-service" }).await?;
    create!(HostApplication::factory() { organization_id, slug: "billing" }).await?;

    app.get(format!("/organizations/{organization_id}"))
        .acting_as(&user)
        .await
        .assert_ok()
        .assert_inertia()
        .component("organizations/Show")
        .equals("organization.id", organization_id.to_string())
        .has("organization.name")
        .equals("applicationCount", 2)
        .has_count("applications", 2)
        .equals("applications.0.slug", "billing")
        .satisfies("applications.1.organization_id", |id: String| {
            id == organization_id.to_string()
        })
        .missing("application_count");

    Ok(())
}

#[laravel::test]
async fn the_page_is_served_as_html_on_first_visit(app: Application) -> laravel::Result<()> {
    let membership = Membership::factory().create().await?;
    let user = User::find_or_fail(membership.user_id).await?;

    app.get(format!("/organizations/{}", membership.organization_id))
        .acting_as(&user)
        .await
        .assert_ok()
        .assert_header_contains("content-type", "text/html")
        .assert_see_html(r#"<script data-page="app" type="application/json">{"component":"organizations\/Show""#);

    Ok(())
}
