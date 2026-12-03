//! `adaptive-runtime` binary entry point (placeholder).

#[allow(clippy::print_stdout, reason = "placeholder CLI output")]
fn main() {
    println!(
        "adaptive-runtime {} (protocol {})",
        env!("CARGO_PKG_VERSION"),
        adaptive_runtime::supported_protocol_version()
    );
}
