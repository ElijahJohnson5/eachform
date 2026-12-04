//! Cached generations: restoring the persisted one at start, building and activating a
//! candidate, and committing it (pointers, status, garbage collection).

use std::collections::BTreeSet;
use std::sync::Arc;

use super::accept::{Candidate, References, Refusal, verify_candidate};
use super::store::{Marker, Pointers};
use eachform_protocol::Document;
use tracing::{error, info, warn};

use super::{Syncer, accept};

impl Syncer {
    /// Re-verifies the persisted active generation, then the previous one, and activates the
    /// first that passes. Expired leases restore as `expired`.
    pub(super) async fn restore(&self) {
        let _sync = self.inner.sync.lock().await;
        let pointers = match self.inner.store.pointers() {
            Ok(pointers) => pointers,
            Err(message) => {
                warn!(%message, "cached state pointers unreadable; starting in state unknown");
                self.status().last_error = Some(Refusal::new("cache_invalid", message, None));
                return;
            }
        };
        self.status().highest.clone_from(&pointers.highest);
        let candidates = [pointers.active, pointers.previous];
        for (position, generation) in candidates.into_iter().enumerate() {
            let Some(generation) = generation else {
                continue;
            };
            match self.restore_generation(generation).await {
                Ok((candidate, references)) => {
                    let previous = if position == 0 {
                        pointers.previous
                    } else {
                        None
                    };
                    info!(
                        generation,
                        fallback = position > 0,
                        "restored the cached installation snapshot"
                    );
                    if let Err(refusal) =
                        self.commit(&candidate, previous, references, position == 0)
                    {
                        warn!(%refusal, "could not persist the restored state");
                    }
                    return;
                }
                Err(refusal) => {
                    error!(generation, %refusal, "cached snapshot refused on restore");
                    let mut status = self.status();
                    status.last_error = Some(Refusal::new(
                        refusal.code,
                        format!(
                            "restoring generation {generation} from the cache: {}",
                            refusal.message
                        ),
                        Some(generation),
                    ));
                }
            }
        }
        warn!("no valid cached snapshot: installation state unknown until a snapshot activates");
    }

    async fn restore_generation(
        &self,
        generation: u64,
    ) -> Result<(Candidate, References), Refusal> {
        let max = Document::RuntimeSyncResponse.limits().max_bytes;
        let bytes = self
            .inner
            .store
            .sync_response(generation, max)
            .map_err(|e| Refusal::new("cache_invalid", e, Some(generation)))?
            .ok_or_else(|| {
                Refusal::new(
                    "cache_invalid",
                    "the snapshot is not cached",
                    Some(generation),
                )
            })?;
        let now = self.inner.runtime.clock().now();
        let candidate = verify_candidate(
            bytes.into(),
            &self.inner.trust,
            now,
            &self.inner.config.environment_id,
            true,
        )?;
        if candidate.generation() != generation {
            return Err(Refusal::new(
                "cache_invalid",
                format!(
                    "the cached snapshot is generation {}",
                    candidate.generation()
                ),
                Some(generation),
            ));
        }
        let references = self.build_and_activate(candidate.clone(), now).await?;
        Ok((candidate, references))
    }

    /// Builds `candidate` on a blocking thread and activates it.
    async fn build_and_activate(
        &self,
        candidate: Candidate,
        now: i64,
    ) -> Result<References, Refusal> {
        let generation = candidate.generation();
        let inner = Arc::clone(&self.inner);
        let task = tokio::task::spawn_blocking(move || {
            accept::build(
                &inner.store,
                &candidate,
                &inner.trust,
                now,
                inner.runtime.engine(),
            )
        });
        let (active, references) = task.await.map_err(|_| {
            Refusal::new(
                "build_failed",
                "the verification task failed",
                Some(generation),
            )
        })??;
        self.inner.runtime.activate(active);
        Ok(references)
    }

    /// Records `candidate` as active (persisted pointers and status) and collects garbage.
    pub(super) fn commit(
        &self,
        candidate: &Candidate,
        previous: Option<u64>,
        references: References,
        clear_error: bool,
    ) -> Result<(), Refusal> {
        let generation = candidate.generation();
        let marker = Marker {
            generation,
            snapshot: candidate.digest().to_owned(),
        };
        let mut status = self.status();
        let highest = match &status.highest {
            Some(highest) if highest.generation > generation => highest.clone(),
            _ => marker.clone(),
        };
        let pointers = Pointers {
            active: Some(generation),
            previous,
            highest: Some(highest.clone()),
        };
        status.active = Some(marker);
        status.previous = previous;
        status.highest = Some(highest);
        status.active_etag = Some(candidate.snapshot.envelope_digest.as_str().to_owned());
        if clear_error {
            status.last_error = None;
        }
        drop(status);
        let persisted = self.inner.store.set_pointers(&pointers);
        // Keep what the active and previous generations reference.
        let mut keep = references;
        let mut generations = BTreeSet::from([generation]);
        if let Some(previous) = previous {
            generations.insert(previous);
            self.references_of(previous, &mut keep);
        }
        self.inner
            .store
            .collect_garbage(&generations, &keep.artifacts, &keep.blobs);
        persisted.map_err(|e| Refusal::new("cache_failed", e, Some(generation)))
    }

    /// Adds what cached generation `generation` references to `references` (best effort; an
    /// unreadable generation keeps nothing extra).
    fn references_of(&self, generation: u64, references: &mut References) {
        let max = Document::RuntimeSyncResponse.limits().max_bytes;
        let Ok(Some(bytes)) = self.inner.store.sync_response(generation, max) else {
            return;
        };
        let Ok(response) =
            eachform_protocol::decode::<eachform_protocol::signature::RuntimeSyncResponse>(&bytes)
        else {
            return;
        };
        let Some(contract) = response
            .snapshot
            .payload
            .get("contract")
            .and_then(|contract| contract.get("digest"))
            .and_then(|digest| digest.as_str())
        else {
            return;
        };
        references.blobs.insert(contract.to_owned());
        let artifacts = response
            .snapshot
            .payload
            .get("artifacts")
            .and_then(|artifacts| artifacts.as_array())
            .cloned()
            .unwrap_or_default();
        let envelope_max = Document::SignedEnvelope.limits().max_bytes;
        for digest in artifacts.iter().filter_map(|digest| digest.as_str()) {
            references.artifacts.insert(digest.to_owned());
            let Ok(Some(bytes)) = self.inner.store.artifact(digest, envelope_max) else {
                continue;
            };
            let Ok(envelope) =
                eachform_protocol::decode::<eachform_protocol::signature::SignedEnvelope>(&bytes)
            else {
                continue;
            };
            if let Some(files) = envelope.payload.get("files").and_then(|f| f.as_object()) {
                for file in files.values() {
                    if let Some(digest) = file.get("digest").and_then(|d| d.as_str()) {
                        references.blobs.insert(digest.to_owned());
                    }
                }
            }
        }
    }
}
