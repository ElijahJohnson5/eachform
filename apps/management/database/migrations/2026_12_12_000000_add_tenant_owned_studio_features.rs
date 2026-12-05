use laravel::db::{self, AnyTransaction};

// E3-c (ADR-0030): a tenant admin creates a feature of their own from blank in Studio. The feature
// is owned by the tenant (`owner_tenant_id`, since M1), keeps an immutable generated slug and gets
// an editable display name. Its first conversation has no base revision, so the base columns of a
// conversation and of a draft build become nullable (all together); its first publication creates
// the installation. Provider offers may carry the feature plan they were built from, so the
// control plane can hand it to the host's engine (verified there by re-lowering).
//
// The M1 guard that kept tenant features out of builds, artifacts and installations is replaced:
// a tenant's own feature is built, stored, offered, requested and installed only in its owner's
// scope (tenant and environment). M1 fixture features (`studio_fixture_key`) stay draft-only.
// Forward-only.
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    db::query!(
        tx,
        "ALTER TABLE features
            ADD COLUMN display_name varchar(80),
            ADD CONSTRAINT feature_display_name CHECK (
                (display_name IS NOT NULL) = (owner_tenant_id IS NOT NULL AND studio_fixture_key IS NULL)
                AND (display_name IS NULL OR char_length(btrim(display_name)) BETWEEN 1 AND 80)
            )"
    )
    .statement()
    .await?;

    db::query!(
        tx,
        "ALTER TABLE studio_conversations
            ALTER COLUMN base_artifact_id DROP NOT NULL,
            ALTER COLUMN base_version DROP NOT NULL,
            ALTER COLUMN base_artifact_digest DROP NOT NULL,
            ALTER COLUMN base_manifest_digest DROP NOT NULL,
            ADD CONSTRAINT studio_conversation_base_none CHECK (
                (base_artifact_id IS NULL) = (base_version IS NULL)
                AND (base_artifact_id IS NULL) = (base_artifact_digest IS NULL)
                AND (base_artifact_id IS NULL) = (base_manifest_digest IS NULL)
                AND (base_artifact_id IS NOT NULL OR base_candidate_id IS NULL)
            )"
    )
    .statement()
    .await?;
    db::query!(
        tx,
        "ALTER TABLE studio_candidates ALTER COLUMN base_artifact_id DROP NOT NULL"
    )
    .statement()
    .await?;
    db::query!(
        tx,
        "ALTER TABLE studio_offers
            ADD COLUMN plan_digest varchar(71) REFERENCES blobs (digest),
            ADD CONSTRAINT studio_offer_plan_provider CHECK (plan_digest IS NULL OR tenant_id IS NULL)"
    )
    .statement()
    .await?;

    // Builds, artifacts and installations of a tenant's own feature stay in its owner's scope.
    db::query!(
        tx,
        "CREATE OR REPLACE FUNCTION eachform_provider_feature_guard() RETURNS trigger LANGUAGE plpgsql AS $$
        DECLARE
            owner record;
        BEGIN
            SELECT owner_environment_id, owner_tenant_id, studio_fixture_key INTO owner
              FROM features WHERE id = NEW.feature_id;
            IF owner.owner_tenant_id IS NOT NULL THEN
                IF owner.studio_fixture_key IS NOT NULL THEN
                    RAISE EXCEPTION 'tenant features are limited to Studio drafts' USING ERRCODE = 'check_violation';
                END IF;
                -- One table per branch: PL/pgSQL resolves every column an expression names.
                IF TG_TABLE_NAME = 'build_runs' THEN
                    IF NEW.scope_tenant_id IS DISTINCT FROM owner.owner_tenant_id
                        OR NEW.environment_id IS DISTINCT FROM owner.owner_environment_id THEN
                        RAISE EXCEPTION 'a tenant''s own feature stays in its owner''s scope' USING ERRCODE = 'check_violation';
                    END IF;
                ELSIF TG_TABLE_NAME = 'artifacts' THEN
                    IF NEW.scope_tenant_id IS DISTINCT FROM owner.owner_tenant_id THEN
                        RAISE EXCEPTION 'a tenant''s own feature stays in its owner''s scope' USING ERRCODE = 'check_violation';
                    END IF;
                ELSIF TG_TABLE_NAME = 'installations' THEN
                    IF NEW.tenant_id IS DISTINCT FROM owner.owner_tenant_id
                        OR NEW.environment_id IS DISTINCT FROM owner.owner_environment_id THEN
                        RAISE EXCEPTION 'a tenant''s own feature stays in its owner''s scope' USING ERRCODE = 'check_violation';
                    END IF;
                END IF;
            END IF;
            IF TG_TABLE_NAME = 'build_runs' THEN
                IF EXISTS (
                    SELECT 1 FROM feature_drafts
                    WHERE id = NEW.draft_id AND tenant_actor_id IS NOT NULL
                ) THEN
                    RAISE EXCEPTION 'tenant drafts cannot enter the provider build queue' USING ERRCODE = 'check_violation';
                END IF;
            END IF;
            RETURN NEW;
        END
        $$"
    )
    .statement()
    .await?;
    for statement in [
        "DROP TRIGGER build_runs_provider_feature ON build_runs",
        "CREATE TRIGGER build_runs_provider_feature
            BEFORE INSERT OR UPDATE OF feature_id, draft_id, scope_tenant_id, environment_id ON build_runs
            FOR EACH ROW EXECUTE FUNCTION eachform_provider_feature_guard()",
        "DROP TRIGGER artifacts_provider_feature ON artifacts",
        "CREATE TRIGGER artifacts_provider_feature
            BEFORE INSERT OR UPDATE OF feature_id, scope_tenant_id ON artifacts
            FOR EACH ROW EXECUTE FUNCTION eachform_provider_feature_guard()",
        "DROP TRIGGER installations_provider_feature ON installations",
        "CREATE TRIGGER installations_provider_feature
            BEFORE INSERT OR UPDATE OF feature_id, tenant_id, environment_id ON installations
            FOR EACH ROW EXECUTE FUNCTION eachform_provider_feature_guard()",
    ] {
        tx.query(statement).statement().await?;
    }

    // Conversations, draft builds, offers and requests of a tenant's own feature belong to its
    // owner; a conversation without a base is only for a tenant's own feature.
    db::query!(
        tx,
        "CREATE FUNCTION eachform_tenant_feature_scope() RETURNS trigger LANGUAGE plpgsql AS $$
        DECLARE
            owner record;
        BEGIN
            SELECT owner_environment_id, owner_tenant_id, studio_fixture_key INTO owner
              FROM features WHERE id = NEW.feature_id;
            IF owner.owner_tenant_id IS NOT NULL AND (
                owner.studio_fixture_key IS NOT NULL
                OR NEW.tenant_id IS DISTINCT FROM owner.owner_tenant_id
                OR NEW.environment_id IS DISTINCT FROM owner.owner_environment_id
            ) THEN
                RAISE EXCEPTION 'a tenant''s own feature belongs to its owner only' USING ERRCODE = 'check_violation';
            END IF;
            -- Nested: PL/pgSQL resolves every column an expression names, so the conversation's
            -- base column is only read on that table.
            IF TG_TABLE_NAME = 'studio_conversations' AND owner.owner_tenant_id IS NULL THEN
                IF NEW.base_artifact_id IS NULL THEN
                    RAISE EXCEPTION 'only a tenant''s own feature starts without a base' USING ERRCODE = 'check_violation';
                END IF;
            END IF;
            RETURN NEW;
        END
        $$"
    )
    .statement()
    .await?;
    for statement in [
        "CREATE TRIGGER studio_conversations_tenant_feature
            BEFORE INSERT OR UPDATE OF feature_id, tenant_id, environment_id, base_artifact_id ON studio_conversations
            FOR EACH ROW EXECUTE FUNCTION eachform_tenant_feature_scope()",
        "CREATE TRIGGER studio_candidates_tenant_feature
            BEFORE INSERT OR UPDATE OF feature_id, tenant_id, environment_id ON studio_candidates
            FOR EACH ROW EXECUTE FUNCTION eachform_tenant_feature_scope()",
        "CREATE TRIGGER studio_offers_tenant_feature
            BEFORE INSERT OR UPDATE OF feature_id, tenant_id, environment_id ON studio_offers
            FOR EACH ROW EXECUTE FUNCTION eachform_tenant_feature_scope()",
        "CREATE TRIGGER publication_requests_tenant_feature
            BEFORE INSERT OR UPDATE OF feature_id, tenant_id, environment_id ON publication_requests
            FOR EACH ROW EXECUTE FUNCTION eachform_tenant_feature_scope()",
    ] {
        tx.query(statement).statement().await?;
    }

    Ok(())
}
