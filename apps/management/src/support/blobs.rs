//! Content-addressed blob store on the configured disk (S3 / SeaweedFS locally).
//!
//! Every object lives at `blobs/sha256/<hex>` and is only ever written under the digest of its
//! own bytes, so a write can never replace content and a read is re-verified before use. A write
//! of verified bytes also repairs a stored object that no longer hashes to its name.

use laravel::db;
use laravel::storage::{self, NotFound};

use crate::config::registry::Registry;
use crate::support::digest;
use crate::support::errors::RegistryError;

/// Largest single blob (an artifact file, a report, an envelope): the protocol's
/// `MAX_BLOB_BYTES` (32 MiB), which is also the runtime's module cap and the schemas' size
/// maximum. The build worker caps each output file at the same size, and a build's total uploads
/// ([`crate::actions::build_worker::MAX_BYTES_PER_BUILD`]) at twice it. A compiled guard is
/// ~2.5 MiB today.
pub const MAX_BLOB_BYTES: usize = adaptive_protocol::MAX_BLOB_BYTES as usize;

pub fn key(digest: &str) -> laravel::Result<String> {
    digest::require_digest(digest)?;
    Ok(format!(
        "blobs/sha256/{}",
        digest.trim_start_matches(adaptive_protocol::DIGEST_PREFIX)
    ))
}

/// Stores `bytes` under their own digest and records the blob; returns the digest.
pub async fn put(bytes: &[u8]) -> laravel::Result<String> {
    let digest = digest::of_bytes(bytes);
    put_verified(&digest, bytes).await?;
    Ok(digest)
}

/// Stores `bytes`, refusing them unless they hash to `expected`.
pub async fn put_expected(expected: &str, bytes: &[u8]) -> laravel::Result<()> {
    digest::require_digest(expected)?;
    if digest::of_bytes(bytes) != expected {
        return Err(RegistryError::invalid("The bytes do not match the digest."));
    }
    put_verified(expected, bytes).await
}

/// Reads a blob and checks it still hashes to its name.
pub async fn get(digest: &str) -> laravel::Result<Vec<u8>> {
    let key = key(digest)?;
    let bytes = match disk()?.get_with_limit(&key, MAX_BLOB_BYTES as u64).await {
        Err(error) if error.is::<NotFound>() => return Err(RegistryError::not_found()),
        result => result?.to_vec(),
    };
    if digest::of_bytes(&bytes) != digest {
        return Err(laravel::Error::msg(format!("blob {digest} is corrupt")));
    }
    Ok(bytes)
}

/// Reads a blob holding a JSON document.
pub async fn get_json(digest: &str) -> laravel::Result<serde_json::Value> {
    let bytes = get(digest).await?;
    adaptive_protocol::parse_strict(&bytes).map_err(|error| laravel::Error::msg(format!("blob {digest}: {error}")))
}

async fn put_verified(digest: &str, bytes: &[u8]) -> laravel::Result<()> {
    if bytes.len() > MAX_BLOB_BYTES {
        return Err(RegistryError::TooLarge(format!("Blobs are limited to {MAX_BLOB_BYTES} bytes.")).into());
    }

    let key = key(digest)?;
    let disk = disk()?;
    if !disk.missing(&key).await? {
        // A stored object that fails verification (corrupt, truncated, unreadable) is replaced
        // by these bytes, which hash to its name; reads would otherwise fail for ever.
        let intact = disk
            .get_with_limit(&key, MAX_BLOB_BYTES as u64)
            .await
            .is_ok_and(|stored| digest::of_bytes(&stored) == digest);
        if !intact {
            tracing::warn!(%digest, "repairing a stored blob that failed verification");
            disk.put(&key, bytes.to_vec()).await?;
        }
    } else {
        disk.put(&key, bytes.to_vec()).await?;
    }

    let size = i64::try_from(bytes.len())?;
    let now = laravel::now().timestamp();
    db::query!(
        "INSERT INTO blobs (digest, size, created_at, updated_at) VALUES ({digest}, {size}, {now}, {now})
         ON CONFLICT (digest) DO NOTHING"
    )
    .insert()
    .await?;

    Ok(())
}

fn disk() -> laravel::Result<storage::Disk> {
    storage::disk(&laravel::config().section::<Registry>().blob_disk)
}
