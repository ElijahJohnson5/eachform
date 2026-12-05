use laravel::db::{self, AnyTransaction};

// E1-a (ADR-0027): the capability catalogs a host exported, per environment and digest. Studio
// conversations, candidates and offers already pin a catalog digest; change facts need the
// catalog's content (the roles a page surface admits) to say whether an audience stays within
// its surface. A catalog names the contract it was derived from, which must be one of the
// environment's registered contracts (enforced by the composite foreign key). Immutable rows.
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .create("catalog_snapshots", |table| {
            table.uuid("id").primary();
            table.foreign_uuid("environment_id").constrained().no_action_on_delete();
            table.string("digest").length(71);
            table.string("contract_digest").length(71);
            table.jsonb("catalog");
            table.foreign_id("registered_by").nullable().references("users").null_on_delete();
            table.timestamps();

            table.unique(["environment_id", "digest"]);
        })
        .await?;
    db::query!(
        tx,
        "ALTER TABLE catalog_snapshots
            ADD CONSTRAINT catalog_snapshot_contract_fk
                FOREIGN KEY (environment_id, contract_digest)
                REFERENCES contract_snapshots (environment_id, digest)"
    )
    .statement()
    .await?;
    Ok(())
}
