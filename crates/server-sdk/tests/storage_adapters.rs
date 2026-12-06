//! The storage adapter contract (the TS SDK's `describeStorageAdapter`, adapter half) on
//! `MemoryStorage` and, when the compose Postgres is reachable (`mise run infra:up`), on
//! `PostgresStorage` in a scratch schema dropped afterwards: compare-and-set, atomic batches,
//! byte-ordered paged prefix scans, concurrent writers, limits, Unicode keys and durability
//! across a second pool. The Postgres half also checks the connection is TLS 1.3 and the table
//! is the TS adapter's. Without a database it prints why and passes.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::print_stdout
)]

use std::sync::Arc;

use eachform_server::storage::{
    CommitOp, CommitOutcome, MAX_KEY_BYTES, MAX_VALUE_BYTES, MemoryStorage, ScanOptions,
    StorageAdapter, StoredValue,
};

fn put(key: &str, value: &str, expected_version: Option<u64>) -> CommitOp {
    CommitOp {
        key: key.to_owned(),
        value: Some(value.as_bytes().to_vec()),
        expected_version,
    }
}

fn stored(value: &str, version: u64) -> Option<StoredValue> {
    Some(StoredValue {
        value: value.as_bytes().to_vec(),
        version,
    })
}

async fn commit(store: &dyn StorageAdapter, ops: &[CommitOp]) -> CommitOutcome {
    store.commit(ops).await.unwrap()
}

async fn keys(store: &dyn StorageAdapter, prefix: &str, limit: usize) -> Vec<String> {
    let mut out = Vec::new();
    let mut after: Option<String> = None;
    loop {
        let page = store
            .scan(
                prefix,
                ScanOptions {
                    after: after.as_deref(),
                    limit,
                },
            )
            .await
            .unwrap();
        assert!(page.items.len() <= limit);
        out.extend(page.items.into_iter().map(|item| item.key));
        match page.next {
            Some(next) => after = Some(next),
            None => return out,
        }
    }
}

/// The contract; `reopen` is a second adapter on the same backing store, when there is one.
async fn contract(store: Arc<dyn StorageAdapter>, reopen: Option<Arc<dyn StorageAdapter>>) {
    let s = store.as_ref();
    // Compare-and-set: create, update, stale and missing versions.
    assert_eq!(s.get("a/1").await.unwrap(), None);
    let created = commit(s, &[put("a/1", "one", None)]).await;
    assert_eq!(created, CommitOutcome::Committed { versions: vec![1] });
    assert_eq!(
        commit(s, &[put("a/1", "x", None)]).await,
        CommitOutcome::Conflict { index: 0 }
    );
    assert_eq!(
        commit(s, &[put("a/1", "x", Some(2))]).await,
        CommitOutcome::Conflict { index: 0 }
    );
    let updated = commit(s, &[put("a/1", "two", Some(1))]).await;
    assert_eq!(updated, CommitOutcome::Committed { versions: vec![2] });
    assert_eq!(s.get("a/1").await.unwrap(), stored("two", 2));

    // Atomic batches: the second op's conflict leaves the first unapplied.
    let batch = [put("a/2", "new", None), put("a/1", "lost", Some(1))];
    assert_eq!(
        commit(s, &batch).await,
        CommitOutcome::Conflict { index: 1 }
    );
    assert_eq!(s.get("a/2").await.unwrap(), None);
    assert_eq!(s.get("a/1").await.unwrap(), stored("two", 2));

    // Delete at a version; a deleted key starts over at 1.
    let delete = CommitOp {
        key: "a/1".to_owned(),
        value: None,
        expected_version: Some(2),
    };
    assert_eq!(
        commit(s, &[delete]).await,
        CommitOutcome::Committed { versions: vec![0] }
    );
    assert_eq!(s.get("a/1").await.unwrap(), None);
    assert_eq!(
        commit(s, &[put("a/1", "again", None)]).await,
        CommitOutcome::Committed { versions: vec![1] }
    );

    // Byte order (COLLATE "C"), prefixes, paging and Unicode keys.
    let names = [
        "p/b",
        "p/B",
        "p/a",
        "p/é",
        "p/z",
        "p/\u{1f600}",
        "p0",
        "o/a",
        "p/a/b",
    ];
    for name in names {
        commit(s, &[put(name, name, None)]).await;
    }
    let mut expected: Vec<String> = names
        .iter()
        .filter(|n| n.starts_with("p/"))
        .map(|n| (*n).to_owned())
        .collect();
    expected.sort();
    for limit in [1, 2, 3, 1000] {
        assert_eq!(keys(s, "p/", limit).await, expected, "limit {limit}");
    }
    assert_eq!(
        keys(s, "p/\u{1f600}", 10).await,
        vec!["p/\u{1f600}".to_owned()]
    );
    let page = s
        .scan(
            "p/",
            ScanOptions {
                after: Some("p/a"),
                limit: 2,
            },
        )
        .await
        .unwrap();
    let after_a: Vec<&str> = page.items.iter().map(|i| i.key.as_str()).collect();
    assert_eq!(after_a, ["p/a/b", "p/b"]);

    // Limits: key and value sizes, empty keys, scan limits.
    let long_key = "k".repeat(MAX_KEY_BYTES + 1);
    assert!(s.commit(&[put(&long_key, "v", None)]).await.is_err());
    assert!(s.commit(&[put("", "v", None)]).await.is_err());
    let big = CommitOp {
        key: "big".to_owned(),
        value: Some(vec![b'x'; MAX_VALUE_BYTES + 1]),
        expected_version: None,
    };
    assert!(s.commit(&[big]).await.is_err());
    let largest = CommitOp {
        key: "big".to_owned(),
        value: Some(vec![b'x'; MAX_VALUE_BYTES]),
        expected_version: None,
    };
    assert!(s.commit(&[largest]).await.is_ok());
    assert!(
        s.scan(
            "p/",
            ScanOptions {
                after: None,
                limit: 0
            }
        )
        .await
        .is_err()
    );
    let twice = [put("d", "1", None), put("d", "2", None)];
    assert!(s.commit(&twice).await.is_err());

    // Concurrent writers on one key: compare-and-set retries lose no increment.
    let writers = 8_u64;
    let mut tasks = tokio::task::JoinSet::new();
    for _ in 0..writers {
        let store = Arc::clone(reopen.as_ref().unwrap_or(&store));
        tasks.spawn(async move {
            loop {
                let current = store.get("counter").await.unwrap();
                let (count, expected) = current.map_or((0, None), |c| {
                    (
                        String::from_utf8(c.value).unwrap().parse::<u64>().unwrap(),
                        Some(c.version),
                    )
                });
                let op = put("counter", &(count + 1).to_string(), expected);
                if let CommitOutcome::Committed { .. } = store.commit(&[op]).await.unwrap() {
                    return;
                }
            }
        });
    }
    while let Some(joined) = tasks.join_next().await {
        joined.unwrap();
    }
    assert_eq!(
        s.get("counter").await.unwrap(),
        stored(&writers.to_string(), writers)
    );

    // Durability: a second connection reads what the first committed.
    if let Some(reopened) = reopen {
        assert_eq!(reopened.get("a/1").await.unwrap(), stored("again", 1));
        assert_eq!(keys(reopened.as_ref(), "p/", 4).await, expected);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn memory_adapter_contract() {
    contract(Arc::new(MemoryStorage::new()), None).await;
}

#[cfg(feature = "postgres")]
mod postgres {
    use std::sync::Arc;

    use eachform_server::storage::{PostgresStorage, StorageAdapter, postgres_storage_sql};
    use sqlx::postgres::{PgPool, PgPoolOptions};
    use sqlx::{AssertSqlSafe, Executor, Row};

    use std::time::Duration;

    use super::contract;

    async fn pool() -> Result<PgPool, String> {
        let url = ["STORAGE_TEST_DATABASE_URL", "RUNTIME_DATABASE_URL"]
            .iter()
            .find_map(|name| std::env::var(name).ok().filter(|url| !url.is_empty()))
            .ok_or("neither STORAGE_TEST_DATABASE_URL nor RUNTIME_DATABASE_URL is set")?;
        PgPoolOptions::new()
            .max_connections(4)
            .acquire_timeout(Duration::from_secs(5))
            .connect(&url)
            .await
            .map_err(|error| format!("cannot connect: {error}"))
    }

    async fn checks(first: &PgPool, second: &PgPool, schema: &str) {
        let tls: String =
            sqlx::query("SELECT version FROM pg_stat_ssl WHERE pid = pg_backend_pid()")
                .fetch_one(first)
                .await
                .unwrap()
                .get(0);
        assert_eq!(tls, "TLSv1.3");
        let ddl = postgres_storage_sql(schema, "feature_storage").unwrap();
        first
            .execute(sqlx::raw_sql(AssertSqlSafe(ddl.clone())))
            .await
            .unwrap();
        // Idempotent, as a migration run twice must be.
        first
            .execute(sqlx::raw_sql(AssertSqlSafe(ddl)))
            .await
            .unwrap();
        let columns: Vec<(String, String, Option<String>)> = sqlx::query_as(
            "SELECT column_name::text, data_type::text, collation_name::text \
             FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'feature_storage' \
             ORDER BY ordinal_position",
        )
        .bind(schema)
        .fetch_all(first)
        .await
        .unwrap();
        let expected = [
            ("key", "text", Some("C")),
            ("value", "bytea", None),
            ("version", "bigint", None),
        ];
        let actual: Vec<(&str, &str, Option<&str>)> = columns
            .iter()
            .map(|(name, kind, collation)| (name.as_str(), kind.as_str(), collation.as_deref()))
            .collect();
        assert_eq!(actual, expected);
        let open = |pool: &PgPool| -> Arc<dyn StorageAdapter> {
            Arc::new(
                PostgresStorage::with_location(pool.clone(), schema, "feature_storage").unwrap(),
            )
        };
        contract(open(first), Some(open(second))).await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn postgres_adapter_contract() {
        let (first, second) = match (pool().await, pool().await) {
            (Ok(first), Ok(second)) => (first, second),
            (Err(why), _) | (_, Err(why)) => {
                println!("skipped: postgres adapter contract: {why}");
                return;
            }
        };
        let mut bytes = [0_u8; 6];
        getrandom::fill(&mut bytes).unwrap();
        let schema: String = std::iter::once("rsstore_".to_owned())
            .chain(bytes.iter().map(|b| format!("{b:02x}")))
            .collect();
        let outcome = tokio::spawn({
            let (first, second, schema) = (first.clone(), second.clone(), schema.clone());
            async move { checks(&first, &second, &schema).await }
        })
        .await;
        let drop = format!("DROP SCHEMA IF EXISTS \"{schema}\" CASCADE");
        first
            .execute(sqlx::raw_sql(AssertSqlSafe(drop)))
            .await
            .unwrap();
        first.close().await;
        second.close().await;
        if let Err(error) = outcome {
            std::panic::resume_unwind(error.into_panic());
        }
    }
}
