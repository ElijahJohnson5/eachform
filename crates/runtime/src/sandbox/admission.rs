//! Admission and execution: guest code runs only on runtime-owned worker threads.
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
//! - **Deadlines keep working.** Once a job runs, the guest is interrupted at its deadline or on
//!   cancellation by the epoch callback (≤ 1 tick), so the caller's wait is bounded by the same
//!   deadline as before.

use std::collections::VecDeque;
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

type Task = Box<dyn FnOnce() + Send>;

struct Job {
    id: u64,
    task: Task,
}

#[derive(Default)]
struct Queue {
    jobs: VecDeque<Job>,
    next_id: u64,
    /// Worker threads alive.
    workers: usize,
    /// Workers waiting for a job.
    idle: usize,
    shutdown: bool,
}

struct Shared {
    queue: Mutex<Queue>,
    available: Condvar,
    max_workers: usize,
    /// Worker thread name prefix.
    name: &'static str,
}

impl Shared {
    fn lock(&self) -> MutexGuard<'_, Queue> {
        self.queue.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// The engine's worker pool. Dropping it (with the engine) stops the idle workers.
pub(crate) struct Admission {
    shared: Arc<Shared>,
}

impl std::fmt::Debug for Admission {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Admission")
            .field("max_workers", &self.shared.max_workers)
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
    pub(crate) fn new(name: &'static str, max_workers: usize) -> Self {
        Self {
            shared: Arc::new(Shared {
                queue: Mutex::new(Queue::default()),
                available: Condvar::new(),
                max_workers: max_workers.max(1),
                name,
            }),
        }
    }

    /// Runs `task` on a worker thread and waits for its result.
    ///
    /// While queued, the job is withdrawn when `deadline` passes or `cancel` fires. Once running,
    /// the task itself must stop by `deadline` (guest executions do, through the epoch callback).
    pub(crate) fn execute<T: Send + 'static>(
        &self,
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
        let id = self.submit(Box::new(move || {
            // The caller may have stopped listening; nothing to do then.
            let _ = sender.send(task());
        }))?;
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
            if self.withdraw(id) {
                return Err(refused);
            }
            // Already running: the guest sees the cancel flag or deadline at the next epoch
            // tick and returns promptly.
            return receiver.recv().map_err(|_| lost());
        }
    }

    fn submit(&self, task: Task) -> Result<u64, Refused> {
        let mut queue = self.shared.lock();
        let id = queue.next_id;
        queue.next_id = queue.next_id.wrapping_add(1);
        queue.jobs.push_back(Job { id, task });
        if queue.idle < queue.jobs.len() && queue.workers < self.shared.max_workers {
            match self.spawn_worker(queue.workers) {
                Ok(()) => queue.workers += 1,
                // With at least one worker alive the job still runs, just later.
                Err(error) if queue.workers == 0 => {
                    queue.jobs.retain(|job| job.id != id);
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
    fn withdraw(&self, id: u64) -> bool {
        let mut queue = self.shared.lock();
        let before = queue.jobs.len();
        queue.jobs.retain(|job| job.id != id);
        queue.jobs.len() < before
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

/// Process-wide pool for host-side work on untrusted bytes before a guest is chosen (envelope
/// validation: bounded at 64 KiB and depth 32, but schema compilation on first use alone needs
/// ~200 KiB of stack in a debug build). Same fixed stack as the guest workers; one thread per
/// CPU at most, spawned on demand. Jobs here are short and never wait on other jobs.
pub(crate) fn host_pool() -> &'static Admission {
    static POOL: OnceLock<Admission> = OnceLock::new();
    POOL.get_or_init(|| {
        let cpus = thread::available_parallelism().map_or(4, NonZeroUsize::get);
        Admission::new("guard-host", cpus)
    })
}

fn lost() -> Refused {
    Refused::Failed("guest worker stopped before returning a result".into())
}

/// Worker loop: take the next job, run it, repeat until the pool shuts down.
fn work(shared: &Shared) {
    loop {
        let job = {
            let mut queue = shared.lock();
            loop {
                if queue.shutdown {
                    queue.workers -= 1;
                    return;
                }
                if let Some(job) = queue.jobs.pop_front() {
                    break job;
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
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn far() -> Instant {
        Instant::now() + Duration::from_secs(10)
    }

    #[test]
    fn runs_on_a_worker_with_the_fixed_stack_name() {
        let pool = Admission::new("test-worker", 2);
        let name = pool
            .execute(far(), &CancelToken::new(), || {
                thread::current().name().map(str::to_owned)
            })
            .unwrap();
        assert_eq!(name.as_deref(), Some("test-worker-0"));
    }

    #[test]
    fn never_spawns_more_than_max_workers() {
        let pool = Arc::new(Admission::new("test-worker", 3));
        let callers: Vec<_> = (0..12)
            .map(|_| {
                let pool = Arc::clone(&pool);
                thread::spawn(move || {
                    pool.execute(far(), &CancelToken::new(), || {
                        thread::sleep(Duration::from_millis(20));
                    })
                })
            })
            .collect();
        for caller in callers {
            caller.join().unwrap().unwrap();
        }
        assert_eq!(pool.shared.lock().workers, 3);
    }

    #[test]
    fn queued_job_is_withdrawn_at_its_deadline_or_on_cancel() {
        let pool = Arc::new(Admission::new("test-worker", 1));
        let blocker = {
            let pool = Arc::clone(&pool);
            thread::spawn(move || {
                pool.execute(far(), &CancelToken::new(), || {
                    thread::sleep(Duration::from_millis(300));
                })
            })
        };
        thread::sleep(Duration::from_millis(50));
        let soon = Instant::now() + Duration::from_millis(20);
        let ran = Arc::new(Mutex::new(false));
        let flag = Arc::clone(&ran);
        let result = pool.execute(soon, &CancelToken::new(), move || {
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
        assert_eq!(pool.execute(far(), &cancel, || ()), Err(Refused::Cancelled));
        canceller.join().unwrap();
        blocker.join().unwrap().unwrap();
        assert!(!*ran.lock().unwrap(), "a withdrawn job must never run");
    }

    #[test]
    fn a_panicking_job_fails_closed_and_the_worker_survives() {
        let pool = Admission::new("test-worker", 1);
        let result: Result<(), _> =
            pool.execute(far(), &CancelToken::new(), || panic!("job panicked"));
        assert!(matches!(result, Err(Refused::Failed(_))), "{result:?}");
        assert_eq!(pool.execute(far(), &CancelToken::new(), || 7), Ok(7));
        assert_eq!(pool.shared.lock().workers, 1);
    }
}
