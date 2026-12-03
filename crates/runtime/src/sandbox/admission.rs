//! Admission and execution: guest code runs only on runtime-owned worker threads, admitted per
//! tenant.
//!
//! - **Known native stack.** Wasmtime lets a guest use up to `MAX_WASM_STACK_BYTES` of native
//!   stack below the point where the host enters it. If the calling thread has less than that left,
//!   deep guest recursion hits the thread's guard page and the whole process aborts instead of
//!   trapping (security review finding 3). Guests therefore never run on the caller's thread: each
//!   execution is handed to a worker spawned here with a fixed [`WORKER_STACK_BYTES`] stack, and
//!   the caller blocks until the result comes back. The public API stays synchronous and is safe
//!   to call from any thread, whatever its stack size.
//! - **Bounded.** At most `max_workers` threads exist (spawned on demand, never more), so at most
//!   that many guest executions run at once. Oversubscribing CPUs would turn wall-clock deadlines
//!   into load-dependent outcomes, so excess work queues instead. Time spent queued counts against
//!   the evaluation's deadline; a job whose deadline passes or whose token is cancelled while
//!   queued is withdrawn and never runs.
//! - **Per tenant, fair** (security review finding 4, threat model C16). Each job carries a
//!   tenant key. At most `per_tenant` jobs of one tenant run at once, so one tenant can never hold
//!   every worker; the rest wait in that tenant's own FIFO queue. Free workers serve tenants with
//!   queued work round-robin (one job per turn), so a tenant with one request is not stuck behind
//!   another tenant's backlog.
//! - **Deadlines keep working.** Once a job runs, the guest is interrupted at its deadline or on
//!   cancellation by the epoch callback (≤ 1 tick), so the caller's wait is bounded by the same
//!   deadline as before.

use std::collections::{HashMap, VecDeque};
use std::num::NonZeroUsize;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock, PoisonError};
use std::thread;
use std::time::{Duration, Instant};

use super::engine::MAX_WASM_STACK_BYTES;
use super::state::CancelToken;

/// Native stack size of every guest worker thread: 8x the wasm stack limit, so the guest's
/// 512 KiB plus Wasmtime's entry frames and our host functions always fit.
pub const WORKER_STACK_BYTES: usize = 4 * 1024 * 1024;
const _: () = assert!(WORKER_STACK_BYTES >= 4 * MAX_WASM_STACK_BYTES);

/// How often a queued evaluation re-checks its cancellation token.
const CANCEL_POLL: Duration = Duration::from_millis(5);

/// Whose work a job is. `None` is one shared bucket for work not attributable to a tenant (raw
/// [`GuardModule::run`](super::GuardModule::run) calls, envelope validation).
pub(crate) type Tenant = Option<Arc<str>>;

type Task = Box<dyn FnOnce() + Send>;

struct Job {
    id: u64,
    task: Task,
}

#[derive(Default)]
struct TenantQueue {
    jobs: VecDeque<Job>,
    running: usize,
}

#[derive(Default)]
struct Queue {
    tenants: HashMap<Tenant, TenantQueue>,
    /// Tenants with at least one queued job, in round-robin order.
    rotation: VecDeque<Tenant>,
    /// Jobs queued across all tenants.
    queued: usize,
    next_id: u64,
    /// Worker threads alive.
    workers: usize,
    /// Workers waiting for a job.
    idle: usize,
    shutdown: bool,
}

impl Queue {
    /// Next job by round-robin over tenants that are below `per_tenant` running jobs.
    fn pick(&mut self, per_tenant: usize) -> Option<(Tenant, Job)> {
        for _ in 0..self.rotation.len() {
            let tenant = self.rotation.pop_front()?;
            let Some(entry) = self.tenants.get_mut(&tenant) else {
                continue;
            };
            if entry.running >= per_tenant {
                // At its cap: keeps its queue, goes to the back of the rotation.
                self.rotation.push_back(tenant);
                continue;
            }
            let Some(job) = entry.jobs.pop_front() else {
                continue;
            };
            entry.running += 1;
            self.queued -= 1;
            if !entry.jobs.is_empty() {
                self.rotation.push_back(tenant.clone());
            }
            return Some((tenant, job));
        }
        None
    }

    fn finished(&mut self, tenant: &Tenant) {
        if let Some(entry) = self.tenants.get_mut(tenant) {
            entry.running -= 1;
            if entry.running == 0 && entry.jobs.is_empty() {
                self.tenants.remove(tenant);
            }
        }
    }
}

struct Shared {
    queue: Mutex<Queue>,
    available: Condvar,
    max_workers: usize,
    per_tenant: usize,
    /// Worker thread name prefix.
    name: &'static str,
}

impl Shared {
    fn lock(&self) -> MutexGuard<'_, Queue> {
        self.queue.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// A worker pool. Dropping it (with the engine) stops the idle workers.
pub(crate) struct Admission {
    shared: Arc<Shared>,
}

impl std::fmt::Debug for Admission {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Admission")
            .field("max_workers", &self.shared.max_workers)
            .field("per_tenant", &self.shared.per_tenant)
            .finish_non_exhaustive()
    }
}

/// Why a job did not produce a result.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Refused {
    /// Deadline passed while queued; the job never ran.
    Deadline,
    /// Cancelled while queued; the job never ran.
    Cancelled,
    /// No worker could run it (thread spawn failed), or the worker died mid-job.
    Failed(String),
}

impl Admission {
    /// A pool of at most `max_workers` threads named `<name>-<n>`, running at most `per_tenant`
    /// jobs of one tenant at once.
    pub(crate) fn new(name: &'static str, max_workers: usize, per_tenant: usize) -> Self {
        let max_workers = max_workers.max(1);
        Self {
            shared: Arc::new(Shared {
                queue: Mutex::new(Queue::default()),
                available: Condvar::new(),
                max_workers,
                per_tenant: per_tenant.clamp(1, max_workers),
                name,
            }),
        }
    }

    /// Runs `task` on a worker thread on behalf of `tenant` and waits for its result.
    ///
    /// While queued, the job is withdrawn when `deadline` passes or `cancel` fires. Once running,
    /// the task itself must stop by `deadline` (guest executions do, through the epoch callback).
    pub(crate) fn execute<T: Send + 'static>(
        &self,
        tenant: &Tenant,
        deadline: Instant,
        cancel: &CancelToken,
        task: impl FnOnce() -> T + Send + 'static,
    ) -> Result<T, Refused> {
        if cancel.is_cancelled() {
            return Err(Refused::Cancelled);
        }
        if Instant::now() >= deadline {
            return Err(Refused::Deadline);
        }
        let (sender, receiver) = mpsc::sync_channel(1);
        let job = Box::new(move || {
            // The caller may have stopped listening; nothing to do then.
            let _ = sender.send(task());
        });
        let id = self.submit(tenant, job)?;
        loop {
            let wait = deadline
                .saturating_duration_since(Instant::now())
                .min(CANCEL_POLL);
            match receiver.recv_timeout(wait) {
                Ok(value) => return Ok(value),
                Err(RecvTimeoutError::Disconnected) => return Err(lost()),
                Err(RecvTimeoutError::Timeout) => {}
            }
            let refused = if cancel.is_cancelled() {
                Refused::Cancelled
            } else if Instant::now() >= deadline {
                Refused::Deadline
            } else {
                continue;
            };
            if self.withdraw(tenant, id) {
                return Err(refused);
            }
            // Already running: the guest sees the cancel flag or deadline at the next epoch
            // tick and returns promptly.
            return receiver.recv().map_err(|_| lost());
        }
    }

    fn submit(&self, tenant: &Tenant, task: Task) -> Result<u64, Refused> {
        let mut queue = self.shared.lock();
        let id = queue.next_id;
        queue.next_id = queue.next_id.wrapping_add(1);
        let entry = queue.tenants.entry(tenant.clone()).or_default();
        entry.jobs.push_back(Job { id, task });
        if entry.jobs.len() == 1 {
            queue.rotation.push_back(tenant.clone());
        }
        queue.queued += 1;
        if queue.idle < queue.queued && queue.workers < self.shared.max_workers {
            match self.spawn_worker(queue.workers) {
                Ok(()) => queue.workers += 1,
                // With at least one worker alive the job still runs, just later.
                Err(error) if queue.workers == 0 => {
                    remove(&mut queue, tenant, id);
                    return Err(Refused::Failed(format!(
                        "cannot start a guest worker: {error}"
                    )));
                }
                Err(_) => {}
            }
        }
        self.shared.available.notify_one();
        Ok(id)
    }

    /// Removes a still-queued job. `false` if a worker already took it.
    fn withdraw(&self, tenant: &Tenant, id: u64) -> bool {
        remove(&mut self.shared.lock(), tenant, id)
    }

    fn spawn_worker(&self, index: usize) -> std::io::Result<()> {
        let shared = Arc::clone(&self.shared);
        thread::Builder::new()
            .name(format!("{}-{index}", self.shared.name))
            .stack_size(WORKER_STACK_BYTES)
            .spawn(move || work(&shared))
            .map(drop)
    }
}

impl Drop for Admission {
    fn drop(&mut self) {
        self.shared.lock().shutdown = true;
        self.shared.available.notify_all();
    }
}

/// Removes job `id` from `tenant`'s queue, keeping the bookkeeping consistent.
fn remove(queue: &mut Queue, tenant: &Tenant, id: u64) -> bool {
    let Some(entry) = queue.tenants.get_mut(tenant) else {
        return false;
    };
    let before = entry.jobs.len();
    entry.jobs.retain(|job| job.id != id);
    if entry.jobs.len() == before {
        return false;
    }
    let (now_empty, idle) = (entry.jobs.is_empty(), entry.running == 0);
    queue.queued -= 1;
    if now_empty {
        queue.rotation.retain(|t| t != tenant);
        if idle {
            queue.tenants.remove(tenant);
        }
    }
    true
}

/// Process-wide pool for host-side work on untrusted bytes before the tenant is known (envelope
/// validation: bounded at 64 KiB and depth 32, but schema compilation on first use alone needs
/// ~200 KiB of stack in a debug build). Same fixed stack as the guest workers; one thread per
/// CPU at most, spawned on demand, one FIFO. Jobs here are short and never wait on other jobs.
pub(crate) fn host_pool() -> &'static Admission {
    static POOL: OnceLock<Admission> = OnceLock::new();
    POOL.get_or_init(|| {
        let cpus = thread::available_parallelism().map_or(4, NonZeroUsize::get);
        Admission::new("guard-host", cpus, cpus)
    })
}

fn lost() -> Refused {
    Refused::Failed("guest worker stopped before returning a result".into())
}

/// Worker loop: take the next admissible job, run it, repeat until the pool shuts down.
fn work(shared: &Shared) {
    loop {
        let (tenant, job) = {
            let mut queue = shared.lock();
            loop {
                if queue.shutdown {
                    queue.workers -= 1;
                    return;
                }
                if let Some(next) = queue.pick(shared.per_tenant) {
                    break next;
                }
                queue.idle += 1;
                queue = shared
                    .available
                    .wait(queue)
                    .unwrap_or_else(PoisonError::into_inner);
                queue.idle -= 1;
            }
        };
        // A panic inside the job drops its result sender, so its caller fails closed; the
        // worker itself keeps serving.
        let _ = catch_unwind(AssertUnwindSafe(job.task));
        let mut queue = shared.lock();
        queue.finished(&tenant);
        // The tenant may have been at its cap with work queued that an idle worker can now take.
        if queue.queued > 0 {
            shared.available.notify_one();
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;

    fn far() -> Instant {
        Instant::now() + Duration::from_secs(10)
    }

    fn tenant(name: &str) -> Tenant {
        Some(Arc::from(name))
    }

    /// Callers get their result before the worker updates its bookkeeping; wait for that, then
    /// require that nothing leaked (no tenant entries, rotation or queued count left over).
    fn assert_settles(pool: &Admission) {
        let since = Instant::now();
        loop {
            {
                let queue = pool.shared.lock();
                if queue.tenants.is_empty() && queue.rotation.is_empty() && queue.queued == 0 {
                    return;
                }
            }
            assert!(
                since.elapsed() < Duration::from_secs(2),
                "bookkeeping leaked"
            );
            thread::sleep(Duration::from_millis(1));
        }
    }

    #[test]
    fn runs_on_a_worker_with_the_fixed_stack_name() {
        let pool = Admission::new("test-worker", 2, 2);
        let name = pool
            .execute(&None, far(), &CancelToken::new(), || {
                thread::current().name().map(str::to_owned)
            })
            .unwrap();
        assert_eq!(name.as_deref(), Some("test-worker-0"));
    }

    #[test]
    fn never_spawns_more_than_max_workers() {
        let pool = Arc::new(Admission::new("test-worker", 3, 3));
        let callers: Vec<_> = (0..12)
            .map(|i| {
                let pool = Arc::clone(&pool);
                thread::spawn(move || {
                    pool.execute(
                        &tenant(&format!("t{}", i % 4)),
                        far(),
                        &CancelToken::new(),
                        || {
                            thread::sleep(Duration::from_millis(20));
                        },
                    )
                })
            })
            .collect();
        for caller in callers {
            caller.join().unwrap().unwrap();
        }
        assert_eq!(pool.shared.lock().workers, 3);
        assert_settles(&pool);
    }

    #[test]
    fn queued_job_is_withdrawn_at_its_deadline_or_on_cancel() {
        let pool = Arc::new(Admission::new("test-worker", 1, 1));
        let blocker = {
            let pool = Arc::clone(&pool);
            thread::spawn(move || {
                pool.execute(&None, far(), &CancelToken::new(), || {
                    thread::sleep(Duration::from_millis(300));
                })
            })
        };
        thread::sleep(Duration::from_millis(50));
        let soon = Instant::now() + Duration::from_millis(20);
        let ran = Arc::new(Mutex::new(false));
        let flag = Arc::clone(&ran);
        let result = pool.execute(&tenant("b"), soon, &CancelToken::new(), move || {
            *flag.lock().unwrap() = true;
        });
        assert_eq!(result, Err(Refused::Deadline));

        let cancel = CancelToken::new();
        let canceller = {
            let cancel = cancel.clone();
            thread::spawn(move || {
                thread::sleep(Duration::from_millis(20));
                cancel.cancel();
            })
        };
        assert_eq!(
            pool.execute(&tenant("b"), far(), &cancel, || ()),
            Err(Refused::Cancelled)
        );
        canceller.join().unwrap();
        blocker.join().unwrap().unwrap();
        assert!(!*ran.lock().unwrap(), "a withdrawn job must never run");
        assert_settles(&pool);
    }

    #[test]
    fn a_panicking_job_fails_closed_and_the_worker_survives() {
        let pool = Admission::new("test-worker", 1, 1);
        let result: Result<(), _> =
            pool.execute(&None, far(), &CancelToken::new(), || panic!("job panicked"));
        assert!(matches!(result, Err(Refused::Failed(_))), "{result:?}");
        assert_eq!(pool.execute(&None, far(), &CancelToken::new(), || 7), Ok(7));
        assert_eq!(pool.shared.lock().workers, 1);
    }

    #[test]
    fn one_tenant_never_runs_more_than_its_cap() {
        let pool = Arc::new(Admission::new("test-worker", 4, 2));
        let running = Arc::new(AtomicUsize::new(0));
        let peak = Arc::new(AtomicUsize::new(0));
        let callers: Vec<_> = (0..10)
            .map(|_| {
                let (pool, running, peak) =
                    (Arc::clone(&pool), Arc::clone(&running), Arc::clone(&peak));
                thread::spawn(move || {
                    pool.execute(&tenant("a"), far(), &CancelToken::new(), move || {
                        let now = running.fetch_add(1, Ordering::SeqCst) + 1;
                        peak.fetch_max(now, Ordering::SeqCst);
                        thread::sleep(Duration::from_millis(10));
                        running.fetch_sub(1, Ordering::SeqCst);
                    })
                })
            })
            .collect();
        for caller in callers {
            caller.join().unwrap().unwrap();
        }
        assert_eq!(peak.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn tenants_with_queued_work_are_served_round_robin() {
        // One worker, held by a blocker while tenant a queues 4 jobs and then tenant b 1 job.
        // FIFO would run b last; round-robin runs it second.
        let pool = Arc::new(Admission::new("test-worker", 1, 1));
        let order = Arc::new(Mutex::new(Vec::new()));
        let blocker = {
            let pool = Arc::clone(&pool);
            thread::spawn(move || {
                pool.execute(&None, far(), &CancelToken::new(), || {
                    thread::sleep(Duration::from_millis(100));
                })
            })
        };
        thread::sleep(Duration::from_millis(20));
        let mut callers = Vec::new();
        for name in ["a", "a", "a", "a", "b"] {
            let (worker_pool, order) = (Arc::clone(&pool), Arc::clone(&order));
            callers.push(thread::spawn(move || {
                worker_pool.execute(&tenant(name), far(), &CancelToken::new(), move || {
                    order.lock().unwrap().push(name);
                })
            }));
            // Make the submission order deterministic.
            while pool.shared.lock().queued < callers.len() {
                thread::yield_now();
            }
        }
        blocker.join().unwrap().unwrap();
        for caller in callers {
            caller.join().unwrap().unwrap();
        }
        assert_eq!(*order.lock().unwrap(), ["a", "b", "a", "a", "a"]);
    }
}
