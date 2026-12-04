use laravel::db::{self, AnyTransaction};

// M3 slice 3 (ADR-0020): trusted revisions a provider offers to Studio tenants, tenant publication
// requests bound to exact digests and scope, and an append-only history of every installation's
// desired state (the rollback targets). Forward-only; existing installations get one baseline row.
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .create("studio_offers", |table| {
            table.uuid("id").primary();
            table.foreign_uuid("environment_id").constrained().no_action_on_delete();
            table.foreign_uuid("feature_id").constrained().no_action_on_delete();
            table.foreign_uuid("build_run_id").references("build_runs").no_action_on_delete();
            table.foreign_uuid("artifact_id").references("artifacts").no_action_on_delete();
            table.string("version").length(64);
            table.string("fixtures_digest").length(71);
            table.string("catalog_digest").length(71).nullable();
            table.foreign_id("offered_by").nullable().references("users").null_on_delete();
            table.timestamp("superseded_at").nullable();
            table.timestamps();

            table.foreign(["fixtures_digest"]).references("blobs", ["digest"]).no_action_on_delete();
            table.unique(["environment_id", "artifact_id"]);
            table.index(["environment_id", "feature_id", "created_at"]);
        })
        .await?;

    tx.schema()
        .create("publication_requests", |table| {
            table.uuid("id").primary();
            table.uuid("environment_id");
            table.uuid("tenant_id");
            table.foreign_uuid("feature_id").constrained().no_action_on_delete();
            table.string("kind").length(16);
            table.foreign_uuid("offer_id").nullable().references("studio_offers").no_action_on_delete();
            table.foreign_uuid("artifact_id").references("artifacts").no_action_on_delete();
            table
                .foreign_uuid("base_artifact_id")
                .nullable()
                .references("artifacts")
                .no_action_on_delete();
            table.jsonb("binding");
            table.string("binding_digest").length(71);
            table.string("state").length(24);
            table.string("tenant_actor_id").length(128);
            table.foreign_id("decided_by").nullable().references("users").null_on_delete();
            table.text("decision_reason").nullable();
            table.timestamp("decided_at").nullable();
            table.timestamps();

            table.index(["environment_id", "tenant_id", "feature_id", "created_at"]);
        })
        .await?;
    db::query!(
        tx,
        "ALTER TABLE publication_requests
            ADD CONSTRAINT publication_request_tenant_fk
                FOREIGN KEY (environment_id, tenant_id) REFERENCES external_tenants (environment_id, id),
            ADD CONSTRAINT publication_request_kind CHECK (kind IN ('publish', 'rollback')),
            ADD CONSTRAINT publication_request_state
                CHECK (state IN ('awaiting_approval', 'approved', 'refused', 'superseded', 'stale')),
            ADD CONSTRAINT publication_request_publish_offer CHECK ((kind = 'publish') = (offer_id IS NOT NULL)),
            ADD CONSTRAINT publication_request_decision CHECK ((state = 'awaiting_approval') = (decided_at IS NULL)),
            ADD CONSTRAINT publication_request_actor CHECK (char_length(tenant_actor_id) > 0)"
    )
    .statement()
    .await?;
    // At most one request per tenant and feature waits for a provider at a time.
    db::query!(
        tx,
        "CREATE UNIQUE INDEX publication_requests_one_waiting
            ON publication_requests (environment_id, tenant_id, feature_id) WHERE state = 'awaiting_approval'"
    )
    .statement()
    .await?;

    tx.schema()
        .create("installation_revisions", |table| {
            table.id();
            table.foreign_uuid("installation_id").constrained().no_action_on_delete();
            table.foreign_uuid("artifact_id").references("artifacts").no_action_on_delete();
            table.jsonb("grants");
            table.jsonb("collections");
            table.jsonb("collection_operations");
            table.string("desired_state").length(16);
            table.string("cause").length(48);
            table
                .foreign_uuid("publication_request_id")
                .nullable()
                .references("publication_requests")
                .no_action_on_delete();
            table.timestamps();

            table.index(["installation_id", "id"]);
        })
        .await?;
    db::query!(
        tx,
        "INSERT INTO installation_revisions
            (installation_id, artifact_id, grants, collections, collection_operations, desired_state, cause,
             created_at, updated_at)
         SELECT id, artifact_id, grants, collections, collection_operations, desired_state, 'baseline',
                updated_at, updated_at
           FROM installations"
    )
    .statement()
    .await?;

    Ok(())
}
