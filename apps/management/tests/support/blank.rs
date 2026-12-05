//! A tenant's new feature in Studio (ADR-0033): a provider revision offered with the registered
//! catalog (whose sample data a new feature previews with), a blank conversation, draft turns and
//! draft builds of a feature whose id is the generated slug.

use laravel::str::Uuid;
use laravel::testing::TestResponse;
use serde_json::Value;

use super::candidates::{BRIEF, PLAN};
use super::policy::{declared_build, offer_with_catalog, register_catalog};
use super::studio::{broker, declared, session};
use super::*;

pub struct World {
    pub fx: Fixture,
    pub broker: String,
    pub contract: String,
    pub catalog: String,
    /// A provider offer of the example feature (a template; its fixtures are the samples).
    pub template: String,
    pub template_artifact: String,
}

/// Contract and catalog registered, tenants A and B in Studio, one provider revision offered.
pub async fn world(app: &Application) -> World {
    let fx = fixture().await;
    let broker = broker(&fx, &["tenant-a", "tenant-b"]).await;
    let contract = activate_page_contract(app, &fx).await;
    let catalog = register_catalog(app, &fx, &contract).await;
    let (run, artifact) = declared_build(app, &fx, &contract, "1.0.0").await;
    approve(app, &fx, run, &artifact).await;
    let template = offer_with_catalog(app, &fx, run, &artifact, &catalog).await;
    World {
        fx,
        broker,
        contract,
        catalog,
        template,
        template_artifact: artifact,
    }
}

/// Registers and activates the change-facts reference contract (the reference contract plus the
/// custom page surface and `jobs.list`, which a new feature's pages use).
async fn activate_page_contract(app: &Application, fx: &Fixture) -> String {
    let mut bundle: Value = serde_json::from_str(PAGE_CONTRACT).unwrap();
    bundle["appId"] = json!(fx.application.slug);
    bundle["environment"] = json!(fx.environment.name);
    let response = app
        .post(fx.env_url("/contracts"))
        .token(&fx.engineer_token)
        .json(bundle)
        .await;
    response.assert_created();
    let contract = response.json()["digest"].as_str().unwrap().to_owned();
    app.post(fx.env_url(&format!("/contracts/{contract}/activate")))
        .token(&fx.publisher_token)
        .await
        .assert_no_content();
    contract
}

const PAGE_CONTRACT: &str = include_str!("../../../../protocol/fixtures/change-facts/contract.json");

/// A conversation of the world's tenant on its new feature, as the relay reads it.
pub struct Blank {
    pub conversation: String,
    pub feature: String,
}

pub async fn start(app: &Application, w: &World, tenant: &str, body: Value) -> TestResponse {
    let token = session(app, &w.broker, tenant).await;
    let mut body = body;
    body["catalogDigest"] = json!(w.catalog);
    body["contractDigest"] = json!(w.contract);
    app.post("/api/v1/studio/conversations").token(&token).json(body).await
}

/// Starts something new for `tenant`, named `name`.
pub async fn blank(app: &Application, w: &World, tenant: &str, name: &str) -> (Blank, Value) {
    let started = start(app, w, tenant, json!({ "start": "blank", "name": name })).await;
    started.assert_created();
    let view = started.json();
    (
        Blank {
            conversation: view["id"].as_str().unwrap().to_owned(),
            feature: view["feature"].as_str().unwrap().to_owned(),
        },
        view,
    )
}

/// The reference guard plan as a plan of `feature` at `version`, pinned to the world's catalog.
pub fn plan_of(w: &World, feature: &str, version: &str) -> Value {
    let mut plan: Value = serde_json::from_str(PLAN).unwrap();
    plan["feature"]["id"] = json!(feature);
    plan["feature"]["version"] = json!(version);
    plan["pins"] = json!({ "catalog": w.catalog, "contract": w.contract });
    plan
}

const MANIFEST: &str = include_str!("../../../../protocol/fixtures/change-facts/revisions/base/manifest.json");
const STORAGE_DOC: &str = include_str!("../../../../protocol/fixtures/change-facts/revisions/base/storage.json");
const PAGES: [(&str, &str); 4] = [
    (
        "pages/equipment.json",
        include_str!("../../../../protocol/fixtures/change-facts/revisions/base/pages/equipment.json"),
    ),
    (
        "pages/equipment-attention.json",
        include_str!("../../../../protocol/fixtures/change-facts/revisions/base/pages/equipment-attention.json"),
    ),
    (
        "pages/equipment-edit.json",
        include_str!("../../../../protocol/fixtures/change-facts/revisions/base/pages/equipment-edit.json"),
    ),
    (
        "pages/job-equipment.json",
        include_str!("../../../../protocol/fixtures/change-facts/revisions/base/pages/job-equipment.json"),
    ),
];

/// What a page plan of a new feature lowers to: the change-facts reference revision (equipment
/// pages and their collection; no slot UI, which the policy can't classify, and no logic) as
/// `feature` at `version`, and its source bundle.
pub fn built_of(feature: &str, version: &str) -> (Built, Value) {
    let mut manifest: Value = serde_json::from_str(MANIFEST).unwrap();
    let storage = canonical(&serde_json::from_str(STORAGE_DOC).unwrap());
    manifest["id"] = json!(feature);
    manifest["version"] = json!(version);
    manifest["storage"]["digest"] = json!(digest(&storage));
    let mut files = vec![("storage.json".to_owned(), storage)];
    for (path, text) in PAGES {
        let bytes = canonical(&serde_json::from_str(text).unwrap());
        for page in manifest["pages"].as_object_mut().unwrap().values_mut() {
            if page["ui"]["path"] == path {
                page["ui"]["digest"] = json!(digest(&bytes));
            }
        }
        files.push((path.to_owned(), bytes));
    }
    files.insert(0, ("manifest.json".to_owned(), canonical(&manifest)));
    let mut built = declared(version).0;
    built.files = files;
    let files: serde_json::Map<String, Value> = built
        .files
        .iter()
        .map(|(path, bytes)| (path.clone(), json!(base64::Engine::encode(&STANDARD, bytes))))
        .collect();
    (built, json!({ "protocol": 1, "feature": feature, "files": files }))
}

/// Saves a draft turn (expected version `expected`, base `base`); returns `(plan digest, manifest)`.
pub async fn turn(
    app: &Application,
    w: &World,
    tenant: &str,
    b: &Blank,
    expected: i64,
    base: Option<&str>,
    version: &str,
) -> TestResponse {
    let plan = plan_of(w, &b.feature, version);
    let (built, _) = built_of(&b.feature, version);
    let token = session(app, &w.broker, tenant).await;
    app.post(format!("/api/v1/studio/conversations/{}/turns", b.conversation))
        .token(&token)
        .json(json!({
            "expectedVersion": expected,
            "baseArtifactDigest": base,
            "state": "previewing",
            "message": { "text": "We need a way to track loaner tools" },
            "reply": { "kind": "draft", "body": { "summary": "Draft." } },
            "draft": {
                "plan": plan,
                "planDigest": digest(&canonical(&plan)),
                "manifestDigest": digest(&built.files[0].1),
                "briefDigest": BRIEF,
            },
        }))
        .await
}

/// The preview fixtures the relay received for the conversation.
pub async fn conversation(app: &Application, w: &World, tenant: &str, id: &str) -> TestResponse {
    let token = session(app, &w.broker, tenant).await;
    app.get(format!("/api/v1/studio/conversations/{id}"))
        .token(&token)
        .await
}

/// Requests a build of draft `draft_version` (version `version`) with base `base`.
pub async fn request_build(
    app: &Application,
    w: &World,
    tenant: &str,
    b: &Blank,
    draft_version: i64,
    base: Option<&str>,
    version: &str,
) -> TestResponse {
    let plan = plan_of(w, &b.feature, version);
    let (built, source) = built_of(&b.feature, version);
    let shown = conversation(app, w, "tenant-a", &b.conversation).await.json();
    let token = session(app, &w.broker, tenant).await;
    app.post(format!("/api/v1/studio/conversations/{}/candidates", b.conversation))
        .token(&token)
        .json(json!({
            "draftVersion": draft_version,
            "planDigest": digest(&canonical(&plan)),
            "manifestDigest": digest(&built.files[0].1),
            "baseArtifactDigest": base,
            "catalogDigest": w.catalog,
            "contractDigest": w.contract,
            "source": source,
            "fixtures": shown["fixtures"],
        }))
        .await
}

/// The build worker completes the tenant-scoped run of `feature` at `version`.
pub async fn work(app: &Application, w: &World, feature: &str, version: &str) {
    let (built, source) = built_of(feature, version);
    let lease = lease(app, &w.fx).await;
    assert_eq!(lease["source"], source);
    let run: Uuid = lease["buildRunId"].as_str().unwrap().parse().unwrap();
    let token = lease["leaseToken"].as_str().unwrap().to_owned();
    built.upload(app, &w.fx, run, &token).await;
    let mut descriptor = built.descriptor(&w.fx, version, run, &digest(&canonical(&source)), &w.contract);
    descriptor["feature"] = json!(feature);
    complete(
        app,
        &w.fx,
        run,
        json!({ "leaseToken": token, "outcome": "succeeded", "descriptor": descriptor, "report": built.report_ref() }),
    )
    .await
    .assert_no_content();
}

/// Draft 1 of a new feature, built to a ready offer for `tenant-a`; returns `(offer, artifact)`.
pub async fn ready_blank(app: &Application, w: &World, b: &Blank, version: &str) -> (String, String) {
    turn(app, w, "tenant-a", b, 0, None, version).await.assert_created();
    request_build(app, w, "tenant-a", b, 1, None, version)
        .await
        .assert_created();
    work(app, w, &b.feature, version).await;
    let shown = conversation(app, w, "tenant-a", &b.conversation).await.json();
    let candidate = &shown["candidates"][0];
    assert_eq!(candidate["state"], "ready", "{candidate}");
    (
        candidate["offer"].as_str().unwrap().to_owned(),
        candidate["artifactDigest"].as_str().unwrap().to_owned(),
    )
}

/// The tenant's Studio features list.
pub async fn features(app: &Application, w: &World, tenant: &str) -> Vec<Value> {
    let token = session(app, &w.broker, tenant).await;
    let response = app.get("/api/v1/studio/features").token(&token).await;
    response.assert_ok();
    response.json()["features"].as_array().unwrap().clone()
}
