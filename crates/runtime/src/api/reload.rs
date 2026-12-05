//! Local-mode reloads of the installation config: one generation at a time, with a watchdog.

use std::path::Path;
use std::sync::atomic::Ordering;
use std::sync::{Arc, PoisonError};
use std::time::Duration;

use super::active::Active;
use super::{Runtime, Source, State};
use crate::installations::{ConfigError, Installations};

/// At most this many reloads run at once: one that hangs past its watchdog, and the next. Any
/// further reload fails (state unknown) until one of them finishes.
const MAX_RUNNING_RELOADS: usize = 2;

/// Reload bookkeeping, under one lock with the state change.
#[derive(Debug, Default)]
pub(super) struct Reloads {
    /// The most recent reload attempt; an older attempt finishing late is discarded.
    pub(super) latest: u64,
    /// The highest generation ever activated, and its content digest (spec §10: generations only
    /// move forward; a rollback is a new, higher generation).
    pub(super) activated: Option<(u64, String)>,
}

/// Counts a reload as running until dropped (also if loading panics).
struct RunningReload(Runtime);

impl RunningReload {
    fn enter(runtime: Runtime) -> Self {
        runtime.inner.reloads_running.fetch_add(1, Ordering::AcqRel);
        Self(runtime)
    }
}

impl Drop for RunningReload {
    fn drop(&mut self) {
        self.0.inner.reloads_running.fetch_sub(1, Ordering::AcqRel);
    }
}

impl Runtime {
    fn config_path(&self) -> Result<&Path, ConfigError> {
        match &self.inner.source {
            Source::Local(path) => Ok(path),
            Source::Managed => Err(ConfigError::new(
                "managed mode has no configuration file to reload",
            )),
        }
    }

    /// Reloads the configuration file. On success the new generation becomes active for new
    /// requests (in-flight requests keep the one they pinned); on failure the state becomes
    /// **unknown** (guards answer 503) until a later reload succeeds. Blocking; the binary uses
    /// [`Self::reload_with_timeout`].
    ///
    /// A configuration whose generation is lower than the highest one activated so far, or
    /// equal to it with different content, is refused and the active state is kept (WP-P1R
    /// finding 13; spec §10: a rollback is a new, higher generation).
    ///
    /// # Errors
    ///
    /// The configuration is invalid, or its generation does not move forward.
    pub fn reload(&self) -> Result<u64, ConfigError> {
        let config_path = self.config_path()?;
        let attempt = self.begin_reload();
        let loaded = Installations::load(config_path, &self.inner.engine);
        self.finish_reload(attempt, loaded)
    }

    /// [`Self::reload`] on a blocking thread, with a watchdog: if loading has not finished
    /// within `timeout` the state becomes **unknown** at once and the late result, whatever it
    /// is, is discarded (WP-P1R finding 8). While a hung load still runs, one more reload may
    /// start; beyond that, reloads fail until one finishes.
    ///
    /// # Errors
    ///
    /// As [`Self::reload`], or the reload timed out or could not start.
    pub async fn reload_with_timeout(&self, timeout: Duration) -> Result<u64, ConfigError> {
        let config_path = self.config_path()?.to_path_buf();
        let attempt = self.begin_reload();
        if self.inner.reloads_running.load(Ordering::Acquire) >= MAX_RUNNING_RELOADS {
            return self.fail_reload(
                attempt,
                ConfigError::new("earlier reloads are still running"),
            );
        }
        let running = RunningReload::enter(self.clone());
        let started = tokio::time::Instant::now();
        let task = tokio::task::spawn_blocking(move || {
            Installations::load(&config_path, &running.0.inner.engine)
        });
        let overran = || {
            ConfigError::new(format!(
                "the reload did not finish within {} ms",
                timeout.as_millis()
            ))
        };
        match tokio::time::timeout(timeout, task).await {
            // The timer is checked after the task, at millisecond granularity, so a load can win
            // the race just past its deadline; past the deadline it overran all the same.
            Ok(Ok(_)) if started.elapsed() >= timeout => self.fail_reload(attempt, overran()),
            Ok(Ok(loaded)) => self.finish_reload(attempt, loaded),
            Ok(Err(_)) => self.fail_reload(attempt, ConfigError::new("the reload task failed")),
            Err(_) => self.fail_reload(attempt, overran()),
        }
    }

    fn begin_reload(&self) -> u64 {
        let mut reloads = self.lock_reloads();
        reloads.latest += 1;
        reloads.latest
    }

    /// Activates `loaded` if `attempt` is still the latest reload and its generation moves
    /// forward; makes the state unknown if loading failed.
    fn finish_reload(
        &self,
        attempt: u64,
        loaded: Result<Installations, ConfigError>,
    ) -> Result<u64, ConfigError> {
        let installations = match loaded {
            Ok(installations) => installations,
            Err(error) => return self.fail_reload(attempt, error),
        };
        let mut reloads = self.lock_reloads();
        if reloads.latest != attempt {
            tracing::warn!("a newer reload started; discarding this one");
            return Err(ConfigError::new("superseded by a newer reload"));
        }
        let generation = installations.generation();
        let digest = installations.content_digest();
        if let Some((active, active_digest)) = &reloads.activated {
            let refused = if generation < *active {
                Some(format!(
                    "generation {generation} is lower than generation {active}, which was already activated"
                ))
            } else if generation == *active && digest != active_digest {
                Some(format!(
                    "generation {generation} was already activated with different content; raise the generation"
                ))
            } else {
                None
            };
            if let Some(reason) = refused {
                tracing::error!(
                    generation,
                    activated = *active,
                    "installation reload refused: {reason}; the current state is kept"
                );
                return Err(ConfigError::new(reason));
            }
        }
        reloads.activated = Some((generation, digest.to_owned()));
        self.set_state(State::Known(Arc::new(Active::local(installations))));
        drop(reloads);
        self.report_kill_switch_issues();
        tracing::info!(generation, "installations reloaded");
        Ok(generation)
    }

    /// Makes the state unknown, unless a newer reload has started since `attempt`.
    fn fail_reload(&self, attempt: u64, error: ConfigError) -> Result<u64, ConfigError> {
        let reloads = self.lock_reloads();
        if reloads.latest == attempt {
            self.set_state(State::Unknown);
            tracing::error!(%error, "installation reload failed; installation state is unknown");
        } else {
            tracing::warn!(%error, "a superseded installation reload failed");
        }
        Err(error)
    }

    fn lock_reloads(&self) -> std::sync::MutexGuard<'_, Reloads> {
        self.inner
            .reloads
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }
}
