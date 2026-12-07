//! Feature storage for the Console's tests, on the compose Postgres, made the way an operator
//! makes it: an administrator creates the storage role (the test role has no `CREATEROLE`, like
//! a self-hoster's), the table's owner creates `eachform.feature_storage` with the migration's
//! DDL and grants it with `console:setup`'s statements.
//!
//! Each test's control database is a copy inside a transaction that never commits, which another
//! connection cannot see. So the storage role's own tests get a database of their own,
//! [`DATABASE`], owned by the control test role, where grants and records commit. Records are
//! keyed by organization UUID, so tests running at the same time never meet.

use eachform_server::storage::{DEFAULT_SCHEMA, DEFAULT_TABLE, postgres_storage_sql};
use laravel::db::sqlx::postgres::{PgConnectOptions, PgConnection};
use laravel::db::sqlx::{self, AssertSqlSafe, Connection};
use std::str::FromStr;

pub const ROLE: &str = "eachform_storage_test";
pub const PASSWORD: &str = "eachform_storage_test";
pub const DATABASE: &str = "eachform_feature_storage_test";
/// Serializes the one-time setup across test processes (advisory locks are per database).
const LOCK: i64 = 0x5eed_0007;

fn database_url() -> String {
    std::env::var("DATABASE_URL").expect("management tests run with DATABASE_URL (mise run management:test)")
}

/// `DATABASE_URL` with another login and database, keeping host, port and TLS parameters.
pub fn url_for(user: &str, password: &str, database: &str) -> String {
    let url = database_url();
    let rest = url.split_once("://").map_or(url.as_str(), |(_, rest)| rest);
    let host = rest.split('/').next().unwrap_or_default();
    let host = host.rsplit_once('@').map_or(host, |(_, host)| host);
    let query = rest.split_once('?').map(|(_, query)| query).unwrap_or_default();
    format!("postgres://{user}:{password}@{host}/{database}?{query}")
}

/// The storage role's URL to [`DATABASE`], as `EACHFORM_STORAGE_DATABASE_URL`.
pub fn url() -> String {
    url_for(ROLE, PASSWORD, DATABASE)
}

pub async fn connect(url: &str) -> PgConnection {
    let options = PgConnectOptions::from_str(url).unwrap();
    PgConnection::connect_with(&options).await.unwrap()
}

pub async fn run(connection: &mut PgConnection, sql: String) {
    sqlx::raw_sql(AssertSqlSafe(sql))
        .execute(&mut *connection)
        .await
        .unwrap();
}

async fn superuser() -> PgConnection {
    let user = std::env::var("POSTGRES_SUPERUSER").unwrap_or_else(|_| "postgres".to_owned());
    let password = std::env::var("POSTGRES_SUPERUSER_PASSWORD").unwrap_or_else(|_| "postgres".to_owned());
    connect(&url_for(&user, &password, "postgres")).await
}

/// The administrator's part: the storage role, created once for the cluster.
pub async fn ensure_role() {
    let mut admin = superuser().await;
    run(&mut admin, format!("SELECT pg_advisory_lock({LOCK})")).await;
    let exists: bool = sqlx::query_scalar("SELECT EXISTS (SELECT FROM pg_roles WHERE rolname = $1)")
        .bind(ROLE)
        .fetch_one(&mut admin)
        .await
        .unwrap();
    if !exists {
        run(&mut admin, app::eachform::storage::create_role_sql(ROLE, PASSWORD)).await;
    }
    run(&mut admin, format!("SELECT pg_advisory_unlock({LOCK})")).await;
}

/// The role, [`DATABASE`] with the table, and the grants: what the storage tests read and
/// write through. Idempotent and safe to race.
pub async fn prepare() {
    prepare_database(DATABASE).await;
}

/// The role, `database` (owned by the control test role) with the table, and the grants.
/// Idempotent and safe to race.
pub async fn prepare_database(database: &str) {
    ensure_role().await;
    let mut admin = superuser().await;
    run(&mut admin, format!("SELECT pg_advisory_lock({LOCK})")).await;
    let exists: bool = sqlx::query_scalar("SELECT EXISTS (SELECT FROM pg_database WHERE datname = $1)")
        .bind(database)
        .fetch_one(&mut admin)
        .await
        .unwrap();
    if !exists {
        run(
            &mut admin,
            format!("CREATE DATABASE {database} OWNER eachform_control_test"),
        )
        .await;
        run(&mut admin, format!("REVOKE ALL ON DATABASE {database} FROM PUBLIC")).await;
    }
    run(&mut admin, format!("SELECT pg_advisory_unlock({LOCK})")).await;

    let mut owner = owner(database).await;
    run(&mut owner, format!("SELECT pg_advisory_lock({LOCK})")).await;
    run(&mut owner, postgres_storage_sql(DEFAULT_SCHEMA, DEFAULT_TABLE).unwrap()).await;
    grant(&mut owner, database).await;
    run(&mut owner, format!("SELECT pg_advisory_unlock({LOCK})")).await;
}

/// Drops `database`, closing what is still connected to it (a test's own storage pool).
pub async fn drop_database(database: &str) {
    let mut admin = superuser().await;
    run(&mut admin, format!("DROP DATABASE IF EXISTS {database} WITH (FORCE)")).await;
}

/// A login as the control test role (the table's owner) to `database`, outside any test
/// transaction, so what it runs commits.
pub async fn owner(database: &str) -> PgConnection {
    let control = database_url();
    let rest = control.split_once("://").map_or(control.as_str(), |(_, rest)| rest);
    let userinfo = rest.split('@').next().unwrap_or_default();
    let (user, password) = userinfo.split_once(':').unwrap_or((userinfo, ""));
    connect(&url_for(user, password, database)).await
}

/// `console:setup`'s grants to the storage role in `database`, committed.
pub async fn grant(owner: &mut PgConnection, database: &str) {
    for grant in app::eachform::storage::grant_statements(ROLE, database) {
        run(owner, grant).await;
    }
}

/// Every key the storage role sees under `prefix`, through its own login.
pub async fn keys(prefix: &str) -> Vec<String> {
    let mut storage = connect(&url()).await;
    sqlx::query_scalar("SELECT key FROM eachform.feature_storage WHERE starts_with(key, $1) ORDER BY key")
        .bind(prefix)
        .fetch_all(&mut storage)
        .await
        .unwrap()
}
