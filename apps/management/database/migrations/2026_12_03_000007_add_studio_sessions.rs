use laravel::db::{self, AnyTransaction};

pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .alter("external_tenants", |table| {
            table.boolean("studio_enabled").default(false);
        })
        .await?;

    db::query!(
        tx,
        "ALTER TABLE credentials DROP CONSTRAINT credentials_kind_scope_check"
    )
    .statement()
    .await?;
    db::query!(
        tx,
        "ALTER TABLE credentials ADD CONSTRAINT credentials_kind_scope_check CHECK (
            (kind = 'user_token' AND user_id IS NOT NULL AND organization_id IS NOT NULL AND environment_id IS NULL)
            OR (kind IN ('runtime', 'studio_broker') AND user_id IS NULL AND organization_id IS NOT NULL AND environment_id IS NOT NULL)
            OR (kind = 'build_worker' AND user_id IS NULL AND organization_id IS NULL AND environment_id IS NULL)
        )"
    )
    .statement()
    .await?;

    tx.schema()
        .create("studio_sessions", |table| {
            table.char("token_hash").length(64).primary();
            table.char("nonce_hash").length(64);
            table
                .foreign_uuid("broker_id")
                .references("credentials")
                .no_action_on_delete();
            table
                .foreign_uuid("organization_id")
                .constrained()
                .no_action_on_delete();
            table.foreign_uuid("application_id").constrained().no_action_on_delete();
            table.foreign_uuid("environment_id").constrained().no_action_on_delete();
            table
                .foreign_uuid("tenant_id")
                .references("external_tenants")
                .no_action_on_delete();
            table.string("actor_id").length(128);
            table.string("audience").length(32);
            table.string("scope").length(32);
            table.timestamp("issued_at");
            table.timestamp("expires_at");
            table.timestamp("consumed_at").nullable();
            table.timestamp("revoked_at").nullable();
            table.unique(["broker_id", "nonce_hash"]);
            table.index(["tenant_id"]);
        })
        .await?;

    Ok(())
}
