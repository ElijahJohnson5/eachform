use laravel::db::{self, AnyTransaction};

pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    db::query!(
        tx,
        "ALTER TABLE environments ADD UNIQUE (application_id, id)"
    )
    .statement()
    .await?;
    db::query!(
        tx,
        "ALTER TABLE external_tenants ADD UNIQUE (environment_id, id)"
    )
    .statement()
    .await?;
    db::query!(
        tx,
        "ALTER TABLE features
            ADD COLUMN owner_environment_id uuid,
            ADD COLUMN owner_tenant_id uuid,
            ADD COLUMN studio_fixture_key varchar(64),
            ADD CONSTRAINT feature_owner_pair CHECK (
                (owner_environment_id IS NULL) = (owner_tenant_id IS NULL)
            ),
            ADD CONSTRAINT feature_studio_scope CHECK (
                (studio_fixture_key IS NULL OR owner_tenant_id IS NOT NULL)
                AND (owner_tenant_id IS NULL OR (char_length(slug) = 46 AND slug ~ '^studio-tenant-[0-9a-f]+$'))
            ),
            ADD CONSTRAINT feature_owner_environment_fk
                FOREIGN KEY (application_id, owner_environment_id) REFERENCES environments (application_id, id),
            ADD CONSTRAINT feature_owner_tenant_fk
                FOREIGN KEY (owner_environment_id, owner_tenant_id) REFERENCES external_tenants (environment_id, id),
            ADD CONSTRAINT feature_studio_fixture_unique
                UNIQUE (application_id, owner_environment_id, owner_tenant_id, studio_fixture_key)"
    )
    .statement()
    .await?;
    db::query!(
        tx,
        "ALTER TABLE feature_drafts ADD COLUMN tenant_actor_id varchar(128),
            ADD CONSTRAINT feature_draft_author_kind CHECK (
                tenant_actor_id IS NULL OR (author_id IS NULL AND char_length(tenant_actor_id) > 0)
            )"
    )
    .statement()
    .await?;
    db::query!(
        tx,
        "CREATE FUNCTION eachform_feature_owner_guard() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
            IF NEW.owner_environment_id IS DISTINCT FROM OLD.owner_environment_id
                OR NEW.owner_tenant_id IS DISTINCT FROM OLD.owner_tenant_id
                OR NEW.studio_fixture_key IS DISTINCT FROM OLD.studio_fixture_key
                OR (OLD.owner_tenant_id IS NOT NULL AND (
                    NEW.slug IS DISTINCT FROM OLD.slug OR NEW.application_id IS DISTINCT FROM OLD.application_id))
            THEN
                RAISE EXCEPTION 'feature ownership and Studio identity are immutable' USING ERRCODE = 'check_violation';
            END IF;
            RETURN NEW;
        END
        $$"
    )
    .statement()
    .await?;
    db::query!(
        tx,
        "CREATE TRIGGER feature_owner_immutable BEFORE UPDATE ON features
            FOR EACH ROW EXECUTE FUNCTION eachform_feature_owner_guard()"
    )
    .statement()
    .await?;
    db::query!(
        tx,
        "CREATE FUNCTION eachform_draft_author_guard() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
            IF (NEW.tenant_actor_id IS NOT NULL) <> EXISTS (
                SELECT 1 FROM features WHERE id = NEW.feature_id AND owner_tenant_id IS NOT NULL
            ) THEN
                RAISE EXCEPTION 'draft authorship must match feature ownership' USING ERRCODE = 'check_violation';
            END IF;
            RETURN NEW;
        END
        $$"
    )
    .statement()
    .await?;
    db::query!(
        tx,
        "CREATE TRIGGER feature_draft_author_scope BEFORE INSERT ON feature_drafts
            FOR EACH ROW EXECUTE FUNCTION eachform_draft_author_guard()"
    )
    .statement()
    .await?;

    // The provider build and publishing lifecycle is the only lifecycle available in this slice.
    db::query!(
        tx,
        "CREATE FUNCTION eachform_provider_feature_guard() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
            IF EXISTS (SELECT 1 FROM features WHERE id = NEW.feature_id AND owner_tenant_id IS NOT NULL) THEN
                RAISE EXCEPTION 'tenant features are limited to Studio drafts' USING ERRCODE = 'check_violation';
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
    db::query!(
        tx,
        "CREATE TRIGGER build_runs_provider_feature BEFORE INSERT OR UPDATE OF feature_id, draft_id ON build_runs
            FOR EACH ROW EXECUTE FUNCTION eachform_provider_feature_guard()"
    )
    .statement()
    .await?;
    db::query!(
        tx,
        "CREATE TRIGGER artifacts_provider_feature BEFORE INSERT OR UPDATE OF feature_id ON artifacts
            FOR EACH ROW EXECUTE FUNCTION eachform_provider_feature_guard()"
    )
    .statement()
    .await?;
    db::query!(
        tx,
        "CREATE TRIGGER installations_provider_feature BEFORE INSERT OR UPDATE OF feature_id ON installations
            FOR EACH ROW EXECUTE FUNCTION eachform_provider_feature_guard()"
    )
    .statement()
    .await?;

    Ok(())
}
