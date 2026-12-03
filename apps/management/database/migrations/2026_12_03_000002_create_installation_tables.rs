use laravel::db::AnyTransaction;

pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .create("installations", |table| {
            table.uuid("id").primary();
            table.foreign_uuid("environment_id").constrained().no_action_on_delete();
            table.foreign_uuid("tenant_id").references("external_tenants").no_action_on_delete();
            table.foreign_uuid("feature_id").constrained().no_action_on_delete();
            table.foreign_uuid("artifact_id").references("artifacts").no_action_on_delete();
            table.foreign_uuid("previous_artifact_id").nullable().references("artifacts").no_action_on_delete();
            table.jsonb("grants");
            table.jsonb("collections");
            table.string("desired_state").length(16);
            table.big_integer("observed_generation").nullable();
            table.string("observed_artifact_digest").length(71).nullable();
            table.timestamp("observed_at").nullable();
            table.timestamps();

            table.unique(["environment_id", "tenant_id", "feature_id"]);
        })
        .await?;

    tx.schema()
        .create("deployment_snapshots", |table| {
            table.uuid("id").primary();
            table.foreign_uuid("environment_id").constrained().no_action_on_delete();
            table.big_integer("generation");
            table.string("reason").length(16);
            table.string("snapshot_digest").length(71);
            table.string("snapshot_envelope_digest").length(71);
            table.string("index_envelope_digest").length(71);
            table.string("content_digest").length(71);
            table.string("contract_digest").length(71);
            table.jsonb("payload");
            table.timestamp("issued_at");
            table.timestamp("not_after");
            table.timestamps();

            table.unique(["environment_id", "generation"]);
            table.index(["environment_id", "snapshot_digest"]);
        })
        .await?;

    tx.schema()
        .create("deployment_snapshot_artifacts", |table| {
            table.id();
            table.foreign_uuid("deployment_snapshot_id").constrained().cascade_on_delete();
            table.foreign_uuid("artifact_id").constrained().no_action_on_delete();

            table
                .unique(["deployment_snapshot_id", "artifact_id"])
                .name("deployment_snapshot_artifacts_unique");
        })
        .await?;

    tx.schema()
        .create("runtime_instances", |table| {
            table.uuid("id").primary();
            table.foreign_uuid("environment_id").constrained().no_action_on_delete();
            table.foreign_uuid("credential_id").nullable().references("credentials").null_on_delete();
            table.string("instance_id").length(128);
            table.string("runtime_version").length(64);
            table.string("state").length(16);
            table.big_integer("active_generation").nullable();
            table.string("active_snapshot").length(71).nullable();
            table.big_integer("previous_generation").nullable();
            table.jsonb("last_error").nullable();
            table.jsonb("kill_switch").nullable();
            table.timestamp("observed_at");
            table.timestamp("last_seen_at");
            table.timestamps();

            table.unique(["environment_id", "instance_id"]);
        })
        .await
}
