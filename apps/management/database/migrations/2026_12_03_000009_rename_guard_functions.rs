use laravel::db::{self, AnyTransaction};

// Triggers reference their functions by OID, so renaming keeps every trigger in place.
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    db::query!(tx, "ALTER FUNCTION adaptive_refuse_change() RENAME TO eachform_refuse_change")
        .statement()
        .await?;
    db::query!(tx, "ALTER FUNCTION adaptive_artifact_guard() RENAME TO eachform_artifact_guard")
        .statement()
        .await?;
    Ok(())
}
