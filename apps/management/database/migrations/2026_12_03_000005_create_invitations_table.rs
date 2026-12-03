use laravel::db::AnyTransaction;

/// Security review P3X-1: owners invite people instead of creating their accounts. Only the
/// SHA-256 of an invitation's token is stored; the membership is created when it is accepted.
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .create("invitations", |table| {
            table.uuid("id").primary();
            table.foreign_uuid("organization_id").constrained().cascade_on_delete();
            table.string("email");
            table.string("role").length(32);
            table.char("token_hash").length(64).unique();
            table.foreign_id("invited_by").nullable().references("users").null_on_delete();
            table.timestamp("expires_at");
            table.timestamp("accepted_at").nullable();
            table.foreign_id("accepted_by").nullable().references("users").null_on_delete();
            table.timestamp("revoked_at").nullable();
            table.timestamps();

            table.index(["organization_id", "email"]);
        })
        .await
}
