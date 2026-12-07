//! Feature storage of the Console's own features (plan §4.1, §5.3 condition 1): the SDK's
//! `PostgresStorage` in `eachform.feature_storage`, the TS adapter's exact layout, on a pool of
//! its own under the `eachform_storage` role. That role may connect, use the `eachform` schema
//! and read and write that one table, nothing else, so a bug in feature storage cannot touch
//! the control plane's tables.
//!
//! The pool is a plain sqlx pool (Laravel re-exports sqlx as `laravel::db::sqlx`), built from
//! `EACHFORM_STORAGE_DATABASE_URL` only when features are on, and lazily: nothing connects until
//! a feature reads or writes a record. It speaks the same sqlx and TLS backend as Laravel's own
//! pool, so it gets the same TLS (TLS 1.3, which the server enforces; the X25519-only gap of
//! that backend is `docs/phase1/pq-tls.md`'s, not a new one) from the same URL parameters
//! (`sslmode=verify-full&sslrootcert=…`).
//!
//! The table comes from a default migration (D7: a table needs no new privilege). The role does
//! not: creating it needs `CREATEROLE`, so `console:setup` does it ([`create_role_sql`],
//! [`grant_statements`]).

use std::str::FromStr;
use std::time::Duration;

use eachform_server::storage::{DEFAULT_SCHEMA, DEFAULT_TABLE, PostgresStorage};
use laravel::db::sqlx::postgres::{PgConnectOptions, PgPoolOptions};

/// The storage role's name when `EACHFORM_STORAGE_DATABASE_URL` does not name one.
pub const ROLE: &str = "eachform_storage";

/// Feature storage needs few connections: a commit holds one for one short transaction.
const MAX_CONNECTIONS: u32 = 5;
const ACQUIRE_TIMEOUT: Duration = Duration::from_secs(5);

/// The parts of a storage URL `console:setup` needs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StorageLogin {
    pub role: String,
    pub password: Option<String>,
}

/// Parses `url` without echoing it (it holds a password).
fn options(url: &str) -> Result<PgConnectOptions, String> {
    PgConnectOptions::from_str(url)
        .map_err(|_| "EACHFORM_STORAGE_DATABASE_URL is not a valid postgres:// URL".to_owned())
}

/// The SDK's storage on a lazy pool for `url`. Nothing connects here.
///
/// # Errors
///
/// The URL does not parse, or its user is not a plain role name.
pub fn connect(url: &str) -> Result<PostgresStorage, String> {
    let options = options(url)?;
    if !is_role_name(options.get_username()) {
        return Err("EACHFORM_STORAGE_DATABASE_URL must name its own database role (e.g. eachform_storage)".to_owned());
    }
    let pool = PgPoolOptions::new()
        .max_connections(MAX_CONNECTIONS)
        .acquire_timeout(ACQUIRE_TIMEOUT)
        .connect_lazy_with(options);
    Ok(PostgresStorage::new(pool))
}

/// The role and password a storage URL names; [`ROLE`] without one.
///
/// # Errors
///
/// The URL does not parse, or its user is not a plain role name.
pub fn login(url: Option<&str>) -> Result<StorageLogin, String> {
    let Some(url) = url.filter(|url| !url.trim().is_empty()) else {
        return Ok(StorageLogin {
            role: ROLE.to_owned(),
            password: None,
        });
    };
    let options = options(url)?;
    let role = options.get_username().to_owned();
    if !is_role_name(&role) {
        return Err(format!(
            "EACHFORM_STORAGE_DATABASE_URL names the user `{role}`; use a plain role name such as {ROLE}"
        ));
    }
    let password = url::password(url);
    Ok(StorageLogin { role, password })
}

/// `^[a-z_][a-z0-9_]{0,62}$`: a role name that needs no quoting rules beyond double quotes.
pub fn is_role_name(name: &str) -> bool {
    let mut bytes = name.bytes();
    matches!(bytes.next(), Some(b'a'..=b'z' | b'_'))
        && name.len() <= 63
        && bytes.all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'_'))
}

/// `"name"`, with embedded double quotes doubled.
fn identifier(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

/// `'text'`, with embedded single quotes doubled (`standard_conforming_strings` is on).
fn literal(text: &str) -> String {
    format!("'{}'", text.replace('\'', "''"))
}

fn table() -> String {
    format!("{}.{}", identifier(DEFAULT_SCHEMA), identifier(DEFAULT_TABLE))
}

/// The storage role: it logs in and nothing more (no superuser, databases, roles, replication,
/// row-level security bypass or inherited privileges).
pub fn create_role_sql(role: &str, password: &str) -> String {
    format!(
        "CREATE ROLE {} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD {}",
        identifier(role),
        literal(password)
    )
}

/// The storage role's grants in `database`: connect, use the `eachform` schema, and read and
/// write `eachform.feature_storage`. `PUBLIC` keeps nothing on the schema or the table.
/// Idempotent; run by the table's owner.
pub fn grant_statements(role: &str, database: &str) -> Vec<String> {
    let (role, schema, table) = (identifier(role), identifier(DEFAULT_SCHEMA), table());
    vec![
        format!("REVOKE ALL ON SCHEMA {schema} FROM PUBLIC"),
        format!("REVOKE ALL ON {table} FROM PUBLIC"),
        format!("GRANT CONNECT ON DATABASE {} TO {role}", identifier(database)),
        format!("GRANT USAGE ON SCHEMA {schema} TO {role}"),
        format!("GRANT SELECT, INSERT, UPDATE, DELETE ON {table} TO {role}"),
    ]
}

/// The password of a `postgres://user:password@…` URL, percent-decoded.
mod url {
    pub(super) fn password(url: &str) -> Option<String> {
        let rest = url.split_once("://")?.1;
        let authority = rest.split(['/', '?', '#']).next()?;
        let userinfo = authority.rsplit_once('@')?.0;
        let password = userinfo.split_once(':')?.1;
        (!password.is_empty()).then(|| decode(password))
    }

    fn decode(text: &str) -> String {
        let bytes = text.as_bytes();
        let mut out = Vec::with_capacity(bytes.len());
        let mut i = 0;
        while i < bytes.len() {
            let hex = bytes
                .get(i + 1..i + 3)
                .and_then(|pair| std::str::from_utf8(pair).ok())
                .and_then(|pair| u8::from_str_radix(pair, 16).ok());
            match (bytes[i], hex) {
                (b'%', Some(byte)) => {
                    out.push(byte);
                    i += 3;
                }
                (byte, _) => {
                    out.push(byte);
                    i += 1;
                }
            }
        }
        String::from_utf8_lossy(&out).into_owned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_storage_url_names_its_role_and_password() {
        let parsed = login(Some(
            "postgres://eachform_storage:p%40ss@127.0.0.1:54320/control?sslmode=verify-full",
        ))
        .unwrap();
        assert_eq!(parsed.role, "eachform_storage");
        assert_eq!(parsed.password.as_deref(), Some("p@ss"));
        assert_eq!(login(None).unwrap().role, ROLE);
        assert!(login(Some("postgres://Bad-Name@localhost/x")).is_err());
        assert!(login(Some("not a url")).unwrap_err().contains("not a valid"));
    }

    #[test]
    fn role_sql_quotes_what_it_embeds() {
        assert_eq!(
            create_role_sql("eachform_storage", "it's"),
            "CREATE ROLE \"eachform_storage\" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD 'it''s'"
        );
        let grants = grant_statements("eachform_storage", "odd\"db");
        assert!(grants.contains(&"GRANT CONNECT ON DATABASE \"odd\"\"db\" TO \"eachform_storage\"".to_owned()));
        assert!(
            grants.contains(
                &"GRANT SELECT, INSERT, UPDATE, DELETE ON \"eachform\".\"feature_storage\" TO \"eachform_storage\""
                    .to_owned()
            )
        );
    }
}
