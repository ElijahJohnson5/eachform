use laravel::console::{Console, command};

use crate::actions::{artifact_signatures, build_worker, snapshots};

/// Reissue snapshot generations whose lease is half spent (ADR-0008).
#[command("snapshots:reissue")]
pub async fn reissue(console: &mut Console) -> laravel::Result<()> {
    let reissued = snapshots::reissue_due().await?;
    for snapshot in &reissued {
        console.line(format!(
            "{} generation {} until {}",
            snapshot.environment_id, snapshot.generation, snapshot.not_after
        ));
    }
    console.info(format!("Reissued {} snapshot(s).", reissued.len()));

    Ok(())
}

/// Publish every environment with undelivered desired-state changes (outbox sweep).
#[command("snapshots:deliver")]
pub async fn deliver(console: &mut Console) -> laravel::Result<()> {
    let published = snapshots::deliver_pending().await?;
    console.info(format!("Published {published} snapshot(s)."));

    Ok(())
}

/// Re-sign installed and retained approved artifacts under the current online certificate
/// (after a key or certificate rotation; also runs hourly).
#[command("artifacts:resign")]
pub async fn resign(console: &mut Console) -> laravel::Result<()> {
    let resigned = artifact_signatures::resign_due().await?;
    for artifact in &resigned {
        console.line(format!(
            "{} {} -> {}",
            artifact.digest, artifact.previous_envelope, artifact.envelope
        ));
    }
    console.info(format!("Re-signed {} artifact(s).", resigned.len()));

    Ok(())
}

/// Requeue builds whose worker lease ran out, or expire them after their last attempt.
#[command("builds:expire-leases")]
pub async fn expire_leases(console: &mut Console) -> laravel::Result<()> {
    let expired = build_worker::expire_stale_leases().await?;
    console.info(format!("Released {expired} lease(s)."));

    Ok(())
}
