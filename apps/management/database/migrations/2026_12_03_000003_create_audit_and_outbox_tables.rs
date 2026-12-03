use laravel::db::{self, AnyTransaction};

pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .create("audit_events", |table| {
            table.uuid("id").primary();
            table.foreign_uuid("organization_id").nullable().references("organizations").no_action_on_delete();
            table.foreign_uuid("application_id").nullable().references("applications").no_action_on_delete();
            table.foreign_uuid("environment_id").nullable().references("environments").no_action_on_delete();
            table.string("actor_type").length(16);
            table.string("actor_id").length(64);
            table.string("action").length(64);
            table.string("subject_type").length(64);
            table.string("subject_id").length(128);
            table.jsonb("previous").nullable();
            table.jsonb("current").nullable();
            table.text("reason").nullable();
            table.string("trace_id").length(128);
            table.timestamp("created_at");

            table.index(["organization_id", "created_at"]);
            table.index(["subject_type", "subject_id"]);
        })
        .await?;

    tx.schema()
        .create("outbox_messages", |table| {
            table.uuid("id").primary();
            table.foreign_uuid("environment_id").constrained().no_action_on_delete();
            table.string("topic").length(64);
            table.string("idempotency_key").length(128).unique();
            table.jsonb("payload");
            table.big_integer("attempts").default(0);
            table.timestamp("delivered_at").nullable();
            table.timestamps();

            table.index(["environment_id", "delivered_at"]);
        })
        .await?;

    // Immutable history (spec §7): the database refuses edits even if application code tries...
    db::query!(
        tx,
        "CREATE FUNCTION adaptive_refuse_change() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
            RAISE EXCEPTION '% rows are immutable', TG_TABLE_NAME USING ERRCODE = 'check_violation';
        END
        $$"
    )
    .statement()
    .await?;

    db::query!(
        tx,
        "CREATE TRIGGER audit_events_append_only BEFORE UPDATE OR DELETE ON audit_events
            FOR EACH ROW EXECUTE FUNCTION adaptive_refuse_change()"
    )
    .statement()
    .await?;

    db::query!(
        tx,
        "CREATE TRIGGER contract_snapshots_immutable BEFORE UPDATE ON contract_snapshots
            FOR EACH ROW EXECUTE FUNCTION adaptive_refuse_change()"
    )
    .statement()
    .await?;

    db::query!(
        tx,
        "CREATE TRIGGER feature_drafts_immutable BEFORE UPDATE ON feature_drafts
            FOR EACH ROW EXECUTE FUNCTION adaptive_refuse_change()"
    )
    .statement()
    .await?;

    db::query!(
        tx,
        "CREATE TRIGGER deployment_snapshots_immutable BEFORE UPDATE ON deployment_snapshots
            FOR EACH ROW EXECUTE FUNCTION adaptive_refuse_change()"
    )
    .statement()
    .await?;

    db::query!(
        tx,
        "CREATE TRIGGER artifact_files_immutable BEFORE UPDATE ON artifact_files
            FOR EACH ROW EXECUTE FUNCTION adaptive_refuse_change()"
    )
    .statement()
    .await?;

    // Artifacts gain an approval once; their identity and content never change...
    db::query!(
        tx,
        "CREATE FUNCTION adaptive_artifact_guard() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
            IF NEW.digest IS DISTINCT FROM OLD.digest
                OR NEW.descriptor IS DISTINCT FROM OLD.descriptor
                OR NEW.manifest IS DISTINCT FROM OLD.manifest
                OR NEW.collections IS DISTINCT FROM OLD.collections
                OR NEW.build_run_id IS DISTINCT FROM OLD.build_run_id
                OR NEW.feature_id IS DISTINCT FROM OLD.feature_id
                OR NEW.application_id IS DISTINCT FROM OLD.application_id
                OR (OLD.approved_at IS NOT NULL AND (
                    NEW.approved_at IS DISTINCT FROM OLD.approved_at
                    OR NEW.envelope_digest IS DISTINCT FROM OLD.envelope_digest))
            THEN
                RAISE EXCEPTION 'artifacts are immutable' USING ERRCODE = 'check_violation';
            END IF;
            RETURN NEW;
        END
        $$"
    )
    .statement()
    .await?;

    db::query!(
        tx,
        "CREATE TRIGGER artifacts_immutable BEFORE UPDATE ON artifacts
            FOR EACH ROW EXECUTE FUNCTION adaptive_artifact_guard()"
    )
    .statement()
    .await?;

    Ok(())
}
