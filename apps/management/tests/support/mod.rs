//! Shared fixtures for the registry tests: an organization with one user per role, the
//! `fieldservice` app with a test environment and two mapped tenants, credentials, and helpers
//! that drive the API through a whole build → approve → install flow.
#![allow(dead_code, clippy::unwrap_used, clippy::expect_used, clippy::panic, unreachable_pub)]

use app::actions::access::{Member, Trace};
use app::actions::credentials;
use app::models::{
    DeploymentSnapshot, Environment, ExternalTenant, HostApplication, Membership, Organization, Role, User,
};
use app::support::blobs;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use eachform_protocol::signature::{Verified, verify_envelope, verify_sync_response};
use eachform_protocol::{ArtifactDescriptor, InstallationIndex, InstallationSnapshot};
use laravel::model::create;
use laravel::str::Uuid;
use laravel::testing::TestResponse;
use laravel::testing::prelude::*;
use serde_json::Value;

pub const CONTRACT: &str =
    include_str!("../../../../protocol/fixtures/valid/contract-bundle/reference-field-service.json");
pub const UI_PANEL: &str =
    include_str!("../../../../examples/features/installation-compliance/ui/inspection-panel.json");
pub const STORAGE: &str = include_str!("../../../../examples/features/installation-compliance/storage.json");
pub const FEATURE_TEMPLATE: &str = include_str!("../../../../examples/features/installation-compliance/feature.json");
pub const HOOK_SOURCE: &str =
    include_str!("../../../../examples/features/installation-compliance/hooks/before-complete.ts");
pub const FEATURE: &str = "installation-compliance";

pub mod blank;
pub mod candidates;
pub mod console;
pub mod fake_engine;
pub mod fake_guards;
pub mod fake_pages;
pub mod fake_plane;
pub mod fake_runtime;
pub mod policy;
pub mod storage;
pub mod studio;

pub struct Fixture {
    pub organization: Organization,
    pub application: HostApplication,
    pub environment: Environment,
    pub owner: User,
    pub engineer: User,
    pub publisher: User,
    pub viewer: User,
    pub owner_token: String,
    pub engineer_token: String,
    pub publisher_token: String,
    pub viewer_token: String,
    pub runtime_token: String,
    pub worker_token: String,
}

impl Fixture {
    pub fn env_url(&self, rest: &str) -> String {
        format!(
            "/api/v1/apps/{}/environments/{}{rest}",
            self.application.slug, self.environment.name
        )
    }

    pub fn feature_url(&self, rest: &str) -> String {
        format!("/api/v1/apps/{}/features/{FEATURE}{rest}", self.application.slug)
    }

    pub fn installation_url(&self, tenant: &str, rest: &str) -> String {
        self.env_url(&format!("/installations/{tenant}/{FEATURE}{rest}"))
    }
}

pub const ALL_USER_SCOPES: [&str; 5] = [
    "contracts:write",
    "drafts:write",
    "builds:write",
    "releases:approve",
    "installations:write",
];

pub async fn fixture() -> Fixture {
    fixture_named("acme", "fieldservice").await
}

pub async fn fixture_named(organization: &str, app: &str) -> Fixture {
    let organization = create!(Organization {
        name: organization,
        slug: organization
    })
    .await
    .unwrap();
    let application = create!(HostApplication {
        organization_id: organization.id,
        name: "Field Service",
        slug: app,
    })
    .await
    .unwrap();
    let environment = create!(Environment {
        application_id: application.id,
        name: "development",
        lease_seconds: 3_600_i64,
        is_test: true,
    })
    .await
    .unwrap();
    for tenant in ["tenant-a", "tenant-b"] {
        create!(ExternalTenant {
            environment_id: environment.id,
            external_id: tenant
        })
        .await
        .unwrap();
    }

    let owner = user(&organization, Role::Owner).await;
    let engineer = user(&organization, Role::Engineer).await;
    let publisher = user(&organization, Role::Publisher).await;
    let viewer = user(&organization, Role::Viewer).await;

    let trace = Trace::new();
    let owner_member = Member::of(&owner, organization.id).await.unwrap();
    let runtime_token = credentials::issue_runtime(&owner_member, &trace, &environment, "runtime")
        .await
        .unwrap()
        .token;
    let worker_token = credentials::issue_build_worker(&trace, "worker").await.unwrap().token;

    Fixture {
        owner_token: token(&owner, &organization, &ALL_USER_SCOPES).await,
        engineer_token: token(&engineer, &organization, &ALL_USER_SCOPES).await,
        publisher_token: token(&publisher, &organization, &ALL_USER_SCOPES).await,
        viewer_token: token(&viewer, &organization, &ALL_USER_SCOPES).await,
        organization,
        application,
        environment,
        owner,
        engineer,
        publisher,
        viewer,
        runtime_token,
        worker_token,
    }
}

pub async fn user(organization: &Organization, role: Role) -> User {
    let user = User::factory().create().await.unwrap();
    create!(Membership {
        organization_id: organization.id,
        user_id: user.id,
        role
    })
    .await
    .unwrap();
    user
}

pub async fn token(user: &User, organization: &Organization, scopes: &[&str]) -> String {
    let member = Member::of(user, organization.id).await.unwrap();
    let scopes: Vec<String> = scopes.iter().map(|s| (*s).to_owned()).collect();
    credentials::issue_user_token(&member, &Trace::new(), "test", &scopes, None)
        .await
        .unwrap()
        .token
}

pub fn contract_bundle(fx: &Fixture) -> Value {
    let mut bundle: Value = serde_json::from_str(CONTRACT).unwrap();
    bundle["appId"] = json!(fx.application.slug);
    bundle["environment"] = json!(fx.environment.name);
    bundle
}

pub fn digest(bytes: &[u8]) -> String {
    eachform_protocol::digest_bytes(bytes).as_str().to_owned()
}

pub fn canonical(value: &Value) -> Vec<u8> {
    eachform_protocol::canonical_json(value).unwrap()
}

/// Registers the reference contract (engineer) and activates it (publisher).
pub async fn activate_contract(app: &Application, fx: &Fixture) -> String {
    let response = app
        .post(fx.env_url("/contracts"))
        .token(&fx.engineer_token)
        .json(contract_bundle(fx))
        .await;
    response.assert_created();
    let contract_digest = response.json()["digest"].as_str().unwrap().to_owned();

    app.post(fx.env_url(&format!("/contracts/{contract_digest}/activate")))
        .token(&fx.publisher_token)
        .await
        .assert_no_content();
    contract_digest
}

/// A source bundle for the example feature; `version` changes feature.json so each version is
/// a distinct draft.
pub fn source_bundle(version: &str) -> Value {
    let mut template: Value = serde_json::from_str(FEATURE_TEMPLATE).unwrap();
    template["version"] = json!(version);
    json!({
        "protocol": 1,
        "feature": FEATURE,
        "files": {
            "feature.json": STANDARD.encode(serde_json::to_vec(&template).unwrap()),
            "storage.json": STANDARD.encode(STORAGE),
            "ui/inspection-panel.json": STANDARD.encode(UI_PANEL),
            "hooks/before-complete.ts": STANDARD.encode(HOOK_SOURCE),
        }
    })
}

pub async fn push_draft(app: &Application, fx: &Fixture, version: &str) -> (i64, String) {
    let response = app
        .post(fx.feature_url("/drafts"))
        .token(&fx.engineer_token)
        .json(source_bundle(version))
        .await;
    response.assert_successful();
    let body = response.json();
    (
        body["revision"].as_i64().unwrap(),
        body["sourceDigest"].as_str().unwrap().to_owned(),
    )
}

pub async fn queue_build(app: &Application, fx: &Fixture, revision: i64) -> Uuid {
    let response = app
        .post(fx.feature_url(&format!("/drafts/{revision}/builds")))
        .token(&fx.engineer_token)
        .json(json!({ "environment": fx.environment.name }))
        .await;
    response.assert_created();
    response.json()["buildRunId"].as_str().unwrap().parse().unwrap()
}

pub async fn lease(app: &Application, fx: &Fixture) -> Value {
    let response = app
        .post("/api/v1/build-worker/lease")
        .token(&fx.worker_token)
        .json(json!({ "workerId": "worker-1" }))
        .await;
    response.assert_ok();
    response.json()
}

/// A provider suite for the example feature's guard (ADR-0026): two cases, as `suite push` sends it.
pub fn provider_suite() -> Value {
    let case = |name: &str, value: u64, allowed: bool| {
        json!({
            "name": name,
            "hook": "job.beforeComplete",
            "input": {
                "job": { "id": "job-1", "kind": "commercial", "valueCents": value, "status": "in_progress" },
                "evidence": { "verifiedPhotoRefs": [{ "id": "p1" }, { "id": "p2" }, { "id": "p3" }], "checklistComplete": true, "supervisorApproval": null }
            },
            "expect": if allowed { json!({ "allowed": true }) } else { json!({ "allowed": false, "reasonCode": "compliance.supervisor_approval_missing" }) }
        })
    };
    json!({ "protocol": 1, "guards": [case("at the threshold", 500_000, true), case("above the threshold", 500_001, false)] })
}

/// Pushes `suite` as the feature's provider suite (publisher); the suite view.
pub async fn push_suite(app: &Application, fx: &Fixture, suite: &Value) -> Value {
    let response = app
        .post(fx.feature_url("/suites"))
        .token(&fx.publisher_token)
        .json(suite.clone())
        .await;
    response.assert_successful();
    response.json()
}

/// What a worker would produce for the example feature at `version`.
#[derive(Clone)]
pub struct Built {
    pub files: Vec<(String, Vec<u8>)>,
    pub report: Vec<u8>,
}

impl Built {
    pub fn new(version: &str, outcome: &str) -> Self {
        let ui = canonical(&serde_json::from_str(UI_PANEL).unwrap());
        let storage = canonical(&serde_json::from_str(STORAGE).unwrap());
        let wasm = format!("\0asm fake guard module {version}").into_bytes();
        let manifest = json!({
            "protocol": 1,
            "id": FEATURE,
            "version": version,
            "requires": {
                "slots": { "job.details.sidebar": "^1.0.0" },
                "resources": { "jobs.get": "^1.0.0" },
                "actions": { "jobs.recordInspection": "^1.0.0" },
                "hooks": { "job.beforeComplete": "^1.0.0" },
                "components": {}
            },
            "permissions": ["jobs.read", "inspections.write"],
            "ui": { "job.details.sidebar": { "path": "ui/inspection-panel.json", "digest": digest(&ui) } },
            "logic": { "job.beforeComplete": { "path": "hooks/before-complete.wasm", "digest": digest(&wasm) } },
            "storage": { "path": "storage.json", "digest": digest(&storage) }
        });
        let report = canonical(&json!({
            "protocol": 1,
            "outcome": outcome,
            "stages": [],
            "diagnostics": [],
            "tests": [],
            "reproducible": null
        }));
        Self {
            files: vec![
                ("manifest.json".to_owned(), canonical(&manifest)),
                ("ui/inspection-panel.json".to_owned(), ui),
                ("hooks/before-complete.wasm".to_owned(), wasm),
                ("storage.json".to_owned(), storage),
            ],
            report,
        }
    }

    /// The same output with a report whose evidence passes every suite `lease` carries (the
    /// case names of each suite, all passed), as a worker running a correct guard reports it.
    pub fn passing(&self, lease: &Value) -> Self {
        self.with_evidence(lease, |_| "passed")
    }

    /// The same output with evidence for every leased suite, each case's outcome from `outcome`.
    pub fn with_evidence(&self, lease: &Value, outcome: impl Fn(&str) -> &'static str) -> Self {
        let mut report: Value = serde_json::from_slice(&self.report).unwrap();
        let suites = lease["suites"].as_array().cloned().unwrap_or_default();
        if !suites.is_empty() {
            report["evidence"] = suites
                .iter()
                .map(|suite| {
                    let tests: Vec<Value> = suite["fixtures"]["guards"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|case| {
                            let name = case["name"].as_str().unwrap();
                            json!({ "name": name, "outcome": outcome(name) })
                        })
                        .collect();
                    json!({ "hook": suite["hook"], "revision": suite["revision"], "digest": suite["digest"], "tests": tests })
                })
                .collect();
        }
        Self {
            files: self.files.clone(),
            report: canonical(&report),
        }
    }

    pub fn report_ref(&self) -> Value {
        json!({ "digest": digest(&self.report), "size": self.report.len() })
    }

    pub fn descriptor(&self, fx: &Fixture, version: &str, run: Uuid, source: &str, contract: &str) -> Value {
        let files: serde_json::Map<String, Value> = self
            .files
            .iter()
            .map(|(path, bytes)| (path.clone(), json!({ "digest": digest(bytes), "size": bytes.len() })))
            .collect();
        let manifest = &files["manifest.json"];
        json!({
            "protocol": 1,
            "app": fx.application.slug,
            "feature": FEATURE,
            "version": version,
            "manifest": { "path": "manifest.json", "digest": manifest["digest"], "size": manifest["size"] },
            "files": files,
            "source": { "digest": source },
            "contract": { "digest": contract },
            "build": {
                "buildRunId": run.to_string(),
                "report": self.report_ref(),
                "toolchain": { "extism-js": "1.7.0", "binaryen": "133" }
            }
        })
    }

    pub async fn upload(&self, app: &Application, fx: &Fixture, run: Uuid, lease_token: &str) {
        for bytes in self.files.iter().map(|(_, b)| b).chain([&self.report]) {
            upload(app, fx, run, lease_token, bytes).await.assert_no_content();
        }
    }
}

pub async fn upload(app: &Application, fx: &Fixture, run: Uuid, lease_token: &str, bytes: &[u8]) -> TestResponse {
    app.put(format!("/api/v1/build-worker/builds/{run}/blobs/{}", digest(bytes)))
        .token(&fx.worker_token)
        .header("x-eachform-lease-token", lease_token)
        .header("content-type", "application/octet-stream")
        .body(bytes.to_vec())
        .await
}

pub async fn complete(app: &Application, fx: &Fixture, run: Uuid, body: Value) -> TestResponse {
    app.post(format!("/api/v1/build-worker/builds/{run}/complete"))
        .token(&fx.worker_token)
        .json(body)
        .await
}

/// Pushes, builds (as the worker, with passing evidence of the provider suite it pushes first)
/// and returns `(build run, artifact digest)`.
pub async fn build_artifact(app: &Application, fx: &Fixture, contract: &str, version: &str) -> (Uuid, String) {
    push_suite(app, fx, &provider_suite()).await;
    let (revision, source) = push_draft(app, fx, version).await;
    let run = queue_build(app, fx, revision).await;
    let lease = lease(app, fx).await;
    assert_eq!(lease["buildRunId"], json!(run.to_string()));
    let token = lease["leaseToken"].as_str().unwrap().to_owned();

    let built = Built::new(version, "succeeded").passing(&lease);
    built.upload(app, fx, run, &token).await;
    let descriptor = built.descriptor(fx, version, run, &source, contract);
    let artifact = digest(&canonical(&descriptor));
    complete(
        app,
        fx,
        run,
        json!({ "leaseToken": token, "outcome": "succeeded", "descriptor": descriptor, "report": built.report_ref() }),
    )
    .await
    .assert_no_content();

    (run, artifact)
}

pub async fn approve(app: &Application, fx: &Fixture, run: Uuid, artifact: &str) -> Value {
    let response = app
        .post(format!("/api/v1/builds/{run}/approve"))
        .token(&fx.publisher_token)
        .json(json!({ "artifactDigest": artifact }))
        .await;
    response.assert_ok();
    let envelope = response.json();
    let verified = verify_artifact(&envelope);
    assert_eq!(verified.object_digest.as_str(), artifact);
    envelope
}

pub async fn install(app: &Application, fx: &Fixture, tenant: &str, artifact: &str) -> TestResponse {
    app.put(fx.installation_url(tenant, ""))
        .token(&fx.publisher_token)
        .json(json!({ "artifactDigest": artifact, "grants": ["jobs.read"], "collections": ["inspections"] }))
        .await
}

/// Contract active, one approved artifact; returns `(contract digest, run, artifact digest)`.
pub async fn approved_artifact(app: &Application, fx: &Fixture, version: &str) -> (String, Uuid, String) {
    let contract = activate_contract(app, fx).await;
    let (run, artifact) = build_artifact(app, fx, &contract, version).await;
    approve(app, fx, run, &artifact).await;
    (contract, run, artifact)
}

/// The app's clock (tests travel in time) in Unix seconds, for verifying envelopes.
pub fn now() -> i64 {
    laravel::now().timestamp().as_second()
}

/// Verifies an artifact envelope the API returned against the test trust root.
pub fn verify_artifact(envelope: &Value) -> Verified<ArtifactDescriptor> {
    let bytes = serde_json::to_vec(envelope).unwrap();
    verify_envelope::<ArtifactDescriptor>(&bytes, &app::testing::trust_root(), now())
        .unwrap_or_else(|error| panic!("the artifact envelope does not verify: {error}"))
}

/// Verifies a `snapshots/latest` body exactly as a runtime would.
pub fn verify_sync(body: &[u8]) -> (Verified<InstallationSnapshot>, Verified<InstallationIndex>) {
    verify_sync_response(body, &app::testing::trust_root(), now())
        .unwrap_or_else(|error| panic!("the sync response does not verify: {error}"))
}

/// Verifies the stored snapshot and index envelopes of every published generation, and that
/// each index is the protocol's index of its snapshot.
pub async fn verify_all_generations() -> usize {
    let generations = DeploymentSnapshot::query()
        .order_by(DeploymentSnapshot::generation.asc())
        .get()
        .await
        .unwrap();
    let trust = app::testing::trust_root();
    for generation in &generations {
        let snapshot = blobs::get(&generation.snapshot_envelope_digest).await.unwrap();
        let index = blobs::get(&generation.index_envelope_digest).await.unwrap();
        let snapshot = verify_envelope::<InstallationSnapshot>(&snapshot, &trust, now())
            .unwrap_or_else(|error| panic!("generation {}: {error}", generation.generation));
        let index = verify_envelope::<InstallationIndex>(&index, &trust, now())
            .unwrap_or_else(|error| panic!("generation {} index: {error}", generation.generation));
        assert_eq!(snapshot.object_digest.as_str(), generation.snapshot_digest);
        assert_eq!(index.payload.snapshot, generation.snapshot_digest);
        assert_eq!(
            snapshot.payload.generation,
            u64::try_from(generation.generation).unwrap()
        );
        let stored: InstallationSnapshot = eachform_protocol::decode(&canonical(&generation.payload)).unwrap();
        assert_eq!(stored, snapshot.payload);
    }
    generations.len()
}
