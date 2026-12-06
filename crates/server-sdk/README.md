# eachform-server

The Rust host SDK: what `@eachform/server` (`packages/server-sdk`) is for a TypeScript backend,
for a Rust one. The Console (`apps/management`) is its first host (ADR-0044). It is checked
against the same language-neutral conformance suite as the TS SDK
(`protocol/fixtures/host-sdk/`).

## Status (DF-3)

| Covered                                                                | Not yet (DF-5/DF-6)                                                     |
| ---------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Registrations, `export_contract`, `export_catalog` (byte-equal to TS)  | Value functions (`values/*.json`): evaluate, field values, order, dates |
| Slot route: same-origin checks, signed `resolve-slot`, resource panels | Records, storage, page and submit routes; record/collection panels      |
| Guards: `evaluate_guard` (never errors), `assert_allowed`              | Action invocation, region and menu resolution                           |
| Installation index and outage bypass, `runtime_health`                 | Guard fleet, warm-up probe, `now.today` bindings                        |

Panels that need what is not here yet are dropped (fail closed) with a drop reason, never
rendered half-resolved.

## Use

```rust
use eachform_server::{EachformServer, RuntimeConfig, SlotOptions, TrustedContext, Actor};

let server = EachformServer::<MySession>::builder("console", "production")
    .permission("jobs.read", "Read jobs")
    .resource("jobs.get", jobs_get)          // ResourceOptions with your ResourceHandler
    .slot("job.details.sidebar", SlotOptions { /* version, description, context, resources */ ..Default::default() })
    .runtime(RuntimeConfig::new("http://127.0.0.1:8787", "console-1", secret_hex))
    .allowed_origins(["https://console.example.com"])
    .build()?;

// Mount on `{base_path}/*` (default `/api/eachform`) in any framework:
let response = server.handle(request, &resolver).await; // http::Request<Bytes> -> http::Response<Bytes>

// Inside the authoritative mutation, after your own checks, before commit:
let context = TrustedContext::new(tenant_id, Actor::new(user_id, roles));
server.assert_allowed("job.beforeComplete", &input, &context, Default::default()).await?;
```

- **Identity stays with the host.** `ResolveContext<H>` turns the request into your session
  (`H`, which only your resource handlers see) and a `TrustedContext`. Nothing in a browser
  request names a tenant or actor. The time zone stays in the process.
- **Fail closed.** `evaluate_guard` never errors: a timeout (the hook's deadline, at most
  100 ms), a transport error, an unauthenticated or malformed answer are all `unavailable`, and
  only `is_allowed()` lets an operation proceed. Every runtime response is MAC-verified before
  it is parsed, then parsed strictly and validated.
- **Transport.** Plain `http` only to a loopback runtime unless `allow_insecure_remote`; `https`
  is TLS 1.3 with X25519MLKEM768 only (ADR-0010). The clock, ids and transport are injectable
  (`clock`, `ids`, `transport`).
- **Schemas** are JSON Schema 2020-12 values, compiled once at `build()`. Protocol schemas are
  available by name: `protocol_schema("job.beforeComplete@1.0.0.input")`.

## Tests

```sh
cargo test -p eachform-server                       # unit tests and the conformance suite
cargo test -p eachform-server --features serde_json/arbitrary_precision,serde_json/preserve_order
```

`tests/conformance/` is the Rust runner of `protocol/fixtures/host-sdk/`: it builds a server per
case from `registrations/*.json`, answers from a scripted loopback runtime and compares requests
(byte for byte against the signature vector), responses and decisions. It fails when the folder
holds a case file or call kind it does not run, and prints the `values/` files it does not cover
yet.

## Differences from the TS SDK

- Options are plain data plus a `ResourceHandler` trait; there is no `authorized()` grant value
  (`authorize` returns `Authorization::Allow`/`Deny`). No Zod, so no `catalog.meaning_unknown`
  diagnostics. Registration errors surface from `build()`, not from each call.
- No warm-up probe at construction and no background index refresh unless you call
  `spawn_installation_index_refresh()`.
- Catalog diagnostic texts are the TS SDK's word for word (they are part of the catalog bytes).
