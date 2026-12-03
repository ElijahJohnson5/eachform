use laravel::testing::prelude::*;
use support::*;

mod support;

#[laravel::test]
async fn the_site_root_sends_guests_to_sign_in(app: Application) {
    app.get("/").await.assert_redirect_to("/login");
}

#[laravel::test]
async fn the_site_root_sends_signed_in_users_to_their_dashboard(app: Application) {
    let fx = fixture().await;
    app.get("/").acting_as(&fx.owner).await.assert_redirect_to("/dashboard");
}
