//! Extism host SDK evaluation (WP-B, spec §5.3 "evaluate Extism first").
//!
//! Runs the same TypeScript guests through `extism` 1.41.0 and records what it does and does not
//! enforce. These tests assert the **observed** behaviour, including gaps, so a future Extism
//! release that closes a gap makes the corresponding test fail and prompts a re-evaluation.
//! Results are summarised in `docs/phase0/sandbox.md`.
//!
//! Run with `mise run sandbox:extism-comparison` (feature `extism-comparison`).
#![allow(
    clippy::expect_used,
    clippy::panic,
    reason = "integration tests; clippy.toml's allow-*-in-tests only covers #[test] fns"
)]

mod common;
mod timing;

use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use adaptive_runtime::sandbox::extism_comparison::{self as ext, CompiledPlugin, Plugin};
use common::{envelope, guest_bytes, job, mode};
use serde_json::{Value, json};

const TIMEOUT: Duration = Duration::from_millis(50);
/// 32 MiB in 64 KiB pages.
const MAX_PAGES: u32 = 512;

fn compiled(
    name: &str,
    timeout: Duration,
    wasi: bool,
    fuel: Option<u64>,
) -> Result<CompiledPlugin, ext::Error> {
    ext::compile(guest_bytes(name), timeout, MAX_PAGES, wasi, fuel)
}

/// Fresh plugin (store + instance) per call, as the Wasmtime host does.
fn call(compiled: &CompiledPlugin, input: &[u8]) -> Result<Value, String> {
    let output = ext::call(compiled, input)?;
    serde_json::from_slice(&output).map_err(|e| format!("not json: {e}"))
}

fn hostile() -> CompiledPlugin {
    compiled("hostile", TIMEOUT, true, None).expect("compile hostile")
}

fn message(value: &Value) -> String {
    value["message"].as_str().unwrap_or_default().to_owned()
}

#[test]
fn extism_runs_reference_guard_with_wasi() {
    let plugin = compiled("before-complete", TIMEOUT, true, None).expect("compile");
    let allow = call(
        &plugin,
        &envelope("t", job("commercial", 500_000, 0, false, None)),
    )
    .expect("allow");
    assert_eq!(allow, json!({ "allowed": true }));
    let deny = call(
        &plugin,
        &envelope("t", job("commercial", 500_001, 0, false, None)),
    )
    .expect("deny");
    assert_eq!(deny["reasonCode"], "compliance.photos_missing");
}

#[test]
fn extism_cannot_run_js_guests_without_wasi() {
    // extism-js output imports wasi_snapshot_preview1; Extism offers no partial WASI.
    let plugin = compiled("before-complete", TIMEOUT, false, None);
    let failed = match plugin {
        Err(_) => true,
        Ok(compiled) => {
            Plugin::new_from_compiled(&compiled).is_err()
                || call(
                    &compiled,
                    &envelope("t", job("standard", 1, 0, false, None)),
                )
                .is_err()
        }
    };
    assert!(failed, "expected extism-js guest to need WASI");
}

#[test]
fn extism_gap_guest_reads_real_wall_clock() {
    // GAP: Extism builds its WASI context with real clocks and no way to override them.
    let out = call(&hostile(), &mode("clock")).expect("clock call succeeds under Extism");
    let guest_ms: f64 = message(&out).parse().expect("Date.now() value");
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("time")
        .as_millis() as f64;
    assert!(
        (now_ms - guest_ms).abs() < 60_000.0,
        "guest saw {guest_ms}, host {now_ms}"
    );
}

#[test]
fn extism_gap_guest_gets_real_entropy() {
    // GAP: crypto.getRandomValues is backed by host randomness; outputs differ per call.
    let plugin = hostile();
    let a = message(&call(&plugin, &mode("random-crypto")).expect("random call"));
    let b = message(&call(&plugin, &mode("random-crypto")).expect("random call"));
    assert_ne!(a, b, "expected non-deterministic output under Extism");
}

#[test]
fn extism_denies_network_without_allowed_hosts() {
    let err = call(&hostile(), &mode("http")).expect_err("http must fail");
    assert!(!err.is_empty());
}

#[test]
fn extism_enforces_timeout_and_memory_and_fuel() {
    let plugin = hostile();
    let started = Instant::now();
    let err = call(&plugin, &mode("loop")).expect_err("loop must time out");
    assert!(err.contains("timeout"), "{err}");
    // The error names the mechanism; time only has to show it was not hung.
    assert!(
        started.elapsed() < timing::NOT_HUNG,
        "{:?}",
        started.elapsed()
    );

    let long = compiled("hostile", Duration::from_secs(30), true, None).expect("compile");
    let err = call(&long, &mode("memory")).expect_err("memory flood must fail");
    assert!(err.contains("oom") || err.contains("memory"), "{err}");

    let fuel =
        compiled("hostile", Duration::from_secs(30), true, Some(1_000_000)).expect("compile");
    let err = call(&fuel, &mode("loop")).expect_err("fuel must run out");
    assert!(err.contains("fuel"), "{err}");
}

#[test]
fn extism_gap_no_output_size_limit() {
    // GAP (minor): no output cap in Extism; the host must check after the call.
    let out = call(&hostile(), &mode("big-output")).expect("17 KiB output accepted");
    assert!(message(&out).len() > 16 * 1024);
}

#[test]
fn extism_gap_one_timeout_interrupts_concurrent_calls_of_the_same_module() {
    // GAP: Extism enforces timeouts by incrementing the *engine* epoch, and every plugin from one
    // CompiledPlugin shares that engine with a 1-tick deadline. A tenant whose call times out
    // therefore interrupts every other in-flight call of the same module.
    let long = Duration::from_secs(10);
    let busy = envelope("tenant-b", json!({ "mode": "busy", "size": 30_000_000 }));
    let neighbour = Arc::new(compiled("hostile", long, true, None).expect("compile"));

    // Calibrate: alone, the busy call completes well inside its 10 s budget.
    let started = Instant::now();
    call(&neighbour, &busy).expect("busy call alone succeeds");
    let alone = started.elapsed();
    assert!(
        alone > Duration::from_millis(150),
        "busy mode too short to observe: {alone:?}"
    );

    // Same module bytes, but a short-timeout plugin built from the same CompiledPlugin is
    // impossible (timeout is per manifest), so share the engine the way a pool would: run the
    // spinner on the long-timeout plugin and cancel it from outside after 50 ms.
    let spinner_plugin = Arc::clone(&neighbour);
    let busy_thread = {
        let neighbour = Arc::clone(&neighbour);
        thread::spawn(move || call(&neighbour, &busy))
    };
    thread::sleep(Duration::from_millis(20));
    let spinner = thread::spawn(move || {
        let mut plugin = Plugin::new_from_compiled(&spinner_plugin).expect("instantiate");
        let handle = plugin.cancel_handle();
        let canceller = thread::spawn(move || {
            thread::sleep(Duration::from_millis(50));
            handle.cancel().expect("cancel");
        });
        let result: Result<Vec<u8>, _> = plugin.call("evaluate", mode("loop"));
        canceller.join().expect("join");
        result.is_err()
    });
    assert!(spinner.join().expect("join"), "spinner was cancelled");
    let neighbour_result = busy_thread.join().expect("join");
    assert!(
        neighbour_result.is_err(),
        "expected the innocent neighbour to be interrupted by the other tenant's cancel"
    );
}
