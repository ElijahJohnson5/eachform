//! A [`StorageAdapter`] on a Postgres table, on a pool the host hands in: the TS SDK's
//! `postgresStore` (`packages/server-sdk/src/storage/postgres.ts`) with the same table, SQL and
//! key order, so a record either SDK writes reads back under the other.
//!
//! The table (create it with [`postgres_storage_sql`] in a migration; the SDK runs no DDL):
//!
//! ```sql
//! CREATE TABLE IF NOT EXISTS "eachform"."feature_storage" (
//!   key text COLLATE "C" NOT NULL PRIMARY KEY CHECK (key <> '' AND octet_length(key) <= 1024),
//!   value bytea NOT NULL CHECK (octet_length(value) <= 131072),
//!   version bigint NOT NULL CHECK (version >= 1)
//! );
//! ```
//!
//! A commit runs in one transaction on one pooled connection, its ops in key order (so two
//! concurrent commits lock rows in the same order and cannot deadlock). The first op that does
//! not find its expected version rolls the transaction back and is reported as the conflict.
//! An error mid-transaction drops the transaction (sqlx rolls it back, and closes a connection
//! it cannot roll back).

use sqlx::postgres::PgPool;
use sqlx::{AssertSqlSafe, Row};

use super::adapter::{
    CommitOp, CommitOutcome, ScanItem, ScanOptions, ScanPage, StorageAdapter, StoredValue,
    check_commit, check_key, check_scan,
};
use crate::effects::BoxFuture;
use crate::error::{ConfigError, HostError};

/// Schema and table of the default location (`"eachform"."feature_storage"`).
pub const DEFAULT_SCHEMA: &str = "eachform";
pub const DEFAULT_TABLE: &str = "feature_storage";

fn is_identifier(value: &str) -> bool {
    let mut bytes = value.bytes();
    matches!(bytes.next(), Some(b'a'..=b'z' | b'_'))
        && value.len() <= 63
        && bytes.all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'_'))
}

fn qualified(schema: &str, table: &str) -> Result<String, ConfigError> {
    if !is_identifier(schema) || !is_identifier(table) {
        return Err(ConfigError::new(
            "postgres storage: schema and table must match ^[a-z_][a-z0-9_]{0,62}$",
        ));
    }
    Ok(format!("\"{schema}\".\"{table}\""))
}

/// The DDL of the storage table (the TS SDK's `postgresStorageSql`), for a migration.
///
/// # Errors
///
/// When `schema` or `table` is not a plain lower-case identifier.
pub fn postgres_storage_sql(schema: &str, table: &str) -> Result<String, ConfigError> {
    let name = qualified(schema, table)?;
    Ok(format!(
        "CREATE SCHEMA IF NOT EXISTS \"{schema}\";\n\
         CREATE TABLE IF NOT EXISTS {name} (\n  \
         key text COLLATE \"C\" NOT NULL PRIMARY KEY CHECK (key <> '' AND octet_length(key) <= 1024),\n  \
         value bytea NOT NULL CHECK (octet_length(value) <= 131072),\n  \
         version bigint NOT NULL CHECK (version >= 1)\n);\n"
    ))
}

/// Feature storage in a Postgres table, on the host's pool.
#[derive(Debug, Clone)]
pub struct PostgresStorage {
    pool: PgPool,
    get: String,
    exists: String,
    insert: String,
    update: String,
    delete: String,
    scan: String,
    scan_after: String,
}

fn version_of(raw: i64) -> Result<u64, HostError> {
    u64::try_from(raw)
        .ok()
        .filter(|v| *v >= 1)
        .ok_or_else(|| "unexpected version in the storage table".into())
}

/// The smallest key above every key with `prefix`, when it is simple to state (an ASCII last
/// character); otherwise the scan filters by prefix itself.
fn upper_bound(prefix: &str) -> Option<String> {
    let last = *prefix.as_bytes().last()?;
    if last >= 0x7f {
        return None;
    }
    let mut upper = prefix[..prefix.len() - 1].to_owned();
    upper.push(char::from(last + 1));
    Some(upper)
}

impl PostgresStorage {
    /// Storage in `"eachform"."feature_storage"` on `pool`. The table must exist; the role needs
    /// SELECT, INSERT, UPDATE and DELETE on it.
    #[must_use]
    pub fn new(pool: PgPool) -> Self {
        let name = format!("\"{DEFAULT_SCHEMA}\".\"{DEFAULT_TABLE}\"");
        Self::with_name(pool, &name)
    }

    /// Storage in another schema and table.
    ///
    /// # Errors
    ///
    /// When `schema` or `table` is not a plain lower-case identifier.
    pub fn with_location(pool: PgPool, schema: &str, table: &str) -> Result<Self, ConfigError> {
        let name = qualified(schema, table)?;
        Ok(Self::with_name(pool, &name))
    }

    fn with_name(pool: PgPool, name: &str) -> Self {
        Self {
            pool,
            get: format!("SELECT value, version FROM {name} WHERE key = $1"),
            exists: format!("SELECT 1 FROM {name} WHERE key = $1"),
            insert: format!(
                "INSERT INTO {name} (key, value, version) VALUES ($1, $2, 1) ON CONFLICT (key) DO NOTHING"
            ),
            update: format!(
                "UPDATE {name} SET value = $2, version = version + 1 WHERE key = $1 AND version = $3 RETURNING version"
            ),
            delete: format!("DELETE FROM {name} WHERE key = $1 AND version = $2"),
            scan: format!(
                "SELECT key, value, version FROM {name} WHERE key >= $1 AND key < $2 ORDER BY key LIMIT $3"
            ),
            scan_after: format!(
                "SELECT key, value, version FROM {name} WHERE key > $1 AND key < $2 ORDER BY key LIMIT $3"
            ),
        }
    }

    /// The pool this storage runs on.
    #[must_use]
    pub fn pool(&self) -> &PgPool {
        &self.pool
    }

    async fn commit_now(&self, ops: &[CommitOp]) -> Result<CommitOutcome, HostError> {
        check_commit(ops)?;
        let mut order: Vec<(usize, &CommitOp)> = ops.iter().enumerate().collect();
        order.sort_by(|a, b| a.1.key.cmp(&b.1.key));
        let mut transaction = self.pool.begin().await?;
        let mut versions = vec![0; ops.len()];
        for (index, op) in order {
            let applied: Option<u64> = match (&op.value, op.expected_version) {
                (None, None) => {
                    let found = sqlx::query(AssertSqlSafe(self.exists.clone()))
                        .bind(&op.key)
                        .fetch_optional(&mut *transaction)
                        .await?;
                    found.is_none().then_some(0)
                }
                (None, Some(expected)) => {
                    let deleted = sqlx::query(AssertSqlSafe(self.delete.clone()))
                        .bind(&op.key)
                        .bind(i64::try_from(expected)?)
                        .execute(&mut *transaction)
                        .await?;
                    (deleted.rows_affected() == 1).then_some(0)
                }
                (Some(value), None) => {
                    let inserted = sqlx::query(AssertSqlSafe(self.insert.clone()))
                        .bind(&op.key)
                        .bind(value)
                        .execute(&mut *transaction)
                        .await?;
                    (inserted.rows_affected() == 1).then_some(1)
                }
                (Some(value), Some(expected)) => {
                    let row = sqlx::query(AssertSqlSafe(self.update.clone()))
                        .bind(&op.key)
                        .bind(value)
                        .bind(i64::try_from(expected)?)
                        .fetch_optional(&mut *transaction)
                        .await?;
                    match row {
                        Some(row) => Some(version_of(row.try_get::<i64, _>("version")?)?),
                        None => None,
                    }
                }
            };
            let Some(version) = applied else {
                transaction.rollback().await?;
                return Ok(CommitOutcome::Conflict { index });
            };
            if let Some(slot) = versions.get_mut(index) {
                *slot = version;
            }
        }
        transaction.commit().await?;
        Ok(CommitOutcome::Committed { versions })
    }

    async fn scan_now(
        &self,
        prefix: &str,
        options: ScanOptions<'_>,
    ) -> Result<ScanPage, HostError> {
        check_scan(prefix, &options)?;
        let after = options.after.filter(|after| *after >= prefix);
        let upper = upper_bound(prefix);
        // Without a simple upper bound the scan reads to the end of the key space and stops at
        // the first key without the prefix.
        let limit = i64::try_from(options.limit + 1)?;
        let sql = if after.is_some() {
            &self.scan_after
        } else {
            &self.scan
        };
        let rows = sqlx::query(AssertSqlSafe(sql.clone()))
            .bind(after.unwrap_or(prefix))
            .bind(upper.unwrap_or_else(|| "\u{10ffff}".repeat(2)))
            .bind(limit)
            .fetch_all(&self.pool)
            .await?;
        let mut page = ScanPage::default();
        for row in rows {
            let key: String = row.try_get("key")?;
            if !key.starts_with(prefix) {
                break;
            }
            if page.items.len() == options.limit {
                page.next = page.items.last().map(|item| item.key.clone());
                break;
            }
            page.items.push(ScanItem {
                key,
                value: row.try_get("value")?,
                version: version_of(row.try_get("version")?)?,
            });
        }
        Ok(page)
    }
}

impl StorageAdapter for PostgresStorage {
    fn get<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<Option<StoredValue>, HostError>> {
        Box::pin(async move {
            check_key(key)?;
            let row = sqlx::query(AssertSqlSafe(self.get.clone()))
                .bind(key)
                .fetch_optional(&self.pool)
                .await?;
            match row {
                None => Ok(None),
                Some(row) => Ok(Some(StoredValue {
                    value: row.try_get("value")?,
                    version: version_of(row.try_get("version")?)?,
                })),
            }
        })
    }

    fn commit<'a>(
        &'a self,
        ops: &'a [CommitOp],
    ) -> BoxFuture<'a, Result<CommitOutcome, HostError>> {
        Box::pin(self.commit_now(ops))
    }

    fn scan<'a>(
        &'a self,
        prefix: &'a str,
        options: ScanOptions<'a>,
    ) -> BoxFuture<'a, Result<ScanPage, HostError>> {
        Box::pin(self.scan_now(prefix, options))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ddl_and_identifiers() {
        let sql = postgres_storage_sql(DEFAULT_SCHEMA, DEFAULT_TABLE).unwrap_or_default();
        assert!(sql.contains("\"eachform\".\"feature_storage\""));
        assert!(sql.contains("key text COLLATE \"C\" NOT NULL PRIMARY KEY"));
        assert!(postgres_storage_sql("Eachform", "t").is_err());
        assert!(postgres_storage_sql("a;drop", "t").is_err());
    }

    #[test]
    fn upper_bounds() {
        assert_eq!(upper_bound("a/b/").as_deref(), Some("a/b0"));
        assert_eq!(upper_bound(""), None);
        assert_eq!(upper_bound("a\u{e4}"), None);
    }
}
