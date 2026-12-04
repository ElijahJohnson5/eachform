//! Acks and the poll loop, with its jittered interval and backoff.

use std::time::Duration;

use super::client::ClientError;
use eachform_protocol::utc::format_utc_seconds;
use eachform_protocol::{AckError, RuntimeAck, RuntimeState};
use tokio::sync::watch;
use tracing::{debug, warn};

use super::{SyncOutcome, Syncer, accept};
use crate::api::Serving;

impl Syncer {
    /// The ack body for the current state.
    #[must_use]
    pub fn ack_body(&self) -> RuntimeAck {
        let runtime = &self.inner.runtime;
        let now = runtime.clock().now();
        let serving = runtime.serving();
        let status = self.status();
        let kill_switch = runtime.kill_switch();
        let kill_switch_error = runtime.kill_switch_error();
        let last_error = status
            .last_error
            .as_ref()
            .map(|refusal| AckError {
                code: refusal.code.to_owned(),
                message: refusal.message.clone(),
                generation: refusal.generation,
            })
            .or_else(|| {
                kill_switch_error.map(|(code, message)| AckError {
                    code: code.to_owned(),
                    message: accept::protocol_message(&message),
                    generation: None,
                })
            });
        let active = match &serving {
            Serving::Active(_) | Serving::Expired(_) => status.active.clone(),
            Serving::Unknown => None,
        };
        let state = match (&serving, status.last_error.is_some()) {
            (Serving::Expired(_), _) => RuntimeState::Expired,
            (_, true) => RuntimeState::Error,
            (Serving::Active(_), false) => RuntimeState::Active,
            (Serving::Unknown, false) => RuntimeState::Unknown,
        };
        let previous_generation = match (&active, status.previous) {
            (Some(active), Some(previous)) if previous < active.generation => Some(previous),
            _ => None,
        };
        RuntimeAck {
            protocol: 1,
            instance_id: self.inner.instance_id.clone(),
            runtime_version: env!("CARGO_PKG_VERSION").to_owned(),
            state,
            active_generation: active.as_ref().map(|active| active.generation),
            active_snapshot: active.map(|active| active.snapshot),
            previous_generation,
            last_error,
            kill_switch: kill_switch.status().cloned(),
            observed_at: format_utc_seconds(now).unwrap_or_else(|| "1970-01-01T00:00:00Z".into()),
        }
    }

    /// Sends one ack (`POST /api/v1/runtime/ack`).
    ///
    /// # Errors
    ///
    /// The control plane could not be reached or refused the ack.
    pub async fn ack(&self) -> Result<RuntimeAck, ClientError> {
        let body = self.ack_body();
        let bytes =
            serde_json::to_vec(&body).map_err(|e| ClientError::Transport(format!("ack: {e}")))?;
        self.inner.client.ack(bytes).await?;
        debug!(state = ?body.state, generation = body.active_generation, "ack sent");
        Ok(body)
    }

    /// Sends an ack in the background, retrying transport errors and 5xx up to three times.
    /// Never blocks the caller (or serving).
    pub fn spawn_ack(&self) {
        let syncer = self.clone();
        tokio::spawn(async move {
            for attempt in 0..3_u32 {
                match syncer.ack().await {
                    Ok(_) => return,
                    Err(ClientError::Status(status)) if status < 500 && status != 429 => {
                        warn!(status, "the control plane refused the ack");
                        return;
                    }
                    Err(error) => {
                        debug!(%error, attempt, "ack failed");
                        tokio::time::sleep(backoff(attempt + 1, Duration::from_secs(10))).await;
                    }
                }
            }
            warn!("ack not delivered; the next heartbeat retries");
        });
    }

    /// The poll loop: polls every `poll_interval` (jittered), backs off while the control plane
    /// is unreachable, and acks after every activation attempt that changed something, whenever
    /// the reported state changes (e.g. the lease ends: `active` → `expired`), as soon as the
    /// control plane is reachable again after an outage (acks sent meanwhile were lost, e.g. a
    /// kill-switch change made offline), and every `heartbeat_interval`, until `shutdown` turns
    /// true.
    pub async fn run(self, mut shutdown: watch::Receiver<bool>) {
        let config = &self.inner.config;
        let mut failures = 0_u32;
        let mut last_reported: Option<SyncOutcome> = None;
        let mut last_state: Option<RuntimeState> = None;
        let mut since_heartbeat = Duration::MAX;
        loop {
            let outcome = self.sync_once().await;
            let reconnected = failures > 0 && !matches!(outcome, SyncOutcome::Unreachable(_));
            let delay = if let SyncOutcome::Unreachable(_) = outcome {
                failures = failures.saturating_add(1);
                backoff(failures, config.max_backoff)
            } else {
                failures = 0;
                jitter(config.poll_interval)
            };
            let attempted = matches!(outcome, SyncOutcome::Activated(_) | SyncOutcome::Refused(_));
            let state = self.ack_body().state;
            let state_changed = last_state != Some(state);
            last_state = Some(state);
            if (attempted && last_reported.as_ref() != Some(&outcome))
                || reconnected
                || state_changed
                || since_heartbeat >= config.heartbeat_interval
            {
                self.spawn_ack();
                since_heartbeat = Duration::ZERO;
            }
            if attempted {
                last_reported = Some(outcome);
            }
            since_heartbeat = since_heartbeat.saturating_add(delay);
            tokio::select! {
                () = tokio::time::sleep(delay) => {}
                changed = shutdown.changed() => {
                    if changed.is_err() || *shutdown.borrow() {
                        return;
                    }
                }
            }
        }
    }
}

/// `base · 2^(attempt−1)` seconds (base 1 s), capped at `max`, then scaled by a random factor in
/// [0.5, 1.0) so many runtimes do not retry in step.
#[must_use]
pub fn backoff(attempt: u32, max: Duration) -> Duration {
    let exponential = Duration::from_secs(1).saturating_mul(
        1_u32
            .checked_shl(attempt.saturating_sub(1).min(20))
            .unwrap_or(u32::MAX),
    );
    let capped = exponential.min(max);
    capped.mul_f64(0.5 + random_unit() / 2.0)
}

/// `interval` scaled by a random factor in [0.9, 1.1).
#[must_use]
pub fn jitter(interval: Duration) -> Duration {
    interval.mul_f64(0.9 + random_unit() / 5.0)
}

/// A random number in [0, 1).
fn random_unit() -> f64 {
    let mut bytes = [0_u8; 4];
    if getrandom::fill(&mut bytes).is_err() {
        return 0.5;
    }
    f64::from(u32::from_le_bytes(bytes)) / (f64::from(u32::MAX) + 1.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backoff_grows_is_capped_and_jittered() {
        let max = Duration::from_secs(60);
        for attempt in 1..=40 {
            let delay = backoff(attempt, max);
            let cap = Duration::from_secs(1 << (attempt - 1).min(20)).min(max);
            assert!(delay >= cap / 2 && delay < cap, "{attempt}: {delay:?}");
        }
        let delay = jitter(Duration::from_secs(10));
        assert!(delay >= Duration::from_secs(9) && delay < Duration::from_secs(11));
    }
}
