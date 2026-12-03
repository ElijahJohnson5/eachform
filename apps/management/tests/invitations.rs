//! Security review P3X-1: owners invite; the invitee accepts with their own account or creates
//! one with their own password; the membership exists only after acceptance.

mod support;

use app::models::{Membership, Role, User};
use laravel::mail::{self, Message};
use laravel::testing::TestResponse;
use laravel::testing::prelude::*;
use support::*;

fn showing_links() -> Application {
    app::testing::configure()
        .with_env("ADAPTIVE_SHOW_INVITE_LINKS", "true")
        .create()
}

/// The token of the newest invitation email.
fn emailed_token(mail: &mail::MailFake) -> String {
    let sent = mail.sent::<Message>();
    let text = sent.last().and_then(|email| email.text()).unwrap_or_default();
    let start = text
        .find("/invitations/")
        .map(|i| i + "/invitations/".len())
        .unwrap_or(0);
    text[start..].split_whitespace().next().unwrap_or_default().to_owned()
}

async fn invite(app: &Application, fx: &Fixture, email: &str, role: &str) -> TestResponse {
    app.post(format!("/orgs/{}/members", fx.organization.slug))
        .acting_as(&fx.owner)
        .form([("email", email), ("role", role)])
        .await
}

async fn is_member(fx: &Fixture, email: &str) -> laravel::Result<bool> {
    let Some(user) = User::first_where(User::email.eq(email)).await? else {
        return Ok(false);
    };
    Membership::query()
        .filter(Membership::organization_id.eq(fx.organization.id) & Membership::user_id.eq(user.id))
        .exists()
        .await
}

#[laravel::test]
async fn inviting_answers_alike_and_adds_no_one(app: Application) -> laravel::Result<()> {
    let mail = mail::fake();
    let fx = fixture_named("acme", "fieldservice").await;
    let other = fixture_named("globex", "billing").await;

    // An unknown email and another organization's member get the same answer, and neither
    // becomes a member (nor gets an account) by being invited.
    for email in ["new@corp.test", other.viewer.email.as_str()] {
        invite(&app, &fx, email, "engineer")
            .await
            .assert_ok()
            .assert_inertia()
            .component("members/Index")
            .equals("invited.email", email)
            .missing("invited.link")
            .missing("invited.password");
        assert!(!is_member(&fx, email).await?);
    }
    assert!(User::first_where(User::email.eq("new@corp.test")).await?.is_none());
    mail.assert_sent_times::<Message>(2);
    mail.assert_sent_where::<Message>(|sent| sent.has_to("new@corp.test"));
    app.assert_database_has("audit_events", json!({ "action": "invitation.created" }))
        .await;

    // The members page lists them as pending, for owners.
    app.get(format!("/orgs/{}/members", fx.organization.slug))
        .acting_as(&fx.owner)
        .await
        .assert_inertia()
        .has_count("invitations", 2);

    // Existing members are refused; non-owners cannot invite.
    app.post(format!("/orgs/{}/members", fx.organization.slug))
        .acting_as(&fx.owner)
        .from(&format!("/orgs/{}/members", fx.organization.slug))
        .form([("email", fx.viewer.email.as_str()), ("role", "viewer")])
        .await
        .assert_redirect_back_with_errors(&["email"]);
    app.post(format!("/orgs/{}/members", fx.organization.slug))
        .acting_as(&fx.engineer)
        .form([("email", "x@corp.test"), ("role", "owner")])
        .await
        .assert_forbidden();
    Ok(())
}

#[laravel::test]
async fn a_new_invitee_sets_their_own_password(app: Application) -> laravel::Result<()> {
    let mail = mail::fake();
    let fx = fixture().await;
    invite(&app, &fx, "new@corp.test", "publisher").await.assert_ok();
    let token = emailed_token(&mail);
    let link = format!("/invitations/{token}");

    app.get(&link)
        .await
        .assert_ok()
        .assert_inertia()
        .component("invitations/Show")
        .equals("email", "new@corp.test")
        .equals("role", "publisher")
        .missing("signedInAs");

    // Too short a password is refused.
    app.post(format!("{link}/account"))
        .from(&link)
        .form([
            ("name", "New"),
            ("password", "short"),
            ("password_confirmation", "short"),
        ])
        .await
        .assert_redirect_back_with_errors(&["password"]);

    let joined = app
        .post(format!("{link}/account"))
        .form([
            ("name", "New Person"),
            ("password", "a long enough password"),
            ("password_confirmation", "a long enough password"),
        ])
        .await;
    joined.assert_redirect_to(format!("/orgs/{}", fx.organization.slug));
    let user = User::first_where(User::email.eq("new@corp.test"))
        .await?
        .ok_or_else(|| laravel::Error::msg("no account"))?;
    joined.assert_authenticated_as(&user);
    let membership = Membership::first_where(Membership::user_id.eq(user.id))
        .await?
        .ok_or_else(|| laravel::Error::msg("no membership"))?;
    assert_eq!(membership.role, Role::Publisher);
    app.assert_database_has("audit_events", json!({ "action": "invitation.accepted" }))
        .await;

    // Single use.
    app.get(&link).await.assert_not_found();
    Ok(())
}

#[laravel::test]
async fn an_existing_account_accepts_only_signed_in_as_itself(app: Application) -> laravel::Result<()> {
    let mail = mail::fake();
    let fx = fixture_named("acme", "fieldservice").await;
    let other = fixture_named("globex", "billing").await;
    let invitee = other.viewer.clone();
    invite(&app, &fx, &invitee.email, "viewer").await.assert_ok();
    let link = format!("/invitations/{}", emailed_token(&mail));

    // A guest cannot take over the existing account by setting a password.
    app.post(format!("{link}/account"))
        .from(&link)
        .form([
            ("name", "Mallory"),
            ("password", "a long enough password"),
            ("password_confirmation", "a long enough password"),
        ])
        .await
        .assert_redirect_back_with_errors(&["email"]);

    // Another signed-in account cannot accept it.
    app.post(format!("{link}/acceptance"))
        .acting_as(&fx.viewer)
        .await
        .assert_forbidden();
    assert!(!is_member(&fx, &invitee.email).await?);

    // A guest is sent through the login page and back.
    app.get(format!("{link}/sign-in")).await.assert_redirect_to("/login");
    app.get(format!("{link}/sign-in"))
        .acting_as(&invitee)
        .await
        .assert_redirect_to(&link);
    app.get(&link)
        .acting_as(&invitee)
        .await
        .assert_inertia()
        .equals("signedInAs", invitee.email.as_str());
    app.post(format!("{link}/acceptance"))
        .acting_as(&invitee)
        .await
        .assert_redirect_to(format!("/orgs/{}", fx.organization.slug));
    assert!(is_member(&fx, &invitee.email).await?);
    Ok(())
}

#[laravel::test]
async fn invitations_expire_and_can_be_revoked(app: Application) -> laravel::Result<()> {
    let mail = mail::fake();
    let fx = fixture().await;
    invite(&app, &fx, "late@corp.test", "viewer").await.assert_ok();
    let expiring = format!("/invitations/{}", emailed_token(&mail));
    invite(&app, &fx, "revoked@corp.test", "viewer").await.assert_ok();
    let revoked = format!("/invitations/{}", emailed_token(&mail));

    // Inviting the same email again replaces the pending invitation.
    invite(&app, &fx, "late@corp.test", "engineer").await.assert_ok();
    app.get(&expiring).await.assert_not_found();
    let expiring = format!("/invitations/{}", emailed_token(&mail));
    app.get(&expiring).await.assert_ok();

    let pending: Vec<serde_json::Value> = app
        .get(format!("/orgs/{}/members", fx.organization.slug))
        .acting_as(&fx.owner)
        .await
        .assert_inertia()
        .prop("invitations")
        .and_then(serde_json::Value::as_array)
        .cloned()
        .unwrap_or_default();
    let id = pending
        .iter()
        .find(|i| i["email"] == "revoked@corp.test")
        .and_then(|i| i["id"].as_str())
        .unwrap_or_default()
        .to_owned();
    app.delete(format!("/orgs/{}/invitations/{id}", fx.organization.slug))
        .acting_as(&fx.owner)
        .await
        .assert_redirect_to(format!("/orgs/{}/members", fx.organization.slug));
    app.get(&revoked).await.assert_not_found();
    app.assert_database_has("audit_events", json!({ "action": "invitation.revoked" }))
        .await;

    app.travel(8.days());
    app.get(&expiring).await.assert_not_found();
    app.get("/invitations/not-a-token").await.assert_not_found();
    Ok(())
}

/// `ADAPTIVE_SHOW_INVITE_LINKS` shows the inviting owner the link (development without a
/// mailer), never a password.
#[laravel::test(app = showing_links)]
async fn the_development_flag_shows_the_link(app: Application) -> laravel::Result<()> {
    let _mail = mail::fake();
    let fx = fixture().await;
    let shown = invite(&app, &fx, "new@corp.test", "viewer").await.assert_inertia();
    let link = shown
        .prop("invited.link")
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default()
        .to_owned();
    assert!(link.contains("/invitations/"), "{link}");
    shown.missing("invited.password");
    assert!(!is_member(&fx, "new@corp.test").await?);
    Ok(())
}
