//! Feature storage (ADR-0011): the adapter interface a host implements or picks
//! ([`StorageAdapter`]: [`MemoryStorage`], and `PostgresStorage` with the `postgres` feature),
//! and the record layer the routes use on top of it, which keeps the TS SDK's keys, envelopes,
//! indexes, counts and schema registry so a record either SDK writes reads back under the
//! other.

mod adapter;
mod collection;
mod collection_ops;
mod error;
mod keys;
mod memory;
#[cfg(feature = "postgres")]
mod postgres;
mod record;
mod store;

pub use adapter::{
    CommitOp, CommitOutcome, MAX_COMMIT_OPS, MAX_KEY_BYTES, MAX_SCAN_LIMIT, MAX_VALUE_BYTES,
    ScanItem, ScanOptions, ScanPage, StorageAdapter, StoredValue,
};
pub use memory::MemoryStorage;
#[cfg(feature = "postgres")]
pub use postgres::{DEFAULT_SCHEMA, DEFAULT_TABLE, PostgresStorage, postgres_storage_sql};

pub(crate) use collection_ops::{CollectionStore, RecordPage};
pub(crate) use error::{StorageError, StorageErrorCode};
pub(crate) use keys::hex;
pub(crate) use record::{FeatureRecord, iso_instant};
pub(crate) use store::{FeatureStore, FeatureTarget, StorageService, backoff};
