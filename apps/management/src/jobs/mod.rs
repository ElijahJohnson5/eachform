use laravel::queue::{Queueable, job};
use laravel::str::Uuid;

use crate::actions::snapshots;

/// Publishes an environment's pending desired-state changes as a new signed generation.
/// Duplicate deliveries are harmless: the outbox is drained under the environment's row lock.
#[derive(Debug, Queueable)]
pub struct PublishSnapshot {
    pub environment_id: Uuid,
}

#[job(name = "snapshots.publish", tries = 5, backoff = [5.seconds(), 30.seconds(), 2.minutes()])]
impl PublishSnapshot {
    async fn handle(self) -> laravel::Result<()> {
        snapshots::deliver(self.environment_id).await?;

        Ok(())
    }
}
