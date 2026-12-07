//! A guard inside the host's own database transaction (what the Console does): the SDK takes
//! no lock and touches no database to evaluate, so `assert_allowed` runs between the
//! transaction's statements, and a runtime that never answers costs the hook's deadline (real
//! time here, the system clock), then blocks; it never hangs the transaction or errors.

use std::time::{Duration, Instant};

use eachform_server::{Actor, GuardCall, RuntimeConfig, TrustedContext};
use serde_json::json;

use crate::registrations::{builder_for, registrations};
use crate::scripted_runtime;
use crate::store;

const KEY_ID: &str = "conformance-1";
const SECRET: &str = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";

fn secret_bytes() -> Vec<u8> {
    (0..SECRET.len())
        .step_by(2)
        .filter_map(|i| u8::from_str_radix(&SECRET[i..i + 2], 16).ok())
        .collect()
}

fn input() -> serde_json::Value {
    json!({
        "job": { "id": "job_1", "kind": "commercial", "valueCents": 500, "status": "in_progress" },
        "evidence": { "verifiedPhotoRefs": [], "checklistComplete": true, "supervisorApproval": null }
    })
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn guards_run_inside_a_host_transaction() {
    let pool = match store::connect().await {
        Ok(pool) => pool,
        Err(why) => {
            println!("skipped: guards inside a transaction: {why}");
            return;
        }
    };
    let answers = vec![
        json!({ "json": { "outcome": "allowed", "reasons": [], "generation": 7, "traceId": "<traceId>" } }),
        json!({ "behavior": "never" }),
    ];
    let runtime = scripted_runtime::start(KEY_ID, secret_bytes(), answers).await;
    let server = builder_for(&registrations("fieldservice"))
        .runtime(RuntimeConfig::new(runtime.url.clone(), KEY_ID, SECRET))
        .build()
        .unwrap_or_else(|error| panic!("build: {error}"));
    let context = TrustedContext::new(
        "tenant-a",
        Actor::new("user_1", vec!["technician".to_owned()]),
    );

    let mut transaction = pool.begin().await.unwrap_or_else(|e| panic!("begin: {e}"));
    sqlx::query("CREATE TEMPORARY TABLE guarded (id int) ON COMMIT DROP")
        .execute(&mut *transaction)
        .await
        .unwrap_or_else(|e| panic!("create: {e}"));
    // Allowed: the write goes ahead in the same transaction.
    server
        .assert_allowed(
            "job.beforeComplete",
            &input(),
            &context,
            GuardCall::default(),
        )
        .await
        .unwrap_or_else(|blocked| panic!("blocked: {blocked:?}"));
    sqlx::query("INSERT INTO guarded VALUES (1)")
        .execute(&mut *transaction)
        .await
        .unwrap_or_else(|e| panic!("insert: {e}"));
    // A runtime that never answers: the hook's deadline (at most 100 ms), then blocked.
    let started = Instant::now();
    let blocked = server
        .assert_allowed(
            "job.beforeComplete",
            &input(),
            &context,
            GuardCall::default(),
        )
        .await;
    let waited = started.elapsed();
    assert!(blocked.is_err(), "a guard without an answer must block");
    assert!(
        waited < Duration::from_secs(2),
        "the deadline was not enforced: {waited:?}"
    );
    // The transaction is still usable after both, and the host decides what to commit.
    transaction
        .rollback()
        .await
        .unwrap_or_else(|e| panic!("rollback: {e}"));
    runtime.close();
    pool.close().await;
}
