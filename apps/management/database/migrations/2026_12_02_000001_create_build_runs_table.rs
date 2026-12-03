use laravel::db::AnyTransaction;

pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .create("build_runs", |table| {
            table.uuid("id").primary();
            table.foreign_uuid("application_id").constrained().cascade_on_delete();
            table.string("status").length(32).default("queued");
            table.big_integer("attempts").default(0);
            table.text("error").nullable();
            table.timestamps();
        })
        .await
}
