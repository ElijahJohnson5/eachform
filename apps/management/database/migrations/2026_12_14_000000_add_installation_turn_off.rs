use laravel::db::{self, AnyTransaction};

// ADR-0042: a tenant admin turns the organization's own feature off and on from Studio, and the
// provider turns any installation off and on from the Console or the CLI. Who turned an
// installation off decides who may turn it on again (a provider's turn-off is a kill switch the
// tenant cannot undo; a tenant's own turn-off is theirs to undo), so an installation records it:
// `tenant` or `provider`, when, and the actor (the tenant actor's hashed id, or the provider
// user's id). Exactly the disabled installations have one. Installations turned off before this
// were turned off by the provider. Forward-only.
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    db::query!(
        tx,
        "ALTER TABLE installations
            ADD COLUMN turned_off_by varchar(16),
            ADD COLUMN turned_off_at timestamp(6) without time zone,
            ADD COLUMN turned_off_actor varchar(128)"
    )
    .statement()
    .await?;
    db::query!(
        tx,
        "UPDATE installations
            SET turned_off_by = 'provider', turned_off_at = updated_at
          WHERE desired_state = 'disabled'"
    )
    .update()
    .await?;
    db::query!(
        tx,
        "ALTER TABLE installations
            ADD CONSTRAINT installation_turned_off CHECK (
                (turned_off_by IS NULL OR turned_off_by IN ('tenant', 'provider'))
                AND (desired_state = 'disabled') = (turned_off_by IS NOT NULL)
                AND (turned_off_by IS NULL) = (turned_off_at IS NULL)
                AND (turned_off_by IS NOT NULL OR turned_off_actor IS NULL)
            )"
    )
    .statement()
    .await?;
    Ok(())
}
