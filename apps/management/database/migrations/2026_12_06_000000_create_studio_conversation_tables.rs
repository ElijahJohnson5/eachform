use laravel::db::{self, AnyTransaction};

// M4 slice 1 (ADR-0023): Studio authoring conversations. A conversation belongs to one tenant of one
// environment and refines one installed feature from a pinned base revision; its turns are
// append-only, and every valid draft it produced is kept (append-only, one row per draft version).
// Drafts here are proposals only: nothing in these tables is built, signed or installed.
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .create("studio_conversations", |table| {
            table.uuid("id").primary();
            table.uuid("environment_id");
            table.uuid("tenant_id");
            table.foreign_uuid("feature_id").constrained().no_action_on_delete();
            table.foreign_uuid("base_artifact_id").references("artifacts").no_action_on_delete();
            table.string("base_version").length(64);
            table.string("base_artifact_digest").length(71);
            table.string("base_manifest_digest").length(71);
            table.string("catalog_digest").length(71);
            table.string("contract_digest").length(71);
            table.string("tenant_actor_id").length(128);
            table.big_integer("version").default(0);
            table.string("state").length(16);
            table.big_integer("author_turns").default(0);
            table.big_integer("draft_version").default(0);
            table.timestamps();

            table.index(["environment_id", "tenant_id", "created_at"]);
        })
        .await?;
    db::query!(
        tx,
        "ALTER TABLE studio_conversations
            ADD CONSTRAINT studio_conversation_tenant_fk
                FOREIGN KEY (environment_id, tenant_id) REFERENCES external_tenants (environment_id, id),
            ADD CONSTRAINT studio_conversation_state CHECK (state IN ('open', 'clarifying', 'previewing')),
            ADD CONSTRAINT studio_conversation_counts
                CHECK (version >= 0 AND author_turns >= 0 AND draft_version >= 0 AND author_turns <= version),
            ADD CONSTRAINT studio_conversation_actor CHECK (char_length(tenant_actor_id) > 0)"
    )
    .statement()
    .await?;

    tx.schema()
        .create("studio_conversation_turns", |table| {
            table.id();
            table
                .foreign_uuid("conversation_id")
                .references("studio_conversations")
                .no_action_on_delete();
            table.big_integer("seq");
            table.string("author").length(8);
            table.string("kind").length(24);
            table.jsonb("body");
            table.big_integer("conversation_version");
            table.timestamps();

            table.unique(["conversation_id", "seq"]);
        })
        .await?;
    db::query!(
        tx,
        "ALTER TABLE studio_conversation_turns
            ADD CONSTRAINT studio_conversation_turn_author CHECK (author IN ('admin', 'studio')),
            ADD CONSTRAINT studio_conversation_turn_kind
                CHECK (kind IN ('message', 'clarification', 'draft', 'unsupported', 'invalid')),
            ADD CONSTRAINT studio_conversation_turn_body CHECK (jsonb_typeof(body) = 'object')"
    )
    .statement()
    .await?;

    tx.schema()
        .create("studio_conversation_drafts", |table| {
            table.id();
            table
                .foreign_uuid("conversation_id")
                .references("studio_conversations")
                .no_action_on_delete();
            table.big_integer("version");
            table.jsonb("plan");
            table.string("plan_digest").length(71);
            table.string("manifest_digest").length(71);
            table.string("brief_digest").length(71);
            table.timestamps();

            table.unique(["conversation_id", "version"]);
        })
        .await?;
    db::query!(
        tx,
        "ALTER TABLE studio_conversation_drafts
            ADD CONSTRAINT studio_conversation_draft_version CHECK (version >= 1),
            ADD CONSTRAINT studio_conversation_draft_plan CHECK (jsonb_typeof(plan) = 'object')"
    )
    .statement()
    .await?;

    Ok(())
}
