//! Feature records on a storage adapter for one (tenant, actor, feature): the TS SDK's
//! `StorageService`, `FeatureStore` and `CollectionOps` (`packages/server-sdk/src/storage/
//! feature-store.ts`, `collection-ops.ts`) with the same keys, envelopes, counts, indexes and
//! schema registry, so either SDK reads what the other wrote.
//!
//! Writes are compare-and-set: a create commits the record (expected absent), the count and the
//! index entries in one atomic commit, retried on a lost race up to 20 times; an update commits
//! the record at its expected version and the index changes. A create of an id that exists, or
//! an update of a version that is not current, is a conflict carrying the current record.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, PoisonError};

use eachform_protocol::{check_collection_compatibility, digest_json};
use serde_json::{Map, Value, json};

use super::adapter::{CommitOp, CommitOutcome, ScanOptions, StorageAdapter};
use super::collection::{ResolvedCollection, compile_collection, parse_registry, validate_body};
use super::error::{StorageError, StorageErrorCode};
use super::keys::{
    CollectionKeys, KeyError, is_actor_id, is_feature_id, is_field_name, is_record_id,
    is_tenant_id, schema_registry_key,
};
use super::record::{FeatureRecord, decode_record, encode_record, is_attempt, iso_instant};
use crate::effects::Clock;

const MAX_ATTEMPTS: u32 = 20;
const MAX_COLLECTIONS: usize = 16;
const MAX_REGISTERED_VERSIONS: usize = 256;
const MAX_CACHED: usize = 1024;
const MAX_CHECKED: usize = 10_000;

/// A page of records, and where the next page starts.
#[derive(Debug, Clone, Default)]
pub(crate) struct RecordPage {
    pub(crate) records: Vec<FeatureRecord>,
    /// The last id read, when more may follow.
    pub(crate) next: Option<String>,
}

/// Storage for one server: the adapter, the key scope and caches of compiled collections and
/// registry checks.
pub(crate) struct StorageService {
    adapter: Arc<dyn StorageAdapter>,
    app_id: String,
    environment: String,
    clock: Arc<dyn Clock>,
    compiled: Mutex<HashMap<String, Arc<ResolvedCollection>>>,
    checked: Mutex<HashSet<String>>,
}

impl std::fmt::Debug for StorageService {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StorageService").finish_non_exhaustive()
    }
}

fn key_error(error: &KeyError) -> StorageError {
    StorageError::new(
        StorageErrorCode::InvalidContext,
        format!("invalid {}", error.0),
    )
}

fn backend(error: &crate::error::HostError) -> StorageError {
    StorageError::backend(error)
}

async fn backoff(attempt: u32) {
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

    fn resolve(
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
    async fn ready(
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

/// One collection's records.
pub(crate) struct CollectionStore<'a> {
    service: &'a StorageService,
    keys: CollectionKeys,
    tenant_id: &'a str,
    actor_id: &'a str,
    feature: &'a str,
    name: String,
    declaration: &'a Value,
}

fn index_value(body: &Map<String, Value>, field: &str) -> Option<Value> {
    body.get(field)
        .filter(|v| v.is_string() || v.is_number() || v.is_boolean())
        .cloned()
}

impl CollectionStore<'_> {
    async fn open(&self, write: bool) -> Result<Arc<ResolvedCollection>, StorageError> {
        let collection = self
            .service
            .resolve(self.feature, &self.name, self.declaration)?;
        self.service
            .ready(self.tenant_id, self.feature, &collection, write)
            .await?;
        Ok(collection)
    }

    fn adapter(&self) -> &dyn StorageAdapter {
        self.service.adapter.as_ref()
    }

    fn check_id(id: &str) -> Result<(), StorageError> {
        if is_record_id(id) {
            Ok(())
        } else {
            Err(StorageError::new(
                StorageErrorCode::InvalidId,
                "record ids must match ^[A-Za-z0-9_-]{1,64}$",
            ))
        }
    }

    fn decode(&self, bytes: &[u8], version: u64, id: &str) -> Result<FeatureRecord, StorageError> {
        decode_record(bytes, version, id).ok_or_else(|| {
            tracing::error!(feature = self.feature, "eachform.storage.corrupt_record");
            StorageError::new(
                StorageErrorCode::CorruptRecord,
                "a stored record is not readable",
            )
        })
    }

    async fn read(&self, id: &str) -> Result<Option<FeatureRecord>, StorageError> {
        let key = self.keys.record(id).map_err(|e| key_error(&e))?;
        match self.adapter().get(&key).await.map_err(|e| backend(&e))? {
            Some(entry) => self.decode(&entry.value, entry.version, id).map(Some),
            None => Ok(None),
        }
    }

    pub(crate) async fn get(&self, id: &str) -> Result<Option<FeatureRecord>, StorageError> {
        Self::check_id(id)?;
        self.open(false).await?;
        self.read(id).await
    }

    fn id_from_key(&self, key: &str, prefix: &str) -> Result<String, StorageError> {
        match key.strip_prefix(prefix) {
            Some(id) if is_record_id(id) => Ok(id.to_owned()),
            _ => {
                tracing::error!(feature = self.feature, "eachform.storage.corrupt_record");
                Err(StorageError::new(
                    StorageErrorCode::CorruptRecord,
                    "the adapter returned a key outside the scan",
                ))
            }
        }
    }

    /// Records in id order, `limit` (1 to 50) after `after`.
    pub(crate) async fn list(
        &self,
        limit: usize,
        after: Option<&str>,
    ) -> Result<RecordPage, StorageError> {
        self.open(false).await?;
        let prefix = self.keys.records.clone();
        let after_key = match after {
            Some(id) => Some(self.keys.record(id).map_err(|e| key_error(&e))?),
            None => None,
        };
        let page = self
            .adapter()
            .scan(
                &prefix,
                ScanOptions {
                    after: after_key.as_deref(),
                    limit,
                },
            )
            .await
            .map_err(|e| backend(&e))?;
        let mut records = Vec::with_capacity(page.items.len());
        for item in &page.items {
            let id = self.id_from_key(&item.key, &prefix)?;
            records.push(self.decode(&item.value, item.version, &id)?);
        }
        let next = if page.next.is_some() {
            records.last().map(|r| r.id.clone())
        } else {
            None
        };
        Ok(RecordPage { records, next })
    }

    /// Records whose indexed `field` equals `value`, re-checked against each record.
    pub(crate) async fn find_by(
        &self,
        field: &str,
        value: &Value,
        limit: usize,
        after: Option<&str>,
    ) -> Result<RecordPage, StorageError> {
        let collection = self.open(false).await?;
        let definition = &collection.definition;
        if !definition.indexes.iter().any(|i| i == field) {
            return Err(StorageError::new(
                StorageErrorCode::InvalidQuery,
                format!("{field} is not an index of collection {}", self.name),
            ));
        }
        let kind = collection.json["record"]["properties"][field]["type"].as_str();
        let matches = match (kind, value) {
            (Some("string"), Value::String(_)) | (Some("boolean"), Value::Bool(_)) => true,
            (Some("integer"), Value::Number(n)) => n
                .as_i64()
                .is_some_and(|i| i.unsigned_abs() <= 9_007_199_254_740_991),
            _ => false,
        };
        if !matches {
            return Err(StorageError::new(
                StorageErrorCode::InvalidQuery,
                format!("invalid value for index {field}"),
            ));
        }
        let prefix = self
            .keys
            .index_prefix(field, value)
            .map_err(|e| key_error(&e))?;
        let after_key = match after {
            Some(id) => Some(
                self.keys
                    .index_entry(field, value, id)
                    .map_err(|e| key_error(&e))?,
            ),
            None => None,
        };
        let page = self
            .adapter()
            .scan(
                &prefix,
                ScanOptions {
                    after: after_key.as_deref(),
                    limit,
                },
            )
            .await
            .map_err(|e| backend(&e))?;
        let mut ids = Vec::with_capacity(page.items.len());
        for item in &page.items {
            ids.push(self.id_from_key(&item.key, &prefix)?);
        }
        let mut records = Vec::new();
        for id in &ids {
            if let Some(record) = self.read(id).await?
                && record.body.get(field) == Some(value)
            {
                records.push(record);
            }
        }
        let next = if page.next.is_some() {
            ids.last().cloned()
        } else {
            None
        };
        Ok(RecordPage { records, next })
    }

    /// Checks a body for writing (the record schema and size), without writing.
    pub(crate) async fn validate(&self, data: &Value) -> Result<Map<String, Value>, StorageError> {
        let collection = self.open(false).await?;
        validate_body(&collection, data)
    }

    /// Creates (`expected` `None`) or updates the record with compare-and-set.
    pub(crate) async fn save(
        &self,
        id: &str,
        data: &Value,
        expected: Option<u64>,
        attempt: Option<&str>,
    ) -> Result<FeatureRecord, StorageError> {
        Self::check_id(id)?;
        if attempt.is_some_and(|tag| !is_attempt(tag)) {
            return Err(StorageError::new(
                StorageErrorCode::InvalidQuery,
                "attempt must be 64 lower-case hex",
            ));
        }
        if expected == Some(0) {
            return Err(StorageError::new(
                StorageErrorCode::InvalidQuery,
                "expectedVersion must be null or an integer ≥ 1",
            ));
        }
        let collection = self.open(true).await?;
        let body = validate_body(&collection, data)?;
        match expected {
            None => self.create(&collection, id, body, attempt).await,
            Some(version) => self.update(&collection, id, body, version, attempt).await,
        }
    }

    async fn index_ops(
        &self,
        collection: &ResolvedCollection,
        id: &str,
        before: Option<&Map<String, Value>>,
        after: &Map<String, Value>,
    ) -> Result<Vec<CommitOp>, StorageError> {
        let mut ops = Vec::new();
        for field in &collection.definition.indexes {
            let old = before.and_then(|b| index_value(b, field));
            let new = index_value(after, field);
            let old_key = old
                .map(|v| self.keys.index_entry(field, &v, id))
                .transpose()
                .map_err(|e| key_error(&e))?;
            let new_key = new
                .map(|v| self.keys.index_entry(field, &v, id))
                .transpose()
                .map_err(|e| key_error(&e))?;
            if old_key == new_key {
                continue;
            }
            if let Some(key) = old_key
                && let Some(current) = self.adapter().get(&key).await.map_err(|e| backend(&e))?
            {
                ops.push(CommitOp {
                    key,
                    value: None,
                    expected_version: Some(current.version),
                });
            }
            if let Some(key) = new_key {
                let current = self.adapter().get(&key).await.map_err(|e| backend(&e))?;
                ops.push(CommitOp {
                    key,
                    value: Some(id.as_bytes().to_vec()),
                    expected_version: current.map(|c| c.version),
                });
            }
        }
        Ok(ops)
    }

    fn now(&self) -> String {
        iso_instant(self.service.clock.unix_ms())
    }

    async fn create(
        &self,
        collection: &ResolvedCollection,
        id: &str,
        body: Map<String, Value>,
        attempt: Option<&str>,
    ) -> Result<FeatureRecord, StorageError> {
        let record_key = self.keys.record(id).map_err(|e| key_error(&e))?;
        for round in 0..MAX_ATTEMPTS {
            let meta = self
                .adapter()
                .get(&self.keys.meta)
                .await
                .map_err(|e| backend(&e))?;
            let count = match &meta {
                None => 0,
                Some(meta) => serde_json::from_slice::<Value>(&meta.value)
                    .ok()
                    .and_then(|v| v.get("count").and_then(Value::as_u64))
                    .ok_or_else(|| {
                        StorageError::new(
                            StorageErrorCode::CorruptRecord,
                            "record count is corrupt",
                        )
                    })?,
            };
            if let Some(existing) = self.read(id).await? {
                return Err(StorageError::conflict(
                    "record already exists",
                    Some(existing),
                ));
            }
            let limit = u64::from(collection.definition.max_records_per_tenant);
            if count >= limit {
                return Err(StorageError::new(
                    StorageErrorCode::RecordLimit,
                    format!(
                        "collection {} holds {limit} records for this tenant",
                        collection.name
                    ),
                ));
            }
            let now = self.now();
            let mut record = FeatureRecord {
                id: id.to_owned(),
                version: 1,
                created_at: now.clone(),
                updated_at: now,
                updated_by: self.actor_id.to_owned(),
                schema_version: collection.definition.version,
                body: body.clone(),
                attempt: attempt.map(str::to_owned),
            };
            let mut ops = vec![
                CommitOp {
                    key: record_key.clone(),
                    value: Some(encode_record(&record)),
                    expected_version: None,
                },
                CommitOp {
                    key: self.keys.meta.clone(),
                    value: Some(
                        serde_json::to_vec(&json!({"count": count + 1})).unwrap_or_default(),
                    ),
                    expected_version: meta.as_ref().map(|m| m.version),
                },
            ];
            ops.extend(self.index_ops(collection, id, None, &body).await?);
            match self.adapter().commit(&ops).await.map_err(|e| backend(&e))? {
                CommitOutcome::Committed { versions } => {
                    record.version = versions.first().copied().unwrap_or(1);
                    return Ok(record);
                }
                CommitOutcome::Conflict { .. } => backoff(round).await,
            }
        }
        Err(StorageError::new(
            StorageErrorCode::Busy,
            format!("collection {} is busy; retry", collection.name),
        ))
    }

    async fn update(
        &self,
        collection: &ResolvedCollection,
        id: &str,
        body: Map<String, Value>,
        expected: u64,
        attempt: Option<&str>,
    ) -> Result<FeatureRecord, StorageError> {
        let record_key = self.keys.record(id).map_err(|e| key_error(&e))?;
        for round in 0..MAX_ATTEMPTS {
            let current = match self.read(id).await? {
                Some(current) if current.version == expected => current,
                Some(other) => {
                    return Err(StorageError::conflict(
                        "record version changed",
                        Some(other),
                    ));
                }
                None => return Err(StorageError::conflict("record does not exist", None)),
            };
            let mut record = FeatureRecord {
                id: id.to_owned(),
                version: expected + 1,
                created_at: current.created_at.clone(),
                updated_at: self.now(),
                updated_by: self.actor_id.to_owned(),
                schema_version: collection.definition.version,
                body: body.clone(),
                attempt: attempt.map(str::to_owned),
            };
            let mut ops = vec![CommitOp {
                key: record_key.clone(),
                value: Some(encode_record(&record)),
                expected_version: Some(expected),
            }];
            ops.extend(
                self.index_ops(collection, id, Some(&current.body), &body)
                    .await?,
            );
            match self.adapter().commit(&ops).await.map_err(|e| backend(&e))? {
                CommitOutcome::Committed { versions } => {
                    record.version = versions.first().copied().unwrap_or(expected + 1);
                    return Ok(record);
                }
                CommitOutcome::Conflict { .. } => backoff(round).await,
            }
        }
        Err(StorageError::new(
            StorageErrorCode::Busy,
            format!("collection {} is busy; retry", collection.name),
        ))
    }
}
