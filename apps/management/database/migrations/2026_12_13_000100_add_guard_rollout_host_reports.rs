use laravel::db::{self, AnyTransaction};

// E7-d (ADR-0021 amendment): a host reports its own guard rollouts with its environment's Studio
// broker (scope `guard-rollouts:report`). Such a report names no user: it records the credential
// it came through and a report id the host chose, unique per environment, so a replayed or retried
// request records nothing new. Forward-only.
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    db::query!(
        tx,
        "ALTER TABLE guard_rollouts
            ADD COLUMN report_id varchar(128),
            ADD COLUMN credential_id uuid REFERENCES credentials (id),
            ADD CONSTRAINT guard_rollout_reporter CHECK (
                (credential_id IS NULL OR reported_by IS NULL)
                AND (credential_id IS NULL OR report_id IS NOT NULL)
            )"
    )
    .statement()
    .await?;
    db::query!(
        tx,
        "CREATE UNIQUE INDEX guard_rollouts_report_id ON guard_rollouts (environment_id, report_id)
            WHERE report_id IS NOT NULL"
    )
    .statement()
    .await?;

    Ok(())
}
