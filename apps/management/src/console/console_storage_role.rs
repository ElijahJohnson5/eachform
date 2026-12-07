//! `console:setup`'s storage step (plan §5.3 condition 1, D7): the `eachform_storage` role and its
//! grants on `eachform.feature_storage`, nothing else. Not a migration, because creating a role
//! needs `CREATEROLE`, which a self-hoster's database user may not have. When it lacks it, the
//! step says so and prints the one statement an administrator runs; the grants then need only
//! the table's owner, which the setup user is.

use laravel::db;
use laravel::db::sqlx::AssertSqlSafe;
use laravel::str;
use serde_json::{Value, json};

use crate::eachform::storage::{self, StorageLogin};

/// The length of a generated storage password (letters and digits, so it fits a URL as is).
const PASSWORD_LENGTH: usize = 40;

/// Creates the storage role if needed and grants it the table. `Ok(Err(why))` is something an
/// operator fixes (a missing table, no `CREATEROLE`), worded for them.
pub async fn ensure(url: Option<&str>) -> laravel::Result<Result<Value, String>> {
    let StorageLogin { role, password } = match storage::login(url) {
        Ok(login) => login,
        Err(why) => return Ok(Err(why)),
    };
    let table = db::query!("SELECT to_regclass('eachform.feature_storage') IS NOT NULL")
        .scalar::<bool>()
        .await?;
    if table != Some(true) {
        return Ok(Err(
            "eachform.feature_storage does not exist yet: run `migrate`, then console:setup again.".to_owned(),
        ));
    }
    let exists = db::query!("SELECT EXISTS (SELECT FROM pg_roles WHERE rolname = {role})")
        .scalar::<bool>()
        .await?
        == Some(true);
    let mut minted = None;
    if !exists {
        let password = match password {
            Some(password) => password,
            None => {
                let generated = str::random(PASSWORD_LENGTH);
                minted = Some(generated.clone());
                generated
            }
        };
        if !can_create_roles().await? {
            return Ok(Err(needs_admin(&role).await?));
        }
        statement(storage::create_role_sql(&role, &password)).await?;
    }
    let database = db::query!("SELECT current_database()::text")
        .scalar::<String>()
        .await?
        .unwrap_or_default();
    for grant in storage::grant_statements(&role, &database) {
        statement(grant).await?;
    }
    Ok(Ok(json!({ "role": role, "created": !exists, "password": minted })))
}

async fn statement(sql: String) -> laravel::Result<()> {
    db::default_connection()?.query(AssertSqlSafe(sql)).statement().await?;
    Ok(())
}

async fn can_create_roles() -> laravel::Result<bool> {
    Ok(
        db::query!("SELECT rolcreaterole OR rolsuper FROM pg_roles WHERE rolname = current_user")
            .scalar::<bool>()
            .await?
            == Some(true),
    )
}

async fn needs_admin(role: &str) -> laravel::Result<String> {
    let user = db::query!("SELECT current_user::text")
        .scalar::<String>()
        .await?
        .unwrap_or_default();
    Ok(format!(
        "The database user `{user}` cannot create roles (it lacks CREATEROLE), so console:setup cannot create the storage role `{role}`. \
         Ask a database administrator to run\n\n  {}\n\nwith a password of their choice, put it in EACHFORM_STORAGE_DATABASE_URL \
         (postgres://{role}:<password>@<host>/<this database>?<the TLS parameters of DATABASE_URL>), then run console:setup again: \
         it grants the role eachform.feature_storage and nothing else.",
        storage::create_role_sql(role, "<password>")
    ))
}
