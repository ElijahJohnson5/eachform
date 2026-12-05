mod support;

use app::actions::access::{Member, Trace};
use app::actions::{credentials, studio};
use app::models::{Credential, CredentialKind};
use app::support::digest::secret_hash;
use laravel::testing::{TestResponse, prelude::*};
use laravel::time::Timestamp;
use serde::Deserialize;
use serde_json::Value;
use support::{Fixture, fixture, fixture_named};

const SESSIONS: &str = "/api/v1/studio/sessions";
const CAPABILITIES: &str = "/api/v1/studio/capabilities";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionResponse {
    token: String,
    expires_at: Timestamp,
}

#[laravel::test]
async fn studio_exchanges_hash_secrets_and_deny_nonce_and_session_replay(app: Application) -> laravel::Result<()> {
    let fx = fixture().await;
    let broker = broker(&fx).await?;
    set_eligibility(&fx, "tenant-a", true).await?;

    let nonce = "nonce-first-session";
    let session = issued(&app, &broker.token, "tenant-a", nonce).await?;
    assert!(session.expires_at > laravel::now().timestamp());
    assert!(session.token.starts_with("efm_ss_"));
    app.assert_database_has(
        "studio_sessions",
        json!({
            "broker_id": broker.credential.id.to_string(),
            "token_hash": secret_hash(&session.token),
            "nonce_hash": secret_hash(nonce),
            "organization_id": fx.organization.id.to_string(),
            "application_id": fx.application.id.to_string(),
            "environment_id": fx.environment.id.to_string(),
            "actor_id": "operator-1",
            "audience": "studio",
        }),
    )
    .await;

    exchange(&app, &broker.token, claims("tenant-a", nonce))
        .await
        .assert_status(409);
    app.get(format!("{CAPABILITIES}?tenantId=tenant-b&actorId=spoofed"))
        .token(&session.token)
        .header("x-tenant-id", "tenant-b")
        .await
        .assert_ok()
        .assert_header("cache-control", "no-store")
        .assert_exact_json(json!({
            "appId": fx.application.slug,
            "environmentId": fx.environment.id,
            "actorId": "operator-1",
            "tenantId": "tenant-a",
            "contractDigest": null,
            "preview": { "data": "live-read-only" },
        }));
    app.get(CAPABILITIES).token(&session.token).await.assert_unauthorized();
    exchange(&app, &broker.token, claims("tenant-a", nonce))
        .await
        .assert_status(409);

    Ok(())
}

#[laravel::test]
async fn studio_limits_exchange_to_broker_environment_and_delegated_admin(app: Application) -> laravel::Result<()> {
    let fx = fixture().await;
    let other = fixture_named("other", "other-app").await;
    let broker = broker(&fx).await?;
    set_eligibility(&other, "tenant-b", true).await?;

    let body = claims("tenant-b", "nonce-eligibility");
    app.post(SESSIONS).json(&body).await.assert_unauthorized();
    for token in [&fx.runtime_token, &fx.owner_token, &fx.worker_token] {
        exchange(&app, token, body.clone()).await.assert_forbidden();
    }
    exchange(&app, &broker.token, body.clone()).await.assert_forbidden();
    exchange(&app, &broker.token, claims("unknown", "nonce-unknown-tenant"))
        .await
        .assert_forbidden();
    set_eligibility(&fx, "tenant-b", true).await?;

    let mut member_claims = body.clone();
    member_claims["role"] = json!("member");
    exchange(&app, &broker.token, member_claims).await.assert_forbidden();
    let mut runtime_claims = body.clone();
    runtime_claims["audience"] = json!("runtime");
    exchange(&app, &broker.token, runtime_claims).await.assert_forbidden();
    let mut spoofed_claims = body;
    spoofed_claims["environmentId"] = json!(other.environment.id);
    exchange(&app, &broker.token, spoofed_claims).await.assert_status(422);

    app.get("/api/v1/me").token(&broker.token).await.assert_forbidden();
    app.get("/api/v1/runtime/snapshots/latest")
        .token(&broker.token)
        .await
        .assert_forbidden();
    app.get(CAPABILITIES).token(&broker.token).await.assert_unauthorized();

    let session = issued(&app, &broker.token, "tenant-b", "nonce-eligibility").await?;
    app.get("/api/v1/me").token(&session.token).await.assert_unauthorized();
    exchange(&app, &session.token, claims("tenant-b", "nonce-new-exchange"))
        .await
        .assert_unauthorized();
    app.get(CAPABILITIES)
        .token(&session.token)
        .await
        .assert_ok()
        .assert_json_path("environmentId", fx.environment.id.to_string())
        .assert_json_path("tenantId", "tenant-b");

    Ok(())
}

#[laravel::test]
async fn studio_checks_expiry_and_revocation_before_each_use(app: Application) -> laravel::Result<()> {
    let fx = fixture().await;
    let broker = broker(&fx).await?;
    set_eligibility(&fx, "tenant-a", true).await?;

    let expires = issued(&app, &broker.token, "tenant-a", "nonce-expiry-case").await?;
    app.travel(61.seconds());
    app.get(CAPABILITIES).token(&expires.token).await.assert_unauthorized();
    exchange(&app, &broker.token, claims("tenant-a", "nonce-expiry-case"))
        .await
        .assert_status(409);
    app.travel_back();

    let disabled = issued(&app, &broker.token, "tenant-a", "nonce-disabled-case").await?;
    set_eligibility(&fx, "tenant-a", false).await?;
    app.get(CAPABILITIES).token(&disabled.token).await.assert_unauthorized();
    exchange(&app, &broker.token, claims("tenant-a", "nonce-tenant-disabled"))
        .await
        .assert_forbidden();
    set_eligibility(&fx, "tenant-a", true).await?;
    app.get(CAPABILITIES).token(&disabled.token).await.assert_unauthorized();

    let revoked = issued(&app, &broker.token, "tenant-a", "nonce-revoked-case").await?;
    let owner = Member::of(&fx.owner, fx.organization.id).await?;
    credentials::revoke(&owner, &Trace::new(), broker.credential.id).await?;
    app.get(CAPABILITIES).token(&revoked.token).await.assert_unauthorized();
    exchange(&app, &broker.token, claims("tenant-a", "nonce-broker-revoked"))
        .await
        .assert_unauthorized();

    Ok(())
}

#[laravel::test]
async fn studio_capabilities_follow_the_environment_preview_policy(app: Application) -> laravel::Result<()> {
    let fx = fixture().await;
    let broker = broker(&fx).await?;
    set_eligibility(&fx, "tenant-a", true).await?;
    let preview = |token: String| {
        let app = &app;
        async move {
            let response = app.get(CAPABILITIES).token(&token).await;
            response.assert_ok();
            response.json()["preview"].clone()
        }
    };

    let live = issued(&app, &broker.token, "tenant-a", "nonce-preview-live").await?;
    assert_eq!(preview(live.token).await, json!({ "data": "live-read-only" }));

    // The provider says previews use sample data: Studio must not read live data.
    let mut policy = support::policy::preset(&app, &fx, "review-everything").await;
    policy["preview"] = json!({ "data": "synthetic" });
    support::policy::set_policy(&app, &fx, &policy).await.assert_created();
    let synthetic = issued(&app, &broker.token, "tenant-a", "nonce-preview-synthetic").await?;
    assert_eq!(preview(synthetic.token).await, json!({ "data": "synthetic" }));

    // A policy that leaves `preview` out is stored with the default: live, read only.
    policy.as_object_mut().map(|members| members.remove("preview"));
    support::policy::set_policy(&app, &fx, &policy).await.assert_created();
    let default = issued(&app, &broker.token, "tenant-a", "nonce-preview-default").await?;
    assert_eq!(preview(default.token).await, json!({ "data": "live-read-only" }));

    Ok(())
}

#[laravel::test]
async fn provider_owner_can_issue_brokers_and_opt_in_mapped_tenants(app: Application) -> laravel::Result<()> {
    let fx = fixture().await;
    let base = format!(
        "/orgs/{}/apps/{}/environments/{}",
        fx.organization.slug, fx.application.slug, fx.environment.name,
    );
    let credentials = format!("{base}/credentials");
    let eligibility = format!("{base}/tenants/studio-eligibility");

    app.post(&credentials)
        .acting_as(&fx.publisher)
        .form([("name", "studio-host"), ("studio_broker", "1")])
        .await
        .assert_forbidden();
    app.put(&eligibility)
        .acting_as(&fx.publisher)
        .form([("external_id", "tenant-a"), ("enabled", "1")])
        .await
        .assert_forbidden();

    app.post(&credentials)
        .acting_as(&fx.owner)
        .form([("name", "studio-host"), ("studio_broker", "1")])
        .await
        .assert_ok()
        .assert_inertia()
        .equals("issued.name", "studio-host");
    let stored = Credential::first_where(Credential::name.eq("studio-host"))
        .await?
        .or_abort(500)?;
    assert_eq!(stored.kind, CredentialKind::StudioBroker);
    assert_eq!(stored.environment_id, Some(fx.environment.id));
    assert_eq!(stored.scopes.as_slice(), ["studio:exchange"]);
    app.get(&credentials)
        .acting_as(&fx.owner)
        .await
        .assert_inertia()
        .missing("issued");

    app.put(&eligibility)
        .acting_as(&fx.owner)
        .from(&base)
        .form([("external_id", "tenant-a"), ("enabled", "1")])
        .await
        .assert_redirect_back();
    app.assert_database_has(
        "external_tenants",
        json!({"environment_id": fx.environment.id.to_string(), "external_id": "tenant-a", "studio_enabled": true}),
    )
    .await;

    Ok(())
}

fn claims(tenant: &str, nonce: &str) -> Value {
    json!({
        "tenantExternalId": tenant,
        "actorId": "operator-1",
        "role": "admin",
        "audience": "studio",
        "nonce": nonce,
    })
}

async fn exchange(app: &Application, broker_token: &str, body: Value) -> TestResponse {
    app.post(SESSIONS).token(broker_token).json(body).await
}

async fn issued(app: &Application, broker_token: &str, tenant: &str, nonce: &str) -> laravel::Result<SessionResponse> {
    let response = exchange(app, broker_token, claims(tenant, nonce)).await;
    response.assert_created().assert_header("cache-control", "no-store");
    Ok(serde_json::from_str(&response.text())?)
}

async fn broker(fx: &Fixture) -> laravel::Result<credentials::Issued> {
    let owner = Member::of(&fx.owner, fx.organization.id).await?;
    credentials::issue_studio_broker(&owner, &Trace::new(), &fx.environment, "studio").await
}

async fn set_eligibility(fx: &Fixture, tenant: &str, enabled: bool) -> laravel::Result<()> {
    let owner = Member::of(&fx.owner, fx.organization.id).await?;
    studio::set_eligibility(
        &owner,
        &Trace::new(),
        &fx.application.slug,
        &fx.environment.name,
        tenant,
        enabled,
    )
    .await
}
