use laravel::db::{self, AnyTransaction};

// DF-7c (plan D5): internal notes on a feature, added by the organization's own features through
// `features.addNote`. One note per (organization, idempotency key): the action's run is one
// transaction keyed on the attempt, so a retry after an unknown outcome finds the note it made
// instead of adding a second one. Forward-only.
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .create("feature_notes", |table| {
            table.uuid("id").primary();
            table.foreign_uuid("organization_id").constrained().no_action_on_delete();
            table.foreign_uuid("feature_id").constrained().no_action_on_delete();
            table.foreign_id("author_id").references("users").no_action_on_delete();
            table.text("body");
            table.string("idempotency_key").length(32);
            table.string("trace_id").length(32);
            table.timestamps();

            table.unique(["organization_id", "idempotency_key"]);
            table.index(["feature_id", "created_at"]);
        })
        .await?;
    db::query!(
        tx,
        "ALTER TABLE feature_notes
            ADD CONSTRAINT feature_note_body CHECK (char_length(body) BETWEEN 1 AND 2000),
            ADD CONSTRAINT feature_note_key CHECK (idempotency_key ~ '^[0-9a-f]{{32}}$')"
    )
    .statement()
    .await?;
    Ok(())
}
