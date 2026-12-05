use laravel::db::{self, AnyTransaction};

// Pre-M5 (ADR-0026): provider-owned behavioural suites per feature and hook (append-only
// revisions), the evidence a build recorded by running them on its artifact (append-only, one
// canonical document per row), and the host's reports of its coordinated guard rollouts
// (ADR-0021), which decide when a guard-bearing publication is shown as active. Forward-only;
// artifacts approved before this migration keep their approval (approval is never re-evaluated).
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .create("guard_suites", |table| {
            table.uuid("id").primary();
            table.foreign_uuid("application_id").constrained().no_action_on_delete();
            table.string("feature").length(64);
            table.string("hook").length(64);
            table.big_integer("revision");
            table.string("digest").length(71);
            table.integer("case_count");
            table.jsonb("case_names");
            table.foreign_id("pushed_by").nullable().references("users").null_on_delete();
            table.timestamps();

            table.foreign(["digest"]).references("blobs", ["digest"]).no_action_on_delete();
            table.unique(["application_id", "feature", "hook", "revision"]);
        })
        .await?;

    tx.schema()
        .create("guard_evidence", |table| {
            table.uuid("id").primary();
            table.foreign_uuid("artifact_id").constrained().no_action_on_delete();
            table.foreign_uuid("build_run_id").constrained().no_action_on_delete();
            table.foreign_uuid("suite_id").references("guard_suites").no_action_on_delete();
            table.string("hook").length(64);
            table.big_integer("suite_revision");
            table.string("suite_digest").length(71);
            table.string("contract_digest").length(71);
            table.string("manifest_digest").length(71);
            table.string("outcome").length(16);
            table.integer("passed");
            table.integer("total");
            table.jsonb("failures");
            table.string("document_digest").length(71);
            table.timestamps();

            table.foreign(["document_digest"]).references("blobs", ["digest"]).no_action_on_delete();
            table.unique(["document_digest"]);
            table.unique(["artifact_id", "suite_id"]);
        })
        .await?;
    db::query!(
        tx,
        "ALTER TABLE guard_evidence
            ADD CONSTRAINT guard_evidence_outcome CHECK (outcome IN ('passed', 'failed')),
            ADD CONSTRAINT guard_evidence_counts CHECK (passed >= 0 AND passed <= total)"
    )
    .statement()
    .await?;

    tx.schema()
        .create("guard_rollouts", |table| {
            table.id();
            table.uuid("environment_id");
            table.uuid("tenant_id");
            table.string("hook").length(64);
            table.string("state").length(16);
            table.big_integer("generation");
            table.jsonb("guards");
            table.text("message").nullable();
            table.foreign_id("reported_by").nullable().references("users").null_on_delete();
            table.timestamps();

            table.index(["environment_id", "tenant_id", "hook", "id"]);
        })
        .await?;
    db::query!(
        tx,
        "ALTER TABLE guard_rollouts
            ADD CONSTRAINT guard_rollout_tenant_fk
                FOREIGN KEY (environment_id, tenant_id) REFERENCES external_tenants (environment_id, id),
            ADD CONSTRAINT guard_rollout_state CHECK (state IN ('staging', 'open', 'blocked', 'suspended')),
            ADD CONSTRAINT guard_rollout_generation CHECK (generation >= 0)"
    )
    .statement()
    .await?;

    db::query!(
        tx,
        "CREATE TRIGGER guard_suites_append_only BEFORE UPDATE OR DELETE ON guard_suites
            FOR EACH ROW EXECUTE FUNCTION eachform_refuse_change()"
    )
    .statement()
    .await?;
    db::query!(
        tx,
        "CREATE TRIGGER guard_evidence_append_only BEFORE UPDATE OR DELETE ON guard_evidence
            FOR EACH ROW EXECUTE FUNCTION eachform_refuse_change()"
    )
    .statement()
    .await?;
    db::query!(
        tx,
        "CREATE TRIGGER guard_rollouts_append_only BEFORE UPDATE OR DELETE ON guard_rollouts
            FOR EACH ROW EXECUTE FUNCTION eachform_refuse_change()"
    )
    .statement()
    .await?;

    Ok(())
}
