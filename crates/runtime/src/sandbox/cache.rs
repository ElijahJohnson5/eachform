//! Digest-keyed compiled-module cache: bounded, least-recently-used eviction, single-flight loads
//! (H1a, review finding F8).
//!
//! - Concurrent loads of one digest compile once: the first caller loads, the others wait for its
//!   result (success or error) instead of compiling the same bytes again.
//! - The cache holds at most [`CacheLimits::max_modules`] modules and roughly
//!   [`CacheLimits::max_bytes`]; inserting past either evicts the least recently used. Evicting
//!   only drops the cache's reference: a module that is in use stays valid (`Arc`), and loading
//!   it again recompiles it under the compile budget.
//! - Failures are not cached; a module that failed is compiled again on the next load.

use std::collections::HashMap;
use std::sync::{Arc, Condvar, Mutex, PoisonError};

use super::engine::VerifyError;

/// Bounds on the compiled-module cache.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CacheLimits {
    /// Compiled modules kept.
    pub max_modules: usize,
    /// Approximate bytes kept (compiled image + module bytes per entry).
    pub max_bytes: u64,
}

impl Default for CacheLimits {
    fn default() -> Self {
        Self {
            max_modules: 256,
            max_bytes: 2 * 1024 * 1024 * 1024,
        }
    }
}

/// Counters for one engine's loads (monotonic, except the `cached_*` gauges).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct CacheStats {
    /// Loads answered from the cache, including callers that waited for another's load.
    pub hits: u64,
    /// Loads that compiled (successfully or not).
    pub misses: u64,
    /// Entries evicted to stay within [`CacheLimits`].
    pub evictions: u64,
    /// Modules cached now.
    pub cached_modules: usize,
    /// Approximate bytes cached now.
    pub cached_bytes: u64,
}

type Outcome<T> = Result<Arc<T>, VerifyError>;

/// One in-progress load that other callers can wait for.
struct Flight<T> {
    outcome: Mutex<Option<Outcome<T>>>,
    done: Condvar,
}

impl<T> Flight<T> {
    fn wait(&self) -> Outcome<T> {
        let mut outcome = self.outcome.lock().unwrap_or_else(PoisonError::into_inner);
        loop {
            if let Some(outcome) = outcome.as_ref() {
                return outcome.clone();
            }
            outcome = self
                .done
                .wait(outcome)
                .unwrap_or_else(PoisonError::into_inner);
        }
    }

    fn finish(&self, result: Outcome<T>) {
        *self.outcome.lock().unwrap_or_else(PoisonError::into_inner) = Some(result);
        self.done.notify_all();
    }
}

enum Slot<T> {
    Ready {
        value: Arc<T>,
        weight: u64,
        last_used: u64,
    },
    Loading(Arc<Flight<T>>),
}

struct State<T> {
    slots: HashMap<String, Slot<T>>,
    clock: u64,
    stats: CacheStats,
}

/// Bounded, single-flight cache from digest to compiled module.
pub(crate) struct ModuleCache<T> {
    limits: CacheLimits,
    state: Mutex<State<T>>,
}

impl<T> std::fmt::Debug for ModuleCache<T> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ModuleCache")
            .field("limits", &self.limits)
            .field("stats", &self.stats())
            .finish_non_exhaustive()
    }
}

enum Role<T> {
    Hit(Arc<T>),
    Wait(Arc<Flight<T>>),
    Lead(Arc<Flight<T>>),
}

impl<T> ModuleCache<T> {
    pub(crate) fn new(limits: CacheLimits) -> Self {
        Self {
            limits,
            state: Mutex::new(State {
                slots: HashMap::new(),
                clock: 0,
                stats: CacheStats::default(),
            }),
        }
    }

    pub(crate) fn stats(&self) -> CacheStats {
        self.lock().stats
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, State<T>> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Returns the cached value for `key`, waits for an in-progress load of it, or runs `load`
    /// (which returns the value and its approximate size in bytes) and caches the result.
    pub(crate) fn get_or_load(
        &self,
        key: &str,
        load: impl FnOnce() -> Result<(T, u64), VerifyError>,
    ) -> Outcome<T> {
        let role = {
            let mut state = self.lock();
            state.clock += 1;
            let now = state.clock;
            match state.slots.get_mut(key) {
                Some(Slot::Ready {
                    value, last_used, ..
                }) => {
                    *last_used = now;
                    let value = Arc::clone(value);
                    state.stats.hits += 1;
                    Role::Hit(value)
                }
                Some(Slot::Loading(flight)) => {
                    let flight = Arc::clone(flight);
                    state.stats.hits += 1;
                    Role::Wait(flight)
                }
                None => {
                    let flight = Arc::new(Flight {
                        outcome: Mutex::new(None),
                        done: Condvar::new(),
                    });
                    state
                        .slots
                        .insert(key.to_owned(), Slot::Loading(Arc::clone(&flight)));
                    state.stats.misses += 1;
                    Role::Lead(flight)
                }
            }
        };
        match role {
            Role::Hit(value) => Ok(value),
            Role::Wait(flight) => flight.wait(),
            Role::Lead(flight) => {
                // Publishes an error to waiters if `load` panics.
                let mut guard = LeadGuard {
                    cache: self,
                    key,
                    flight: &flight,
                    done: false,
                };
                let outcome = load().map(|(value, weight)| (Arc::new(value), weight));
                guard.done = true;
                self.complete(key, &flight, outcome)
            }
        }
    }

    fn complete(
        &self,
        key: &str,
        flight: &Flight<T>,
        outcome: Result<(Arc<T>, u64), VerifyError>,
    ) -> Outcome<T> {
        let result = {
            let mut state = self.lock();
            match outcome {
                Ok((value, weight)) => {
                    state.clock += 1;
                    let last_used = state.clock;
                    state.slots.insert(
                        key.to_owned(),
                        Slot::Ready {
                            value: Arc::clone(&value),
                            weight,
                            last_used,
                        },
                    );
                    state.stats.cached_modules += 1;
                    state.stats.cached_bytes = state.stats.cached_bytes.saturating_add(weight);
                    self.evict(&mut state);
                    Ok(value)
                }
                Err(error) => {
                    state.slots.remove(key);
                    Err(error)
                }
            }
        };
        flight.finish(result.clone());
        result
    }

    /// Evicts least-recently-used ready entries until both limits hold. The entry just inserted
    /// is the most recent, so it goes last (and only if it alone exceeds `max_bytes`).
    fn evict(&self, state: &mut State<T>) {
        while state.stats.cached_modules > self.limits.max_modules
            || state.stats.cached_bytes > self.limits.max_bytes
        {
            let oldest = state
                .slots
                .iter()
                .filter_map(|(key, slot)| match slot {
                    Slot::Ready { last_used, .. } => Some((*last_used, key)),
                    Slot::Loading(_) => None,
                })
                .min()
                .map(|(_, key)| key.clone());
            let Some(key) = oldest else { break };
            if let Some(Slot::Ready { weight, .. }) = state.slots.remove(&key) {
                state.stats.cached_modules -= 1;
                state.stats.cached_bytes = state.stats.cached_bytes.saturating_sub(weight);
                state.stats.evictions += 1;
            }
        }
    }
}

struct LeadGuard<'a, T> {
    cache: &'a ModuleCache<T>,
    key: &'a str,
    flight: &'a Flight<T>,
    done: bool,
}

impl<T> Drop for LeadGuard<'_, T> {
    fn drop(&mut self) {
        if !self.done {
            let error = VerifyError::Probe("module load panicked".into());
            let _waiters_see_it = self.cache.complete(self.key, self.flight, Err(error));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Barrier;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::thread;
    use std::time::Duration;

    fn cache(max_modules: usize, max_bytes: u64) -> ModuleCache<String> {
        ModuleCache::new(CacheLimits {
            max_modules,
            max_bytes,
        })
    }

    fn load(cache: &ModuleCache<String>, key: &str, weight: u64) -> Arc<String> {
        cache
            .get_or_load(key, || Ok((key.to_owned(), weight)))
            .expect("loads")
    }

    #[test]
    fn concurrent_loads_of_one_key_run_once() {
        let cache = cache(8, u64::MAX);
        let loads = AtomicUsize::new(0);
        let barrier = Barrier::new(16);
        thread::scope(|scope| {
            for _ in 0..16 {
                scope.spawn(|| {
                    barrier.wait();
                    let value = cache
                        .get_or_load("k", || {
                            loads.fetch_add(1, Ordering::SeqCst);
                            thread::sleep(Duration::from_millis(50));
                            Ok(("v".to_owned(), 1))
                        })
                        .expect("loads");
                    assert_eq!(*value, "v");
                });
            }
        });
        assert_eq!(loads.load(Ordering::SeqCst), 1);
        let stats = cache.stats();
        assert_eq!((stats.misses, stats.hits), (1, 15));
    }

    #[test]
    fn waiters_share_a_failure_and_it_is_not_cached() {
        let cache = cache(8, u64::MAX);
        let error = VerifyError::Compile("nope".into());
        let loads = AtomicUsize::new(0);
        let barrier = Barrier::new(4);
        thread::scope(|scope| {
            for _ in 0..4 {
                scope.spawn(|| {
                    barrier.wait();
                    let result = cache.get_or_load("k", || {
                        loads.fetch_add(1, Ordering::SeqCst);
                        thread::sleep(Duration::from_millis(50));
                        Err(error.clone())
                    });
                    assert_eq!(result.unwrap_err(), error);
                });
            }
        });
        assert_eq!(loads.load(Ordering::SeqCst), 1);
        assert_eq!(cache.stats().cached_modules, 0);
        // The next load tries again.
        assert_eq!(*load(&cache, "k", 1), "k");
        assert_eq!(cache.stats().misses, 2);
    }

    #[test]
    fn panicking_load_releases_waiters() {
        let cache = cache(8, u64::MAX);
        let panicked = thread::scope(|scope| {
            scope
                .spawn(|| cache.get_or_load("k", || panic!("compiler bug")))
                .join()
        });
        assert!(panicked.is_err());
        assert!(cache.stats().cached_modules == 0);
        assert_eq!(*load(&cache, "k", 1), "k");
    }

    #[test]
    fn evicts_least_recently_used_by_count() {
        let cache = cache(2, u64::MAX);
        let a = load(&cache, "a", 1);
        load(&cache, "b", 1);
        load(&cache, "a", 1); // a is now more recent than b
        load(&cache, "c", 1); // evicts b
        let stats = cache.stats();
        assert_eq!((stats.cached_modules, stats.evictions), (2, 1));
        load(&cache, "a", 1);
        assert_eq!(cache.stats().misses, 3, "a stayed cached");
        load(&cache, "b", 1);
        assert_eq!(cache.stats().misses, 4, "b was evicted");
        // An evicted value someone holds stays valid.
        assert_eq!(*a, "a");
    }

    #[test]
    fn evicts_by_bytes_and_never_keeps_an_oversized_entry() {
        let cache = cache(100, 10);
        load(&cache, "a", 4);
        load(&cache, "b", 4);
        load(&cache, "c", 4); // 12 > 10: evicts a
        let stats = cache.stats();
        assert_eq!((stats.cached_modules, stats.cached_bytes), (2, 8));
        let big = load(&cache, "big", 11); // evicts everything, itself included
        let stats = cache.stats();
        assert_eq!((stats.cached_modules, stats.cached_bytes), (0, 0));
        assert_eq!(*big, "big");
    }
}
