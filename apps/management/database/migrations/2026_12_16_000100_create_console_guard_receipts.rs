use laravel::db::{self, AnyTransaction};

// DF-7c (plan D4): when a guard fleet evaluates the Console's own `publication.approve` or
// `installation.install`, the allowed decision's receipt is stored with the write it allowed
// (ADR-0021), in the same transaction. One row per receipt: a receipt authorizes at most one
// write. Forward-only.
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .create("console_guard_receipts", |table| {
            table.id();
            table.string("receipt_sha256").length(64).unique();
            table.foreign_uuid("organization_id").constrained().no_action_on_delete();
            table.foreign_id("user_id").references("users").no_action_on_delete();
            table.string("hook").length(64);
            table.string("subject").length(200);
            table.string("member").length(32);
            table.string("trace_id").length(32);
            table.string("request_sha256").length(64);
            table.text("receipt");
            table.timestamps();
        })
        .await?;
    db::query!(
        tx,
        "ALTER TABLE console_guard_receipts
            ADD CONSTRAINT console_guard_receipt_hook CHECK (hook IN ('publication.approve', 'installation.install'))"
    )
    .statement()
    .await?;
    Ok(())
}
