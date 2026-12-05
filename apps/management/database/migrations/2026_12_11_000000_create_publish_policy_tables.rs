use laravel::db::{self, AnyTransaction};

// E1-b (ADR-0027): publish policies and the decisions made under them. Each environment has
// immutable policy revisions (the canonical `publish-policy` document and its digest) and a
// current pointer. Every decision on a tenant publication (by the policy or by a provider person)
// is an append-only row citing the policy digest and the change facts it was made on.
//
// Existing environments start on the "review-everything" preset, so every tenant publication
// keeps waiting for a provider exactly as before. Audit actor ids grow to 128 characters for the
// system actor `policy:<digest>`.
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .create("publish_policy_revisions", |table| {
            table.uuid("id").primary();
            table.foreign_uuid("environment_id").constrained().no_action_on_delete();
            table.big_integer("revision");
            table.string("digest").length(71);
            table.string("preset").length(24);
            table.jsonb("policy");
            table.foreign_id("authored_by").nullable().references("users").null_on_delete();
            table.timestamps();

            table.unique(["environment_id", "revision"]);
            table.unique(["environment_id", "id"]);
        })
        .await?;

    tx.schema()
        .create("environment_publish_policies", |table| {
            table.uuid("environment_id").primary();
            table.uuid("revision_id");
            table.timestamps();

            table.foreign(["environment_id"]).references("environments", ["id"]).no_action_on_delete();
        })
        .await?;
    // The current revision must be one of the environment's own.
    db::query!(
        tx,
        "ALTER TABLE environment_publish_policies
            ADD CONSTRAINT environment_publish_policy_revision_fk
                FOREIGN KEY (environment_id, revision_id)
                REFERENCES publish_policy_revisions (environment_id, id)"
    )
    .statement()
    .await?;

    tx.schema()
        .create("publication_decisions", |table| {
            table.uuid("id").primary();
            table.uuid("environment_id");
            table.uuid("tenant_id");
            table.foreign_uuid("feature_id").constrained().no_action_on_delete();
            table
                .foreign_uuid("publication_request_id")
                .nullable()
                .references("publication_requests")
                .no_action_on_delete();
            table.foreign_uuid("artifact_id").references("artifacts").no_action_on_delete();
            table.string("kind").length(16);
            table.string("binding_digest").length(71).nullable();
            table
                .foreign_uuid("policy_revision_id")
                .nullable()
                .references("publish_policy_revisions")
                .no_action_on_delete();
            table.string("policy_digest").length(71);
            table.string("change_facts_digest").length(71).nullable();
            table.jsonb("change_facts").nullable();
            table.string("facts_error").length(48).nullable();
            table.jsonb("inputs").nullable();
            table.jsonb("evaluation");
            table.string("outcome").length(16);
            table.jsonb("rules");
            table.string("actor_kind").length(16);
            table.string("actor_id").length(128);
            table.foreign_id("decided_by").nullable().references("users").null_on_delete();
            table.jsonb("evidence").nullable();
            table.timestamps();

            table.index(["environment_id", "created_at"]);
            table.index(["environment_id", "tenant_id", "created_at"]);
            table.index(["publication_request_id"]);
        })
        .await?;
    db::query!(
        tx,
        "ALTER TABLE publication_decisions
            ADD CONSTRAINT publication_decision_tenant_fk
                FOREIGN KEY (environment_id, tenant_id) REFERENCES external_tenants (environment_id, id),
            ADD CONSTRAINT publication_decision_kind CHECK (kind IN ('publish', 'rollback')),
            ADD CONSTRAINT publication_decision_outcome CHECK (outcome IN ('permit', 'review', 'deny')),
            ADD CONSTRAINT publication_decision_actor CHECK (actor_kind IN ('policy', 'user')),
            ADD CONSTRAINT publication_decision_facts
                CHECK ((change_facts IS NULL) = (change_facts_digest IS NULL)
                   AND (change_facts IS NULL) = (facts_error IS NOT NULL))"
    )
    .statement()
    .await?;

    db::query!(tx, "ALTER TABLE audit_events ALTER COLUMN actor_id TYPE varchar(128)")
        .statement()
        .await?;

    let policy = eachform_protocol::review_everything_policy();
    let digest = eachform_protocol::publish_policy_digest(&policy)?;
    let document = serde_json::to_value(&policy)?;
    db::query!(
        tx,
        "INSERT INTO publish_policy_revisions
            (id, environment_id, revision, digest, preset, policy, created_at, updated_at)
         SELECT gen_random_uuid(), id, 1, {digest}, 'review-everything', {document}, now(), now()
           FROM environments"
    )
    .statement()
    .await?;
    db::query!(
        tx,
        "INSERT INTO environment_publish_policies (environment_id, revision_id, created_at, updated_at)
         SELECT environment_id, id, now(), now() FROM publish_policy_revisions"
    )
    .statement()
    .await?;
    Ok(())
}
