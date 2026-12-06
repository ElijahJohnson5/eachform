//! The feature storage a case runs on (as the TS runner's `store`): seeded from the case's
//! `store`, each key committed `version` times, and dumped after the call (values decoded as
//! JSON when they are an object's text, else text). The same cases run on the in-memory adapter
//! and, when the compose Postgres is reachable, on `PostgresStorage` in a scratch schema: both
//! must leave exactly the bytes the TS SDK leaves.

use std::sync::Arc;
#[cfg(feature = "postgres")]
use std::sync::atomic::{AtomicUsize, Ordering};
#[cfg(feature = "postgres")]
use std::time::Duration;

use eachform_server::storage::{CommitOp, MemoryStorage, ScanOptions, StorageAdapter};
#[cfg(feature = "postgres")]
use eachform_server::storage::{PostgresStorage, postgres_storage_sql};
use serde_json::{Map, Value, json};
#[cfg(feature = "postgres")]
use sqlx::Executor;
#[cfg(feature = "postgres")]
use sqlx::postgres::{PgPool, PgPoolOptions};

#[cfg(feature = "postgres")]
/// A scratch schema on the compose Postgres: one table per case, dropped with the schema.
pub(crate) struct Scratch {
    pub(crate) pool: PgPool,
    pub(crate) schema: String,
    tables: AtomicUsize,
}

/// Where a case's storage lives.
pub(crate) enum Backend {
    Memory,
    #[cfg(feature = "postgres")]
    Postgres(Arc<Scratch>),
}

impl Backend {
    /// A fresh, empty adapter for one case.
    pub(crate) async fn fresh(&self) -> Arc<dyn StorageAdapter> {
        match self {
            Self::Memory => Arc::new(MemoryStorage::new()),
            #[cfg(feature = "postgres")]
            Self::Postgres(scratch) => {
                let table = format!("t{}", scratch.tables.fetch_add(1, Ordering::Relaxed));
                let ddl = postgres_storage_sql(&scratch.schema, &table)
                    .unwrap_or_else(|error| panic!("ddl: {error}"));
                scratch
                    .pool
                    .execute(sqlx::raw_sql(sqlx::AssertSqlSafe(ddl)))
                    .await
                    .unwrap_or_else(|error| panic!("create {table}: {error}"));
                let storage =
                    PostgresStorage::with_location(scratch.pool.clone(), &scratch.schema, &table)
                        .unwrap_or_else(|error| panic!("location: {error}"));
                Arc::new(storage)
            }
        }
    }
}

#[cfg(feature = "postgres")]
/// The URL of the Postgres the storage tests use: `STORAGE_TEST_DATABASE_URL`, else the
/// runtime database of `mise run infra:up` (`RUNTIME_DATABASE_URL`, TLS settings from the
/// `PG*` environment).
pub(crate) fn database_url() -> Option<String> {
    ["STORAGE_TEST_DATABASE_URL", "RUNTIME_DATABASE_URL"]
        .iter()
        .find_map(|name| std::env::var(name).ok().filter(|url| !url.is_empty()))
}

#[cfg(feature = "postgres")]
/// A pool on the test database, or why there is none (the caller skips).
pub(crate) async fn connect() -> Result<PgPool, String> {
    let url = database_url()
        .ok_or("neither STORAGE_TEST_DATABASE_URL nor RUNTIME_DATABASE_URL is set")?;
    PgPoolOptions::new()
        .max_connections(4)
        .acquire_timeout(Duration::from_secs(5))
        .connect(&url)
        .await
        .map_err(|error| format!("cannot connect: {error}"))
}

#[cfg(feature = "postgres")]
impl Scratch {
    pub(crate) async fn create(pool: PgPool, prefix: &str) -> Self {
        let mut bytes = [0_u8; 6];
        getrandom::fill(&mut bytes).unwrap_or_else(|error| panic!("random: {error}"));
        let suffix: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
        Self {
            pool,
            schema: format!("{prefix}_{suffix}"),
            tables: AtomicUsize::new(0),
        }
    }

    pub(crate) async fn drop_schema(&self) {
        let drop = format!("DROP SCHEMA IF EXISTS \"{}\" CASCADE", self.schema);
        if let Err(error) = self
            .pool
            .execute(sqlx::raw_sql(sqlx::AssertSqlSafe(drop)))
            .await
        {
            println!("could not drop {}: {error}", self.schema);
        }
        self.pool.close().await;
    }
}

/// Writes the case's `store`, each key `version` times.
pub(crate) async fn seed(store: &dyn StorageAdapter, entries: &Value) {
    for (key, entry) in entries.as_object().into_iter().flatten() {
        let bytes = match (entry.get("json"), entry.get("text")) {
            (Some(json), _) => serde_json::to_vec(json).unwrap_or_default(),
            (None, Some(text)) => text.as_str().unwrap_or_default().as_bytes().to_vec(),
            (None, None) => panic!("store entry {key} has neither json nor text"),
        };
        let versions = entry["version"].as_u64().unwrap_or(0);
        for version in 1..=versions {
            let op = CommitOp {
                key: key.clone(),
                value: Some(bytes.clone()),
                expected_version: (version > 1).then(|| version - 1),
            };
            store
                .commit(std::slice::from_ref(&op))
                .await
                .unwrap_or_else(|error| panic!("cannot seed {key}: {error}"));
        }
    }
}

/// Every entry, in key order.
pub(crate) async fn dump(store: &dyn StorageAdapter) -> Value {
    let mut state = Map::new();
    let mut after: Option<String> = None;
    loop {
        let options = ScanOptions {
            after: after.as_deref(),
            limit: 1000,
        };
        let page = store
            .scan("", options)
            .await
            .unwrap_or_else(|error| panic!("scan: {error}"));
        for item in page.items {
            let text = String::from_utf8(item.value)
                .unwrap_or_else(|_| panic!("{} is not UTF-8", item.key));
            let value = match serde_json::from_str::<Value>(&text) {
                Ok(json) if json.is_object() => json!({"version": item.version, "json": json}),
                _ => json!({"version": item.version, "text": text}),
            };
            state.insert(item.key, value);
        }
        match page.next {
            Some(next) => after = Some(next),
            None => return Value::Object(state),
        }
    }
}
