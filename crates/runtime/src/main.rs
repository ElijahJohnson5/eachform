//! `adaptive-runtime` binary entry point (placeholder).
//!
//! The hidden [`PROBE_SUBCOMMAND`] runs the sandbox's compile-budget probe: the runtime starts
//! this binary as a resource-limited child to find out whether an untrusted module compiles
//! within budget (see `adaptive_runtime::sandbox::compile_probe_main`).

use std::ffi::OsStr;
use std::process::ExitCode;

use adaptive_runtime::sandbox::{PROBE_SUBCOMMAND, compile_probe_main};

#[allow(clippy::print_stdout, reason = "placeholder CLI output")]
fn main() -> ExitCode {
    let mut args = std::env::args_os().skip(1);
    if args.next().as_deref() == Some(OsStr::new(PROBE_SUBCOMMAND)) {
        return compile_probe_main(args);
    }
    println!(
        "adaptive-runtime {} (protocol {})",
        env!("CARGO_PKG_VERSION"),
        adaptive_runtime::supported_protocol_version()
    );
    ExitCode::SUCCESS
}
