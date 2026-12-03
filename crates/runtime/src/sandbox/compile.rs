//! Bounded compilation of untrusted modules (H1a, review findings F1 and F8).
//!
//! Cranelift's cost is superlinear in some module shapes (a 457 KB module took 103 s and 13 GB),
//! compilation cannot be interrupted, and the workspace forbids `unsafe`, so a module compiled in a
//! separate process cannot be loaded back (`Module::deserialize` is `unsafe`, and trusting a
//! compiler that just processed hostile input would defeat the point). Instead:
//!
//! 1. A **budget probe** compiles the module in a child process (the `adaptive-runtime` binary's
//!    hidden [`PROBE_SUBCOMMAND`]) with the engine's exact code-generation settings,
//!    single-threaded, an empty environment, `/` as working directory, only stdin/stdout/stderr
//!    open, hard `RLIMIT_AS`/`RLIMIT_CPU` limits (plus no core dumps, no file writes, no new
//!    processes, `no_new_privs` and a parent-death signal on Linux), and a wall-clock kill
//!    enforced by the parent.
//! 2. Only if the probe compiled within budget does the serving process compile the module
//!    itself: the probe proved this compilation is cheap.
//! 3. Probe and in-process compilation hold one of [`CompileBudget::max_concurrent`] compile
//!    slots, separate from evaluation admission, so loads cannot starve evaluations.
//!
//! The probe protocol: the parent writes the module to the child's stdin and closes it; the child
//! answers `ok` (exit 0) or a compile error (exit [`EXIT_INVALID`]) on stdout. A child killed by a
//! signal or exiting otherwise is a typed budget or probe failure; every failure rejects the module.

use std::ffi::{OsStr, OsString};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitCode, ExitStatus, Stdio};
use std::sync::{Condvar, Mutex, PoisonError};
use std::thread;
use std::time::{Duration, Instant};

use wasmtime::{Engine, Module};

use super::engine::{MAX_MODULE_BYTES, VerifyError, wasm_config};

/// Hidden `adaptive-runtime` subcommand that runs the budget probe.
pub const PROBE_SUBCOMMAND: &str = "__compile-probe";
/// Name of the binary that serves [`PROBE_SUBCOMMAND`].
pub const PROBE_BINARY: &str = "adaptive-runtime";
/// Probe protocol version, checked by the child so a stale binary fails closed.
const PROBE_PROTOCOL: &str = concat!("h1a-probe-1/", env!("CARGO_PKG_VERSION"));
/// Child exit code: the module is invalid or failed to compile (message on stdout).
const EXIT_INVALID: u8 = 3;
/// Child exit code: bad arguments, protocol mismatch, or limits could not be applied.
const EXIT_SETUP: u8 = 2;
/// Directories above the current executable searched for [`PROBE_BINARY`].
const PROBE_SEARCH_DEPTH: usize = 5;
/// Most bytes read back from the child's stdout.
const MAX_PROBE_OUTPUT: u64 = 4096;

/// How much a never-seen module may cost to compile. Applies to every load that compiles.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompileBudget {
    /// Wall-clock time for the probe compile, enforced by killing the child. A backstop: wall
    /// time depends on machine load, so keep it well above `cpu_time`.
    pub wall_time: Duration,
    /// CPU time for the probe compile (`RLIMIT_CPU`, rounded up to whole seconds, at least 1 s).
    /// The primary time bound: it does not grow with machine load.
    pub cpu_time: Duration,
    /// Address space of the probe process (`RLIMIT_AS`), including the runtime binary itself.
    pub memory_bytes: u64,
    /// Compilations (probe + in-process compile) running at once; more wait for a slot.
    pub max_concurrent: usize,
    /// The `adaptive-runtime` binary that runs the probe. `None`: the current executable if it is
    /// `adaptive-runtime` (production), else the nearest `adaptive-runtime` file in the five
    /// directories above it (Cargo's `target/<profile>/` layout, for tests, benches and
    /// examples). Embedders other than the runtime binary should set this. If none is found,
    /// every load that needs compiling fails with [`VerifyError::Probe`](super::VerifyError).
    pub probe_program: Option<PathBuf>,
}

impl Default for CompileBudget {
    fn default() -> Self {
        Self {
            wall_time: Duration::from_secs(30),
            cpu_time: Duration::from_secs(10),
            memory_bytes: 512 * 1024 * 1024,
            max_concurrent: 2,
            probe_program: None,
        }
    }
}

/// Which part of the [`CompileBudget`] a module exceeded.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum BudgetExceeded {
    /// The probe ran past [`CompileBudget::wall_time`] and was killed.
    #[error("compilation exceeded the {0:?} wall-clock budget")]
    WallTime(Duration),
    /// The probe ran past [`CompileBudget::cpu_time`]: killed by `SIGXCPU`, or by a `SIGKILL` the
    /// parent did not send (`RLIMIT_CPU`'s hard limit, or the kernel's out-of-memory killer).
    #[error("compilation exceeded the {0:?} CPU budget")]
    CpuTime(Duration),
    /// The probe aborted, almost always an allocation failure under `RLIMIT_AS`.
    #[error("compilation exceeded the {0}-byte memory budget")]
    Memory(u64),
}

/// Compile slots shared by every load of one engine.
#[derive(Debug)]
pub(crate) struct CompileSlots {
    free: Mutex<usize>,
    released: Condvar,
}

/// A held compile slot; released on drop.
#[derive(Debug)]
pub(crate) struct CompileSlot<'a>(&'a CompileSlots);

impl CompileSlots {
    pub(crate) fn new(slots: usize) -> Self {
        Self {
            free: Mutex::new(slots.max(1)),
            released: Condvar::new(),
        }
    }

    /// Blocks until a slot is free.
    pub(crate) fn acquire(&self) -> CompileSlot<'_> {
        let mut free = self.free.lock().unwrap_or_else(PoisonError::into_inner);
        while *free == 0 {
            free = self
                .released
                .wait(free)
                .unwrap_or_else(PoisonError::into_inner);
        }
        *free -= 1;
        CompileSlot(self)
    }
}

impl Drop for CompileSlot<'_> {
    fn drop(&mut self) {
        *self.0.free.lock().unwrap_or_else(PoisonError::into_inner) += 1;
        self.0.released.notify_one();
    }
}

/// Finds the probe binary (see [`CompileBudget::probe_program`]).
pub(crate) fn resolve_probe_program(configured: Option<&Path>) -> Result<PathBuf, String> {
    if let Some(path) = configured {
        return Ok(path.to_owned());
    }
    let exe = std::env::current_exe().map_err(|e| format!("current executable: {e}"))?;
    let name = format!("{PROBE_BINARY}{}", std::env::consts::EXE_SUFFIX);
    if exe.file_name() == Some(OsStr::new(&name)) {
        return Ok(exe);
    }
    // Tests, benches and examples: Cargo puts them below `target/<profile>/` (`deps/`,
    // `examples/`, or `build/<pkg>/<hash>/out/` with a separate build dir), next to the binary.
    exe.ancestors()
        .skip(1)
        .take(PROBE_SEARCH_DEPTH)
        .map(|dir| dir.join(&name))
        .find(|candidate| candidate.is_file())
        .ok_or_else(|| {
            format!(
                "no `{name}` binary in the {PROBE_SEARCH_DEPTH} directories above {} \
                 (build it, or set CompileBudget::probe_program)",
                exe.display()
            )
        })
}

/// Compiles `wasm` in a resource-limited child process and reports whether it fit the budget.
pub(crate) fn probe(
    program: &Path,
    wasm: &[u8],
    budget: &CompileBudget,
    fuel: bool,
) -> Result<(), VerifyError> {
    let cpu_seconds = budget.cpu_time.as_secs()
        + u64::from(budget.cpu_time.subsec_nanos() > 0 || budget.cpu_time.is_zero());
    let mut command = Command::new(program);
    command
        .arg(PROBE_SUBCOMMAND)
        .arg(PROBE_PROTOCOL)
        .arg(budget.memory_bytes.to_string())
        .arg(cpu_seconds.to_string())
        .arg(if fuel { "1" } else { "0" })
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    if cfg!(unix) {
        command.current_dir("/");
    }
    let mut child = command
        .spawn()
        .map_err(|e| VerifyError::Probe(format!("cannot start {}: {e}", program.display())))?;
    let deadline = Instant::now() + budget.wall_time;
    let status = thread::scope(|scope| {
        // Write the module from another thread: the child may exit (or be killed) without
        // reading it all, which ends the write with an error that is irrelevant here.
        let stdin = child.stdin.take();
        scope.spawn(move || {
            if let Some(mut stdin) = stdin {
                let _ignored = stdin.write_all(wasm);
            }
        });
        wait_until(&mut child, deadline)
    });
    let mut output = Vec::new();
    if let Some(stdout) = child.stdout.take() {
        let _ignored = stdout.take(MAX_PROBE_OUTPUT).read_to_end(&mut output);
    }
    let output = String::from_utf8_lossy(&output);
    match status {
        Err(error) => Err(VerifyError::Probe(format!("waiting for probe: {error}"))),
        Ok(None) => Err(VerifyError::CompileBudget(BudgetExceeded::WallTime(
            budget.wall_time,
        ))),
        Ok(Some(status)) => classify(status, &output, budget),
    }
}

/// Waits for the child until `deadline`; kills it and returns `None` past the deadline.
fn wait_until(child: &mut Child, deadline: Instant) -> std::io::Result<Option<ExitStatus>> {
    let mut pause = Duration::from_millis(1);
    loop {
        let polled = child.try_wait();
        let now = Instant::now();
        match polled {
            Ok(Some(status)) => return Ok(Some(status)),
            Ok(None) if now < deadline => {}
            // Past the deadline, or cannot tell: never leave the child running.
            // Kill only fails if the child already exited; reap it either way.
            Ok(None) | Err(_) => {
                let _ignored = child.kill();
                child.wait()?;
                return polled.map(|_| None);
            }
        }
        thread::sleep(pause.min(deadline - now));
        pause = (pause * 2).min(Duration::from_millis(10));
    }
}

fn classify(status: ExitStatus, output: &str, budget: &CompileBudget) -> Result<(), VerifyError> {
    let message = || output.trim().chars().take(1024).collect::<String>();
    match status.code() {
        Some(0) if output.trim() == "ok" => return Ok(()),
        Some(code) if code == i32::from(EXIT_INVALID) => {
            return Err(VerifyError::Compile(message()));
        }
        Some(code) => {
            return Err(VerifyError::Probe(format!(
                "probe exited with {code}: {}",
                message()
            )));
        }
        None => {}
    }
    #[cfg(unix)]
    {
        use rustix::process::Signal;
        use std::os::unix::process::ExitStatusExt as _;
        match status.signal() {
            Some(s) if s == Signal::XCPU.as_raw() || s == Signal::KILL.as_raw() => {
                return Err(VerifyError::CompileBudget(BudgetExceeded::CpuTime(
                    budget.cpu_time,
                )));
            }
            // Rust aborts when an allocation fails (and on native stack overflow).
            Some(s) if s == Signal::ABORT.as_raw() => {
                return Err(VerifyError::CompileBudget(BudgetExceeded::Memory(
                    budget.memory_bytes,
                )));
            }
            _ => {}
        }
    }
    Err(VerifyError::Probe(format!("probe failed: {status}")))
}

/// Entry point of the probe child ([`PROBE_SUBCOMMAND`]); `args` follow the subcommand.
///
/// Applies the resource limits to itself before it reads any untrusted byte, then compiles the
/// module from stdin with the engine's settings and parallel compilation off.
pub fn compile_probe_main(args: impl IntoIterator<Item = OsString>) -> ExitCode {
    match run_probe(args) {
        Ok(()) => {
            let _ignored = std::io::stdout().write_all(b"ok\n");
            ExitCode::SUCCESS
        }
        Err((code, message)) => {
            let _ignored = std::io::stdout().write_all(message.as_bytes());
            ExitCode::from(code)
        }
    }
}

fn run_probe(args: impl IntoIterator<Item = OsString>) -> Result<(), (u8, String)> {
    let setup = |message: String| (EXIT_SETUP, message);
    let args: Vec<String> = args
        .into_iter()
        .map(OsString::into_string)
        .collect::<Result<_, _>>()
        .map_err(|_| setup("non-UTF-8 argument".into()))?;
    let [protocol, memory, cpu, fuel] = args.as_slice() else {
        return Err(setup(format!("expected 4 arguments, got {}", args.len())));
    };
    if protocol != PROBE_PROTOCOL {
        return Err(setup(format!(
            "probe protocol {protocol:?}, this binary speaks {PROBE_PROTOCOL:?}"
        )));
    }
    let number = |text: &str| {
        text.parse::<u64>()
            .map_err(|e| setup(format!("bad limit {text:?}: {e}")))
    };
    let memory = number(memory)?;
    let cpu = number(cpu)?;
    let fuel = match fuel.as_str() {
        "1" => true,
        "0" => false,
        other => return Err(setup(format!("bad fuel flag {other:?}"))),
    };
    confine(memory, cpu).map_err(|e| setup(format!("cannot apply limits: {e}")))?;

    let mut wasm = Vec::new();
    let limit = u64::try_from(MAX_MODULE_BYTES).unwrap_or(u64::MAX) + 1;
    std::io::stdin()
        .take(limit)
        .read_to_end(&mut wasm)
        .map_err(|e| setup(format!("reading module: {e}")))?;
    if wasm.len() > MAX_MODULE_BYTES {
        return Err((
            EXIT_INVALID,
            format!("module exceeds {MAX_MODULE_BYTES} bytes"),
        ));
    }
    let mut config = wasm_config(fuel);
    config.parallel_compilation(false);
    let engine = Engine::new(&config).map_err(|e| setup(format!("engine: {e:#}")))?;
    Module::from_binary(&engine, &wasm)
        .map(drop)
        .map_err(|e| (EXIT_INVALID, format!("module failed to compile: {e:#}")))
}

/// Applies the probe's limits to the current process (hard limits: they cannot be raised again).
#[cfg(unix)]
fn confine(memory: u64, cpu_seconds: u64) -> std::io::Result<()> {
    use rustix::process::{Resource, Rlimit, setrlimit};
    let hard = |value: u64| Rlimit {
        current: Some(value),
        maximum: Some(value),
    };
    // No core files (an abort is the expected out-of-memory outcome) and no file writes.
    setrlimit(Resource::Core, hard(0))?;
    setrlimit(Resource::Fsize, hard(0))?;
    // SIGXCPU at the soft limit, SIGKILL one second later.
    setrlimit(
        Resource::Cpu,
        Rlimit {
            current: Some(cpu_seconds),
            maximum: Some(cpu_seconds.saturating_add(1)),
        },
    )?;
    setrlimit(Resource::As, hard(memory))?;
    #[cfg(target_os = "linux")]
    {
        use rustix::process::{DumpableBehavior, Signal};
        // Die with the parent, never gain privileges, no ptrace/core of this process, and no
        // new processes or threads (the compile is single-threaded; RLIMIT_NPROC counts both).
        rustix::process::set_parent_process_death_signal(Some(Signal::KILL))?;
        rustix::thread::set_no_new_privs(true)?;
        rustix::process::set_dumpable_behavior(DumpableBehavior::NotDumpable)?;
        setrlimit(Resource::Nproc, hard(0))?;
    }
    Ok(())
}

/// Other platforms: only the parent's wall-clock kill applies (see `docs/phase0/sandbox.md`).
#[cfg(not(unix))]
fn confine(_memory: u64, _cpu_seconds: u64) -> std::io::Result<()> {
    Ok(())
}
