//! Feature records on a storage adapter for one (tenant, actor, feature): the TS SDK's
//! `StorageService` and `FeatureStore` (`packages/server-sdk/src/storage/feature-store.ts`), with
//! the same keys, envelopes, counts, indexes and schema registry, so either SDK reads what the
//! other wrote. One collection's reads and writes are in [`super::collection_ops`].

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, PoisonError};

use eachform_protocol::{check_collection_compatibility, digest_json};
use serde_json::{Map, Value, json};

use super::adapter::{CommitOp, CommitOutcome, StorageAdapter};
use super::collection::{ResolvedCollection, compile_collection, parse_registry};
use super::collection_ops::CollectionStore;
use super::error::{StorageError, StorageErrorCode};
use super::keys::{
    CollectionKeys, KeyError, is_actor_id, is_feature_id, is_field_name, is_tenant_id,
    schema_registry_key, system_key, system_prefix,
};
use crate::effects::Clock;

pub(super) const MAX_ATTEMPTS: u32 = 20;
const MAX_COLLECTIONS: usize = 16;
const MAX_REGISTERED_VERSIONS: usize = 256;
const MAX_CACHED: usize = 1024;
const MAX_CHECKED: usize = 10_000;

/// Storage for one server: the adapter, the key scope and caches of compiled collections and
/// registry checks.
pub(crate) struct StorageService {
    pub(super) adapter: Arc<dyn StorageAdapter>,
    app_id: String,
    environment: String,
    pub(super) clock: Arc<dyn Clock>,
    compiled: Mutex<HashMap<String, Arc<ResolvedCollection>>>,
    checked: Mutex<HashSet<String>>,
}

impl std::fmt::Debug for StorageService {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StorageService").finish_non_exhaustive()
    }
}

pub(super) fn key_error(error: &KeyError) -> StorageError {
    StorageError::new(
        StorageErrorCode::InvalidContext,
        format!("invalid {}", error.0),
    )
}

pub(super) fn backend(error: &crate::error::HostError) -> StorageError {
    StorageError::backend(error)
}

/// Random backoff that grows with the attempt, at most 50 ms (none for the first attempt's
/// caller to skip).
pub(crate) async fn backoff(attempt: u32) {
    let mut byte = [0_u8; 1];
    let _ignored = getrandom::fill(&mut byte);
    let ceiling = 2_u64.saturating_pow(attempt).min(50);
    let ms = u64::from(byte[0]) * ceiling / 255;
    tokio::time::sleep(std::time::Duration::from_millis(ms)).await;
}

/// The (feature, collections) a store is for, from an authenticated resolution.
pub(crate) struct FeatureTarget<'a> {
    pub(crate) feature: &'a str,
    /// The `collections` of the feature's storage declaration (name to declaration).
    pub(crate) collections: &'a Map<String, Value>,
    pub(crate) granted: Option<&'a [String]>,
}

impl StorageService {
    pub(crate) fn new(
        adapter: Arc<dyn StorageAdapter>,
        app_id: &str,
        environment: &str,
        clock: Arc<dyn Clock>,
    ) -> Self {
        Self {
            adapter,
            app_id: app_id.to_owned(),
            environment: environment.to_owned(),
            clock,
            compiled: Mutex::new(HashMap::new()),
            checked: Mutex::new(HashSet::new()),
        }
    }

    /// The adapter, for the SDK's own system entries (action results, sequence journals).
    pub(crate) fn adapter(&self) -> &Arc<dyn StorageAdapter> {
        &self.adapter
    }

    /// A tenant's system key (`<tenant>/_sys/<namespace>/<parts…>`).
    pub(crate) fn system_key(
        &self,
        tenant_id: &str,
        namespace: &str,
        parts: &[&str],
    ) -> Result<String, StorageError> {
        system_key(&self.app_id, &self.environment, tenant_id, namespace, parts)
            .map_err(|e| key_error(&e))
    }

    /// The prefix of a tenant's system keys in `namespace`.
    pub(crate) fn system_prefix(
        &self,
        tenant_id: &str,
        namespace: &str,
    ) -> Result<String, StorageError> {
        system_prefix(&self.app_id, &self.environment, tenant_id, namespace)
            .map_err(|e| key_error(&e))
    }

    /// The store of `target` for this tenant and actor.
    pub(crate) fn feature_store<'a>(
        &'a self,
        tenant_id: &'a str,
        actor_id: &'a str,
        target: FeatureTarget<'a>,
    ) -> Result<FeatureStore<'a>, StorageError> {
        if !is_tenant_id(tenant_id) {
            return Err(StorageError::new(
                StorageErrorCode::InvalidContext,
                "context has no valid tenantId",
            ));
        }
        if !is_actor_id(actor_id) {
            return Err(StorageError::new(
                StorageErrorCode::InvalidContext,
                "context has no valid actor id",
            ));
        }
        if !is_feature_id(target.feature) {
            return Err(StorageError::new(
                StorageErrorCode::InvalidDeclaration,
                "invalid feature id",
            ));
        }
        if target.collections.len() > MAX_COLLECTIONS
            || !target.collections.keys().all(|name| is_field_name(name))
        {
            return Err(StorageError::new(
                StorageErrorCode::InvalidDeclaration,
                format!("feature {}: invalid collections", target.feature),
            ));
        }
        Ok(FeatureStore {
            service: self,
            tenant_id,
            actor_id,
            target,
        })
    }

    pub(super) fn resolve(
        &self,
        feature: &str,
        name: &str,
        declaration: &Value,
    ) -> Result<Arc<ResolvedCollection>, StorageError> {
        let digest = digest_json(declaration).map_err(|_| {
            StorageError::new(
                StorageErrorCode::InvalidDeclaration,
                format!("feature {feature} collection {name}: not JSON"),
            )
        })?;
        let key = format!("{feature}\n{name}\n{digest}");
        if let Some(found) = self
            .compiled
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .get(&key)
        {
            return Ok(Arc::clone(found));
        }
        let resolved = Arc::new(compile_collection(feature, name, declaration)?);
        let mut compiled = self.compiled.lock().unwrap_or_else(PoisonError::into_inner);
        if compiled.len() >= MAX_CACHED {
            compiled.clear();
        }
        compiled.insert(key, Arc::clone(&resolved));
        Ok(resolved)
    }

    /// The registry check of a collection version (`write`: also record it), once per server.
    pub(super) async fn ready(
        &self,
        tenant_id: &str,
        feature: &str,
        collection: &ResolvedCollection,
        write: bool,
    ) -> Result<(), StorageError> {
        let digest = digest_json(&collection.json)
            .map_err(|_| StorageError::new(StorageErrorCode::InvalidDeclaration, "not JSON"))?
            .as_str()
            .to_owned();
        let id = format!(
            "{tenant_id}\n{feature}\n{}\n{}\n{digest}",
            collection.name, collection.definition.version
        );
        {
            let checked = self.checked.lock().unwrap_or_else(PoisonError::into_inner);
            if checked.contains(&format!("write\n{id}"))
                || (!write && checked.contains(&format!("read\n{id}")))
            {
                return Ok(());
            }
        }
        self.register(tenant_id, feature, collection, &digest, write)
            .await?;
        let mut checked = self.checked.lock().unwrap_or_else(PoisonError::into_inner);
        if checked.len() >= MAX_CHECKED {
            checked.clear();
        }
        checked.insert(format!("{}\n{id}", if write { "write" } else { "read" }));
        Ok(())
    }

    fn incompatible(feature: &str, collection: &ResolvedCollection, reason: &str) -> StorageError {
        let version = collection.definition.version;
        tracing::error!(feature, collection = %collection.name, version, reason, "eachform.storage.incompatible_schema");
        StorageError::new(
            StorageErrorCode::IncompatibleSchema,
            format!(
                "feature {feature} collection {} version {version}: {reason}",
                collection.name
            ),
        )
    }

    async fn register(
        &self,
        tenant_id: &str,
        feature: &str,
        collection: &ResolvedCollection,
        digest: &str,
        write: bool,
    ) -> Result<(), StorageError> {
        let key = schema_registry_key(
            &self.app_id,
            &self.environment,
            tenant_id,
            feature,
            &collection.name,
        )
        .map_err(|e| key_error(&e))?;
        let version = collection.definition.version;
        for attempt in 0..MAX_ATTEMPTS {
            let stored = self.adapter.get(&key).await.map_err(|e| backend(&e))?;
            let next = match &stored {
                None => {
                    json!({"latest": version, "definition": collection.json, "digests": {version.to_string(): digest}})
                }
                Some(stored) => {
                    let entry = parse_registry(&stored.value).ok_or_else(|| {
                        StorageError::new(
                            StorageErrorCode::CorruptRecord,
                            "schema registry is corrupt",
                        )
                    })?;
                    match entry
                        .digests
                        .get(&version.to_string())
                        .and_then(Value::as_str)
                    {
                        Some(known) if known == digest => return Ok(()),
                        Some(_) => {
                            return Err(Self::incompatible(
                                feature,
                                collection,
                                "same_version_changed",
                            ));
                        }
                        None => {}
                    }
                    if entry.digests.len() >= MAX_REGISTERED_VERSIONS {
                        return Err(Self::incompatible(
                            feature,
                            collection,
                            "at most 256 versions per collection",
                        ));
                    }
                    let issues = check_collection_compatibility(
                        &collection.name,
                        &entry.definition,
                        &collection.definition,
                    );
                    if !issues.is_empty() {
                        let reason = issues
                            .iter()
                            .map(|i| format!("{i:?}"))
                            .collect::<Vec<_>>()
                            .join(", ");
                        return Err(Self::incompatible(feature, collection, &reason));
                    }
                    let mut digests = entry.digests.clone();
                    digests.insert(version.to_string(), Value::String(digest.to_owned()));
                    let newer = version > entry.latest;
                    json!({
                        "latest": entry.latest.max(version),
                        "definition": if newer { &collection.json } else { &entry.json },
                        "digests": digests,
                    })
                }
            };
            if !write {
                return Ok(());
            }
            let op = CommitOp {
                key: key.clone(),
                value: Some(serde_json::to_vec(&next).unwrap_or_default()),
                expected_version: stored.as_ref().map(|s| s.version),
            };
            match self
                .adapter
                .commit(std::slice::from_ref(&op))
                .await
                .map_err(|e| backend(&e))?
            {
                CommitOutcome::Committed { .. } => {
                    tracing::info!(feature, collection = %collection.name, version, "eachform.storage.schema_registered");
                    return Ok(());
                }
                CommitOutcome::Conflict { .. } => backoff(attempt).await,
            }
        }
        Err(StorageError::new(
            StorageErrorCode::Busy,
            "schema registry is busy",
        ))
    }
}

/// One feature's records for one tenant and actor.
pub(crate) struct FeatureStore<'a> {
    service: &'a StorageService,
    tenant_id: &'a str,
    actor_id: &'a str,
    target: FeatureTarget<'a>,
}

impl<'a> FeatureStore<'a> {
    /// One declared and granted collection.
    pub(crate) fn collection(&self, name: &str) -> Result<CollectionStore<'a>, StorageError> {
        let feature = self.target.feature;
        let Some(declaration) = self.target.collections.get(name) else {
            return Err(StorageError::new(
                StorageErrorCode::CollectionNotDeclared,
                format!("feature {feature} does not declare that collection"),
            ));
        };
        if self
            .target
            .granted
            .is_some_and(|granted| !granted.iter().any(|g| g == name))
        {
            return Err(StorageError::new(
                StorageErrorCode::CollectionNotGranted,
                format!("collection {name} is not granted to feature {feature}"),
            ));
        }
        let keys = CollectionKeys::new(
            &self.service.app_id,
            &self.service.environment,
            self.tenant_id,
            feature,
            name,
        )
        .map_err(|e| key_error(&e))?;
        Ok(CollectionStore {
            service: self.service,
            keys,
            tenant_id: self.tenant_id,
            actor_id: self.actor_id,
            feature,
            name: name.to_owned(),
            declaration,
        })
    }
}
