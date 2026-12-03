//! The complete set of host functions a guard can import. Anything else fails verification.
//!
//! - `extism:host/env`: the Extism kernel ABI used by `extism-js` output. Input/output and memory
//!   functions work; network (`http_*`), persistent vars and config are denied; logs are dropped.
//! - `wasi_snapshot_preview1`: only the functions QuickJS/wasi-libc link against. There are no
//!   preopened directories, no environment, no stdin; stdout/stderr writes are discarded.
//!   Clock and randomness **trap** so a guard cannot observe time or entropy.
//!
//! **Metering.** Wasmtime charges a host call like one instruction, so a guest looping on a cheap
//! host function burned real CPU while fuel barely moved and only the wall clock stopped it
//! (security review finding 7). Every host function that returns to the guest therefore charges
//! [`HOST_CALL_FUEL`] plus [`HOST_BYTE_FUEL`] per byte it zeroes, copies or scans; a call that
//! cannot pay stops the guest with `timeout` ("fuel exhausted"), like running out in wasm code.
//! Functions that always trap (denied capabilities, `proc_exit`) are not charged.

use wasmtime::{Caller, Linker, Memory};

use super::state::{Fault, StoreState};

/// Extism kernel module name.
pub const EXTISM_ENV: &str = "extism:host/env";
/// WASI preview 1 module name.
pub const WASI_P1: &str = "wasi_snapshot_preview1";

/// `(module, name)` pairs a guard may import. Types are checked when the module is linked.
pub const ALLOWED_IMPORTS: &[(&str, &str)] = &[
    (EXTISM_ENV, "alloc"),
    (EXTISM_ENV, "free"),
    (EXTISM_ENV, "length"),
    (EXTISM_ENV, "length_unsafe"),
    (EXTISM_ENV, "load_u8"),
    (EXTISM_ENV, "load_u64"),
    (EXTISM_ENV, "store_u8"),
    (EXTISM_ENV, "store_u64"),
    (EXTISM_ENV, "input_length"),
    (EXTISM_ENV, "input_load_u8"),
    (EXTISM_ENV, "input_load_u64"),
    (EXTISM_ENV, "output_set"),
    (EXTISM_ENV, "error_set"),
    (EXTISM_ENV, "config_get"),
    (EXTISM_ENV, "var_get"),
    (EXTISM_ENV, "var_set"),
    (EXTISM_ENV, "http_request"),
    (EXTISM_ENV, "http_status_code"),
    (EXTISM_ENV, "http_headers"),
    (EXTISM_ENV, "get_log_level"),
    (EXTISM_ENV, "log_trace"),
    (EXTISM_ENV, "log_debug"),
    (EXTISM_ENV, "log_info"),
    (EXTISM_ENV, "log_warn"),
    (EXTISM_ENV, "log_error"),
    (WASI_P1, "environ_get"),
    (WASI_P1, "environ_sizes_get"),
    (WASI_P1, "clock_time_get"),
    (WASI_P1, "random_get"),
    (WASI_P1, "fd_close"),
    (WASI_P1, "fd_fdstat_get"),
    (WASI_P1, "fd_prestat_get"),
    (WASI_P1, "fd_prestat_dir_name"),
    (WASI_P1, "fd_read"),
    (WASI_P1, "fd_seek"),
    (WASI_P1, "fd_write"),
    (WASI_P1, "proc_exit"),
];

const ERRNO_SUCCESS: i32 = 0;
const ERRNO_BADF: i32 = 8;
const ERRNO_FAULT: i32 = 21;
const ERRNO_INVAL: i32 = 28;
/// Upper bound on iovecs read per `fd_write` call.
const MAX_IOVS: u32 = 1024;

/// Fuel charged for every metered host call. Roughly what the call costs in instructions: at the
/// calibrated ~24M fuel/ms a host round trip of 50-200 ns is 1,200-4,800 fuel, so this errs on
/// the cheap side and keeps real guests unaffected (the reference guard makes a few hundred
/// calls, under 0.1% of the default 500M budget).
pub const HOST_CALL_FUEL: u64 = 1_000;
/// Extra fuel per byte a host call zeroes, copies or scans (wasm bulk memory is ~1 per byte too).
pub const HOST_BYTE_FUEL: u64 = 1;

type Ctx<'a> = Caller<'a, StoreState>;

/// Charges one host call that touched `bytes` bytes against the store's fuel. A no-op when the
/// engine has fuel metering off.
fn charge(caller: &mut Ctx<'_>, bytes: u64) -> wasmtime::Result<()> {
    let Ok(left) = caller.get_fuel() else {
        return Ok(());
    };
    let cost = HOST_CALL_FUEL.saturating_add(bytes.saturating_mul(HOST_BYTE_FUEL));
    match left.checked_sub(cost) {
        Some(rest) => caller.set_fuel(rest),
        None => {
            caller.set_fuel(0)?;
            Err(caller.data_mut().fail(Fault::OutOfFuel))
        }
    }
}

/// Wraps a host function body that cannot fail: charge, then run it.
fn metered<T>(caller: &mut Ctx<'_>, body: impl FnOnce(&mut Ctx<'_>) -> T) -> wasmtime::Result<T> {
    charge(caller, 0)?;
    Ok(body(caller))
}

fn guest_memory(caller: &mut Ctx<'_>) -> Option<Memory> {
    caller
        .get_export("memory")
        .and_then(wasmtime::Extern::into_memory)
}

fn write_u32(caller: &mut Ctx<'_>, ptr: i32, value: u32) -> i32 {
    let Some(memory) = guest_memory(caller) else {
        return ERRNO_FAULT;
    };
    let Ok(offset) = usize::try_from(ptr) else {
        return ERRNO_FAULT;
    };
    match memory.write(caller, offset, &value.to_le_bytes()) {
        Ok(()) => ERRNO_SUCCESS,
        Err(_) => ERRNO_FAULT,
    }
}

fn read_u32(caller: &mut Ctx<'_>, memory: Memory, ptr: u64) -> Option<u32> {
    let mut buf = [0_u8; 4];
    memory
        .read(caller, usize::try_from(ptr).ok()?, &mut buf)
        .ok()?;
    Some(u32::from_le_bytes(buf))
}

fn deny(caller: &mut Ctx<'_>, capability: &'static str) -> wasmtime::Error {
    caller.data_mut().fail(Fault::CapabilityDenied(capability))
}

/// Registers every allowed import on the linker.
pub(crate) fn define(linker: &mut Linker<StoreState>) -> wasmtime::Result<()> {
    define_kernel(linker)?;
    define_wasi(linker)?;
    Ok(())
}

#[allow(
    clippy::cast_sign_loss,
    reason = "the Extism ABI passes u64 offsets as i64"
)]
fn define_kernel(linker: &mut Linker<StoreState>) -> wasmtime::Result<()> {
    linker.func_wrap(EXTISM_ENV, "alloc", |mut c: Ctx<'_>, n: i64| {
        let state = c.data_mut();
        let offset = state.kernel.alloc(n as u64).map_err(|f| state.fail(f))?;
        // Charged after a successful alloc: an impossible size is `limit_exceeded`, not fuel.
        // The new block is zero-filled, so its length is work done.
        charge(&mut c, n as u64)?;
        Ok(offset as i64)
    })?;
    linker.func_wrap(EXTISM_ENV, "free", |mut c: Ctx<'_>, p: i64| {
        metered(&mut c, |c| c.data_mut().kernel.free(p as u64))
    })?;
    linker.func_wrap(EXTISM_ENV, "length", |mut c: Ctx<'_>, p: i64| {
        metered(&mut c, |c| c.data().kernel.length(p as u64) as i64)
    })?;
    linker.func_wrap(EXTISM_ENV, "length_unsafe", |mut c: Ctx<'_>, p: i64| {
        metered(&mut c, |c| c.data().kernel.length(p as u64) as i64)
    })?;
    linker.func_wrap(EXTISM_ENV, "load_u8", |mut c: Ctx<'_>, p: i64| {
        charge(&mut c, 0)?;
        let state = c.data_mut();
        state
            .kernel
            .load_u8(p as u64)
            .map(i32::from)
            .map_err(|f| state.fail(f))
    })?;
    linker.func_wrap(EXTISM_ENV, "load_u64", |mut c: Ctx<'_>, p: i64| {
        charge(&mut c, 0)?;
        let state = c.data_mut();
        state
            .kernel
            .load_u64(p as u64)
            .map(|v| v as i64)
            .map_err(|f| state.fail(f))
    })?;
    linker.func_wrap(EXTISM_ENV, "store_u8", |mut c: Ctx<'_>, p: i64, v: i32| {
        charge(&mut c, 0)?;
        let state = c.data_mut();
        #[allow(
            clippy::cast_possible_truncation,
            reason = "store_u8 stores the low byte"
        )]
        state
            .kernel
            .store_u8(p as u64, v as u8)
            .map_err(|f| state.fail(f))
    })?;
    linker.func_wrap(EXTISM_ENV, "store_u64", |mut c: Ctx<'_>, p: i64, v: i64| {
        charge(&mut c, 0)?;
        let state = c.data_mut();
        state
            .kernel
            .store_u64(p as u64, v as u64)
            .map_err(|f| state.fail(f))
    })?;
    linker.func_wrap(EXTISM_ENV, "input_length", |mut c: Ctx<'_>| {
        metered(&mut c, |c| c.data().kernel.input_length() as i64)
    })?;
    linker.func_wrap(EXTISM_ENV, "input_load_u8", |mut c: Ctx<'_>, i: i64| {
        metered(&mut c, |c| {
            i32::from(c.data().kernel.input_load_u8(i as u64))
        })
    })?;
    linker.func_wrap(EXTISM_ENV, "input_load_u64", |mut c: Ctx<'_>, i: i64| {
        metered(&mut c, |c| c.data().kernel.input_load_u64(i as u64) as i64)
    })?;
    linker.func_wrap(
        EXTISM_ENV,
        "output_set",
        |mut c: Ctx<'_>, p: i64, len: i64| {
            charge(&mut c, 0)?;
            let state = c.data_mut();
            state
                .kernel
                .output_set(p as u64, len as u64)
                .map_err(|f| state.fail(f))
        },
    )?;
    linker.func_wrap(EXTISM_ENV, "error_set", |mut c: Ctx<'_>, p: i64| {
        metered(&mut c, |c| c.data_mut().kernel.error_set(p as u64))
    })?;
    // No configuration and no persistent variables: lookups miss, writes are denied.
    linker.func_wrap(EXTISM_ENV, "config_get", |mut c: Ctx<'_>, _key: i64| {
        metered(&mut c, |_| 0_i64)
    })?;
    linker.func_wrap(EXTISM_ENV, "var_get", |mut c: Ctx<'_>, _key: i64| {
        metered(&mut c, |_| 0_i64)
    })?;
    linker.func_wrap(
        EXTISM_ENV,
        "var_set",
        |mut c: Ctx<'_>, _k: i64, _v: i64| -> wasmtime::Result<()> { Err(deny(&mut c, "var_set")) },
    )?;
    // No network.
    linker.func_wrap(
        EXTISM_ENV,
        "http_request",
        |mut c: Ctx<'_>, _req: i64, _body: i64| -> wasmtime::Result<i64> {
            Err(deny(&mut c, "http_request"))
        },
    )?;
    linker.func_wrap(EXTISM_ENV, "http_status_code", |mut c: Ctx<'_>| {
        metered(&mut c, |_| 0_i32)
    })?;
    linker.func_wrap(EXTISM_ENV, "http_headers", |mut c: Ctx<'_>| {
        metered(&mut c, |_| 0_i64)
    })?;
    // Logging is off (Extism's convention: i32::MAX disables every level); stray calls are dropped.
    linker.func_wrap(EXTISM_ENV, "get_log_level", |mut c: Ctx<'_>| {
        metered(&mut c, |_| i32::MAX)
    })?;
    for name in [
        "log_trace",
        "log_debug",
        "log_info",
        "log_warn",
        "log_error",
    ] {
        linker.func_wrap(EXTISM_ENV, name, |mut c: Ctx<'_>, _msg: i64| {
            metered(&mut c, |_| ())
        })?;
    }
    Ok(())
}

fn define_wasi(linker: &mut Linker<StoreState>) -> wasmtime::Result<()> {
    // Empty environment: zero variables, zero bytes.
    linker.func_wrap(
        WASI_P1,
        "environ_sizes_get",
        |mut c: Ctx<'_>, count: i32, size: i32| {
            charge(&mut c, 8)?;
            let rc = write_u32(&mut c, count, 0);
            if rc != ERRNO_SUCCESS {
                return Ok(rc);
            }
            Ok(write_u32(&mut c, size, 0))
        },
    )?;
    linker.func_wrap(
        WASI_P1,
        "environ_get",
        |mut c: Ctx<'_>, _environ: i32, _buf: i32| metered(&mut c, |_| ERRNO_SUCCESS),
    )?;
    // Time and entropy are denied outright: a guard must be a pure function of its envelope.
    linker.func_wrap(
        WASI_P1,
        "clock_time_get",
        |mut c: Ctx<'_>, _id: i32, _precision: i64, _out: i32| -> wasmtime::Result<i32> {
            Err(deny(&mut c, "clock_time_get"))
        },
    )?;
    linker.func_wrap(
        WASI_P1,
        "random_get",
        |mut c: Ctx<'_>, _buf: i32, _len: i32| -> wasmtime::Result<i32> {
            Err(deny(&mut c, "random_get"))
        },
    )?;
    // No file descriptors at all: no preopens (so no filesystem), no stdin.
    linker.func_wrap(WASI_P1, "fd_close", |mut c: Ctx<'_>, _fd: i32| {
        metered(&mut c, |_| ERRNO_BADF)
    })?;
    linker.func_wrap(
        WASI_P1,
        "fd_fdstat_get",
        |mut c: Ctx<'_>, _fd: i32, _out: i32| metered(&mut c, |_| ERRNO_BADF),
    )?;
    linker.func_wrap(
        WASI_P1,
        "fd_prestat_get",
        |mut c: Ctx<'_>, _fd: i32, _out: i32| metered(&mut c, |_| ERRNO_BADF),
    )?;
    linker.func_wrap(
        WASI_P1,
        "fd_prestat_dir_name",
        |mut c: Ctx<'_>, _fd: i32, _p: i32, _l: i32| metered(&mut c, |_| ERRNO_BADF),
    )?;
    linker.func_wrap(
        WASI_P1,
        "fd_read",
        |mut c: Ctx<'_>, _fd: i32, _iovs: i32, _n: i32, _out: i32| metered(&mut c, |_| ERRNO_BADF),
    )?;
    linker.func_wrap(
        WASI_P1,
        "fd_seek",
        |mut c: Ctx<'_>, _fd: i32, _off: i64, _whence: i32, _out: i32| {
            metered(&mut c, |_| ERRNO_BADF)
        },
    )?;
    // stdout/stderr: accepted and discarded (wasi-libc may print on abort). Others: EBADF.
    linker.func_wrap(
        WASI_P1,
        "fd_write",
        |mut c: Ctx<'_>, fd: i32, iovs: i32, n: i32, out: i32| {
            if fd != 1 && fd != 2 {
                return metered(&mut c, |_| ERRNO_BADF);
            }
            let (Ok(iovs), Ok(n)) = (u32::try_from(iovs), u32::try_from(n)) else {
                return metered(&mut c, |_| ERRNO_INVAL);
            };
            if n > MAX_IOVS {
                return metered(&mut c, |_| ERRNO_INVAL);
            }
            // Reads 8 bytes per iovec; the discarded data itself is never touched.
            charge(&mut c, u64::from(n) * 8)?;
            let Some(memory) = guest_memory(&mut c) else {
                return Ok(ERRNO_FAULT);
            };
            let mut total: u32 = 0;
            for i in 0..u64::from(n) {
                let Some(len) = read_u32(&mut c, memory, u64::from(iovs) + i * 8 + 4) else {
                    return Ok(ERRNO_FAULT);
                };
                total = total.saturating_add(len);
            }
            Ok(write_u32(&mut c, out, total))
        },
    )?;
    linker.func_wrap(
        WASI_P1,
        "proc_exit",
        |mut c: Ctx<'_>, code: i32| -> wasmtime::Result<()> {
            Err(c.data_mut().fail(Fault::Exit(code)))
        },
    )?;
    Ok(())
}
