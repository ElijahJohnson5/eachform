use laravel::db::{self, AnyTransaction};

// M4 slice 3 (ADR-0025): a conversation may start from a revision the tenant published from an
// earlier Studio conversation. It records the lineage it started from: the draft build
// (`studio_candidates`) that produced the installed artifact and the digest of the saved plan
// that build was made from. Both are NULL for a provider revision (the host's own plans) and set
// together otherwise. Forward-only.
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    db::query!(
        tx,
        "ALTER TABLE studio_conversations
            ADD COLUMN base_candidate_id uuid REFERENCES studio_candidates (id),
            ADD COLUMN base_plan_digest varchar(71),
            ADD CONSTRAINT studio_conversation_base_lineage
                CHECK ((base_candidate_id IS NULL) = (base_plan_digest IS NULL))"
    )
    .statement()
    .await?;
    Ok(())
}
