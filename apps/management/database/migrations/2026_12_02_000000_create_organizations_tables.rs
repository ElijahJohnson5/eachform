use laravel::db::AnyTransaction;

pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .create("organizations", |table| {
            table.uuid("id").primary();
            table.string("name");
            table.string("slug").unique();
            table.timestamps();
        })
        .await?;

    tx.schema()
        .create("memberships", |table| {
            table.id();
            table.foreign_uuid("organization_id").constrained().cascade_on_delete();
            table.foreign_id("user_id").constrained().cascade_on_delete();
            table.string("role").length(32);
            table.timestamps();

            table.unique(["organization_id", "user_id"]);
        })
        .await?;

    tx.schema()
        .create("applications", |table| {
            table.uuid("id").primary();
            // NO ACTION rather than RESTRICT: Postgres reports RESTRICT as SQLSTATE 23001, which
            // `db::is_foreign_key_violation` (23503 only) does not recognise...
            table.foreign_uuid("organization_id").constrained().no_action_on_delete();
            table.string("name");
            table.string("slug");
            table.timestamps();

            table.unique(["organization_id", "slug"]);
        })
        .await
}
