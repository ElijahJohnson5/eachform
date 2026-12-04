//! Record pages in managed mode (M3 slice 1, ADR-0017): a signed snapshot grants record
//! operations per installation and collection (`collectionOperations`), and the managed runtime
//! enforces them exactly as local mode does (ADR-0016): a page that uses an operation the
//! snapshot does not grant is withheld with the uniform not-found. A snapshot without the member
//! (every snapshot signed before it existed) grants no operations.
#![allow(
    clippy::expect_used,
    clippy::panic,
    clippy::unwrap_used,
    reason = "integration tests; clippy.toml's allow-*-in-tests only covers #[test] fns"
)]

mod managed_support;
mod support;

use std::collections::BTreeMap;

use eachform_protocol::utc::now_unix_seconds;
use eachform_protocol::{InstallationSnapshot, RecordOperation};
use eachform_runtime::clock::ManualClock;
use eachform_runtime::managed::SyncOutcome;
use managed_support::{
    APP, ControlPlane, ENV_NAME, Install, Keys, Managed, SnapshotSpec, artifact_from, config,
    contract_bytes,
};
use serde_json::{Value, json};
use support::{BUNDLE, Fixture, TRACE_ID};

const PAGE: &str = "/v1/resolve-page";

/// The `items` collection (job-anchored access class) and its two pages, `items` (list and
/// create) and `item-edit` (read and update), added to the fixture feature.
fn items_fixture() -> Fixture {
    let fixture = Fixture::new();
    fixture.edit_json("contract.json", |contract| {
        contract["schemas"]["PageContext"] = json!({
            "type": "object",
            "additionalProperties": false,
            "properties": {
                "jobId": { "type": "string", "minLength": 1, "maxLength": 128 },
                "recordId": { "type": "string", "minLength": 1, "maxLength": 64 }
            }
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
    fixture.write_json(
        &format!("{BUNDLE}/storage.json"),
        &json!({
            "protocol": 1,
            "collections": {
                "items": {
                    "version": 1,
                    "record": {
                        "type": "object",
                        "additionalProperties": false,
                        "required": ["name", "jobId"],
                        "properties": {
                            "name": { "type": "string", "maxLength": 200 },
                            "jobId": { "type": "string", "maxLength": 128 }
                        }
                    },
                    "indexes": ["jobId"],
                    "maxRecordBytes": 8192,
                    "maxRecordsPerTenant": 1000,
                    "access": { "class": "job-anchored", "anchor": "jobId" }
                }
            }
        }),
    );
    fixture.write_json(
        &format!("{BUNDLE}/pages/items.json"),
        &json!({
            "protocol": 1,
            "data": {
                "list": { "query": { "collection": "items", "where": { "jobId": { "bind": "slot.jobId" } } } }
            },
            "root": {
                "type": "stack",
                "children": [
                    {
                        "type": "list",
                        "items": { "bind": "data.list.items" },
                        "item": {
                            "type": "link",
                            "label": "Edit",
                            "page": "item-edit",
                            "context": { "recordId": { "bind": "item.id" } }
                        }
                    },
                    {
                        "type": "form",
                        "id": "add",
                        "submit": {
                            "createRecord": { "collection": "items", "set": { "jobId": { "bind": "slot.jobId" } } }
                        },
                        "children": [{ "type": "input", "inputType": "text", "name": "name", "label": "Name", "maxLength": 200 }]
                    }
                ]
            }
        }),
    );
    fixture.write_json(
        &format!("{BUNDLE}/pages/item-edit.json"),
        &json!({
            "protocol": 1,
            "data": { "item": { "record": { "collection": "items", "id": { "bind": "slot.recordId" } } } },
            "root": {
                "type": "form",
                "id": "edit",
                "submit": { "saveRecord": { "collection": "items", "id": { "bind": "slot.recordId" } } },
                "children": [{ "type": "input", "inputType": "text", "name": "name", "label": "Name", "maxLength": 200 }]
            }
        }),
    );
    fixture.edit_json(&format!("{BUNDLE}/manifest.json"), |manifest| {
        manifest["requires"]["pageSurfaces"] = json!({ "custom.page": "^1.0.0" });
        manifest["storage"] = json!({ "path": "storage.json", "digest": "" });
        manifest["pages"] = json!({
            "items": {
                "surface": "custom.page",
                "slug": "items",
                "title": "Items",
                "ui": { "path": "pages/items.json", "digest": "" }
            },
            "item-edit": {
                "surface": "custom.page",
                "slug": "item-edit",
                "title": "Edit item",
                "ui": { "path": "pages/item-edit.json", "digest": "" }
            }
        });
    });
    fixture.refresh_digests();
    fixture
}

/// A page request for the managed app.
fn page_request(tenant: &str, slug: &str, page_context: &Value) -> Vec<u8> {
    serde_json::to_vec(&json!({
        "protocol": 1,
        "surface": "custom.page",
        "surfaceVersion": "1.0.0",
        "slug": slug,
        "context": {
            "appId": APP,
            "environment": ENV_NAME,
            "tenantId": tenant,
            "actor": { "id": "user_123", "roles": ["supervisor"] },
            "traceId": TRACE_ID
        },
        "pageContext": page_context
    }))
    .unwrap()
}

/// Whether `tenant` is served `slug` (a page resolution) rather than the uniform not-found.
async fn served(runtime: &Managed, tenant: &str, slug: &str, context: &Value) -> bool {
    let reply = runtime
        .signed("POST", PAGE, &page_request(tenant, slug, context))
        .await;
    assert_eq!(reply.status, 200, "{}", reply.text());
    let body: Value = reply.json();
    if body.get("page").is_some() {
        return true;
    }
    assert_eq!(
        body,
        json!({ "generation": body["generation"], "traceId": TRACE_ID }),
        "{tenant} {slug}: not the uniform not-found"
    );
    false
}

const LIST: (&str, &str) = ("items", r#"{"jobId":"job_1"}"#);
const EDIT: (&str, &str) = ("item-edit", r#"{"recordId":"rec_1"}"#);

async fn serves(runtime: &Managed, tenant: &str, (slug, context): (&str, &str)) -> bool {
    served(
        runtime,
        tenant,
        slug,
        &serde_json::from_str(context).unwrap(),
    )
    .await
}

fn operations(granted: &[(&str, &[RecordOperation])]) -> BTreeMap<String, Vec<RecordOperation>> {
    granted
        .iter()
        .map(|(collection, ops)| ((*collection).to_owned(), ops.to_vec()))
        .collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn snapshot_operation_grants_are_enforced_like_local_mode() {
    use RecordOperation::{Create, List, Read, Update};

    let keys = Keys::new();
    let fixture = items_fixture();
    let artifact = artifact_from(&fixture, "1.0.0");
    let contract = contract_bytes(&fixture);
    let plane = ControlPlane::start().await;
    plane.publish_contract(&contract);
    plane.publish_artifact(&keys, &artifact);
    let dir = tempfile::tempdir().unwrap();
    let now = now_unix_seconds();
    let runtime = Managed::start(
        config(&plane, &keys, dir.path(), &dir.path().join("cache")),
        ManualClock::new(now),
    )
    .await;

    // Tenants A, B and C all have the feature; what differs is what the snapshot grants.
    let spec = |generation| {
        SnapshotSpec::new(
            generation,
            now,
            &contract,
            ["tenant-a", "tenant-b", "tenant-c"]
                .into_iter()
                .map(|tenant| Install {
                    tenant,
                    artifact: &artifact,
                    grants: &["jobs.read"],
                })
                .collect(),
        )
    };
    let publish = |generation: u64, edit: &dyn Fn(&mut InstallationSnapshot)| {
        let spec = spec(generation);
        let mut snapshot = spec.payload();
        for installation in &mut snapshot.installations {
            installation.collections = vec!["items".to_owned()];
        }
        edit(&mut snapshot);
        plane.set_latest(spec.sign_snapshot(&snapshot, &keys));
        snapshot
    };

    // 1. A snapshot as signed before `collectionOperations` existed: the member is absent from
    // the signed bytes. The collection is granted, yet no page that uses it is served.
    let before = publish(1, &|_| {});
    let signed = serde_json::to_value(&before).unwrap();
    assert!(
        signed["installations"]
            .as_array()
            .unwrap()
            .iter()
            .all(|installation| installation.get("collectionOperations").is_none()),
        "{signed}"
    );
    assert_eq!(runtime.syncer.sync_once().await, SyncOutcome::Activated(1));
    for tenant in ["tenant-a", "tenant-b", "tenant-c"] {
        assert!(!serves(&runtime, tenant, LIST).await, "{tenant}");
        assert!(!serves(&runtime, tenant, EDIT).await, "{tenant}");
    }

    // 2. Every operation for A, read and list only for B (no create or update), create and
    // update only for C (no read or list), nothing for D (not installed).
    publish(2, &|snapshot| {
        let grants: [&[RecordOperation]; 3] = [
            &[Create, List, Read, Update],
            &[List, Read],
            &[Create, Update],
        ];
        for (installation, granted) in snapshot.installations.iter_mut().zip(grants) {
            installation.collection_operations = Some(operations(&[("items", granted)]));
        }
    });
    assert_eq!(runtime.syncer.sync_once().await, SyncOutcome::Activated(2));
    assert!(serves(&runtime, "tenant-a", LIST).await);
    assert!(serves(&runtime, "tenant-a", EDIT).await);
    // `items` lists and creates, `item-edit` reads and updates: each needs both of its pair.
    for tenant in ["tenant-b", "tenant-c", "tenant-d"] {
        assert!(!serves(&runtime, tenant, LIST).await, "{tenant}");
        assert!(!serves(&runtime, tenant, EDIT).await, "{tenant}");
    }

    // 3. Withdrawn: a new generation without the operations takes the pages away again.
    publish(3, &|snapshot| {
        snapshot.installations[0].collection_operations =
            Some(operations(&[("items", &[List, Read])]));
    });
    assert_eq!(runtime.syncer.sync_once().await, SyncOutcome::Activated(3));
    assert!(!serves(&runtime, "tenant-a", LIST).await);
    assert!(!serves(&runtime, "tenant-a", EDIT).await);

    runtime.stop().await;
}
