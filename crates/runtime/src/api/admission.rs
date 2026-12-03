//! Per-tenant admission of guard evaluations at the API layer (WP-P1R finding 3).
//!
//! An evaluation holds one of [`ApiOptions::max_inflight_evaluations`](super::ApiOptions) global
//! permits (and a blocking thread) while the sandbox's own fair admission queues and runs it. If
//! the global permit were taken first, one tenant with a slow guard, or simply many users, could
//! hold every permit while its jobs wait in its own sandbox queue, and every other tenant would
//! time out waiting for a permit. So a request first takes one of its tenant's
//! [`ApiOptions::max_inflight_evaluations_per_tenant`](super::ApiOptions) slots, and only then
//! the global permit:
//!
//! - A tenant's excess waits on its **own** gate, holding nothing shared, and ends `timeout` at
//!   its hook budget. It never queues for the global permit ahead of other tenants.
//! - The global semaphore is FIFO, and each tenant has at most `per_tenant` entries in it
//!   (holding or waiting). With `T` busy tenants, a request waits behind at most
//!   `T × per_tenant − global` others, each held for at most a hook budget. A tenant with nothing
//!   installed still needs a permit (envelope validation runs on a blocking thread), but it only
//!   queues behind that bounded set.
//! - The global bound stays: at most `max_inflight_evaluations` evaluations run at once.
//!
//! Gates are created on first use and removed when their last user leaves, so the map holds only
//! tenants with requests in flight (bounded by the connection limit).

use std::collections::HashMap;
use std::sync::{Arc, Mutex, PoisonError};

use tokio::sync::{OwnedSemaphorePermit, Semaphore};

/// Per-tenant evaluation gates.
#[derive(Debug)]
pub(crate) struct TenantGates {
    per_tenant: usize,
    gates: Mutex<HashMap<Arc<str>, Gate>>,
}

#[derive(Debug)]
struct Gate {
    semaphore: Arc<Semaphore>,
    /// Requests holding or waiting for this gate.
    users: usize,
}

/// A tenant slot; released (and the gate removed when unused) on drop.
#[derive(Debug)]
pub(crate) struct TenantPermit<'a> {
    // Field order matters: the permit is released before the ticket leaves the gate.
    _permit: OwnedSemaphorePermit,
    _ticket: Ticket<'a>,
}

/// Membership of one gate, held while waiting and while running.
#[derive(Debug)]
struct Ticket<'a> {
    gates: &'a TenantGates,
    key: Arc<str>,
    semaphore: Arc<Semaphore>,
}

impl TenantGates {
    /// Gates admitting at most `per_tenant` (at least 1) evaluations of one tenant at once.
    pub(crate) fn new(per_tenant: usize) -> Self {
        Self {
            per_tenant: per_tenant.max(1),
            gates: Mutex::new(HashMap::new()),
        }
    }

    /// Waits for one of `key`'s slots. Cancel-safe: dropping the future leaves the gate.
    pub(crate) async fn acquire(&self, key: &str) -> Option<TenantPermit<'_>> {
        let ticket = self.enter(key);
        let permit = Arc::clone(&ticket.semaphore).acquire_owned().await.ok()?;
        Some(TenantPermit {
            _permit: permit,
            _ticket: ticket,
        })
    }

    /// Tenants with requests holding or waiting for a slot.
    #[cfg(test)]
    fn tenants(&self) -> usize {
        self.lock().len()
    }

    fn enter(&self, key: &str) -> Ticket<'_> {
        let mut gates = self.lock();
        let key: Arc<str> = gates
            .get_key_value(key)
            .map_or_else(|| Arc::from(key), |(key, _)| Arc::clone(key));
        let gate = gates.entry(Arc::clone(&key)).or_insert_with(|| Gate {
            semaphore: Arc::new(Semaphore::new(self.per_tenant)),
            users: 0,
        });
        gate.users += 1;
        Ticket {
            gates: self,
            key,
            semaphore: Arc::clone(&gate.semaphore),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<Arc<str>, Gate>> {
        self.gates.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

impl Drop for Ticket<'_> {
    fn drop(&mut self) {
        let mut gates = self.gates.lock();
        if let Some(gate) = gates.get_mut(&self.key) {
            gate.users = gate.users.saturating_sub(1);
            if gate.users == 0 {
                gates.remove(&self.key);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    #[tokio::test]
    async fn caps_each_tenant_separately_and_forgets_idle_tenants() {
        let gates = TenantGates::new(2);
        let a1 = gates.acquire("a").await.unwrap();
        let a2 = gates.acquire("a").await.unwrap();
        // Tenant a is at its cap: a third request waits ...
        let blocked = tokio::time::timeout(Duration::from_millis(20), gates.acquire("a")).await;
        assert!(blocked.is_err());
        // ... while tenant b is admitted at once.
        let b1 = tokio::time::timeout(Duration::from_millis(500), gates.acquire("b"))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(gates.tenants(), 2);
        drop(a1);
        let a3 = tokio::time::timeout(Duration::from_millis(500), gates.acquire("a"))
            .await
            .unwrap()
            .unwrap();
        drop((a2, a3, b1));
        // The timed-out waiter and the finished requests all left their gates.
        assert_eq!(gates.tenants(), 0);
    }

    #[test]
    fn the_per_tenant_cap_always_leaves_a_global_permit() {
        let options = |global, per_tenant| super::super::ApiOptions {
            max_inflight_evaluations: global,
            max_inflight_evaluations_per_tenant: per_tenant,
            ..super::super::ApiOptions::default()
        };
        assert_eq!(options(64, 8).effective_per_tenant_evaluations(), 8);
        assert_eq!(options(64, 64).effective_per_tenant_evaluations(), 63);
        assert_eq!(options(2, 8).effective_per_tenant_evaluations(), 1);
        assert_eq!(options(1, 8).effective_per_tenant_evaluations(), 1);
        assert_eq!(options(4, 0).effective_per_tenant_evaluations(), 1);
    }

    #[tokio::test]
    async fn a_cancelled_waiter_leaves_its_gate() {
        let gates = TenantGates::new(1);
        let held = gates.acquire("a").await.unwrap();
        for _ in 0..3 {
            let waited = tokio::time::timeout(Duration::from_millis(5), gates.acquire("a")).await;
            assert!(waited.is_err());
        }
        assert_eq!(gates.tenants(), 1);
        drop(held);
        assert_eq!(gates.tenants(), 0);
    }
}
