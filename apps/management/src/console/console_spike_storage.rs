//! `eachform:console-spike-storage` (DF-1 spike, plan §5.3 condition 1): proves that management
//! can run a second database pool beside Laravel Rust's own, under a Postgres role that may use
//! only `eachform.feature_storage` (the TS Postgres adapter's exact layout). The pool is the
//! `feature_storage` connection, registered when `EACHFORM_STORAGE_DATABASE_URL` is set
//! (`config/database.rs`). Development only; no storage implementation (that is DF-5).

use laravel::console::{Console, command};
use laravel::db;

use crate::config::database::FEATURE_STORAGE;

/// Probe the feature-storage pool (DF-1 spike, plan §5.3 condition 1): it reads and writes
/// `eachform.feature_storage` under its own role and is refused everything else. Exits 1 when
/// any expectation does not hold.
#[command("eachform:console-spike-storage")]
pub async fn console_spike_storage(console: &mut Console) -> laravel::Result<u8> {
    let control = db::default_connection()?;
    let storage = db::connection(FEATURE_STORAGE)?;
    let control_role = db::query!(control, "SELECT current_user::text")
        .scalar::<String>()
        .await?;
    let storage_role = db::query!(storage, "SELECT current_user::text")
        .scalar::<String>()
        .await?;
    console.line(format!(
        "control pool role: {control_role:?}; storage pool role: {storage_role:?}"
    ));

    let key = "eachform/v1/console/development/df1-probe/console-release-checklist/notes/r/1";
    let value = br#"{"text":"probe"}"#.to_vec();
    let mut held = Vec::new();
    held.push((
        "different roles",
        control_role.is_some() && storage_role.is_some() && control_role != storage_role,
    ));
    let written = db::query!(
        storage,
        "INSERT INTO eachform.feature_storage (key, value, version) VALUES ({key}, {value}, 1) ON CONFLICT (key) DO UPDATE SET version = eachform.feature_storage.version + 1"
    )
    .statement()
    .await;
    held.push(("storage writes eachform.feature_storage", written.is_ok()));
    let read = db::query!(
        storage,
        "SELECT version FROM eachform.feature_storage WHERE key = {key}"
    )
    .scalar::<i64>()
    .await;
    held.push(("storage reads it back", matches!(read, Ok(Some(_)))));
    let deleted = db::query!(storage, "DELETE FROM eachform.feature_storage WHERE key = {key}")
        .delete()
        .await;
    held.push(("storage deletes it", deleted.is_ok_and(|rows| rows == 1)));
    let users = db::query!(storage, "SELECT count(*) FROM public.users")
        .scalar::<i64>()
        .await;
    held.push(("storage cannot read control tables", denied(console, users.err())));
    let created = db::query!(storage, "CREATE TABLE eachform.df1_probe (x int)")
        .statement()
        .await;
    held.push(("storage cannot create tables", denied(console, created.err())));
    let escalated = db::query!(storage, "SET ROLE eachform_control_test").statement().await;
    held.push((
        "storage cannot become the control role",
        denied(console, escalated.err()),
    ));
    let control_users = db::query!(control, "SELECT count(*) FROM users").scalar::<i64>().await;
    held.push(("the control pool still works beside it", control_users.is_ok()));

    let mut failed = 0;
    for (what, ok) in held {
        console.line(format!("{} {what}", if ok { "held:" } else { "DID NOT HOLD:" }));
        failed += u8::from(!ok);
    }
    Ok(u8::from(failed > 0))
}

/// Whether `error` is Postgres refusing a privilege (not, say, a lost connection).
fn denied(console: &mut Console, error: Option<laravel::Error>) -> bool {
    let Some(error) = error else {
        return false;
    };
    let message = error.to_string();
    console.line(format!("  refused: {}", message.lines().next().unwrap_or_default()));
    message.contains("permission denied")
}
