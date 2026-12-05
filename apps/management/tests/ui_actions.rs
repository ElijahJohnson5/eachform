//! The management UI's form actions: each changes what its domain service changes, shows
//! refusals as form errors, and shows minted secrets exactly once.

mod support;

use app::models::{
    Artifact, AuditEvent, Credential, CredentialKind, DesiredState, Environment, ExternalTenant, HostApplication,
    Installation, Membership, Role, User,
};
use laravel::inertia::AssertablePage;
use laravel::model::create;
use laravel::testing::prelude::*;
use support::{FEATURE, Fixture, approved_artifact, build_artifact, contract_bundle, fixture, source_bundle};

fn text_prop(page: &AssertablePage, path: &str) -> laravel::Result<String> {
    page.prop(path)
        .and_then(serde_json::Value::as_str)
        .map(str::to_owned)
        .ok_or_else(|| laravel::Error::msg(format!("no text prop {path}")))
}

fn org(fx: &Fixture, rest: &str) -> String {
    format!("/orgs/{}{rest}", fx.organization.slug)
}

fn app_url(fx: &Fixture, rest: &str) -> String {
    org(fx, &format!("/apps/{}{rest}", fx.application.slug))
}

fn env(fx: &Fixture, rest: &str) -> String {
    app_url(fx, &format!("/environments/{}{rest}", fx.environment.name))
}

fn feature(fx: &Fixture, rest: &str) -> String {
    app_url(fx, &format!("/features/{FEATURE}{rest}"))
}

#[laravel::test]
async fn owners_create_applications_and_environments(app: Application) -> laravel::Result<()> {
    let fx = fixture().await;

    app.post(org(&fx, "/applications"))
        .acting_as(&fx.owner)
        .form([("name", "Billing"), ("slug", "billing")])
        .await
        .assert_redirect_to(org(&fx, "/apps/billing"));
    assert!(
        HostApplication::first_where(HostApplication::slug.eq("billing"))
            .await?
            .is_some()
    );

    app.post(org(&fx, "/applications"))
        .acting_as(&fx.owner)
        .from(&org(&fx, ""))
        .form([("name", "Again"), ("slug", "billing")])
        .await
        .assert_redirect_back_with_errors(&["slug"]);

    app.post(app_url(&fx, "/environments"))
        .acting_as(&fx.owner)
        .form([("name", "staging"), ("lease_seconds", "7200")])
        .await
        .assert_redirect_to(env(&fx, "").replace("development", "staging"));
    let staging = Environment::first_where(Environment::name.eq("staging"))
        .await?
        .unwrap();
    assert_eq!(staging.lease_seconds, 7200);
    assert!(!staging.is_test);

    // Below an hour is only for test environments: a form error, not a crash.
    app.post(app_url(&fx, "/environments"))
        .acting_as(&fx.owner)
        .from(&app_url(&fx, ""))
        .form([("name", "qa"), ("lease_seconds", "120")])
        .await
        .assert_redirect_back_with_errors(&["name"]);
    app.post(app_url(&fx, "/environments"))
        .acting_as(&fx.owner)
        .form([("name", "qa"), ("lease_seconds", "120"), ("is_test", "1")])
        .await
        .assert_redirect();
    assert!(
        Environment::first_where(Environment::name.eq("qa"))
            .await?
            .unwrap()
            .is_test
    );
    Ok(())
}

#[laravel::test]
async fn leases_and_tenant_mappings_change_through_their_forms(app: Application) -> laravel::Result<()> {
    let fx = fixture().await;

    app.put(env(&fx, "/lease"))
        .acting_as(&fx.owner)
        .form([("lease_seconds", "7200")])
        .await
        .assert_redirect_to(env(&fx, ""));
    assert_eq!(Environment::find_or_fail(fx.environment.id).await?.lease_seconds, 7200);

    app.put(env(&fx, "/lease"))
        .acting_as(&fx.owner)
        .from(&env(&fx, ""))
        .form([("lease_seconds", "99999999")])
        .await
        .assert_redirect_back_with_errors(&["lease_seconds"]);

    app.post(env(&fx, "/tenants"))
        .acting_as(&fx.publisher)
        .from(&env(&fx, ""))
        .form([("external_id", "tenant-c"), ("name", "Tenant C")])
        .await
        .assert_redirect_back();
    let tenant = ExternalTenant::first_where(ExternalTenant::external_id.eq("tenant-c"))
        .await?
        .unwrap();
    assert_eq!(tenant.name.as_deref(), Some("Tenant C"));

    app.post(env(&fx, "/tenants"))
        .acting_as(&fx.publisher)
        .from(&env(&fx, ""))
        .form([("external_id", "bad id with spaces")])
        .await
        .assert_redirect_back_with_errors(&["external_id"]);
    Ok(())
}

#[laravel::test]
async fn a_token_is_shown_once_and_only_its_hash_is_stored(app: Application) -> laravel::Result<()> {
    let fx = fixture().await;

    let page = app
        .post(org(&fx, "/tokens"))
        .acting_as(&fx.engineer)
        .form([
            ("name", "ci"),
            ("scopes[]", "drafts:write"),
            ("scopes[]", "builds:write"),
            ("days", "30"),
        ])
        .await;
    page.assert_ok();
    let shown = page.assert_inertia();
    shown.component("tokens/Index").equals("issued.name", "ci");
    let token = text_prop(&shown, "issued.token")?;
    assert!(token.starts_with("efm_u_"), "{token}");
    let stored = Credential::first_where(Credential::name.eq("ci")).await?.unwrap();
    assert_eq!(stored.scopes.as_slice(), ["builds:write", "drafts:write"]);
    assert_ne!(stored.token_hash, token);
    assert!(token.starts_with(&stored.prefix));

    // A reload of the same URL is a plain GET: the token is gone.
    let again = app.get(org(&fx, "/tokens")).acting_as(&fx.engineer).await;
    assert!(!again.text().contains(&token));
    again.assert_inertia().missing("issued");

    // The token works against the machine API.
    app.post(feature(&fx, "/drafts").replace("/orgs/acme/apps", "/api/v1/apps"))
        .token(&token)
        .json(source_bundle("9.0.0"))
        .await
        .assert_created();
    Ok(())
}

#[laravel::test]
async fn runtime_credentials_are_issued_once_and_revoked(app: Application) -> laravel::Result<()> {
    let fx = fixture().await;

    let shown = app
        .post(env(&fx, "/credentials"))
        .acting_as(&fx.owner)
        .form([("name", "runtime-2")])
        .await
        .assert_inertia();
    shown.component("environments/Credentials");
    let token = text_prop(&shown, "issued.token")?;
    assert!(token.starts_with("efm_r_"));
    let credential = Credential::first_where(Credential::name.eq("runtime-2"))
        .await?
        .unwrap();
    assert_eq!(credential.kind, CredentialKind::Runtime);
    assert_eq!(credential.environment_id, Some(fx.environment.id));

    app.delete(org(&fx, &format!("/credentials/{}", credential.id)))
        .acting_as(&fx.owner)
        .from(&env(&fx, "/credentials"))
        .await
        .assert_redirect_back();
    assert!(Credential::find_or_fail(credential.id).await?.revoked_at.is_some());
    app.get("/api/v1/runtime/snapshots/latest")
        .token(&token)
        .await
        .assert_unauthorized();
    Ok(())
}

#[laravel::test]
async fn members_revoke_their_own_tokens(app: Application) -> laravel::Result<()> {
    let fx = fixture().await;
    let own = Credential::first_where(Credential::user_id.eq(fx.viewer.id))
        .await?
        .unwrap();
    app.delete(org(&fx, &format!("/credentials/{}", own.id)))
        .acting_as(&fx.viewer)
        .from(&org(&fx, "/tokens"))
        .await
        .assert_redirect_back();
    assert!(Credential::find_or_fail(own.id).await?.revoked_at.is_some());
    Ok(())
}

#[laravel::test]
async fn contracts_are_registered_and_activated_through_forms(app: Application) -> laravel::Result<()> {
    let fx = fixture().await;
    let bundle = serde_json::to_string(&contract_bundle(&fx))?;

    let response = app
        .post(env(&fx, "/contracts"))
        .acting_as(&fx.engineer)
        .form([("bundle", bundle.as_str())])
        .await;
    response.assert_redirect();
    let location = response.header("location").unwrap().to_owned();
    let digest = location.rsplit('/').next().unwrap().to_owned();
    assert!(digest.starts_with("sha256:"), "{location}");

    app.post(env(&fx, "/contracts"))
        .acting_as(&fx.engineer)
        .from(&env(&fx, "/contracts"))
        .form([("bundle", "{\"not\": \"a contract\"}")])
        .await
        .assert_redirect_back_with_errors(&["bundle"]);

    app.post(env(&fx, &format!("/contracts/{digest}/activation")))
        .acting_as(&fx.publisher)
        .await
        .assert_redirect_to(env(&fx, "/contracts"));
    let environment = Environment::find_or_fail(fx.environment.id).await?;
    assert!(environment.active_contract_id.is_some());
    Ok(())
}

#[laravel::test]
async fn the_web_upload_pushes_the_same_bundle_as_the_cli(app: Application) -> laravel::Result<()> {
    let fx = fixture().await;
    let body = serde_json::to_vec(&source_bundle("1.0.0"))?;

    app.post(feature(&fx, "/drafts"))
        .acting_as(&fx.engineer)
        .header("content-type", "application/json")
        .body(body.clone())
        .await
        .assert_redirect_to(feature(&fx, "/drafts/1"));

    // The same source again is the same revision, as from the CLI.
    app.post(feature(&fx, "/drafts"))
        .acting_as(&fx.engineer)
        .header("content-type", "application/json")
        .body(body)
        .await
        .assert_redirect_to(feature(&fx, "/drafts/1"));

    let mut bad = source_bundle("1.0.1");
    bad["files"]["../escape.json"] = json!("e30=");
    app.post(feature(&fx, "/drafts"))
        .acting_as(&fx.engineer)
        .from(&app_url(&fx, ""))
        .header("content-type", "application/json")
        .body(serde_json::to_vec(&bad)?)
        .await
        .assert_redirect_back_with_errors(&["bundle"]);

    // The path names the feature; a bundle for another one is refused.
    app.post(app_url(&fx, "/features/other-feature/drafts"))
        .acting_as(&fx.engineer)
        .from(&app_url(&fx, ""))
        .header("content-type", "application/json")
        .body(serde_json::to_vec(&source_bundle("1.0.0"))?)
        .await
        .assert_redirect_back_with_errors(&["bundle"]);
    Ok(())
}

#[laravel::test]
async fn builds_are_queued_and_approved_by_digest(app: Application) -> laravel::Result<()> {
    let fx = fixture().await;
    let contract = support::activate_contract(&app, &fx).await;
    let (run, artifact) = build_artifact(&app, &fx, &contract, "1.0.0").await;

    // Queuing the same draft against the same contract returns the existing run.
    app.post(feature(&fx, "/drafts/1/builds"))
        .acting_as(&fx.engineer)
        .form([("environment", "development")])
        .await
        .assert_redirect_to(app_url(&fx, &format!("/builds/{run}")));

    app.post(feature(&fx, "/drafts/1/builds"))
        .acting_as(&fx.engineer)
        .from(&feature(&fx, "/drafts/1"))
        .form([("environment", "nowhere")])
        .await
        .assert_redirect_back_with_errors(&["environment"]);

    // Approval binds to the digest shown: another digest is refused.
    let wrong = format!("sha256:{}", "1".repeat(64));
    app.post(app_url(&fx, &format!("/builds/{run}/approval")))
        .acting_as(&fx.publisher)
        .from(&app_url(&fx, &format!("/builds/{run}")))
        .form([("artifact_digest", wrong.as_str())])
        .await
        .assert_redirect_back_with_errors(&["artifact_digest"]);
    assert!(
        !Artifact::first_where(Artifact::digest.eq(artifact.as_str()))
            .await?
            .unwrap()
            .is_approved()
    );

    app.post(app_url(&fx, &format!("/builds/{run}/approval")))
        .acting_as(&fx.publisher)
        .from(&app_url(&fx, &format!("/builds/{run}")))
        .form([("artifact_digest", artifact.as_str())])
        .await
        .assert_redirect_back_without_errors();
    let approved = Artifact::first_where(Artifact::digest.eq(artifact.as_str()))
        .await?
        .unwrap();
    assert!(approved.is_approved());
    assert_eq!(approved.approved_by, Some(fx.publisher.id));
    Ok(())
}

#[laravel::test]
async fn installs_disables_and_rollbacks_record_their_reasons(app: Application) -> laravel::Result<()> {
    let fx = fixture().await;
    let (contract_digest, _, first) = approved_artifact(&app, &fx, "1.0.0").await;
    let contract = Environment::find_or_fail(fx.environment.id).await?.active_contract_id;
    assert!(contract.is_some());
    let installation = env(&fx, &format!("/installations/tenant-a/{FEATURE}"));

    app.put(&installation)
        .acting_as(&fx.publisher)
        .form([
            ("artifact_digest", first.as_str()),
            ("grants[]", "jobs.read"),
            ("collections[]", "inspections"),
            ("reason", "pilot for tenant A"),
        ])
        .await
        .assert_redirect_to(env(&fx, "/installations"));
    let installed = Installation::first_where(Installation::environment_id.eq(fx.environment.id))
        .await?
        .unwrap();
    assert_eq!(installed.grants.as_slice(), ["jobs.read"]);
    assert_eq!(installed.collections.as_slice(), ["inspections"]);
    let created = AuditEvent::first_where(AuditEvent::action.eq("installation.created"))
        .await?
        .unwrap();
    assert_eq!(created.reason.as_deref(), Some("pilot for tenant A"));

    // A grant the artifact does not request is a form error.
    app.put(&installation)
        .acting_as(&fx.publisher)
        .from(&env(&fx, "/installations"))
        .form([("artifact_digest", first.as_str()), ("grants[]", "billing.write")])
        .await
        .assert_redirect_back_with_errors(&["artifact_digest"]);

    // Move to a second version, then roll back and disable, each with a reason.
    let (run, second) = build_artifact(&app, &fx, &contract_digest, "1.1.0").await;
    support::approve(&app, &fx, run, &second).await;
    app.put(&installation)
        .acting_as(&fx.publisher)
        .form([("artifact_digest", second.as_str()), ("grants[]", "jobs.read")])
        .await
        .assert_redirect();

    app.post(format!("{installation}/rollback"))
        .acting_as(&fx.publisher)
        .from(&env(&fx, "/installations"))
        .form([("reason", ""), ("expected_artifact", second.as_str())])
        .await
        .assert_redirect_back_with_errors(&["reason"]);
    app.post(format!("{installation}/rollback"))
        .acting_as(&fx.publisher)
        .form([
            ("reason", "1.1.0 breaks completion"),
            ("expected_artifact", second.as_str()),
        ])
        .await
        .assert_redirect_to(env(&fx, "/installations"));
    let rolled = Installation::find_or_fail(installed.id).await?;
    assert_eq!(
        Artifact::find_or_fail(rolled.artifact_id).await?.digest,
        first,
        "rolled back to the first artifact"
    );

    app.post(format!("{installation}/disable"))
        .acting_as(&fx.publisher)
        .form([("reason", "incident 42"), ("expected_artifact", first.as_str())])
        .await
        .assert_redirect();
    assert_eq!(
        Installation::find_or_fail(installed.id).await?.desired_state,
        DesiredState::Disabled
    );
    let disabled = AuditEvent::first_where(AuditEvent::action.eq("installation.disabled"))
        .await?
        .unwrap();
    assert_eq!(disabled.reason.as_deref(), Some("incident 42"));

    Ok(())
}

#[laravel::test]
async fn fixture_checks_report_schema_problems_without_changing_anything(app: Application) -> laravel::Result<()> {
    let fx = fixture().await;
    support::activate_contract(&app, &fx).await;
    let preview = feature(&fx, "/drafts/1/preview");
    support::push_draft(&app, &fx, "1.0.0").await;

    let good = app
        .post(env(&fx, "/fixture-checks"))
        .acting_as(&fx.viewer)
        .from(&preview)
        .form([
            (
                "resources",
                r#"{"jobs.get": {"id": "job-1", "kind": "commercial", "valueCents": 750000, "status": "open"}}"#,
            ),
            ("slots", r#"{"job.details.sidebar": {"jobId": "job-1"}}"#),
        ])
        .await;
    good.assert_redirect_back();
    app.get(preview.clone())
        .acting_as(&fx.viewer)
        .with_cookies_from(&good)
        .await
        .assert_inertia()
        .flash("fixtureCheck.ok", true);

    let bad = app
        .post(env(&fx, "/fixture-checks"))
        .acting_as(&fx.viewer)
        .from(&preview)
        .form([
            (
                "resources",
                r#"{"jobs.get": {"id": "job-1", "kind": "villa"}, "jobs.secret": {}}"#,
            ),
            ("slots", r#"{"job.details.sidebar": {}}"#),
        ])
        .await;
    bad.assert_redirect_back();
    app.get(preview.clone())
        .acting_as(&fx.viewer)
        .with_cookies_from(&bad)
        .await
        .assert_inertia()
        .flash("fixtureCheck.ok", false)
        .has_flash("fixtureCheck.issues.0.message");

    app.post(env(&fx, "/fixture-checks"))
        .acting_as(&fx.viewer)
        .from(&preview)
        .form([("resources", r#"{"a": 1, "a": 2}"#), ("slots", "{}")])
        .await
        .assert_redirect_back_with_errors(&["fixtures"]);
    Ok(())
}

#[laravel::test]
async fn owners_manage_members_and_keep_an_owner(app: Application) -> laravel::Result<()> {
    let fx = fixture().await;

    // Owners invite (tests/invitations.rs); here the invitee is already a user elsewhere.
    let mail = laravel::mail::fake();
    let user = create!(User::factory() { email: "new@acme.test" }).await?;
    app.post(org(&fx, "/members"))
        .acting_as(&fx.owner)
        .form([("email", "new@acme.test"), ("role", "engineer")])
        .await
        .assert_inertia()
        .component("members/Index")
        .equals("invited.email", "new@acme.test")
        .missing("invited.link");
    assert!(
        Membership::first_where(Membership::user_id.eq(user.id))
            .await?
            .is_none()
    );
    let text = mail
        .sent::<laravel::mail::Message>()
        .last()
        .and_then(|email| email.text().map(str::to_owned))
        .unwrap_or_default();
    let link = &text[text.find("/invitations/").unwrap_or(0)..];
    let link = link.split_whitespace().next().unwrap_or_default();
    app.post(format!("{link}/acceptance"))
        .acting_as(&user)
        .await
        .assert_redirect();
    let membership = Membership::first_where(Membership::user_id.eq(user.id)).await?.unwrap();
    assert_eq!(membership.role, Role::Engineer);

    // An existing member cannot be invited again.
    app.post(org(&fx, "/members"))
        .acting_as(&fx.owner)
        .form([("email", fx.viewer.email.as_str()), ("role", "viewer")])
        .from(&org(&fx, "/members"))
        .await
        .assert_redirect_back_with_errors(&["email"]);

    app.put(org(&fx, &format!("/members/{}", membership.id)))
        .acting_as(&fx.owner)
        .form([("role", "publisher")])
        .await
        .assert_redirect_to(org(&fx, "/members"));
    assert_eq!(Membership::find_or_fail(membership.id).await?.role, Role::Publisher);

    // The last owner can neither be demoted nor removed.
    let owner = Membership::first_where(Membership::user_id.eq(fx.owner.id))
        .await?
        .unwrap();
    app.put(org(&fx, &format!("/members/{}", owner.id)))
        .acting_as(&fx.owner)
        .from(&org(&fx, "/members"))
        .form([("role", "viewer")])
        .await
        .assert_redirect_back_with_errors(&["role"]);
    app.delete(org(&fx, &format!("/members/{}", owner.id)))
        .acting_as(&fx.owner)
        .from(&org(&fx, "/members"))
        .await
        .assert_redirect_back_with_errors(&["member"]);
    assert_eq!(Membership::find_or_fail(owner.id).await?.role, Role::Owner);

    // Removing a member revokes their CLI tokens for the organization.
    let engineer = Membership::first_where(Membership::user_id.eq(fx.engineer.id))
        .await?
        .unwrap();
    app.delete(org(&fx, &format!("/members/{}", engineer.id)))
        .acting_as(&fx.owner)
        .await
        .assert_redirect_to(org(&fx, "/members"));
    app.post(feature(&fx, "/drafts").replace("/orgs/acme/apps", "/api/v1/apps"))
        .token(&fx.engineer_token)
        .json(source_bundle("3.0.0"))
        .await
        .assert_unauthorized();
    app.get(org(&fx, "")).acting_as(&fx.engineer).await.assert_not_found();
    Ok(())
}
