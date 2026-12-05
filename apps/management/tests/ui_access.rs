//! Authorization of the management UI (src/routes/web.rs `/orgs/{org}`): every page and form
//! action is 404 for members of another organization (and guests are sent to log in), every
//! form action is 403 for roles that may not take it, and every mutating route needs CSRF.

mod support;

use app::models::{Credential, CredentialKind, Membership, User};
use laravel::testing::TestResponse;
use laravel::testing::prelude::*;
use serde_json::Value;
use support::{FEATURE, Fixture, approved_artifact, contract_bundle, fixture, fixture_named, install, source_bundle};

const REVIEW_EVERYTHING: &str = include_str!("../../../protocol/fixtures/valid/publish-policy/review-everything.json");

enum Body {
    Empty,
    Form(Vec<(&'static str, String)>),
    Json(Value),
}

struct Call {
    method: &'static str,
    url: String,
    body: Body,
}

impl Call {
    fn new(method: &'static str, url: String, body: Body) -> Self {
        Self { method, url, body }
    }
}

async fn send(app: &Application, call: &Call, user: Option<&User>, cross_site: bool) -> TestResponse {
    let mut request = match call.method {
        "POST" => app.post(&call.url),
        "PUT" => app.put(&call.url),
        "DELETE" => app.delete(&call.url),
        _ => app.get(&call.url),
    };
    if let Some(user) = user {
        request = request.acting_as(user);
    }
    if cross_site {
        request = request.header("sec-fetch-site", "cross-site");
    }
    request = match &call.body {
        Body::Empty => request,
        Body::Form(fields) => request.form(fields.clone()),
        Body::Json(value) => request
            .header("content-type", "application/json")
            .body(serde_json::to_vec(value).unwrap_or_default()),
    };
    request.await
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

fn form(fields: &[(&'static str, &str)]) -> Body {
    Body::Form(fields.iter().map(|(key, value)| (*key, (*value).to_owned())).collect())
}

/// State every page has something to show for: an active contract, an approved artifact of
/// revision 1, and an installation for tenant-a.
struct World {
    fx: Fixture,
    contract: String,
    run: String,
    artifact: String,
}

async fn world(app: &Application) -> World {
    let fx = fixture().await;
    let (contract, run, artifact) = approved_artifact(app, &fx, "1.0.0").await;
    install(app, &fx, "tenant-a", &artifact).await.assert_ok();
    World {
        fx,
        contract,
        run: run.to_string(),
        artifact,
    }
}

fn pages(w: &World) -> Vec<String> {
    let fx = &w.fx;
    vec![
        org(fx, ""),
        org(fx, "/members"),
        org(fx, "/tokens"),
        org(fx, "/audit"),
        app_url(fx, ""),
        app_url(fx, &format!("/builds/{}", w.run)),
        app_url(fx, &format!("/artifacts/{}/preview", w.artifact)),
        env(fx, ""),
        env(fx, "/credentials"),
        env(fx, "/guide"),
        env(fx, "/contracts"),
        env(fx, &format!("/contracts/{}", w.contract)),
        env(fx, "/installations"),
        env(fx, "/policy"),
        app_url(fx, "/activity"),
        app_url(fx, "/reviews"),
        app_url(fx, &format!("/features/{FEATURE}")),
        app_url(fx, &format!("/features/{FEATURE}/drafts/1")),
        app_url(fx, &format!("/features/{FEATURE}/drafts/1/preview")),
    ]
}

/// Every form action with a valid body, and the roles that must be refused (403).
async fn actions(w: &World) -> laravel::Result<Vec<(Call, &'static [&'static str])>> {
    let fx = &w.fx;
    let viewer_membership = Membership::first_where(Membership::user_id.eq(fx.viewer.id))
        .await?
        .ok_or_else(|| laravel::Error::msg("no viewer membership"))?;
    let runtime_credential = Credential::first_where(Credential::kind.eq(CredentialKind::Runtime))
        .await?
        .ok_or_else(|| laravel::Error::msg("no runtime credential"))?;
    let contract = serde_json::to_string(&contract_bundle(fx))?;
    let installation = env(fx, &format!("/installations/tenant-a/{FEATURE}"));
    let policy: Value = serde_json::from_str(REVIEW_EVERYTHING)?;
    const NOT_OWNER: &[&str] = &["engineer", "publisher", "viewer"];
    const NOT_ENGINEER: &[&str] = &["publisher", "viewer"];
    const NOT_PUBLISHER: &[&str] = &["engineer", "viewer"];

    Ok(vec![
        (
            Call::new(
                "POST",
                org(fx, "/applications"),
                form(&[("name", "Billing"), ("slug", "billing")]),
            ),
            NOT_OWNER,
        ),
        (
            Call::new(
                "POST",
                org(fx, "/members"),
                form(&[("email", "new@acme.test"), ("name", "New"), ("role", "viewer")]),
            ),
            NOT_OWNER,
        ),
        (
            Call::new(
                "PUT",
                org(fx, &format!("/members/{}", viewer_membership.id)),
                form(&[("role", "engineer")]),
            ),
            NOT_OWNER,
        ),
        (
            Call::new(
                "DELETE",
                org(fx, &format!("/members/{}", viewer_membership.id)),
                Body::Empty,
            ),
            NOT_OWNER,
        ),
        (
            Call::new(
                "DELETE",
                org(fx, &format!("/credentials/{}", runtime_credential.id)),
                Body::Empty,
            ),
            NOT_OWNER,
        ),
        (
            Call::new(
                "POST",
                app_url(fx, "/environments"),
                form(&[("name", "staging"), ("lease_seconds", "86400")]),
            ),
            NOT_OWNER,
        ),
        (
            Call::new("PUT", env(fx, "/lease"), form(&[("lease_seconds", "7200")])),
            NOT_OWNER,
        ),
        (
            Call::new("POST", env(fx, "/credentials"), form(&[("name", "runtime-2")])),
            NOT_OWNER,
        ),
        (
            Call::new("POST", env(fx, "/tenants"), form(&[("external_id", "tenant-c")])),
            NOT_PUBLISHER,
        ),
        (
            Call::new(
                "PUT",
                env(fx, "/tenants/tenant-a/name"),
                form(&[("name", "Northwind Plumbing")]),
            ),
            NOT_PUBLISHER,
        ),
        (
            Call::new("POST", env(fx, "/contracts"), Body::Form(vec![("bundle", contract)])),
            NOT_ENGINEER,
        ),
        (
            Call::new(
                "POST",
                env(fx, &format!("/contracts/{}/activation", w.contract)),
                Body::Empty,
            ),
            NOT_PUBLISHER,
        ),
        (
            Call::new(
                "PUT",
                installation.clone(),
                Body::Form(vec![
                    ("artifact_digest", w.artifact.clone()),
                    ("grants[]", "jobs.read".to_owned()),
                ]),
            ),
            NOT_PUBLISHER,
        ),
        (
            Call::new(
                "POST",
                format!("{installation}/disable"),
                form(&[("reason", "incident"), ("expected_artifact", &w.artifact)]),
            ),
            NOT_PUBLISHER,
        ),
        (
            Call::new(
                "POST",
                format!("{installation}/rollback"),
                form(&[("reason", "incident"), ("expected_artifact", &w.artifact)]),
            ),
            NOT_PUBLISHER,
        ),
        (
            Call::new(
                "POST",
                app_url(fx, &format!("/features/{FEATURE}/drafts")),
                Body::Json(source_bundle("2.0.0")),
            ),
            NOT_ENGINEER,
        ),
        (
            Call::new(
                "POST",
                app_url(fx, &format!("/features/{FEATURE}/drafts/1/builds")),
                form(&[("environment", "development")]),
            ),
            NOT_ENGINEER,
        ),
        (
            Call::new(
                "POST",
                app_url(fx, &format!("/builds/{}/approval", w.run)),
                Body::Form(vec![("artifact_digest", w.artifact.clone())]),
            ),
            NOT_PUBLISHER,
        ),
        (
            Call::new("PUT", env(fx, "/policy"), Body::Json(policy.clone())),
            NOT_PUBLISHER,
        ),
        (
            Call::new("POST", env(fx, "/policy/simulation"), Body::Json(policy)),
            &[],
        ),
        (
            Call::new(
                "POST",
                org(fx, "/tokens"),
                form(&[("name", "ci"), ("scopes[]", "drafts:write")]),
            ),
            &[],
        ),
        (
            Call::new(
                "POST",
                env(fx, "/fixture-checks"),
                form(&[("resources", "{}"), ("slots", "{}")]),
            ),
            &[],
        ),
    ])
}

fn member<'a>(fx: &'a Fixture, role: &str) -> &'a User {
    match role {
        "owner" => &fx.owner,
        "engineer" => &fx.engineer,
        "publisher" => &fx.publisher,
        _ => &fx.viewer,
    }
}

#[laravel::test]
async fn guests_are_sent_to_log_in(app: Application) -> laravel::Result<()> {
    let w = world(&app).await;
    for url in pages(&w) {
        send(&app, &Call::new("GET", url, Body::Empty), None, false)
            .await
            .assert_redirect_to("/login");
    }
    Ok(())
}

#[laravel::test]
async fn every_member_role_can_read_every_page(app: Application) -> laravel::Result<()> {
    let w = world(&app).await;
    for role in ["owner", "engineer", "publisher", "viewer"] {
        for url in pages(&w) {
            let response = send(
                &app,
                &Call::new("GET", url.clone(), Body::Empty),
                Some(member(&w.fx, role)),
                false,
            )
            .await;
            assert!(
                response.text().contains("data-page"),
                "{role} should read {url}: {}",
                response.text().chars().take(300).collect::<String>()
            );
            response.assert_ok();
        }
    }
    Ok(())
}

#[laravel::test]
async fn another_organization_sees_404_on_every_page_and_action(app: Application) -> laravel::Result<()> {
    let w = world(&app).await;
    let other = fixture_named("globex", "otherapp").await;
    for url in pages(&w) {
        send(&app, &Call::new("GET", url, Body::Empty), Some(&other.owner), false)
            .await
            .assert_not_found();
    }
    for (call, _) in actions(&w).await? {
        let response = send(&app, &call, Some(&other.owner), false).await;
        assert_eq!(
            response.error().map(|error| error.status().as_u16()),
            Some(404),
            "{} {} should be 404 for another organization",
            call.method,
            call.url
        );
    }
    Ok(())
}

#[laravel::test]
async fn roles_without_the_ability_are_refused_403(app: Application) -> laravel::Result<()> {
    let w = world(&app).await;
    for (call, refused) in actions(&w).await? {
        for role in refused {
            let response = send(&app, &call, Some(member(&w.fx, role)), false).await;
            assert_eq!(
                response.error().map(|error| error.status().as_u16()),
                Some(403),
                "{} {} should be 403 for {role}",
                call.method,
                call.url
            );
        }
    }
    Ok(())
}

#[laravel::test]
async fn mutating_routes_need_csrf(app: Application) -> laravel::Result<()> {
    let w = world(&app).await;
    for (call, _) in actions(&w).await? {
        send(&app, &call, Some(&w.fx.owner), true).await.assert_status(419);
    }
    Ok(())
}

#[laravel::test]
async fn an_unknown_organization_is_404_like_a_foreign_one(app: Application) -> laravel::Result<()> {
    let fx = fixture().await;
    app.get("/orgs/no-such-org")
        .acting_as(&fx.owner)
        .await
        .assert_not_found();
    app.get(format!("/orgs/{}/apps/no-such-app", fx.organization.slug))
        .acting_as(&fx.owner)
        .await
        .assert_not_found();
    Ok(())
}
