//! P3-X security review of Phase 3: runtime managed mode and the kill switch. See
//! `docs/phase3/security-review.md`.
//!
//! `#[ignore]`d tests assert the property the review expected and fail today; each names its
//! finding (`P3X-n`). Run them with
//! `cargo nextest run -p adaptive-runtime --test review_phase3 --run-ignored only`.
#![allow(
    clippy::expect_used,
    clippy::panic,
    clippy::unwrap_used,
    reason = "integration tests; clippy.toml's allow-*-in-tests only covers #[test] fns"
)]

mod managed_support;
mod support;

use adaptive_protocol::signature::SignedEnvelope;
use adaptive_protocol::{InstallationIndex, decode};
use adaptive_runtime::killswitch::KillSwitchFile;
use adaptive_runtime::managed::SyncOutcome;
use managed_support::{World, sync_response};
use serde_json::{Value, json};

/// P3X-4: the runtime activates a snapshot whose signed index does not describe it. The
/// snapshot installs a guarded feature for tenant A; the index (signed by a key certified for
/// `index`) claims tenant A has no guard. The runtime serves that index to the SDK, which treats
/// a missing tenant as a proof of absence during a runtime outage (ADR-0008) and lets tenant A's
/// guarded operation through. The runtime holds every manifest after the build and could derive
/// the index itself (`installation_index_for`) and compare.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "P3X-4: the runtime does not check the index's tenants and hooks against the snapshot"]
async fn an_index_that_omits_a_guarded_tenant_is_refused() {
    let world = World::new().await;
    let genuine: Value =
        serde_json::from_slice(&world.spec(1, &world.guarded).sign(&world.keys)).unwrap();
    let snapshot: SignedEnvelope = serde_json::from_value(genuine["snapshot"].clone()).unwrap();
    let index: SignedEnvelope = serde_json::from_value(genuine["index"].clone()).unwrap();
    let mut payload: InstallationIndex =
        decode(&serde_json::to_vec(&index.payload).unwrap()).unwrap();
    assert!(payload.has_guard("tenant-a", "job.beforeComplete"));
    payload.tenants.clear();
    let forged = world.keys.online.sign(&payload).unwrap();
    world.plane.set_latest(sync_response(&snapshot, &forged));

    let runtime = world.runtime().await;
    let outcome = runtime.syncer.sync_once().await;
    // Today: Activated(1), and `GET /v1/installation-index` serves an index in which tenant A
    // has no guard while its guard is installed and evaluated.
    let served = runtime.signed("GET", "/v1/installation-index", b"").await;
    let served_tenants = if served.status == 200 {
        served.json()["payload"]["tenants"].clone()
    } else {
        json!(null)
    };
    runtime.stop().await;
    assert!(
        matches!(outcome, SyncOutcome::Refused(_)),
        "an index that does not match the snapshot's installations was activated: {outcome:?}, \
         served tenants {served_tenants}"
    );
}

/// P3X-8: a policy edit that keeps the file's size and modification time is never
/// read. `KillSwitchFile::poll` treats (length, mtime) as "unchanged" without reading the bytes,
/// although it records their digest. Tools that preserve timestamps (`cp -p`, `rsync -t`,
/// `tar x`, `install -p`, config managers that set mtime) or a coarse-mtime file system make an
/// emergency deny that only changes a tenant or feature id silently not take effect.
#[test]
#[ignore = "P3X-8: a same-size edit with a preserved mtime is not detected"]
fn a_policy_edit_with_the_same_size_and_mtime_takes_effect() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("adaptive.policy.json");
    std::fs::write(
        &path,
        br#"{"protocol":1,"deny":[{"feature":"feature-a","tenant":"tenant-b"}]}"#,
    )
    .unwrap();
    let modified = std::fs::metadata(&path).unwrap().modified().unwrap();
    let mut file = KillSwitchFile::open(&path);
    let before = file.current().status().unwrap().digest.clone();

    // The operator retargets the deny to tenant A; the deploy tool keeps the timestamp.
    std::fs::write(
        &path,
        br#"{"protocol":1,"deny":[{"feature":"feature-a","tenant":"tenant-a"}]}"#,
    )
    .unwrap();
    std::fs::File::options()
        .write(true)
        .open(&path)
        .unwrap()
        .set_modified(modified)
        .unwrap();

    let changed = file.poll();
    let after = file.current().status().unwrap().digest.clone();
    assert!(
        changed && after != before,
        "the new policy is not in force (poll returned {changed}; digest still {after})"
    );
}
