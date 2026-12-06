//! Publish policy (ADR-0027): the environment's policy as immutable revisions, and the decision
//! on each tenant publication: a permitted change goes live with no provider action, a reviewed
//! one waits, a denied one is refused with reasons, and a guard is never installed by policy.

#![allow(clippy::unwrap_used)]

mod support;

use app::models::{
    Artifact, DeploymentSnapshot, Installation, PublicationDecision, PublicationRequest, PublicationState,
};
use laravel::storage;
use laravel::testing::prelude::*;
use support::policy::{
    ask, declared_build, offer_with_catalog, offer_with_fixtures, preset, preview, publish, register_catalog,
    set_policy, shown, use_preset,
};
use support::studio::{broker, build, declared, fixtures};
use support::*;

/// Contract active, a declarative 1.0.0 installed for tenant-a, the reference catalog registered.
async fn installed_declared(app: &Application, fx: &Fixture) -> (String, String, String) {
    let contract = activate_contract(app, fx).await;
    let (run, base) = declared_build(app, fx, &contract, "1.0.0").await;
    approve(app, fx, run, &base).await;
    install(app, fx, "tenant-a", &base).await.assert_ok();
    let catalog = register_catalog(app, fx, &contract).await;
    (contract, base, catalog)
}

/// A declarative revision that makes the optional `notes` field required: records saved
/// without notes could no longer be read (a breaking storage change).
fn required_notes(version: &str) -> Built {
    let mut built = declared(version).0;
    let at = built.files.iter().position(|(path, _)| path == "storage.json").unwrap();
    let mut storage: serde_json::Value = serde_json::from_slice(&built.files[at].1).unwrap();
    storage["collections"]["inspections"]["record"]["required"]
        .as_array_mut()
        .unwrap()
        .push(json!("notes"));
    storage["collections"]["inspections"]["version"] = json!(2);
    let storage = canonical(&storage);
    let mut manifest: serde_json::Value = serde_json::from_slice(&built.files[0].1).unwrap();
    manifest["storage"]["digest"] = json!(digest(&storage));
    built.files[0].1 = canonical(&manifest);
    built.files[at].1 = storage;
    built
}

async fn generation() -> i64 {
    DeploymentSnapshot::query()
        .order_by(DeploymentSnapshot::generation.desc())
        .first()
        .await
        .unwrap()
        .map_or(0, |snapshot| snapshot.generation)
}

#[laravel::test]
async fn policies_are_immutable_revisions_set_by_publishers(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;

    // Before any revision the environment reviews everything, as it did before policies.
    let shown = app.get(fx.env_url("/publish-policy")).token(&fx.viewer_token).await;
    shown
        .assert_ok()
        .assert_json(json!({ "revision": null, "policy": { "preset": "review-everything" } }));

    let recommended = preset(&app, &fx, "recommended").await;
    for token in [&fx.viewer_token, &fx.engineer_token] {
        app.put(fx.env_url("/publish-policy"))
            .token(token)
            .json(recommended.clone())
            .await
            .assert_forbidden();
    }
    let created = set_policy(&app, &fx, &recommended).await;
    created
        .assert_created()
        .assert_json(json!({ "revision": 1, "preset": "recommended" }));
    // The same document again is no new revision.
    set_policy(&app, &fx, &recommended)
        .await
        .assert_ok()
        .assert_json(json!({ "revision": 1 }));
    let digest = created.json()["digest"].as_str().unwrap().to_owned();
    app.get(fx.env_url("/publish-policy"))
        .token(&fx.viewer_token)
        .await
        .assert_ok()
        .assert_json(json!({ "revision": 1, "digest": digest, "systemActor": format!("policy:{digest}") }));

    // A floor cannot be loosened; an unknown member is refused; nothing is stored.
    let mut loosened = recommended.clone();
    loosened["floors"]["guard"] = json!("permit");
    set_policy(&app, &fx, &loosened).await.assert_status(422);
    let mut unknown = recommended.clone();
    unknown["extra"] = json!(true);
    set_policy(&app, &fx, &unknown).await.assert_status(422);

    use_preset(&app, &fx, "open").await;
    let revisions = app
        .get(fx.env_url("/publish-policy/revisions"))
        .token(&fx.viewer_token)
        .await
        .json();
    let numbers: Vec<i64> = revisions["revisions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|revision| revision["revision"].as_i64().unwrap())
        .collect();
    assert_eq!(numbers, [2, 1]);
    app.assert_database_has("audit_events", json!({ "action": "publish_policy.updated" }))
        .await;
    Ok(())
}

#[laravel::test]
async fn a_permitted_change_goes_live_with_no_provider_action(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let broker = broker(&fx, &["tenant-a", "tenant-b"]).await;
    let (contract, _, catalog) = installed_declared(&app, &fx).await;
    use_preset(&app, &fx, "open").await;
    let policy_digest = app
        .get(fx.env_url("/publish-policy"))
        .token(&fx.viewer_token)
        .await
        .json()["digest"]
        .as_str()
        .unwrap()
        .to_owned();
    let (run, candidate) = declared_build(&app, &fx, &contract, "1.1.0").await;
    let offered = offer_with_catalog(&app, &fx, run, &candidate, &catalog).await;
    let before = generation().await;

    let (preview, published) = publish(&app, &broker, "tenant-a", &offered).await;
    assert_eq!(preview["decision"]["outcome"], "permit", "{preview}");
    published
        .assert_created()
        .assert_json(json!({ "state": "deploying", "artifactDigest": candidate }));
    let id = published.json()["id"].as_str().unwrap().to_owned();

    // Installed, signed and queued in the same decision, by the policy's system actor.
    let request = PublicationRequest::query().first().await?.or_abort(500)?;
    assert_eq!(request.state, PublicationState::Approved);
    assert_eq!(request.decided_by, None);
    let installation = Installation::query().first().await?.or_abort(500)?;
    assert_eq!(installation.artifact_id, request.artifact_id);
    let artifact = Artifact::find(request.artifact_id).await?.or_abort(500)?;
    assert!(artifact.is_approved());
    assert_eq!(artifact.approved_by, None);
    assert_eq!(generation().await, before + 1);
    let actor = format!("policy:{policy_digest}");
    for action in ["artifact.approved", "installation.updated", "publication.approved"] {
        app.assert_database_has(
            "audit_events",
            json!({ "action": action, "actor_type": "policy", "actor_id": actor }),
        )
        .await;
    }
    let decision = PublicationDecision::query().first().await?.or_abort(500)?;
    assert_eq!(decision.publication_request_id, Some(request.id));
    assert_eq!(decision.actor_id, actor);
    assert!(decision.change_facts.is_some());

    // "Live" still waits for the runtime's acknowledgment.
    let view = shown(&app, &broker, "tenant-a", &id).await;
    assert_eq!(view["state"], "deploying", "{view}");
    assert_eq!(view["decision"]["outcome"], "permit");
    assert_eq!(view["decision"]["decidedBy"], "policy");

    // A retry writes nothing twice.
    let binding = preview["binding"]["digest"].as_str().unwrap();
    ask(&app, &broker, "tenant-a", &offered, binding)
        .await
        .assert_created()
        .assert_json(json!({ "id": id }));
    assert_eq!(PublicationDecision::query().count().await?, 1);
    assert_eq!(PublicationRequest::query().count().await?, 1);
    Ok(())
}

#[laravel::test]
async fn review_everything_keeps_every_request_waiting(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let broker = broker(&fx, &["tenant-a"]).await;
    let (contract, base, catalog) = installed_declared(&app, &fx).await;
    let (run, candidate) = declared_build(&app, &fx, &contract, "1.1.0").await;
    let offered = offer_with_catalog(&app, &fx, run, &candidate, &catalog).await;
    let before = generation().await;

    let (_, published) = publish(&app, &broker, "tenant-a", &offered).await;
    published
        .assert_created()
        .assert_json(json!({ "state": "awaiting_approval" }));
    let view = published.json();
    assert_eq!(view["decision"]["outcome"], "review", "{view}");
    assert!(
        view["reason"]
            .as_str()
            .unwrap()
            .starts_with("Waiting for your provider's review."),
        "{view}"
    );
    assert_eq!(generation().await, before);
    let installation = Installation::query().first().await?.or_abort(500)?;
    let installed = Artifact::find(installation.artifact_id).await?.or_abort(500)?;
    assert_eq!(installed.digest, base);
    Ok(())
}

#[laravel::test]
async fn a_change_the_records_cannot_follow_is_denied_with_a_reason(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let broker = broker(&fx, &["tenant-a"]).await;
    let (contract, _, catalog) = installed_declared(&app, &fx).await;
    use_preset(&app, &fx, "open").await;
    let built = required_notes("2.0.0");
    let (run, candidate) = build(&app, &fx, &contract, "2.0.0", &built).await;
    let mut samples = fixtures();
    samples["records"]["inspections"][0]["body"]["notes"] = json!("Checked.");
    let offered = offer_with_fixtures(&app, &fx, (run, &candidate), &catalog, samples).await;
    let before = generation().await;

    // The preview has nothing to bind and says why, in the policy's words.
    let preview = preview(&app, &broker, "tenant-a", &offered).await;
    assert_eq!(preview["decision"]["outcome"], "deny", "{preview}");
    // Studio offers no Publish for it, so the predicted denial is the attempt: recorded once.
    assert_eq!(PublicationDecision::query().count().await?, 1);
    let again = self::preview(&app, &broker, "tenant-a", &offered).await;
    assert_eq!(again["decision"]["outcome"], "deny", "{again}");
    assert_eq!(PublicationDecision::query().count().await?, 1);
    assert_eq!(
        preview["decision"]["alternatives"],
        json!(["Make notes optional, or remove it."]),
        "{preview}"
    );
    // Asking anyway (a client that ignores the preview) is denied server-side, with the reasons.
    let anything = digest(b"anything");
    let refused = ask(&app, &broker, "tenant-a", &offered, &anything).await;
    refused
        .assert_status(409)
        .assert_json(json!({ "code": "policy_denied" }));
    let body = refused.json();
    assert_eq!(body["details"]["reasons"][0]["code"], "floor.schema.breaking", "{body}");
    assert!(body["details"]["decision"].is_string(), "{body}");
    // No request is queued; it is the same denial, recorded once however often it is retried.
    assert_eq!(PublicationRequest::query().count().await?, 0);
    ask(&app, &broker, "tenant-a", &offered, &anything)
        .await
        .assert_status(409);
    assert_eq!(PublicationDecision::query().count().await?, 1);
    assert_eq!(generation().await, before);
    Ok(())
}

#[laravel::test]
async fn the_policy_never_installs_a_guard(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let broker = broker(&fx, &["tenant-a"]).await;
    let (contract, _, catalog) = installed_declared(&app, &fx).await;
    use_preset(&app, &fx, "open").await;
    // The default build carries the job.beforeComplete guard module.
    let (run, guarded) = build_artifact(&app, &fx, &contract, "1.1.0").await;
    let offered = offer_with_catalog(&app, &fx, run, &guarded, &catalog).await;
    let before = generation().await;

    let (preview, published) = publish(&app, &broker, "tenant-a", &offered).await;
    assert_eq!(preview["decision"]["outcome"], "review", "{preview}");
    published
        .assert_created()
        .assert_json(json!({ "state": "awaiting_approval" }));
    let reasons = published.json()["decision"]["reasons"].clone();
    assert!(
        reasons
            .as_array()
            .unwrap()
            .iter()
            .any(|reason| reason["code"] == "floor.guard"),
        "{reasons}"
    );
    assert_eq!(generation().await, before);
    let artifact = Artifact::query()
        .filter(Artifact::digest.eq(guarded.as_str()))
        .first()
        .await?
        .or_abort(500)?;
    assert!(!artifact.is_approved());
    Ok(())
}

#[laravel::test]
async fn a_new_environment_starts_with_review_everything(app: Application) -> laravel::Result<()> {
    let fx = fixture().await;
    let owner = app::actions::access::Member::of(&fx.owner, fx.organization.id).await?;
    let trace = app::actions::access::Trace::new();
    app::actions::environments::create(&owner, &trace, &fx.application.slug, "staging", 3600, false).await?;
    let shown = app
        .get(format!(
            "/api/v1/apps/{}/environments/staging/publish-policy",
            fx.application.slug
        ))
        .token(&fx.viewer_token)
        .await;
    shown
        .assert_ok()
        .assert_json(json!({ "revision": 1, "policy": { "preset": "review-everything", "default": "review" } }));
    Ok(())
}
