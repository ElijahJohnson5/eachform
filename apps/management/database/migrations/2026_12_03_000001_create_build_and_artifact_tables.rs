use laravel::db::AnyTransaction;

pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    // Phase 0 rows have none of these, so the new references are nullable; the domain always sets them...
    tx.schema()
        .alter("build_runs", |table| {
            table.foreign_uuid("environment_id").nullable().references("environments").no_action_on_delete();
            table.foreign_uuid("feature_id").nullable().references("features").no_action_on_delete();
            table.foreign_uuid("draft_id").nullable().references("feature_drafts").no_action_on_delete();
            table
                .foreign_uuid("contract_snapshot_id")
                .nullable()
                .references("contract_snapshots")
                .no_action_on_delete();
            table.string("input_digest").length(71).nullable();
            table.big_integer("max_attempts").default(3);
            table.char("lease_token_hash").length(64).nullable();
            table.timestamp("lease_expires_at").nullable();
            table.string("worker_id").length(128).nullable();
            table.string("artifact_digest").length(71).nullable();
            table.string("report_digest").length(71).nullable();
            table.foreign_id("requested_by").nullable().references("users").null_on_delete();
            table.timestamp("started_at").nullable();
            table.timestamp("finished_at").nullable();

            table.index(["status", "created_at"]);
        })
        .await?;

    tx.schema()
        .create("build_run_blobs", |table| {
            table.id();
            table.foreign_uuid("build_run_id").constrained().cascade_on_delete();
            table.string("digest").length(71);
            table.big_integer("size");
            table.timestamps();

            table.foreign(["digest"]).references("blobs", ["digest"]).no_action_on_delete();
            table.unique(["build_run_id", "digest"]);
        })
        .await?;

    tx.schema()
        .create("artifacts", |table| {
            table.uuid("id").primary();
            table.string("digest").length(71).unique();
            table.foreign_uuid("application_id").constrained().no_action_on_delete();
            table.foreign_uuid("feature_id").constrained().no_action_on_delete();
            table.foreign_uuid("build_run_id").unique().references("build_runs").no_action_on_delete();
            table.string("version").length(64);
            table.string("source_digest").length(71);
            table.string("contract_digest").length(71);
            table.jsonb("descriptor");
            table.jsonb("manifest");
            table.jsonb("collections");
            table.foreign_id("approved_by").nullable().references("users").null_on_delete();
            table.timestamp("approved_at").nullable();
            table.string("envelope_digest").length(71).nullable();
            table.timestamps();
        })
        .await?;

    tx.schema()
        .create("artifact_files", |table| {
            table.id();
            table.foreign_uuid("artifact_id").constrained().cascade_on_delete();
            table.string("path").length(255);
            table.string("digest").length(71);
            table.big_integer("size");

            table.foreign(["digest"]).references("blobs", ["digest"]).no_action_on_delete();
            table.unique(["artifact_id", "path"]);
            table.index(["digest"]);
        })
        .await
}
