mod console_setup;
mod console_setup_policy;
mod console_setup_studio;
mod console_storage_role;
mod inspire;
mod registry;
mod seed_dev;
mod seed_dev_app;
mod worker_credentials;

use laravel::schedule::{self, Schedule};
use laravel::time::ToSpan;

use crate::actions::{artifact_signatures, build_worker, snapshots};

#[schedule::tasks]
fn schedule(schedule: &mut Schedule) {
    // Overlap locks must be shared across `schedule:run` processes...
    schedule.use_cache("database");

    schedule
        .call(reissue_snapshots)
        .name("snapshots-reissue")
        .every_minute()
        .without_overlapping_for(10.minutes());
    schedule
        .call(deliver_snapshots)
        .name("snapshots-deliver")
        .every_minute()
        .without_overlapping_for(10.minutes());
    schedule
        .call(resign_artifacts)
        .name("artifacts-resign")
        .hourly()
        .without_overlapping_for(30.minutes());
    schedule
        .call(expire_build_leases)
        .name("builds-expire-leases")
        .every_minute()
        .without_overlapping_for(5.minutes());
}

async fn reissue_snapshots() -> laravel::Result<()> {
    snapshots::reissue_due().await?;

    Ok(())
}

async fn deliver_snapshots() -> laravel::Result<()> {
    snapshots::deliver_pending().await?;

    Ok(())
}

async fn resign_artifacts() -> laravel::Result<()> {
    artifact_signatures::resign_due().await?;

    Ok(())
}

async fn expire_build_leases() -> laravel::Result<()> {
    build_worker::expire_stale_leases().await?;

    Ok(())
}
