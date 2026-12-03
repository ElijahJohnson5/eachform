//! Phase 0 smoke tests: Laravel's `s3` disk against the local S3-compatible store (SeaweedFS).
//! `mise run management:test` points the AWS_* variables at the compose object store.

use laravel::storage::{self, NotFound};
use laravel::str;
use laravel::testing::prelude::*;

#[laravel::test]
async fn artifacts_round_trip_through_the_s3_disk(_app: Application) -> laravel::Result<()> {
    let disk = storage::disk("s3")?;
    let key = format!("phase0-smoke/{}.wasm", str::uuid());
    let bytes: Vec<u8> = (0..=255).cycle().take(64 * 1024).collect();

    disk.put(&key, bytes.clone()).await?;

    assert!(disk.exists(&key).await?);
    assert_eq!(disk.get(&key).await?, bytes);

    disk.delete(&key).await?;

    assert!(disk.missing(&key).await?);

    Ok(())
}

#[laravel::test]
async fn reading_a_missing_artifact_is_not_found(_app: Application) -> laravel::Result<()> {
    let disk = storage::disk("s3")?;
    let key = format!("phase0-smoke/{}.wasm", str::uuid());

    let error = disk
        .get(&key)
        .await
        .err()
        .ok_or_else(|| laravel::Error::msg("missing key was read"))?;
    assert!(error.is::<NotFound>(), "expected storage::NotFound, got: {error}");

    Ok(())
}
