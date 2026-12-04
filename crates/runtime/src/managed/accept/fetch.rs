//! Downloading what a candidate needs and the store lacks: artifact envelopes and file blobs,
//! each verified before it is stored.

use eachform_protocol::signature::TrustRoot;
use eachform_protocol::utc::UnixSeconds;
use eachform_protocol::{ArtifactDescriptor, Document, digest_bytes};
use hyper::body::Bytes;

use super::{
    Candidate, ENVELOPE_RENEW_SECONDS, MAX_BLOB_BYTES, Refusal, protocol_message,
    verify_artifact_until,
};
use crate::managed::client::Client;
use crate::managed::store::Store;

/// Downloads and verifies an artifact envelope: its bytes, descriptor and certificate end.
async fn fetch_artifact(
    client: &Client,
    digest: &str,
    app: &str,
    trust: &TrustRoot,
    now: UnixSeconds,
    generation: u64,
) -> Result<(Bytes, ArtifactDescriptor, UnixSeconds), Refusal> {
    let bytes = client
        .artifact(digest)
        .await
        .map_err(|error| Refusal::transport(&error, &format!("artifact {digest}"), generation))?
        .ok_or_else(|| {
            Refusal::new(
                "artifact_not_found",
                format!("the control plane has no artifact {digest}"),
                Some(generation),
            )
        })?;
    let (descriptor, ends) = verify_artifact_until(&bytes, digest, app, trust, now, generation)?;
    Ok((bytes, descriptor, ends))
}

/// Whether `bytes` are the blob `digest` of exactly `size` bytes.
pub(super) fn blob_matches(bytes: &[u8], digest: &str, size: u64) -> bool {
    bytes.len() as u64 == size && digest_bytes(bytes).as_str() == digest
}

/// Downloads what `candidate` needs and `store` lacks. See the module docs.
pub(crate) async fn fetch(
    client: &Client,
    store: &Store,
    candidate: &Candidate,
    trust: &TrustRoot,
    now: UnixSeconds,
) -> Result<(), Refusal> {
    let snapshot = &candidate.snapshot.payload;
    let generation = snapshot.generation;
    let storage = |error: String| Refusal::new("cache_failed", error, Some(generation));
    let contract_max = Document::ContractBundle.limits().max_bytes;
    fetch_blob(
        client,
        store,
        &snapshot.contract.digest,
        None,
        contract_max as u64,
        generation,
    )
    .await?;
    for digest in &snapshot.artifacts {
        let max = Document::SignedEnvelope.limits().max_bytes;
        // The newest envelope that verifies wins: a cached one that no longer verifies, or
        // whose certificate ends soon, is fetched again (the control plane re-signs installed
        // artifacts under each new certificate). A soon-ending one still serves when the
        // download fails or brings nothing newer.
        let held = store
            .artifact(digest, max)
            .ok()
            .flatten()
            .and_then(|bytes| {
                verify_artifact_until(&bytes, digest, &snapshot.app, trust, now, generation).ok()
            });
        let descriptor = match held {
            Some((descriptor, ends)) if ends - now > ENVELOPE_RENEW_SECONDS => descriptor,
            held => {
                let fetched =
                    fetch_artifact(client, digest, &snapshot.app, trust, now, generation).await;
                match (fetched, held) {
                    (Ok((bytes, descriptor, ends)), held)
                        if held.as_ref().is_none_or(|(_, held_ends)| ends > *held_ends) =>
                    {
                        store.put_artifact(digest, &bytes).map_err(storage)?;
                        descriptor
                    }
                    (_, Some((descriptor, ends))) => {
                        tracing::warn!(artifact = %digest, ends, "the cached artifact envelope's certificate ends soon and the control plane has no newer one");
                        descriptor
                    }
                    (Err(refusal), None) => return Err(refusal),
                    (Ok((_, descriptor, _)), None) => descriptor,
                }
            }
        };
        for (path, file) in &descriptor.files {
            fetch_blob(
                client,
                store,
                &file.digest,
                Some(file.size),
                MAX_BLOB_BYTES,
                generation,
            )
            .await
            .map_err(|mut refusal| {
                refusal.message = protocol_message(&format!(
                    "artifact {digest} file `{path}`: {}",
                    refusal.message
                ));
                refusal
            })?;
        }
    }
    Ok(())
}

/// Ensures the store holds blob `digest` (of exactly `size` bytes, when known).
async fn fetch_blob(
    client: &Client,
    store: &Store,
    digest: &str,
    size: Option<u64>,
    max: u64,
    generation: u64,
) -> Result<(), Refusal> {
    let limit = size.unwrap_or(max).min(max);
    let good = |bytes: &[u8]| {
        digest_bytes(bytes).as_str() == digest && size.is_none_or(|size| bytes.len() as u64 == size)
    };
    if store.has_blob(digest) && store.blob(digest, limit).is_ok_and(|bytes| good(&bytes)) {
        return Ok(());
    }
    let max_bytes = usize::try_from(limit).unwrap_or(usize::MAX);
    let bytes = client
        .blob(digest, max_bytes)
        .await
        .map_err(|error| Refusal::transport(&error, &format!("blob {digest}"), generation))?
        .ok_or_else(|| {
            Refusal::new(
                "blob_not_found",
                format!("the control plane has no blob {digest}"),
                Some(generation),
            )
        })?;
    if !good(&bytes) {
        return Err(Refusal::new(
            "blob_mismatch",
            format!(
                "blob {digest}: received {} bytes that do not match its digest or size",
                bytes.len()
            ),
            Some(generation),
        ));
    }
    store
        .put_blob(digest, &bytes)
        .map_err(|error| Refusal::new("cache_failed", error, Some(generation)))
}
