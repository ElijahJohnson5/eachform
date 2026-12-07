//! Feature storage of the Console's own features (plan §5.3 condition 1): the storage role that
//! `console:setup` grants reads and writes `eachform.feature_storage` and nothing else, and a
//! setup user without `CREATEROLE` gets told what an administrator runs.
#![allow(clippy::unwrap_used)]

mod support;

use laravel::db;
use laravel::db::sqlx::{self, AssertSqlSafe};
use laravel::testing::prelude::*;
use serde_json::Value;
use support::storage::{self, PASSWORD, ROLE};

fn with_storage() -> Application {
    app::testing::configure()
        .with_envs([("EACHFORM_STORAGE_DATABASE_URL", storage::url())])
        .create()
}

fn without_a_role() -> Application {
    app::testing::configure()
        .with_envs([(
            "EACHFORM_STORAGE_DATABASE_URL",
            storage::url_for("eachform_storage_nobody", "secret", storage::DATABASE),
        )])
        .create()
}

fn result(output: &str) -> Value {
    output.lines().find_map(|line| serde_json::from_str(line).ok()).unwrap()
}

async fn privilege(sql: &str) -> bool {
    db::default_connection()
        .unwrap()
        .query(AssertSqlSafe(sql.to_owned()))
        .scalar::<bool>()
        .await
        .unwrap()
        == Some(true)
}

#[laravel::test(app = with_storage)]
async fn setup_grants_the_storage_role_its_table_and_nothing_else(app: Application) {
    storage::ensure_role().await;
    let output = app
        .command("console:setup --owner console-owner@example.test --json")
        .await;
    output.assert_successful();
    let storage = &result(output.output())["storage"];
    assert_eq!(storage["role"], ROLE);
    assert_eq!(storage["created"], false, "an administrator made it");
    assert_eq!(storage["password"], Value::Null);

    // In the setup's own transaction: the table, the schema's USAGE and CONNECT, and no more.
    let on_table =
        format!("SELECT has_table_privilege('{ROLE}', 'eachform.feature_storage', 'SELECT, INSERT, UPDATE, DELETE')");
    assert!(privilege(&on_table).await);
    for extra in ["TRUNCATE", "REFERENCES", "TRIGGER"] {
        let sql = format!("SELECT has_table_privilege('{ROLE}', 'eachform.feature_storage', '{extra}')");
        assert!(!privilege(&sql).await, "{extra}");
    }
    assert!(privilege(&format!("SELECT has_schema_privilege('{ROLE}', 'eachform', 'USAGE')")).await);
    assert!(!privilege(&format!("SELECT has_schema_privilege('{ROLE}', 'eachform', 'CREATE')")).await);
    assert!(
        privilege(&format!(
            "SELECT has_database_privilege('{ROLE}', current_database(), 'CONNECT')"
        ))
        .await
    );
    assert!(
        !privilege(&format!(
            "SELECT has_database_privilege('{ROLE}', current_database(), 'CREATE')"
        ))
        .await
    );
    let reachable = db::default_connection().unwrap().query(AssertSqlSafe(format!(
        "SELECT count(*) FROM pg_tables WHERE schemaname = 'public' AND has_table_privilege('{ROLE}', format('%I.%I', schemaname, tablename), 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')"
    ))).scalar::<i64>()
    .await
    .unwrap();
    assert_eq!(reachable, Some(0), "no control table is reachable");

    // Again: nothing changes, nothing fails.
    app.command("console:setup --owner console-owner@example.test --json")
        .await
        .assert_successful();
}

#[laravel::test(app = without_a_role)]
async fn without_createrole_setup_says_what_an_administrator_runs(app: Application) {
    let output = app
        .command("console:setup --owner console-owner@example.test --json")
        .await;
    output.assert_failed();
    let text = output.output();
    let why = result(text)["storage"]["error"].as_str().unwrap().to_owned();
    assert!(why.contains("lacks CREATEROLE"), "{why}");
    assert!(why.contains("CREATE ROLE \"eachform_storage_nobody\" LOGIN"), "{why}");
    // The other steps ran: the runtime credential was minted.
    assert!(
        result(text)["runtimeToken"]
            .as_str()
            .is_some_and(|token| token.starts_with("efm_r_"))
    );
}

/// The spike's checks (spike.md item 6), now on the Console's own grants, from a login as the
/// storage role into a control database (this test's copy).
#[laravel::test]
async fn the_storage_role_cannot_touch_control_tables(_app: Application) {
    storage::ensure_role().await;
    // The test's own transaction commits nothing, so the grants go in through the owner's login.
    let database = db::query!("SELECT current_database()::text")
        .scalar::<String>()
        .await
        .unwrap()
        .unwrap();
    storage::grant(&mut storage::owner(&database).await, &database).await;
    let mut login = storage::connect(&storage::url_for(ROLE, PASSWORD, &database)).await;
    let role: String = sqlx::query_scalar("SELECT current_user::text")
        .fetch_one(&mut login)
        .await
        .unwrap();
    assert_eq!(role, ROLE);

    let key = format!("eachform/v1/console/test/{}/probe/r/1", laravel::str::uuid());
    sqlx::query("INSERT INTO eachform.feature_storage (key, value, version) VALUES ($1, $2, 1)")
        .bind(&key)
        .bind(b"{}".to_vec())
        .execute(&mut login)
        .await
        .unwrap();
    let version: i64 = sqlx::query_scalar("SELECT version FROM eachform.feature_storage WHERE key = $1 FOR UPDATE")
        .bind(&key)
        .fetch_one(&mut login)
        .await
        .unwrap();
    assert_eq!(version, 1);
    sqlx::query("UPDATE eachform.feature_storage SET version = 2 WHERE key = $1")
        .bind(&key)
        .execute(&mut login)
        .await
        .unwrap();
    let deleted = sqlx::query("DELETE FROM eachform.feature_storage WHERE key = $1")
        .bind(&key)
        .execute(&mut login)
        .await
        .unwrap();
    assert_eq!(deleted.rows_affected(), 1);

    for refused in [
        "SELECT count(*) FROM public.users",
        "SELECT count(*) FROM public.credentials",
        "UPDATE public.organizations SET name = name",
        "CREATE TABLE eachform.probe (x int)",
        "CREATE TABLE public.probe (x int)",
        "SET ROLE eachform_control_test",
    ] {
        let error = sqlx::raw_sql(AssertSqlSafe(refused.to_owned()))
            .execute(&mut login)
            .await
            .unwrap_err()
            .to_string();
        assert!(error.contains("permission denied"), "{refused}: {error}");
    }
}
