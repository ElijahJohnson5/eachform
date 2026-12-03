use laravel::db::{self, AnyTransaction};

/// Security review P3X-6: a build's upload quota is reserved with one conditional `UPDATE` of
/// these counters before a blob is written, so parallel uploads under one lease cannot all pass
/// the check. Counters of existing runs start at what they already uploaded.
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .alter("build_runs", |table| {
            table.big_integer("upload_count").default(0);
            table.big_integer("upload_bytes").default(0);
        })
        .await?;

    db::query!(
        tx,
        "UPDATE build_runs SET
            upload_count = (SELECT count(*) FROM build_run_blobs b WHERE b.build_run_id = build_runs.id),
            upload_bytes = (SELECT coalesce(sum(size), 0) FROM build_run_blobs b WHERE b.build_run_id = build_runs.id)"
    )
    .statement()
    .await?;
    Ok(())
}
