//! Extism host SDK harness, kept only to reproduce the Phase 0 engine evaluation
//! (`--features extism-comparison`, `mise run sandbox:extism-comparison`). Not used in production
//! paths; see `docs/phase0/sandbox.md` for why Extism was not chosen.

use std::time::Duration;

pub use extism::{CompiledPlugin, Error, Plugin};
use extism::{Manifest, PluginBuilder, Wasm};

/// Compiles a guest with Extism using the same budgets as the Wasmtime host where Extism has an
/// equivalent: wall-clock timeout, memory pages, optional fuel. `wasi` toggles Extism's WASI.
pub fn compile(
    wasm: Vec<u8>,
    timeout: Duration,
    max_pages: u32,
    wasi: bool,
    fuel: Option<u64>,
) -> Result<CompiledPlugin, Error> {
    let manifest = Manifest::new([Wasm::data(wasm)])
        .with_timeout(timeout)
        .with_memory_max(max_pages);
    let mut builder = PluginBuilder::new(manifest)
        .with_wasi(wasi)
        .with_cache_disabled();
    if let Some(fuel) = fuel {
        builder = builder.with_fuel_limit(fuel);
    }
    CompiledPlugin::new(builder)
}

/// Calls `evaluate` in a fresh plugin (store + instance), returning raw output or the error text.
pub fn call(compiled: &CompiledPlugin, input: &[u8]) -> Result<Vec<u8>, String> {
    let mut plugin =
        Plugin::new_from_compiled(compiled).map_err(|e| format!("instantiate: {e:#}"))?;
    plugin
        .call::<&[u8], Vec<u8>>("evaluate", input)
        .map_err(|e| format!("{e:#}"))
}
