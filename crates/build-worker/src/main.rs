//! `adaptive-build-worker` binary entry point (placeholder).

#[allow(clippy::print_stdout, reason = "placeholder CLI output")]
fn main() {
    println!(
        "adaptive-build-worker {} (protocol {})",
        env!("CARGO_PKG_VERSION"),
        adaptive_build_worker::supported_protocol_version()
    );
}
