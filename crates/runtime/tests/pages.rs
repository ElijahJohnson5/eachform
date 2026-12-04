//! Pages and navigation (M2 slice 3, ADR-0015): page bundles load with the slot panel checks
//! plus the page rules (no buttons, unique slugs per tenant and surface);
//! `resolve-navigation` lists only pages that would be served; `resolve-page` serves a page by
//! slug with the same withholding as a slot panel, and answers an unknown slug, another tenant
//! and a withheld page identically.
#![allow(
    clippy::expect_used,
    clippy::panic,
    clippy::unwrap_used,
    reason = "integration tests; clippy.toml's allow-*-in-tests only covers #[test] fns"
)]

mod support;

use std::sync::OnceLock;

use eachform_runtime::installations::Installations;
use eachform_runtime::sandbox::SandboxEngine;
use serde_json::{Value, json};
use support::{Fixture, Server, navigation_request, page_request};

fn engine() -> &'static SandboxEngine {
    static ENGINE: OnceLock<SandboxEngine> = OnceLock::new();
    ENGINE.get_or_init(|| SandboxEngine::new(support::engine_config()).expect("engine"))
}

const MANIFEST: &str = "features/installation-compliance/manifest.json";
const OPEN_JOBS: &str = "features/installation-compliance/pages/open-jobs.json";
const NAVIGATE: &str = "/v1/resolve-navigation";
const PAGE: &str = "/v1/resolve-page";

/// The `open-jobs` page tree: a list over `jobs.list` with a literal input.
fn open_jobs_tree() -> Value {
    json!({
        "protocol": 1,
        "data": { "view": { "resource": "jobs.list", "input": { "status": "scheduled" } } },
        "root": {
            "type": "list",
            "items": { "bind": "data.view.items" },
            "item": {
                "type": "keyValue",
                "items": [{ "label": "Job", "value": { "bind": "item.title" } }]
            }
        }
    })
}

/// The `job-summary` page tree: `jobs.get` with the route context's `jobId`.
fn job_summary_tree() -> Value {
    json!({
        "protocol": 1,
        "data": { "view": { "resource": "jobs.get", "input": { "jobId": { "bind": "slot.jobId" } } } },
        "root": {
            "type": "keyValue",
            "items": [{ "label": "Status", "value": { "bind": "data.view.status" } }]
        }
    })
}

/// The test installation plus the `custom.page` surface (`jobs.read`, optional `jobId` context),
/// a `jobs.list` resource and two pages of the installation-compliance feature: `open-jobs`
/// (navigation entry, `jobs.list`) and `job-summary` (no entry, `jobs.get` by route context).
/// Tenant A is granted `jobs.read`; tenant C nothing; tenant B has no installation.
fn pages_fixture() -> Fixture {
    let fixture = Fixture::new();
    fixture.edit_json("contract.json", |contract| {
        contract["schemas"]["PageContext"] = json!({
            "type": "object",
            "additionalProperties": false,
            "properties": { "jobId": { "type": "string", "minLength": 1, "maxLength": 128 } }
        });
        contract["schemas"]["JobListInput"] = json!({
            "type": "object",
            "additionalProperties": false,
            "properties": { "status": { "enum": ["scheduled", "completed"] } }
        });
        contract["schemas"]["JobList"] = json!({
            "type": "object",
            "required": ["items"],
            "properties": { "items": { "type": "array", "items": { "type": "object" } } }
        });
        contract["resources"]["jobs.list"] = json!({
            "version": "1.0.0",
            "description": "Jobs the signed-in user can see.",
            "input": "JobListInput",
            "output": "JobList",
            "permissions": ["jobs.read"]
        });
        contract["pageSurfaces"] = json!({
            "custom.page": {
                "version": "1.0.0",
                "description": "A feature page under /custom/<slug>.",
                "context": "PageContext",
                "permissions": ["jobs.read"]
            }
        });
    });
    fixture.write_json(OPEN_JOBS, &open_jobs_tree());
    fixture.write_json(
        "features/installation-compliance/pages/job-summary.json",
        &job_summary_tree(),
    );
    fixture.edit_json(MANIFEST, |manifest| {
        manifest["requires"]["resources"]["jobs.list"] = json!("^1.0.0");
        manifest["requires"]["pageSurfaces"] = json!({ "custom.page": "^1.0.0" });
        manifest["pages"] = json!({
            "open-jobs": {
                "surface": "custom.page",
                "slug": "open-jobs",
                "title": "Open jobs",
                "navigation": { "label": "Open jobs", "order": 10 },
                "audience": { "roles": ["supervisor", "admin"] },
                "ui": { "path": "pages/open-jobs.json", "digest": "" }
            },
            "job-summary": {
                "surface": "custom.page",
                "slug": "job-summary",
                "title": "Job summary",
                "ui": { "path": "pages/job-summary.json", "digest": "" }
            }
        });
    });
    fixture.refresh_digests();
    fixture
}

fn load(fixture: &Fixture) -> Result<Installations, String> {
    Installations::load(&fixture.config_path(), engine()).map_err(|e| e.to_string())
}

#[test]
fn page_bundles_load() {
    let fixture = pages_fixture();
    let installations = load(&fixture).unwrap();
    let install = &installations.installations("tenant-a")[0];
    let pages: Vec<&str> = install
        .pages_on("custom.page")
        .map(|(id, _, _)| id)
        .collect();
    assert_eq!(pages, ["job-summary", "open-jobs"]);
    assert_eq!(install.pages_on("other.page").count(), 0);
    // The slot panel and the guard still load next to the pages.
    assert!(install.panel("job.details.sidebar").is_some());
    assert!(installations.page_surface("custom.page").is_some());
}

#[test]
fn inconsistent_page_bundles_are_refused() {
    type Edit = Box<dyn Fn(&Fixture)>;
    let cases: Vec<(&str, Edit, &str)> = vec![
        (
            "a page tree with a button",
            Box::new(|f: &Fixture| {
                f.write_json(
                    OPEN_JOBS,
                    &json!({
                        "protocol": 1,
                        "data": {},
                        "root": { "type": "button", "id": "go", "label": "Go", "action": "jobs.get", "input": {} }
                    }),
                );
                f.refresh_digests();
            }),
            "page `open-jobs`: button `go`: a page tree cannot have buttons",
        ),
        (
            "a page tree reading a resource it does not require",
            Box::new(|f: &Fixture| {
                f.edit_json(MANIFEST, |m| {
                    m["requires"]["resources"]
                        .as_object_mut()
                        .unwrap()
                        .remove("jobs.list");
                });
                f.refresh_digests();
            }),
            "page `open-jobs`: data `view` uses resource `jobs.list`, which is not in requires.resources",
        ),
        (
            "a page surface the contract does not declare",
            Box::new(|f: &Fixture| {
                f.edit_json("contract.json", |c| {
                    c.as_object_mut().unwrap().remove("pageSurfaces");
                });
            }),
            "requires.pageSurfaces.custom.page: not in the contract",
        ),
        (
            "a page surface range the contract does not admit",
            Box::new(|f: &Fixture| {
                f.edit_json(MANIFEST, |m| {
                    m["requires"]["pageSurfaces"]["custom.page"] = json!("^2.0.0");
                });
                f.refresh_digests();
            }),
            "requires.pageSurfaces.custom.page: range `^2.0.0` does not admit the contract's 1.0.0",
        ),
        (
            "a page file that does not match its digest",
            Box::new(|f: &Fixture| {
                f.edit_json(OPEN_JOBS, |t| {
                    t["root"]["item"]["items"][0]["label"] = json!("Task")
                });
            }),
            "page `open-jobs`: `pages/open-jobs.json` does not match its manifest digest",
        ),
        (
            "two features with one slug for one tenant",
            Box::new(|f: &Fixture| {
                add_second_feature(f, "open-jobs");
            }),
            "page slug `open-jobs` on `custom.page` is used by both `installation-compliance` and `second-feature`",
        ),
    ];
    for (name, edit, expected) in cases {
        let fixture = pages_fixture();
        edit(&fixture);
        let error = load(&fixture).expect_err(name);
        assert!(error.contains(expected), "{name}: {error}");
    }
}

/// Installs a guard-less copy of the feature as `second-feature` for tenant A, with one page
/// using `slug`.
fn add_second_feature(fixture: &Fixture, slug: &str) {
    let tree = serde_json::to_vec_pretty(&open_jobs_tree()).unwrap();
    fixture.write("features/second/pages/list.json", &tree);
    let digest = eachform_protocol::digest_bytes(&tree).as_str().to_owned();
    fixture.write_json(
        "features/second/manifest.json",
        &json!({
            "protocol": 1,
            "id": "second-feature",
            "version": "1.0.0",
            "description": "Second page feature.",
            "requires": {
                "slots": {}, "resources": { "jobs.list": "^1.0.0" }, "actions": {}, "hooks": {},
                "components": {}, "pageSurfaces": { "custom.page": "^1.0.0" }
            },
            "permissions": ["jobs.read"],
            "ui": {},
            "logic": {},
            "pages": {
                "list": {
                    "surface": "custom.page", "slug": slug, "title": "List",
                    "navigation": { "label": "Second", "order": 5 },
                    "ui": { "path": "pages/list.json", "digest": digest }
                }
            }
        }),
    );
    fixture.edit_json("eachform.local.json", |config| {
        config["features"]["second-feature"] = json!({ "bundle": "features/second" });
        config["installations"].as_array_mut().unwrap().push(
            json!({ "tenantId": "tenant-a", "feature": "second-feature", "grants": ["jobs.read"] }),
        );
    });
}

#[tokio::test]
async fn navigation_lists_only_pages_that_would_be_served() {
    let fixture = pages_fixture();
    add_second_feature(&fixture, "second-list");
    let server = Server::start(fixture).await;

    let entries = server
        .post_ok(NAVIGATE, &navigation_request("tenant-a"))
        .await;
    // Ordered by `order`, then feature and page; `job-summary` has no entry.
    assert_eq!(
        entries["entries"],
        json!([
            {
                "feature": "second-feature", "page": "list", "slug": "second-list", "title": "List",
                "navigation": { "label": "Second", "order": 5 }
            },
            {
                "feature": "installation-compliance", "page": "open-jobs", "slug": "open-jobs",
                "title": "Open jobs", "navigation": { "label": "Open jobs", "order": 10 },
                "audience": { "roles": ["supervisor", "admin"] }
            }
        ])
    );
    // Not granted the surface's permission, or not installed: nothing.
    for tenant in ["tenant-c", "tenant-b"] {
        let entries = server.post_ok(NAVIGATE, &navigation_request(tenant)).await;
        assert_eq!(entries["entries"], json!([]), "{tenant}");
    }
    server.stop().await;
}

#[tokio::test]
async fn pages_resolve_by_slug_with_slot_withholding() {
    let server = Server::start(pages_fixture()).await;

    let page = server
        .post_ok(PAGE, &page_request("tenant-a", "open-jobs", &json!({})))
        .await;
    assert_eq!(page["page"]["title"], "Open jobs");
    assert_eq!(page["page"]["panel"]["panelId"], "open-jobs");
    assert_eq!(page["page"]["panel"]["feature"], "installation-compliance");
    assert_eq!(
        page["page"]["panel"]["data"],
        json!({ "view": { "resource": "jobs.list", "input": { "status": "scheduled" } } })
    );

    // The route context binds through `slot.*`, exactly like a slot context.
    let page = server
        .post_ok(
            PAGE,
            &page_request("tenant-a", "job-summary", &json!({ "jobId": "job_1" })),
        )
        .await;
    assert_eq!(
        page["page"]["panel"]["data"]["view"]["input"],
        json!({ "jobId": "job_1" })
    );

    // Uniform not-found: an unknown slug, a tenant without the grant, a tenant without the
    // installation and a page whose resource input does not validate (no jobId) all answer with
    // the same document.
    let not_found = json!({ "generation": support::GENERATION, "traceId": support::TRACE_ID });
    for (tenant, slug, context) in [
        ("tenant-a", "no-such-page", json!({})),
        ("tenant-c", "open-jobs", json!({})),
        ("tenant-b", "open-jobs", json!({})),
        ("tenant-a", "job-summary", json!({})),
    ] {
        let page = server
            .post_ok(PAGE, &page_request(tenant, slug, &context))
            .await;
        assert_eq!(page, not_found, "{tenant} {slug}");
    }
    server.stop().await;
}

#[tokio::test]
async fn malformed_page_requests_are_rejected() {
    let server = Server::start(pages_fixture()).await;
    let cases = [
        (
            page_request("tenant-a", "open-jobs", &json!({ "jobId": 5 })),
            "invalid_page_context",
        ),
        (
            page_request("tenant-a", "open-jobs", &json!({ "other": "x" })),
            "invalid_page_context",
        ),
        (
            page_request("tenant-a", "../open-jobs", &json!({})),
            "invalid_page_request",
        ),
        (
            {
                let mut request: Value =
                    serde_json::from_slice(&page_request("tenant-a", "open-jobs", &json!({})))
                        .unwrap();
                request["surface"] = json!("other.page");
                serde_json::to_vec(&request).unwrap()
            },
            "unknown_page_surface",
        ),
        (
            {
                let mut request: Value =
                    serde_json::from_slice(&page_request("tenant-a", "open-jobs", &json!({})))
                        .unwrap();
                request["surfaceVersion"] = json!("1.1.0");
                serde_json::to_vec(&request).unwrap()
            },
            "page_surface_version_mismatch",
        ),
    ];
    for (body, code) in cases {
        let reply = server.post(PAGE, &body).await;
        assert_eq!(reply.status, 400, "{code}: {}", reply.text());
        assert_eq!(reply.json()["error"], code);
    }
    let mut request: Value = serde_json::from_slice(&navigation_request("tenant-a")).unwrap();
    request["context"]["appId"] = json!("app_other");
    let reply = server
        .post(NAVIGATE, &serde_json::to_vec(&request).unwrap())
        .await;
    assert_eq!(reply.status, 400);
    assert_eq!(reply.json()["error"], "context_mismatch");
    server.stop().await;
}

#[tokio::test]
async fn the_kill_switch_hides_pages() {
    let server = Server::start(pages_fixture()).await;
    let policy = server.fixture.root().join("eachform.policy.json");
    std::fs::write(
        &policy,
        serde_json::to_vec(&json!({
            "protocol": 1,
            "disable": [{
                "feature": "installation-compliance",
                "reason": "Rollout halted",
                "overrideRequired": true
            }]
        }))
        .unwrap(),
    )
    .unwrap();
    server.runtime.set_kill_switch_file(&policy);
    let entries = server
        .post_ok(NAVIGATE, &navigation_request("tenant-a"))
        .await;
    assert_eq!(entries["entries"], json!([]));
    let page = server
        .post_ok(PAGE, &page_request("tenant-a", "open-jobs", &json!({})))
        .await;
    assert!(page.get("page").is_none(), "{page}");
    server.stop().await;
}
