use laravel::db::AnyTransaction;

// ADR-0017: record operations granted per collection, carried into the signed snapshot. Existing
// installations get none, which is what their snapshots already meant (absent = no operations).
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .alter("installations", |table| {
            table.jsonb("collection_operations").default("{}");
        })
        .await
}
