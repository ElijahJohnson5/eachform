use laravel::db::{self, AnyTransaction};

// E3-b (ADR-0029): Studio turns with browser-made ids. A model turn is registered `running` with a
// two-minute lease the host relay renews while it streams; it ends `saved` (once: the turn id is
// the save's idempotency key) or `failed` (stopped, or its lease ran out). A direct edit or an
// undo is a turn of kind `edit`, saved at once. A saved turn keeps the operation batches it
// applied, the batches that undo it and its changelog lines, so Undo needs no model. Conversation
// messages gain the id of the turn that stored them and the `edit` kind. Forward-only.
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .create("studio_authoring_turns", |table| {
            table.id();
            table
                .foreign_uuid("conversation_id")
                .references("studio_conversations")
                .no_action_on_delete();
            table.uuid("turn_id");
            table.string("kind").length(8);
            table.string("status").length(8);
            table.string("failure").length(24).nullable();
            table.timestamp("lease_expires_at").nullable();
            table.big_integer("conversation_version").nullable();
            table.big_integer("draft_version").nullable();
            table.jsonb("batches");
            table.jsonb("inverse").nullable();
            table.jsonb("changes");
            table.uuid("undoes").nullable();
            table.timestamps();

            table.unique(["conversation_id", "turn_id"]);
        })
        .await?;
    db::query!(
        tx,
        "ALTER TABLE studio_authoring_turns
            ADD CONSTRAINT studio_authoring_turn_kind CHECK (kind IN ('model', 'edit')),
            ADD CONSTRAINT studio_authoring_turn_status CHECK (status IN ('running', 'saved', 'failed')),
            ADD CONSTRAINT studio_authoring_turn_saved CHECK ((status = 'saved') = (conversation_version IS NOT NULL)),
            ADD CONSTRAINT studio_authoring_turn_failed CHECK ((status = 'failed') = (failure IS NOT NULL)),
            ADD CONSTRAINT studio_authoring_turn_lease CHECK (status <> 'running' OR lease_expires_at IS NOT NULL),
            ADD CONSTRAINT studio_authoring_turn_batches CHECK (jsonb_typeof(batches) = 'array'),
            ADD CONSTRAINT studio_authoring_turn_inverse CHECK (inverse IS NULL OR jsonb_typeof(inverse) = 'array'),
            ADD CONSTRAINT studio_authoring_turn_changes CHECK (jsonb_typeof(changes) = 'array')"
    )
    .statement()
    .await?;

    db::query!(
        tx,
        "ALTER TABLE studio_conversation_turns
            ADD COLUMN turn_id uuid,
            DROP CONSTRAINT studio_conversation_turn_kind,
            ADD CONSTRAINT studio_conversation_turn_kind
                CHECK (kind IN ('message', 'clarification', 'draft', 'unsupported', 'invalid', 'edit'))"
    )
    .statement()
    .await?;
    // Edits are not requests: a conversation's version may now exceed its requests.
    Ok(())
}
