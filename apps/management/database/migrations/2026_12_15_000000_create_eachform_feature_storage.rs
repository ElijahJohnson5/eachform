use eachform_server::storage::{DEFAULT_SCHEMA, DEFAULT_TABLE, postgres_storage_sql};
use laravel::db::AnyTransaction;
use laravel::db::sqlx::AssertSqlSafe;

// Feature records of the Console's own features (plan §4.1, §5.3): `eachform.feature_storage`,
// exactly the SDK's DDL (the TS adapter's layout). The schema and table need nothing the
// migration role lacks (D7); the `eachform_storage` role that uses them is console:setup's,
// because creating a role needs CREATEROLE.
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    let sql = postgres_storage_sql(DEFAULT_SCHEMA, DEFAULT_TABLE).map_err(|error| laravel::Error::msg(error.to_string()))?;
    // One statement per query: a prepared statement holds one command.
    for statement in sql.split(";\n").map(str::trim).filter(|s| !s.is_empty()) {
        tx.query(AssertSqlSafe(statement.to_owned())).statement().await?;
    }
    Ok(())
}
