use laravel::db::{self, AnyTransaction};

/// Artifact envelopes outlive online certificates (ADR-0008): approved artifacts that are still
/// installed or retained are re-signed under each new certificate. The approval envelope on the
/// artifact stays immutable; each re-signature is a new, append-only row.
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .create("artifact_signatures", |table| {
            table.id();
            table.foreign_uuid("artifact_id").constrained().no_action_on_delete();
            table.string("envelope_digest").length(71);
            table.string("key_id").length(128);
            table.big_integer("not_after");
            table.timestamps();

            table
                .unique(["artifact_id", "envelope_digest"])
                .name("artifact_signatures_unique");
        })
        .await?;

    db::query!(
        tx,
        "CREATE TRIGGER artifact_signatures_append_only BEFORE UPDATE OR DELETE ON artifact_signatures
            FOR EACH ROW EXECUTE FUNCTION adaptive_refuse_change()"
    )
    .statement()
    .await?;

    Ok(())
}
