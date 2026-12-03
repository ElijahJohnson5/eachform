//! The content-addressed blob store against the local S3 (SeaweedFS), not a fake.

use app::models::Blob;
use app::support::blobs::{self, MAX_BLOB_BYTES};
use laravel::storage;
use laravel::testing::prelude::*;

#[laravel::test]
async fn blobs_are_stored_under_their_own_digest(_app: Application) -> laravel::Result<()> {
    let bytes = format!("blob {}", laravel::str::uuid()).into_bytes();
    let digest = blobs::put(&bytes).await?;

    assert_eq!(digest, adaptive_protocol::digest_bytes(&bytes).as_str());
    assert_eq!(blobs::key(&digest)?, format!("blobs/sha256/{}", &digest[7..]));
    assert!(storage::disk("s3")?.exists(&blobs::key(&digest)?).await?);
    assert_eq!(blobs::get(&digest).await?, bytes);
    assert_eq!(
        Blob::find(digest.clone()).await?.or_abort(500)?.size,
        i64::try_from(bytes.len())?
    );

    assert_eq!(blobs::put(&bytes).await?, digest, "storing twice is a no-op");

    Ok(())
}

#[laravel::test]
async fn mismatched_or_oversized_blobs_are_refused(_app: Application) -> laravel::Result<()> {
    let expected = adaptive_protocol::digest_bytes(b"expected").as_str().to_owned();

    let mismatch = blobs::put_expected(&expected, b"tampered").await.err().or_abort(500)?;
    assert_eq!(mismatch.status(), StatusCode::UNPROCESSABLE_ENTITY);
    let invalid = blobs::put_expected("sha256:ABC", b"expected")
        .await
        .err()
        .or_abort(500)?;
    assert_eq!(invalid.status(), StatusCode::UNPROCESSABLE_ENTITY);

    let oversized = blobs::put(&vec![0_u8; MAX_BLOB_BYTES + 1]).await.err().or_abort(500)?;
    assert_eq!(oversized.status(), StatusCode::PAYLOAD_TOO_LARGE);

    let missing = blobs::get(&adaptive_protocol::digest_bytes(laravel::str::uuid().as_bytes()).to_string())
        .await
        .err()
        .or_abort(500)?;
    assert_eq!(missing.status(), StatusCode::NOT_FOUND);

    Ok(())
}

#[laravel::test]
async fn a_tampered_object_is_not_served(_app: Application) -> laravel::Result<()> {
    let bytes = format!("original {}", laravel::str::uuid()).into_bytes();
    let digest = blobs::put(&bytes).await?;
    storage::disk("s3")?
        .put(&blobs::key(&digest)?, b"replaced behind our back".to_vec())
        .await?;

    let error = blobs::get(&digest).await.err().or_abort(500)?;
    assert_eq!(error.status(), StatusCode::INTERNAL_SERVER_ERROR);

    Ok(())
}
