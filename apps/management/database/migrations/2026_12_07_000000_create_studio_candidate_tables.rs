use laravel::db::{self, AnyTransaction};

// M4 slice 2 (ADR-0024): a saved Studio draft built for review. A candidate is one build of one
// draft version of one tenant's conversation; its build run and artifact are scoped to that
// tenant (never offerable to, or installable for, another one) and keep the provider feature's
// identity, so records persist. A succeeded candidate becomes a tenant-scoped offer, and the
// existing publication request, approval and rollback paths take it from there. Forward-only.
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    db::query!(
        tx,
        "ALTER TABLE build_runs
            ADD COLUMN scope_tenant_id uuid,
            ADD COLUMN source_digest varchar(71) REFERENCES blobs (digest),
            ADD CONSTRAINT build_run_scope_tenant_fk
                FOREIGN KEY (environment_id, scope_tenant_id) REFERENCES external_tenants (environment_id, id),
            ADD CONSTRAINT build_run_scoped_source CHECK (
                (scope_tenant_id IS NULL) = (source_digest IS NULL)
                AND (scope_tenant_id IS NULL OR (draft_id IS NULL AND environment_id IS NOT NULL))
            )"
    )
    .statement()
    .await?;
    db::query!(
        tx,
        "ALTER TABLE artifacts ADD COLUMN scope_tenant_id uuid REFERENCES external_tenants (id)"
    )
    .statement()
    .await?;

    tx.schema()
        .create("studio_candidates", |table| {
            table.uuid("id").primary();
            table.uuid("environment_id");
            table.uuid("tenant_id");
            table.foreign_uuid("feature_id").constrained().no_action_on_delete();
            table
                .foreign_uuid("conversation_id")
                .references("studio_conversations")
                .no_action_on_delete();
            table.big_integer("draft_version");
            table.string("plan_digest").length(71);
            table.string("manifest_digest").length(71);
            table.foreign_uuid("base_artifact_id").references("artifacts").no_action_on_delete();
            table.string("catalog_digest").length(71);
            table.string("contract_digest").length(71);
            table.string("source_digest").length(71);
            table.string("fixtures_digest").length(71);
            table.foreign_uuid("build_run_id").unique().references("build_runs").no_action_on_delete();
            table.string("state").length(16);
            table.string("failure_code").length(48).nullable();
            table.text("failure_message").nullable();
            table.string("tenant_actor_id").length(128);
            table.timestamps();

            table.foreign(["source_digest"]).references("blobs", ["digest"]).no_action_on_delete();
            table.foreign(["fixtures_digest"]).references("blobs", ["digest"]).no_action_on_delete();
            table.index(["conversation_id", "created_at"]);
        })
        .await?;
    db::query!(
        tx,
        "ALTER TABLE studio_candidates
            ADD CONSTRAINT studio_candidate_tenant_fk
                FOREIGN KEY (environment_id, tenant_id) REFERENCES external_tenants (environment_id, id),
            ADD CONSTRAINT studio_candidate_state CHECK (state IN ('building', 'ready', 'failed')),
            ADD CONSTRAINT studio_candidate_failure CHECK ((state = 'failed') = (failure_code IS NOT NULL)),
            ADD CONSTRAINT studio_candidate_draft_version CHECK (draft_version >= 1),
            ADD CONSTRAINT studio_candidate_actor CHECK (char_length(tenant_actor_id) > 0)"
    )
    .statement()
    .await?;
    // One live build per draft version: a duplicate request returns it; a failed one may be retried.
    db::query!(
        tx,
        "CREATE UNIQUE INDEX studio_candidates_one_per_draft
            ON studio_candidates (conversation_id, draft_version) WHERE state <> 'failed'"
    )
    .statement()
    .await?;

    db::query!(
        tx,
        "ALTER TABLE studio_offers
            ADD COLUMN tenant_id uuid,
            ADD COLUMN candidate_id uuid UNIQUE REFERENCES studio_candidates (id),
            ADD CONSTRAINT studio_offer_tenant_fk
                FOREIGN KEY (environment_id, tenant_id) REFERENCES external_tenants (environment_id, id),
            ADD CONSTRAINT studio_offer_candidate_scope CHECK ((tenant_id IS NULL) = (candidate_id IS NULL))"
    )
    .statement()
    .await?;

    // Defence in depth for the scope: the artifact carries its build's scope; a scoped artifact
    // is offered and installed only for its own tenant, and a request for a scoped offer comes
    // only from that tenant.
    db::query!(
        tx,
        "CREATE FUNCTION eachform_artifact_scope_guard() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
            IF TG_TABLE_NAME = 'artifacts' THEN
                IF NEW.scope_tenant_id IS DISTINCT FROM
                    (SELECT scope_tenant_id FROM build_runs WHERE id = NEW.build_run_id) THEN
                    RAISE EXCEPTION 'an artifact carries the scope of its build' USING ERRCODE = 'check_violation';
                END IF;
            ELSIF TG_TABLE_NAME = 'installations' THEN
                IF EXISTS (SELECT 1 FROM artifacts WHERE id = NEW.artifact_id
                             AND scope_tenant_id IS NOT NULL AND scope_tenant_id <> NEW.tenant_id) THEN
                    RAISE EXCEPTION 'a tenant-scoped artifact is installed only for its tenant'
                        USING ERRCODE = 'check_violation';
                END IF;
            ELSIF TG_TABLE_NAME = 'studio_offers' THEN
                IF NEW.tenant_id IS DISTINCT FROM (SELECT scope_tenant_id FROM artifacts WHERE id = NEW.artifact_id) THEN
                    RAISE EXCEPTION 'a tenant-scoped artifact is offered only to its tenant'
                        USING ERRCODE = 'check_violation';
                END IF;
            ELSIF TG_TABLE_NAME = 'publication_requests' THEN
                IF EXISTS (SELECT 1 FROM studio_offers WHERE id = NEW.offer_id
                             AND tenant_id IS NOT NULL AND tenant_id <> NEW.tenant_id) THEN
                    RAISE EXCEPTION 'a tenant-scoped offer is requested only by its tenant'
                        USING ERRCODE = 'check_violation';
                END IF;
            END IF;
            RETURN NEW;
        END
        $$"
    )
    .statement()
    .await?;
    db::query!(
        tx,
        "CREATE TRIGGER artifacts_scope BEFORE INSERT OR UPDATE OF scope_tenant_id, build_run_id ON artifacts
            FOR EACH ROW EXECUTE FUNCTION eachform_artifact_scope_guard()"
    )
    .statement()
    .await?;
    db::query!(
        tx,
        "CREATE TRIGGER installations_scope BEFORE INSERT OR UPDATE OF artifact_id, tenant_id ON installations
            FOR EACH ROW EXECUTE FUNCTION eachform_artifact_scope_guard()"
    )
    .statement()
    .await?;
    db::query!(
        tx,
        "CREATE TRIGGER studio_offers_scope BEFORE INSERT OR UPDATE OF artifact_id, tenant_id ON studio_offers
            FOR EACH ROW EXECUTE FUNCTION eachform_artifact_scope_guard()"
    )
    .statement()
    .await?;
    db::query!(
        tx,
        "CREATE TRIGGER publication_requests_scope BEFORE INSERT OR UPDATE OF offer_id, tenant_id
            ON publication_requests FOR EACH ROW EXECUTE FUNCTION eachform_artifact_scope_guard()"
    )
    .statement()
    .await?;

    Ok(())
}
