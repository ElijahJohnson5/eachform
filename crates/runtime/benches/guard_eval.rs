//! Guard evaluation benchmark (WP-B). Run with `mise run bench:sandbox`.
//!
//! Measures, on the TypeScript reference guard compiled by `mise run guests:build`:
//! - cold start: verify + Cranelift compile + first instantiate/call (no cache);
//! - warm latency at a paced 50 requests/s with 1 guard and with 3 guards (`evaluate_hook`),
//!   every evaluation in a fresh instance (as in production);
//! - unpaced single-thread and 16-thread throughput;
//! - fuel on vs off; guest linear memory and kernel buffer per instance; process peak RSS.
//!
//! Environment: `BENCH_SECONDS` (default 20) per paced run; `ADAPTIVE_GUEST_WASM_DIR`.
#![allow(clippy::print_stdout, reason = "benchmark report goes to stdout")]

use std::error::Error;
use std::path::PathBuf;
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use adaptive_runtime::sandbox::{
    CancelToken, EngineConfig, GuardModule, GuardOutcome, Limits, SandboxEngine, evaluate_guard,
    evaluate_guard_with, evaluate_hook,
};
use serde_json::json;

type Result<T> = std::result::Result<T, Box<dyn Error>>;

fn guest(name: &str) -> Result<Vec<u8>> {
    let dir = std::env::var_os("ADAPTIVE_GUEST_WASM_DIR").map_or_else(
        || PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../target/guests"),
        PathBuf::from,
    );
    let path = dir.join(format!("{name}.wasm"));
    std::fs::read(&path)
        .map_err(|e| format!("{}: {e} (run `mise run guests:build`)", path.display()).into())
}

fn envelope(value_cents: u64) -> Result<Vec<u8>> {
    Ok(serde_json::to_vec(&json!({
        "protocol": 1,
        "hook": "job.beforeComplete",
        "hookVersion": "1.0.0",
        "context": {
            "appId": "app_01J",
            "environment": "development",
            "tenantId": "tenant-a",
            "actor": { "id": "user_123", "roles": ["technician"] },
            "traceId": "4bf92f3577b34da6a3ce929d0e0e4736"
        },
        "input": {
            "job": { "id": "job_1", "kind": "commercial", "valueCents": value_cents, "status": "in_progress" },
            "evidence": {
                "verifiedPhotoRefs": [{ "id": "ph_1" }, { "id": "ph_2" }],
                "checklistComplete": true,
                "supervisorApproval": { "approved": true, "approverId": "user_9" }
            }
        }
    }))?)
}

fn ms(d: Duration) -> f64 {
    d.as_secs_f64() * 1000.0
}

struct Summary {
    n: usize,
    p50: Duration,
    p95: Duration,
    p99: Duration,
    max: Duration,
}

fn summarize(mut samples: Vec<Duration>) -> Summary {
    samples.sort_unstable();
    let at = |q: f64| {
        let i = ((samples.len() as f64 - 1.0) * q).round() as usize;
        samples.get(i).copied().unwrap_or_default()
    };
    Summary {
        n: samples.len(),
        p50: at(0.50),
        p95: at(0.95),
        p99: at(0.99),
        max: at(1.0),
    }
}

fn row(label: &str, s: &Summary) {
    println!(
        "| {label} | {} | {:.3} | {:.3} | {:.3} | {:.3} |",
        s.n,
        ms(s.p50),
        ms(s.p95),
        ms(s.p99),
        ms(s.max)
    );
}

/// Paced at `rps` for `seconds`; each request is timed from its scheduled start.
fn paced(
    rps: u32,
    seconds: u64,
    mut request: impl FnMut(usize) -> Result<()>,
) -> Result<Vec<Duration>> {
    let interval = Duration::from_secs(1) / rps;
    let total = (u64::from(rps) * seconds) as usize;
    let mut samples = Vec::with_capacity(total);
    let start = Instant::now();
    for i in 0..total {
        let scheduled = start + interval * u32::try_from(i)?;
        if let Some(wait) = scheduled.checked_duration_since(Instant::now()) {
            thread::sleep(wait);
        }
        let began = Instant::now();
        request(i)?;
        samples.push(began.elapsed());
    }
    Ok(samples)
}

fn expect_decision(outcome: &GuardOutcome) -> Result<()> {
    match outcome {
        GuardOutcome::Unavailable(u) => Err(format!("unexpected unavailable: {u:?}").into()),
        _ => Ok(()),
    }
}

fn peak_rss_kib() -> Option<u64> {
    let status = std::fs::read_to_string("/proc/self/status").ok()?;
    let line = status.lines().find(|l| l.starts_with("VmHWM:"))?;
    line.split_whitespace().nth(1)?.parse().ok()
}

fn main() -> Result<()> {
    // `cargo bench` passes `--bench`; ignore arguments.
    let seconds: u64 = std::env::var("BENCH_SECONDS")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(20);
    let limits = Limits::default();
    let reference = guest("before-complete")?;
    let deny_all = guest("deny-all")?;
    let allow_all = guest("allow-all")?;
    let over = envelope(500_001)?;
    let at = envelope(500_000)?;

    println!("## Guard sandbox benchmark\n");
    println!(
        "module: before-complete.wasm, {} bytes; limits: {limits:?}\n",
        reference.len()
    );

    // --- cold start ------------------------------------------------------------------------
    let started = Instant::now();
    let engine = SandboxEngine::new(EngineConfig::default())?;
    let engine_new = started.elapsed();
    let mut compile = Vec::new();
    let mut first_call = Vec::new();
    for _ in 0..5 {
        let started = Instant::now();
        let module = engine.load_uncached("installation-compliance", &reference)?;
        compile.push(started.elapsed());
        let started = Instant::now();
        expect_decision(&evaluate_guard(&module, &over, &limits))?;
        first_call.push(started.elapsed());
    }
    println!("### Cold start (5 runs)\n");
    println!("engine creation: {:.3} ms\n", ms(engine_new));
    println!("| phase | n | p50 ms | p95 ms | p99 ms | max ms |\n|---|---|---|---|---|---|");
    row("verify + compile (no cache)", &summarize(compile));
    row("first instantiate + call", &summarize(first_call));

    // --- warm, unpaced ---------------------------------------------------------------------
    let module = engine.load("installation-compliance", &reference)?;
    let mut fuel = 0;
    let mut linear = 0;
    let mut kernel = 0;
    let mut unpaced = Vec::new();
    for i in 0..2_000 {
        let input = if i % 2 == 0 { &over } else { &at };
        let started = Instant::now();
        let (outcome, stats) =
            evaluate_guard_with(&module, input, &limits, &CancelToken::new(), None);
        unpaced.push(started.elapsed());
        expect_decision(&outcome)?;
        fuel = fuel.max(stats.fuel_consumed.unwrap_or(0));
        linear = linear.max(stats.linear_memory_bytes);
        kernel = kernel.max(stats.kernel_bytes);
    }
    let fuel_off_engine = SandboxEngine::new(EngineConfig {
        fuel: false,
        ..EngineConfig::default()
    })?;
    let fuel_off = fuel_off_engine.load("installation-compliance", &reference)?;
    let no_fuel_limits = Limits {
        fuel: None,
        ..limits
    };
    let mut unpaced_no_fuel = Vec::new();
    for i in 0..2_000 {
        let input = if i % 2 == 0 { &over } else { &at };
        let started = Instant::now();
        expect_decision(&evaluate_guard(&fuel_off, input, &no_fuel_limits))?;
        unpaced_no_fuel.push(started.elapsed());
    }

    // --- warm, paced at 50 rps -------------------------------------------------------------
    let one = paced(50, seconds, |i| {
        expect_decision(&evaluate_guard(
            &module,
            if i % 2 == 0 { &over } else { &at },
            &limits,
        ))
    })?;
    let three: Vec<GuardModule> = vec![
        engine.load("a-installation-compliance", &reference)?,
        engine.load("b-deny-all", &deny_all)?,
        engine.load("c-allow-all", &allow_all)?,
    ];
    let cancel = CancelToken::new();
    let hook = paced(50, seconds, |i| {
        expect_decision(&evaluate_hook(
            &three,
            if i % 2 == 0 { &over } else { &at },
            &limits,
            &cancel,
        ))
    })?;

    println!("\n### Warm latency (fresh instance per evaluation)\n");
    println!("| scenario | n | p50 ms | p95 ms | p99 ms | max ms |\n|---|---|---|---|---|---|");
    row(
        &format!("1 guard, paced 50 rps for {seconds}s"),
        &summarize(one),
    );
    row(
        &format!("3 guards (hook), paced 50 rps for {seconds}s"),
        &summarize(hook),
    );
    row("1 guard, unpaced, fuel on", &summarize(unpaced.clone()));
    row("1 guard, unpaced, fuel off", &summarize(unpaced_no_fuel));

    // --- concurrent throughput -------------------------------------------------------------
    let shared = Arc::new(module);
    let per_thread = 500;
    let threads = 16;
    let started = Instant::now();
    let handles: Vec<_> = (0..threads)
        .map(|t| {
            let module = Arc::clone(&shared);
            let over = over.clone();
            let at = at.clone();
            let limits = limits.clone();
            thread::spawn(move || {
                let mut samples = Vec::with_capacity(per_thread);
                let mut failures = 0_usize;
                for i in 0..per_thread {
                    let started = Instant::now();
                    let outcome = evaluate_guard(
                        &module,
                        if (i + t) % 2 == 0 { &over } else { &at },
                        &limits,
                    );
                    samples.push(started.elapsed());
                    failures += usize::from(matches!(outcome, GuardOutcome::Unavailable(_)));
                }
                (samples, failures)
            })
        })
        .collect();
    let mut all = Vec::new();
    let mut failures = 0;
    for handle in handles {
        let (samples, failed) = handle.join().map_err(|_| "worker panicked")?;
        all.extend(samples);
        failures += failed;
    }
    let wall = started.elapsed();
    let total = all.len();
    println!(
        "\n### Concurrency ({threads} threads x {per_thread}, admission = available parallelism)\n"
    );
    println!("| scenario | n | p50 ms | p95 ms | p99 ms | max ms |\n|---|---|---|---|---|---|");
    row(&format!("{threads} threads, unpaced"), &summarize(all));
    println!(
        "\nthroughput: {:.0} evaluations/s; unavailable: {failures}",
        total as f64 / wall.as_secs_f64()
    );
    let unpaced_summary = summarize(unpaced);
    println!(
        "single-thread throughput: {:.0} evaluations/s (from unpaced p50)",
        1000.0 / ms(unpaced_summary.p50)
    );

    // --- fuel calibration: how long the default fuel budget lasts in a JS busy loop --------
    let hostile = engine.load("hostile", &guest("hostile")?)?;
    let mut spin: serde_json::Value = serde_json::from_slice(&envelope(0)?)?;
    spin["input"] = json!({ "mode": "loop" });
    let spin = serde_json::to_vec(&spin)?;
    let calibrate = Limits {
        timeout: Duration::from_secs(10),
        ..limits
    };
    let mut exhaust = Vec::new();
    for _ in 0..5 {
        let started = Instant::now();
        let outcome = evaluate_guard(&hostile, &spin, &calibrate);
        exhaust.push(started.elapsed());
        if !matches!(&outcome, GuardOutcome::Unavailable(u) if u.detail.contains("fuel")) {
            return Err(format!("expected fuel exhaustion, got {outcome:?}").into());
        }
    }
    let exhaust = summarize(exhaust);
    println!("\n### Fuel calibration\n");
    println!(
        "default fuel {} exhausted by a JS busy loop in p50 {:.1} ms (max {:.1} ms) => ~{:.0} fuel/ms",
        limits.fuel.unwrap_or(0),
        ms(exhaust.p50),
        ms(exhaust.max),
        limits.fuel.unwrap_or(0) as f64 / ms(exhaust.p50)
    );

    println!("\n### Resources per evaluation\n");
    println!("- fuel consumed (max): {fuel}");
    println!(
        "- guest linear memory at end of call (max): {:.2} MiB",
        linear as f64 / 1048576.0
    );
    println!("- kernel buffer (max): {kernel} bytes");
    if let Some(kib) = peak_rss_kib() {
        println!(
            "- process peak RSS (VmHWM, whole benchmark): {:.1} MiB",
            kib as f64 / 1024.0
        );
    }
    Ok(())
}
